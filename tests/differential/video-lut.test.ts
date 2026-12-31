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
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const ffmpeg=resolve('.build/reference/ffmpeg');
type Filter='lut'|'lutyuv'|'lutrgb';
/** The eight-bit formats each filter runs frames in here; a source in one of them negotiates itself, so every byte is the table's. */
const direct:Readonly<Record<Filter,readonly string[]>>={lutyuv:['yuv420p','yuv422p','yuv444p','yuva420p'],lutrgb:['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'],lut:['yuv420p','yuv422p','yuv444p','yuva420p','gray','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp']};
/** Representative expressions: the clipval default, negval, the gamma helpers (fmadd-contracted on the reference build), scaled and
 * offset values with w/h, minval/maxval, the y/u/v and r/g/b/a aliases, expression state (st/ld, random), positional shorthand (the
 * fifth slot is y and overrides c0), saturation on both sides, -inf, libm functions, rounding helpers and later options winning. */
const expressions:Readonly<Record<Filter,readonly string[]>>={
 lut:['','c0=negval:c1=negval:c2=negval:c3=negval','c0=gammaval(0.5):c1=gammaval(2.2):c2=gammaval709(0.45):c3=gammaval709(2.2)','c0=clipval*2:c1=val/2+w:c2=val/2+h:c3=maxval+minval-val',
  "y=val*1.5-64:u=255-val:v=minval:a=maxval:c1='clip(val,64,192)'","c0='st(0,ld(0)+3)':c1=random(1)*255:c2='if(gt(val,128),255,0)':c3=-1/0",'1:2:3:4:200','negval:gammaval(0.5)',
  'c0=val*1e6:c1=-val*1e6:c2=gammaval(0):c3=gammaval709(1)',"c0=PI*val/4:c1='sin(val/40)*127+128':c2=exp(val/64):c3=log(val+1)*40","c0=w*h-val:c1=trunc(val/w)*w:c2=floor(val/3)*3:c3=round(val/7)*7"],
 lutyuv:['','y=negval:u=negval:v=negval:a=negval','y=gammaval(0.5):u=gammaval709(0.45):v=gammaval(2.2):a=gammaval709(2.2)','y=clipval*2:u=val/2+w:v=val/2+h','c0=128:c1=maxval:c2=minval:c3=val/2','y=val:u=-val:v=val*val/255'],
 lutrgb:['','r=negval:g=negval:b=negval:a=negval','r=gammaval(0.5):g=gammaval(2.2):b=gammaval709(0.45):a=gammaval709(2.2)','r=clipval*2:g=val/2+w:b=val/2+h:a=255-val',"r=255-val:g='clip(val,64,192)':b='if(gt(val,128),255,0)':a=val/3",'c0=val*val/255:c1=sqrt(val)*16:c2=0:c3=1e9/1e7'],
};
const sizes=[[16,16],[7,5],[1,1]] as const;
/** A ramp that visits every byte value in the first 256 samples of each plane, then LCG noise. */
const pattern=(format:string,width:number,height:number,frames:number,salt:number)=>{
 const layout=pixelLayout(format,width,height),out=new Uint8Array(layout.bytes*frames);let seed=salt*7919+width*31+height;
 for(let f=0;f<frames;f++)for(const plane of layout.planes)for(let i=0;i<plane.bytes;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;out[f*layout.bytes+plane.offset+i]=i<256?(i*167+salt+f*29)&255:seed>>>24;}
 return out;
};
const native=(args:readonly string[],binary=ffmpeg)=>spawnSync(binary,['-v','error','-cpuflags','0',...args],{timeout:20000,maxBuffer:1<<24});
const memoryStore=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index:number,value:TimedVideoOutputEvent){values.set(index,value);},async read(index:number){const value=values.get(index);if(!value)throw new Error('Missing spool event');return value;},async discardBefore(index:number){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
const media=()=>createMediaBackend({png:{module:png},pixelArithmetic:referencePixelArithmetic()}),timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:64,scheduler}});
const frontend=(input:Uint8Array,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:20000}});
type CliPath='linear'|'graph'|'stream'|'actor'|'activation'|'timed';
/** CLI argv shared by native and every frontend path; stream uses a second input drained into nullsink. */
const argv=(path:CliPath,format:string,width:number,height:number,description:string,muxer:string,input:string,output:string)=>{
 const source=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','25','-i',input];
 const filter=path==='linear'?['-vf',description]:path==='stream'?['-filter_complex',`[0:v]${description}[x];[1:v]nullsink`,'-map','[x]']:['-filter_complex',`[0:v]${description}[x]`,'-map','[x]'];
 const timing=path==='actor'||path==='activation'||path==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[];
 return [...source,...(path==='stream'?source:[]),...filter,...timing,'-c:v','rawvideo','-bitexact','-f',muxer,output];
};
const backendFor=(path:CliPath)=>path==='actor'?timed('producer'):path==='activation'?timed('activation'):path==='timed'?timed('pull'):media();
const cliPaths:readonly CliPath[]=['linear','graph','stream','actor','activation','timed'],timedPaths:readonly CliPath[]=['actor','activation','timed'];
const decoded=(input:Uint8Array,format:string,width:number,height:number):VideoFrameData[]=>{const bytes=pixelLayout(format,width,height).bytes;return Array.from({length:input.length/bytes},(_,n)=>decodeRawVideo({streamIndex:0,data:input.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<20}));};
const budget={maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<22};
const spec=(filter:Filter,options:string)=>options===''?filter:`${filter}=${options}`;
it('matches native lut, lutyuv and lutrgb tables through the linear, frame graph and replay APIs on every eight-bit format',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut-api-'));const counts={lut:0,lutyuv:0,lutrgb:0};
 try{
  for(const filter of ['lut','lutyuv','lutrgb'] as const)for(const format of direct[filter])for(const [width,height]of sizes){
   const input=pattern(format,width,height,2,width+format.length),file=join(root,'input.raw');writeFileSync(file,input);const frames=decoded(input,format,width,height);
   for(const options of expressions[filter]){
    const description=spec(filter,options),label=`${format}/${width}x${height}/${description}`;
    const expected=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-']);expect(expected.status,label+expected.stderr.toString()).toBe(0);
    const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe(format);
    expect(Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes}).planes)),label).toEqual(expected.stdout);
    const graph=compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null],{arithmetic:'scalar'});
    expect(Buffer.concat(frames.flatMap(frame=>graph.apply(frame,budget)[0]!.planes)),label+' graph').toEqual(expected.stdout);
    const replay=createReplayVideoExecution(`[0:v]${description}[o]`,[{geometry:{format,width,height},timeBase:{num:1n,den:25n},async *open(){yield* frames;}}],[null],{...budget,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Uint8Array[]=[];
    try{for await(const frame of replay.outputs[0]!.frames)chunks.push(...frame.planes);}finally{await replay.close();}
    expect(Buffer.concat(chunks),label+' stream').toEqual(expected.stdout);counts[filter]++;
   }
  }
  expect(counts).toEqual({lut:12*3*11,lutyuv:4*3*6,lutrgb:7*3*6});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native lut CLI rawvideo and framecrc on the linear, graph, stream, actor, activation and timed paths, including conversions',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut-cli-'));let count=0;
 try{
  // Sources outside a filter's list convert first (nv12 -> yuv420p, rgb24 -> yuv444p for lutyuv, yuv sources -> rgb for lutrgb).
  const rows:readonly [string,number,number,string][]=[
   ['yuv420p',7,5,"lut=c0=negval:c1=gammaval(0.5):c2='clip(val,30,200)'"],['nv12',6,4,'lut=y=gammaval709(0.45):u=negval'],['gray',5,3,'lut=c0=val/2+w,hflip'],['rgba',5,3,'lut=r=negval:a=val/3'],['gbrp',4,3,'lut=r=val*2:g=val/2+h:b=negval'],
   ['yuv444p',5,3,'lutyuv=y=negval:u=val/2+w'],['rgb24',5,3,'lutyuv=y=gammaval(2.2)'],['yuva420p',6,4,'vflip,lutyuv=a=negval:y=clipval*2'],
   ['bgr24',5,3,'lutrgb=r=negval:g=gammaval(0.5)'],['yuv420p',6,4,'lutrgb=b=255-val:g=val/2'],['argb',4,4,'lutrgb=a=negval:r=val*val/255,vflip'],['abgr',3,5,'lutrgb'],
  ];
  for(const [format,width,height,description]of rows){
   const input=pattern(format,width,height,3,width*height),file=join(root,'input.raw');writeFileSync(file,input);
   for(const path of cliPaths)for(const muxer of ['rawvideo','framecrc']){
    const label=`${path}/${format}/${description}/${muxer}`,expected=native(['-y',...argv(path,format,width,height,description,muxer,file,'-')]);expect(expected.status,label+expected.stderr.toString()).toBe(0);
    const sink=collectingOutput(),result=await frontend(input,backendFor(path),()=>sink.output).exec(['-y',...argv(path,format,width,height,description,muxer,'/in','/out')]);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(12*6*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native lut filter_complex branches and multi-input graphs on the graph and stream paths',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut-graph-'));let count=0;
 try{
  for(const [format,width,height]of [['yuv420p',6,4],['rgba',5,3],['gbrp',4,4]] as const){
   const input=pattern(format,width,height,3,width+3),files=new Map([['/a',input],['/b',input]]);writeFileSync(join(root,'a.raw'),input);
   const source=(path:string)=>['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',path];
   for(const [graph,inputs]of [['[0:v]split[a][b];[a]lut=c0=negval[l];[b]lutrgb=r=gammaval(0.5),hflip[r];[l][r]hstack[out]',1],[`[0:v]${format==='yuv420p'?'lutyuv=y=negval':'lutrgb=b=negval'}[a];[1:v]lut=c1=val/2+w,vflip[b];[a][b]vstack[out]`,2]] as const)for(const muxer of ['rawvideo','framecrc']){
    const after=['-filter_complex',graph,'-map','[out]','-bitexact','-f',muxer],label=`${format}/${graph}/${muxer}`;
    const expected=native([...source(join(root,'a.raw')),...(inputs===2?source(join(root,'a.raw')):[]),...after,'-']);expect(expected.status,label+expected.stderr.toString()).toBe(0);
    const sink=collectingOutput(),api=new FFmpeg({filesystem:{async openRead(path){const data=files.get(path)!;return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+length);}};},async openWrite(){return sink.output;}},backend:media(),budget:{maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:20000}});
    const result=await api.exec([...source('/a'),...(inputs===2?source('/b'):[]),...after,'/out']);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected.stdout);count++;
   }
  }
  expect(count).toBe(12);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('matches native lut on BMP, QOI and PNG inputs and outputs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut-image-'));let count=0;
 try{
  const pngBinary=verifyPngFilterReference();
  for(const [format,codec]of [['bgr24','bmp'],['rgba','qoi'],['rgb24','png'],['rgba','png']] as const){
   const raw=pattern(format,8,6,3,format.length),rawFile=join(root,`${codec}-${format}.raw`);writeFileSync(rawFile,raw);
   const binary=codec==='png'?pngBinary:ffmpeg,image=join(root,`${codec}-${format}`);
   const encode=native(['-y','-f','rawvideo','-pixel_format',format,'-s','8x6','-framerate','25','-i',rawFile,'-frames:v','3','-c:v',codec,'-f','image2pipe',image],binary);expect(encode.status,String(encode.stderr)).toBe(0);
   const input=readFileSync(image);
   // The PNG oracle builds lut only; on RGB links lutrgb configures exactly as lut (is_rgb comes from the format), so it is compared with lut.
   const descriptions:readonly (readonly [string,string])[]=codec==='png'?[['lut=c0=negval:c1=gammaval(0.5):c3=val/2','lut=c0=negval:c1=gammaval(0.5):c3=val/2'],['lutrgb=r=gammaval709(0.45):b=255-val:a=negval','lut=r=gammaval709(0.45):b=255-val:a=negval']]
    :[['lut=c0=negval:c2=val/2+w','lut=c0=negval:c2=val/2+w'],['lutrgb=g=gammaval(2.2)','lutrgb=g=gammaval(2.2)'],codec==='bmp'?['lutyuv=y=negval:u=gammaval(0.5)','lutyuv=y=negval:u=gammaval(0.5)']:['lutrgb=a=negval:b=gammaval709(2.2)','lutrgb=a=negval:b=gammaval709(2.2)']];
   for(const [edge,reference]of descriptions)for(const [output,muxer]of [[codec,'image2pipe'],['rawvideo','framecrc']] as const){
    const before=['-f','image2pipe','-framerate','25','-c:v',codec],after=(description:string)=>['-vf',description,'-c:v',output,'-bitexact','-f',muxer];
    const nativeRun=spawnSync(binary,['-v','error','-cpuflags','0',...before,'-i','pipe:0',...after(reference),'pipe:1'],{input,timeout:20000,maxBuffer:1<<24});
    const label=`${codec}/${format}/${edge}/${output}`;expect(nativeRun.status,label+String(nativeRun.stderr)).toBe(0);
    const sink=collectingOutput(),result=await frontend(input,media(),()=>sink.output).exec([...before,'-i','/in',...after(edge),'/out']);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(nativeRun.stdout);count++;
   }
  }
  expect(count).toBe(2*3*2+2*2*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
it('fails like native for lut expression parse and evaluation errors and option errors before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut-errors-'));let count=0;
 try{
  // Parse errors print comp_expr_str[comp] with comp = rgba_map[color] on RGB links (Native's index quirk); evaluation errors print the
  // colour's own expression; every val up to 65535 is evaluated, so a NaN above 255 still fails.
  const rows:readonly [string,string,number,string][]=[
   ['yuv420p','lut=c0=foo',234,"Error when parsing the expression 'foo' for the component 0 and color 0."],
   ['yuv420p','lut=c0=',234,"Error when parsing the expression '' for the component 0 and color 0."],
   ['yuv420p','lut=c1=clip(val)',234,"Error when parsing the expression 'clip(val)' for the component 1 and color 1."],
   ['yuv420p','lutyuv=v=gammaval(0.5',234,"Error when parsing the expression 'gammaval(0.5' for the component 2 and color 2."],
   ['gray','lut=c0=val+',234,"Error when parsing the expression 'val+' for the component 0 and color 0."],
   ['bgra','lutrgb=r=foo:g=bar',234,"Error when parsing the expression 'clipval' for the component 2 and color 0."],
   ['argb','lutrgb=g=foo',234,"Error when parsing the expression 'clipval' for the component 2 and color 1."],
   ['gbrp','lutrgb=b=foo',234,"Error when parsing the expression 'clipval' for the component 1 and color 2."],
   ['rgba','lut=a=foo',234,"Error when parsing the expression 'foo' for the component 3 and color 3."],
   ['yuv444p','lut=c1=sqrt(100-val)',234,"Error when evaluating the expression 'sqrt(100-val)' for the value 101 for the component 1."],
   ['yuv420p','lutyuv=y=sqrt(255-val)',234,"Error when evaluating the expression 'sqrt(255-val)' for the value 256 for the component 0."],
   ['bgra','lutrgb=b=1/0*0',234,"Error when evaluating the expression '1/0*0' for the value 0 for the component 0."],
   ['abgr','lutrgb=a=log(val-300)',234,"Error when evaluating the expression 'log(val-300)' for the value 0 for the component 0."],
   ['yuv420p','lut=c0=foo:c1=sqrt(-1)',234,"Error when parsing the expression 'foo' for the component 0 and color 0."],
   ['yuv420p','lut=c0=sqrt(-1):c1=foo',234,"Error when evaluating the expression 'sqrt(-1)' for the value 0 for the component 0."],
   ['yuv420p','lut=foo=1',8,"Error applying option 'foo' to filter 'lut': Option not found"],
   ['rgb24','lutrgb=c0=val:=3',8,"Error applying option '' to filter 'lutrgb': Option not found"],
   ['yuv420p','lutyuv=1:2:3:4:5:6:7:8:9:10:11:12',234,"No option name near '12'"],
   ['yuv420p','lut=c0=val:1',234,"No option name near '1'"],
   ['yuv420p','lut=enable=1:foo=2',8,"Error applying option 'foo' to filter 'lut': Option not found"]];
  for(const [format,description,status,message]of rows){
   const input=pattern(format,5,3,2,1),file=join(root,'input.raw');writeFileSync(file,input);
   for(const path of cliPaths){
    const expected=native(['-y',...argv(path,format,5,3,description,'rawvideo',file,'-')]);expect(expected.status,description).toBe(status);expect(expected.stdout.length,description).toBe(0);expect(expected.stderr.toString(),description).toContain(message);
    let opened=0;const result=await frontend(input,backendFor(path),()=>{opened++;return collectingOutput().output;}).exec(['-y',...argv(path,format,5,3,description,'rawvideo','/in','/out')]);
    const label=`${path} ${format} ${description}`;expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);
    // The timed backend keeps Native's status and message; the media backend reports them as its own failure.
    if(timedPaths.includes(path)){expect(result.exitCode,label).toBe(status);expect(result.diagnostics.at(-1),label).toEqual({code:'invalid-arguments',message});}
    else{expect(result.exitCode,label).not.toBe(0);expect(JSON.stringify(result.diagnostics),label).toContain(JSON.stringify(message).slice(1,-1));}
    count++;
   }
  }
  expect(count).toBe(20*6);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses legacy yuvj links, unexecutable picks, timeline, generic options, quoting, platform-dependent conversions and loops before output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-lut-refuse-'));let count=0;
 try{
  const rows:readonly [string,string,string][]=[
   ['yuvj420p','lut=c0=negval','lut on the legacy yuvj420p format (full-range table bounds) is not implemented'],
   ['yuvj444p','lutyuv','lutyuv on the legacy yuvj444p format (full-range table bounds) is not implemented'],
   ['gray','lutyuv=y=negval','negotiates yuvj444p, which is not implemented'],['rgba','lutyuv=y=negval','negotiates yuva444p, which is not implemented'],
   ['yuv420p','lut=c0=negval:enable=1','lut timeline (enable) is not implemented'],["yuv420p","lutrgb=enable='lt(t,1)'",'lutrgb timeline (enable) is not implemented'],
   ['yuv420p','lut=threads=2','lut generic option threads is not implemented'],['yuv420p','lutyuv=/y=expr.txt','loading the value from a file'],
   ['yuv420p',"lut=c0=\\'val\\'",'Quoted or escaped lut options are not implemented'],
   ['yuv420p','lut=c0=val*1e10','whose int conversion is platform dependent'],['rgb24','lutrgb=g=1/0','whose int conversion is platform dependent'],
   ['yuv420p',"lut=c0='taylor(1,val/100)*100'",'expressions with while, taylor or root are not implemented']];
  for(const [format,description,message]of rows){
   const input=pattern(format==='yuvj420p'?'yuv420p':format==='yuvj444p'?'yuv444p':format,6,4,2,3),file=join(root,'input.raw');writeFileSync(file,input);
   // Native runs every row except the file value (no such file) and the legacy formats it accepts with full-range bounds.
   if(!description.includes('/y=')){const expected=native(['-y',...argv('linear',format,6,4,description,'rawvideo',file,'-')]);expect(expected.status,description+expected.stderr.toString()).toBe(0);}
   for(const path of format.startsWith('yuvj')?['linear'] as const:cliPaths){
    let opened=0;const result=await frontend(input,backendFor(path),()=>{opened++;return collectingOutput().output;}).exec(['-y',...argv(path,format,6,4,description,'rawvideo','/in','/out')]);
    const label=`${path} ${format} ${description}`;expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(result.outputs,label).toEqual([]);expect(JSON.stringify(result.diagnostics),label).toContain(message);
    if(timedPaths.includes(path)&&!message.startsWith('negotiates'))expect(result.diagnostics.at(-1),label).toEqual({code:'unsupported-filter',message:expect.stringContaining(message)});
    count++;
   }
  }
  expect(count).toBe(2+10*6);
  // The API planners refuse the legacy link too (only linear chains take yuvj sources).
  expect(()=>compileVideoFilterChain('hflip,lut=c0=negval').plan('yuvj422p',4,4)).toThrow('lut on the legacy yuvj422p format');
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses runtime commands addressed to lut, lutyuv and lutrgb on the actor command API',()=>{
 for(const filter of ['lut','lutyuv','lutrgb'] as const){
  const actors=createFrameActors(`${filter}=c0=negval`,{maxSteps:64,maxQueuedFrames:4,maxQueuedBytes:1<<16,numericProfile:'darwin-arm64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:filter==='lutrgb'?'rgb24':'yuv420p',width:8,height:8}}]});
  try{
   expect(()=>actors.sendFilterCommand(filter,'c0','val')).toThrow(`${filter} runtime commands are not implemented`);
   expect(()=>actors.sendEnableCommand('all','0')).toThrow(`${filter} runtime commands are not implemented`);
   expect(()=>actors.queueFilterCommand(`Parsed_${filter}_0`,'y','negval',0)).toThrow(`${filter} runtime commands are not implemented`);
  }finally{actors.dispose();}
 }
});
it('negotiates every accepted source as native does for lut, lutyuv and lutrgb and refuses unexecutable picks before output on every path',async({signal})=>{
 // Legacy yuvj sources negotiate their own yuvj link, whose full-range table bounds are refused (tested above).
 const sources=negotiationSources.filter(source=>!source.startsWith('yuvj'));
 const lut=await nativeNegotiationOutcome('lut=c0=negval:c1=gammaval(0.5)',sources,signal);
 expect(lut.matched).toEqual({yuv420p:'yuv420p',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra',yuva420p:'yuva420p',gbrp:'gbrp'});
 expect(lut.refused).toEqual({});
 const lutyuv=await nativeNegotiationOutcome('lutyuv=y=negval',sources,signal);
 expect(lutyuv.matched).toEqual({yuv420p:'yuv420p',rgb24:'yuv444p',bgr24:'yuv444p',yuv422p:'yuv422p',yuv444p:'yuv444p',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'yuv444p'});
 expect(lutyuv.refused).toEqual({gray:'yuvj444p',argb:'yuva444p',rgba:'yuva444p',abgr:'yuva444p',bgra:'yuva444p'});
 const lutrgb=await nativeNegotiationOutcome('lutrgb=r=negval',sources,signal);
 expect(lutrgb.matched).toEqual({yuv420p:'rgb24',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'rgb24',yuv444p:'rgb24',gray:'rgb24',nv12:'rgb24',nv21:'rgb24',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra',yuva420p:'argb',gbrp:'gbrp'});
 expect(lutrgb.refused).toEqual({});
 expect([lut.checks,lutyuv.checks,lutrgb.checks]).toEqual([70,90,70]);
},300000);
it('follows the reference build for out-of-range double-to-int conversions inside st/ld and the bit functions on every path',async()=>{
 // Quoting at the graph level lets the commas through. On the darwin-arm64 reference fcvtzs saturates: st(1e10,..) writes variable 9
 // and bitor(1e19,0) is INT64_MAX (x86-64 would give variable 0 and INT64_MIN). The timed backend runs the reference's profile.
 const root=mkdtempSync(join(tmpdir(),'edge-lut-int-'));let count=0;
 try{
  const arithmetic=referencePixelArithmetic(),profile=arithmetic==='x86_64'?'linux-x64' as const:'darwin-arm64' as const;
  const timedReference=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:profile,maxEvents:64,scheduler}});
  const rows:readonly [string,number,number,string,string|null][]=[
   ['gray',16,16,"lut=c0='st(1e10,77);ld(9)'",'4d'],['gray',16,16,"lut=c0='st(1e10,77);ld(0)'",'00'],['gray',16,16,"lut=c0='bitor(1e19,0)/1e17+100'",'c0'],
   ['yuv420p',16,16,"lutyuv=y='st(1e10,val);ld(9)'",null],['rgb24',7,5,"lutrgb=g='st(3e9,val/2);ld(9)+bitand(1e30,7)':b='gcd(1e19,4)'",null],['gray',16,16,"lut=c0='st(1e12,val);random(9)*255'",null]];
  for(const [format,width,height,description,byte]of rows){
   const ramp=format==='gray'?Uint8Array.from({length:256},(_,i)=>i):pattern(format,width,height,2,width),file=join(root,'input.raw');writeFileSync(file,ramp);
   const label=`${format}/${description}`,expected=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-']);
   expect(expected.status,label+expected.stderr.toString()).toBe(0);if(byte)expect(expected.stdout.toString('hex'),label).toBe(byte.repeat(256));
   const frames=decoded(ramp,format,width,height),plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic});
   expect(Buffer.concat(frames.flatMap(frame=>plan.apply(frame,{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes}).planes)),label).toEqual(expected.stdout);
   const graph=compileVideoFilterGraph(`[0:v]${description}[o]`).plan({format,width,height},[null],{arithmetic});
   expect(Buffer.concat(frames.flatMap(frame=>graph.apply(frame,budget)[0]!.planes)),label+' graph').toEqual(expected.stdout);
   const replay=createReplayVideoExecution(`[0:v]${description}[o]`,[{geometry:{format,width,height},timeBase:{num:1n,den:25n},async *open(){yield* frames;}}],[null],{...budget,maxSourceTraversals:4},{arithmetic}),chunks:Uint8Array[]=[];
   try{for await(const frame of replay.outputs[0]!.frames)chunks.push(...frame.planes);}finally{await replay.close();}
   expect(Buffer.concat(chunks),label+' stream').toEqual(expected.stdout);
   for(const path of cliPaths){
    const cli=native(['-y',...argv(path,format,width,height,description,'rawvideo',file,'-')]);expect(cli.status,label+cli.stderr.toString()).toBe(0);
    const backend=path==='actor'?timedReference('producer'):path==='activation'?timedReference('activation'):path==='timed'?timedReference('pull'):media();
    const sink=collectingOutput(),result=await frontend(ramp,backend,()=>sink.output).exec(['-y',...argv(path,format,width,height,description,'rawvideo','/in','/out')]);
    expect(result.exitCode,`${path} ${label}`+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),`${path} ${label}`).toEqual(cli.stdout);count++;
   }
  }
  expect(count).toBe(6*6);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native libm at one-ulp resolution for log, sqrt, pow, hypot, dB and the gamma helpers, and pins the documented trig/exp limit',()=>{
 // ((X)*2^k) mod 256 turns one ulp of X into one output step. The glibc ports of log, hypot and the dB exp2 match the reference's libm
 // here; sin/cos/tan, the inverse and hyperbolic functions and exp use V8's stand-ins, which differ by an ulp on the listed entries
 // (docs/contributing/lut.md). An expression only diverges when such an ulp crosses a truncation boundary.
 const root=mkdtempSync(join(tmpdir(),'edge-lut-libm-'));
 try{
  const ramp=Uint8Array.from({length:256},(_,i)=>i),file=join(root,'ramp.raw');writeFileSync(file,ramp);const frames=decoded(ramp,'gray',16,16);
  const rows:readonly [string,number,readonly number[]][]=[['log(val+1)',50,[]],['sqrt(val)',49,[]],['pow(val/255,2.2)',52,[]],['hypot(val,7)',45,[]],['1.7dB+val',51,[]],['-13.3dB*val',55,[]],
   ['gammaval(0.45)',45,[]],['gammaval(2.2)',45,[]],['gammaval709(0.45)',45,[]],['sin(val/40)',52,[96,99,110]],['cos(val)',52,[6,20,57,131,183,227]]];
  for(const [x,k,differing]of rows){
   const description=`lut=c0='((${x})*2^${k}-256*trunc((${x})*2^${k}/256))'`,expected=native(['-f','rawvideo','-pixel_format','gray','-s','16x16','-i',file,'-vf',description,'-f','rawvideo','-']);
   expect(expected.status,description+expected.stderr.toString()).toBe(0);
   const plan=compileVideoFilterChain(description).plan('gray',16,16,{arithmetic:referencePixelArithmetic()}),output=plan.apply(frames[0]!,{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes}).planes[0]!;
   expect(Array.from({length:256},(_,i)=>i).filter(i=>output[i]!==expected.stdout[i]),description).toEqual(differing);
  }
  // Ordinary use is unaffected: sin(val/40)*127+128 is covered byte-exactly by the table tests above.
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
