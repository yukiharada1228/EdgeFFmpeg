import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout,timestampString} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,compileVideoFilterGraph,createReplayVideoExecution,planTimedVideoGraph} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent,VideoFilterReport} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {executeTimedGraph} from '../../packages/avformat/src/actor-video/execute.js';
import type {Store} from '../../packages/avformat/src/actor-video/spool/index.js';
// blackdetect, freezedetect and scdet (packages/avfilter/src/video-ops/{blackdetect,freezedetect,scdet}.ts, video-detect.ts)
// against the pinned Native build. blackdetect counts black pixels per slice and sums the counters, so the thread count
// changes nothing; every Native run still pins one filtergraph thread.
const ffmpeg=resolve('.build/reference/ffmpeg'),threads=['-filter_threads','1'],EOF=-541478725;
const memoryStore=():Store<TimedVideoOutputEvent>=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,value);},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return value;},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:()=>memoryStore(),limits:{numericProfile:'darwin-arm64',maxEvents:256,scheduler}});
const media=()=>createMediaBackend({pixelArithmetic:'scalar'});
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:60000}});
const messages=(diagnostics:readonly {readonly message:string}[])=>diagnostics.map(entry=>entry.message).join('\n');
/** rawvideo frame bytes, including formats without frame storage here (their inputs are only refused). */
const frameBytes=(format:string,width:number,height:number)=>format==='gray16le'?2*width*height:format==='yuv420p10le'?2*pixelLayout('yuv420p',width,height).bytes:['yuva444p','gbrap'].includes(format)?4*width*height:pixelLayout(format,width,height).bytes;
interface Input {readonly format:string;readonly width:number;readonly height:number;readonly rate:number;readonly data:Uint8Array}
const rawArgs=(input:Input,path:string)=>['-f','rawvideo','-pixel_format',input.format,'-video_size',`${input.width}x${input.height}`,'-framerate',String(input.rate),'-i',path];
/**
 * A scripted clip: black runs (low bytes with a few bright ones, so the black ratio straddles the thresholds), noise,
 * exact and almost exact repeats (freezes), and hard cuts. Every byte of a frame follows the script, so each plane of
 * every layout sees the same structure.
 */
type Kind='black'|'dim'|'noise'|'freeze'|'jitter'|'bright';
const scripts:Readonly<Record<string,readonly Kind[]>>={
 mixed:['black','black','black','dim','black','noise','noise','noise','noise','freeze','freeze','jitter','freeze','freeze','bright','freeze','freeze','noise','black','black','black','noise','dim','dim'],
 long:[...Array<Kind>(8).fill('noise'),...Array<Kind>(62).fill('black'),...Array<Kind>(6).fill('noise'),...Array<Kind>(56).fill('freeze'),'noise','bright',...Array<Kind>(54).fill('black')],
 short:['noise','freeze'],
 one:['black'],
};
function clip(format:string,width:number,height:number,script:readonly Kind[],salt:number,rate=25):Input{
 const bytes=frameBytes(format,width,height),data=new Uint8Array(bytes*script.length);let seed=salt*7919+13;const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
 for(const [n,kind]of script.entries()){
  const frame=data.subarray(n*bytes,(n+1)*bytes),previous=n?data.subarray((n-1)*bytes,n*bytes):null;
  for(let i=0;i<bytes;i++){
   const r=next();
   frame[i]=kind==='black'?(r<10?200:r%40):kind==='dim'?(r<60?120:20+r%24):kind==='noise'?r:kind==='bright'?200+(r&31):previous?(kind==='jitter'&&r<20?Math.min(255,previous[i]!+1):previous[i]!):r;
  }
 }
 return {format,width,height,rate,data};
}
const stripAddress=(line:string)=>line.replace(/ @ 0x[0-9a-f]+\]/,']');
const filterLines=(stderr:string,names:readonly string[])=>stderr.split('\n').filter(line=>names.some(name=>line.startsWith(`[Parsed_${name}_`)||line.startsWith(`[${name}@`))).map(stripAddress);
/** metadata=print (f_metadata.c) for the output frames: frames without metadata print nothing. */
const metadataText=(frames:readonly VideoFrameData[])=>frames.map((frame,index)=>{const entries=Object.entries(frame.metadata).filter(([key])=>key.startsWith('lavfi.'));if(!entries.length)return '';const pts=frame.pts!;return `frame:${String(index).padEnd(4)} pts:${String(pts.value).padEnd(7)} pts_time:${timestampString(pts.value,pts.timeBase)}\n`+entries.map(([key,value])=>`${key}=${String(value)}\n`).join('');}).join('');
const collector=()=>{const logs:string[]=[],report:VideoFilterReport={log(instance,_level,text){logs.push(`[${instance}] ${text.replace(/\n$/,'')}`);}};return {report,logs};};
const decoded=(input:Input)=>{const bytes=frameBytes(input.format,input.width,input.height);return (n:number)=>decodeRawVideo({streamIndex:0,data:input.data.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:BigInt(input.rate)},flags:1},{pixelFormat:input.format,width:input.width,height:input.height},{maxFrameBytes:1<<20});};
const count=(input:Input)=>input.data.length/frameBytes(input.format,input.width,input.height);
/** One run of a chain on the activation actors or the timed executor with a report. */
async function library(path:'actor'|'timed',input:Input,chain:string):Promise<{readonly frames:VideoFrameData[];readonly logs:string[]}>{
 const frame=decoded(input),frames:VideoFrameData[]=[],{report,logs}=collector(),n=count(input),geometry={format:input.format,width:input.width,height:input.height},clock={timeBase:{num:1n,den:BigInt(input.rate)},frameRate:{num:BigInt(input.rate),den:1n}};
 if(path==='actor'){
  const actors=createFrameActors(chain,{maxSteps:1<<20,maxQueuedFrames:512,maxQueuedBytes:1<<24,maxFrameBytes:1<<20,arithmetic:'scalar',numericProfile:'darwin-arm64',filterThreads:1,report,inputs:[{...clock,geometry}]});
  try{for(let i=0;i<n;i++)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:frame(i)});actors.endInput(0,EOF,BigInt(n));
   for(let attempt=0;;attempt++){if(attempt>1<<12)throw new Error('Actor output did not end');const result=await actors.readFrame(0);if(result.code!==0){expect(result.code).toBe(EOF);break;}frames.push(result.event!.frame);}
  }finally{actors.dispose();}
 }else{
  const source=()=>({async *[Symbol.asyncIterator]():AsyncGenerator<TimedVideoOutputEvent>{for(let i=0;i<n;i++)yield {kind:'frame',frame:frame(i),duration:1n};yield {kind:'end',status:'eof',pts:BigInt(n),rawPts:BigInt(n),inputPts:null,secondaryErrors:[]};}});
  await executeTimedGraph(planTimedVideoGraph(chain,[{geometry,...clock}],[null]),[source],memoryStore,{numericProfile:'darwin-arm64',maxFrameBytes:1<<20,maxStateBytes:1<<22,arithmetic:'scalar',maxEvents:512,maxSyncResidentBytes:1<<22,maxOperatorSteps:1<<16,filterThreads:1,report,async frame(_output,event){frames.push(event.frame);}});
 }
 return {frames,logs};
}
const chains=['blackdetect=d=0','blackdetect=d=0.08:pic_th=0.9','blackdetect=black_min_duration=0.04:picture_black_ratio_th=0.5:pixel_black_th=0.2','blackdetect=0:0.99:0.16','blackdetect','blackdetect=d=0:pix_th=0',
 'freezedetect=d=0','freezedetect=n=0.01:d=0.08','freezedetect=noise=0.0001:duration=0.04','freezedetect=0.2:0.1','freezedetect','freezedetect=n=1:d=0.12',
 'scdet=t=0','scdet=threshold=5','scdet=t=20:s=1','scdet=3:1','scdet','scdet=t=100',
 'blackdetect=d=0,freezedetect=d=0.04,scdet=t=8','scdet=t=10,blackdetect=d=0.04','hflip,freezedetect=d=0.08,vflip'] as const;
it('matches native logs and frame metadata of blackdetect, freezedetect and scdet on the actor and timed paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-detect-library-'));const seen=new Set<string>();let checked=0;
 try{
  const inputs=[clip('gray',9,7,scripts.mixed!,1),clip('yuv420p',10,6,scripts.mixed!,2),clip('yuv422p',7,5,scripts.mixed!,3),clip('yuv444p',6,4,scripts.mixed!,4),clip('nv12',8,6,scripts.mixed!,5),clip('gray',6,4,scripts.long!,6,50),clip('yuv420p',5,3,scripts.short!,7),clip('gray',4,4,scripts.one!,8),
   // Flat 4x4 frames: a step of 68 gives mafd 26.5625 exactly, which "%0.3f" rounds to even (26.562).
   {format:'gray',width:4,height:4,rate:25,data:Uint8Array.from([0,68,68,0,136,137,137].flatMap(value=>Array<number>(16).fill(value)))}];
  for(const input of inputs){writeFileSync(join(root,'in.raw'),input.data);
   for(const chain of chains){
    const meta=join(root,'meta.txt');rmSync(meta,{force:true});
    const native=spawnSync(ffmpeg,['-hide_banner','-nostats',...threads,...rawArgs(input,join(root,'in.raw')),'-vf',`${chain},metadata=print:file=${meta}`,'-f','null','-'],{encoding:'utf8'});expect(native.status,native.stderr).toBe(0);
    const logs=filterLines(native.stderr,['blackdetect','freezedetect','scdet']),metadata=existsSync(meta)?readFileSync(meta,'utf8'):'';
    // blackdetect slices rows and sums the per-slice counters: Native's thread count changes nothing.
    if(chain==='blackdetect=d=0'){const threaded=spawnSync(ffmpeg,['-hide_banner','-nostats','-filter_threads','5',...rawArgs(input,join(root,'in.raw')),'-vf',chain,'-f','null','-'],{encoding:'utf8'});expect(filterLines(threaded.stderr,['blackdetect'])).toEqual(logs);}
    if(input.data.length===16*7&&chain==='scdet=t=0')expect(metadata).toContain('lavfi.scd.score=26.562');
    for(const line of [...logs,...metadata.split('\n')]){const key=/(black_start|black_end|freeze_start|freeze_duration|freeze_end|scd\.mafd|scd\.score|scd\.time|lavfi\.scd\.score: )/.exec(line)?.[1];if(key)seen.add((line.startsWith('[')?'log ':'meta ')+key);}
    for(const path of ['actor','timed'] as const){const actual=await library(path,input,chain),label=`${path}/${input.format}/${input.width}x${input.height}/${count(input)}/${chain}`;expect(actual.logs,label).toEqual(logs);expect(metadataText(actual.frames),label).toBe(metadata);checked++;}
   }
  }
  expect(checked).toBe(9*chains.length*2);
  expect([...seen].sort()).toEqual(['log black_start','log freeze_duration','log freeze_end','log freeze_start','log lavfi.scd.score: ','meta black_end','meta black_start','meta freeze_duration','meta freeze_end','meta freeze_start','meta scd.mafd','meta scd.score','meta scd.time']);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native framecrc, rawvideo and the filter logs through the timed backend CLI on the producer and pull schedulers, across formats and neighbours',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-detect-cli-'));let checked=0;
 try{
  // testsrc with a black fade-out and a frozen tail, rendered by Native.
  const lavfi=(format:string)=>{const file=join(root,'lavfi.raw');execFileSync(ffmpeg,['-y','-v','error','-f','lavfi','-i','testsrc=size=16x12:rate=25:duration=0.6,fade=out:st=0.24:d=0.12,tpad=stop_mode=clone:stop=6','-pix_fmt',format,'-f','rawvideo',file]);return {format,width:16,height:12,rate:25,data:new Uint8Array(readFileSync(file))};};
  const inputs:Input[]=[lavfi('yuv420p'),lavfi('rgb24'),clip('gray',9,7,scripts.mixed!,11),clip('nv21',6,4,scripts.mixed!,12),clip('bgr24',5,3,scripts.mixed!,13),clip('rgba',6,4,scripts.mixed!,14),clip('gbrp',6,5,scripts.mixed!,15),clip('yuva420p',6,4,scripts.mixed!,16),clip('argb',4,3,scripts.mixed!,17),{format:'yuv444p',width:5,height:3,rate:25,data:new Uint8Array(0)}];
  const cli=['blackdetect=d=0','blackdetect=d=0.04:pic_th=0.9:pix_th=0.15','freezedetect=d=0','freezedetect=n=0.02:d=0.04','scdet=t=0','scdet=t=4:s=1','scdet=t=10,hflip','setpts=2*PTS,blackdetect=d=0,freezedetect=d=0.08','fps=10,scdet=t=1','trim=start_frame=2,freezedetect=d=0,trim=end_frame=12','blackdetect=d=0,tpad=stop_mode=clone:stop=2,scdet=t=1,format=yuv444p'];
  const refusedFor=(format:string,chain:string)=>chain.includes('blackdetect')&&['rgba','argb'].includes(format)?'':null;
  for(const input of inputs){const files=new Map([['/in',input.data]]);writeFileSync(join(root,'in.raw'),input.data);
   for(const chain of cli){
    const blackdetectAlphaRefusal=refusedFor(input.format,chain);
    for(const format of ['framecrc','rawvideo'])for(const scheduler of ['producer','pull'] as const){
     const after=['-vf',chain,'-c:v','rawvideo','-bitexact','-f',format],label=`${input.format}/${chain}/${format}/${scheduler}`;rmSync(join(root,'out'),{force:true});
     const native=spawnSync(ffmpeg,['-hide_banner','-nostats','-y',...threads,...rawArgs(input,join(root,'in.raw')),...after,join(root,'out')],{encoding:'utf8'});expect(native.status,label+native.stderr).toBe(0);
     const sink=collectingOutput();let opened=0;const result=await frontend(files,timed(scheduler),()=>{opened++;return sink.output;}).exec(['-y',...rawArgs(input,'/in'),...after,'/out']);
     if(blackdetectAlphaRefusal!==null){expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(messages(result.diagnostics),label).toMatch(/not implemented/);checked++;continue;}
     expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
     expect(result.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message),label).toEqual(filterLines(native.stderr,['blackdetect','freezedetect','scdet']));
     expect(Buffer.from(sink.bytes()),label).toEqual(existsSync(join(root,'out'))?readFileSync(join(root,'out')):Buffer.alloc(0));checked++;
    }
   }
  }
  // -filter_complex with named instances reaches the same chain-only planner.
  const input=clip('yuv420p',8,6,scripts.mixed!,21),files=new Map([['/in',input.data]]);writeFileSync(join(root,'in.raw'),input.data);
  for(const graph of ['[0:v]blackdetect@b=d=0,scdet@s=t=5[out]','[0:v]freezedetect@f=d=0.04:n=0.01[out]'])for(const scheduler of ['producer','pull'] as const){
   const after=['-filter_complex',graph,'-map','[out]','-c:v','rawvideo','-bitexact','-f','framecrc'];
   const native=spawnSync(ffmpeg,['-hide_banner','-nostats','-y',...threads,...rawArgs(input,join(root,'in.raw')),...after,join(root,'out')],{encoding:'utf8'});expect(native.status).toBe(0);
   const sink=collectingOutput(),result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...rawArgs(input,'/in'),...after,'/out']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
   const logs=filterLines(native.stderr,['blackdetect','freezedetect','scdet']);expect(logs.length,graph).toBeGreaterThan(0);
   expect(result.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message),graph).toEqual(logs);expect(Buffer.from(sink.bytes()),graph).toEqual(readFileSync(join(root,'out')));checked++;
  }
  expect(checked).toBe(inputs.length*cli.length*4+4);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('negotiates the formats native negotiates from every executable input, or refuses them by name before any output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-detect-negotiation-'));const seen=new Set<string>();let checked=0;
 try{
  for(const chain of ['blackdetect','blackdetect=alpha=1','freezedetect','scdet'])for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp','gray16le','yuv420p10le','yuva444p','gbrap']){
   const bytes=frameBytes(format,4,4),data=new Uint8Array(bytes*2);writeFileSync(join(root,'in.raw'),data);
   const run=spawnSync(ffmpeg,['-hide_banner',...threads,'-f','rawvideo','-pixel_format',format,'-video_size','4x4','-i',join(root,'in.raw'),'-vf',`${chain},showinfo`,'-f','null','-'],{encoding:'utf8'}),picked=/fmt:([a-z0-9]+)/.exec(run.stderr)?.[1];expect(picked,`${chain}/${format}`).toBeDefined();
   const storable={'blackdetect':['gray','yuv420p','yuv422p','yuv444p','nv12','nv21','yuva420p'],'blackdetect=alpha=1':['yuva420p'],'freezedetect':['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp'],'scdet':['rgb24','bgr24','rgba','abgr','bgra','gray','yuv420p','yuv422p','yuv444p']}[chain]!.includes(picked!);
   const source=['gray16le','yuv420p10le','yuva444p','gbrap'].includes(format)?null:format;
   if(source){
    const clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};let actual:string;
    try{actual=planTimedVideoGraph(chain,[{geometry:{format,width:4,height:4},...clock}],[null]).registration.find(node=>node.step.name===chain.split('=')[0])!.inputs[0]!.format;}catch(error){actual='refused '+(error as Error).message;}
    if(storable)expect(actual,`${chain}/${format}`).toBe(picked);else expect(actual,`${chain}/${format}`).toMatch(new RegExp(`refused .*${picked}.*not implemented`));
   }
   let opened=0;const sink=collectingOutput(),result=await frontend(new Map([['/in',data]]),timed('pull'),()=>{opened++;return sink.output;}).exec(['-y','-f','rawvideo','-pixel_format',format,'-video_size','4x4','-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out']);
   if(storable&&source){expect(result.exitCode,`${chain}/${format}`+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()).length).toBe(2*frameBytes(picked!,4,4));}
   else{expect(result.exitCode,`${chain}/${format}`).not.toBe(0);expect(opened,`${chain}/${format}`).toBe(0);expect(messages(result.diagnostics),`${chain}/${format}`).toMatch(/not implemented|Unsupported video pixel format|Unsupported/);}
   seen.add(`${chain}:${format}>${storable?'':'refused '}${picked}`);checked++;
  }
  expect(checked).toBe(4*18);
  expect([...seen].filter(entry=>/:(rgb24|rgba|gbrp|yuv420p|gray|nv12|yuva420p)>/.test(entry)).sort()).toEqual([
   'blackdetect:gbrp>yuv444p','blackdetect:gray>gray','blackdetect:nv12>nv12','blackdetect:rgb24>yuv444p','blackdetect:rgba>refused yuva444p','blackdetect:yuv420p>yuv420p','blackdetect:yuva420p>yuva420p',
   'blackdetect=alpha=1:gbrp>refused yuva444p','blackdetect=alpha=1:gray>refused yuva444p','blackdetect=alpha=1:nv12>yuva420p','blackdetect=alpha=1:rgb24>refused yuva444p','blackdetect=alpha=1:rgba>refused yuva444p','blackdetect=alpha=1:yuv420p>yuva420p','blackdetect=alpha=1:yuva420p>yuva420p',
   'freezedetect:gbrp>gbrp','freezedetect:gray>gray','freezedetect:nv12>nv12','freezedetect:rgb24>rgb24','freezedetect:rgba>rgba','freezedetect:yuv420p>yuv420p','freezedetect:yuva420p>yuva420p',
   'scdet:gbrp>rgb24','scdet:gray>gray','scdet:nv12>yuv420p','scdet:rgb24>rgb24','scdet:rgba>rgba','scdet:yuv420p>yuv420p','scdet:yuva420p>rgba']);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('fails like native on option errors and refuses unsupported paths, bounds, formats and graphs before opening any output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-detect-reject-'));let checked=0;
 try{
  const input=clip('gray',8,6,scripts.mixed!,31),deep:Input={format:'gray16le',width:8,height:6,rate:25,data:new Uint8Array(2*8*6*3)},files=new Map([['/in',input.data],['/deep',deep.data]]);writeFileSync(join(root,'in.raw'),input.data);writeFileSync(join(root,'deep.raw'),deep.data);
  // [chain, Native status (0 when Native accepts and this implementation refuses), diagnostic pattern]
  const cases:readonly (readonly [string,number,RegExp])[]=[
   ['blackdetect=pic_th=2',222,/'pic_th' to filter 'blackdetect': Result too large/],['blackdetect=d=-1',222,/'d' to filter 'blackdetect': Result too large/],['blackdetect=d=1e400',222,/Result too large/],
   ['blackdetect=d=abc',234,/Unable to parse "d" option value "abc"/],['blackdetect=pix_th=nan',234,/Unable to parse "pix_th"/],['blackdetect=alpha=2',234,/"alpha" option value "2" as boolean/],
   ['blackdetect=foo=1',8,/'foo' to filter 'blackdetect': Option not found/],['blackdetect=1:0.5:0.2:0:9',234,/No option name near '9'/],['blackdetect=enable=1',176,/Timeline \('enable' option\) not supported with filter 'blackdetect'/],
   ['freezedetect=n=2',222,/'n' to filter 'freezedetect': Result too large/],['freezedetect=d=abc',234,/Unable to parse "d" option value "abc" as duration/],['freezedetect=d=-1',222,/'d' to filter 'freezedetect': Result too large/],
   ['freezedetect=0.1:1:x',234,/No option name near 'x'/],['freezedetect=noise=1/0',222,/Result too large/],['freezedetect=enable=1',176,/Timeline/],
   ['scdet=t=101',222,/'t' to filter 'scdet': Result too large/],['scdet=s=2',234,/"s" option value "2" as boolean/],['scdet=t=nan',234,/Unable to parse "t"/],['scdet=threshold=-0.5',222,/Result too large/],['scdet=sc_pass=yes:bar=1',8,/Option not found/],
   ['blackdetect=threads=2',0,/generic option threads/],['blackdetect,blackdetect=d=0',0,/Several filters logging at uninit/],['hflip,blackdetect=d=0,vflip,blackdetect',0,/Several filters logging at uninit/],
  ];
  for(const [chain,status,pattern]of cases){
   rmSync(join(root,'native.out'),{force:true});const native=spawnSync(ffmpeg,['-y','-v','error',...threads,...rawArgs(input,join(root,'in.raw')),'-vf',chain,'-c:v','rawvideo','-f','framecrc',join(root,'native.out')],{encoding:'utf8'});expect(native.status,chain).toBe(status);if(status)expect(existsSync(join(root,'native.out')),chain).toBe(false);
   for(const scheduler of ['producer','pull'] as const){
    let opened=0;const result=await frontend(files,timed(scheduler),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(input,'/in'),'-vf',chain,'-c:v','rawvideo','-f','framecrc','/out']);
    expect(result.exitCode,`${chain}/${scheduler}`).not.toBe(0);if(status)expect(result.exitCode,`${chain}/${scheduler}`).toBe(status);expect(opened,`${chain}/${scheduler}`).toBe(0);expect(messages(result.diagnostics),`${chain}/${scheduler}`).toMatch(pattern);checked++;
   }
   expect(()=>planTimedVideoGraph(chain,[{geometry:{format:'gray',width:8,height:6},timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}}],[null]),chain).toThrow(pattern);checked++;
  }
  // Output bounds: Native's filter still receives frames past them (it logs about frames the output drops).
  for(const bound of [['-frames:v','3'],['-t','0.1'],['-to','0.2'],['-vframes','2']])for(const name of ['blackdetect','freezedetect','scdet'])for(const scheduler of ['producer','pull'] as const){
   let opened=0;const result=await frontend(files,timed(scheduler),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(input,'/in'),'-vf',name,...bound,'-c:v','rawvideo','-f','framecrc','/out']);
   expect(result.exitCode,`${name}/${bound.join(' ')}`).not.toBe(0);expect(opened).toBe(0);expect(messages(result.diagnostics)).toMatch(new RegExp(`${name} with an output -frames:v, -t or -to bound is not implemented`));checked++;
  }
  // Bit depths above 8 have no storage; the media backend, the linear, graph and stream paths refuse the chain-only operators.
  for(const name of ['blackdetect','freezedetect','scdet']){
   for(const scheduler of ['producer','pull'] as const){let opened=0;const result=await frontend(files,timed(scheduler),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(deep,'/deep'),'-vf',name,'-c:v','rawvideo','-f','framecrc','/out']);expect(result.exitCode,name).not.toBe(0);expect(opened).toBe(0);expect(messages(result.diagnostics)).toMatch(/gray16le|not implemented|Unsupported/);checked++;}
   let opened=0;const result=await frontend(files,media(),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(input,'/in'),'-vf',name,'-f','framecrc','/out']);expect(result.exitCode,name).not.toBe(0);expect(opened).toBe(0);expect(messages(result.diagnostics)).toMatch(new RegExp(`${name} is implemented only on the timed video backend`));checked++;
   const complex=await frontend(files,media(),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(input,'/in'),'-filter_complex',`[0:v]split[a][b];[a]${name}[x];[b]null[y]`,'-map','[x]','-f','framecrc','/x','-map','[y]','-f','framecrc','/y']);expect(complex.exitCode,name).not.toBe(0);expect(opened).toBe(0);checked++;
   expect(()=>compileVideoFilterChain(name).plan('gray',8,6),name).toThrow();
   expect(()=>compileVideoFilterGraph(`[0:v]${name}[o]`).plan({format:'gray',width:8,height:6},[null]),name).toThrow();
   expect(()=>createReplayVideoExecution(`[0:v]${name}[o]`,[{geometry:{format:'gray',width:8,height:6},timeBase:{num:1n,den:25n},open:()=>{throw new Error('Unexpected open');}}],[null],{maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<24,maxSourceTraversals:4}),name).toThrow();
   // Several inputs, outputs or split are refused for chain-only operators on the timed backend.
   const split=await frontend(files,timed('pull'),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(input,'/in'),'-filter_complex',`[0:v]split[a][b];[a]${name}[x];[b]null[y]`,'-map','[x]','-c:v','rawvideo','-f','framecrc','/x','-map','[y]','-c:v','rawvideo','-f','framecrc','/y']);expect(split.exitCode,name).not.toBe(0);expect(opened).toBe(0);checked+=4;
  }
  expect(checked).toBe(cases.length*3+4*3*2+3*8);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
