import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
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
import {loadH264Mp4Corpus,verifyH264Reference} from '../helpers/h264-mp4-corpus.js';
// Every format the actor crop corpus declares, plus pal8: inputs stay in crop's formats, so no path converts.
const formats=['yuv420p','yuv422p','yuv444p','yuva420p','gray','nv12','nv21','rgb24','bgr24','argb','rgba','abgr','bgra','gbrp','pal8'] as const;
/** Odd and even sizes and offsets, exact, keep_aspect (rawvideo has no sample aspect ratio), default centering, clipping of
 * out-of-range x/y, the iw/ih/ow/oh/a/dar/hsub/vsub variables, shorthand and named options and later values winning. */
const descriptions=['crop=4:2','crop=w=iw/2:x=1','crop=3:3:1:1','crop=5:3:3:1:exact=1','crop=out_w=iw-2:out_h=ih-1','crop=4:4:100:-5','crop=4:4:-3:1000:exact=1',
 'crop=w=2*hsub:h=2*vsub:x=iw-ow:y=ih-oh','crop=w=trunc(dar*4):h=4:x=a','crop=iw:ih:0:0','crop=w=4:out_w=6:w=3:h=2:out_h=5','crop=4:3:keep_aspect=1',
 'crop=x=1:y=1:w=iw-1:h=ih-1:exact=1','crop=w=ih:h=iw*0+3:y=1','crop=out_w=ow+3:out_h=3','crop=w=7:h=5:x=y:y=1','crop=2:2:x=1:y=x+1'];
const sizes=[[8,6],[7,5],[9,10],[16,12]] as const;
type Pattern='gradient'|'noise';
const pattern=(format:string,width:number,height:number,kind:Pattern,frames:number)=>{
 const bytes=pixelLayout(format,width,height).bytes;let seed=width*31+height*7+format.length+kind.length;
 return Uint8Array.from({length:bytes*frames},(_,i)=>{const n=i%bytes,f=Math.floor(i/bytes);if(kind==='gradient')return (n*23+Math.floor(n/width)*41+f*17)%256;seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
};
const native=(args:readonly string[])=>spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-cpuflags','0',...args],{timeout:20000,maxBuffer:1<<24});
const memoryStore=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index:number,value:TimedVideoOutputEvent){values.set(index,value);},async read(index:number){const value=values.get(index);if(!value)throw new Error('Missing spool event');return value;},async discardBefore(index:number){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const media=()=>createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'darwin-arm64',maxEvents:64,scheduler}});
const frontend=(input:Uint8Array,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:20000}});
type CliPath='linear'|'graph'|'stream'|'actor'|'activation'|'timed';
/** CLI argv shared by native and every frontend path; stream uses a second input drained into nullsink. */
const argv=(path:CliPath,format:string,width:number,height:number,description:string,muxer:string,input:(index:number)=>string,output:string,extra:readonly string[]=[])=>{
 const source=(index:number)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25','-i',input(index)];
 const filter=path==='linear'?['-vf',description]:path==='stream'?['-filter_complex',`[0:v]${description}[x];[1:v]nullsink`,'-map','[x]']:['-filter_complex',`[0:v]${description}[x]`,'-map','[x]'];
 const timing=path==='actor'||path==='activation'||path==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[];
 return [...extra,...source(0),...(path==='stream'?source(1):[]),...filter,...timing,'-c:v','rawvideo','-bitexact','-f',muxer,output];
};
const backendFor=(path:CliPath)=>path==='actor'?timed('producer'):path==='activation'?timed('activation'):path==='timed'?timed('pull'):media();
const cliPaths:readonly CliPath[]=['linear','graph','stream','actor','activation','timed'],timedPaths:readonly CliPath[]=['actor','activation','timed'],scopedPaths:readonly CliPath[]=['linear','graph','stream'];
const decoded=(input:Uint8Array,format:string,width:number,height:number):VideoFrameData[]=>{const bytes=pixelLayout(format,width,height).bytes;return Array.from({length:input.length/bytes},(_,n)=>decodeRawVideo({streamIndex:0,data:input.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<20}));};
const budget={maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<22};
/** The Native error line of a failed run (the crop configuration or option error, without the instance prefix). */
const nativeError=(stderr:Buffer)=>stderr.toString();
it('matches native crop through the linear, frame graph and replay APIs across formats, options, sizes and patterns',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-crop-api-'));let matched=0,failed=0,refused=0,turn=0;
 try{
  for(const format of formats)for(const [width,height]of sizes)for(const description of descriptions){
   const kind=(['gradient','noise'] as const)[turn%2]!,frames=[1,3][turn++%2]!,input=pattern(format,width,height,kind,frames),file=join(root,'input.raw');writeFileSync(file,input);const sourceFrames=decoded(input,format,width,height);
   const label=`${format}/${width}x${height}/${kind}/${frames}/${description}`,expected=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-']);
   if(expected.status!==0){
    // Native's config_input EINVAL (status 234) is raised at plan time on every scoped API with Native's message.
    expect(expected.status,label).toBe(234);const stderr=nativeError(expected.stderr);
    for(const plan of [()=>compileVideoFilterChain(description).plan(format,width,height),()=>compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null]),
     ()=>createReplayVideoExecution(`[0:v]${description}[o]`,[{geometry:{format,width,height},timeBase:{num:1n,den:25n},open:()=>{throw new Error('Unexpected open');}}],[null],{...budget,maxSourceTraversals:4})]){
     let message='';try{plan();}catch(error){message=(error as Error).message;}expect(message,label).not.toBe('');
     if(format==='pal8'&&message.includes('negotiates pal8, which is not implemented'))continue;
     expect(stderr,label).toContain(message);
    }
    failed++;continue;
   }
   // Odd x with exact=1 on nv12/nv21: Native reads the last chroma byte of each row from the line padding (undefined content).
   if(expected.status===0&&(format==='nv12'||format==='nv21')){let message='';try{compileVideoFilterChain(description).plan(format,width,height);}catch(error){message=(error as Error).message;}
    if(message){expect(message,label).toContain('line padding');expect(()=>compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null]),label).toThrow('line padding');refused++;continue;}}
   const linear=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});
   expect(Buffer.concat(sourceFrames.flatMap(frame=>linear.apply(frame,{maxFrameBytes:1<<20,maxStateBytes:linear.stateBytes}).planes)),label+' linear').toEqual(expected.stdout);
   // Frame graphs have no pal8 frame storage: the shared negotiation refuses it before output.
   if(format==='pal8'){expect(()=>compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null]),label).toThrow('negotiates pal8, which is not implemented');matched++;continue;}
   const graph=compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null],{arithmetic:'scalar'});
   expect(Buffer.concat(sourceFrames.flatMap(frame=>graph.apply(frame,budget)[0]!.planes)),label+' graph').toEqual(expected.stdout);
   const execution=createReplayVideoExecution(`[0:v]${description}[o]`,[{geometry:{format,width,height},timeBase:{num:1n,den:25n},async *open(){yield* sourceFrames;}}],[null],{...budget,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[];
   try{for await(const frame of execution.outputs[0]!.frames)chunks.push(...frame.planes);}finally{await execution.close();}
   expect(Buffer.concat(chunks),label+' stream').toEqual(expected.stdout);matched++;
  }
  expect(matched+failed+refused).toBe(formats.length*sizes.length*descriptions.length);expect([matched,failed,refused]).toEqual([939,75,6]);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native crop rawvideo and framecrc bytes on every CLI path and scheduler',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-crop-cli-'));let matched=0,refused=0,turn=0;
 try{
  const cliDescriptions=['crop=4:2','crop=w=iw/2:x=1','crop=3:3:1:1','crop=5:3:2:1:exact=1','crop=4:4:100:-5','crop=w=2*hsub:h=2*vsub:x=iw-ow:y=ih-oh','crop=4:3:keep_aspect=1','crop=out_w=iw-2:out_h=ih-1'];
  for(const format of formats)for(const description of cliDescriptions){
   const [width,height]=([[8,6],[7,5],[9,10]] as const)[turn%3]!,frames=[1,4,0][turn%3]!,input=pattern(format,width,height,turn%2?'noise':'gradient',frames),file=join(root,'input.raw');writeFileSync(file,input);turn++;
   for(const muxer of ['rawvideo','framecrc'])for(const path of cliPaths){
    const label=`${path}/${format}/${width}x${height}/${frames}/${description}/${muxer}`,expected=native(['-y',...argv(path,format,width,height,description,muxer,()=>file,'-')]);expect(expected.status,label+expected.stderr.toString()).toBe(0);
    let opened=0;const sink=collectingOutput(),result=await frontend(input,backendFor(path),()=>{opened++;return sink.output;}).exec(['-y',...argv(path,format,width,height,description,muxer,()=>'/in','/out')]);
    // pal8 has frame storage on linear chains only; every other path refuses its negotiation before output.
    if(format==='pal8'&&path!=='linear'){expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(JSON.stringify(result.diagnostics),label).toContain('pal8');refused++;continue;}
    expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);matched++;
   }
  }
  expect([matched,refused]).toEqual([(formats.length-1)*8*2*cliPaths.length+8*2,8*2*(cliPaths.length-1)]);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native crop with scale, format and hflip on either side on every CLI path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-crop-chain-'));let count=0;
 try{
  const chains=['scale=10:8,crop=4:4:1:1','crop=6:4:1:1,scale=9:7','format=yuv444p,crop=3:3:1:1,hflip','hflip,crop=5:3:2:1','crop=w=iw-3:h=ih-1,hflip,scale=6:6,format=gray','format=rgb24,crop=4:4,vflip,crop=2:2:1:1'];
  for(const format of ['yuv420p','nv12','rgba','gray'] as const)for(const chain of chains){
   const [width,height]=[8,8],input=pattern(format,width,height,'noise',2),file=join(root,'input.raw');writeFileSync(file,input);
   for(const muxer of ['rawvideo','framecrc'])for(const path of cliPaths){
    const label=`${path}/${format}/${chain}/${muxer}`,expected=native(['-y',...argv(path,format,width,height,chain,muxer,()=>file,'-')]);expect(expected.status,label+expected.stderr.toString()).toBe(0);
    const sink=collectingOutput(),result=await frontend(input,backendFor(path),()=>sink.output).exec(['-y',...argv(path,format,width,height,chain,muxer,()=>'/in','/out')]);
    expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(4*6*2*cliPaths.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native crop branches after split joined by hstack on the graph, replay, actor and timed paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-crop-split-'));let count=0;
 try{
  const graphs=['[0:v]split[a][b];[a]crop=4:6:0:0[c];[b]crop=4:6:4:2,hflip[d];[c][d]hstack[x]','[0:v]split[a][b];[a]crop=w=iw/2:h=ih:x=1[c];[b]scale=4:8[d];[c][d]hstack[x]'];
  for(const format of ['yuv420p','rgb24','gray'] as const)for(const graph of graphs)for(const muxer of ['rawvideo','framecrc'])for(const path of ['graph','stream','actor','activation','timed'] as const){
   const [width,height]=[8,8],input=pattern(format,width,height,'gradient',3),file=join(root,'input.raw');writeFileSync(file,input);
   const source=(name:string)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25','-i',name];
   const args=(name:(index:number)=>string,output:string)=>[...source(name(0)),...(path==='stream'?source(name(1)):[]),'-filter_complex',path==='stream'?`${graph};[1:v]nullsink`:graph,'-map','[x]',...(timedPaths.includes(path)?['-fps_mode','passthrough','-enc_time_base','filter']:[]),'-c:v','rawvideo','-bitexact','-f',muxer,output];
   const label=`${path}/${format}/${graph}/${muxer}`,expected=native(['-y',...args(()=>file,'-')]);expect(expected.status,label+expected.stderr.toString()).toBe(0);
   const sink=collectingOutput(),result=await frontend(input,backendFor(path),()=>sink.output).exec(['-y',...args(()=>'/in','/out')]);
   expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);count++;
  }
  expect(count).toBe(3*2*2*5);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native framecrc for per-frame n and t positions, eval registers, x/y feedback and keep_aspect on the timed pull scheduler and the actor schedulers',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-crop-dynamic-'));let count=0;const mismatches:string[]=[];
 try{
  const dynamic=["crop=4:4:x=mod(n*2\\,iw-ow):y=t*10","crop=w=6:h=4:x=n:y=mod(n\\,3)*2:exact=1","crop=3:3:x=if(gt(t\\,0.1)\\,iw\\,0):y=n*7","crop=4:2:x=st(0\\,ld(0)+1):y=ld(0)","crop=4:4:x=y+1:y=x+1",
   // keep_aspect and dar with a non-square sample aspect ratio: setsar runs on the actor path only, and the activation scheduler
   // already wrote the link aspect (15/8) where Native's encoder takes the frame's (2/1) before this change, so those rows run on producer.
   "setsar=2,crop=4:3:1:1:keep_aspect=1","setsar=3/2,crop=w=trunc(ih*dar/2):h=4:x=1:keep_aspect=1"];
  for(const format of ['yuv420p','gray','nv12','bgra'] as const)for(const description of dynamic)for(const path of description.startsWith('setsar')?['actor'] as const:timedPaths){
   const [width,height]=[10,8],input=pattern(format,width,height,'noise',9),file=join(root,'input.raw');writeFileSync(file,input);
   const label=`${path}/${format}/${description}`,expected=native(['-y',...argv(path,format,width,height,description,'framecrc',()=>file,'-')]);expect(expected.status,label+expected.stderr.toString()).toBe(0);
   const sink=collectingOutput(),result=await frontend(input,backendFor(path),()=>sink.output).exec(['-y',...argv(path,format,width,height,description,'framecrc',()=>'/in','/out')]);
   expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);const text=Buffer.from(sink.bytes()).toString();if(text!==expected.stdout.toString())mismatches.push(label+'\n'+text.split('\n').slice(0,8).join('|')+'\n'+expected.stdout.toString().split('\n').slice(0,8).join('|'));count++;
  }
  expect(mismatches).toEqual([]);expect(count).toBe(4*(5*3+2));
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('fails like native for configuration and option errors before opening outputs on the scoped paths, and opens nothing on the timed paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-crop-reject-'));let count=0;
 try{
  const rows:readonly [string,string,number,string][]=[
   ['yuv420p','crop=16:2',234,"Invalid too big or non positive size for width '16' or height '2'"],
   ['gray','crop=4:0',234,"Invalid too big or non positive size for width '4' or height '0'"],
   ['gray','crop=4:-2',234,"Invalid too big or non positive size for width '4' or height '-2'"],
   ['yuv420p','crop=1:1',234,"Invalid too big or non positive size for width '0' or height '0'"],
   ['yuv422p','crop=1:3',234,"Invalid too big or non positive size for width '0' or height '3'"],
   ['gray','crop=w=nan',234,"Error when evaluating the expression 'nan'"],
   ['gray','crop=h=0/0',234,"Error when evaluating the expression '0/0'"],
   ['gray','crop=w=t',234,"Error when evaluating the expression 't'"],
   ['gray','crop=w=1/0',234,"Too big value or invalid expression for out_w/ow or out_h/oh. Maybe the expression for out_w:'1/0' or for out_h:'ih' is self-referencing."],
   ['gray','crop=w=pos',234,"Error when evaluating the expression 'pos'"],
   ['gray','crop=4:4:x=pos+1',234,"Undefined constant or missing '(' in 'pos+1'"],
   ['gray','crop=4:4:y=1+pos',234,"Undefined constant or missing '(' in 'pos'"],
   ['gray','crop=4:4:x=foo(1)',234,"Unknown function in 'foo(1)'"],
   ['gray','crop=foo=1',8,"Error applying option 'foo' to filter 'crop': Option not found"],
   ['gray','crop=enable=1:foo=1',8,"Error applying option 'foo' to filter 'crop': Option not found"],
   ['gray','crop=4:4:1:1:1:1:9:8',234,"No option name near '9:8'"],
   ['gray','crop=w=4:5',234,"No option name near '5'"],
   ['gray','crop=keep_aspect=2',234,"Error applying option 'keep_aspect' to filter 'crop': Invalid argument"],
   ['gray','crop=exact=foo',234,"Error applying option 'exact' to filter 'crop': Invalid argument"],
   ['gray','crop=enable=1',176,"Timeline ('enable' option) not supported with filter 'crop'"],
   ['gray',"crop=4:4:enable='lt(t,1)'",176,"Timeline ('enable' option) not supported with filter 'crop'"],
   // config_input's EINVAL wins over the scoped refusals of n/t positions.
   ['gray','crop=16:4:x=n',234,"Invalid too big or non positive size for width '16' or height '4'"]];
  for(const [format,description,status,message]of rows){
   const input=pattern(format,8,8,'noise',1),file=join(root,'input.raw');writeFileSync(file,input);
   for(const path of cliPaths){
    const expected=native(['-y',...argv(path,format,8,8,description,'rawvideo',()=>file,'-')]),label=`${path} ${description}`;
    expect(expected.status,label).toBe(status);expect(expected.stdout.length,label).toBe(0);expect(expected.stderr.toString(),label).toContain(message);
    let opened=0;const result=await frontend(input,backendFor(path),()=>{opened++;return collectingOutput().output;}).exec(['-y',...argv(path,format,8,8,description,'rawvideo',()=>'/in','/out')]);
    expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(result.exitCode,label).not.toBe(0);
    // The media backend reports Native's message as its own failure; the actor planner keeps its earlier generic crop errors.
    if(scopedPaths.includes(path))expect(JSON.stringify(result.diagnostics),label).toContain(JSON.stringify(message).slice(1,-1));
    count++;
   }
  }
  expect(count).toBe(22*cliPaths.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('refuses per-frame state, generic options, padding reads and formats without crop storage before opening outputs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-crop-refuse-'));let count=0;
 try{
  const rows:readonly [string,string,readonly CliPath[],string][]=[
   ['gray','crop=4:4:x=n',scopedPaths,'n or t need per-frame state'],['gray','crop=4:4:y=t*10',scopedPaths,'n or t need per-frame state'],['yuv420p','crop=4:4:x=mod(n\\,2)*2',scopedPaths,'n or t need per-frame state'],
   ['gray','crop=4:2:x=st(0\\,ld(0)+1)',scopedPaths,'st, ld, random'],['gray','crop=4:2:x=random(0)*4',scopedPaths,'st, ld, random'],['gray','crop=4:4:x=x+1',scopedPaths,'feed back across frames'],['gray','crop=4:4:x=y+1:y=x+1',scopedPaths,'feed back across frames'],
   ['gray','crop=4:4:threads=1',scopedPaths,'crop generic option threads is not implemented'],
   ['yuv410p','crop=4:4',[...scopedPaths,...timedPaths],'yuv410p'],['gray16le','crop=4:4',[...scopedPaths.filter(path=>path!=='linear'),...timedPaths],'gray16le'],['yuv411p','crop=4:4',[...scopedPaths,...timedPaths],'yuv411p'],
   ['rgb0','crop=4:4',[...scopedPaths,...timedPaths],'rgb0'],['yuvj420p','crop=4:4',['graph','stream',...timedPaths],'yuvj420p']];
  for(const [format,description,paths,message]of rows){
   const input=pattern(format==='yuv410p'||format==='yuv411p'||format==='gray16le'||format==='yuvj420p'?'gray':format,8,8,'noise',2).subarray(0,format==='gray16le'?128:format==='yuv410p'?80:format==='yuv411p'||format==='yuvj420p'?(format==='yuv411p'?128:96):undefined),file=join(root,'input.raw');writeFileSync(file,input);
   const expected=native(['-y',...argv('linear',format,8,8,description,'rawvideo',()=>file,'-')]);expect(expected.status,`${format} ${description} ${expected.stderr.toString()}`).toBe(0);
   for(const path of paths){
    let opened=0;const result=await frontend(input,backendFor(path),()=>{opened++;return collectingOutput().output;}).exec(['-y',...argv(path,format,8,8,description,'rawvideo',()=>'/in','/out')]);
    const label=`${path} ${format} ${description}`;expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(JSON.stringify(result.diagnostics),label).toContain(message);
    count++;
   }
  }
  // gray16le crop runs on the linear chain (tests/differential/high-depth-formats.test.ts).
  expect(count).toBe(8*3+4*6+5-1);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native crop on H.264 MP4 input through the linear path in rawvideo and framecrc',async()=>{
 verifyH264Reference();const corpus=loadH264Mp4Corpus(),directory=mkdtempSync(join(tmpdir(),'edge-crop-h264-'));let count=0;
 const h264={module:new WebAssembly.Module(readFileSync('.build/codecs/openh264/openh264.wasm')),maxMemoryBytes:67108864,maxPacketBytes:1048576,maxFrameBytes:4194304,maxDisplayBytes:16777216,maxNalUnits:16384,maxProcessingBytes:134217728};
 try{
  for(const input of corpus.inputs.filter(row=>['manual','multi','moving-main-cavlc-spatial-none'].includes(row.id))){
   const bytes=Buffer.from(input.data,'base64'),file=join(directory,'input.mp4');writeFileSync(file,bytes);
   for(const filter of ['crop=8:6:3:5','crop=w=iw/2:h=ih/3:exact=1:x=1:y=1','crop=iw-7:ih-9,hflip'])for(const muxer of ['rawvideo','framecrc']){
    const args=(name:string,output:string)=>['-y','-cpuflags','0','-f','mp4','-i',name,'-map','0:v:0','-an','-c:v','rawvideo','-fps_mode','passthrough','-frames:v','4','-vf',filter,'-bitexact','-f',muxer,output];
    const expected=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error',...args(file,'-')],{timeout:20000,maxBuffer:1<<26}),label=`${input.id} ${filter} ${muxer}`;expect(expected.status,label+expected.stderr.toString()).toBe(0);
    const sink=collectingOutput(),result=await new FFmpeg({filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.subarray(Number(offset),Number(offset)+length);}};},async openWrite(){return sink.output;}},backend:createMediaBackend({h264,pixelArithmetic:referencePixelArithmetic()}),budget:{maxResidentBytes:256*1024*1024,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000}}).exec(args('/input.mp4','/out'));
    expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(18);
 }finally{rmSync(directory,{recursive:true,force:true});}verifyH264Reference();
},300000);
