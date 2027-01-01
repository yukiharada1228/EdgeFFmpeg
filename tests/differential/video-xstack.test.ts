import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterGraph} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
// xstack (packages/avfilter/src/video-ops/xstack.ts, video-xstack.ts) on the frame-graph API, the media backend's graph and replay
// paths and the timed backend's actor, activation and pull paths against the pinned Native build, pinned to one filter thread.
const ffmpeg=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** A ramp that visits every byte value in the first 256 samples of each plane, then LCG noise. */
const pattern=(format:string,width:number,height:number,frames:number,salt:number)=>{
 const layout=pixelLayout(format,width,height),out=new Uint8Array(layout.bytes*frames);let seed=salt*7919+width*31+height;
 for(let f=0;f<frames;f++)for(const plane of layout.planes)for(let i=0;i<plane.bytes;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;out[f*layout.bytes+plane.offset+i]=i<256?(i*167+salt+f*29)&255:seed>>>24;}
 return out;
};
const native=(args:readonly string[],binary=ffmpeg)=>spawnSync(binary,['-v','error','-cpuflags','0','-filter_threads','1',...args],{timeout:20000,maxBuffer:1<<24});
const memoryStore=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index:number,value:TimedVideoOutputEvent){values.set(index,value);},async read(index:number){const value=values.get(index);if(!value)throw new Error('Missing spool event');return value;},async discardBefore(index:number){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const media=()=>createMediaBackend({png:{module:png},pixelArithmetic:referencePixelArithmetic()}),timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:64,scheduler}});
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,outputs:Map<string,Uint8Array[]>)=>new FFmpeg({filesystem:{async openRead(path){const data=files.get(path);if(!data)throw new Error('Missing '+path);return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+length);}};},async openWrite(path){const chunks:Uint8Array[]=[];outputs.set(path,chunks);return {async write(bytes){chunks.push(bytes.slice());},async commit(){},async abort(){chunks.length=0;}};}},backend,budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:20000}});
type CliPath='graph'|'stream'|'actor'|'activation'|'timed';
const cliPaths:readonly CliPath[]=['graph','stream','actor','activation','timed'],timedPaths:readonly CliPath[]=['actor','activation','timed'];
const backendFor=(path:CliPath)=>path==='actor'?timed('producer'):path==='activation'?timed('activation'):path==='timed'?timed('pull'):media();
/** The stream path drains a further input into nullsink, which the media backend runs as a replay stream. */
const graphFor=(path:CliPath,graph:string,inputs:number)=>path==='stream'?`${graph};[${inputs}:v]nullsink`:graph;
const source=(format:string,size:string,rate:string,path:string)=>['-f','rawvideo','-pixel_format',format,'-video_size',size,'-framerate',rate,'-i',path];
/** Layout forms: the 2-input default grid, grids, w/h sums (the y sum adding a width, as written), integer offsets, sscanf
 * whitespace and trailing text, empty av_strtok tokens, extra '_' parts, shortest, inputs of different sizes, and fill colours. */
export const graphs:readonly (readonly [string,number])[]=[
 ['[0:v]split[a][b];[a][b]xstack[out]',1],
 ['[0:v]split[a][b];[a][b]xstack=grid=1x2[out]',1],
 ['[0:v]split=4[a][b][c][d];[a][b][c][d]xstack=grid=2x2[out]',1],
 ['[0:v]split=4[a][b][c][d];[a][b][c][d]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0[out]',1],
 ['[0:v]split=3[a][b][c];[a][b][c]xstack=inputs=3:layout=0_0|w0_0|w0+w1_0[out]',1],
 ['[0:v]split[a][b];[b]hflip[c];[a][c]xstack=layout=||0_0||w 0x_0_5[out]',1],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w0+3_h0+1:fill=0x336699@0.7[out]',1],
 ['[0:v]split=3[a][b][c];[a]scale=4:2[s];[s][b][c]xstack=inputs=3:layout=0_0|0_h0|w1_h0:fill=white[out]',1],
 ['[0:v]split[a][b];[a][b]xstack=inputs=2:layout=0_0|0_w0:fill=Red[out]',1],
 ['[0:v][1:v]xstack=shortest=1[out]',2],
 ['[0:v][1:v]xstack=grid=1x2:shortest=0[out]',2],
 ['[0:v]scale=6:4[a];[1:v]scale=6:2[b];[a][b]xstack=layout=0_0|0_h0[out]',2],
 ['[0:v]split=3[a][b][c];[1:v]split[d][e];[a][b][c][d][e]xstack=inputs=5:layout=0_0|w0_0|0_h0|w0_h0|w0+w1_0:fill=black:shortest=1[out]',2]
];
/** The eight-bit formats with frame storage here; fill layouts draw only in the ff_draw subset (nv21 is refused there). */
const formats=['gray','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const;
const drawable=(format:string)=>format!=='nv21';
/** Three inputs side by side at an odd width share a chroma column on horizontally subsampled layouts (AV_CEIL_RSHIFT offsets):
 * parallel slice copies make that column undetermined in Native, so the layout is refused. */
const chromaOverlap=(format:string,width:number,graph:string)=>width%2===1&&['yuv420p','yuv422p','yuva420p','nv12','nv21'].includes(format)&&graph.includes('w0+w1_0');
it('matches native xstack plane placement and fill on the frame-graph API for every eight-bit format and size',()=>{
 const arithmetic=referencePixelArithmetic(),root=mkdtempSync(join(tmpdir(),'edge-xstack-api-'));let count=0;
 try{
  for(const format of formats)for(const [width,height]of [[6,4],[5,3]] as const){
   const bytes=pixelLayout(format,width,height).bytes,input=pattern(format,width,height,1,width),file=join(root,'input.raw');writeFileSync(file,input);
   for(const [graph,inputs]of graphs){
    if(inputs!==1||graph.includes('fill')&&!drawable(format))continue;
    if(chromaOverlap(format,width,graph)){expect(()=>compileVideoFilterGraph(graph).plan({format,width,height},[null],{arithmetic}),graph).toThrow('xstack layouts whose inputs overlap are not implemented');count++;continue;}
    const plan=compileVideoFilterGraph(graph).plan({format,width,height},[null],{arithmetic});
    const frame=decodeRawVideo({streamIndex:0,data:input.slice(0,bytes),pts:0n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:65536});
    const [actual]=plan.apply(frame,{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes,maxResidentBytes:1<<22});
    const expected=native(['-y',...source(format,`${width}x${height}`,'25',file),'-filter_complex',graph,'-map','[out]','-frames:v','1','-f','rawvideo','-']);
    const label=`${format}/${width}x${height}/${graph}`;expect(expected.status,label+String(expected.stderr)).toBe(0);
    expect(Buffer.concat(actual!.planes),label).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(14*2*9-2*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native xstack on the graph, stream, actor, activation and pull paths in framecrc and rawvideo',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-xstack-cli-'));let count=0;const failures:string[]=[];
 try{
  for(const [format,size]of [['yuv420p','8x6'],['rgb24','7x5'],['gray','5x3'],['yuva420p','6x4'],['bgra','5x3'],['gbrp','4x4']] as const){
   const [width,height]=size.split('x').map(Number) as [number,number];
   const a=pattern(format,width,height,4,1),b=pattern(format,width,height,6,2),c=pattern(format,width,height,2,3);
   for(const [name,data]of [['a',a],['b',b],['c',c]] as const)writeFileSync(join(root,name),data);
   const files=new Map<string,Uint8Array>([['/a',a],['/b',b],['/c',c]]);
   for(const [graph,inputs]of graphs)for(const path of cliPaths)for(const muxer of ['framecrc','rawvideo']){
    const sources=[...source(format,size,'10','/a'),...(inputs===2?source(format,size,'25','/b'):[]),...(path==='stream'?source(format,size,'10','/c'):[])];
    const after=['-filter_complex',graphFor(path,graph,inputs),'-map','[out]','-bitexact','-c:v','rawvideo','-f',muxer];
    const expected=native(['-y',...sources.map(arg=>arg.startsWith('/')?join(root,arg.slice(1)):arg),...after,'-']);
    const label=`${path}/${format}/${graph}/${muxer}`;expect(expected.status,label+String(expected.stderr)).toBe(0);
    const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,backendFor(path),outputs).exec([...sources,...after,'/out']);
    count++;
    if(result.exitCode!==0){failures.push(`${label}: ${JSON.stringify(result.diagnostics)}`);continue;}
    const actual=Buffer.concat(outputs.get('/out')??[]);if(!actual.equals(expected.stdout))failures.push(`${label}: output differs\n${expected.stdout.toString(muxer==='framecrc'?'utf8':'hex').slice(0,600)}\n--\n${actual.toString(muxer==='framecrc'?'utf8':'hex').slice(0,600)}`);
   }
  }
  expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(count).toBe(6*graphs.length*5*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
const nativeHashes=(text:string)=>text.split('\n').filter(line=>/^\d+,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
it('matches native xstack framemd5 on the media graph path and its frame hashes on the timed paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-xstack-md5-'));let count=0;
 try{
  const a=pattern('yuv420p',8,6,5,4),files=new Map([['/a',a]]);writeFileSync(join(root,'a'),a);
  for(const [graph]of graphs.filter(([,inputs])=>inputs===1)){
   const sources=source('yuv420p','8x6','10','/a'),after=['-filter_complex',graph,'-map','[out]','-fps_mode','passthrough','-bitexact','-c:v','rawvideo'];
   const expected=native(['-y',...sources.map(arg=>arg==='/a'?join(root,'a'):arg),...after,'-f','framemd5','-']);expect(expected.status,String(expected.stderr)).toBe(0);
   const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,media(),outputs).exec([...sources,...after,'-f','framemd5','/out']);
   expect(result.exitCode,graph+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(outputs.get('/out')!).toString(),graph).toBe(expected.stdout.toString());count++;
   const hashes=nativeHashes(expected.stdout.toString()),frame=Number(expected.stdout.toString().split('\n').find(line=>/^\d+,/.test(line))!.split(',')[4]);
   for(const path of timedPaths){
    const raw=new Map<string,Uint8Array[]>(),run=await frontend(files,backendFor(path),raw).exec([...sources,...after,'-f','rawvideo','/out']);
    expect(run.exitCode,path+graph+JSON.stringify(run.diagnostics)).toBe(0);const bytes=Buffer.concat(raw.get('/out')!);
    expect(Array.from({length:bytes.length/frame},(_,i)=>createHash('md5').update(bytes.subarray(i*frame,(i+1)*frame)).digest('hex')),`${path} ${graph}`).toEqual(hashes);count++;
   }
  }
  expect(count).toBe(9*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native xstack sheets as PNG: the media backend encodes its xstack rawvideo as the PNG oracle encodes Native xstack rawvideo',async()=>{
 // The PNG oracle build has no xstack filter: Native xstack writes rawvideo, the oracle encodes it, and EdgeFFmpeg writes PNG directly.
 const oracle=verifyPngFilterReference(),root=mkdtempSync(join(tmpdir(),'edge-xstack-png-'));let count=0;
 try{
  for(const [format,graph,outputSize]of [['rgb24','[0:v]split=4[a][b][c][d];[a][b][c][d]xstack=grid=2x2[out]','12x8'],['rgba','[0:v]split[a][b];[a][b]xstack=layout=0_0|w0+3_h0+1:fill=0x336699@0.7[out]','15x9'],['gray','[0:v]split=3[a][b][c];[a][b][c]xstack=grid=3x1[out]','18x4']] as const){
   const a=pattern(format,6,4,2,7),files=new Map([['/a',a]]);writeFileSync(join(root,'a'),a);
   const raw=native(['-y',...source(format,'6x4','10',join(root,'a')),'-filter_complex',graph,'-map','[out]','-frames:v','1','-f','rawvideo','-']);expect(raw.status,String(raw.stderr)).toBe(0);
   writeFileSync(join(root,'sheet'),raw.stdout);
   const expected=spawnSync(oracle,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size',outputSize,'-framerate','10','-i',join(root,'sheet'),'-c:v','png','-bitexact','-f','image2pipe','pipe:1'],{timeout:20000,maxBuffer:1<<24});
   expect(expected.status,String(expected.stderr)).toBe(0);
   // The PNG output path runs only one-input, one-output -vf chains: the xstack sheet is compared as rawvideo first, then the media
   // backend's PNG encoder takes the same pixels.
   const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,media(),outputs).exec([...source(format,'6x4','10','/a'),'-filter_complex',graph,'-map','[out]','-frames:v','1','-c:v','rawvideo','-f','rawvideo','/sheet']);
   expect(result.exitCode,graph+JSON.stringify(result.diagnostics)).toBe(0);const sheet=Buffer.concat(outputs.get('/sheet')!);expect(sheet,graph).toEqual(raw.stdout);
   const encoded=new Map<string,Uint8Array[]>(),encode=await frontend(new Map([['/sheet',new Uint8Array(sheet)]]),media(),encoded).exec([...source(format,outputSize,'10','/sheet'),'-c:v','png','-bitexact','-f','image2pipe','/out.png']);
   expect(encode.exitCode,graph+JSON.stringify(encode.diagnostics)).toBe(0);expect(Buffer.concat(encoded.get('/out.png')!).equals(expected.stdout),graph).toBe(true);count++;
  }
  expect(count).toBe(3);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** Option, init and configuration errors: Native status and message (config_output failures print only the pad message). */
export const errors:readonly (readonly [string,number,string])[]=[
 ['[0:v]split=3[a][b][c];[a][b][c]xstack=inputs=3[out]',234,'No layout or grid specified.'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:grid=2x1[out]',234,'Both layout and grid were specified. Only one is allowed.'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0:shortest=auto[out]',234,"Error applying option 'shortest' to filter 'xstack': Invalid argument"],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:shortest=2[out]',234,"Error applying option 'shortest' to filter 'xstack': Invalid argument"],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:enable=1[out]',176,"Timeline ('enable' option) not supported with filter 'xstack'"],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:foo=1[out]',8,"Error applying option 'foo' to filter 'xstack': Option not found"],
 ['[0:v]split[a][b];[a][b]xstack=grid=0x2[out]',234,"Error applying option 'grid' to filter 'xstack': Invalid argument"],
 ['[0:v]split[a][b];[a][b]xstack=inputs=1[out]',222,"Error applying option 'inputs' to filter 'xstack': Result too large"],
 ['[0:v]split[a][b];[a]scale=8:4[s];[s][b]xstack=grid=2x1[out]',234,"Input 1 height 6 does not match current row's height 4."],
 ['[0:v]split=4[a][b][c][d];[a]scale=4:6[s];[s][b][c][d]xstack=grid=2x2[out]',234,'Row 1 width 16 does not match previous row width 12.'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0[out]',234,'Failed to configure output pad on Parsed_xstack_1'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w1_0[out]',234,'Failed to configure output pad on Parsed_xstack_1'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w0[out]',234,'Failed to configure output pad on Parsed_xstack_1'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|w2_0[out]',234,'Failed to configure output pad on Parsed_xstack_1'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|x_0[out]',234,'Failed to configure output pad on Parsed_xstack_1'],
 ['[0:v]split[a][b];[a][b]xstack=layout=0_0|-8_0[out]',234,'Failed to configure output pad on Parsed_xstack_1']
];
it('fails invalid xstack options, layouts and grids like native before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-xstack-errors-'));let count=0;
 try{
  const a=pattern('yuv420p',8,6,2,5),c=pattern('yuv420p',8,6,1,6),files=new Map([['/a',a],['/c',c]]);writeFileSync(join(root,'a'),a);writeFileSync(join(root,'c'),c);
  for(const [graph,status,message]of errors)for(const path of cliPaths){
   const sources=[...source('yuv420p','8x6','10','/a'),...(path==='stream'?source('yuv420p','8x6','10','/c'):[])],after=['-filter_complex',graphFor(path,graph,1),'-map','[out]','-c:v','rawvideo','-f','rawvideo'];
   const expected=native(['-y',...sources.map(arg=>arg.startsWith('/')?join(root,arg.slice(1)):arg),...after,'-']),label=`${path} ${graph}`;
   expect(expected.status,label).toBe(status);expect(String(expected.stderr),label).toContain(message);
   const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,backendFor(path),outputs).exec([...sources,...after,'/out']);
   expect(outputs.size,label).toBe(0);
   // config_output gives no reason of its own; EdgeFFmpeg names the pad failure with its reason.
   const ours=message.startsWith('Failed to configure output pad')?'Failed to configure output pad on xstack: ':message;
   if(timedPaths.includes(path)){expect(result.exitCode,label).toBe(status);expect(result.diagnostics.at(-1)?.code,label).toBe('invalid-arguments');expect(result.diagnostics.at(-1)?.message,label).toContain(ours);}
   else{expect(result.exitCode,label).not.toBe(0);expect(JSON.stringify(result.diagnostics),label).toContain(JSON.stringify(ours).slice(1,-1));}
   count++;
  }
  expect(count).toBe(errors.length*5);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('refuses undetermined xstack layouts, random fills, fill formats without draw support and unproven options before output while native succeeds',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-xstack-refusals-'));let count=0;
 try{
  const rows:readonly (readonly [string,string,string])[]=[
   ['yuv420p','[0:v]split[a][b];[a][b]xstack=layout=0_0|9abc_1x[out]','xstack layouts that leave output pixels uncovered are implemented only with fill'],
   ['yuv420p','[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:fill=nope[out]',''],
   ['rgb24','[0:v]split[a][b];[a][b]xstack=layout=0_0|2_0[out]','xstack layouts whose inputs overlap are not implemented (Native copies them on parallel slice threads)'],
   ['yuv420p','[0:v]split[a][b];[a][b]xstack=layout=0_0|7_0:fill=red[out]','xstack layouts whose inputs overlap are not implemented (Native copies them on parallel slice threads)'],
   ['yuv420p','[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:fill=random[out]','xstack fill=random (a random colour) is not implemented'],
   ['nv21','[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:fill=blue[out]','xstack fill in pixel format nv21 is not implemented'],
   ['yuv420p',"[0:v]split[a][b];[a][b]xstack=layout=0_0|w0_0:fill=\\'red\\'[out]",'Quoted or escaped xstack options are not implemented'],
   ['yuv420p','[0:v]split[a][b];[a][b]xstack=inputs=2+0:layout=0_0|w0_0[out]','Only numeric xstack inputs values are implemented'],
   ['yuv420p','[0:v]split[a][b];[a][b]xstack=grid=1x1[out]','xstack grids of one input are not implemented'],
   ['yuv420p','[0:v]split[a][b];[a][b]xstack=layout=0_0|0_4294967302:fill=red[out]',"xstack layout values beyond int are not implemented: '4294967302'"]
  ];
  for(const [format,graph,message]of rows){
   const a=pattern(format,8,6,2,9),files=new Map([['/a',a]]);writeFileSync(join(root,'a'),a);
   const after=['-filter_complex',graph,'-map','[out]','-c:v','rawvideo','-f','framecrc'];
   const expected=native(['-y',...source(format,'8x6','10',join(root,'a')),...after,'-']);
   // grid=1x1 stacks one of the two linked inputs; Native then fails the graph on the unconnected second split output.
   if(graph.includes('grid=1x1'))expect(expected.status,graph).not.toBe(0);else expect(expected.status,graph+String(expected.stderr)).toBe(0);
   // An invalid fill colour only disables fill in Native (av_parse_color logs the error): the layout runs unfilled.
   if(message===''){
    for(const path of ['graph','activation'] as const){const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,backendFor(path),outputs).exec([...source(format,'8x6','10','/a'),...after,'/out']);expect(result.exitCode,graph+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(outputs.get('/out')!),graph).toEqual(expected.stdout);count++;}
    continue;
   }
   for(const path of ['graph','activation','timed'] as const){
    const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,backendFor(path),outputs).exec([...source(format,'8x6','10','/a'),...after,'/out']);
    expect(outputs.size,`${path} ${graph}`).toBe(0);expect(result.exitCode,`${path} ${graph}`).not.toBe(0);expect(JSON.stringify(result.diagnostics),`${path} ${graph}`).toContain(JSON.stringify(message).slice(1,-1));
    if(path!=='graph'){expect(result.exitCode,`${path} ${graph}`).toBe(1);expect(result.diagnostics.at(-1)?.code,`${path} ${graph}`).toBe('unsupported-filter');}
    count++;
   }
  }
  expect(count).toBe(9*3+2);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** Two inputs of the given sizes from separate rawvideo files, for layouts whose geometry needs distinct input widths. */
const pair=(root:string,format:string,sizes:readonly (readonly [number,number])[])=>{
 const files=new Map<string,Uint8Array>(),local:string[]=[],virtual:string[]=[];
 for(const [i,[width,height]]of sizes.entries()){
  const data=pattern(format,width,height,2,11+i),name=`in${i}`;writeFileSync(join(root,name),data);files.set('/'+name,data);
  local.push(...source(format,`${width}x${height}`,'10',join(root,name)));virtual.push(...source(format,`${width}x${height}`,'10','/'+name));
 }
 return {files,local,virtual};
};
it('refuses xstack layouts whose subsampled rows overflow the output plane row, where Native writes into the next row',async()=>{
 // process_slice copies item->linesize bytes per row unclipped: ceil(a/2)+ceil(b/2) = ceil((a+b)/2)+1 chroma bytes. Without
 // linesize padding (chroma rows of 64 bytes, or 8 bytes under -cpuflags 0) Native writes the excess into byte 0 of the next row;
 // a 17-row item under a 15-row one at width 64 writes a 32-byte chroma row past the pool buffer's slack.
 const root=mkdtempSync(join(tmpdir(),'edge-xstack-overflow-'));let count=0;
 try{
  for(const [format,sizes,options]of [['yuv420p',[[63,4],[65,4]],'grid=2x1'],['yuv420p',[[7,4],[9,4]],'grid=2x1'],['nv12',[[31,4],[33,4]],'layout=0_0|w0_0'],['yuv420p',[[64,15],[64,17]],'grid=1x2']] as const){
   const {files,local,virtual}=pair(root,format,sizes),after=['-filter_complex',`[0:v][1:v]xstack=${options}[out]`,'-map','[out]','-c:v','rawvideo','-f','rawvideo'];
   const expected=native(['-y',...local,...after,'-']),label=`${format} ${JSON.stringify(sizes)} ${options}`;expect(expected.status,label+String(expected.stderr)).toBe(0);
   for(const path of ['graph','activation','timed'] as const){
    const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,backendFor(path),outputs).exec([...virtual,...after,'/out']);
    expect(outputs.size,`${path} ${label}`).toBe(0);expect(result.exitCode,`${path} ${label}`).not.toBe(0);
    expect(JSON.stringify(result.diagnostics),`${path} ${label}`).toContain('xstack layouts whose subsampled rows overflow the output plane row are not implemented');
    if(path!=='graph'){expect(result.exitCode,`${path} ${label}`).toBe(1);expect(result.diagnostics.at(-1)?.code,`${path} ${label}`).toBe('unsupported-filter');}
    count++;
   }
  }
  // The excess landing in linesize padding, rows below the plane or the pool's slack on every CPU alignment is invisible: the
  // clipped copy matches Native.
  for(const [format,sizes,options]of [['yuv420p',[[7,4],[7,4]],'grid=2x1'],['nv12',[[5,3],[5,3]],'layout=0_0|w0_0'],['yuv420p',[[6,3],[6,3]],'grid=1x2'],['yuv420p',[[8,15],[8,17]],'grid=1x2']] as const){
   const {files,local,virtual}=pair(root,format,sizes),after=['-filter_complex',`[0:v][1:v]xstack=${options}[out]`,'-map','[out]','-c:v','rawvideo','-f','rawvideo'];
   const expected=native(['-y',...local,...after,'-']),label=`${format} ${JSON.stringify(sizes)} ${options}`;expect(expected.status,label+String(expected.stderr)).toBe(0);
   for(const path of cliPaths.filter(path=>path!=='stream')){
    const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,backendFor(path),outputs).exec([...virtual,...after,'/out']);
    expect(result.exitCode,`${path} ${label}`+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(outputs.get('/out')!),`${path} ${label}`).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(4*3+4*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('runs xstack grids with fill in every negotiated format like native: the grid branch never draws the fill',async()=>{
 // config_output initialises the ff_draw context only for custom layouts; a grid's zeroed context makes ff_fill_rectangle a no-op,
 // so fill only selects ff_draw_supported_pixel_formats(0) in query_formats.
 const root=mkdtempSync(join(tmpdir(),'edge-xstack-gridfill-'));let count=0;
 try{
  for(const [format,options]of [['nv21','grid=2x1:fill=red'],['nv21','fill=blue'],['yuv420p','grid=1x2:fill=0x336699@0.7'],['gbrp','grid=2x1:fill=white']] as const){
   const {files,local,virtual}=pair(root,format,[[8,4],[8,4]]),after=['-filter_complex',`[0:v][1:v]xstack=${options}[out]`,'-map','[out]','-c:v','rawvideo','-f','rawvideo'];
   const expected=native(['-y',...local,...after,'-']),label=`${format} ${options}`;expect(expected.status,label+String(expected.stderr)).toBe(0);
   const unfilled=native(['-y',...local,'-filter_complex',`[0:v][1:v]xstack=${options.replace(/:?fill=[^:]*/,'')||'grid=2x1'}[out]`,'-map','[out]','-c:v','rawvideo','-f','rawvideo','-']);
   expect(expected.stdout,label).toEqual(unfilled.stdout);
   for(const path of cliPaths.filter(path=>path!=='stream')){
    const outputs=new Map<string,Uint8Array[]>(),result=await frontend(files,backendFor(path),outputs).exec([...virtual,...after,'/out']);
    expect(result.exitCode,`${path} ${label}`+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(outputs.get('/out')!),`${path} ${label}`).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(4*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
