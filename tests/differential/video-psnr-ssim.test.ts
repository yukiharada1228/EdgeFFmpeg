import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileMultiInputVideoFilterGraph,createReplayVideoExecution,planTimedVideoGraph} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent,VideoFilterReport} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {executeTimedGraph} from '../../packages/avformat/src/actor-video/execute.js';
import type {Store} from '../../packages/avformat/src/actor-video/spool/index.js';
const ffmpeg=resolve('.build/reference/ffmpeg'),EOF=-541478725,budget={maxFrameBytes:1<<20,maxStateBytes:1<<22,maxResidentBytes:1<<24};
/** Structured ramps in every third byte, LCG noise elsewhere; salt separates the main and reference streams. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3?seed>>>24:(i*37+salt*13)&255;});};
/** A near copy of data: every seventh byte nudged by a small signed step, so PSNR and SSIM take realistic values. */
const nearCopy=(data:Uint8Array,salt:number)=>Uint8Array.from(data,(value,i)=>i%7===salt%7?Math.max(0,Math.min(255,value+((i*salt)%9)-4)):value);
const memoryStore=():Store<TimedVideoOutputEvent>=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,value);},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return value;},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
/** metadata=print's text for one output frame list (frames without lavfi metadata print nothing, as f_metadata.c). */
const ptsTime=(value:bigint,base:Rational)=>{const seconds=Number(value)*Number(base.num)/Number(base.den);return String(Number(seconds.toPrecision(6)));};
const metadataText=(frames:readonly VideoFrameData[])=>frames.map((frame,index)=>{const entries=Object.entries(frame.metadata).filter(([key])=>key.startsWith('lavfi.'));if(!entries.length)return '';const pts=String(frame.pts!.value);return `frame:${String(index).padEnd(4)} pts:${pts.padEnd(7)} pts_time:${ptsTime(frame.pts!.value,frame.pts!.timeBase)}\n`+entries.map(([key,value])=>`${key}=${String(value)}\n`).join('');}).join('');
interface Stream {readonly data:Uint8Array;readonly frames:number;readonly rate:number}
interface Case {readonly format:string;readonly width:number;readonly height:number;readonly main:Stream;readonly ref:Stream}
interface Observed {readonly metadata:string;readonly stats:string;readonly logs:readonly string[];readonly frames:readonly VideoFrameData[]}
/** Native reference: two rawvideo inputs into [0:v][1:v]<filter>, metadata=print to a file, -f null; logs are the filter instance's stderr lines without the context prefix. */
function native(root:string,item:Case,description:string,threads=1):Observed{
 const frameBytes=pixelLayout(item.format,item.width,item.height).bytes;writeFileSync(join(root,'main.raw'),item.main.data.subarray(0,frameBytes*item.main.frames));writeFileSync(join(root,'ref.raw'),item.ref.data.subarray(0,frameBytes*item.ref.frames));
 const stats=join(root,'stats.txt'),meta=join(root,'meta.txt');rmSync(stats,{force:true});rmSync(meta,{force:true});
 const input=(file:string,rate:number)=>['-f','rawvideo','-pixel_format',item.format,'-video_size',`${item.width}x${item.height}`,'-framerate',String(rate),'-i',join(root,file)];
 const result=spawnSync(ffmpeg,['-hide_banner','-nostats','-filter_threads',String(threads),...input('main.raw',item.main.rate),...input('ref.raw',item.ref.rate),'-lavfi',`[0:v][1:v]${description.replace('STATS',stats)},metadata=print:file=${meta}`,'-f','null','-'],{encoding:'utf8',timeout:20000});
 if(result.status!==0)throw new Error(`native ${description}: ${result.stderr}`);
 const name=/^(psnr|ssim)/.exec(description)![1]!;
 return {metadata:existsSync(meta)?readFileSync(meta,'utf8'):'',stats:existsSync(stats)?readFileSync(stats,'utf8'):'',logs:result.stderr.split('\n').filter(line=>line.startsWith(`[Parsed_${name}_0 @ `)).map(line=>line.replace(/^\[[^\]]*\] /,'')),frames:[]};
}
const decoder=(item:Case,stream:Stream)=>{const frameBytes=pixelLayout(item.format,item.width,item.height).bytes,timeBase={num:1n,den:BigInt(stream.rate)};return (n:number)=>decodeRawVideo({streamIndex:0,data:stream.data.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase,flags:1},{pixelFormat:item.format,width:item.width,height:item.height},{maxFrameBytes:budget.maxFrameBytes});};
const collector=()=>{const logs:string[]=[],stats:string[]=[],report:VideoFilterReport={log(_instance,_level,text){logs.push(text.replace(/\n$/,''));},openStats:()=>text=>{stats.push(text);}};return {report,finish:(frames:VideoFrameData[]):Observed=>({metadata:metadataText(frames),stats:stats.join(''),logs,frames})};};
type Path='stream'|'actor'|'timed';
/** One execution of [in0][in1]<description> on a path with the case's two streams; the graph path needs one shared source and is exercised separately. */
async function run(path:Path,item:Case,description:string,threads=1):Promise<Observed>{
 const graph=`[in0][in1]${description.replace('STATS','stats.txt')}[out]`,main=decoder(item,item.main),ref=decoder(item,item.ref),shape={format:item.format,width:item.width,height:item.height},{report,finish}=collector(),frames:VideoFrameData[]=[];
 const clock=(stream:Stream)=>({timeBase:{num:1n,den:BigInt(stream.rate)},frameRate:{num:BigInt(stream.rate),den:1n}});
 if(path==='stream'){
  const source=(stream:Stream,decode:(n:number)=>VideoFrameData)=>({geometry:shape,timeBase:clock(stream).timeBase,async *open(){for(let n=0;n<stream.frames;n++)yield decode(n);}});
  const execution=createReplayVideoExecution(graph,[source(item.main,main),source(item.ref,ref)],[null],{...budget,maxSourceTraversals:16},{arithmetic:'scalar',filterThreads:threads,report});
  try{for await(const frame of execution.outputs[0]!.frames)frames.push(frame);}finally{await execution.close();}
 }else if(path==='actor'){
  const actors=createFrameActors(graph,{maxSteps:1<<16,maxQueuedFrames:64,maxQueuedBytes:1<<22,maxFrameBytes:budget.maxFrameBytes,arithmetic:'scalar',numericProfile:'darwin-arm64',filterThreads:threads,report,inputs:[{...clock(item.main),geometry:shape},{...clock(item.ref),geometry:shape}]});
  try{for(let n=0;n<item.main.frames;n++)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:main(n)});actors.endInput(0,EOF,BigInt(item.main.frames));for(let n=0;n<item.ref.frames;n++)actors.sendFrameInput(1,{kind:'frame',duration:1n,frame:ref(n)});actors.endInput(1,EOF,BigInt(item.ref.frames));
   for(let attempt=0;;attempt++){if(attempt>256)throw new Error('Actor output did not end');const result=await actors.readFrame(0);if(result.code!==0){expect(result.code).toBe(EOF);break;}frames.push(result.event!.frame);}}finally{actors.dispose();}
 }else{
  const source=(stream:Stream,decode:(n:number)=>VideoFrameData)=>()=>({async *[Symbol.asyncIterator]():AsyncGenerator<TimedVideoOutputEvent>{for(let n=0;n<stream.frames;n++)yield {kind:'frame',frame:decode(n),duration:1n};yield {kind:'end',status:'eof',pts:BigInt(stream.frames),rawPts:BigInt(stream.frames),inputPts:null,secondaryErrors:[]};}});
  await executeTimedGraph(planTimedVideoGraph(graph,[{geometry:shape,...clock(item.main)},{geometry:shape,...clock(item.ref)}],[null]),[source(item.main,main),source(item.ref,ref)],memoryStore,{numericProfile:'darwin-arm64',maxFrameBytes:budget.maxFrameBytes,maxStateBytes:budget.maxStateBytes,arithmetic:'scalar',maxEvents:64,maxSyncResidentBytes:1<<22,maxOperatorSteps:1<<16,filterThreads:threads,report,async frame(_output,event){frames.push(event.frame);}});
 }
 return finish(frames);
}
const stream=(item:{format:string;width:number;height:number},frames:number,salt:number,rate=25,base?:Uint8Array):Stream=>{const bytes=pixelLayout(item.format,item.width,item.height).bytes*frames;return {data:base?nearCopy(base.subarray(0,bytes),salt):pattern(bytes,salt),frames,rate};};
const cases=(format:string,width:number,height:number):Case[]=>{const shape={format,width,height},main=stream(shape,4,1);return [
 {format,width,height,main,ref:stream(shape,4,2,25,main.data)},
 {format,width,height,main:stream(shape,3,3),ref:stream(shape,5,4)},
 {format,width,height,main:stream(shape,5,5),ref:{...stream(shape,2,6,25,stream(shape,5,5).data)}},
];};
const formats=[['yuv420p',16,12],['yuv422p',12,8],['yuv444p',9,10],['gray',13,9],['gbrp',12,8],['yuva420p',16,8]] as const;
it('matches native psnr and ssim metadata, stats files and summary logs on the stream, actor and timed paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-psnr-ssim-'));let checked=0;
 try{
  for(const [format,width,height]of formats)for(const [caseIndex,item]of cases(format,width,height).entries())for(const description of ['psnr=stats_file=STATS','psnr=stats_file=STATS:stats_version=2:output_max=1','ssim=stats_file=STATS']){
   if(description.startsWith('ssim')&&format==='yuva420p')continue;
   const expected=native(root,item,description);expect(expected.logs.length,description).toBeGreaterThan(0);
   for(const path of ['stream','actor','timed'] as const){const actual=await run(path,item,description),label=`${path}/${format}/${caseIndex}/${description}`;expect(actual.stats,label).toBe(expected.stats);expect(actual.metadata,label).toBe(expected.metadata);expect(actual.logs,label).toEqual(expected.logs);checked++;}
  }
  expect(checked).toBe((6*3*3-3)*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native framesync options eof_action, shortest, repeatlast and ts_sync_mode, mixed rates and identical inputs on every framesync path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-psnr-ssim-sync-'));let checked=0;
 try{
  const shape={format:'yuv420p',width:16,height:16},long=stream(shape,6,7),short=stream(shape,3,8);
  const items:Case[]=[
   {...shape,main:short,ref:long},{...shape,main:long,ref:short},
   {...shape,main:stream(shape,4,9,25),ref:stream(shape,7,10,50)},{...shape,main:stream(shape,6,11,50),ref:stream(shape,3,12,25)},
   {...shape,main:stream(shape,5,13,25),ref:stream(shape,4,14,30)},{...shape,main:long,ref:{...long,frames:4}},
  ];
  for(const [caseIndex,item]of items.entries())for(const filter of ['psnr','ssim'])for(const options of ['','eof_action=endall','eof_action=pass','shortest=1','repeatlast=0','ts_sync_mode=nearest','ts_sync_mode=nearest:repeatlast=0','eof_action=repeat:shortest=0:repeatlast=1']){
   const description=`${filter}=stats_file=STATS${options?':'+options:''}`,expected=native(root,item,description);
   for(const path of ['stream','actor','timed'] as const){const actual=await run(path,item,description),label=`${path}/${caseIndex}/${description}`;expect(actual.stats,label).toBe(expected.stats);expect(actual.metadata,label).toBe(expected.metadata);expect(actual.logs,label).toEqual(expected.logs);checked++;}
  }
  expect(checked).toBe(6*2*8*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native ssim slice partitions under pinned filter thread counts, NaN chroma scores and inf for identical inputs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-psnr-ssim-threads-'));let checked=0;
 try{
  for(const [format,width,height]of [['yuv420p',32,40],['gray',21,37],['gbrp',24,19],['yuv420p',8,8],['yuv444p',7,6]] as const){
   const shape={format,width,height},main=stream(shape,3,21),items:Case[]=[{...shape,main,ref:stream(shape,3,22,25,main.data)},{...shape,main,ref:{...main}}];
   for(const [caseIndex,item]of items.entries())for(const threads of [1,2,3,5,16])for(const filter of ['ssim','psnr']){
    const description=`${filter}=stats_file=STATS`,expected=native(root,item,description,threads);
    for(const path of ['stream','actor','timed'] as const){const actual=await run(path,item,description,threads),label=`${path}/${format}/${width}x${height}/${caseIndex}/${threads}/${filter}`;expect(actual.stats,label).toBe(expected.stats);expect(actual.metadata,label).toBe(expected.metadata);expect(actual.logs,label).toEqual(expected.logs);checked++;}
   }
  }
  expect(checked).toBe(5*2*5*2*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native psnr and ssim on the single-source graph path through split, with one instance per plan',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-psnr-ssim-graph-'));let checked=0;
 try{
  for(const [format,width,height]of formats)for(const [branch,filter] of [['hflip','psnr'],['vflip','ssim'],['negate','psnr'],['null','ssim']] as const){
   if(filter==='ssim'&&format==='yuva420p')continue;
   const bytes=pixelLayout(format,width,height).bytes,data=pattern(bytes*3,width+height),file=join(root,'input.raw'),stats=join(root,'stats.txt'),meta=join(root,'meta.txt');writeFileSync(file,data);rmSync(stats,{force:true});rmSync(meta,{force:true});
   const description=`split[a][b];[b]${branch}[c];[a][c]${filter}=stats_file=STATS`;
   const result=spawnSync(ffmpeg,['-hide_banner','-nostats','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-i',file,'-lavfi',`[0:v]${description.replace('STATS',stats)},metadata=print:file=${meta}`,'-f','null','-'],{encoding:'utf8'});expect(result.status,result.stderr).toBe(0);
   const {report,finish}=collector(),plan=compileMultiInputVideoFilterGraph(`[in]${description.replace('STATS','s.txt')}[out]`).plan([{format,width,height}],[null],{arithmetic:'scalar',filterThreads:1,report}),frames:VideoFrameData[]=[];
   for(let n=0;n<3;n++){const frame=decodeRawVideo({streamIndex:0,data:data.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:budget.maxFrameBytes});frames.push(plan.applyBatch([frame],budget)[0]!);}
   plan.finish();const actual=finish(frames),label=`${format}/${description}`;
   expect(actual.stats,label).toBe(readFileSync(stats,'utf8'));expect(actual.metadata,label).toBe(readFileSync(meta,'utf8'));expect(actual.logs,label).toEqual(result.stderr.split('\n').filter(line=>line.startsWith(`[Parsed_${filter}_`)).map(line=>line.replace(/^\[[^\]]*\] /,'')));
   expect(()=>plan.applyBatch([decodeRawVideo({streamIndex:0,data:data.slice(0,bytes),pts:9n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:budget.maxFrameBytes})],budget)).toThrow(/finished/);checked++;
  }
  expect(checked).toBe(6*4-2);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
const cliFrontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend)=>{const sinks=new Map<string,ReturnType<typeof collectingOutput>>();return {sinks,ffmpeg:new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){const sink=collectingOutput();sinks.set(path,sink);return sink.output;}},backend,budget:{maxResidentBytes:1<<23,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}})};};
const timedBackend=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:()=>memoryStore(),limits:{numericProfile:'darwin-arm64',maxEvents:64,scheduler}});
const strip=(line:string)=>line.replace(/^\[[^\]]*\] /,'');
it('matches native psnr and ssim through the CLI: -lavfi with -f null, mapped rawvideo/framecrc outputs, stats files and stdout on the media and timed backends',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-psnr-ssim-cli-'));let checked=0;
 try{
  for(const [format,width,height]of [['yuv420p',16,16],['gbrp',12,8],['gray',13,9]] as const){
   const bytes=pixelLayout(format,width,height).bytes,a=pattern(bytes*4,31),b=nearCopy(pattern(bytes*5,31),3),files=new Map([['/a',a],['/b',b]]);writeFileSync(join(root,'a.raw'),a);writeFileSync(join(root,'b.raw'),b);
   const input=(path:string)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25','-i',path];
   const cases:readonly (readonly [string,readonly string[],readonly ('media'|'producer'|'pull'|'activation')[]])[]=[
    ['[0:v][1:v]psnr=stats_file=STATS',['-f','null','-'],['media']],
    ['[0:v][1:v]ssim=stats_file=STATS:repeatlast=0',['-f','null','/dev/null'],['media']],
    ['[0:v][1:v]psnr=stats_file=STATS:stats_version=2[out]',['-map','[out]','-f','framecrc','OUT'],['media','producer','pull','activation']],
    ['[0:v][1:v]ssim=stats_file=STATS:shortest=1[out]',['-map','[out]','-f','rawvideo','OUT'],['media','producer','pull']],
    ['[1:v][0:v]psnr=stats_file=-:eof_action=pass[out]',['-map','[out]','-f','framecrc','OUT'],['media','producer']],
    ['[0:v]split[x][y];[y]hflip[z];[x][z]ssim=stats_file=STATS[out]',['-map','[out]','-f','framecrc','OUT'],['media','pull']],
    ['[0:v]split[x][y];[y]vflip[z];[x][z]psnr=f=STATS',['-f','null','-'],['media']],
   ];
   for(const [graph,after,backends]of cases){
    const single=!graph.includes('[1:v]'),stats=join(root,'stats.txt'),out=join(root,'out.bin');rmSync(stats,{force:true});rmSync(out,{force:true});
    const sources=single?input(join(root,'a.raw')):[...input(join(root,'a.raw')),...input(join(root,'b.raw'))],nativeAfter=after.map(value=>value==='OUT'?out:value),muxed=!after.includes('null');
    const native=spawnSync(ffmpeg,['-hide_banner','-nostats','-y','-cpuflags','0',...sources,'-lavfi',graph.replace('STATS',stats),...nativeAfter.slice(0,-1),...(muxed?['-bitexact']:[]),nativeAfter.at(-1)!],{timeout:20000});
    expect(native.status,native.stderr.toString()).toBe(0);const expectedLogs=native.stderr.toString().split('\n').filter(line=>/^\[Parsed_(psnr|ssim)_\d+ @ /.test(line)).map(strip);expect(expectedLogs.length).toBeGreaterThan(0);
    for(const backendName of backends){
     const {ffmpeg:frontend,sinks}=cliFrontend(files,backendName==='media'?createMediaBackend({pixelArithmetic:'scalar'}):timedBackend(backendName)),ours=after.map(value=>value==='OUT'?'/out':value);
     const result=await frontend.exec(['-y',...(single?input('/a'):[...input('/a'),...input('/b')]),'-lavfi',graph.replace('STATS','/stats.txt'),...ours.slice(0,-1),...(muxed?['-bitexact',...(backendName==='media'?[]:['-c:v','rawvideo'])]:[]),ours.at(-1)!]);
     const label=`${backendName}/${format}/${graph}/${after.join(' ')}`;expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
     expect(result.diagnostics.filter(item=>item.code==='filter-log'||item.code==='filter-warning').map(item=>strip(item.message)),label).toEqual(expectedLogs);
     if(graph.includes('STATS')){const sink=sinks.get('/stats.txt')!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()).toString('utf8'),label).toBe(readFileSync(stats,'utf8'));}
     else expect(result.diagnostics.filter(item=>item.code==='filter-stdout').map(item=>item.message+'\n').join(''),label).toBe(native.stdout.toString());
     if(muxed){const sink=sinks.get('/out')!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),label).toEqual(readFileSync(out));}
     else expect([...sinks.keys()].filter(path=>path!=='/stats.txt'),label).toEqual([]);
     checked++;
    }
   }
  }
  expect(checked).toBe(3*14);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
const executableSources=['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp'] as const;
/** The format Native negotiates on the metric's output link, read from the rawvideo output stream (the encoder accepts every format). */
const nativeOutputFormat=(root:string,main:string,ref:string,filter:string)=>{
 for(const format of [main,ref])writeFileSync(join(root,format+'.raw'),pattern(pixelLayout(format,8,8).bytes,format.length));
 const result=spawnSync(ffmpeg,['-hide_banner','-f','rawvideo','-pixel_format',main,'-video_size','8x8','-i',join(root,main+'.raw'),'-f','rawvideo','-pixel_format',ref,'-video_size','8x8','-i',join(root,ref+'.raw'),'-lavfi',`[0:v][1:v]${filter}`,'-f','rawvideo','-y',join(root,'out.raw')],{encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);const match=/Output #0[\s\S]*?Video: rawvideo \([^)]*\), (\w+)/.exec(result.stderr);if(!match)throw new Error('No output format: '+result.stderr);return match[1]!;
};
it('negotiates every accepted source pair as native does and refuses formats without frame storage before any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-psnr-ssim-negotiation-'));const outcome:Record<string,string>={};let refused=0;
 try{
  const pairs=[...executableSources.map(format=>[format,format] as const),['yuv420p','rgb24'],['gbrp','yuv444p'],['gray','yuva420p'],['rgba','yuv420p'],['nv12','gray']] as const;
  for(const filter of ['psnr','ssim'])for(const [main,ref]of pairs){
   const expected=nativeOutputFormat(root,main,ref,filter),shape=(format:string)=>({format,width:8,height:8}),label=`${filter}/${main}/${ref}`;outcome[label]=expected;
   const graph=`[a][b]${filter}[o]`,clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};
   const attempts:readonly (()=>unknown)[]=[()=>compileMultiInputVideoFilterGraph(graph).plan([shape(main),shape(ref)],[null]).negotiated.sinks[0]!.format,()=>planTimedVideoGraph(graph,[{geometry:shape(main),...clock},{geometry:shape(ref),...clock}],[null]).sinks[0]!.format];
   for(const attempt of attempts){
    if(['gbrap'].includes(expected)){expect(attempt,label).toThrow(`negotiates ${expected}, which is not implemented`);refused++;}
    else expect(attempt(),label).toBe(expected);
   }
  }
  expect(outcome).toMatchObject({'psnr/rgba/rgba':'gbrap','psnr/argb/argb':'gbrap','ssim/rgba/rgba':'gbrp','psnr/yuva420p/yuva420p':'yuva420p','ssim/yuva420p/yuva420p':'yuv420p','psnr/rgb24/rgb24':'gbrp','psnr/nv12/nv12':'yuv420p'});
  expect(refused).toBe(2*Object.values(outcome).filter(format=>format==='gbrap').length);expect(refused).toBeGreaterThanOrEqual(8);
  // The refusal happens before any output is opened on the CLI, on the media (stream) and timed backends.
  const data=pattern(pixelLayout('rgba',8,8).bytes*2,5),files=new Map([['/a',data],['/b',data]]),input=(path:string)=>['-f','rawvideo','-pixel_format','rgba','-video_size','8x8','-i',path];
  for(const backend of [createMediaBackend({pixelArithmetic:'scalar'}),timedBackend('producer'),timedBackend('pull')]){const {ffmpeg:frontend,sinks}=cliFrontend(files,backend);const result=await frontend.exec(['-y',...input('/a'),...input('/b'),'-lavfi','[0:v][1:v]psnr[out]','-map','[out]','-c:v','rawvideo','-f','framecrc','/out']);expect(result.exitCode).not.toBe(0);expect(JSON.stringify(result.diagnostics)).toMatch(/gbrap/);expect(sinks.size).toBe(0);}
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails like native for invalid psnr and ssim options and mismatched sizes, and refuses enable timelines, before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-psnr-ssim-reject-'));let count=0;
 try{
  const bytes=pixelLayout('yuv420p',8,8).bytes,data=pattern(bytes*2,9),small=pattern(pixelLayout('yuv420p',8,6).bytes*2,9),files=new Map([['/a',data],['/b',data],['/c',small]]);writeFileSync(join(root,'a.raw'),data);writeFileSync(join(root,'c.raw'),small);
  const input=(path:string,height=8)=>['-f','rawvideo','-pixel_format','yuv420p','-video_size',`8x${height}`,'-i',path];
  const cases:readonly (readonly [string,number|null,RegExp])[]=[
   ['psnr=stats_version=3',222,/stats_version/],['psnr=foo=1',8,/Option not found/],['psnr=a.txt:2:1:x',234,/No option name near 'x'/],['psnr=stats_file=/q.txt:output_max=1',234,/stats_add_max was specified but stats_version < 2\./],
   ['ssim=eof_action=bogus',234,/eof_action/],['ssim=s.txt:x',234,/No option name near 'x'/],['ssim=ts_sync_mode=2',222,/ts_sync_mode/],['psnr=shortest=maybe',234,/shortest/],['psnr=repeatlast=2',234,/repeatlast/],
   ['psnr=enable=1',null,/timeline expressions are not implemented/],['ssim=enable=gte(t\\,1)',null,/timeline expressions are not implemented/],['SIZE',234,/Width and height of input videos must be same\./],
  ];
  for(const [filter,status,message]of cases){
   const size=filter==='SIZE',graph=size?'[0:v][1:v]psnr':`[0:v][1:v]${filter}`;
   const native=spawnSync(ffmpeg,['-hide_banner','-v','error',...input(join(root,'a.raw')),...(size?input(join(root,'c.raw'),6):input(join(root,'a.raw'))),'-lavfi',graph,'-f','null','-'],{encoding:'utf8'});
   if(status===null)expect(native.status,filter).toBe(0);else{expect(native.status,filter).toBe(status);expect(native.stderr,filter).toMatch(message);}
   const library=size?[()=>compileMultiInputVideoFilterGraph('[a][b]psnr[o]').plan([{format:'yuv420p',width:8,height:8},{format:'yuv420p',width:8,height:6}],[null])]:[()=>compileMultiInputVideoFilterGraph(`[a][b]${filter}[o]`),()=>createFrameActors(`[a][b]${filter}[o]`,{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<16,inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}},{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]})];
   for(const attempt of library)expect(attempt,filter).toThrow(message);
   for(const backend of [createMediaBackend({pixelArithmetic:'scalar'}),timedBackend('producer'),timedBackend('pull')]){
    const {ffmpeg:frontend,sinks}=cliFrontend(files,backend),result=await frontend.exec(['-y',...input('/a'),...(size?input('/c',6):input('/b')),'-lavfi',graph+'[out]','-map','[out]','-c:v','rawvideo','-f','framecrc','/out']);
    expect(result.exitCode,filter).not.toBe(0);expect(JSON.stringify(result.diagnostics),filter).toMatch(new RegExp(message.source.replace(/\\\\/g,'\\\\'),''));expect(sinks.size,filter).toBe(0);count++;
   }
  }
  expect(count).toBe(12*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
