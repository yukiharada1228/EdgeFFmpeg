import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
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
import {curvesGraphs,curvesPresetNames,parseCurvesOptions} from '../../packages/avfilter/src/video-ops/curves.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
const ffmpeg=resolve('.build/reference/ffmpeg'),formats=['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const;
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:(i*37+salt*13)&255;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
const media=(arithmetic:PixelArithmetic)=>createMediaBackend({pixelArithmetic:arithmetic});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
/** Custom point lists, master+per-channel combinations, all=, av_strtod suffix forms and point sets whose LUTs change
 * when the reference build's fmadd/fmsub contractions are replaced by separately rounded operations (found by search;
 * each one fails with unfused double arithmetic). */
const custom=[
 "curves=r='0/0.1 0.4/0.6 1/0.9':g='0/0 0.5/0.35 1/1':b='0.1/0 0.8/1'",
 "curves=master='0/0 0.25/0.35 0.75/0.6 1/1':r='0/0.2 1/0.8'",
 "curves=all='0/1 0.5/0.2 1/0':master='0/0.1 1/0.9':interp=pchip",
 "curves=preset=vintage:master='0/0 0.5/0.7 1/1'",
 "curves=preset=cross_process:all='0/0.1 1/0.9':interp=pchip",
 "curves=preset=negative:r=",
 "curves=g='0.5/0.5'",
 "curves=b='0/0 500m/1':r='0;0,0.5;0.5,1;1'",
 "curves=r='0/0 -6dB/1 1/1':g='0/0 0x1/1'",
 "curves=r='0.35/0.4 0.6/0.3':g='0.3/0.1 0.4/0.2 0.7/0.5':b='0/0.6 0.1/0.8 0.8/0.8':interp=natural",
 "curves=r='0.2/0.3 0.8/1':g='0.4/0.6 0.45/0.85 0.5/0.4 0.85/0.4 0.9/0.4':b='0/0.6 0.1/0.2 0.3/0.8 0.6/0.3 0.7/0.4 0.8/0.4 1/0':interp=pchip",
 "curves=r='0.03529411764705882/0.6901960784313725 0.13725490196078433/0.4':interp=pchip",
 "curves=m='0/0 0.004/1 0.5/0.5 1/0':interp=natural",
 "curves=m='0/0 0.004/1 0.5/0.5 1/0':interp=pchip",
 'curves=vintage',
 'curves=strong_contrast:m=0/0.1:interp=pchip',
] as const;
const descriptions=[...curvesPresetNames.flatMap(name=>[`curves=preset=${name}`,`curves=preset=${name}:interp=pchip`]),...custom];
it('matches native curves LUT construction and application on every executable format for every preset, custom points and pchip',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-curves-helper-'));let accepted=0;
 try{
  for(const format of formats)for(const [width,height]of [[7,5],[16,16]] as const){
   const frameBytes=pixelLayout(format,width,height).bytes,input=pattern(frameBytes*2,width+height),file=join(root,'input.raw');writeFileSync(file,input);
   const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:65536}));
   for(const description of descriptions){
    const label=`${format}/${width}x${height}/${description}`;
    const native=spawnSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:10000});expect(native.error,label).toBeUndefined();expect(native.status,label).toBe(0);
    const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe(format);
    const actual=Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:65536,maxStateBytes:plan.stateBytes}).planes));
    expect(actual,label).toEqual(native.stdout);accepted++;
   }
  }
  expect(accepted).toBe(7*2*descriptions.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('builds every eight-bit graph value like native: a full 0..255 ramp through each preset and custom curve',()=>{
 const ramp=Buffer.from(Array.from({length:256*3},(_,i)=>Math.floor(i/3)));let checked=0;
 for(const description of descriptions){
  const native=spawnSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format','rgb24','-s','256x1','-i','-','-vf',description,'-f','rawvideo','-'],{input:ramp,timeout:10000});expect(native.status,description).toBe(0);
  const step=parseCurvesOptions(description.slice('curves='.length).replace(/'/g,''));
  for(let component=0;component<3;component++)expect(step.luts[component],`${description}/${component}`).toEqual([...native.stdout].filter((_,index)=>index%3===component));
  checked++;
 }
 expect(checked).toBe(descriptions.length);
},120000);
it('builds the sixteen-bit graphs like native rgb48le (LUT level only; sixteen-bit frames are refused here)',()=>{
 const ramp=Buffer.alloc(65536*6);for(let i=0;i<65536;i++)for(let c=0;c<3;c++)ramp.writeUInt16LE(i,i*6+c*2);let checked=0;
 for(const description of ["curves=preset=vintage","curves=preset=strong_contrast:interp=pchip","curves=r='0.2/0.3 0.8/1':g='0.5/0.5':interp=pchip","curves=master='0.35/0.4 0.6/0.3':b='0/1 1/0'","curves=preset=color_negative:interp=pchip"]){
  const native=spawnSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format','rgb48le','-s','256x256','-i','-','-vf',description,'-f','rawvideo','-'],{input:ramp,maxBuffer:1<<24,timeout:20000});expect(native.status,description).toBe(0);
  const step=parseCurvesOptions(description.slice('curves='.length).replace(/'/g,'')),graphs=curvesGraphs(step.points,16,step.interp);
  for(let component=0;component<3;component++){const expected=Array.from({length:65536},(_,index)=>native.stdout.readUInt16LE(index*6+component*2));expect([...graphs[component]!],`${description}/${component}`).toEqual(expected);}
  checked++;
 }
 expect(checked).toBe(5);
},120000);
it('matches native framemd5 on testsrc rgb24 fixtures for every preset, pchip and custom curves',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-curves-testsrc-'));let checked=0;
 try{
  const file=join(root,'testsrc.raw');execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc=size=40x30:rate=25','-frames:v','3','-pix_fmt','rgb24','-f','rawvideo',file]);
  const input=readFileSync(file),frameBytes=40*30*3;expect(input.length).toBe(frameBytes*3);
  for(const description of descriptions){
   const native=execFileSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format','rgb24','-s','40x30','-i',file,'-vf',description,'-f','framemd5','-']).toString();
   const hashes=native.split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim());expect(hashes).toHaveLength(3);
   const plan=compileVideoFilterChain(description).plan('rgb24',40,30,{arithmetic:'scalar'});
   const actual=[0,1,2].map(n=>{const frame=decodeRawVideo({streamIndex:0,data:new Uint8Array(input.subarray(n*frameBytes,(n+1)*frameBytes)),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:'rgb24',width:40,height:30},{maxFrameBytes:65536});return createHash('md5').update(Buffer.concat(plan.apply(frame,{maxFrameBytes:65536,maxStateBytes:plan.stateBytes}).planes)).digest('hex');});
   expect(actual,description).toEqual(hashes);checked++;
  }
  expect(checked).toBe(descriptions.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native curves CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',7,5],['yuv444p',5,3],['yuva420p',6,4],['rgb24',5,3],['bgr24',5,3],['gbrp',5,3],['rgba',5,3],['nv12',6,4]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width*height),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-curves-cli-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['curves=preset=vintage',"curves=master='0/0.1 0.5/0.6 1/0.9':interp=pchip","curves=r='0/0 0.3/0.5 1/1':b='0/0.2 1/0.8', hflip",'vflip,curves=preset=increase_contrast'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf',description,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,media('scalar'),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(64);
},120000);
it('matches native curves filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',6,4],['gbrp',5,3],['rgba',5,3]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width+7),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-curves-graph-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ["[0:v]split[a][b];[a]curves=preset=cross_process[left];[b]curves=all='0/0.2 1/0.8':interp=pchip,hflip[right]",'[0:v]curves=preset=negative,split[left][right]'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),'-filter_complex',description,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media('scalar'),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',description,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(12);
},120000);
it('matches native curves on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-curves-stream-'));let checked=0;
 try{
  for(const [source,target]of [['yuv444p',null],['yuv420p','rgb24'],['gbrp','gbrp']] as const){
   const frameBytes=pixelLayout(source,5,3).bytes,input=pattern(frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:5,height:3},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:source,width:5,height:3},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]curves=preset=lighter[out]','[in]split[x][y];[x]curves=preset=vintage[l];[y]curves=m=0/1 1/0:interp=pchip,hflip[r];[l][r]hstack[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(...frame.planes);stamps.push(frame.pts!.value);}}finally{await execution.close();}
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-f','rawvideo','-pixel_format',source,'-s','5x3','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern(pixelLayout('yuv420p',5,3).bytes*3,3),right=pattern(pixelLayout('yuv420p',5,3).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i',path],after=['-filter_complex','[0:v]curves=preset=darker[a];[1:v]curves=preset=strong_contrast:interp=pchip,vflip[b];[a][b]vstack[out]','-map','[out]','-bitexact','-f',format];
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...input(join(root,'a.raw')),...input(join(root,'b.raw')),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media('scalar'),()=>sink.output).exec([...input('/a'),...input('/b'),...after,'/out']);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),format).toEqual(native);checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native curves through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-curves-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',7,5],['yuv444p',5,3]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['curves=preset=medium_contrast:interp=pchip',"curves=r='0/0 0.3/0.5 1/1':master='0/0.1 1/0.9',hflip"])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(16);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails like native for invalid curves options before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-curves-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('yuv420p',5,3).bytes*2,1),files=new Map([['/in',input],['/b',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-video_size','5x3','-framerate','25','-i',path];
  const cases:readonly (readonly [string,readonly string[],ExecutionBackend])[]=[
   ['linear',['-vf',"curves=r='0/0 0.5/1.1'",'-f','rawvideo','OUT0'],media('scalar')],
   ['linear-chain',['-vf',"hflip,curves=m='0/0 0.5/0.5 0.4/1'",'-f','framecrc','OUT0'],media('scalar')],
   ['graph',['-filter_complex','[0:v]split[a][b];[a]curves=preset=11[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media('scalar')],
   ['stream',['-filter_complex','[0:v]curves=foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media('scalar')],
   ['actor',['-vf','curves=g=abc','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
   ['timed',['-vf',"curves=b='0/0 0.001/1':interp=2",'-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
  ];
  for(const [path,after,backend]of cases){
   const inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,'input.raw'));
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs,...after.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000});expect(native.status,path).not.toBe(0);
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name))?readFileSync(join(root,name)).length:0,path).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/in'),...source('/b')]:source('/in')),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,path).not.toBe(0);expect(opened,path).toBe(0);expect(JSON.stringify(result.diagnostics),path).toMatch(/curves|Invalid|option|Key point/i);count++;
  }
  expect(count).toBe(6);
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
it('negotiates every accepted source as native does and refuses formats without frame storage before output on every path',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('curves=preset=vintage',negotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'rgb24',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'rgb24',yuv444p:'rgb24',nv12:'rgb24',nv21:'rgb24',yuva420p:'argb',gbrp:'gbrp',yuvj420p:'rgb24',yuvj422p:'rgb24',yuvj444p:'rgb24',gray:'rgb24',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra'});
 expect(outcome.refused).toEqual({});
 expect(outcome.checks).toBe(73);
},120000);
