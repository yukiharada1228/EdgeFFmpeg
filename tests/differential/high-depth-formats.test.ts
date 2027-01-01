import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
const ffmpeg=resolve('.build/reference/ffmpeg');
const deep=['yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le','p010le'] as const;
const sizes=[[8,6],[7,5],[33,17],[16,2],[1,1]] as const;
/** Samples: LCG noise inside the nominal depth, extremes and (with wild) values above it, as rawvideo may carry them. */
function samples(format:string,width:number,height:number,frames:number,salt:number,wild:boolean):Uint8Array{
 const bytes=pixelLayout(format,width,height).bytes*frames;
 if(!/10|16/.test(format)){let seed=salt*31+7;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%9===0?0:i%9===4?255:seed>>>24;});}
 const max=format.includes('16')||format==='p010le'?65535:1023,out=new Uint8Array(bytes);let seed=salt*7919+17;
 for(let i=0;i<bytes;i+=2){seed=(Math.imul(seed,1664525)+1013904223)>>>0;const k=i/2,v=k%11===0?max:k%11===1?0:wild&&k%13===0?65535:wild&&k%7===3?(seed>>>4)&65535:(seed>>>8)%(max+1);out[i]=v&255;if(i+1<bytes)out[i+1]=v>>>8;}
 return out;
}
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4093));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<21,maxPendingPackets:16,maxCpuTimeMs:60000}});
const media=()=>createMediaBackend({pixelArithmetic:referencePixelArithmetic()});
/** Runs one command on Native (to a file) and on the media backend; returns both outputs. */
async function compare(root:string,input:Uint8Array,before:readonly string[],after:readonly string[],global:readonly string[]=[],extension=''){
 const file=join(root,'input'+(extension||'.raw')),out=join(root,'native.out');writeFileSync(file,input);rmSync(out,{force:true});
 const native=spawnSync(ffmpeg,['-y','-v','error',...global,...before,'-i',file,...after,out],{timeout:20000});
 const sink=collectingOutput();const result=await frontend(new Map([['/in'+extension,input]]),media(),()=>sink.output).exec(['-y',...global,...before,'-i','/in'+extension,...after,'/out']);
 return {native:{status:native.status,stderr:String(native.stderr),bytes:existsSync(out)?readFileSync(out):Buffer.alloc(0)},edge:{result,bytes:Buffer.from(sink.bytes()),committed:sink.committed}};
}
const expectSame=(run:Awaited<ReturnType<typeof compare>>,label:string)=>{
 expect(run.native.status,label+run.native.stderr).toBe(0);expect(run.edge.result.exitCode,label+JSON.stringify(run.edge.result.diagnostics)).toBe(0);
 expect(run.edge.committed,label).toBe(true);expect(run.edge.bytes.equals(run.native.bytes),label).toBe(true);
};
it('demuxes, decodes, encodes, copies and hashes every high bit depth layout like native (rawvideo, framecrc, framemd5)',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-high-depth-identity-'));let count=0;
 try{
  for(const format of deep)for(const [width,height]of sizes){
   const input=samples(format,width,height,3,width*height+format.length,true),before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];
   for(const after of [['-f','rawvideo'],['-c:v','copy','-f','rawvideo'],['-f','framecrc'],['-c','copy','-f','framecrc'],['-f','framemd5'],['-bitexact','-f','framemd5'],['-frames:v','2','-f','framecrc'],['-ss','0.04','-f','framemd5'],['-r','10','-f','rawvideo']]){
    expectSame(await compare(root,input,before,after),`${format}/${width}x${height}/${after.join(' ')}`);count++;
   }
  }
  expect(count).toBe(7*5*9);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
/** Every unscaled pair ported: planarCopyWrapper (8/10/16-bit planar YUV with equal subsampling, gray depths), planarToP01x,
 * planar8ToP01xle (even widths) and the identity-filter scaler from p010le. */
const pairs:readonly (readonly [string,string])[]=[
 ['yuv420p','yuv420p10le'],['yuv420p10le','yuv420p'],['yuv420p','yuv420p16le'],['yuv420p16le','yuv420p'],['yuv420p10le','yuv420p16le'],['yuv420p16le','yuv420p10le'],
 ['yuv422p','yuv422p10le'],['yuv422p10le','yuv422p'],['yuv444p','yuv444p10le'],['yuv444p10le','yuv444p'],
 ['gray','gray10le'],['gray10le','gray'],['gray','gray16le'],['gray16le','gray'],['gray10le','gray16le'],['gray16le','gray10le'],
 ['yuv420p10le','p010le'],['yuv420p16le','p010le'],['yuv420p','p010le'],['p010le','yuv420p10le'],['p010le','yuv420p'],['p010le','yuv420p16le'],
];
const p010Target=(pair:readonly [string,string])=>pair[1]==='p010le';
it('converts between 8, 10 and 16-bit layouts with native unscaled swscale arithmetic through -pix_fmt and -vf format',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-high-depth-convert-'));let count=0;
 try{
  for(const pair of pairs)for(const [width,height]of [[8,6],[7,5],[34,17],[16,2],[2,1]] as const)for(const wild of [false,true]){
   if(p010Target(pair)&&width%2)continue;
   const [source,target]=pair,input=samples(source,width,height,2,width+height*3+(wild?1:0),wild),before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`];
   for(const after of [['-pix_fmt',target,'-f','rawvideo'],['-vf',`format=${target}`,'-f','framecrc'],['-vf',`null,format=pix_fmts=${target},hflip`,'-f','rawvideo']]){
    expectSame(await compare(root,input,before,after),`${source}->${target}/${width}x${height}/${wild}/${after.join(' ')}`);count++;
   }
  }
  expect(count).toBe((22-3)*5*2*3+3*4*2*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('keeps slice-independent dither rows: native filter threads 1, 3 and 8 on tall frames give the ported output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-high-depth-threads-'));let count=0;
 try{
  for(const [source,target]of [['yuv420p10le','yuv420p'],['yuv420p16le','yuv420p10le'],['gray16le','gray'],['yuv444p10le','yuv444p'],['yuv422p10le','yuv422p'],['p010le','yuv420p'],['yuv420p10le','p010le'],['yuv420p10le','yuv420p16le']] as const)for(const [width,height]of [[64,70],[50,37],[96,1]] as const){
   if(target==='p010le'&&width%2)continue;
   const input=samples(source,width,height,1,width*7+height,true);
   for(const threads of ['1','3','8']){expectSame(await compare(root,input,['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`],['-pix_fmt',target,'-f','rawvideo'],['-filter_threads',threads]),`${source}->${target}/${width}x${height}/${threads}`);count++;}
  }
  expect(count).toBe(8*3*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('runs null, copy, format, hflip, vflip and crop on high bit depth links of the linear chain (CLI and plan API)',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-high-depth-filters-'));let count=0;
 const chains=['null','copy','hflip','vflip','hflip,vflip','crop=4:2:2:2','crop=3:3:1:1:exact=1','crop=iw-2:ih-2','copy,crop=w=4:h=4,hflip','format=yuv420p10le|yuv422p10le|yuv444p10le|yuv420p16le|gray10le|gray16le|p010le,vflip'];
 try{
  for(const format of deep)for(const [width,height]of [[8,6],[7,5]] as const){
   const input=samples(format,width,height,2,width*height,true),frameBytes=pixelLayout(format,width,height).bytes,before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];
   for(const chain of chains){
    const label=`${format}/${width}x${height}/${chain}`,run=await compare(root,input,before,['-vf',chain,'-f','rawvideo']);expectSame(run,label);
    // The plan API on the same frames: the linear path without the CLI.
    const plan=compileVideoFilterChain(chain).plan(format,width,height);expect(plan.pixelFormat,label).toBe(format);
    const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<16}));
    expect(Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:1<<16}).planes)).equals(run.native.bytes),label).toBe(true);plan.dispose();count++;
   }
  }
  expect(count).toBe(7*2*chains.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches the swscale conversion API on frames with padded strides',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-high-depth-api-'));let count=0;
 try{
  for(const [source,target]of pairs){
   const [width,height]=[10,7],input=samples(source,width,height,1,source.length*13+target.length,true),file=join(root,'in.raw');writeFileSync(file,input);
   const native=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i',file,'-pix_fmt',target,'-f','rawvideo','-'],{timeout:20000});expect(native.status).toBe(0);
   const layout=pixelLayout(source,width,height),planes=layout.planes.map(plane=>{const stride=plane.rowBytes+6,data=new Uint8Array(stride*plane.height).fill(0xa5);for(let y=0;y<plane.height;y++)data.set(input.subarray(plane.offset+y*plane.rowBytes,plane.offset+(y+1)*plane.rowBytes),y*stride);return {data,stride};});
   const output=convertVideoFrame({width,height,pixelFormat:source,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:3n,timeBase:{num:1n,den:25n}},metadata:{}},target,{maxFrameBytes:1<<16});
   expect(output.pixelFormat).toBe(target);expect(output.pts).toEqual({value:3n,timeBase:{num:1n,den:25n}});expect(Buffer.concat(output.planes).equals(native.stdout),`${source}->${target}`).toBe(true);count++;
  }
  expect(count).toBe(22);
 }finally{rmSync(root,{recursive:true,force:true});}
});
it('writes and reads YUV4MPEG2 streams of the high bit depth layouts and converts them back like native',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-high-depth-y4m-'));let count=0;
 try{
  for(const format of deep.filter(format=>format!=='p010le'))for(const [width,height]of [[8,6],[7,5]] as const){
   const input=samples(format,width,height,3,width+height,true),before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];
   // rawvideo to yuv4mpegpipe: non-standard formats need -strict -1.
   const written=await compare(root,input,before,['-strict','-1','-f','yuv4mpegpipe']);expectSame(written,`${format}/${width}x${height}/y4m`);count++;
   const refused=await compare(root,input,before,['-f','yuv4mpegpipe']);expect(refused.native.status).toBe(234);expect(refused.edge.result.exitCode).toBe(234);expect(refused.edge.committed).toBe(false);expect(refused.edge.bytes.length).toBe(0);count++;
   // YUV4MPEG2 input (the written stream) to rawvideo, framemd5, stream copy, a conversion back to eight bits and a y4m round trip.
   const y4m=written.native.bytes,target=format.startsWith('gray')?'gray':format.replace(/p1[06]le$/,'p');
   for(const after of [['-f','rawvideo'],['-f','framemd5'],['-c','copy','-f','framecrc'],['-pix_fmt',target,'-f','rawvideo'],['-vf','hflip','-strict','-1','-f','yuv4mpegpipe'],['-pix_fmt',target,'-f','yuv4mpegpipe']]){
    expectSame(await compare(root,y4m,['-f','yuv4mpegpipe'],after),`${format}/${width}x${height}/y4m-in/${after.join(' ')}`);count++;
   }
   const back=await compare(root,y4m,['-f','yuv4mpegpipe'],['-f','rawvideo']);expect(back.edge.bytes.equals(Buffer.from(input)),`${format} round trip`).toBe(true);
  }
  // Eight-bit input converted into a high bit depth yuv4mpegpipe stream.
  for(const [source,target]of [['yuv420p','yuv420p10le'],['yuv444p','yuv444p10le'],['gray','gray16le'],['yuv420p','yuv420p16le']] as const){
   expectSame(await compare(root,samples(source,6,4,2,3,false),['-f','rawvideo','-pixel_format',source,'-video_size','6x4'],['-pix_fmt',target,'-strict','-1','-f','yuv4mpegpipe']),`${source}->${target}/y4m`);count++;
  }
  expect(count).toBe(6*2*8+4);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('refuses scaling, other depths, big-endian layouts, undefined p010 geometry and unported consumers before any output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-high-depth-refuse-'));let count=0;
 try{
  const input=samples('yuv420p10le',8,6,2,5,false),odd=samples('yuv420p',7,5,2,5,false),files=new Map([['/in',input],['/odd',odd]]);writeFileSync(join(root,'in.raw'),input);writeFileSync(join(root,'odd.raw'),odd);
  const ten=['-f','rawvideo','-pixel_format','yuv420p10le','-video_size','8x6','-i','/in'];
  const timed=createTimedVideoBackend({storage:()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(){},async close(){records.clear();}};},limits:{numericProfile:'darwin-arm64',maxEvents:64,scheduler:'pull'}});
  const cases:readonly (readonly [string,readonly string[],RegExp,ExecutionBackend?])[]=[
   ['scale',[...ten,'-s','4x4','-f','rawvideo','/out'],/resizing|not implemented/],
   ['scale filter',[...ten,'-vf','scale=4:4','-f','rawvideo','/out'],/Scale pixel format is not implemented/],
   ['big-endian input',['-f','rawvideo','-pixel_format','yuv420p10be','-video_size','8x6','-i','/in','-f','rawvideo','/out'],/Unsupported video pixel format: yuv420p10be/],
   ['12-bit input',['-f','rawvideo','-pixel_format','yuv420p12le','-video_size','8x6','-i','/in','-f','rawvideo','/out'],/Unsupported video pixel format: yuv420p12le/],
   ['big-endian output',[...ten,'-pix_fmt','yuv420p10be','-f','rawvideo','/out'],/not implemented|Unsupported/],
   ['9-bit output',[...ten,'-pix_fmt','yuv420p9le','-f','rawvideo','/out'],/not implemented|Unsupported/],
   ['rgb output',[...ten,'-pix_fmt','rgb24','-f','rawvideo','/out'],/conversion is not implemented/],
   ['chroma change',[...ten,'-pix_fmt','yuv444p10le','-f','rawvideo','/out'],/conversion is not implemented/],
   ['gray/yuv range change',[...ten,'-pix_fmt','gray10le','-f','rawvideo','/out'],/conversion is not implemented/],
   ['odd p010 -pix_fmt',['-f','rawvideo','-pixel_format','yuv420p','-video_size','7x5','-i','/odd','-pix_fmt','p010le','-f','rawvideo','/out'],/odd width/],
   ['odd p010 format',['-f','rawvideo','-pixel_format','yuv420p','-video_size','7x5','-i','/odd','-vf','format=p010le','-f','rawvideo','/out'],/odd width/],
   ['unported filter',[...ten,'-vf','unsharp','-f','rawvideo','/out'],/unsharp input negotiates yuv420p10le, which is not implemented/],
   ['converted for unported filter',[...ten,'-vf','negate','-f','rawvideo','/out'],/negate input negotiates a conversion from yuv420p10le/],
   ['ffv1',[...ten,'-c:v','ffv1','-f','framecrc','/out'],/FFV1 input pixel format yuv420p10le/],
   ['matroska',[...ten,'-c:v','rawvideo','-bitexact','-f','matroska','/out'],/Matroska rawvideo output/],
   ['graph path',[...ten,'-filter_complex','[0:v]hflip[o]','-map','[o]','-f','rawvideo','/out'],/negotiates yuv420p10le, which is not implemented/],
   ['timed path',[...ten,'-vf','hflip','-fps_mode','passthrough','-c:v','rawvideo','-f','framecrc','/out'],/yuv420p10le/,timed],
  ];
  for(const [label,args,message,backend]of cases){
   let opened=0;const result=await frontend(files,backend??media(),()=>{opened++;return collectingOutput().output;}).exec(['-y',...args]);
   expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(JSON.stringify(result.diagnostics),label).toMatch(message);count++;
  }
  // Native runs the scaled, p010 and filter cases; this port refuses them rather than approximating.
  for(const args of [['-s','4x4'],['-vf','unsharp'],['-pix_fmt','rgb24']]){const native=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format','yuv420p10le','-video_size','8x6','-i',join(root,'in.raw'),...args,'-f','rawvideo','-'],{timeout:20000});expect(native.status,args.join(' ')).toBe(0);count++;}
  expect(count).toBe(cases.length+3);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** Full-range YUV (MJPEG decodes yuvj420p/yuvj422p/yuvj444p, stored as planar YUV with color_range JPEG): the link keeps the
 * JPEG range, so planarCopyWrapper runs with src_range set (luma bit replication up, non-shift-only DITHER_COPY down). */
it('converts decoded full-range JPEG pictures into and between the high bit depth layouts like native',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-high-depth-jpeg-'));let count=0;
 try{
  for(const [full,storage,deepTarget]of [['yuvj420p','yuv420p','yuv420p10le'],['yuvj422p','yuv422p','yuv422p10le'],['yuvj444p','yuv444p','yuv444p10le']] as const)for(const [width,height]of [[18,14],[16,70],[34,6]] as const){
   // The picture: LCG noise encoded by the pinned mjpeg encoder at q 2, so the decoded samples span the whole eight-bit range.
   const raw=join(root,'noise.raw'),jpeg=join(root,'picture.jpg');writeFileSync(raw,samples(storage,width,height,1,width*height+full.length,false));
   expect(spawnSync(ffmpeg,['-y','-v','error','-f','rawvideo','-pixel_format',storage,'-video_size',`${width}x${height}`,'-i',raw,'-pix_fmt',full,'-c:v','mjpeg','-q:v','2','-frames:v','1',jpeg]).status).toBe(0);
   const picture=readFileSync(jpeg),afters:string[][]=[['-pix_fmt',deepTarget,'-f','rawvideo'],['-vf',`format=${deepTarget}`,'-f','framecrc'],['-vf',`format=${deepTarget},hflip`,'-f','rawvideo'],['-vf',`format=${deepTarget},format=${storage}`,'-f','rawvideo']];
   if(storage==='yuv420p')afters.push(['-pix_fmt','yuv420p16le','-f','framemd5'],['-pix_fmt','p010le','-f','rawvideo'],['-vf','format=yuv420p16le,format=yuv420p10le','-f','rawvideo'],['-vf','format=p010le,format=yuv420p','-f','rawvideo'],['-vf','format=yuv420p16le,format=p010le','-f','rawvideo']);
   for(const after of afters){
    const label=`${full}/${width}x${height}/${after.join(' ')}`,run=await compare(root,picture,[],after,[],'.jpg');expectSame(run,label);count++;
    // Dithered full-range luma keeps the slice-independent row index on tall frames.
    if(height===70&&after.some(arg=>arg.endsWith(`,format=${storage}`))){expectSame(await compare(root,picture,[],after,['-filter_threads','3'],'.jpg'),label+' threads 3');count++;}
   }
  }
  expect(count).toBe(3*9+2+2*(3*4+1));
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('feeds 10/16-bit and P010 input through the converter into the mpeg1video and mpeg2video encoders like native',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-high-depth-mpeg-'));let count=0;
 try{
  for(const format of ['yuv420p10le','yuv420p16le','p010le'] as const)for(const [width,height]of [[16,16],[34,18]] as const)for(const wild of [false,true]){
   const input=samples(format,width,height,3,width+height+format.length+(wild?5:0),wild),before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];
   for(const after of [['-c:v','mpeg1video','-f','mpeg1video'],['-c:v','mpeg2video','-f','mpeg2video'],['-c:v','mpeg2video','-bitexact','-f','mpegts'],['-c:v','mpeg2video','-bitexact','-f','matroska']]){
    expectSame(await compare(root,input,before,after),`${format}/${width}x${height}/${wild}/${after.join(' ')}`);count++;
   }
  }
  expect(count).toBe(3*2*2*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('encodes 10/16-bit gray to BMP and GIF like native and refuses the YUV/P010 BMP (bgr24) and pgmyuv (yuv420p16be) picks before any output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-high-depth-bmp-'));let count=0;
 try{
  for(const format of ['gray10le','gray16le'] as const)for(const [width,height]of [[16,16],[7,5]] as const){
   const input=samples(format,width,height,2,width*height,true),before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];
   for(const after of [['-c:v','bmp','-f','framecrc'],['-c:v','bmp','-f','image2pipe'],['-vf','hflip','-c:v','bmp','-f','image2pipe'],['-f','gif']]){expectSame(await compare(root,input,before,after),`${format}/${width}x${height}/${after.join(' ')}`);count++;}
  }
  for(const format of deep){
   const input=samples(format,16,16,1,3,false);writeFileSync(join(root,'in.raw'),input);
   for(const after of [...(format.startsWith('gray')?[]:[['-c:v','bmp','-f','framecrc'],['-c:v','bmp','-f','image2pipe']]),['-c:v','pgmyuv','-f','image2pipe']]){
    const native=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size','16x16','-i',join(root,'in.raw'),...after,'-'],{timeout:20000});expect(native.status,format).toBe(0);expect(native.stdout.length).toBeGreaterThan(0);
    let opened=0;const result=await frontend(new Map([['/in',input]]),media(),()=>{opened++;return collectingOutput().output;}).exec(['-y','-f','rawvideo','-pixel_format',format,'-video_size','16x16','-i','/in',...after,'/out']);
    const label=`${format}/${after.join(' ')}`;expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(JSON.stringify(result.diagnostics),label).toMatch(after.includes('pgmyuv')?/unsupported-command.*as yuv420p16be, which is not implemented/:/unsupported-command.*conversion is not implemented/);count++;
   }
  }
  expect(count).toBe(2*2*4+5*2+7);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
