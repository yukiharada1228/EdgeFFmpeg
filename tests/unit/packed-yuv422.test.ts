import {expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {canConvertPixelFormat,canResizePixelFormat,convertVideoFrame,resizeVideoFrame,pixelConversionStateBytes,pixelResizeStateBytes,PixelConversionError,PixelResizeError,packedYuv422Formats,isPackedYuv422,packedYuvConversionRefusal,packedYuvSliceDependent,effectivePackedScaler} from '@edge-ffmpeg/swscale';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {parseSwsScaler} from '../../packages/avformat/src/video-output/sws-flags.js';
/**
 * Independent restatement: a packed row is a list of macropixels, each written out by name (the pixdesc comp offsets:
 * yuyv422 Y0 U Y1 V, uyvy422 U Y0 V Y1, yvyu422 Y0 V Y1 U). Planes are plain number grids.
 */
const order:Record<string,readonly string[]>={yuyv422:['Y0','U','Y1','V'],uyvy422:['U','Y0','V','Y1'],yvyu422:['Y0','V','Y1','U']};
interface Yuv {y:number[][];u:number[][];v:number[][]}
function readPacked(format:string,data:Uint8Array,width:number,height:number):Yuv{
 const names=order[format]!,pairs=Math.ceil(width/2),y:number[][]=[],u:number[][]=[],v:number[][]=[];
 for(let row=0;row<height;row++){
  const ys:number[]=[],us:number[]=[],vs:number[]=[];
  for(let p=0;p<pairs;p++){
   const byName=Object.fromEntries(names.map((name,i)=>[name,data[row*pairs*4+p*4+i]!]));
   ys.push(byName.Y0!);if(2*p+1<width)ys.push(byName.Y1!);us.push(byName.U!);vs.push(byName.V!);
  }
  y.push(ys);u.push(us);v.push(vs);
 }
 return {y,u,v};
}
function writePacked(format:string,planes:Yuv,width:number):number[]{
 const names=order[format]!,out:number[]=[];
 planes.y.forEach((ys,row)=>{for(let p=0;p<width/2;p++){const byName:Record<string,number>={Y0:ys[2*p]!,Y1:ys[2*p+1]!,U:planes.u[row]![p]!,V:planes.v[row]![p]!};for(const name of names)out.push(byName[name]!);}});
 return out;
}
function readPlanar(data:Uint8Array,width:number,height:number,cw:number,ch:number):Yuv{
 const grid=(offset:number,w:number,h:number)=>Array.from({length:h},(_,y)=>Array.from(data.subarray(offset+y*w,offset+(y+1)*w)));
 const lw=width*height,c=cw*ch;return {y:grid(0,width,height),u:grid(lw,cw,ch),v:grid(lw+c,cw,ch)};
}
const planarBytes=(planes:Yuv)=>[...planes.y.flat(),...planes.u.flat(),...planes.v.flat()];
const random=(length:number,seed:number)=>{const out=new Uint8Array(length);for(let i=0;i<length;i++){seed=(Math.imul(seed,1103515245)+12345)>>>0;out[i]=i%11===0?255:i%13===0?0:seed>>>16;}return out;};
const frame=(format:string,width:number,height:number,data:Uint8Array,metadata:Record<string,unknown>={}):VideoFrameData=>{const layout=pixelLayout(format,width,height);return {width,height,pixelFormat:format,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:{value:7n,timeBase:{num:1n,den:25n}},metadata};};
const bytes=(output:VideoFrameData)=>Array.from(Buffer.concat(output.planes));
const options={maxFrameBytes:1<<20};
/** initFilter SWS_POINT positions with centred sites: ((xInc >> 1) + i * xInc) >> 16, identity when |xInc - 0x10000| < 10. */
const point=(src:number,dst:number)=>{const inc=Math.floor((src*65536+(dst>>1))/dst);return Array.from({length:dst},(_,i)=>Math.abs(inc-65536)<10?Math.min(i,src-1):Math.min(src-1,Math.floor((Math.floor(inc/2)+i*inc)/65536)));};
const sample=(grid:number[][],rows:readonly number[],columns:readonly number[])=>rows.map(y=>columns.map(x=>grid[y]![x]!));

it('lays out the packed 4:2:2 formats as one plane of whole macropixels (odd widths padded like av_image_fill_linesizes)',()=>{
 expect(packedYuv422Formats).toEqual(['yuyv422','uyvy422','yvyu422']);
 for(const format of packedYuv422Formats){
  expect(isPackedYuv422(format)).toBe(true);
  for(const [width,height,row] of [[8,6,16],[7,5,16],[1,1,4],[2,3,4],[33,2,68]] as const){
   const layout=pixelLayout(format,width,height);expect(layout.planes.length).toBe(1);expect(layout.planes[0]!.rowBytes).toBe(row);expect(layout.bytes).toBe(row*height);
  }
 }
 expect(isPackedYuv422('yuv422p')).toBe(false);expect(isPackedYuv422('y210le')).toBe(false);
 // rawvideo decode/encode keeps the bytes of every macropixel, the padded one included.
 for(const format of packedYuv422Formats){
  const data=random(pixelLayout(format,7,3).bytes,format.length),decoded=decodeRawVideo({streamIndex:0,data,pts:2n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width:7,height:3},options);
  expect(decoded.pixelFormat).toBe(format);expect(decoded.linesizes).toEqual([16]);
  expect(Array.from(encodeRawVideo(decoded,{num:25n,den:1n},options).data)).toEqual(Array.from(data));
 }
});

it('answers format support and refuses undefined geometry, unported profiles and scalers before pixel access',()=>{
 for(const packed of packedYuv422Formats)for(const other of ['yuv420p','yuv422p','yuv444p','gray','rgb24','rgba',...packedYuv422Formats]){
  expect(canConvertPixelFormat(packed,other),`${packed}->${other}`).toBe(true);expect(canConvertPixelFormat(other,packed),`${other}->${packed}`).toBe(true);
  expect(canResizePixelFormat(packed,other)).toBe(true);expect(canResizePixelFormat(other,packed)).toBe(true);
 }
 for(const other of ['nv12','bgr24','yuva420p','yuv420p10le','gbrp','pal8']){expect(canConvertPixelFormat('yuyv422',other),other).toBe(false);expect(canConvertPixelFormat(other,'uyvy422'),other).toBe(false);}
 expect(packedYuvConversionRefusal('yuv420p','yuyv422',8,6,8,6)).toBeNull();
 expect(packedYuvConversionRefusal('yuv420p','yuyv422',7,6,7,6)).toMatch(/odd output width/);
 expect(packedYuvConversionRefusal('yuyv422','yuyv422',7,6,7,6)).toBeNull();
 expect(packedYuvConversionRefusal('yuyv422','uyvy422',8,6,7,6)).toMatch(/odd output width/);
 expect(packedYuvConversionRefusal('yuyv422','yuv420p',8,5,8,5)).toMatch(/odd height/);
 expect(packedYuvConversionRefusal('uyvy422','yuv420p',8,5,8,5)).toMatch(/odd height/);
 expect(packedYuvConversionRefusal('yvyu422','yuv420p',8,5,8,5)).toBeNull();
 expect(packedYuvConversionRefusal('yuyv422','yuv420p',8,5,8,6)).toBeNull();
 expect(packedYuvConversionRefusal('yuyv422','rgb24',8,6,8,6,'bicubic','x86_64')).toMatch(/x86/);
 expect(packedYuvConversionRefusal('yuyv422','yuv422p',8,6,8,6,'bicubic','x86_64')).toBeNull();
 expect(packedYuvConversionRefusal('yuyv422','rgb24',8,6,12,6,'bilinear','scalar')).toMatch(/aarch64/);
 expect(packedYuvConversionRefusal('yuyv422','rgb24',8,6,12,6,'area' as never)).toMatch(/area scaler/);
 expect(packedYuvConversionRefusal('yuyv422','nv12',8,6,8,6)).toMatch(/not implemented/);
 // -sws_flags: a single plain algorithm constant, bicubic when absent; everything else is refused.
 expect(parseSwsScaler(null)).toBe('bicubic');for(const name of ['bicubic','bilinear','fast_bilinear','neighbor'])expect(parseSwsScaler(name)).toBe(name);
 for(const value of ['point','area','lanczos','bicubic+accurate_rnd','+bilinear','full_chroma_int','4','',' bilinear','Bilinear'])expect(()=>parseSwsScaler(value),value).toThrow(/is not implemented/);
 expect(effectivePackedScaler('fast_bilinear',7,16)).toBe('bilinear');expect(effectivePackedScaler('fast_bilinear',16,8)).toBe('bilinear');expect(effectivePackedScaler('fast_bilinear',8,9)).toBe('fast_bilinear');
 // Only the LQ yuv420p interleaver of four or more rows depends on the slice split.
 expect(packedYuvSliceDependent('yuv420p','yuyv422',8,4,8,4,'neighbor')).toBe(true);expect(packedYuvSliceDependent('yuv420p','uyvy422',16,4,16,4,'fast_bilinear')).toBe(true);
 expect(packedYuvSliceDependent('yuv420p','yuyv422',8,3,8,3,'neighbor')).toBe(false);expect(packedYuvSliceDependent('yuv420p','yuyv422',8,4,8,4,'bilinear')).toBe(false);
 expect(packedYuvSliceDependent('yuv420p','yvyu422',8,4,8,4,'neighbor')).toBe(false);expect(packedYuvSliceDependent('yuv420p','yuyv422',8,4,8,4,'fast_bilinear')).toBe(false);
 expect(pixelConversionStateBytes('yuyv422','yuv422p',8,6)).toBe(0);expect(pixelConversionStateBytes('yuyv422','yuyv422',8,6)).toBe(0);
 expect(pixelConversionStateBytes('yuyv422','rgb24',8,6)).toBeGreaterThan(0);expect(pixelResizeStateBytes('gray',8,6,12,9,'uyvy422','aarch64',undefined,'bilinear')).toBeGreaterThan(0);
 expect(()=>pixelConversionStateBytes('yuv420p','yuyv422',7,6)).toThrow(PixelConversionError);
 expect(()=>pixelResizeStateBytes('yuyv422',8,5,8,5,'yuv420p')).toThrow(PixelResizeError);
 const input=frame('yuyv422',8,6,random(96,1));
 expect(()=>convertVideoFrame(frame('yuv420p',7,6,random(pixelLayout('yuv420p',7,6).bytes,2)),'yuyv422',options)).toThrow(/odd output width/);
 expect(()=>convertVideoFrame(input,'rgb24',{maxFrameBytes:16})).toThrow(/allocation limit/);
 expect(()=>convertVideoFrame(input,'rgb24',{...options,maxStateBytes:8})).toThrow(/state exceeds/);
 expect(()=>convertVideoFrame({...input,linesizes:[8]},'yuv420p',options)).toThrow(/stride or storage/);
 expect(()=>convertVideoFrame({...input,planes:[]},'yuv420p',options)).toThrow(/plane count/);
 expect(()=>convertVideoFrame({...input,metadata:{colorRange:2}},'yuv420p',options)).toThrow(/Full-range/);
 expect(()=>convertVideoFrame(input,'yuv420p',{...options,filterThreads:0})).toThrow(/thread profile/);
 const aborted=new AbortController();aborted.abort();expect(()=>convertVideoFrame(input,'yuv420p',{...options,signal:aborted.signal})).toThrow();
});

it('runs the unscaled converters ff_get_unscaled_swscale selects (copy, yuyv/uyvy to yuv420p and yuv422p, yuv422p interleave)',()=>{
 for(const [width,height]of [[8,6],[7,4],[16,2],[2,2],[1,2]] as const)for(const format of packedYuv422Formats){
  const data=random(pixelLayout(format,width,height).bytes,width*height+format.length),input=frame(format,width,height,data),planes=readPacked(format,data,width,height);
  // packedCopyWrapper.
  expect(bytes(convertVideoFrame(input,format,options))).toEqual(Array.from(data));
  // yuyvtoyuv422/uyvytoyuv422 (and the generic scaler's identity filters for yvyu422): a plain unpack.
  expect(bytes(convertVideoFrame(input,'yuv422p',options)),`${format}->yuv422p`).toEqual(planarBytes(planes));
  // yuyvtoyuv420/uyvytoyuv420: each chroma row is the truncating average of a row pair (yvyu422 takes the generic scaler).
  if(format!=='yvyu422'){
   const average=(grid:number[][])=>Array.from({length:height/2},(_,c)=>grid[2*c]!.map((value,x)=>(value+grid[2*c+1]![x]!)>>1));
   expect(bytes(convertVideoFrame(input,'yuv420p',options)),`${format}->yuv420p`).toEqual(planarBytes({y:planes.y,u:average(planes.u),v:average(planes.v)}));
  }
 }
 for(const [width,height]of [[8,6],[16,3],[2,1]] as const)for(const format of packedYuv422Formats){
  const source=random(pixelLayout('yuv422p',width,height).bytes,width+height),planes=readPlanar(source,width,height,width/2,height);
  // yuv422pToYuy2Wrapper/yuv422pToUyvyWrapper, and for yvyu422 the generic scaler's one-tap writer (buf + 64) >> 7.
  expect(bytes(convertVideoFrame(frame('yuv422p',width,height,source),format,options)),`yuv422p->${format}`).toEqual(writePacked(format,planes,width));
  // Packed to packed: yuy2ToY/UV readers then yuv2packed1 with unscaled filters, a reorder of the same samples.
  for(const target of packedYuv422Formats)if(target!==format){
   const packed=Uint8Array.from(writePacked(format,planes,width));
   expect(bytes(convertVideoFrame(frame(format,width,height,packed),target,options)),`${format}->${target}`).toEqual(writePacked(target,planes,width));
  }
 }
});

it('interleaves yuv420p with the LQ converter under neighbor and fast_bilinear, per slice like graph.c',()=>{
 for(const [width,height]of [[8,6],[16,9],[12,7],[10,13]] as const)for(const format of ['yuyv422','uyvy422'])for(const threads of [1,2,3,4,16]){
  const source=random(pixelLayout('yuv420p',width,height).bytes,width*3+height),planes=readPlanar(source,width,height,width/2,Math.ceil(height/2));
  // yv12toyuy2 advances chroma after odd slice rows; each slice starts at chroma row sliceY >> 1.
  const slice=Math.ceil(height/threads),rows=Array.from({length:height},(_,y)=>{const start=y-y%slice;return (start>>1)+((y-start)>>1);});
  const expected=writePacked(format,{y:planes.y,u:rows.map(r=>planes.u[r]!),v:rows.map(r=>planes.v[r]!)},width);
  for(const scaler of ['neighbor','fast_bilinear'] as const){
   if(scaler==='fast_bilinear'&&width<=8)continue;
   expect(bytes(convertVideoFrame(frame('yuv420p',width,height,source),format,{...options,scaler,filterThreads:threads})),`${format}/${width}x${height}/${threads}/${scaler}`).toEqual(expected);
  }
 }
});

it('scales through the generic scaler: point sampling, the yuv2422_2 and yuv2422_1 two-tap writers and the fast scaler',()=>{
 // SWS_POINT: every stage is an index mapping; the one-tap writers round (x * 128 + 64) >> 7 back to x.
 for(const [sw,sh,dw,dh]of [[8,4,12,6],[16,6,6,4],[8,8,8,3],[10,2,4,5]] as const)for(const format of packedYuv422Formats){
  const data=random(pixelLayout(format,sw,sh).bytes,sw*dw+sh),planes=readPacked(format,data,sw,sh),rows=point(sh,dh);
  const scaled={y:sample(planes.y,rows,point(sw,dw)),u:sample(planes.u,rows,point(sw/2,dw/2)),v:sample(planes.v,rows,point(sw/2,dw/2))};
  for(const target of packedYuv422Formats)expect(bytes(resizeVideoFrame(frame(format,sw,sh,data),dw,dh,{...options,outputPixelFormat:target,scaler:'neighbor'})),`${format}->${target} ${sw}x${sh}->${dw}x${dh}`).toEqual(writePacked(target,scaled,dw));
  const chromaRows=point(sh,Math.ceil(dh/2));
  expect(bytes(resizeVideoFrame(frame(format,sw,sh,data),dw,dh,{...options,outputPixelFormat:'yuv420p',scaler:'neighbor'})),`${format}->yuv420p`).toEqual(planarBytes({y:scaled.y,u:sample(planes.u,chromaRows,point(sw/2,dw/2)),v:sample(planes.v,chromaRows,point(sw/2,dw/2))}));
 }
 // SWS_BILINEAR 2x vertical upscale: two-tap filters (1024, 3072)/(3072, 1024) with folded borders reach yuv2422_2, which
 // drops the rounding term: (3a + b) >> 2 where the planar writer would give (3a + b + 2) >> 2.
 const upscale=(grid:number[][])=>Array.from({length:2*grid.length},(_,i)=>{const k=i>>1;if(i===0)return grid[0]!.slice();if(i===2*grid.length-1)return grid[grid.length-1]!.slice();const [a,b,wa,wb]=i&1?[grid[k]!,grid[k+1]!,3,1]:[grid[k-1]!,grid[k]!,1,3];return a.map((value,x)=>(wa*value+wb*b[x]!)>>2);});
 for(const format of packedYuv422Formats){
  const data=random(pixelLayout(format,8,4).bytes,format.length*5),planes=readPacked(format,data,8,4);
  expect(bytes(resizeVideoFrame(frame(format,8,4,data),8,8,{...options,outputPixelFormat:'uyvy422',scaler:'bilinear'})),format).toEqual(writePacked('uyvy422',{y:upscale(planes.y),u:upscale(planes.u),v:upscale(planes.v)},8));
 }
 // yuv420p to a packed frame of the same size under SWS_BILINEAR: one-tap luma, two-tap chroma (from four chroma rows up;
 // initFilter caps the size at srcH - 2), so yuv2422_1 takes the first chroma line below uvalpha 2048 and the rounded average
 // of both lines from it on: row 0 is (4096, 0), odd rows (3072, 1024), even rows (1024, 3072) and the last (0, 4096).
 for(const [width,height]of [[8,8],[12,10],[6,12]] as const){
  const source=random(pixelLayout('yuv420p',width,height).bytes,width*height),planes=readPlanar(source,width,height,width/2,height/2);
  const average=(a:number[],b:number[])=>a.map((value,x)=>(value+b[x]!+1)>>1);
  const chroma=(grid:number[][])=>Array.from({length:height},(_,i)=>{const k=i>>1;if(i===0)return grid[0]!.slice();if(i===height-1)return average(grid[k-1]!,grid[k]!);return i&1?grid[k]!.slice():average(grid[k-1]!,grid[k]!);});
  // Tiny chroma heights (below four rows) collapse to one tap: every row reads chroma row i >> 1.
  const tiny=random(pixelLayout('yuv420p',4,6).bytes,17),small=readPlanar(tiny,4,6,2,3),rows=[0,0,1,1,2,2];
  expect(bytes(convertVideoFrame(frame('yuv420p',4,6,tiny),'yuyv422',{...options,scaler:'bilinear'}))).toEqual(writePacked('yuyv422',{y:small.y,u:rows.map(r=>small.u[r]!),v:rows.map(r=>small.v[r]!)},4));
  expect(bytes(convertVideoFrame(frame('yuv420p',width,height,source),'yvyu422',{...options,scaler:'bilinear'})),`${width}x${height}`).toEqual(writePacked('yvyu422',{y:planes.y,u:chroma(planes.u),v:chroma(planes.v)},width));
 }
 // ff_hcscale_fast_c weighs (xalpha ^ 127) + xalpha = 127, so unscaled chroma loses a step; the tail loop repeats * 128.
 const data=Uint8Array.from({length:16*2*2},(_,i)=>[10,255,20,200][i%4]!);
 const fast=Array.from(Buffer.concat(convertVideoFrame(frame('yuyv422',16,2,data),'yvyu422',{...options,scaler:'fast_bilinear'}).planes));
 expect(fast.slice(0,8)).toEqual([10,198,20,253,10,198,20,253]);expect(fast.slice(28,32)).toEqual([10,200,20,255]);
 // Gray sources: lumRangeFromJpeg on the intermediate, chroma filled with 1 << 14 (128 after every writer).
 const gray=random(8*2,3),limited=Array.from(gray,v=>(((v*128*14071+33561472)>>14)+64)>>7);
 expect(bytes(convertVideoFrame(frame('gray',8,2,gray),'yuyv422',options))).toEqual(writePacked('yuyv422',{y:[limited.slice(0,8),limited.slice(8)],u:[[128,128,128,128],[128,128,128,128]],v:[[128,128,128,128],[128,128,128,128]]},8));
});

it('keeps timestamps and scales the sample aspect ratio, and runs packed links through the linear filter plan',()=>{
 const data=random(pixelLayout('uyvy422',8,6).bytes,9),input=frame('uyvy422',8,6,data,{sampleAspectRatio:{num:1n,den:1n}});
 const out=resizeVideoFrame(input,16,6,{...options,outputPixelFormat:'yuyv422'});expect(out.pts).toEqual({value:7n,timeBase:{num:1n,den:25n}});expect(out.metadata.sampleAspectRatio).toEqual({num:1n,den:2n});
 expect(out.linesizes).toEqual([32]);
 // format, vflip, null and copy keep packed links; scale converts them; other operators refuse them at plan time.
 const vflip=compileVideoFilterChain('format=uyvy422,vflip,null,copy').plan('uyvy422',8,6);
 const flipped=vflip.apply(input,{maxFrameBytes:1<<16,maxStateBytes:1<<16});expect(vflip.pixelFormat).toBe('uyvy422');
 expect(Array.from(flipped.planes[0]!)).toEqual(Array.from({length:6},(_,y)=>Array.from(data.subarray((5-y)*16,(6-y)*16))).flat());vflip.dispose();
 const converted=compileVideoFilterChain('format=yuyv422').plan('yuv422p',8,6);expect(converted.pixelFormat).toBe('yuyv422');
 const planar=random(pixelLayout('yuv422p',8,6).bytes,4);expect(Array.from(converted.apply(frame('yuv422p',8,6,planar),{maxFrameBytes:1<<16,maxStateBytes:1<<16}).planes[0]!)).toEqual(writePacked('yuyv422',readPlanar(planar,8,6,4,6),8));converted.dispose();
 const scaled=compileVideoFilterChain('scale=4:6,format=yuv422p').plan('yuyv422',8,6);expect(scaled.pixelFormat).toBe('yuv422p');expect(scaled.width).toBe(4);scaled.dispose();
 expect(()=>compileVideoFilterChain('il').plan('yuyv422',8,6)).toThrow(/il input negotiates yuyv422, which is not implemented/);
 // Operators whose native lists lack the packed layouts get an automatic conversion instead.
 const swapped=compileVideoFilterChain('swapuv').plan('yuyv422',8,6);expect(swapped.pixelFormat).toBe('yuv422p');swapped.dispose();
 expect(()=>compileVideoFilterChain('format=yuyv422,field').plan('yuv420p',8,6)).toThrow(/field input negotiates yuyv422/);
 expect(()=>compileVideoFilterChain('format=yuyv422').plan('yuv420p',7,6)).toThrow(/odd output width/);
});
