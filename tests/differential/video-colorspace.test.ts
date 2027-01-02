import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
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
const ffmpeg=resolve('.build/reference/ffmpeg');
const storage=(format:string)=>format.replace(/^yuvj/,'yuv');
/** LCG samples over the whole range of the format's depth (ten-bit little-endian samples below 1024), so the gamma LUTs, the
 * clipping and the 16-bit intermediate overflow paths are all reached. */
const pattern=(format:string,bytes:number,salt:number)=>{
 const ten=format.endsWith('10le');let seed=salt*7919+17;const out=new Uint8Array(bytes);
 for(let i=0;i<bytes;i+=ten?2:1){seed=(Math.imul(seed,1664525)+1013904223)>>>0;if(ten){const v=(seed>>>16)&1023;out[i]=v&255;out[i+1]=v>>8;}else out[i]=i%17===0?0:i%17===1?255:seed>>>24;}
 return out;
};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<23,maxBufferBytes:1<<18,maxPendingPackets:8,maxCpuTimeMs:20000}});
const media=()=>createMediaBackend({pixelArithmetic:'scalar'});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
const rawFrame=(format:string,data:Uint8Array,index:number,width:number,height:number)=>{const bytes=pixelLayout(storage(format),width,height).bytes;return decodeRawVideo({streamIndex:0,data:data.slice(index*bytes,(index+1)*bytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:storage(format),width,height},{maxFrameBytes:1<<20});};
/** The scoped conversions: bt601 to bt709, bt709 to bt2020 with primaries and transfer, tv/pc range both ways, fast mode,
 * Floyd-Steinberg dithering, ten-bit output, the whitepoint adaptations, gamut clipping, and the special YCgCo/GBR matrices. */
const descriptions=[
 'colorspace=all=bt709:iall=bt601-6-625',
 'colorspace=all=bt709:iall=bt601-6-525',
 'colorspace=all=bt2020:iall=bt709',
 'colorspace=bt2020:iall=bt709:format=yuv420p10',
 'colorspace=all=bt709:iall=bt709:range=pc',
 'colorspace=all=bt709:iall=bt709:irange=pc:range=tv',
 'colorspace=all=bt2020:iall=bt709:fast=1',
 'colorspace=all=bt709:iall=bt601-6-625:fast=1:range=pc:format=yuv444p',
 'colorspace=all=bt709:iall=bt601-6-525:dither=fsb',
 'colorspace=all=bt709:iall=bt601-6-625:format=yuv422p10:dither=fsb',
 'colorspace=all=bt709:iall=bt601-6-625:format=yuv444p10',
 'colorspace=space=bt709:trc=srgb:primaries=bt709:iall=bt2020',
 'colorspace=all=bt470m:iall=smpte240m:wpadapt=vonkries',
 'colorspace=all=bt709:iall=bt470m:wpadapt=identity:clipgamut=rgb',
 'colorspace=all=smpte170m:iall=bt709:trc=linear:primaries=film',
 'colorspace=space=ycgco:primaries=bt709:trc=bt709:iall=bt709',
 'colorspace=space=gbr:primaries=smpte432:trc=gamma22:iall=bt709:ispace=fcc',
 'colorspace=all=bt709:iall=bt709',
] as const;
it('matches native colorspace on every layout, depth and kernel on the linear path',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-colorspace-linear-'));let accepted=0;
 try{
  for(const format of ['yuv420p','yuv422p','yuv444p','yuv420p10le','yuv422p10le','yuv444p10le','yuvj420p','yuvj422p','yuvj444p'])for(const [width,height]of [[8,4],[6,6],[16,10]] as const){
   const bytes=pixelLayout(storage(format),width,height).bytes,input=pattern(format,bytes*2,width*height+format.length),file=join(root,'input.raw');writeFileSync(file,input);
   for(const description of descriptions){
    const label=`${format}/${width}x${height}/${description}`;
    // -filter_threads 1: dither=fsb diffuses its error through scratch rows that Native's slice jobs share.
    const native=spawnSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:10000});expect(native.error,label).toBeUndefined();expect(native.status,label).toBe(0);
    const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar',filterThreads:1});
    const actual=Buffer.concat([0,1].flatMap(n=>plan.apply(rawFrame(format,input,n,width,height),{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes}).planes));
    expect(actual,label).toEqual(native.stdout);accepted++;
   }
  }
  // A larger frame reaches more gamma LUT entries and the dither rows over many columns.
  const input=pattern('yuv420p',64*48*3/2*2,3),file=join(root,'large.raw');writeFileSync(file,input);
  for(const description of descriptions){
   const native=execFileSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format','yuv420p','-s','64x48','-i',file,'-vf',description,'-f','rawvideo','-']),plan=compileVideoFilterChain(description).plan('yuv420p',64,48,{arithmetic:'scalar',filterThreads:1});
   expect(Buffer.concat([0,1].flatMap(n=>plan.apply(rawFrame('yuv420p',input,n,64,48),{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes}).planes)),`64x48/${description}`).toEqual(native);accepted++;
  }
  expect(accepted).toBe(9*3*descriptions.length+descriptions.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native colorspace CLI rawvideo, framecrc and framemd5 on the linear path, including conversions before and after it',async()=>{
 referencePixelArithmetic();let count=0;
 const cases:readonly (readonly [string,number,number,string,readonly string[]])[]=[
  ['yuv420p',8,4,'colorspace=all=bt709:iall=bt601-6-625',[]],
  ['yuv422p',8,4,'colorspace=all=bt2020:iall=bt709:range=pc',[]],
  ['yuv420p',8,6,'colorspace=all=bt709:iall=bt601-6-625:format=yuv420p10',[]],
  ['yuv444p10le',8,4,'colorspace=all=bt709:iall=bt601-6-525:format=yuv444p',[]],
  ['yuv420p10le',8,4,'colorspace=all=bt2020:iall=bt709:fast=1,hflip',[]],
  // Automatic conversions into colorspace's list.
  ['rgb24',8,4,'colorspace=all=bt709:iall=bt601-6-625',[]],['nv12',8,4,'colorspace=all=bt709:iall=bt601-6-625:range=pc',[]],['yuva420p',8,4,'colorspace=all=bt2020:iall=bt709',[]],
  // Conversions after it read the written colorspace and range, as Native's converter does.
  ['yuv420p',8,4,'colorspace=all=bt709:iall=bt601-6-625',['-pix_fmt','rgb24']],['yuv420p',8,4,'colorspace=all=bt709:iall=bt601-6-625:range=pc',['-pix_fmt','bgra']],
  ['yuv420p',8,4,'colorspace=all=bt2020:iall=bt601-6-625:range=pc:format=yuv444p',['-pix_fmt','gbrp']],['yuv420p',8,4,'colorspace=space=fcc:primaries=bt709:trc=bt709:iall=bt709,scale=4:2',['-pix_fmt','yuv444p']],
  ['yuv420p',8,4,'colorspace=all=smpte240m:iall=bt709:range=pc,format=yuv422p',[]],
  ['yuv420p',8,4,'colorspace=all=bt709:iall=bt601-6-625:range=pc,colorspace=all=bt2020',[]],
 ];
 for(const [source,width,height,description,extra]of cases){
  const input=pattern(source,pixelLayout(source,width,height).bytes*3,width*height),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-colorspace-cli-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const format of ['rawvideo','framecrc','framemd5']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf',description,...extra,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,media(),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${extra.join(' ')}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 // dither=fsb with the single slice job -filter_threads 1 gives.
 const input=pattern('yuv420p',pixelLayout('yuv420p',16,8).bytes*2,5),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-colorspace-fsb-'));
 try{writeFileSync(join(root,'input.raw'),input);
  for(const description of ['colorspace=all=bt709:iall=bt601-6-625:dither=fsb','colorspace=all=bt2020:iall=bt709:dither=fsb:format=yuv444p10'])for(const format of ['rawvideo','framecrc']){
   const args=['-filter_threads','1','-f','rawvideo','-pixel_format','yuv420p','-s','16x8'],after=['-vf',description,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...args,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media(),()=>sink.output).exec([...args,'-i','/in',...after,'/out']);expect(result.exitCode,description+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),`${description}/${format}`).toEqual(native);count++;
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(cases.length*3+4);
},300000);
it('matches native colorspace filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',8,4],['yuv444p',6,4],['rgb24',6,4]] as const){
  const input=pattern(source,pixelLayout(source,width,height).bytes*3,width+7),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-colorspace-graph-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['[0:v]split[a][b];[a]colorspace=all=bt709:iall=bt601-6-625[left];[b]colorspace=all=bt2020:iall=bt709:range=pc,hflip[right]','[0:v]colorspace=all=bt709:iall=bt601-6-525:fast=1:format=yuv422p,split[left][right]'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),'-filter_complex',description,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media(),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',description,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(12);
},120000);
it('matches native colorspace on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-colorspace-stream-'));let checked=0;
 try{
  for(const [source,target]of [['yuv444p',null],['yuv420p','rgb24'],['yuv422p','yuv444p']] as const){
   const frameBytes=pixelLayout(source,6,4).bytes,input=pattern(source,frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:6,height:4},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield rawFrame(source,input,index,6,4);}}};}};
   for(const graph of ['[in]colorspace=all=bt709:iall=bt601-6-625[out]','[in]colorspace=all=bt2020:iall=bt709:range=pc,hflip,colorspace=all=bt709[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:1<<14,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(...frame.planes);stamps.push(frame.pts!.value);}}finally{await execution.close();}
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-f','rawvideo','-pixel_format',source,'-s','6x4','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern('yuv420p',pixelLayout('yuv420p',6,4).bytes*3,3),right=pattern('yuv420p',pixelLayout('yuv420p',6,4).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s','6x4','-i',path],outputs=(prefix:string)=>['a','b'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
   const graph=['-filter_complex','[0:v]colorspace=all=bt709:iall=bt601-6-625[a];[1:v]colorspace=all=bt2020:iall=bt709:range=pc,vflip[b]'];
   execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...input(join(root,'a.raw')),...input(join(root,'b.raw')),...graph,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
   const result=await frontend(files,media(),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...input('/a'),...input('/b'),...graph,...outputs('/')]);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);
   for(const index of [0,1])expect(Buffer.from(sinks.get(`/${index}.out`)!.bytes()),`${format}/${index}`).toEqual(readFileSync(join(root,index+'.out')));checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native colorspace through the timed backend and the activation actors',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-colorspace-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',8,4],['yuv422p',6,4],['yuv444p',6,2]] as const){
   const input=pattern(source,pixelLayout(source,width,height).bytes*3,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['colorspace=all=bt709:iall=bt601-6-625:range=pc','colorspace=all=bt2020:iall=bt709:fast=1:format=yuv444p,hflip',...(height===2?['colorspace=all=bt709:iall=bt601-6-525:dither=fsb']:[])])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  // The actors with the one-thread slice profile run dither=fsb on taller frames.
  const input=pattern('yuv420p',pixelLayout('yuv420p',8,6).bytes*2,9);writeFileSync(join(root,'actor.raw'),input);
  const description='colorspace=all=bt709:iall=bt601-6-625:dither=fsb',native=execFileSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format','yuv420p','-s','8x6','-i',join(root,'actor.raw'),'-vf',description,'-f','rawvideo','-']);
  const actors=createFrameActors(description,{filterThreads:1,maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<14,maxFrameBytes:1<<16,numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuv420p',width:8,height:6}}]}),frames:VideoFrameData[]=[];
  try{for(let n=0;n<2;n++)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame:rawFrame('yuv420p',input,n,8,6)});actors.endInput(0,-541478725,2n);
   for(let attempt=0;attempt<8;attempt++){const result=await actors.readFrame(0);if(result.code!==0)break;frames.push(result.event!.frame);}}finally{actors.dispose();}
  expect(Buffer.concat(frames.flatMap(frame=>frame.planes))).toEqual(native);count++;
  expect(count).toBe(3*2*2*2+2*2+1);
 }finally{rmSync(root,{recursive:true,force:true});}
},180000);
it('fails like native for invalid options, init failures, option-decided configuration failures and odd sizes before any output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-colorspace-reject-'));let count=0;
 try{
  const input=pattern('yuv420p',pixelLayout('yuv420p',8,4).bytes*2,1),odd=pattern('yuv420p',pixelLayout('yuv420p',7,4).bytes*2,2),files=new Map([['/input',input],['/b',input],['/odd',odd]]);writeFileSync(join(root,'input.raw'),input);writeFileSync(join(root,'odd.raw'),odd);
  const source=(path:string,size='8x4')=>['-f','rawvideo','-pixel_format','yuv420p','-video_size',size,'-framerate','25','-i',path];
  const cases:readonly (readonly [string,string,readonly string[],ExecutionBackend,RegExp,number|null])[]=[
   ['linear','input',['-vf','colorspace=all=bt709:itrc=log100','-f','rawvideo','OUT0'],media(),/Error applying option 'itrc' to filter 'colorspace': Invalid argument/,null],
   ['linear-init','input',['-vf','colorspace=range=pc','-f','framecrc','OUT0'],media(),/Please specify output colorspace/,234],
   ['linear-config','input',['-vf','colorspace=all=bt709:iall=bt709:trc=vlog','-f','rawvideo','OUT0'],media(),/Unsupported output transfer characteristics 256 \(vlog\)/,234],
   ['linear-odd','odd',['-vf','colorspace=all=bt709:iall=bt709','-f','rawvideo','OUT0'],media(),/Invalid odd size \(7x4\)/,176],
   ['graph','input',['-filter_complex','[0:v]split[a][b];[a]colorspace=all=10[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media(),/Error applying option 'all' to filter 'colorspace': Result too large/,null],
   ['stream','input',['-filter_complex','[0:v]colorspace=all=bt709:foo=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media(),/Error applying option 'foo' to filter 'colorspace': Option not found/,null],
   ['actor','input',['-vf','colorspace=space=14','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer'),/Unsupported output colorspace 14 \(ictcp\)/,234],
   ['timed','input',['-vf','colorspace=space=bt709:iall=bt709','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull'),/Please specify output primaries/,234],
   ['timed-odd','odd',['-vf','colorspace=all=bt709:iall=bt709','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/Invalid odd size \(7x4\)/,176],
  ];
  for(const [path,file,after,backend,message,status]of cases){
   const size=file==='odd'?'7x4':'8x4',inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,file+'.raw'),size);
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs,...after.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000});expect(native.status,path).not.toBe(0);expect(native.stderr.toString(),path).toMatch(message);if(status!==null)expect(native.status,path).toBe(status);
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name))?readFileSync(join(root,name)).length:0,path).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/input'),...source('/b')]:source('/'+file,size)),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,path).not.toBe(0);if(status!==null)expect(result.exitCode,path).toBe(status);expect(opened,path).toBe(0);expect(JSON.stringify(result.diagnostics),path).toMatch(message);count++;
  }
  expect(count).toBe(9);
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
it('fails like native on frame-decided configuration failures and writes no output bytes',async()=>{
 const input=pattern('yuv420p',pixelLayout('yuv420p',8,4).bytes*2,1),root=mkdtempSync(join(tmpdir(),'edge-colorspace-frame-'));let count=0;
 try{writeFileSync(join(root,'input.raw'),input);
  // rawvideo frames carry no colour property: the input side falls back to the frame's unspecified values.
  for(const [description,message] of [['colorspace=all=bt709','Unsupported input primaries 2 (unknown)'],['colorspace=all=bt709:iprimaries=bt709','Unsupported input transfer characteristics 2 (unknown)'],['colorspace=all=bt709:iprimaries=bt709:itrc=bt709','Unsupported input colorspace 2 (unknown)']] as const)for(const backend of [media(),timed('pull')]){
   const before=['-f','rawvideo','-pixel_format','yuv420p','-video_size','8x4','-framerate','25'],after=['-vf',description,'-c:v','rawvideo','-f','rawvideo'];
   const native=spawnSync(ffmpeg,['-v','error',...before,'-i',join(root,'input.raw'),...after,'-'],{timeout:10000});expect(native.status).toBe(234);expect(native.stdout.length).toBe(0);expect(native.stderr.toString()).toContain(message);
   const sink=collectingOutput(),result=await frontend(new Map([['/in',input]]),backend,()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);
   expect(result.exitCode,description).toBe(234);expect(sink.bytes().length,description).toBe(0);expect(JSON.stringify(result.diagnostics),description).toContain(message);count++;
  }
  expect(count).toBe(6);
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
it('refuses what it does not reproduce before any output: sliced dithering, twelve-bit links, yuvj pass-through, colour-recording outputs and unverified conversions',async()=>{
 const input=pattern('yuv420p',pixelLayout('yuv420p',8,4).bytes*2,1),files=new Map([['/in',input]]);let count=0;
 const before=['-f','rawvideo','-pixel_format','yuv420p','-video_size','8x4','-framerate','25','-i','/in'];
 const cases:readonly (readonly [readonly string[],ExecutionBackend,RegExp])[]=[
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:dither=fsb','-f','rawvideo','/out'],media(),/dither=fsb over more than one slice thread is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:dither=fsb','-c:v','rawvideo','-f','rawvideo','/out'],timed('pull'),/dither=fsb over more than one slice thread is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:format=yuv420p12','-f','rawvideo','/out'],media(),/yuv420p12le, which is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:format=yuv422p10','-c:v','rawvideo','-f','rawvideo','/out'],timed('producer'),/yuv422p10le, which is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:format=12','-f','rawvideo','/out'],media(),/colorspace format=12 .* is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:enable=1','-f','rawvideo','/out'],media(),/colorspace timeline \(enable\) is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:range=pc','-f','yuv4mpegpipe','/out'],media(),/colorspace with -f yuv4mpegpipe is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625','-c:v','mpeg2video','-f','mpeg2video','/out'],media(),/colorspace with -f mpeg2video -c:v mpeg2video is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625','/out.mkv'],media(),/colorspace with output \/out\.mkv is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625:range=pc','-pix_fmt','gray','-f','rawvideo','/out'],media(),/from yuv420p to gray is not implemented/],
  [['-filter_complex','[0:v]colorspace=all=bt709:iall=bt601-6-625[o]','-map','[o]','-pix_fmt','gray','-f','rawvideo','/out'],media(),/from yuv420p to gray is not implemented/],
  [['-vf','colorspace=all=bt709:iall=bt601-6-625','-c:v','rawvideo','-pix_fmt','gray','-f','rawvideo','/out'],timed('pull'),/from yuv420p to gray is not implemented/],
  [['-vf','colorspace=space=ycgco:primaries=bt709:trc=bt709:iall=bt709','-pix_fmt','rgb24','-f','rawvideo','/out'],media(),/output colorspace ycgco followed by a pixel format conversion/],
  [['-vf','setparams=range=pc,colorspace=all=bt709:iall=bt601-6-625','-c:v','rawvideo','-f','rawvideo','/out'],timed('pull'),/colorspace after setparams range is not implemented/],
  // Native negotiates one colorspace and range across a join's inputs and converts the branches that differ.
  [['-filter_complex','[0:v]split[x][y];[x]colorspace=all=bt709:iall=bt601-6-625[l];[y]hflip[r];[l][r]hstack[out]','-map','[out]','-f','rawvideo','/out'],media(),/colorspace upstream of the multi-input filter hstack is not implemented/],
  [['-filter_complex','[0:v]split[x][y];[x]colorspace=all=bt709:iall=bt601-6-625[l];[y]hflip[r];[l][r]vstack[out]','-map','[out]','-c:v','rawvideo','-f','rawvideo','/out'],timed('producer'),/colorspace upstream of the multi-input filter vstack is not implemented/],
 ];
 for(const [after,backend,message]of cases){
  let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...before,...after]);const label=after.join(' ');
  expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(JSON.stringify(result.diagnostics),label).toMatch(message);count++;
 }
 // yuvj pass-through to the planar format (Native's av_frame_copy fails with EINVAL): the linear chain refuses at plan time.
 const native=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format','yuvj420p','-s','8x4','-i','-','-vf','colorspace=all=bt709:iall=bt709:format=yuv420p','-f','rawvideo','-'],{input,timeout:10000});
 expect(native.status).toBe(234);expect(native.stdout.length).toBe(0);expect(native.stderr.toString()).toContain('Error while filtering: Invalid argument');
 expect(()=>compileVideoFilterChain('colorspace=all=bt709:iall=bt709:format=yuv420p').plan('yuvj420p',8,4)).toThrow(/colorspace format=yuv420p on a yuvj420p input is not implemented/);count++;
 expect(count).toBe(cases.length+1);
},60000);
it('negotiates every accepted source as native does and refuses formats without frame storage before output on every path',async({signal})=>{
 const outcome=await nativeNegotiationOutcome('colorspace=all=bt709:iall=bt601-6-625',negotiationSources,signal);
 expect(outcome.matched).toEqual({yuv420p:'yuv420p',rgb24:'yuv444p',bgr24:'yuv444p',yuv422p:'yuv422p',yuv444p:'yuv444p',nv12:'yuv420p',nv21:'yuv420p',argb:'yuv444p',rgba:'yuv444p',abgr:'yuv444p',bgra:'yuv444p',yuva420p:'yuv420p',gbrp:'yuv444p',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
 // gray is full range: Native converts it to yuvj444p, a legacy link only yuvj sources run here.
 expect(outcome.refused).toEqual({gray:'yuvj444p'});
 expect(outcome.checks).toBe(77);
},120000);
