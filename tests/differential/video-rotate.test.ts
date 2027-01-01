import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
const ffmpeg=resolve('.build/reference/ffmpeg'),EOF=-541478725;
/** Every executable member of the vf_rotate.c list. */
const formats=['gbrp','argb','rgba','abgr','bgra','rgb24','bgr24','gray','yuv444p','yuv420p','yuva420p'] as const;
/** Native slices rows across threads; the integer walk is slice-independent, but the reference is pinned to one thread. */
const single=['-filter_threads','1'];
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:(i*37+salt*13)&255;});};
const tight=(frame:VideoFrameData)=>{const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);return Buffer.concat(layout.planes.flatMap((plane,index)=>Array.from({length:plane.height},(_,row)=>frame.planes[index]!.subarray(row*frame.linesizes[index]!,row*frame.linesizes[index]!+plane.rowBytes))));};
const decode=(input:Uint8Array,format:string,width:number,height:number,n:number,timeBase={num:1n,den:25n})=>{const bytes=pixelLayout(format,width,height).bytes;return decodeRawVideo({streamIndex:0,data:input.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase,flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<18});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<23,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:30000}});
const media=()=>createMediaBackend({pixelArithmetic:'scalar'});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'darwin-arm64',maxEvents:128,scheduler}});
/** Frame-invariant angles: fixed radians, the simple_rotate quarter turns, rotw/roth sizes, fills, nearest sampling, the
 * SET_SIZE_EXPR early return, the zero-size fallback and angle_int saturation. */
const invariant=[
 'rotate',
 'rotate=PI/6',
 'rotate=-PI/4',
 'rotate=PI/2:ow=ih:oh=iw',
 'rotate=PI',
 'rotate=3*PI/2:out_w=ih:out_h=iw',
 'rotate=PI/2',
 'rotate=PI/6:bilinear=0',
 'rotate=-PI/4:c=none',
 'rotate=a=1:c=red@0.5',
 'rotate=PI/6:ow=rotw(PI/6):oh=roth(PI/6):c=0x336699',
 'rotate=-PI/4:ow=hypot(iw\\,ih):oh=ow:fillcolor=green:bilinear=0',
 'rotate=2:ow=oh*2:oh=ih/2+1',
 'rotate=PI/7:out_w=iw+3:out_h=ih+2:fillcolor=none',
 'rotate=0:oh=-5:c=blue',
 'rotate=1:ow=0.2',
 'rotate=10*PI+0.3',
 'rotate=-100:c=white',
 'rotate=1e4',
 'rotate=2047:c=none',
] as const;
it('matches native rotate on every executable format, size and invariant angle on the linear plan',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-rotate-kernel-'));let accepted=0;
 try{
  for(const format of formats)for(const [width,height]of [[7,5],[6,4],[9,12]] as const){
   const input=pattern(pixelLayout(format,width,height).bytes*2,width*height),file=join(root,'input.raw');writeFileSync(file,input);
   const frames=[0,1].map(n=>decode(input,format,width,height,n));
   for(const description of invariant){
    const label=`${format}/${width}x${height}/${description}`;
    const native=spawnSync(ffmpeg,['-v','error',...single,'-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:10000});expect(native.error,label).toBeUndefined();expect(native.status,label).toBe(0);
    const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe(format);
    const actual=Buffer.concat(frames.map(frame=>tight(plan.apply(frame,{maxFrameBytes:1<<18,maxStateBytes:plan.stateBytes}))));
    expect(actual,label).toEqual(native.stdout);accepted++;
   }
  }
  expect(accepted).toBe(formats.length*3*invariant.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native rotate CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',7,5],['yuv420p',9,7],['yuv422p',6,4],['rgba',5,3],['nv12',6,4],['gray',5,3]] as const){
  const input=pattern(pixelLayout(source.replace('yuvj','yuv'),width,height).bytes*3,width*height),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-rotate-cli-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['rotate=PI/6','rotate=-PI/4:c=none','rotate=PI/2:ow=ih:oh=iw','rotate=PI/6:bilinear=0:c=yellow'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf',description,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...single,...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,media(),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);const label=`${source}/${width}x${height}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(6*4*2);
},180000);
it('matches native rotate filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',7,5],['yuv444p',5,3],['rgba',5,3],['gbrp',6,4]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width+7),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-rotate-graph-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['rotate=PI/6:ow=rotw(PI/6):oh=roth(PI/6)','rotate=-PI/4:c=none:bilinear=0'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    const graph=`[0:v]split[a][b];[a]${description}[left];[b]hflip,${description}[right]`;
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...single,...before,'-i',join(root,'input.raw'),'-filter_complex',graph,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media(),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',graph,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(4*2*2);
},180000);
it('matches native rotate on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-rotate-stream-'));let checked=0;
 try{
  for(const [source,target]of [['yuv444p',null],['yuv420p','rgba'],['rgba','rgba']] as const){
   const frameBytes=pixelLayout(source,5,3).bytes,input=pattern(frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:5,height:3},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decode(input,source,5,3,index);}}};}};
   for(const graph of ['[in]rotate=PI/6:c=red[out]','[in]split[x][y];[x]rotate=PI/2:ow=ih:oh=iw[l];[y]hflip,rotate=3*PI/2:ow=ih:oh=iw[r];[l][r]hstack[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Buffer[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(tight(frame));stamps.push(frame.pts!.value);}}finally{await execution.close();}
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...single,'-f','rawvideo','-pixel_format',source,'-s','5x3','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern(pixelLayout('yuv420p',5,3).bytes*3,3),right=pattern(pixelLayout('yuv420p',3,5).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string,size:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s',size,'-i',path],after=['-filter_complex','[0:v]rotate=PI/2:ow=ih:oh=iw[a];[1:v]rotate=PI/5:c=none,vflip[b];[a][b]vstack[out]','-map','[out]','-bitexact','-f',format];
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...single,...input(join(root,'a.raw'),'5x3'),...input(join(root,'b.raw'),'3x5'),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media(),()=>sink.output).exec([...input('/a','5x3'),...input('/b','3x5'),...after,'/out']);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),format).toEqual(native);checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** Angles that vary across frames: t and n, the persistent st/ld registers, and fixed ones on the stateful paths. */
const varying=['rotate=t*0.5','rotate=angle=t*0.5:ow=rotw(1):oh=roth(1):c=blue','rotate=n*PI/8:bilinear=0','rotate=a=st(0\\,ld(0)+0.3):c=green','rotate=PI/6','rotate=-PI/4:c=none'] as const;
it('matches native rotate through activation actors for time-varying angles',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-rotate-actor-'));let count=0;
 try{
  for(const [format,width,height]of [['yuv420p',7,5],['rgba',6,4],['gray',9,6]] as const){
   const input=pattern(pixelLayout(format,width,height).bytes*5,width+height),file=join(root,'input.raw');writeFileSync(file,input);const timeBase={num:1n,den:2n},decoded=[0,1,2,3,4].map(n=>decode(input,format,width,height,n,timeBase)),geometry={format,width,height};
   for(const description of varying){
    const native=execFileSync(ffmpeg,['-v','error',...single,'-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-framerate','2','-i',file,'-vf',description,'-f','rawvideo','-']);
    const actors=createFrameActors(description,{maxSteps:4096,maxQueuedFrames:8,maxQueuedBytes:1<<20,maxFrameBytes:1<<16,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{timeBase,frameRate:{num:2n,den:1n},geometry}]}),chunks:Buffer[]=[];
    try{for(const frame of decoded)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame});actors.endInput(0,EOF,5n);for(let attempt=0;;attempt++){expect(attempt).toBeLessThan(16);const result=await actors.readFrame(0);if(result.code!==0){expect(result.code).toBe(EOF);break;}chunks.push(tight(result.event!.frame));}}finally{actors.dispose();}
    expect(Buffer.concat(chunks),`actor ${format}/${width}x${height}/${description}`).toEqual(native);
    // framemd5 is not a muxer here: the per-frame MD5 lines of Native's framemd5 are checked against the actor frames.
    const md5=execFileSync(ffmpeg,['-v','error',...single,'-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-framerate','2','-i',file,'-vf',description,'-f','framemd5','-']).toString().split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split(',').at(-1)!.trim());
    expect(chunks.map(chunk=>createHash('md5').update(chunk).digest('hex')),`framemd5 ${format}/${width}x${height}/${description}`).toEqual(md5);count++;
   }
  }
  expect(count).toBe(3*varying.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native rotate through the timed backend on both schedulers in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-rotate-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',7,5],['rgba',6,4],['yuv422p',6,4]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*4,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of varying.slice(0,4))for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','2'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...single,...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(3*4*2*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},180000);
it('fails like native for invalid rotate options and refuses unsupported forms before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-rotate-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('yuv420p',5,3).bytes*2,1),files=new Map([['/in',input],['/b',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-video_size','5x3','-framerate','25','-i',path];
  // Native fails every one of these (invalid options, expressions and colours).
  const failing:readonly (readonly [string,readonly string[],ExecutionBackend])[]=[
   ['linear',['-vf','rotate=foo','-f','rawvideo','OUT0'],media()],
   ['linear-chain',['-vf','hflip,rotate=1:c=notacolor','-f','framecrc','OUT0'],media()],
   ['graph',['-filter_complex','[0:v]split[a][b];[a]rotate=1:oh=t[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media()],
   ['stream',['-filter_complex','[0:v]rotate=zz=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media()],
   ['actor',['-vf','rotate=1:bilinear=2','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
   ['timed',['-vf','rotate=1:ow=nan','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
  ];
  for(const [path,after,backend]of failing){
   const inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,'input.raw'));
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs,...after.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000});expect(native.status,path).not.toBe(0);
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name))?readFileSync(join(root,name)).length:0,path).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/in'),...source('/b')]:source('/in')),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,path).not.toBe(0);expect(opened,path).toBe(0);expect(JSON.stringify(result.diagnostics),path).toMatch(/rotate|angle|Invalid|option|color/i);count++;
  }
  // Native accepts these; they are refused explicitly: frame-varying angles on the stateless scoped paths, fillcolor=none
  // with a varying angle, enable= timelines, the clock, and generic options.
  const refused:readonly (readonly [string,readonly string[],ExecutionBackend,RegExp])[]=[
   ['linear-t',['-vf','rotate=t*0.5','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
   ['graph-n',['-filter_complex','[0:v]rotate=n[x]','-map','[x]','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
   ['none-varying',['-vf','rotate=t:c=none','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/fillcolor=none/],
   ['enable',['-vf','rotate=1:enable=1','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('producer'),/timeline/],
   ['time',['-vf','rotate=time(0)','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/time/],
   ['generic',['-vf','rotate=1:threads=2','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/generic option threads/],
  ];
  for(const [label,after,backend,message]of refused){
   const native=spawnSync(ffmpeg,['-y','-v','error',...source(join(root,'input.raw')),...after.map(value=>value.startsWith('OUT')?join(root,'accepted.out'):value)],{timeout:10000});expect(native.status,label).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(JSON.stringify(result.diagnostics),label+JSON.stringify(result.diagnostics)).toMatch(message);count++;
  }
  expect(count).toBe(12);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('negotiates every accepted source as native does, including the full-range fill of legacy yuvj links',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('rotate=PI/6',negotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'yuv420p',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'yuv444p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra',yuva420p:'yuva420p',gbrp:'gbrp',yuvj420p:'yuvj420p',yuvj422p:'yuvj444p',yuvj444p:'yuvj444p'});
 expect(outcome.refused).toEqual({});
 expect(outcome.checks).toBe(73);
},120000);
