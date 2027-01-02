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
const ffmpeg=resolve('.build/reference/ffmpeg'),formats=['yuv420p','yuv422p','yuv444p','yuva420p'] as const;
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:(i*37+salt*13)&255;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
const media=(arithmetic:PixelArithmetic)=>createMediaBackend({pixelArithmetic:arithmetic});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
const descriptions=[
 'colorcorrect',
 'colorcorrect=rl=0.3:bl=-0.2:rh=0.1:bh=0.5',
 'colorcorrect=saturation=2.5',
 'colorcorrect=rl=-1:bl=1:rh=1:bh=-1:saturation=-3',
 'colorcorrect=0.1:0.2:-0.3:0.4:0.5',
 'colorcorrect=rh=0.1+0.2:saturation=max',
 'colorcorrect=analyze=average',
 'colorcorrect=analyze=average:saturation=-1.5',
 'colorcorrect=analyze=minmax:saturation=1.2',
 'colorcorrect=analyze=median',
 'colorcorrect=analyze=median:saturation=0.5:rl=0.9',
 'colorcorrect=analyze=1+1',
 'colorcorrect=0:0:0:0:1:average',
] as const;
/** Native slices the average/minmax analysis over min(chroma height, filter threads) jobs and averages the per-slice spots,
 * so every comparison pins the same explicit thread count on both sides. */
it('matches native colorcorrect analysis and PROCESS kernel on every executable format and thread profile',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-colorcorrect-helper-'));let accepted=0;
 try{
  for(const format of formats)for(const [width,height]of [[7,5],[6,4],[4,2],[17,9],[1,1]] as const){
   const frameBytes=pixelLayout(format,width,height).bytes,input=pattern(frameBytes*2,width+height),file=join(root,'input.raw');writeFileSync(file,input);
   const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:65536}));
   for(const threads of [1,2,3,16])for(const description of descriptions){
    const label=`${format}/${width}x${height}/${threads}/${description}`;
    const native=spawnSync(ffmpeg,['-v','error','-filter_threads',String(threads),'-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:10000});expect(native.error,label).toBeUndefined();expect(native.status,label).toBe(0);
    const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar',filterThreads:threads});expect(plan.pixelFormat,label).toBe(format);
    const actual=Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:65536,maxStateBytes:plan.stateBytes}).planes));
    expect(actual,label).toEqual(native.stdout);accepted++;
   }
  }
  expect(accepted).toBe(4*5*4*descriptions.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('changes average and minmax results with the slice profile exactly as native does',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-colorcorrect-threads-'));
 try{
  // Row-graded planes (row*8 + column + plane offset) give every slice its own sums and extremes.
  const input=Uint8Array.from({length:pixelLayout('yuv444p',17,27).bytes},(_,i)=>(Math.floor(i%459/17)*8+i%17+Math.floor(i/459)*5)&255),file=join(root,'input.raw');writeFileSync(file,input);
  const frame=decodeRawVideo({streamIndex:0,data:input,pts:0n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:'yuv444p',width:17,height:27},{maxFrameBytes:65536});
  for(const description of ['colorcorrect=analyze=average','colorcorrect=analyze=minmax']){
   const outputs=new Set<string>();
   for(const threads of [1,4,16]){
    const native=execFileSync(ffmpeg,['-v','error','-filter_threads',String(threads),'-f','rawvideo','-pixel_format','yuv444p','-s','17x27','-i',file,'-vf',description,'-f','rawvideo','-']);
    const plan=compileVideoFilterChain(description).plan('yuv444p',17,27,{arithmetic:'scalar',filterThreads:threads});
    const actual=Buffer.concat(plan.apply(frame,{maxFrameBytes:65536,maxStateBytes:0}).planes);expect(actual,`${description}/${threads}`).toEqual(native);outputs.add(actual.toString('hex'));
   }
   expect(outputs.size,description).toBeGreaterThan(1);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
it('matches native colorcorrect CLI rawvideo and framecrc on the linear path, including implicit conversions and -filter_threads',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',7,5],['yuv422p',6,4],['yuv444p',5,3],['yuva420p',6,4],['rgb24',5,3],['gbrp',5,3],['nv12',6,4]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width*height),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-colorcorrect-cli-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const [threads,description]of [['1','colorcorrect=rl=0.2:bh=-0.4'],['2','colorcorrect=analyze=average:saturation=1.5'],['3','colorcorrect=analyze=minmax, hflip'],['16','vflip,colorcorrect=analyze=median:saturation=-1']] as const)for(const format of ['rawvideo','framecrc']){
    const before=['-filter_threads',threads,'-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf',description,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,media('scalar'),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(56);
},120000);
it('matches native colorcorrect filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',6,4],['yuv444p',5,3],['gbrp',5,3],['yuva420p',6,6]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width+7),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-colorcorrect-graph-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const [threads,description]of [['1','[0:v]split[a][b];[a]colorcorrect=rl=0.4:saturation=2[left];[b]colorcorrect=analyze=average,hflip[right]'],['3','[0:v]colorcorrect=analyze=minmax,split[left][right]']] as const)for(const format of ['rawvideo','framecrc']){
    const before=['-filter_complex_threads',threads,'-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),'-filter_complex',description,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media('scalar'),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',description,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(16);
},120000);
it('matches native colorcorrect on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-colorcorrect-stream-'));let checked=0;
 try{
  for(const [source,target,threads]of [['yuv444p',null,2],['yuv420p','rgb24',16],['gbrp','gbrp',1]] as const){
   const frameBytes=pixelLayout(source,5,4).bytes,input=pattern(frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:5,height:4},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:source,width:5,height:4},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]colorcorrect=analyze=average[out]','[in]split[x][y];[x]colorcorrect=analyze=minmax[l];[y]colorcorrect=bl=0.3:saturation=1.8,hflip[r];[l][r]hstack[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar',filterThreads:threads}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(...frame.planes);stamps.push(frame.pts!.value);}}finally{await execution.close();}
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-filter_complex_threads',String(threads),'-f','rawvideo','-pixel_format',source,'-s','5x4','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern(pixelLayout('yuv420p',5,4).bytes*3,3),right=pattern(pixelLayout('yuv420p',5,4).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s','5x4','-i',path],after=['-filter_complex','[0:v]colorcorrect=analyze=average[a];[1:v]colorcorrect=rh=-0.5:saturation=0.7,vflip[b];[a][b]vstack[out]','-map','[out]','-bitexact','-f',format];
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_complex_threads','2',...input(join(root,'a.raw')),...input(join(root,'b.raw')),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media('scalar'),()=>sink.output).exec(['-filter_complex_threads','2',...input('/a'),...input('/b'),...after,'/out']);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),format).toEqual(native);checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** The timed backend has no thread option and runs the reviewed 16-job profile, so native is pinned to -filter_threads 16. */
it('matches native colorcorrect through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-colorcorrect-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',7,5],['yuv422p',6,4],['yuv444p',5,18]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['colorcorrect=analyze=average:saturation=1.4','colorcorrect=bl=-0.3:rh=0.6,hflip'])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error','-filter_threads','16',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(24);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails like native for invalid colorcorrect options before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-colorcorrect-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('yuv420p',5,3).bytes*2,1),files=new Map([['/in',input],['/b',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-video_size','5x3','-framerate','25','-i',path];
  const cases:readonly (readonly [string,readonly string[],ExecutionBackend])[]=[
   ['linear',['-vf','colorcorrect=rl=1.5','-f','rawvideo','OUT0'],media('scalar')],
   ['linear-chain',['-vf','hflip,colorcorrect=analyze=4','-f','framecrc','OUT0'],media('scalar')],
   ['graph',['-filter_complex','[0:v]split[a][b];[a]colorcorrect=analyze=mean[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media('scalar')],
   ['stream',['-filter_complex','[0:v]colorcorrect=foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media('scalar')],
   ['actor',['-vf','colorcorrect=saturation=-3.5','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
   ['timed',['-vf','colorcorrect=0:0:0:0:1:0:7','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
  ];
  for(const [path,after,backend]of cases){
   const inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,'input.raw'));
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs,...after.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000});expect(native.status,path).not.toBe(0);
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name))?readFileSync(join(root,name)).length:0,path).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/in'),...source('/b')]:source('/in')),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,path).not.toBe(0);expect(opened,path).toBe(0);expect(JSON.stringify(result.diagnostics),path).toMatch(/colorcorrect|Invalid|option/i);count++;
  }
  expect(count).toBe(6);
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
it('negotiates every accepted source as native does and refuses formats without frame storage before output on every path',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('colorcorrect=rl=0.3:bh=-0.2:saturation=1.6',negotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'yuv420p',rgb24:'yuv444p',bgr24:'yuv444p',yuv422p:'yuv422p',yuv444p:'yuv444p',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'yuv444p',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
 expect(outcome.refused).toEqual({gray:'yuvj444p',argb:'yuva444p',rgba:'yuva444p',abgr:'yuva444p',bgra:'yuva444p'});
 expect(outcome.checks).toBe(93);
},120000);
