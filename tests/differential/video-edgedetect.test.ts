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
// Video edgedetect (packages/avfilter/src/video-ops/edgedetect.ts) on all five paths against the pinned Native build.
const ffmpeg=resolve('.build/reference/ffmpeg');
/** Flat runs with hard steps (strong edges) mixed with LCG noise (weak edges), so every hysteresis branch is taken. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%11<4?seed>>>24:(Math.floor(i/5)+salt)%3?220:30;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
const media=(arithmetic:PixelArithmetic)=>createMediaBackend({pixelArithmetic:arithmetic});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
/** Every mode with the thresholds at their defaults, extremes and crossed; plane masks through names, arithmetic, removal,
 * out-of-range flag values Native keeps (0, 8, -1, all), expressions and positional options. */
const modes:readonly (readonly [string,readonly string[],readonly string[]])[]=[
 ['wires',['gray'],['edgedetect','edgedetect=low=0:high=0','edgedetect=low=1:high=1','edgedetect=low=0.3:high=0.1','edgedetect=planes=0','edgedetect=high=default:low=min','edgedetect=0.2:0.05','edgedetect=mode=canny-2:low=0.5/255']],
 ['colormix',['gbrp','gray'],['edgedetect=mode=colormix','edgedetect=mode=colormix:planes=r+g','edgedetect=mode=colormix:planes=-g:low=0.01:high=0.03','edgedetect=mode=1:planes=8','edgedetect=mode=colormix:planes=all:high=0.8']],
 ['canny',['yuv420p','yuv422p','yuv444p','gbrp','gray'],['edgedetect=mode=canny','edgedetect=mode=canny:planes=u+v-v','edgedetect=mode=canny:planes=-1:low=0.02:high=0.06','edgedetect=0.4:0.1:canny:y','edgedetect=mode=canny:planes=0x4:low=0:high=1','edgedetect=mode=max:planes=2*2+1']],
];
it('matches native edgedetect on every mode, format, option form and size through the linear API',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-edgedetect-api-'));let accepted=0;
 try{
  for(const [,formats,descriptions]of modes)for(const format of formats)for(const [width,height]of [[13,11],[8,6],[5,5],[3,2],[1,1],[2,9],[33,4]] as const){
   const frameBytes=pixelLayout(format,width,height).bytes,input=pattern(frameBytes*2,width*height+format.length),file=join(root,'input.raw');writeFileSync(file,input);
   const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:65536}));
   for(const description of descriptions){
    const label=`${format}/${width}x${height}/${description}`;
    const native=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:10000});expect(native.error,label).toBeUndefined();expect(native.status,label+native.stderr).toBe(0);
    const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe(format);
    const actual=Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:65536,maxStateBytes:plan.stateBytes}).planes));
    expect(actual,label).toEqual(native.stdout);accepted++;
   }
  }
  expect(accepted).toBe(7*(1*8+2*5+5*6));
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native edgedetect CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',9,7],['yuv422p',8,6],['yuv444p',7,5],['yuva420p',8,6],['rgb24',7,5],['gbrp',7,5],['gray',9,7],['rgba',7,5],['nv12',8,6]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width*height),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-edgedetect-cli-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['edgedetect','edgedetect=mode=canny:low=0.05:high=0.15','edgedetect=mode=colormix, hflip','vflip,edgedetect=mode=canny:planes=y'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf',description,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,media('scalar'),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(72);
},120000);
it('matches native edgedetect filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',8,6],['yuv444p',7,5],['gbrp',7,5],['gray',7,5]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width+7),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-edgedetect-graph-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['[0:v]split[a][b];[a]edgedetect=mode=canny[left];[b]edgedetect=mode=colormix:low=0.02,hflip[right]','[0:v]edgedetect=high=0.3,split[left][right]'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),'-filter_complex',description,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media('scalar'),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',description,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(16);
},120000);
it('matches native edgedetect on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-edgedetect-stream-'));let checked=0;
 try{
  for(const [source,target]of [['yuv444p',null],['yuv420p','gray'],['gbrp','gbrp']] as const){
   const frameBytes=pixelLayout(source,7,5).bytes,input=pattern(frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:7,height:5},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:source,width:7,height:5},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]edgedetect=mode=canny[out]','[in]split[x][y];[x]edgedetect[l];[y]edgedetect=low=0.01:high=0.02,hflip[r];[l][r]hstack[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(...frame.planes);stamps.push(frame.pts!.value);}}finally{await execution.close();}
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-f','rawvideo','-pixel_format',source,'-s','7x5','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern(pixelLayout('yuv420p',7,5).bytes*3,3),right=pattern(pixelLayout('yuv420p',7,5).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i',path],after=['-filter_complex','[0:v]edgedetect=mode=canny[a];[1:v]edgedetect=mode=canny:planes=v,vflip[b];[a][b]vstack[out]','-map','[out]','-bitexact','-f',format];
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...input(join(root,'a.raw')),...input(join(root,'b.raw')),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media('scalar'),()=>sink.output).exec([...input('/a'),...input('/b'),...after,'/out']);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),format).toEqual(native);checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native edgedetect through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-edgedetect-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',9,7],['gbrp',8,6],['gray',7,5]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['edgedetect=mode=canny:low=0.04','edgedetect=mode=colormix,hflip','edgedetect=planes=0'])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(36);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails with native\'s option error before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-edgedetect-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('yuv420p',5,3).bytes*2,1),files=new Map([['/in',input],['/b',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-video_size','5x3','-framerate','25','-i',path];
  const cases:readonly (readonly [string,readonly string[],ExecutionBackend])[]=[
   ['linear',['-vf','edgedetect=mode=3','-f','rawvideo','OUT0'],media('scalar')],
   ['linear-chain',['-vf','hflip,edgedetect=low=2','-f','framecrc','OUT0'],media('scalar')],
   ['graph',['-filter_complex','[0:v]split[a][b];[a]edgedetect=planes=y+q[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media('scalar')],
   ['stream',['-filter_complex','[0:v]edgedetect=foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media('scalar')],
   ['actor',['-vf','edgedetect=planes=1.5','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
   ['timed',['-vf','edgedetect=high=nan','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
   ['timed-mode',['-vf','edgedetect=mode=abc','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
  ];
  for(const [path,after,backend]of cases){
   const inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,'input.raw'));
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs,...after.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000,encoding:'utf8'});expect(native.status,path).not.toBe(0);
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name))?readFileSync(join(root,name)).length:0,path).toBe(0);
   const nativeLine=/Error applying option [^\n]*/.exec(native.stderr)![0];
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/in'),...source('/b')]:source('/in')),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,path).not.toBe(0);expect(opened,path).toBe(0);expect(result.diagnostics.map(diagnostic=>diagnostic.message),path).toContain(nativeLine);count++;
  }
  expect(count).toBe(7);
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
it('negotiates every accepted source as native does in each mode, with zero refusals',async({signal})=>{
 const wires=await nativeNegotiationOutcome('edgedetect',negotiationSources,signal);
 expect(wires.matched).toEqual(Object.fromEntries(negotiationSources.map(source=>[source,'gray'])));expect(wires.refused).toEqual({});expect(wires.checks).toBe(73);
 const colormix=await nativeNegotiationOutcome('edgedetect=mode=colormix',negotiationSources,signal);
 expect(colormix.matched).toEqual(Object.fromEntries(negotiationSources.map(source=>[source,source==='gray'?'gray':'gbrp'])));expect(colormix.refused).toEqual({});expect(colormix.checks).toBe(73);
 const canny=await nativeNegotiationOutcome('edgedetect=mode=canny',negotiationSources,signal);
 expect(canny.matched).toEqual({yuv420p:'yuv420p',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',argb:'gbrp',rgba:'gbrp',abgr:'gbrp',bgra:'gbrp',yuva420p:'yuv420p',gbrp:'gbrp',yuvj420p:'yuv420p',yuvj422p:'yuv422p',yuvj444p:'yuv444p'});expect(canny.refused).toEqual({});expect(canny.checks).toBe(73);
},240000);
