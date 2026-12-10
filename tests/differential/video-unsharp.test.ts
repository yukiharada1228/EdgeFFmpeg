import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,compileVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {parseUnsharpOptions} from '../../packages/avfilter/src/video-ops/unsharp.js';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
// Inputs stay in unsharp's certified formats, so no path converts and every byte comes from the kernel.
const formats=['yuv420p','yuv422p','yuv444p','yuva420p'] as const;
/** The default 5x5, a 3x3 blur at the -2 floor, 23x3 at the +5 ceiling, chroma on, amounts that need fround, 13x13 at
 * scalebits 24 and the long and short spellings with later values winning. */
const descriptions=['unsharp','unsharp=3:3:-2','unsharp=23:3:5','unsharp=7:7:2.5:5:5:-1.5','unsharp=3:3:0.1:3:3:0.1','unsharp=3:5:1e-5:5:3:-0.00001','unsharp=lx=13:ly=13',
 'unsharp=luma_msize_x=5:luma_msize_y=3:luma_amount=1.7:chroma_msize_x=3:chroma_msize_y=7:chroma_amount=-0.3:alpha_msize_x=4:alpha_msize_y=6:alpha_amount=0',
 'unsharp=lx=9:ly=3:la=3.3:cx=3:cy=3:ca=4.9:ax=3:ay=3:aa=0:la=0.7:lx=3','unsharp=3:3:la=max:ca=min:cx=default:cy=2*2+1:la=1dB'];
const sizes=[[8,6],[7,5],[3,3],[9,4],[7,12],[16,24],[5,26]] as const;
type Pattern='gradient'|'noise'|'flat';
const pattern=(format:string,width:number,height:number,kind:Pattern,frames:number)=>{
 const bytes=pixelLayout(format,width,height).bytes;let seed=width*31+height*7+format.length+kind.length;
 return Uint8Array.from({length:bytes*frames},(_,i)=>{const n=i%bytes,f=Math.floor(i/bytes);if(kind==='flat')return 200-f*40;if(kind==='gradient')return (n*23+Math.floor(n/width)*41+f*17)%256;seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
};
/** Native runs no slice when the input is shorter than 4*(ly/2) rows (output buffer unwritten): refused before output here. */
const short=(description:string,height:number)=>{const options=description.includes('=')?description.slice(description.indexOf('=')+1):null;return height<4*parseUnsharpOptions(options).luma.stepsY;};
const native=(args:readonly string[])=>spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-cpuflags','0',...args],{timeout:20000,maxBuffer:1<<24});
const memoryStore=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index:number,value:TimedVideoOutputEvent){values.set(index,value);},async read(index:number){const value=values.get(index);if(!value)throw new Error('Missing spool event');return value;},async discardBefore(index:number){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const media=()=>createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
const frontend=(input:Uint8Array,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:20000}});
/** CLI argv shared by native and every frontend path; stream uses a second input drained into nullsink. */
type CliPath='linear'|'graph'|'stream'|'actor'|'activation'|'timed';
const argv=(path:CliPath,format:string,width:number,height:number,description:string,muxer:string,input:(index:number)=>string,output:string,extra:readonly string[]=[])=>{
 const source=(index:number)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25','-i',input(index)];
 const filter=path==='linear'?['-vf',description]:path==='stream'?['-filter_complex',`[0:v]${description}[x];[1:v]nullsink`,'-map','[x]']:['-filter_complex',`[0:v]${description}[x]`,'-map','[x]'];
 const timing=path==='actor'||path==='activation'||path==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[];
 return [...extra,...source(0),...(path==='stream'?source(1):[]),...filter,...timing,'-c:v','rawvideo','-bitexact','-f',muxer,output];
};
const backendFor=(path:CliPath)=>path==='actor'?timed('producer'):path==='activation'?timed('activation'):path==='timed'?timed('pull'):media();
const cliPaths:readonly CliPath[]=['linear','graph','stream','actor','activation','timed'],timedPaths:readonly CliPath[]=['actor','activation','timed'];
const decoded=(input:Uint8Array,format:string,width:number,height:number):VideoFrameData[]=>{const bytes=pixelLayout(format,width,height).bytes;return Array.from({length:input.length/bytes},(_,n)=>decodeRawVideo({streamIndex:0,data:input.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<20}));};
const budget={maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<22};
it('matches native unsharp through the linear, frame graph and replay APIs across formats, options, sizes, patterns and frame counts',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-unsharp-api-'));let matched=0,rejected=0,turn=0;
 try{
  for(const format of formats)for(const [width,height]of sizes)for(const kind of ['gradient','noise','flat'] as const)for(const description of descriptions){
   const frames=[1,4,0][turn++%3]!,input=pattern(format,width,height,kind,frames),file=join(root,'input.raw');writeFileSync(file,input);const sourceFrames=decoded(input,format,width,height);
   const label=`${format}/${width}x${height}/${kind}/${frames}/${description}`;
   if(short(description,height)){
    expect(()=>compileVideoFilterChain(description).plan(format,width,height),label).toThrow('rows is not implemented');
    expect(()=>compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null]),label).toThrow('rows is not implemented');
    expect(()=>createReplayVideoExecution(`[0:v]${description}[o]`,[{geometry:{format,width,height},timeBase:{num:1n,den:25n},open:()=>{throw new Error('Unexpected open');}}],[null],{...budget,maxSourceTraversals:4}),label).toThrow('rows is not implemented');rejected++;continue;
   }
   const expected=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-']);expect(expected.status,label+expected.stderr.toString()).toBe(0);
   const linear=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'}),graph=compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null],{arithmetic:'scalar'});
   expect(Buffer.concat(sourceFrames.flatMap(frame=>linear.apply(frame,{maxFrameBytes:1<<20,maxStateBytes:linear.stateBytes}).planes)),label+' linear').toEqual(expected.stdout);
   expect(Buffer.concat(sourceFrames.flatMap(frame=>graph.apply(frame,budget)[0]!.planes)),label+' graph').toEqual(expected.stdout);
   const execution=createReplayVideoExecution(`[0:v]${description}[o]`,[{geometry:{format,width,height},timeBase:{num:1n,den:25n},async *open(){yield* sourceFrames;}}],[null],{...budget,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[];
   try{for await(const frame of execution.outputs[0]!.frames)chunks.push(...frame.planes);}finally{await execution.close();}
   expect(Buffer.concat(chunks),label+' stream').toEqual(expected.stdout);matched++;
  }
  expect([matched,rejected]).toEqual([564,276]);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native unsharp rawvideo and framecrc bytes on every flagged CLI path and scheduler',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-unsharp-cli-'));let matched=0,rejected=0,turn=0;
 try{
  for(const format of formats)for(const [width,height]of [[8,6],[7,5],[7,12]] as const)for(const description of descriptions){
   const frames=[1,4,0][turn%3]!,kind=(['noise','gradient','flat'] as const)[turn%3]!,input=pattern(format,width,height,kind,frames),file=join(root,'input.raw');writeFileSync(file,input);turn++;
   const isShort=short(description,height);
   for(const muxer of ['rawvideo','framecrc']){
    const expected=isShort?null:native(['-y',...argv('linear',format,width,height,description,muxer,()=>file,'-')]);if(expected)expect(expected.status,description+expected.stderr.toString()).toBe(0);
    for(const path of cliPaths){
     const label=`${path}/${format}/${width}x${height}/${kind}/${frames}/${description}/${muxer}`;let opened=0;const sink=collectingOutput();
     const result=await frontend(input,backendFor(path),()=>{opened++;return sink.output;}).exec(['-y',...argv(path,format,width,height,description,muxer,()=>'/in','/out')]);
     if(!expected){expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(JSON.stringify(result.diagnostics),label).toContain('rows is not implemented');rejected++;continue;}
     // The CLI paths differ only in how the filter is attached; every one prints native's -vf bytes.
     const reference=path==='linear'?expected:native(['-y',...argv(path,format,width,height,description,muxer,()=>file,'-')]);expect(reference.status,label).toBe(0);
     expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),label).toEqual(reference.stdout);matched++;
    }
   }
  }
  expect([matched,rejected]).toEqual([1008,432]);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('gives identical native bytes with one and four filter threads and matches them on every CLI path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-unsharp-threads-'));let count=0;
 try{
  // Heights give native several slices (nb_threads = min(threads, h / (4 * luma steps_y))).
  for(const [format,width,height,description]of [['yuv420p',9,32,'unsharp=3:3:2:3:3:-1'],['yuv444p',8,24,'unsharp'],['yuva420p',7,40,'unsharp=5:3:-1.5:3:5:2.5'],['yuv422p',6,48,'unsharp=lx=13:ly=13:la=0.5']] as const){
   const input=pattern(format,width,height,'noise',3),file=join(root,'input.raw');writeFileSync(file,input);
   // -filter_threads sets simple (-vf) graphs and -filter_complex_threads complex ones.
   const option=(path:CliPath)=>path==='linear'?'-filter_threads':'-filter_complex_threads',run=(path:CliPath,threads:string)=>native(['-y',...argv(path,format,width,height,description,'rawvideo',()=>file,'-',[option(path),threads])]);
   const one=run('linear','1');expect(one.status).toBe(0);
   for(const path of ['linear','graph','stream'] as const)for(const threads of ['1','4']){const other=run(path,threads);expect(other.status).toBe(0);expect(other.stdout,`${path} ${threads} ${description}`).toEqual(one.stdout);}
   for(const path of cliPaths)for(const threads of timedPaths.includes(path)?[null]:['1','4']){
    // The timed backend takes no thread option (refused as a global option before this filter is planned).
    const sink=collectingOutput(),result=await frontend(input,backendFor(path),()=>sink.output).exec(['-y',...argv(path,format,width,height,description,'rawvideo',()=>'/in','/out',threads===null?[]:[option(path),threads])]);
    expect(result.exitCode,JSON.stringify({path,threads,description,diagnostics:result.diagnostics})).toBe(0);expect(Buffer.from(sink.bytes()),`${path} ${threads} ${description}`).toEqual(one.stdout);count++;
   }
  }
  expect(count).toBe(36);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native unsharp combined with hflip, scale and pad',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-unsharp-chain-'));let count=0;
 try{
  const chains:readonly [string,readonly CliPath[]][]=[['hflip,unsharp=3:3:1.5',cliPaths],['unsharp=5:3:-1:3:3:2,vflip,hflip',cliPaths],['unsharp,scale=6:10',cliPaths],['scale=10:12,unsharp=3:5:-1.2:5:3:0.8',cliPaths],
   ['pad=12:10:2:3,unsharp=3:3:2',timedPaths],['unsharp=3:3:2:3:3:-2,pad=w=iw+4:h=ih+2:x=1:y=1:color=0x4080c0',timedPaths]];
  for(const format of ['yuv420p','yuva420p','yuv444p'] as const)for(const [chain,paths]of chains){
   const [width,height]=[8,8],input=pattern(format,width,height,'gradient',2),file=join(root,'input.raw');writeFileSync(file,input);
   for(const muxer of ['rawvideo','framecrc'])for(const path of paths){
    const label=`${path}/${format}/${chain}/${muxer}`,expected=native(['-y',...argv(path,format,width,height,chain,muxer,()=>file,'-')]);expect(expected.status,label+expected.stderr.toString()).toBe(0);
    const sink=collectingOutput(),result=await frontend(input,backendFor(path),()=>sink.output).exec(['-y',...argv(path,format,width,height,chain,muxer,()=>'/in','/out')]);
    expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(180);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('fails like native for unknown options, ranges, scalebits, positional values, empty and nan amounts and even sizes before opening outputs on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-unsharp-reject-')),input=pattern('yuv420p',8,8,'noise',1),file=join(root,'input.raw');writeFileSync(file,input);let count=0;
 try{
  const rows:readonly [string,number,string][]=[
   ['unsharp=foo=1',8,"Error applying option 'foo' to filter 'unsharp': Option not found"],
   ['unsharp=la=6',222,"Error applying option 'la' to filter 'unsharp': Result too large"],
   ['unsharp=lx=2',222,"Error applying option 'lx' to filter 'unsharp': Result too large"],
   ['unsharp=lx=24',222,"Error applying option 'lx' to filter 'unsharp': Result too large"],
   ['unsharp=2',222,"Error applying option 'luma_msize_x' to filter 'unsharp': Result too large"],
   ['unsharp=chroma_amount=-2.0000001',222,"Error applying option 'chroma_amount' to filter 'unsharp': Result too large"],
   ['unsharp=lx=23:ly=23',234,'luma matrix size (lx/2+ly/2)*2=44 greater than maximum value 25'],
   ['unsharp=cx=23:cy=5',234,'chroma matrix size (cx/2+cy/2)*2=26 greater than maximum value 25'],
   ['unsharp=ax=15:ay=13:aa=0',234,'alpha matrix size (ax/2+ay/2)*2=26 greater than maximum value 25'],
   ['unsharp=3:3:1:3:3:0:3:3:0:1',234,"No option name near '1'"],
   ['unsharp=la=1:3',234,"No option name near '3'"],
   ['unsharp=la=',234,"Error applying option 'la' to filter 'unsharp': Invalid argument"],
   ['unsharp=la=nan',234,"Error applying option 'la' to filter 'unsharp': Invalid argument"],
   ['unsharp=ca=0/0',234,"Error applying option 'ca' to filter 'unsharp': Invalid argument"],
   ['unsharp=aa=foo',234,"Error applying option 'aa' to filter 'unsharp': Invalid argument"],
   ['unsharp=la=inf',222,"Error applying option 'la' to filter 'unsharp': Result too large"],
   ['unsharp=lx=-inf',222,"Error applying option 'lx' to filter 'unsharp': Result too large"],
   ['unsharp=foo=1:lx=23:ly=23',8,"Error applying option 'foo' to filter 'unsharp': Option not found"],
   ['unsharp=enable=1:la=9',222,"Error applying option 'la' to filter 'unsharp': Result too large"],
   ['unsharp=threads=2:lx=23:ly=23',234,'luma matrix size (lx/2+ly/2)*2=44 greater than maximum value 25'],
   ['unsharp=lx=4',234,'Invalid even size for luma matrix size 4x5'],
   ['unsharp=lx=3.5',234,'Invalid even size for luma matrix size 4x5'],
   ['unsharp=cy=6',234,'Invalid even size for chroma matrix size 5x6'],
   // config_input's even-size check also wins over the generic-option refusals.
   ['unsharp=enable=1:lx=4',234,'Invalid even size for luma matrix size 4x5'],
   ['unsharp=threads=1:cy=6',234,'Invalid even size for chroma matrix size 5x6'],
   ['unsharp=thread_type=slice:cy=4:ly=6',234,'Invalid even size for luma matrix size 5x6'],
   ['unsharp=extra_hw_frames=1:cx=4',234,'Invalid even size for chroma matrix size 4x5']];
  for(const [description,status,message]of rows)for(const path of cliPaths){
   const expected=native(['-y',...argv(path,'yuv420p',8,8,description,'rawvideo',()=>file,'-')]);expect(expected.status,description).toBe(status);expect(expected.stdout.length,description).toBe(0);expect(expected.stderr.toString(),description).toContain(message);
   let opened=0;const result=await frontend(input,backendFor(path),()=>{opened++;return collectingOutput().output;}).exec(['-y',...argv(path,'yuv420p',8,8,description,'rawvideo',()=>'/in','/out')]);
   const label=`${path} ${description}`;expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);
   // The timed backend keeps Native's status and message; the media backend reports them as its own failure.
   if(timedPaths.includes(path)){expect(result.exitCode,label).toBe(status);expect(result.diagnostics.at(-1),label).toEqual({code:'invalid-arguments',message});}
   else{expect(result.exitCode,label).not.toBe(0);expect(JSON.stringify(result.diagnostics),label).toContain(JSON.stringify(message).slice(1,-1));}
   count++;
  }
  expect(count).toBe(162);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('refuses a nonzero alpha amount, short inputs, uncertified formats, timeline, generic options, file values and quoting before opening outputs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-unsharp-refuse-'));let count=0;
 try{
  const rows:readonly [string,number,number,string,string][]=[
   ['yuva420p',8,8,'unsharp=3:3:1:3:3:0:3:3:1','nonzero alpha amount'],['yuva420p',8,8,'unsharp=aa=-0.5','nonzero alpha amount'],
   ['yuv420p',8,7,'unsharp','rows is not implemented'],['yuv444p',3,3,'unsharp=3:3','rows is not implemented'],
   // Uncertified negotiated formats (the format filter here takes no name outside its storage table, so the sources pick them).
   ['gray',8,8,'unsharp=3:3','negotiates yuvj444p, which is not implemented'],['bgra',8,8,'unsharp=3:3','negotiates yuva444p, which is not implemented'],['argb',7,9,'unsharp=5:5:-1','negotiates yuva444p, which is not implemented'],
   ['yuv420p',8,8,'unsharp=enable=1','unsharp timeline (enable) is not implemented'],['yuv420p',8,8,"unsharp=enable='lt(t,1)'",'unsharp timeline (enable) is not implemented'],
   ['yuv420p',8,8,'unsharp=3:3:threads=2','unsharp generic option threads is not implemented'],['yuv420p',8,8,'unsharp=thread_type=0','unsharp generic option thread_type is not implemented'],
   ['yuv420p',8,8,'unsharp=/lx=3','loading the value from a file'],['yuv420p',8,8,"unsharp=la=\\'1\\'",'Quoted or escaped unsharp options are not implemented']];
  for(const [format,width,height,description,message]of rows){
   const input=pattern(format,width,height,'noise',2),file=join(root,'input.raw');writeFileSync(file,input);
   // Native accepts every row except the alpha amount (it dereferences the missing alpha workspace) and the file value.
   if(!description.includes('aa=')&&!description.includes(':1:3:3:0:3:3:1')&&!description.includes('/lx')){const expected=native(['-y',...argv('linear',format,width,height,description,'rawvideo',()=>file,'-')]);expect(expected.status,description+expected.stderr.toString()).toBe(0);}
   for(const path of cliPaths){
    let opened=0;const result=await frontend(input,backendFor(path),()=>{opened++;return collectingOutput().output;}).exec(['-y',...argv(path,format,width,height,description,'rawvideo',()=>'/in','/out')]);
    const label=`${path} ${format} ${width}x${height} ${description}`;expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(JSON.stringify(result.diagnostics),label).toContain(message);
    if(timedPaths.includes(path)&&!message.startsWith('negotiates'))expect(result.diagnostics.at(-1)?.code,label).toBe('unsupported-filter');
    count++;
   }
  }
  expect(count).toBe(78);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('refuses runtime commands addressed to unsharp on the actor command API',()=>{
 const actors=createFrameActors('unsharp=3:3',{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<16,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:8}}]});
 try{
  expect(()=>actors.sendFilterCommand('unsharp','la','2')).toThrow('unsharp runtime commands are not implemented');
  expect(()=>actors.sendEnableCommand('all','0')).toThrow('unsharp runtime commands are not implemented');
  expect(()=>actors.queueFilterCommand('Parsed_unsharp_0','lx','3',0)).toThrow('unsharp runtime commands are not implemented');
 }finally{actors.dispose();}
});
it('negotiates every accepted source as native does and refuses the yuvj444p and yuva444p picks before output on every path',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('unsharp=3:3:1.5:3:3:-0.5',negotiationSources,signal);
 expect(outcome.refused).toEqual({gray:'yuvj444p',argb:'yuva444p',rgba:'yuva444p',abgr:'yuva444p',bgra:'yuva444p'});
 expect(outcome.matched).toEqual({yuv420p:'yuv420p',rgb24:'yuv444p',bgr24:'yuv444p',yuv422p:'yuv422p',yuv444p:'yuv444p',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'yuv444p',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
 expect(outcome.checks).toBe(93);
},180000);
