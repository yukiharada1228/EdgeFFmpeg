import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {canConvertPixelFormat,canResizePixelFormat,convertVideoFrame,pixelConversionRefusal,pixelConversionStateBytes,PixelConversionError,highDepthPixelFormats} from '@edge-ffmpeg/swscale';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
/** Independent restatement: samples as plain numbers per plane, the pixdesc facts written out per format. */
const facts:Record<string,{depth:number;planes:number;cw:number;ch:number;semi?:boolean}>={
 gray:{depth:8,planes:1,cw:0,ch:0},gray10le:{depth:10,planes:1,cw:0,ch:0},gray16le:{depth:16,planes:1,cw:0,ch:0},
 yuv420p:{depth:8,planes:3,cw:1,ch:1},yuv420p10le:{depth:10,planes:3,cw:1,ch:1},yuv420p16le:{depth:16,planes:3,cw:1,ch:1},
 yuv422p:{depth:8,planes:3,cw:1,ch:0},yuv422p10le:{depth:10,planes:3,cw:1,ch:0},yuv444p:{depth:8,planes:3,cw:0,ch:0},yuv444p10le:{depth:10,planes:3,cw:0,ch:0},
 p010le:{depth:10,planes:3,cw:1,ch:1,semi:true},
};
const D=[[0,1,0,1,0,1,0,1],[1,0,1,0,1,0,1,0]],D2=[[1,2,1,2,1,2,1,2],[3,0,3,0,3,0,3,0]];
const D6=[[18,34,30,46,17,33,29,45],[50,2,62,14,49,1,61,13],[26,42,22,38,25,41,21,37],[58,10,54,6,57,9,53,5],[16,32,28,44,19,35,31,47],[48,0,60,12,51,3,63,15],[24,40,20,36,27,43,23,39],[56,8,52,4,59,11,55,7]];
const D8=[[36,68,60,92,34,66,58,90],[100,4,124,28,98,2,122,26],[52,84,44,76,50,82,42,74],[116,20,108,12,114,18,106,10],[32,64,56,88,38,70,62,94],[96,0,120,24,102,6,126,30],[48,80,40,72,54,86,46,78],[112,16,104,8,118,22,110,14]];
const table=(shift:number)=>shift===2?D2:shift===6?D6:shift===8?D8:D;
type Planes=number[][][];
function unpack(format:string,data:Uint8Array,width:number,height:number):Planes{
 const f=facts[format]!,cwid=Math.ceil(width/2**f.cw),chgt=Math.ceil(height/2**f.ch),bytes=f.depth>8?2:1,at=(i:number)=>bytes===2?data[i]!+256*data[i+1]!:data[i]!;let offset=0;
 const plane=(w:number,h:number,step=1,skip=0)=>{const rows=[];for(let y=0;y<h;y++){const row=[];for(let x=0;x<w;x++)row.push(at(offset+(y*w*step+x*step+skip)*bytes));rows.push(row);}return rows;};
 const y=plane(width,height);offset+=width*height*bytes;if(f.planes===1)return [y];
 if(f.semi){const u=plane(cwid,chgt,2,0),v=plane(cwid,chgt,2,1);return [y,u,v];}
 const u=plane(cwid,chgt);offset+=cwid*chgt*bytes;const v=plane(cwid,chgt);return [y,u,v];
}
function pack(format:string,planes:Planes):number[]{
 const f=facts[format]!,out:number[]=[],put=(v:number)=>{if(f.depth>8){out.push(v&255,(v>>8)&255);}else out.push(v&255);};
 for(const row of planes[0]!)row.forEach(put);if(f.planes===1)return out;
 if(f.semi){planes[1]!.forEach((row,y)=>row.forEach((u,x)=>{put(u);put(planes[2]![y]![x]!);}));return out;}
 for(const p of [1,2])for(const row of planes[p]!)row.forEach(put);return out;
}
/** The expected samples, restated from swscale_unscaled.c/output.c with BigInt for the 64-bit grouped shift. */
function expected(source:string,target:string,input:Planes,width:number,fullRange=false):Planes{
 // src_range: gray links always, YUV links when full range (yuvj or color_range JPEG); luma then is not shift-only.
 const a=facts[source]!,b=facts[target]!,gray=source.startsWith('gray')||fullRange;
 if(source==='p010le')return input.map((rows,p)=>rows.map((row,y)=>row.map((raw,x)=>{const v=raw>>6;if(b.depth===10)return v;if(b.depth===16)return v<<6;return Math.min(255,(32*v+D8[y%8]![(x+(p===2?3:0))%8]!)>>7);})));
 if(target==='p010le'){const shift=source==='yuv420p'?8:source==='yuv420p16le'?0:6;return input.map((rows,p)=>rows.map(row=>row.map((v,x)=>p>0&&x>=Math.floor(width/2)?-1:(v<<shift)&65535)));}
 return input.map((rows,p)=>rows.map((row,y)=>{
  const replicate=gray&&p===0;
  if(b.depth===a.depth)return row.slice();
  if(a.depth===8)return row.map(v=>(replicate?(v<<(b.depth-8))|(v>>(16-b.depth)):v<<(b.depth-8))&65535);
  if(a.depth<b.depth){
   const shift=b.depth-a.depth;
   if(replicate)return row.map(v=>((v<<shift)|(v>>(2*a.depth-b.depth)))&65535);
   const out=row.map(v=>(v<<shift)&65535);
   for(let j=0;j+3<row.length;j+=4){let word=0n;for(let k=3;k>=0;k--)word=(word<<16n)|BigInt(row[j+k]!);word=(word<<BigInt(shift))&((1n<<64n)-1n);for(let k=0;k<4;k++)out[j+k]=Number((word>>BigInt(16*k))&65535n);}
   return out;
  }
  const shift=a.depth-b.depth,rows=table(shift),d=rows[y%rows.length]!,mask=b.depth===8?255:65535;
  return row.map((v,x)=>{if(replicate)return ((v-(v>>b.depth)+d[x%8]!)>>shift)&mask;const t=(v+d[x%8]!)>>shift;return (t-(t>>b.depth))&mask;});
 }));
}
const supported:readonly (readonly [string,string])[]=[
 ['yuv420p','yuv420p10le'],['yuv420p10le','yuv420p'],['yuv420p','yuv420p16le'],['yuv420p16le','yuv420p'],['yuv420p10le','yuv420p16le'],['yuv420p16le','yuv420p10le'],
 ['yuv422p','yuv422p10le'],['yuv422p10le','yuv422p'],['yuv444p','yuv444p10le'],['yuv444p10le','yuv444p'],
 ['gray','gray10le'],['gray10le','gray'],['gray','gray16le'],['gray16le','gray'],['gray10le','gray16le'],['gray16le','gray10le'],
 ['yuv420p10le','p010le'],['yuv420p16le','p010le'],['yuv420p','p010le'],['p010le','yuv420p10le'],['p010le','yuv420p'],['p010le','yuv420p16le'],
];
const random=(length:number,seed:number)=>{const out=new Uint8Array(length);for(let i=0;i<length;i++){seed=(Math.imul(seed,1103515245)+12345)>>>0;out[i]=seed>>>16;}return out;};
const frame=(format:string,width:number,height:number,data:Uint8Array,metadata:Record<string,unknown>={}):VideoFrameData=>{const layout=pixelLayout(format,width,height);return {width,height,pixelFormat:format,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:null,metadata};};
it('declares tight 16-bit sample layouts with independently rounded chroma and semi-planar p010 chroma pairs',()=>{
 expect([...highDepthPixelFormats]).toEqual(['yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le','p010le']);
 const shapes=(format:string,w:number,h:number)=>pixelLayout(format,w,h).planes.map(plane=>[plane.width,plane.height,plane.rowBytes,plane.offset]);
 expect(shapes('yuv420p10le',7,5)).toEqual([[7,5,14,0],[4,3,8,70],[4,3,8,94]]);expect(shapes('yuv420p16le',7,5)).toEqual(shapes('yuv420p10le',7,5));
 expect(shapes('yuv422p10le',7,5)).toEqual([[7,5,14,0],[4,5,8,70],[4,5,8,110]]);expect(shapes('yuv444p10le',3,2)).toEqual([[3,2,6,0],[3,2,6,12],[3,2,6,24]]);
 expect(shapes('gray10le',5,3)).toEqual([[5,3,10,0]]);expect(shapes('gray16le',5,3)).toEqual([[5,3,10,0]]);expect(shapes('p010le',7,5)).toEqual([[7,5,14,0],[4,3,16,70]]);
 expect(pixelLayout('p010le',7,5).bytes).toBe(118);expect(()=>pixelLayout('yuv420p10be',2,2)).toThrow();expect(()=>pixelLayout('yuv420p12le',2,2)).toThrow();expect(()=>pixelLayout('p016le',2,2)).toThrow();
 // rawvideo decode/encode is layout driven: a padded p010 frame encodes to its tight packet.
 const data=random(118,9),decoded=decodeRawVideo({streamIndex:0,data,pts:0n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:'p010le',width:7,height:5},{maxFrameBytes:1024});
 expect(decoded.linesizes).toEqual([14,16]);expect(Buffer.from(encodeRawVideo(decoded,{num:25n,den:1n},{maxFrameBytes:1024}).data).equals(Buffer.from(data))).toBe(true);
});
it('restates every ported unscaled conversion independently, including out-of-range samples and the grouped 64-bit shift',()=>{
 let checked=0;
 for(const [source,target]of supported)for(const [width,height]of [[8,8],[6,3],[13,9],[2,1],[17,2]] as const)for(const seed of [1,2]){
  if(target==='p010le'&&width%2)continue;
  const layout=pixelLayout(source,width,height),data=random(layout.bytes,seed*977+width*31+height);
  // Half the 10-bit frames stay in range; the rest keep arbitrary 16-bit words, as rawvideo input may.
  if(seed===1&&facts[source]!.depth===10&&source!=='p010le')for(let i=1;i<data.length;i+=2)data[i]=data[i]!&3;
  const input=frame(source,width,height,data),output=convertVideoFrame(input,target,{maxFrameBytes:1<<16});
  const want=expected(source,target,unpack(source,data,width,height),width),got=unpack(target,Buffer.concat(output.planes),width,height);
  // The P01x converters write src_w / 2 chroma pairs, which is every pair for the even widths accepted here.
  expect(got.map((rows,p)=>rows.map(row=>row.map((v,x)=>want[p]![0]![x]===-1?-1:v))),`${source}->${target} ${width}x${height} ${seed}`).toEqual(want);
  expect(Buffer.from(pack(target,got)).equals(Buffer.concat(output.planes))).toBe(true);
  expect(output.planes.some(plane=>plane.buffer===data.buffer)).toBe(false);expect(input.planes[0]!.buffer).toBe(data.buffer);checked++;
 }
 expect(checked).toBe(22*5*2-3*2*2);
});
it('restates full-range YUV conversions (yuvj names and color_range JPEG): src_range makes luma take the gray branch',()=>{
 let checked=0;
 const yuv=supported.filter(([source,target])=>!source.startsWith('gray')&&!target.startsWith('gray'));
 for(const [source,target]of yuv)for(const [width,height]of [[8,8],[6,3],[14,9]] as const)for(const named of [false,true]){
  // A yuvj name exists only for the eight-bit layouts; other sources carry the range in metadata.
  const yuvj=named&&['yuv420p','yuv422p','yuv444p'].includes(source);if(named&&!yuvj)continue;
  const layout=pixelLayout(source,width,height),data=random(layout.bytes,width*7+height+(named?1:0));
  if(facts[source]!.depth===10&&source!=='p010le')for(let i=1;i<data.length;i+=2)data[i]=data[i]!&3;
  const input={...frame(source,width,height,data,yuvj?{}:{colorRange:2}),pixelFormat:yuvj?source.replace('yuv','yuvj'):source},output=convertVideoFrame(input,target,{maxFrameBytes:1<<16});
  const want=expected(source,target,unpack(source,data,width,height),width,true),got=unpack(target,Buffer.concat(output.planes),width,height);
  expect(got,`${input.pixelFormat}->${target} ${width}x${height}`).toEqual(want);expect(output.pixelFormat).toBe(target);expect(output.metadata.colorRange).toBe(2);checked++;
 }
 // Full range changes only the planar-copy luma: P01x wrappers and the identity scaler give the limited-range result.
 const limited=(source:string,target:string)=>{const data=random(pixelLayout(source,8,4).bytes,3);return [convertVideoFrame(frame(source,8,4,data),target,{maxFrameBytes:1<<16}),convertVideoFrame(frame(source,8,4,data,{colorRange:2}),target,{maxFrameBytes:1<<16})].map(out=>Buffer.concat(out.planes));};
 for(const [source,target]of [['yuv420p','p010le'],['yuv420p10le','p010le'],['p010le','yuv420p'],['p010le','yuv420p16le']] as const){const [a,b]=limited(source,target);expect(a!.equals(b!),`${source}->${target}`).toBe(true);}
 const [a,b]=limited('yuv420p','yuv420p10le');expect(a!.equals(b!)).toBe(false);
 expect(checked).toBe(16*3+5*3);
});
it('answers format support, geometry refusals, budgets and cancellation explicitly',()=>{
 for(const [source,target]of supported){expect(canConvertPixelFormat(source,target),`${source}->${target}`).toBe(true);expect(pixelConversionStateBytes(source,target,8,6)).toBe(0);}
 for(const [source,target]of [['yuv420p10le','yuv444p10le'],['yuv420p10le','gray10le'],['gray16le','yuv420p16le'],['yuv420p10le','rgb24'],['rgba','yuv420p10le'],['nv12','p010le'],['p010le','nv12'],['p010le','yuv444p'],['gray16le','gray16be'],['yuv420p10le','yuv420p10le']] as const)
  expect(canConvertPixelFormat(source,target),`${source}->${target}`).toBe(false);
 for(const format of highDepthPixelFormats)expect(canResizePixelFormat(format,format),format).toBe(false);
 expect(pixelConversionRefusal('yuv420p','p010le',7)).toMatch(/odd width/);expect(pixelConversionRefusal('yuv420p','p010le',8)).toBeNull();expect(pixelConversionRefusal('yuv420p','rgb24',7)).toBeNull();
 expect(()=>pixelConversionStateBytes('yuv420p10le','p010le',5,4)).toThrow(/odd width/);
 const ten=frame('yuv420p10le',5,4,random(pixelLayout('yuv420p10le',5,4).bytes,3));
 expect(()=>convertVideoFrame(ten,'p010le',{maxFrameBytes:1<<16})).toThrow(PixelConversionError);
 // Full-range YUV converts (luma like gray, see the full-range restatement); pairs without a converter stay refused.
 expect(convertVideoFrame({...ten,metadata:{colorRange:2}},'yuv420p',{maxFrameBytes:1<<16}).metadata.colorRange).toBe(2);
 expect(()=>convertVideoFrame({...frame('yuv420p',4,4,random(24,5)),pixelFormat:'yuvj420p'},'gray10le',{maxFrameBytes:1<<16})).toThrow(/not implemented/);
 expect(()=>convertVideoFrame(ten,'yuv420p',{maxFrameBytes:16})).toThrow(/allocation limit/);
 expect(()=>convertVideoFrame({...ten,linesizes:[9,6,6]},'yuv420p',{maxFrameBytes:1<<16})).toThrow(/stride or storage/);
 expect(()=>convertVideoFrame({...ten,planes:ten.planes.slice(0,2)},'yuv420p',{maxFrameBytes:1<<16})).toThrow(/plane count/);
 expect(()=>convertVideoFrame(ten,'yuv420p',{maxFrameBytes:1<<16,arithmetic:'bogus' as never})).toThrow(/arithmetic/);
 const controller=new AbortController();controller.abort();expect(()=>convertVideoFrame(ten,'yuv420p',{maxFrameBytes:1<<16,signal:controller.signal})).toThrow();
});
it('negotiates high bit depth links only through the sample-size agnostic operators and the unscaled converter',()=>{
 const stages=(chain:string,format:string,target?:string)=>compileVideoFilterChain(chain).plan(format,8,6,target?{outputPixelFormat:target}:{}).stages.map(stage=>`${stage.operation??'scale'}:${stage.pixelFormat}`);
 expect(stages('hflip,vflip,crop=4:4,copy,null','yuv420p10le')).toEqual(['hflip:yuv420p10le','vflip:yuv420p10le','crop:yuv420p10le']);
 expect(stages('format=p010le','yuv420p')).toEqual(['scale:p010le']);expect(stages('format=yuv420p,hflip','p010le')).toEqual(['scale:yuv420p','hflip:yuv420p']);
 expect(stages('format','gray16le')).toEqual([]);expect(stages('hflip','gray10le','gray')).toEqual(['hflip:gray10le','scale:gray']);
 expect(stages('scale=8:6','yuv444p10le','yuv444p')).toEqual(['scale:yuv444p']);
 expect(()=>stages('unsharp','yuv420p10le')).toThrow('Video filter unsharp input negotiates yuv420p10le, which is not implemented');
 expect(()=>stages('negate','gray16le')).toThrow('Video filter negate input negotiates a conversion from gray16le, which is not implemented');
 expect(()=>stages('format=yuv420p10le,hue','yuv420p')).toThrow('Video filter hue input negotiates yuv420p10le, which is not implemented');
 expect(()=>stages('scale=4:4','yuv420p10le')).toThrow('Scale pixel format is not implemented');
 expect(()=>stages('null','yuv420p10le','rgb24')).toThrow('Scale pixel format is not implemented');
 expect(()=>stages('format=p010le','yuv420p').length).not.toThrow();
 // Plan-time geometry refusal of p010 output at odd widths.
 expect(()=>compileVideoFilterChain('format=p010le').plan('yuv420p',7,6)).toThrow(/odd width/);
});
