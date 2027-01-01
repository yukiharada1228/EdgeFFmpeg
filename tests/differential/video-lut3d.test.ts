import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,compileMultiInputVideoFilterGraph,createReplayVideoExecution,withVideoFilterFiles} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource,VideoFilterFile} from '@edge-ffmpeg/avfilter';
import {FFmpeg,InputNotFoundError} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {cubeLut,datLut,lut3dl,m3dLut,cspLut,cube1dLut,csp1dLut} from '../helpers/lut-files.js';
const ffmpeg=resolve('.build/reference/ffmpeg'),packed=['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const;
const encoder=new TextEncoder();
/** Structured ramps and extremes in some bytes, LCG noise in the others. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3?seed>>>24:i%9===0?0:i%9===3?255:(i*37+salt*13)&255;});};
/** The LUT files every test shares: virtual paths here, written under the Native root as the same names. */
const luts:ReadonlyMap<string,string>=new Map([
 ['/luts/grade.cube',cubeLut(9,3)],['/luts/fine.cube',cubeLut(17,4)],['/luts/domain.cube',cubeLut(5,5,{min:'-0.1 0 0.05',max:'1.2 1 0.9'})],['/luts/film.CUBE',cubeLut(2,6)],
 ['/luts/grade.dat',datLut(7,7)],['/luts/grade.3dl',lut3dl(8)],['/luts/grade.m3d',m3dLut(9)],['/luts/prelut.csp',cspLut(6,10,true)],['/luts/range.csp',cspLut(5,11,false)],
 // C text edges: CRLF lines, a 511-byte fgets split whose tail is blank, hex floats, inf/nan entries, exponents.
 ['/luts/edge.cube','TITLE "edge"\r\nLUT_3D_SIZE 3\r\n'+' '.repeat(500)+'0 0 0 7 7 7\n'+['0x1p-1 0X.8p0 0x1.8p-2','inf 0.5 -inf','nan 0.25 nan(12)','1E0 2e-1 +.5','-0.25 1.5 0.125','1e-45 0.75 1'].map(line=>line+'\r\n').join('')+'0.5 0.5 0.5\n'.repeat(20)],
 ['/luts/curve.cube',cube1dLut(9,12)],['/luts/long.cube',cube1dLut(1024,13)],['/luts/range.cube',cube1dLut(17,14,'-0.05 1.1')],['/luts/curve.1dlut',cube1dLut(5,15)],['/luts/curve.csp',csp1dLut(20,16)],
]);
const lutFiles=new Map<string,VideoFilterFile>([...luts].map(([path,text])=>[path,{bytes:encoder.encode(text)}]));
const writeLuts=(root:string)=>{mkdirSync(join(root,'luts'),{recursive:true});for(const [path,text]of luts)writeFileSync(join(root,path),text);};
const nativePaths=(root:string,description:string)=>description.replaceAll('/luts/',root+'/luts/');
/** A virtual filesystem over a map: missing names fail as open(2)'s ENOENT does. */
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new InputNotFoundError(path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
const withLuts=(inputs:Iterable<readonly [string,Uint8Array]>)=>new Map<string,Uint8Array>([...inputs,...[...lutFiles].map(([path,file])=>[path,file.bytes!] as const)]);
const media=()=>createMediaBackend({pixelArithmetic:'scalar'});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
const rawFrame=(data:Uint8Array,format:string,width:number,height:number,index:number)=>{const size=pixelLayout(format,width,height).bytes;return decodeRawVideo({streamIndex:0,data:data.slice(index*size,(index+1)*size),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<20});};
const lut3dDescriptions=[
 'lut3d','lut3d=interp=nearest','lut3d=interp=trilinear','lut3d=interp=pyramid','lut3d=interp=prism',
 'lut3d=file=/luts/grade.cube','lut3d=/luts/grade.cube:all:nearest','lut3d=file=/luts/grade.cube:interp=trilinear','lut3d=file=/luts/fine.cube:interp=pyramid','lut3d=file=/luts/fine.cube:interp=prism',
 'lut3d=file=/luts/domain.cube','lut3d=file=/luts/domain.cube:interp=trilinear','lut3d=file=/luts/film.CUBE:interp=prism','lut3d=file=/luts/grade.dat:interp=pyramid','lut3d=file=/luts/grade.3dl',
 'lut3d=file=/luts/grade.m3d:interp=trilinear','lut3d=file=/luts/edge.cube:interp=nearest','lut3d=file=/luts/edge.cube:interp=trilinear','lut3d=file=/luts/prelut.csp','lut3d=file=/luts/prelut.csp:interp=nearest','lut3d=file=/luts/range.csp:interp=prism','lut3d=interp=1+1:file=/luts/grade.dat',
] as const;
const lut1dDescriptions=[
 'lut1d','lut1d=interp=nearest','lut1d=interp=cubic','lut1d=file=/luts/curve.cube','lut1d=file=/luts/curve.cube:interp=nearest','lut1d=file=/luts/curve.cube:interp=cosine',
 'lut1d=/luts/curve.cube:cubic','lut1d=file=/luts/curve.cube:interp=spline','lut1d=file=/luts/long.cube:interp=cosine','lut1d=file=/luts/long.cube:interp=spline','lut1d=file=/luts/range.cube:interp=cubic',
 'lut1d=file=/luts/curve.1dlut','lut1d=file=/luts/curve.csp:interp=spline','lut1d=file=/luts/curve.csp:interp=nearest',
] as const;
it('matches native lut3d and lut1d kernels, every LUT file format and interpolation on every executable format',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut3d-kernel-'));let accepted=0;
 try{
  writeLuts(root);
  for(const format of packed)for(const [width,height]of [[33,17],[6,4]] as const){
   const input=pattern(pixelLayout(format,width,height).bytes*2,width+height),file=join(root,'input.raw');writeFileSync(file,input);
   const frames=[0,1].map(index=>rawFrame(input,format,width,height,index));
   for(const description of [...lut3dDescriptions,...lut1dDescriptions]){
    const label=`${format}/${width}x${height}/${description}`;
    const native=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',nativePaths(root,description),'-f','rawvideo','-'],{timeout:20000});
    expect(native.error,label).toBeUndefined();expect(native.status,label+native.stderr).toBe(0);
    const actual=await withVideoFilterFiles(lutFiles,()=>{const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe(format);return Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes}).planes));});
    expect(actual,label).toEqual(native.stdout);accepted++;
   }
  }
  expect(accepted).toBe(7*2*(lut3dDescriptions.length+lut1dDescriptions.length));
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native lut3d and lut1d CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 let count=0;const root=mkdtempSync(join(tmpdir(),'edge-lut3d-cli-'));
 try{
  writeLuts(root);
  for(const [source,width,height]of [['yuv420p',8,6],['yuv422p',6,4],['yuv444p',5,3],['yuva420p',6,4],['rgb24',5,3],['bgr24',5,3],['gbrp',5,3],['rgba',5,3],['nv12',6,4],['gray',4,4]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*height);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['lut3d=file=/luts/grade.cube','lut3d=file=/luts/prelut.csp:interp=trilinear, hflip','lut1d=file=/luts/curve.cube:interp=cubic','vflip,lut1d=file=/luts/curve.csp,lut3d=/luts/grade.m3d'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=(paths:string)=>['-vf',paths,'-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),...after(nativePaths(root,description)),'-']),sink=collectingOutput();
    const result=await frontend(withLuts([['/in',input]]),media(),()=>sink.output).exec([...before,'-i','/in',...after(description),'/out']);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }
  expect(count).toBe(80);
 }finally{rmSync(root,{recursive:true,force:true});}
},180000);
it('matches native lut3d and lut1d filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 let count=0;const root=mkdtempSync(join(tmpdir(),'edge-lut3d-graph-'));
 try{
  writeLuts(root);
  for(const [source,width,height]of [['yuv420p',6,4],['yuv444p',5,3],['gbrp',5,3],['rgba',5,3]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width+7);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['[0:v]split[a][b];[a]lut3d=file=/luts/fine.cube:interp=prism[left];[b]lut1d=file=/luts/long.cube:interp=spline,hflip[right]','[0:v]lut3d=file=/luts/grade.dat,split[left][right]'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...before,'-i',join(root,'input.raw'),'-filter_complex',nativePaths(root,description),...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(withLuts([['/in',input]]),media(),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',description,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }
  expect(count).toBe(16);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native lut3d and lut1d on the stream path through replay execution and the multi-input CLI',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut3d-stream-'));let checked=0;
 try{
  writeLuts(root);
  for(const [source,target]of [['yuv444p',null],['yuv420p','rgb24'],['gbrp','gbrp']] as const){
   const frameBytes=pixelLayout(source,5,3).bytes,input=pattern(frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:5,height:3},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield rawFrame(input,source,5,3,index);}}};}};
   for(const graph of ['[in]lut3d=file=/luts/grade.3dl:interp=trilinear[out]','[in]split[x][y];[x]lut3d=file=/luts/range.csp[l];[y]lut1d=file=/luts/range.cube:interp=cosine,hflip[r];[l][r]hstack[out]']){
    const chunks=await withVideoFilterFiles(lutFiles,async()=>{const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
     try{for await(const frame of execution.outputs[0]!.frames){chunks.push(...frame.planes);stamps.push(frame.pts!.value);}}finally{await execution.close();}
     expect(stamps).toEqual([0n,1n,2n]);return chunks;});
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-f','rawvideo','-pixel_format',source,'-s','5x3','-i',file,'-filter_complex',nativePaths(root,graph.replace('[in]','[0:v]')),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));checked++;
   }
  }
  const left=pattern(pixelLayout('yuv420p',5,3).bytes*3,3),right=pattern(pixelLayout('yuv420p',5,3).bytes*3,4);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i',path],after=(graph:string)=>['-filter_complex',graph,'-map','[out]','-bitexact','-f',format];
   const graph='[0:v]lut3d=file=/luts/grade.cube:interp=pyramid[a];[1:v]lut1d=file=/luts/curve.1dlut,vflip[b];[a][b]vstack[out]';
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...input(join(root,'a.raw')),...input(join(root,'b.raw')),...after(nativePaths(root,graph)),'-']),sink=collectingOutput();
   const result=await frontend(withLuts([['/a',left],['/b',right]]),media(),()=>sink.output).exec([...input('/a'),...input('/b'),...after(graph),'/out']);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),format).toEqual(native);checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches native lut3d and lut1d through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut3d-timed-'));let count=0;
 try{
  writeLuts(root);
  for(const [source,width,height]of [['yuv420p',7,5],['rgb24',6,4],['gbrp',5,3]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*31);writeFileSync(join(root,'input.raw'),input);
   for(const description of ['lut3d=file=/luts/grade.cube:interp=prism','lut1d=file=/luts/curve.cube:interp=spline,hflip'])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=(paths:string)=>['-vf',paths,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...before,'-i',join(root,'input.raw'),...after(nativePaths(root,description)),'-']),sink=collectingOutput();
    const result=await frontend(withLuts([['/in',input]]),timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after(description),'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(24);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** Hald CLUT inputs: a square level^3 image, optionally padded on the right or at the bottom, in the main input's format. */
const haldCases=[
 {format:'rgb24',main:[9,7],clut:[8,8],frames:[3,2]},{format:'bgra',main:[6,5],clut:[27,27],frames:[3,3]},{format:'gbrp',main:[7,5],clut:[10,8],frames:[4,2]},
 {format:'yuv420p',main:[8,6],clut:[8,11],frames:[3,1]},{format:'argb',main:[5,4],clut:[64,64],frames:[2,2]},{format:'yuv444p',main:[6,4],clut:[27,30],frames:[3,2]},
] as const;
const haldDescriptions=['haldclut','haldclut=clut=first','haldclut=interp=nearest:clut=first','haldclut=all:trilinear','haldclut=interp=prism:shortest=1','haldclut=interp=pyramid:eof_action=pass','haldclut=repeatlast=0'] as const;
it('matches native haldclut on the graph and timed paths: CLUT levels, padding, clut=first/all, interpolations and framesync options',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-haldclut-'));let count=0;
 try{
  for(const item of haldCases){
   const [mw,mh]=item.main,[cw,ch]=item.clut,main=pattern(pixelLayout(item.format,mw,mh).bytes*item.frames[0],mw+mh),clut=pattern(pixelLayout(item.format,cw,ch).bytes*item.frames[1],cw*ch);
   writeFileSync(join(root,'main.raw'),main);writeFileSync(join(root,'clut.raw'),clut);
   const input=(path:string,size:readonly number[])=>['-f','rawvideo','-pixel_format',item.format,'-video_size',`${size[0]}x${size[1]}`,'-framerate','25','-i',path];
   for(const description of haldDescriptions)for(const [path,backend]of [['graph',media()],['actor',timed('producer')],['timed',timed('pull')]] as const){
    const format=count%2?'framecrc':'rawvideo',after=['-filter_complex',`[0:v][1:v]${description}[out]`,'-map','[out]',...(path==='graph'?[]:['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo']),'-bitexact','-f',format];
    const native=spawnSync(ffmpeg,['-v','error',...input(join(root,'main.raw'),item.main),...input(join(root,'clut.raw'),item.clut),...after,'-'],{timeout:20000});const label=`${item.format}/${item.clut.join('x')}/${description}/${path}`;
    expect(native.status,label+native.stderr).toBe(0);
    const sink=collectingOutput(),result=await frontend(new Map([['/main',main],['/clut',clut]]),backend,()=>sink.output).exec(['-y',...input('/main',item.main),...input('/clut',item.clut),...after,'/out']);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native.stdout);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(haldCases.length*haldDescriptions.length*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native haldclut on the stream path through the multi-input graph API and replay execution',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-haldclut-stream-'));let count=0;
 try{
  for(const [format,mw,mh,cw,ch,description]of [['rgb24',7,5,8,8,'haldclut'],['gbrp',6,4,27,27,'haldclut=clut=first:interp=trilinear'],['rgba',5,3,8,9,'haldclut=interp=prism']] as const){
   const main=pattern(pixelLayout(format,mw,mh).bytes*3,mw),clut=pattern(pixelLayout(format,cw,ch).bytes*2,cw);writeFileSync(join(root,'main.raw'),main);writeFileSync(join(root,'clut.raw'),clut);
   const source=(data:Uint8Array,width:number,height:number,frames:number):ReplayVideoSource=>({geometry:{format,width,height},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<frames;index++){signal.throwIfAborted();yield rawFrame(data,format,width,height,index);}}};}});
   const graph=`[m][c]${description}[out]`;
   // The multi-input graph API lists the two inputs the replay execution binds.
   expect(compileMultiInputVideoFilterGraph(graph).graph.inputs.length).toBe(2);
   const execution=createReplayVideoExecution(graph,[source(main,mw,mh,3),source(clut,cw,ch,2)],[null],{maxFrameBytes:1<<16,maxStateBytes:1<<22,maxResidentBytes:1<<23,maxSourceTraversals:8},{arithmetic:'scalar'}),frames:VideoFrameData[]=[];
   try{for await(const frame of execution.outputs[0]!.frames)frames.push(frame);}finally{await execution.close();}
   const input=(path:string,width:number,height:number)=>['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25','-i',path];
   const native=execFileSync(ffmpeg,['-v','error',...input(join(root,'main.raw'),mw,mh),...input(join(root,'clut.raw'),cw,ch),'-filter_complex',`[0:v][1:v]${description}[out]`,'-map','[out]','-f','rawvideo','-']);
   expect(Buffer.concat(frames.flatMap(frame=>frame.planes)),`${format}/${description}`).toEqual(native);expect(frames.map(frame=>frame.pts!.value)).toEqual([0n,1n,2n]);count++;
  }
  expect(count).toBe(3);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** Broken LUT files with the Native error line each gives, and its exit status. */
const brokenLuts:readonly (readonly [string,string,string,number])[]=[
 ['/bad/none.cube','','',254],
 ['/bad/type.xyz','0 0 0\n','Unrecognized \'.xyz\' file type',234],
 ['/bad/noext','0 0 0\n','Unable to guess the format from the extension',183],
 ['/bad/short.cube','LUT_3D_SIZE 2\n0 0 0\n1 1 1\n','Unexpected EOF',183],
 ['/bad/empty.cube','TITLE "nothing"\n','3D LUT is empty',183],
 ['/bad/size.cube','LUT_3D_SIZE 257\n','Too large or invalid 3D LUT size',234],
 ['/bad/exponent.cube','LUT_3D_SIZE 2\n'+'0 0 0\n'.repeat(3)+'1e 0 0\n'+'0 0 0\n'.repeat(4),'Error initializing filters',183],
 ['/bad/domain.cube','LUT_3D_SIZE 2\nDOMAIN_MID 0 0 0\n','Error initializing filters',183],
 ['/bad/inout.m3d','values: r g b\n','in and out must be defined',183],
 ['/bad/range.m3d','in 1\nout 256\n','invalid in (1) or out (256)',183],
 ['/bad/format.csp','CSPLUTV1\n','Not cineSpace LUT format',234],
 ['/bad/dim.csp','CSPLUTV100\n1D\n','Not 3D LUT format',234],
 ['/bad/points.csp','CSPLUTV100\n3D\n1\n','Unsupported number of pre-lut points.',176],
 ['/bad/combo.csp','CSPLUTV100\n3D\n2\n0 1\n0 1\n2\n0 1\n0 1\n2\n0 1\n0 1\n2 3 2\n','Unsupported size combination: 2x3x2.',176],
 ['/bad/order.csp','CSPLUTV100\n3D\n3\n0 0.5 0.4\n','Invalid file, non increasing prelut.',244],
 ['/bad/dat.dat','3DLUTSIZE 2\n0 0 0\nx\n','Error initializing filters',183],
 ['/bad/split.cube','LUT_3D_SIZE 2\n'+' '.repeat(504)+'0 0 0 7 7 7\n'+'1 1 1\n'.repeat(7),'Error initializing filters',183],
] as const;
const broken1d:readonly (readonly [string,string,string,number])[]=[
 ['/bad/empty1d.cube','LUT_3D_SIZE 2\n','1D LUT is empty',183],
 ['/bad/size1d.cube','LUT_1D_SIZE 1\n','Too large or invalid 1D LUT size',234],
 ['/bad/type.3dl','0\n','Unrecognized \'.3dl\' file type',234],
 ['/bad/points1d.csp','CSPLUTV100\n1D\n3\n','Unsupported number of pre-lut points.',176],
 ['/bad/dim1d.csp','CSPLUTV100\n3D\n','Not 1D LUT format',234],
] as const;
it('fails like native for missing and invalid LUT files and invalid options before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut3d-reject-'));let count=0;
 try{
  mkdirSync(join(root,'bad'));const files=new Map<string,Uint8Array>();
  for(const [path,text]of [...brokenLuts,...broken1d])if(!path.includes('none')){writeFileSync(join(root,path),text);files.set(path,encoder.encode(text));}
  const input=pattern(pixelLayout('yuv420p',5,3).bytes*2,1);writeFileSync(join(root,'input.raw'),input);files.set('/in',input);files.set('/b',input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-video_size','5x3','-framerate','25','-i',path];
  const paths=[['linear',(vf:string)=>['-vf',vf,'-f','rawvideo','OUT0'],media()],['graph',(vf:string)=>['-filter_complex',`[0:v]split[a][b];[a]${vf}[l];[b]null[r]`,'-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media()],
   ['stream',(vf:string)=>['-filter_complex',`[0:v]${vf}[a];[1:v]null[b];[a][b]hstack[out]`,'-map','[out]','-f','rawvideo','OUT0'],media()],['actor',(vf:string)=>['-vf',vf,'-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],['timed',(vf:string)=>['-vf',vf,'-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')]] as const;
  const cases=[...brokenLuts.map(([path,,message,status])=>[`lut3d=file=${path}`,path.includes('none')?`${path}: No such file or directory`:message,status] as const),...broken1d.map(([path,,message,status])=>[`lut1d=file=${path}:interp=cubic`,message,status] as const),
   ['lut3d=interp=9','Error applying option \'interp\' to filter \'lut3d\': Result too large',222],['lut1d=interp=foo','Unable to parse "interp" option value "foo"',234],['lut3d=foo=1','Error applying option \'foo\' to filter \'lut3d\': Option not found',8],
   ['lut3d=:all:nearest',': No such file or directory',254],['lut3d=a:b:c:d','No option name near \'d\'',234],['lut1d=clut=all','Error applying option \'clut\' to filter \'lut1d\': Option not found',8]] as const;
  for(const [vf,message,status]of cases)for(const [path,after,backend]of paths){
   const label=`${path}/${vf}`,inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,'input.raw'));
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs,...after(nativePaths(root,vf).replaceAll('/bad/',root+'/bad/')).map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000});
   expect(native.status,label).toBe(status);expect(String(native.stderr),label).toContain(message.replace('/bad/',root+'/bad/'));
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name))?readFileSync(join(root,name)).length:0,label).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/in'),...source('/b')]:source('/in')),...after(vf).map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(status);expect(opened,label).toBe(0);
   if(message!=='Error initializing filters')expect(JSON.stringify(result.diagnostics),label).toContain(JSON.stringify(message).slice(1,-1));count++;
  }
  expect(count).toBe(cases.length*paths.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('fails like native for invalid Hald CLUT sizes and haldclut options, and refuses LUT paths it cannot name, before output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-haldclut-reject-'));let count=0;
 try{
  const main=pattern(pixelLayout('rgb24',5,3).bytes*2,2);writeFileSync(join(root,'main.raw'),main);
  const input=(path:string,size:string)=>['-f','rawvideo','-pixel_format','rgb24','-video_size',size,'-framerate','25','-i',path];
  // config_clut logs the level mismatch at warning level (shown with -v warning) and fails with AVERROR_INVALIDDATA; the
  // framesync options fail through the shared framesync option parser, whose message names the option differently.
  const level='The Hald CLUT width does not match the level';
  for(const [clutSize,description,message,ours,status]of [['9x9','haldclut',level,level,183],['7x12','haldclut',level,level,183],['8x8','haldclut=clut=2','Error applying option \'clut\' to filter \'haldclut\': Result too large',null,222],['8x8','haldclut=file=/x.cube','Error applying option \'file\' to filter \'haldclut\': Option not found',null,8],['8x8','haldclut=eof_action=foo','Unable to parse "eof_action" option value "foo"',null,234],['8x8','haldclut=shortest=maybe','Unable to parse "shortest" option value "maybe" as boolean',null,234]] as const){
   const [cw,ch]=clutSize.split('x').map(Number) as [number,number],clut=pattern(cw*ch*3,cw);writeFileSync(join(root,'clut.raw'),clut);
   for(const [path,backend]of [['graph',media()],['timed',timed('pull')]] as const){
    const after=['-filter_complex',`[0:v][1:v]${description}[out]`,'-map','[out]','-c:v','rawvideo','-f','rawvideo'],label=`${clutSize}/${description}/${path}`;
    const native=spawnSync(ffmpeg,['-y','-v','warning',...input(join(root,'main.raw'),'5x3'),...input(join(root,'clut.raw'),clutSize),...after,join(root,'out.raw')],{timeout:10000});
    expect(native.status,label).toBe(status);expect(String(native.stderr),label).toContain(message);expect(existsSync(join(root,'out.raw'))?readFileSync(join(root,'out.raw')).length:0).toBe(0);
    let opened=0;const result=await frontend(new Map([['/main',main],['/clut',clut]]),backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...input('/main','5x3'),...input('/clut',clutSize),...after,'/out']);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(status);expect(opened,label).toBe(0);expect(JSON.stringify(result.diagnostics),label).toContain(JSON.stringify(ours??message).slice(1,-1));count++;
   }
  }
  // Relative LUT names have no virtual meaning (Native resolves them against its working directory): refused by name.
  for(const backend of [media(),timed('producer')]){
   let opened=0;const result=await frontend(new Map([['/main',main]]),backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...input('/main','5x3'),'-vf','lut3d=file=luts/grade.cube','-c:v','rawvideo','-f','rawvideo','/out']);
   expect(result.exitCode).not.toBe(0);expect(opened).toBe(0);expect(JSON.stringify(result.diagnostics)).toContain('lut3d file needs an absolute virtual path: luts/grade.cube');count++;
  }
  expect(count).toBe(14);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('negotiates every accepted source as native does for lut3d and lut1d and refuses formats without frame storage before output on every path',async({signal})=>{
 const expected={yuv420p:'rgb24',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'rgb24',yuv444p:'rgb24',nv12:'rgb24',nv21:'rgb24',yuva420p:'argb',gbrp:'gbrp',yuvj420p:'rgb24',yuvj422p:'rgb24',yuvj444p:'rgb24',gray:'rgb24',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra'};
 for(const vf of ['lut3d=interp=trilinear','lut1d=interp=cubic']){
  const outcome=await nativeNegotiationOutcome(vf,negotiationSources,signal);
  expect(outcome.matched,vf).toEqual(expected);expect(outcome.refused,vf).toEqual({});expect(outcome.checks,vf).toBe(73);
 }
},240000);
