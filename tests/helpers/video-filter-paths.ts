// Shared differential drivers for frame filters (noise, vignette, deband): one function per execution path, each through
// that path's public entry point, returning EdgeFFmpeg's bytes beside the pinned reference binary's.
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {collectingOutput} from './output.js';
export const ffmpeg=resolve('.build/reference/ffmpeg');
const EOF=-541478725;
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes. */
export const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:(i*37+salt*13)&255;});};
/** A testsrc clip rendered by the reference binary as raw frames of one format (the fixture input of the path tests). */
export function testsrc(format:string,width:number,height:number,frames:number):Uint8Array{
 return new Uint8Array(execFileSync(ffmpeg,['-v','error','-f','lavfi','-i',`testsrc=size=${width}x${height}:rate=25`,'-frames:v',String(frames),'-pix_fmt',format,'-f','rawvideo','-'],{maxBuffer:1<<26}));
}
export const tight=(frame:VideoFrameData)=>{const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);return Buffer.concat(layout.planes.flatMap((plane,index)=>Array.from({length:plane.height},(_,row)=>frame.planes[index]!.subarray(row*frame.linesizes[index]!,row*frame.linesizes[index]!+plane.rowBytes))));};
export const decode=(input:Uint8Array,format:string,width:number,height:number,n:number,timeBase:Rational={num:1n,den:25n})=>{const bytes=pixelLayout(format,width,height).bytes;return decodeRawVideo({streamIndex:0,data:input.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase,flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<22});};
export const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,65536));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<25,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
export const media=()=>createMediaBackend({pixelArithmetic:'scalar'});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
export const timed=(scheduler:TimedVideoScheduler,numericProfile:ExpressionNumericProfile='darwin-arm64')=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile,maxEvents:256,scheduler}});
const rawInput=(format:string,width:number,height:number,path:string,rate=25)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate',String(rate),'-i',path];
/** The linear plan of compileVideoFilterChain on raw frames against Native's rawvideo output. */
export function linearPlan(format:string,width:number,height:number,input:Uint8Array,frames:number,description:string,nativeArgs:readonly string[]=[]):{readonly actual:Buffer;readonly native:Buffer;readonly pixelFormat:string}{
 const root=mkdtempSync(join(tmpdir(),'edge-filter-linear-'));
 try{
  writeFileSync(join(root,'in.raw'),input);
  const native=execFileSync(ffmpeg,['-v','error',...nativeArgs,...rawInput(format,width,height,join(root,'in.raw')),'-vf',description,'-f','rawvideo','-'],{maxBuffer:1<<26});
  const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});
  const actual=Buffer.concat(Array.from({length:frames},(_,n)=>tight(plan.apply(decode(input,format,width,height,n),{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes}))));
  return {actual,native,pixelFormat:plan.pixelFormat};
 }finally{rmSync(root,{recursive:true,force:true});}
}
/** One CLI run (-vf, none for an empty description) on a backend against the same arguments on Native; timed backends get Native's timed output clock. */
export async function cliRun(backend:ExecutionBackend,kind:'media'|'timed',source:{readonly format:string;readonly width:number;readonly height:number;readonly data:Uint8Array}|{readonly lavfi:string},description:string,container:string,nativeArgs:readonly string[]=[]){
 const root=mkdtempSync(join(tmpdir(),'edge-filter-cli-'));
 try{
  let before:string[],edgeBefore:string[];const files=new Map<string,Uint8Array>();
  if('lavfi' in source){before=edgeBefore=['-f','lavfi','-i',source.lavfi];}
  else{writeFileSync(join(root,'in.raw'),source.data);files.set('/in',source.data);before=rawInput(source.format,source.width,source.height,join(root,'in.raw'));edgeBefore=rawInput(source.format,source.width,source.height,'/in');}
  const filter=description===''?[]:['-vf',description];
  const after=kind==='timed'?[...filter,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',container]:[...filter,'-bitexact','-f',container];
  const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...nativeArgs,...before,...after,'-'],{maxBuffer:1<<26}),sink=collectingOutput();
  const result=await frontend(files,backend,()=>sink.output).exec(['-y',...edgeBefore,...after,'/out']);
  return {exitCode:result.exitCode,diagnostics:JSON.stringify(result.diagnostics),actual:Buffer.from(sink.bytes()),native,committed:sink.committed};
 }finally{rmSync(root,{recursive:true,force:true});}
}
/** A filter_complex with two labelled outputs ([left], [right]) on the media backend against Native's two files. */
export async function graphRun(source:{readonly format:string;readonly width:number;readonly height:number;readonly data:Uint8Array},graph:string,container:string,nativeArgs:readonly string[]=[]){
 const root=mkdtempSync(join(tmpdir(),'edge-filter-graph-'));
 try{
  writeFileSync(join(root,'in.raw'),source.data);const files=new Map([['/in',source.data]]);
  const outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',container,prefix+index+'.out']);
  execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...nativeArgs,...rawInput(source.format,source.width,source.height,join(root,'in.raw')),'-filter_complex',graph,...outputs(root+'/')]);
  const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
  const result=await frontend(files,media(),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...rawInput(source.format,source.width,source.height,'/in'),'-filter_complex',graph,...outputs('/')]);
  return {exitCode:result.exitCode,diagnostics:JSON.stringify(result.diagnostics),outputs:[0,1].map(index=>({actual:Buffer.from(sinks.get(`/${index}.out`)?.bytes()??new Uint8Array()),native:readFileSync(join(root,index+'.out')),committed:sinks.get(`/${index}.out`)?.committed??false}))};
 }finally{rmSync(root,{recursive:true,force:true});}
}
/** createReplayVideoExecution on a [in]...[out] graph against Native's -filter_complex rawvideo output. */
export async function streamRun(source:{readonly format:string;readonly width:number;readonly height:number;readonly data:Uint8Array},frames:number,graph:string,target:string|null,nativeArgs:readonly string[]=[]){
 const root=mkdtempSync(join(tmpdir(),'edge-filter-stream-'));
 try{
  const {format,width,height,data}=source,bytes=pixelLayout(format,width,height).bytes;writeFileSync(join(root,'in.raw'),data);
  const replay:ReplayVideoSource={geometry:{format,width,height},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<frames;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:data.slice(index*bytes,(index+1)*bytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<22});}}};}};
  const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:1<<22,maxStateBytes:1<<23,maxResidentBytes:1<<25,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Buffer[]=[],stamps:bigint[]=[];
  try{for await(const frame of execution.outputs[0]!.frames){chunks.push(tight(frame));stamps.push(frame.pts!.value);}}finally{await execution.close();}
  const native=execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...nativeArgs,...rawInput(format,width,height,join(root,'in.raw')),'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo','-'],{maxBuffer:1<<26});
  return {actual:Buffer.concat(chunks),native,stamps};
 }finally{rmSync(root,{recursive:true,force:true});}
}
/** The activation actors on raw frames (time base 1/rate) against Native's rawvideo output and its framemd5 lines. */
export async function actorRun(source:{readonly format:string;readonly width:number;readonly height:number;readonly data:Uint8Array},frames:number,description:string,rate=2,nativeArgs:readonly string[]=[]){
 const root=mkdtempSync(join(tmpdir(),'edge-filter-actor-'));
 try{
  const {format,width,height,data}=source,timeBase={num:1n,den:BigInt(rate)};writeFileSync(join(root,'in.raw'),data);
  const before=['-v','error',...nativeArgs,...rawInput(format,width,height,join(root,'in.raw'),rate),'-vf',description];
  const native=execFileSync(ffmpeg,[...before,'-f','rawvideo','-'],{maxBuffer:1<<26});
  const md5=execFileSync(ffmpeg,[...before,'-f','framemd5','-'],{maxBuffer:1<<26}).toString().split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split(',').at(-1)!.trim());
  const actors=createFrameActors(description,{maxSteps:1<<16,maxQueuedFrames:8,maxQueuedBytes:1<<24,maxFrameBytes:1<<22,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{timeBase,frameRate:{num:BigInt(rate),den:1n},geometry:{format,width,height}}]}),chunks:Buffer[]=[];
  try{
   for(let n=0;n<frames;n++)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:decode(data,format,width,height,n,timeBase)});
   actors.endInput(0,EOF,BigInt(frames));
   for(let attempt=0;attempt<frames+8;attempt++){const result=await actors.readFrame(0);if(result.code!==0){if(result.code!==EOF)throw new Error(`actor status ${result.code}`);break;}chunks.push(tight(result.event!.frame));}
  }finally{actors.dispose();}
  return {actual:Buffer.concat(chunks),native,md5:chunks.map(chunk=>createHash('md5').update(chunk).digest('hex')),nativeMd5:md5};
 }finally{rmSync(root,{recursive:true,force:true});}
}
/** Native's outcome and EdgeFFmpeg's for one command, with the number of outputs EdgeFFmpeg opened. */
export async function rejection(backend:ExecutionBackend,args:readonly string[],twoInputs=false){
 const root=mkdtempSync(join(tmpdir(),'edge-filter-reject-'));
 try{
  const input=pattern(pixelLayout('yuv420p',6,4).bytes*2,1),files=new Map([['/in',input],['/b',input]]);writeFileSync(join(root,'in.raw'),input);
  const inputs=(a:string,b:string)=>twoInputs?[...rawInput('yuv420p',6,4,a),...rawInput('yuv420p',6,4,b)]:rawInput('yuv420p',6,4,a);
  const native=spawnSync(ffmpeg,['-y','-v','error',...inputs(join(root,'in.raw'),join(root,'in.raw')),...args.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:20000});
  const nativeBytes=['OUT0','OUT1'].map(name=>existsSync(join(root,name))?readFileSync(join(root,name)).length:0);
  let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...inputs('/in','/b'),...args.map(value=>value.startsWith('OUT')?'/'+value:value)]);
  return {nativeStatus:native.status,nativeStderr:native.stderr.toString(),nativeBytes,exitCode:result.exitCode,diagnostics:JSON.stringify(result.diagnostics),opened};
 }finally{rmSync(root,{recursive:true,force:true});}
}
