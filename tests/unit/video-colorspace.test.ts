import {expect,it} from 'vitest';
import {compileVideoFilterChain,compileVideoFilterGraph,videoOperator} from '@edge-ffmpeg/avfilter';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {ColorspaceConfigurationError,checkColorspaceLink,colorspaceConversion,colorspaceFrameProperties,colorspaceGeometry,colorspaceOperator,colorspacePixelFormats,colorspaceVideoFrame,configureColorspace,parseColorspaceOptions,validateColorspace} from '../../packages/avfilter/src/video-ops/colorspace.js';
import type {ColorspaceConfiguration,ColorspaceStep} from '../../packages/avfilter/src/video-ops/colorspace.js';

const depthOf=(format:string)=>format.endsWith('10le')?10:format.endsWith('12le')?12:8;
const subsampling=(format:string)=>{const ss=format.replace(/^yuvj/,'yuv').slice(3,6);return {w:ss==='444'?0:1,h:ss==='420'?1:0};};
/** A frame with padded strides and LCG samples below 2^depth (little-endian for the ten-bit layouts). */
const frame=(pixelFormat:string,width:number,height:number,seed=7,metadata:Record<string,unknown>={}):VideoFrameData=>{
 const layout=pixelLayout(pixelFormat,width,height),depth=depthOf(pixelFormat),bytes=depth>8?2:1;let state=seed*7919+17;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+bytes*((index*5)%3),data=new Uint8Array(stride*(plane.height-1)+plane.rowBytes);
  for(let i=0;i+bytes<=data.length;i+=bytes){state=(Math.imul(state,1664525)+1013904223)>>>0;const v=(state>>>8)&((1<<depth)-1);data[i]=v&255;if(bytes===2)data[i+1]=v>>8;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(p=>p.data),linesizes:planes.map(p=>p.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{...metadata}};
};
const fnv=(a:Int16Array)=>{let h=2166136261;for(const v of a){h^=v&0xffff;h=Math.imul(h,16777619)>>>0;}return h>>>0;};
/** The create_filtergraph state in the layout the verification harness prints (the pinned vf_colorspace.c compiled with the
 * reference build's flags and linked against its libavfilter.a, fed the same AVFrame properties). */
const describe=(r:ColorspaceConfiguration)=>{
 const p=r.output;let s=`OK props=${p.primaries},${p.trc},${p.space},${p.range} flags=${+r.rgb2rgbPassthrough},${+r.lrgb2lrgbPassthrough},${+r.yuv2yuvPassthrough},${+r.yuv2yuvFastmode}`;
 if(!r.yuv2yuvPassthrough){s+=` off=${r.yuvOffset[0]},${r.yuvOffset[1]}`;s+=r.yuv2yuvFastmode?` y2y,${[...r.yuv2yuv!].join(',')}`:` y2r,${[...r.yuv2rgb!].join(',')} r2y,${[...r.rgb2yuv!].join(',')}`;}
 if(!r.rgb2rgbPassthrough){if(!r.lrgb2lrgbPassthrough)s+=` l2l,${[...r.lrgb2lrgb!].join(',')}`;s+=` lin=${fnv(r.lin!)} delin=${fnv(r.delin!)}`;}
 return s;
};

it('parses colorspace_options: defaults, shorthand, unit constants, numbers and Native option errors',()=>{
 expect(parseColorspaceOptions('all=bt709')).toEqual({name:'colorspace',all:5,space:2,range:0,primaries:2,trc:2,format:null,fast:false,dither:0,wpadapt:0,clipgamut:0,iall:0,ispace:2,irange:0,iprimaries:2,itrc:2});
 expect(Object.isFrozen(parseColorspaceOptions('all=bt709'))).toBe(true);
 // Shorthand order: all, space, range, primaries, trc, format, fast, dither, wpadapt, clipgamut, iall, ...
 expect(parseColorspaceOptions('bt2020:bt709:pc:bt709:srgb:yuv444p10:1:fsb:vonkries:rgb:bt601-6-625')).toMatchObject({all:8,space:1,range:2,primaries:1,trc:13,format:'yuv444p10le',fast:true,dither:1,wpadapt:1,clipgamut:1,iall:4});
 expect(parseColorspaceOptions('space=bt2020ncl:trc=gamma28:primaries=ebu3213:range=mpeg:irange=jpeg:ispace=10:iprimaries=vgamut:itrc=xvycc')).toMatchObject({space:9,trc:5,primaries:22,range:1,irange:2,ispace:10,iprimaries:256,itrc:11});
 expect(parseColorspaceOptions('space=gbr').space).toBe(0);expect(parseColorspaceOptions('space=ycgco').space).toBe(8);
 expect(parseColorspaceOptions('all=5:format=62').format).toBe('yuv420p10le');expect(parseColorspaceOptions('all=bt709:format=yuv422p12').format).toBe('yuv422p12le');
 expect(parseColorspaceOptions('all=bt709:fast=true:wpadapt=identity:dither=none').fast).toBe(true);
 expect(parseColorspaceOptions('all=bt709:format=-1').format).toBeNull();
 for(const [args,code,message] of [
  ['all=bt709:itrc=log100',234,"Error applying option 'itrc' to filter 'colorspace': Invalid argument"],
  ['all=9',222,"Error applying option 'all' to filter 'colorspace': Result too large"],
  ['all=bt709:range=3',222,"Error applying option 'range' to filter 'colorspace': Result too large"],
  ['all=bt709:ispace=23',222,"Error applying option 'ispace' to filter 'colorspace': Result too large"],
  ['all=bt709:format=162',222,"Error applying option 'format' to filter 'colorspace': Result too large"],
  ['all=bt709:fast=2',234,"Error applying option 'fast' to filter 'colorspace': Invalid argument"],
  ['all=bt709:foo=1',8,"Error applying option 'foo' to filter 'colorspace': Option not found"],
  // init(): the output colorspace needs luma coefficients.
  ['range=pc',234,'Please specify output colorspace'],
  ['space=3',234,'Unsupported output colorspace 3 (reserved)'],
  ['space=ictcp'.replace('ictcp','14'),234,'Unsupported output colorspace 14 (ictcp)'],
 ] as const)expect(()=>parseColorspaceOptions(args),args).toThrow(expect.objectContaining({message,exitCode:code}));
 // Refusals: the timeline and pixel formats outside the nine named ones (Native accepts any AVPixelFormat number).
 expect(()=>parseColorspaceOptions('all=bt709:enable=1')).toThrow(expect.objectContaining({exitCode:1,message:'colorspace timeline (enable) is not implemented'}));
 expect(()=>parseColorspaceOptions('all=bt709:format=12')).toThrow(/colorspace format=12 .* is not implemented/);
 expect(()=>parseColorspaceOptions("all='bt709'")).toThrow(/Quoted or escaped colorspace options are not implemented/);
});

it('reproduces create_filtergraph exactly as the compiled pinned vf_colorspace.c does',()=>{
 const step=(args:string)=>parseColorspaceOptions(args);
 const cases:readonly (readonly [ColorspaceStep,string,string,{primaries:number;trc:number;space:number;range:number},string])[]=[
  [step('all=bt709:iall=bt601-6-625'),'yuv420p','yuv420p',{primaries:2,trc:2,space:2,range:0},'OK props=1,1,1,0 flags=0,0,0,0 off=16,16 y2r,16758,0,22970,16758,-5638,-11700,16758,29032,0 r2y,3405,11456,1157,-1877,-6315,8192,8192,-7441,-751 l2l,17106,-722,0,0,16384,0,0,193,16191 lin=956229083 delin=536617161'],
  [step('all=bt2020:iall=bt709'),'yuv420p','yuv420p10le',{primaries:2,trc:2,space:2,range:1},'OK props=9,14,9,1 flags=0,0,0,0 off=16,64 y2r,16758,0,25802,16758,-3069,-7670,16758,30402,0 r2y,4208,10860,950,-2288,-5904,8192,8192,-7533,-659 l2l,10279,5395,710,1132,15066,186,269,1442,14673 lin=956229083 delin=536617161'],
  [step('all=bt709:iall=bt709:range=tv:fast=1'),'yuv444p','yuv444p',{primaries:2,trc:2,space:2,range:2},'OK props=1,1,1,1 flags=1,1,0,1 off=0,16 y2y,14071,0,0,0,14392,0,0,0,14392'],
  [step('all=bt470m:iall=smpte240m:wpadapt=identity'),'yuv420p','yuv420p',{primaries:2,trc:2,space:2,range:0},'OK props=4,4,6,0 flags=0,0,0,0 off=16,16 y2r,16758,0,25821,16758,-3713,-7809,16758,29917,0 r2y,4789,9403,1826,-2765,-5427,8192,8192,-6860,-1332 l2l,10798,4982,747,624,17724,-731,249,661,14673 lin=2361865413 delin=1919785092'],
 ];
 for(const [s,input,output,props,expected] of cases)expect(describe(configureColorspace(s,input,output,props)!),expected).toBe(expected);
 // The Native check order: input primaries first, then output, transfer, colorspace.
 const fail=(args:string,props:{primaries:number;trc:number;space:number;range:number},message:string)=>expect(()=>configureColorspace(step(args),'yuv420p','yuv420p',props)).toThrow(new ColorspaceConfigurationError(message));
 fail('all=bt709',{primaries:2,trc:2,space:2,range:0},'Unsupported input primaries 2 (unknown)');
 fail('space=bt709:iall=bt709',{primaries:2,trc:2,space:2,range:0},'Please specify output primaries');
 fail('space=bt709:primaries=bt709:iall=bt709',{primaries:2,trc:2,space:2,range:0},'Please specify output transfer characteristics');
 fail('all=bt709:iall=bt709:trc=vlog',{primaries:2,trc:2,space:2,range:0},'Unsupported output transfer characteristics 256 (vlog)');
 fail('all=bt709:iall=bt709:primaries=13',{primaries:2,trc:2,space:2,range:0},'Unsupported output primaries 13 ((null))');
 fail('all=bt709:iprimaries=bt709',{primaries:2,trc:16,space:2,range:0},'Unsupported input transfer characteristics 16 (smpte2084)');
 fail('all=bt709:iprimaries=bt709:itrc=bt709',{primaries:2,trc:2,space:11,range:0},'Unsupported input colorspace 11 (smpte2085)');
 // Plan time: the checks stop at the first property the frame decides.
 expect(configureColorspace(step('all=bt709'),'yuv420p','yuv420p',null)).toBeNull();
 expect(()=>configureColorspace(step('all=bt709:iall=bt709:trc=vlog'),'yuv420p','yuv420p',null)).toThrow('Unsupported output transfer characteristics 256 (vlog)');
 // out->color_range is the frame's own range unless range= is set (irange changes only the input side).
 expect(configureColorspace(step('all=bt709:iall=bt709:irange=tv'),'yuv420p','yuv420p',{primaries:2,trc:2,space:2,range:2})!.output.range).toBe(2);
});

/** Independent restatement of filter_frame's convert() from colorspacedsp_template.c and colorspacedsp_yuv2yuv_template.c,
 * per output sample, from the coefficient tables: int arithmetic wrapping at 32 bits, int16 RGB storage. */
const naive=(input:VideoFrameData,outputFormat:string,c:ColorspaceConfiguration,dither:boolean):Uint8Array[]=>{
 const w=input.width,h=input.height,id=depthOf(input.pixelFormat),od=depthOf(outputFormat),iss=subsampling(input.pixelFormat),oss=subsampling(outputFormat);
 const read=(p:number,x:number,y:number)=>{const d=input.planes[p]!,i=y*input.linesizes[p]!+x*(id>8?2:1);return id>8?d[i]!|d[i+1]!<<8:d[i]!;};
 const layout=pixelLayout(outputFormat,w,h),out=layout.planes.map(plane=>new Uint8Array(plane.bytes));
 const write=(p:number,x:number,y:number,v:number)=>{const i=y*layout.planes[p]!.rowBytes+x*(od>8?2:1);if(od>8){out[p]![i]=v&255;out[p]![i+1]=v>>8;}else out[p]![i]=v;};
 const clip=(v:number,d:number)=>Math.min(Math.max(v,0),(1<<d)-1),c16=(v:number)=>Math.min(Math.max(v,-32768),32767),I=(v:number)=>v|0;
 if(c.yuv2yuvPassthrough){for(let p=0;p<3;p++)for(let y=0;y<(p?h>>iss.h:h);y++)for(let x=0;x<(p?w>>iss.w:w);x++)write(p,x,y,read(p,x,y));return out;}
 if(c.yuv2yuvFastmode){
  const k=c.yuv2yuv!,sh=14+id-od,rnd=1<<(sh-1),uvIn=128<<(id-8),uvOut=rnd+(128<<(od-8+sh));
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const cx=x>>iss.w,cy=y>>iss.h,u=read(1,cx,cy)-uvIn,v=read(2,cx,cy)-uvIn;
   write(0,x,y,clip(I(Math.imul(k[0]!,read(0,x,y)-c.yuvOffset[0])+Math.imul(k[1]!,u)+Math.imul(k[2]!,v)+rnd+(c.yuvOffset[1]<<sh))>>sh,od));
   if(x%(1<<iss.w)===0&&y%(1<<iss.h)===0){write(1,cx,cy,clip(I(Math.imul(u,k[4]!)+Math.imul(v,k[5]!)+uvOut)>>sh,od));write(2,cx,cy,clip(I(Math.imul(u,k[7]!)+Math.imul(v,k[8]!)+uvOut)>>sh,od));}}
  return out;
 }
 const r=new Int16Array(w*h),g=new Int16Array(w*h),b=new Int16Array(w*h),k=c.yuv2rgb!,sh=id-1,rnd=1<<(sh-1),uvIn=128<<(id-8);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const cx=x>>iss.w,cy=y>>iss.h,yy=read(0,x,y)-c.yuvOffset[0],u=read(1,cx,cy)-uvIn,v=read(2,cx,cy)-uvIn,o=y*w+x;
  r[o]=c16(I(Math.imul(yy,k[0]!)+Math.imul(k[2]!,v)+rnd)>>sh);g[o]=c16(I(Math.imul(yy,k[0]!)+Math.imul(k[4]!,u)+Math.imul(k[5]!,v)+rnd)>>sh);b[o]=c16(I(Math.imul(yy,k[0]!)+Math.imul(k[7]!,u)+rnd)>>sh);}
 if(!c.rgb2rgbPassthrough){
  const lut=(t:Int16Array)=>{for(const plane of [r,g,b])for(let i=0;i<plane.length;i++)plane[i]=t[Math.min(Math.max(2048+plane[i]!,0),32767)]!;};
  lut(c.lin!);
  if(!c.lrgb2lrgbPassthrough){const m=c.lrgb2lrgb!;for(let i=0;i<r.length;i++){const v0=r[i]!,v1=g[i]!,v2=b[i]!;
   r[i]=c16(I(Math.imul(m[0]!,v0)+Math.imul(m[1]!,v1)+Math.imul(m[2]!,v2)+8192)>>14);g[i]=c16(I(Math.imul(m[3]!,v0)+Math.imul(m[4]!,v1)+Math.imul(m[5]!,v2)+8192)>>14);b[i]=c16(I(Math.imul(m[6]!,v0)+Math.imul(m[7]!,v1)+Math.imul(m[8]!,v2)+8192)>>14);}}
  lut(c.delin!);
 }
 const m=c.rgb2yuv!,osh=29-od,ornd=1<<(osh-1),uvOut=128<<(od-8),mask=(1<<osh)-1,bw=1<<oss.w,bh=1<<oss.h;
 const luma=(o:number)=>I(Math.imul(r[o]!,m[0]!)+Math.imul(g[o]!,m[1]!)+Math.imul(b[o]!,m[2]!));
 const avg=(p:Int16Array,x:number,y:number)=>{const vals:number[]=[];for(let dy=0;dy<bh;dy++)for(let dx=0;dx<bw;dx++)vals.push(p[(y*bh+dy)*w+x*bw+dx]!);return vals.length===1?vals[0]!:vals.length===2?(vals[0]!+vals[1]!+1)>>1:(vals[0]!+vals[1]!+vals[2]!+vals[3]!+2)>>2;};
 if(!dither){
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)write(0,x,y,clip(c.yuvOffset[1]+(I(luma(y*w+x)+ornd)>>osh),od));
  for(let y=0;y<h/bh;y++)for(let x=0;x<w/bw;x++){const ar=avg(r,x,y),ag=avg(g,x,y),ab=avg(b,x,y);
   write(1,x,y,clip(uvOut+(I(Math.imul(ar,m[3]!)+Math.imul(ag,m[4]!)+Math.imul(ab,m[5]!)+ornd)>>osh),od));write(2,x,y,clip(uvOut+(I(Math.imul(ar,m[5]!)+Math.imul(ag,m[7]!)+Math.imul(ab,m[8]!)+ornd)>>osh),od));}
  return out;
 }
 // Floyd-Steinberg on each plane in the template's visiting order: a 2x2 block per chroma sample for 4:2:0, a row pair per 4:2:2
 // chroma sample, one sample for 4:4:4. Error rows: luma row parity (block row for 4:2:0), chroma row parity.
 const scratch=(n:number)=>[new Map<number,number>(),new Map<number,number>()].map(row=>{for(let x=0;x<n;x++)row.set(x,ornd);return row;});
 const lumaRows=scratch(w),uRows=scratch(w/bw),vRows=scratch(w/bw);
 const step=(rows:Map<number,number>[],row:number,x:number,value:number)=>{const diff=(value&mask)-ornd,add=(rr:Map<number,number>,i:number,d:number)=>rr.set(i,I((rr.get(i)??0)+d));
  add(rows[row]!,x+1,(diff*7+8)>>4);add(rows[row^1]!,x-1,(diff*3+8)>>4);add(rows[row^1]!,x,(diff*5+8)>>4);add(rows[row^1]!,x+1,(diff+8)>>4);rows[row]!.set(x,ornd);};
 for(let cy=0;cy<h/bh;cy++)for(let cx=0;cx<w/bw;cx++){
  for(let dy=0;dy<bh;dy++)for(let dx=0;dx<bw;dx++){const x=cx*bw+dx,y=cy*bh+dy,row=bh===2?dy:y&1,value=I(luma(y*w+x)+lumaRows[row]!.get(x)!);write(0,x,y,clip(c.yuvOffset[1]+(value>>osh),od));step(lumaRows,row,x,value);}
  const ar=avg(r,cx,cy),ag=avg(g,cx,cy),ab=avg(b,cx,cy),row=cy&1;
  const u=I(Math.imul(ar,m[3]!)+Math.imul(ag,m[4]!)+Math.imul(ab,m[5]!)+uRows[row]!.get(cx)!);write(1,cx,cy,clip(uvOut+(u>>osh),od));step(uRows,row,cx,u);
  const v=I(Math.imul(ar,m[5]!)+Math.imul(ag,m[7]!)+Math.imul(ab,m[8]!)+vRows[row]!.get(cx)!);write(2,cx,cy,clip(uvOut+(v>>osh),od));step(vRows,row,cx,v);
 }
 return out;
};
it('converts every layout, depth and kernel like the naive restatement, and writes the output colour properties',()=>{
 const descriptions=['all=bt709:iall=bt601-6-625','all=bt2020:iall=bt709','all=bt709:iall=bt709:range=pc','all=bt709:iall=bt709:irange=pc:range=tv','all=bt2020:iall=bt709:fast=1','all=bt709:iall=bt601-6-525:dither=fsb','all=bt709:iall=bt601-6-625:clipgamut=rgb:wpadapt=vonkries','space=ycgco:primaries=bt709:trc=linear:iall=bt709','space=gbr:primaries=bt709:trc=srgb:iall=bt470m','all=bt709:iall=bt709'];
 let checked=0;
 for(const input of ['yuv420p','yuv422p','yuv444p','yuv420p10le','yuv422p10le','yuv444p10le'])for(const output of [null,'yuv420p','yuv444p10le','yuv422p'])for(const args of descriptions){
  const step=parseColorspaceOptions(args+(output?`:format=${output.replace(/le$/,'')}`:'')),source=frame(input,8,6,checked+1),target=output??input;
  const props=colorspaceFrameProperties(source),configuration=configureColorspace(step,input,target,props)!,result=colorspaceVideoFrame(source,step,{maxFrameBytes:1<<16,filterThreads:1});
  expect(result.pixelFormat).toBe(target);expect(result.planes,`${input}/${output}/${args}`).toEqual(naive(source,target,configuration,step.dither===1));
  expect(result.metadata).toMatchObject({colorSpace:configuration.output.space,colorRange:configuration.output.range,colorPrimaries:configuration.output.primaries,colorTransfer:configuration.output.trc});
  expect(result.pts).toEqual(source.pts);checked++;
 }
 expect(checked).toBe(6*4*10);
 // Frame properties come from VideoFrameData.metadata: AVColor numbers or their names; a yuvj frame is full range.
 expect(colorspaceFrameProperties(frame('yuv420p',2,2,1,{colorSpace:1,colorRange:'pc',colorPrimaries:'bt709',colorTransfer:'vlog'}))).toEqual({primaries:1,trc:256,space:1,range:2});
 expect(colorspaceFrameProperties(frame('yuv420p',2,2))).toEqual({primaries:2,trc:2,space:2,range:0});
 expect(()=>colorspaceFrameProperties(frame('yuv420p',2,2,1,{colorSpace:'bogus'}))).toThrow('Invalid colorspace input frame colorSpace');
 const tagged=colorspaceVideoFrame(frame('yuv420p',4,2,3,{colorSpace:5,colorPrimaries:5,colorTransfer:6,colorRange:1}),parseColorspaceOptions('all=bt709'),{maxFrameBytes:1<<16,filterThreads:1});
 expect(tagged.metadata).toMatchObject({colorSpace:1,colorPrimaries:1,colorTransfer:1,colorRange:1});
 // Frame-dependent failures are Native's, at frame time.
 expect(()=>colorspaceVideoFrame(frame('yuv420p',4,2),parseColorspaceOptions('all=bt709'),{maxFrameBytes:1<<16})).toThrow('Unsupported input primaries 2 (unknown)');
},120000);

it('refuses unsupported layouts, slice-threaded dithering, odd sizes, yuvj pass-through and unverified conversions before output',()=>{
 const step=(args:string)=>parseColorspaceOptions(args);
 expect(colorspacePixelFormats).toEqual(['yuv420p','yuv422p','yuv444p','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p12le','yuv422p12le','yuv444p12le','yuvj420p','yuvj422p','yuvj444p']);
 expect(()=>validateColorspace('yuv420p12le',step('all=bt709:iall=bt709'))).toThrow('colorspace input yuv420p12le is not implemented');
 expect(()=>validateColorspace('yuv420p',step('all=bt709:iall=bt709:format=yuv444p12'))).toThrow(/colorspace output format yuv444p12le is not implemented/);
 // convert() runs FFMIN((h + 1) >> 1, threads) jobs sharing one rnd_scratch set: dither=fsb needs a single job.
 expect(()=>validateColorspace('yuv420p',step('all=bt709:iall=bt709:dither=fsb'),{numericProfile:'darwin-arm64',input:{format:'yuv420p',width:8,height:4},filterThreads:16})).toThrow(/dither=fsb over more than one slice thread/);
 expect(()=>validateColorspace('yuv420p',step('all=bt709:iall=bt709:dither=fsb'),{numericProfile:'darwin-arm64',input:{format:'yuv420p',width:8,height:2},filterThreads:16})).not.toThrow();
 expect(()=>validateColorspace('yuv420p',step('all=bt709:iall=bt709:dither=fsb'),{numericProfile:'darwin-arm64',input:{format:'yuv420p',width:8,height:64},filterThreads:1})).not.toThrow();
 expect(()=>colorspaceVideoFrame(frame('yuv420p',8,4),step('all=bt709:iall=bt709:dither=fsb'),{maxFrameBytes:1<<16,filterThreads:2})).toThrow(/dither=fsb over more than one slice thread/);
 expect(()=>validateColorspace('yuv420p',step('all=bt709:iall=bt709:trc=vlog'))).toThrow(expect.objectContaining({message:'Unsupported output transfer characteristics 256 (vlog)',exitCode:234}));
 expect(()=>colorspaceGeometry({format:'yuv420p',width:7,height:4})).toThrow(expect.objectContaining({message:'Invalid odd size (7x4)',exitCode:176}));
 expect(colorspaceGeometry({format:'yuv420p',width:8,height:4})).toEqual({width:8,height:4});
 // av_frame_copy(yuv420p, yuvj420p) fails where create_filtergraph selects pass-through.
 expect(()=>checkColorspaceLink(step('all=bt709:iall=bt709:format=yuv420p'),{format:'yuv420p',negotiatedFormat:'yuvj420p',width:8,height:4})).toThrow(/colorspace format=yuv420p on a yuvj420p input is not implemented/);
 expect(()=>checkColorspaceLink(step('all=bt709:format=yuv420p'),{format:'yuvj420p',width:8,height:4})).toThrow(/on a yuvj420p input/);
 expect(()=>checkColorspaceLink(step('all=bt709:iall=bt601-6-625:format=yuv420p'),{format:'yuvj420p',width:8,height:4})).not.toThrow();
 expect(()=>checkColorspaceLink(step('all=bt709:iall=bt709:format=yuv444p'),{format:'yuvj420p',width:8,height:4})).not.toThrow();
 // Downstream conversions reading the written colour properties.
 expect(colorspaceConversion(step('all=bt709:iall=bt709'),'yuv420p','rgb24')).toBeUndefined();
 expect(colorspaceConversion(step('all=bt2020:iall=bt709:range=pc'),'yuv444p','gbrp')).toBeUndefined();
 expect(colorspaceConversion(step('all=bt709:iall=bt709'),'yuv420p','gray')).toMatch(/from yuv420p to gray is not implemented/);
 expect(colorspaceConversion(step('all=bt709:iall=bt709'),'yuv420p10le','rgb24')).toMatch(/from yuv420p10le to rgb24 is not implemented/);
 expect(colorspaceConversion(step('space=ycgco:primaries=bt709:trc=bt709:iall=bt709'),'yuv420p','rgb24')).toMatch(/output colorspace ycgco followed by a pixel format conversion/);
 expect(()=>compileVideoFilterChain('colorspace=all=bt709:iall=bt709').plan('yuv420p',8,4,{outputPixelFormat:'gray'})).toThrow(/from yuv420p to gray is not implemented/);
 expect(()=>compileVideoFilterChain('colorspace=all=bt709:iall=bt709:range=pc,hflip').plan('yuv420p',8,4,{outputPixelFormat:'gray'})).toThrow(/to gray is not implemented/);
 expect(compileVideoFilterChain('colorspace=space=ycgco:primaries=bt709:trc=bt709:iall=bt709,colorspace=all=bt709').plan('yuv420p',8,4,{outputPixelFormat:'rgb24'}).pixelFormat).toBe('rgb24');
 expect(()=>compileVideoFilterGraph('[in]colorspace=all=bt709:iall=bt709[out]').plan({format:'yuv420p',width:8,height:4},['gray'])).toThrow(/to gray is not implemented/);
 expect(()=>createFrameActors('[in]colorspace=all=bt709:iall=bt709[out]',{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<16,inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:4}}],targets:['gray']})).toThrow(/to gray is not implemented/);
 expect(()=>compileVideoFilterChain('colorspace=all=bt709:iall=bt709:dither=fsb').plan('yuv420p',8,4)).toThrow(/dither=fsb over more than one slice thread/);
 expect(compileVideoFilterChain('colorspace=all=bt709:iall=bt709:dither=fsb').plan('yuv420p',8,4,{filterThreads:1}).pixelFormat).toBe('yuv420p');
 expect(()=>compileVideoFilterChain('colorspace=all=bt709:iall=bt709:format=yuv420p').plan('yuvj420p',8,4)).toThrow(/on a yuvj420p input/);
 expect(()=>compileVideoFilterChain('colorspace=all=bt709:iall=bt709').plan('yuv420p',7,4)).toThrow('Invalid odd size (7x4)');
});

it('plans colorspace on every path, reads ten-bit links on linear chains and refuses runtime commands',async()=>{
 const op=videoOperator('colorspace')!;expect(op).toBe(colorspaceOperator);expect(op.paths).toEqual(['linear','graph','stream','actor','timed']);expect(op.refusesCommands).toBe(true);expect(op.timeline).toBeUndefined();
 expect(op.readsColorProperties).toEqual(['range','colorPrimaries','colorTrc','colorspace']);
 expect(op.outputFormats!(parseColorspaceOptions('all=bt709:format=yuv422p10'))).toEqual(['yuv422p10le']);expect(op.outputFormats!(parseColorspaceOptions('all=bt709'))).toBeUndefined();
 const ten=compileVideoFilterChain('colorspace=all=bt709:iall=bt601-6-625:format=yuv444p10').plan('yuv420p',8,4,{filterThreads:1});expect(ten.pixelFormat).toBe('yuv444p10le');
 const converted=ten.apply(frame('yuv420p',8,4),{maxFrameBytes:1<<16,maxStateBytes:ten.stateBytes});expect(converted.pixelFormat).toBe('yuv444p10le');expect(converted.planes[0]!.length).toBe(8*4*2);
 expect(compileVideoFilterChain('colorspace=all=bt709:iall=bt601-6-625').plan('yuv420p10le',8,4).pixelFormat).toBe('yuv420p10le');
 expect(compileVideoFilterChain('colorspace=all=bt709:iall=bt601-6-625').plan('rgb24',8,4).pixelFormat).toBe('yuv444p');
 const graph=compileVideoFilterGraph('[in]split[a][b];[a]colorspace=all=bt709:iall=bt601-6-625[l];[b]colorspace=all=bt2020:iall=bt601-6-625,hflip[r]').plan({format:'yuv420p',width:8,height:4},[null,null]);
 expect(graph.negotiated.sinks.map(sink=>sink.format)).toEqual(['yuv420p','yuv420p']);
 // The graph and activation negotiators keep ten-bit links refused (no high bit depth frame links there).
 expect(()=>compileVideoFilterGraph('[in]colorspace=all=bt709:iall=bt601-6-625:format=yuv420p10[out]').plan({format:'yuv420p',width:8,height:4},[null])).toThrow(/negotiates yuv420p10le, which is not implemented/);
 const actors=createFrameActors('colorspace=all=bt709:iall=bt601-6-625',{maxSteps:64,maxQueuedFrames:2,maxQueuedBytes:1<<12,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:4}}]});
 try{for(const [command,argument]of [['all','bt2020'],['range','pc'],['enable','0']] as const)expect(()=>actors.sendFilterCommand('colorspace',command,argument),command).toThrow('colorspace runtime commands are not implemented');
  const source=frame('yuv420p',8,4,5);actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:source});actors.endInput(0,-541478725,1n);const result=await actors.readFrame(0);expect(result.code).toBe(0);
  expect(result.event!.frame.planes).toEqual(colorspaceVideoFrame(source,parseColorspaceOptions('all=bt709:iall=bt601-6-625'),{maxFrameBytes:1<<16}).planes);}finally{actors.dispose();}
});
