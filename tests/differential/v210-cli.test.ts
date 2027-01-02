import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {highDepthPixelLayout,pixelLayout} from '@edge-ffmpeg/avutil';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {referenceNumericProfile} from '../helpers/reference-numeric-profile.js';
pinnedReference();
const pixelArithmetic=referencePixelArithmetic(),numericProfile=referenceNumericProfile();
function bytes(length:number,seed:number):Uint8Array{let state=seed>>>0||1;return Uint8Array.from({length},()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state&255;});}
const frameBytes=(format:string,width:number,height:number)=>['yuv422p10le','yuv422p16le','gbrp10le'].includes(format)?highDepthPixelLayout(format,width,height).bytes:pixelLayout(format,width,height).bytes;
interface Row {readonly name:string;readonly input:Uint8Array;readonly before:readonly string[];readonly after:readonly string[];readonly global?:readonly string[]}
async function harness(){
 const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-v210-cli-')),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
 const frontend=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic,numericProfile}),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:2,maxCpuTimeMs:1000}});let index=0;
 return {root,async compare(row:Row):Promise<number>{
  writeFileSync(join(root,'input'),row.input);const out=`/out${index++}`,global=row.global??[];
  const native=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-nostdin',...global,...row.before,'-i',join(root,'input'),...row.after,'-'],{maxBuffer:1<<26,timeout:20000});
  const result=await frontend.exec([...global,...row.before,'-i','/input',...row.after,out]);
  expect(result.exitCode,`${row.name}: ${JSON.stringify(result.diagnostics)} native ${String(native.stderr)}`).toBe(native.status);
  if(native.status===0||native.status===69||native.status===183)expect(readFileSync(join(root,out.slice(1))).equals(native.stdout),row.name).toBe(true);
  return native.status??-1;
 },async refuse(args:readonly string[],input:Uint8Array,pattern:RegExp,exitCode=1):Promise<void>{
  writeFileSync(join(root,'input'),input);const out=`/out${index++}`,result=await frontend.exec(args.map(arg=>arg==='INPUT'?'/input':arg==='OUTPUT'?out:arg));
  expect(result.exitCode,args.join(' ')).toBe(exitCode);expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(pattern);expect(existsSync(join(root,out.slice(1))),args.join(' ')).toBe(false);
 },dispose(){rmSync(root,{recursive:true,force:true});}};
}
const limits=[[],['-frames:v','0'],['-frames:v','2'],['-vframes','-1']] as const;
it('encodes rawvideo into v210 from yuv422p10le, yuv422p and the fourteen converted 8-bit layouts like Native',async()=>{
 const h=await harness();let count=0;
 try{
  const formats=['yuv422p10le','yuv422p','gray','rgb24','bgr24','rgba','bgra','argb','abgr','yuv420p','yuv444p','yuva420p','nv12','nv21','gbrp'];
  for(const pixel of formats)for(const [width,height]of [[2,4],[10,3],[48,2],[50,5],[98,4]] as const){
   const input=bytes(frameBytes(pixel,width,height)*3,width*31+height*7+pixel.length);
   for(const limit of limits)for(const format of ['rawvideo','framecrc'])for(const rate of ['25','30000/1001']){
    const before=['-f','rawvideo','-pixel_format',pixel,'-video_size',`${width}x${height}`,'-framerate',rate],after=['-c:v','v210',...limit,...(format==='framecrc'?['-bitexact']:[]),'-f',format];
    expect(await h.compare({name:`${pixel}/${width}x${height}/${limit}/${format}/${rate}`,input,before,after})).toBe(0);count++;
   }
  }
  // Explicit matching output formats and the non-bitexact framecrc header.
  for(const [pixel,request]of [['yuv422p10le','yuv422p10le'],['yuv422p','yuv422p'],['rgb24','yuv422p'],['nv12','yuv422p']] as const){
   const input=bytes(frameBytes(pixel,12,4)*2,request.length);
   expect(await h.compare({name:`${pixel}->${request}`,input,before:['-f','rawvideo','-pix_fmt',pixel,'-s','12x4'],after:['-pix_fmt',request,'-vcodec','v210','-f','framecrc']})).toBe(0);count++;
  }
 }finally{h.dispose();}
 expect(count).toBe(15*5*4*2*2+4);
},600000);
it('encodes gbrp10le into r210 and r10k with 64-pixel r210 padding like Native',async()=>{
 const h=await harness();let count=0;
 try{
  for(const codec of ['r210','r10k'])for(const [width,height]of [[1,1],[10,3],[63,2],[64,2],[65,3]] as const){
   const input=bytes(frameBytes('gbrp10le',width,height)*3,width*17+height+codec.length);
   for(const limit of limits)for(const format of ['rawvideo','framecrc']){
    expect(await h.compare({name:`${codec}/${width}x${height}/${limit}/${format}`,input,before:['-f','rawvideo','-pix_fmt','gbrp10le','-s',`${width}x${height}`],after:['-c:v',codec,...limit,'-bitexact','-f',format]})).toBe(0);count++;
   }
  }
 }finally{h.dispose();}
 expect(count).toBe(2*5*4*2);
},600000);
it('decodes raw -f v210 and -f v210x input to rawvideo, framecrc, stream copy and v210 re-encoding like Native',async()=>{
 const h=await harness();let count=0;
 try{
  for(const format of ['v210','v210x'] as const)for(const [width,height]of [[1,4],[2,4],[7,5],[10,4],[48,4],[49,6],[96,4]] as const){
   if(format==='v210x'&&width%2)continue;
   const input=bytes(Math.ceil(width/48)*128*height*3,width*5+height+format.length);
   for(const codec of ['rawvideo','copy',...(format==='v210'?['v210']:[])])for(const limit of limits)for(const output of ['rawvideo','framecrc']){
    expect(await h.compare({name:`${format}/${width}x${height}/${codec}/${limit}/${output}`,input,before:['-f',format,'-video_size',`${width}x${height}`,'-framerate','24'],after:['-c:v',codec,...limit,'-bitexact','-f',output]})).toBe(codec==='v210'&&width%2?234:0);count++;
   }
  }
  // Decoder custom strides: strideless short frames and explicit strides.
  for(const [width,height,stride]of [[10,1,'-1'],[10,3,'-1'],[48,2,'-1'],[10,4,'32'],[10,4,'36'],[12,5,'40']] as const){
   const input=bytes(Math.ceil(width/48)*128*height*2,width+height);
   for(const output of ['rawvideo','framecrc']){expect(await h.compare({name:`stride ${width}x${height}/${stride}/${output}`,input,before:['-f','v210','-s',`${width}x${height}`,'-custom_stride',stride],after:['-bitexact','-f',output]})).toBe(0);count++;}
  }
 }finally{h.dispose();}
 expect(count).toBe((7*3+4*2)*4*2+12);
},600000);
it('decodes r210/r10k through the rawvideo demuxer decoder override, transcodes and passes 16-bit-container layouts like Native',async()=>{
 const h=await harness();let count=0;
 try{
  for(const codec of ['r210','r10k'] as const)for(const [width,height]of [[32,2],[40,3],[64,1],[65,2]] as const){
   const pixel=codec==='r10k'?'rgba':'rgba64be',input=bytes(frameBytes(pixel,width,height)*3,width*3+height+codec.length);
   for(const encoder of ['rawvideo','copy','r210','r10k'])for(const output of ['rawvideo','framecrc']){
    expect(await h.compare({name:`${codec}/${width}x${height}/${encoder}/${output}`,input,before:['-f','rawvideo','-pixel_format',pixel,'-s',`${width}x${height}`,'-c:v',codec],after:['-c:v',encoder,'-frames:v','2','-bitexact','-f',output]})).toBe(0);count++;
   }
  }
  // rawvideo demuxer with the v210/v210x decoders; the small-padding stride is detected.
  for(const [decoder,pixel,width,height]of [['v210','rgba64be',2,4],['v210','rgba64be',8,5],['v210','rgba',96,4],['v210x','rgba',6,2]] as const){
   const input=bytes(frameBytes(pixel,width,height)*2,width+height+decoder.length);
   expect(await h.compare({name:`${decoder} via ${pixel}`,input,before:['-f','rawvideo','-pix_fmt',pixel,'-s',`${width}x${height}`,'-vcodec',decoder],after:['-bitexact','-f','framecrc']})).toBe(0);count++;
  }
  for(const pixel of ['yuv422p10le','yuv422p16le','gbrp10le'])for(const [width,height]of [[1,1],[5,3]] as const){
   const input=bytes(frameBytes(pixel,width,height)*3,width+height+pixel.length);
   for(const encoder of ['rawvideo','copy'])for(const output of ['rawvideo','framecrc']){expect(await h.compare({name:`${pixel}/${width}x${height}/${encoder}/${output}`,input,before:['-f','rawvideo','-pix_fmt',pixel,'-s',`${width}x${height}`],after:['-c',encoder,'-bitexact','-f',output]})).toBe(0);count++;}
  }
 }finally{h.dispose();}
 expect(count).toBe(2*4*4*2+4+3*2*2*2);
},600000);
it('matches Native corrupt final packets, decode error rates and -xerror exits',async()=>{
 const h=await harness();let count=0;
 try{
  const full=Math.ceil(10/48)*128*4;
  for(const [frames,tail]of [[0,100],[1,100],[2,100],[2,0],[2,64*4/4]] as const)for(const codec of ['rawvideo','copy'])for(const global of [[],['-xerror'],['-max_error_rate','0.4']])for(const limit of [[],['-frames:v','1']]){
   const input=bytes(full*frames+tail,frames*7+tail);
   // A limit before the last full packet leaves Native's -xerror outcome to read-ahead timing (racy for larger inputs): refused.
   if(tail>0&&frames>1&&limit.length>0&&global[0]==='-xerror'){await h.refuse([...global,'-f','v210','-s','10x4','-i','INPUT','-c:v',codec,...limit,'-bitexact','-f','framecrc','OUTPUT'],input,/depend on read-ahead timing/);count++;continue;}
   const status=await h.compare({name:`tail ${frames}+${tail}/${codec}/${global}/${limit}`,input,global,before:['-f','v210','-s','10x4'],after:['-c:v',codec,...limit,'-bitexact','-f','framecrc']});expect([0,69,183]).toContain(status);count++;
  }
  // A final packet that equals a 6-pixel aligned stride decodes, with the small-padding warning.
  for(const global of [[],['-xerror']]){const input=bytes(512*2+64,3);expect(await h.compare({name:`small tail ${global}`,input,global,before:['-f','v210','-s','2x4'],after:['-bitexact','-f','framecrc']})).toBe(global.length?183:0);count++;}
  // Empty input keeps the encoder/decoder header.
  for(const [before,codec]of [[['-f','v210','-s','10x4'],'rawvideo'],[['-f','rawvideo','-pix_fmt','yuv422p10le','-s','10x4'],'v210'],[['-f','rawvideo','-pix_fmt','gbrp10le','-s','10x4'],'r10k']] as const){expect(await h.compare({name:`empty ${before}`,input:new Uint8Array(),before,after:['-c:v',codec,'-f','framecrc']})).toBe(0);count++;}
 }finally{h.dispose();}
 expect(count).toBe(5*2*3*2+2+3);
},600000);
it('refuses -frames limits that stop before a decisive corrupt tail and matches Native at or past the last full packet',async()=>{
 const h=await harness();let count=0;
 try{
  const v210=(frames:number,tail:number,width=10,height=4)=>bytes(Math.ceil(width/48)*128*height*frames+tail,frames*31+tail+width);
  const gbrp=(frames:number,tail:number)=>bytes(240*frames+tail,frames*17+tail);
  const r210In=['-f','rawvideo','-pix_fmt','gbrp10le','-s','10x4'] as const,v210In=['-f','v210','-s','10x4'] as const;
  // Native exits 0 here (the tail is never read) while a read-ahead-free model would exit 69/183; Native's
  // outcome for these limits varies with packet size, path and timing, so they are refused before output.
  for(const [args,input]of [
   [['-max_error_rate','0.01',...r210In,'-i','INPUT','-c:v','r210','-frames:v','1','-bitexact','-f','framecrc','OUTPUT'],gbrp(20,100)],
   [['-xerror',...r210In,'-i','INPUT','-c:v','r210','-frames:v','1','-bitexact','-f','framecrc','OUTPUT'],gbrp(20,100)],
   [['-max_error_rate','0',...v210In,'-i','INPUT','-frames:v','2','-bitexact','-f','framecrc','OUTPUT'],v210(20,100)],
   [['-xerror',...v210In,'-i','INPUT','-c','copy','-frames:v','2','-bitexact','-f','framecrc','OUTPUT'],v210(20,100)],
   [['-xerror',...v210In,'-i','INPUT','-frames:v','19','-f','rawvideo','OUTPUT'],v210(20,100)],
   [['-xerror',...v210In,'-i','INPUT','-frames:v','0','-f','rawvideo','OUTPUT'],v210(3,100)],
  ] as const){await h.refuse(args,input,/depend on read-ahead timing/);count++;}
  // Limits that do not reach the tail but cannot change the exit status still run and match Native (exit 0).
  for(const [global,before,codec,input]of [
   [[],r210In,'r210',gbrp(20,100)],[['-max_error_rate','0.1'],r210In,'r210',gbrp(20,100)],
   [[],v210In,'rawvideo',v210(20,100)],[['-max_error_rate','0.05'],v210In,'rawvideo',v210(20,100)],[['-max_error_rate','0'],v210In,'copy',v210(20,100)],
  ] as const){expect(await h.compare({name:`undecisive ${global}/${codec}`,input,global,before,after:['-c:v',codec,'-frames:v','2','-bitexact','-f','framecrc']})).toBe(0);count++;}
  // A limit at the last full packet (probed deterministic for 240-byte to 2 MB packets) or beyond it reaches the tail.
  for(const limit of ['20','21','40'])for(const [global,before,codec,input,status]of [
   [['-xerror'],r210In,'r210',gbrp(20,100),183],[['-max_error_rate','0.01'],r210In,'r210',gbrp(20,100),69],[['-xerror'],r210In,'copy',gbrp(20,100),183],
   [['-xerror'],v210In,'rawvideo',v210(20,100),183],[['-max_error_rate','0'],v210In,'rawvideo',v210(20,100),69],[['-xerror'],v210In,'copy',v210(20,100),183],
   [['-max_error_rate','0.1'],v210In,'rawvideo',v210(20,100),0],
  ] as const){expect(await h.compare({name:`reached ${limit}/${global}/${codec}`,input,global,before,after:['-c:v',codec,'-frames:v',limit,'-bitexact','-f','framecrc']})).toBe(status);count++;}
  for(const [global,codec,status]of [[['-xerror'],'copy',183],[['-max_error_rate','0'],'rawvideo',69]] as const){
   expect(await h.compare({name:`reached 1920x16/${global}/${codec}`,input:v210(5,100,1920,16),global,before:['-f','v210','-s','1920x16'],after:['-c:v',codec,'-frames:v','5','-bitexact','-f','framecrc']})).toBe(status);count++;
  }
 }finally{h.dispose();}
 expect(count).toBe(6+5+3*7+2);
},600000);
it('mirrors Native custom_stride AVOption range errors (exit 222) before creating output',async()=>{
 const h=await harness(),frame=bytes(1024,5);let count=0;
 try{
  for(const value of ['-2','-3','-1.5','-2.0','-1e1',' -2','2147483648','-2147483648','99999999999']){
   expect(await h.compare({name:`custom_stride ${value}`,input:frame,before:['-f','v210','-s','10x4','-custom_stride',value],after:['-f','framecrc']})).toBe(222);count++;
   await h.refuse(['-f','v210','-s','10x4','-custom_stride',value,'-i','INPUT','-f','framecrc','OUTPUT'],frame,/for parameter 'custom_stride' out of range \[-1 - 2\.14748e\+09\]/,222);
  }
  expect(await h.compare({name:'rawvideo demuxer v210 decoder custom_stride -2',input:frame,before:['-f','rawvideo','-pix_fmt','rgba','-s','10x4','-c:v','v210','-custom_stride','-2'],after:['-f','framecrc']})).toBe(222);count++;
  // Native's size check precedes the decoder option (234); stream copy only logs the range error (Native 0, refused here).
  expect(await h.compare({name:'custom_stride without size',input:frame,before:['-f','v210','-custom_stride','-2'],after:['-f','framecrc']})).toBe(234);count++;
  await h.refuse(['-f','v210','-s','10x4','-custom_stride','-2','-i','INPUT','-c','copy','-f','framecrc','OUTPUT'],frame,/Stream copy ignores an invalid custom_stride/);
  await h.refuse(['-f','v210','-s','10x4','-custom_stride','1.5','-i','INPUT','-f','framecrc','OUTPUT'],frame,/Only decimal integer custom_stride/);
 }finally{h.dispose();}
 expect(count).toBe(11);
},120000);
it('refuses Native decoder/encoder open errors and unscoped requests before creating output',async()=>{
 const h=await harness(),frame=bytes(4096,9);
 try{
  // Native exit statuses for errors it reports before writing (v210 odd width: Native leaves an empty file).
  await h.refuse(['-f','v210x','-s','9x4','-i','INPUT','-f','framecrc','OUTPUT'],frame,/v210x needs even width/,234);
  await h.refuse(['-f','rawvideo','-pix_fmt','yuv422p10le','-s','9x4','-i','INPUT','-c:v','v210','-f','rawvideo','OUTPUT'],frame,/v210 needs even width/,234);
  await h.refuse(['-f','v210','-pixel_format','yuv420p','-s','10x4','-i','INPUT','-f','framecrc','OUTPUT'],frame,/Option pixel_format not found/,8);
  await h.refuse(['-f','v210','-i','INPUT','-f','framecrc','OUTPUT'],frame,/Picture size 0x0 is invalid/,234);
  for(const [args,pattern]of [
   [['-f','rawvideo','-pix_fmt','yuv422p10le','-s','10x4','-i','INPUT','-c:v','v210','-f','mov','OUTPUT'],/mov muxer is not implemented/],
   [['-f','rawvideo','-pix_fmt','gbrp10le','-s','10x4','-i','INPUT','-c:v','r210','-f','avi','OUTPUT'],/AVI output with the r210 video codec is not implemented/],
   [['-f','v210','-s','10x4','-i','INPUT','-f','yuv4mpegpipe','OUTPUT'],/yuv4mpegpipe output is not implemented for this input or execution path/],
   [['-f','rawvideo','-pix_fmt','gbrp10le','-s','10x4','-i','INPUT','-c:v','avrp','-f','rawvideo','OUTPUT'],/avrp encoder is not implemented/],
   [['-f','rawvideo','-pix_fmt','yuv422p10le','-s','10x4','-i','INPUT','-c:v','avui','-f','rawvideo','OUTPUT'],/avui encoder is not implemented/],
   [['-f','rawvideo','-pix_fmt','rgba','-s','10x4','-c:v','012v','-i','INPUT','-f','rawvideo','OUTPUT'],/012v decoder is not implemented/],
   [['-f','rawvideo','-pix_fmt','yuv422p12le','-s','10x4','-i','INPUT','-c:v','v210','-f','rawvideo','OUTPUT'],/Unsupported video pixel format|not implemented/],
   [['-f','rawvideo','-pix_fmt','yuv422p10le','-s','10x4','-i','INPUT','-c:v','r210','-f','rawvideo','OUTPUT'],/conversion to gbrp10le that is not implemented/],
   [['-f','rawvideo','-pix_fmt','rgb24','-s','10x4','-i','INPUT','-c:v','r10k','-f','rawvideo','OUTPUT'],/conversion to gbrp10le that is not implemented/],
   [['-f','rawvideo','-pix_fmt','gbrp10le','-s','10x4','-i','INPUT','-c:v','v210','-f','rawvideo','OUTPUT'],/needs a conversion that is not implemented/],
   [['-f','v210x','-s','10x4','-i','INPUT','-c:v','v210','-f','rawvideo','OUTPUT'],/needs a conversion that is not implemented/],
   [['-f','v210','-s','10x4','-i','INPUT','-pix_fmt','yuv420p','-f','rawvideo','OUTPUT'],/Conversion from yuv422p10le to yuv420p/],
   [['-f','v210','-s','10x2','-i','INPUT','-f','rawvideo','OUTPUT'],/undecoded/],
   [['-f','v210','-s','10x4','-i','INPUT','-vf','hflip','-f','rawvideo','OUTPUT'],/Unsupported packed 10-bit output option: -vf/],
   [['-f','v210','-s','10x4','-i','INPUT','-ss','1','-f','rawvideo','OUTPUT'],/Unsupported packed 10-bit output option: -ss/],
   [['-f','v210','-s','10x4','-framerate','2','-i','INPUT','-f','rawvideo','OUTPUT'],/frame rates from 5/],
   [['-f','v210','-s','10x4','-custom_stride','600','-i','INPUT','-f','rawvideo','OUTPUT'],/Every v210 packet fails to decode/],
   [['-f','rawvideo','-pix_fmt','rgba','-s','10x4','-c:v','r210','-i','INPUT','-f','rawvideo','OUTPUT'],/Every r210 packet fails to decode/],
   [['-f','v210','-s','10x4','-c:v','r210','-i','INPUT','-f','rawvideo','OUTPUT'],/Decoder r210 is not supported for -f v210/],
  ] as const)await h.refuse(args,frame,pattern);
 }finally{h.dispose();}
},120000);
