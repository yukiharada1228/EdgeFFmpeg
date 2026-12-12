import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
const ffmpeg=resolve('.build/reference/ffmpeg'),formats=['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const;
// Native colorlevels' DO_COMMON seeds dst pointers with src_linesize*slice_start (an FFmpeg bug): with several
// filter threads and a non-writable input whose stride differs from the output buffer's, rows land at wrong
// offsets. Our operators are single-slice, so native runs are pinned to one filter thread for parity.
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:(i*37+salt*13)&255;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
const media=(arithmetic:PixelArithmetic)=>createMediaBackend({pixelArithmetic:arithmetic});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
/** Negative r/b in_* values trigger native's auto min/max scan over plane 0 at plane-index byte offsets on gbrp,
 * which reads stride padding — undefined behavior there. Only gimin/gimax (offset 0) and the unused alpha
 * range stay byte-exact on gbrp, so those descriptions are filtered out for that format only. */
const gbrpUnsafe=/(?:^|[:=])[rb]i(?:min|max)=-/;
const descriptions=['colorlevels','colorlevels=rimin=0.1','colorlevels=rimin=0.1:rimax=0.9','colorlevels=romin=0.1:romax=0.9','colorlevels=rimin=0.2:rimax=0.8:gimin=0.1:gimax=0.9:bimin=0.3:bimax=0.7','colorlevels=rimin=-1','colorlevels=rimin=-1:rimax=-1','colorlevels=gimin=-1:gimax=-1','colorlevels=bimin=-1','colorlevels=aimin=-1:aimax=-1','colorlevels=romin=0.2:gomin=0.1:bomin=0.3:aomin=0.4:romax=0.8:gomax=0.9:bomax=0.7:aomax=0.6','colorlevels=rimin=0.1:rimax=0.9:romin=0.1:romax=0.8:preserve=lum','colorlevels=rimin=0.2:rimax=0.7:romin=0.2:romax=0.6:preserve=max','colorlevels=gimin=0.1:gimax=0.8:gomin=0.1:gomax=0.7:preserve=avg','colorlevels=rimin=0.1:rimax=0.9:preserve=sum','colorlevels=rimin=0.1:rimax=0.9:preserve=nrm','colorlevels=rimin=0.1:rimax=0.9:preserve=pwr','colorlevels=rimin=0.1+0.2:romin=max/4:preserve=lum+1','colorlevels=0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:lum','colorlevels=rimin=-0.5:rimax=0.5'] as const;
const forFormat=(format:string)=>format==='gbrp'?descriptions.filter(d=>!gbrpUnsafe.test(d)):descriptions;
it('matches native colorlevels output on every executable format',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-cl-helper-'));let accepted=0;
 try{
  for(const format of formats)for(const [width,height]of [[7,5],[6,4],[4,2]] as const){
   const frameBytes=pixelLayout(format,width,height).bytes,input=pattern(frameBytes*2,width+height),file=join(root,'input.raw');writeFileSync(file,input);
   const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:65536}));
   for(const description of forFormat(format)){
    const label=`${format}/${width}x${height}/${description}`;
    const native=spawnSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:10000});expect(native.error,label).toBeUndefined();expect(native.status,label).toBe(0);
    const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe(format);
    const actual=Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:65536,maxStateBytes:plan.stateBytes}).planes));
    expect(actual,label).toEqual(native.stdout);accepted++;
   }
  }
  expect(accepted).toBe(3*(formats.filter(f=>f!=='gbrp').length*descriptions.length+forFormat('gbrp').length));
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native colorlevels CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['rgb24',5,3],['bgr24',6,4],['rgba',7,5],['argb',5,3],['gbrp',5,3],['yuv420p',7,5],['yuv444p',6,4],['nv12',6,4]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width*height),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-cl-cli-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['colorlevels','colorlevels=rimin=0.1:rimax=0.9','colorlevels=gimin=-1:gimax=-1','colorlevels=romin=0.2:romax=0.8:preserve=lum','colorlevels=0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:avg,hflip'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf',description,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_threads','1',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,media('scalar'),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(80);
},120000);
it('matches native colorlevels filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['rgba',6,4],['rgb24',5,3],['gbrp',5,3],['argb',6,4]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width+7),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-cl-graph-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['[0:v]split[a][b];[a]colorlevels=rimin=0.1[left];[b]colorlevels=bomin=0.3:preserve=sum[right]','[0:v]colorlevels=gimin=0.1:rimax=0.9,split[left][right]'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-filter_complex_threads','1',...before,'-i',join(root,'input.raw'),'-filter_complex',description,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media('scalar'),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',description,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(16);
},120000);
it('matches native colorlevels on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-cl-stream-'));let checked=0;
 try{
  for(const [source,target]of [['rgba',null],['rgb24','rgb24'],['gbrp','gbrp']] as const){
   const frameBytes=pixelLayout(source,5,3).bytes,input=pattern(frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:5,height:3},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:source,width:5,height:3},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]colorlevels=rimin=0.1:romax=0.8[out]','[in]split[x][y];[x]colorlevels=gimin=0.1[l];[y]colorlevels=rimax=0.4:preserve=lum,hflip[r];[l][r]hstack[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(...frame.planes);stamps.push(frame.pts!.value);}}finally{await execution.close();}
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-filter_complex_threads','1','-f','rawvideo','-pixel_format',source,'-s','5x3','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern(pixelLayout('rgb24',5,3).bytes*3,3),right=pattern(pixelLayout('rgb24',5,3).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string)=>['-f','rawvideo','-pixel_format','rgb24','-s','5x3','-i',path],after=['-filter_complex','[0:v]colorlevels=rimin=0.1[a];[1:v]colorlevels=gomin=0.2,vflip[b];[a][b]vstack[out]','-map','[out]','-bitexact','-f',format];
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_complex_threads','1',...input(join(root,'a.raw')),...input(join(root,'b.raw')),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media('scalar'),()=>sink.output).exec([...input('/a'),...input('/b'),...after,'/out']);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),format).toEqual(native);checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native colorlevels through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-cl-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['rgba',7,5],['rgb24',6,4],['gbrp',5,3]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['colorlevels=rimin=0.1:romax=0.8','colorlevels=gimin=0.1:preserve=lum,hflip'])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error','-filter_threads','1',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(24);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails like native for invalid colorlevels options before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-cl-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('rgb24',5,3).bytes*2,1),files=new Map([['/in',input],['/b',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','rgb24','-video_size','5x3','-framerate','25','-i',path];
  const cases:readonly (readonly [string,readonly string[],ExecutionBackend])[]=[
   ['linear',['-vf','colorlevels=rimin=2','-f','rawvideo','OUT0'],media('scalar')],
   ['linear-chain',['-vf','hflip,colorlevels=romin=-0.5','-f','framecrc','OUT0'],media('scalar')],
   ['graph',['-filter_complex','[0:v]split[a][b];[a]colorlevels=preserve=7[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media('scalar')],
   ['stream',['-filter_complex','[0:v]colorlevels=foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media('scalar')],
   ['actor',['-vf','colorlevels=rimin=nan','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
   ['timed',['-vf','colorlevels=0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:0.1:0.2:0.3:0.4:0.5:0.6:0.7:0.8:9','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
  ];
  for(const [path,after,backend]of cases){
   const inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,'input.raw'));
   const native=spawnSync(ffmpeg,['-y','-v','error','-filter_threads','1','-filter_complex_threads','1',...inputs,...after.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000});expect(native.status,path).not.toBe(0);
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name)),path).toBe(false);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/in'),...source('/b')]:source('/in')),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,path).not.toBe(0);expect(opened,path).toBe(0);expect(JSON.stringify(result.diagnostics),path).toMatch(/colorlevels|Invalid|option/i);count++;
  }
  expect(count).toBe(6);
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
it('negotiates every accepted source as native does and refuses formats without frame storage before output on every path',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('colorlevels=rimin=0.1:preserve=lum',negotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'rgb24',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'rgb24',yuv444p:'rgb24',gray:'rgb24',nv12:'rgb24',nv21:'rgb24',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra',yuva420p:'argb',gbrp:'gbrp',yuvj420p:'rgb24',yuvj422p:'rgb24',yuvj444p:'rgb24'});
 expect(outcome.refused).toEqual({});
 expect(outcome.checks).toBe(73);
},120000);
