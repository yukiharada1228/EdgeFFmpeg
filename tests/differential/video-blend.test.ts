import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {blendHostCosf,blendModes,compileMultiInputVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';
// blend and tblend (packages/avfilter/src/video-ops/blend.ts, video-blend.ts, video-tblend.ts) against the pinned Native build.
// vf_blend slices rows only and every row of a plane has the same width, so the thread count changes no byte; every Native
// run still pins one filtergraph thread to keep the runs reproducible.
const ffmpeg=resolve('.build/reference/ffmpeg'),threads=['-filter_threads','1','-filter_complex_threads','1'];
const host=process.platform==='darwin'&&process.arch==='arm64';
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes: 0, 255 and the 128 boundaries in every plane. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:i%10===4?128:(i*37+salt*13)&255;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
const media=()=>createMediaBackend({pixelArithmetic:'scalar'});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'darwin-arm64',maxEvents:256,scheduler}});
/** A Native lavfi source rendered to rawvideo. */
const lavfi=(root:string,name:string,source:string,format:string)=>{const file=join(root,name);execFileSync(ffmpeg,['-y','-v','error','-f','lavfi','-i',source,'-pix_fmt',format,'-f','rawvideo',file]);return new Uint8Array(readFileSync(file));};
const frameHashes=(raw:Uint8Array,frameBytes:number)=>Array.from({length:raw.length/frameBytes},(_,index)=>createHash('md5').update(raw.subarray(index*frameBytes,(index+1)*frameBytes)).digest('hex'));
const nativeHashes=(text:string)=>text.split('\n').filter(line=>/^\d+,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
/** rawvideo frame bytes, including the formats without frame storage here (their inputs are only refused). */
const frameBytes=(format:string,width:number,height:number)=>format.startsWith('yuvj')?pixelLayout(format.replace('yuvj','yuv'),width,height).bytes:format==='gray16le'?2*width*height:format==='yuv420p10le'?2*pixelLayout('yuv420p',width,height).bytes:['yuva444p','gbrap'].includes(format)?4*width*height:pixelLayout(format,width,height).bytes;
const messages=(diagnostics:readonly {readonly message:string}[])=>diagnostics.map(entry=>entry.message).join('\n');
interface Input {readonly format:string;readonly width:number;readonly height:number;readonly rate:number;readonly data:Uint8Array}
const rawArgs=(input:Input,path:string)=>['-f','rawvideo','-pixel_format',input.format,'-video_size',`${input.width}x${input.height}`,'-framerate',String(input.rate),'-i',path];
const frames=(input:Input)=>{const bytes=frameBytes(input.format,input.width,input.height);return Array.from({length:input.data.length/bytes},(_,n)=>decodeRawVideo({streamIndex:0,data:input.data.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:BigInt(input.rate)},flags:1},{pixelFormat:input.format,width:input.width,height:input.height},{maxFrameBytes:1<<20}));};
const raw=(format:string,width:number,height:number,count:number,salt:number,rate=25):Input=>({format,width,height,rate,data:pattern(frameBytes(format,width,height)*count,salt)});
const graphRun=(top:Input,bottom:Input,filter:string)=>{
 const description=`[0:v][1:v]${filter}[out]`,plan=compileMultiInputVideoFilterGraph(description).plan([top,bottom].map(input=>({format:input.format,width:input.width,height:input.height})),[null],{arithmetic:'scalar'});
 const a=frames(top),b=frames(bottom);return a.map((frame,index)=>plan.applyBatch([frame,b[index]!],{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes,maxResidentBytes:1<<24})[0]!);
};
const nativeRaw=(root:string,top:Input,bottom:Input,filter:string,extra:readonly string[]=[])=>{writeFileSync(join(root,'top.raw'),top.data);writeFileSync(join(root,'bottom.raw'),bottom.data);return execFileSync(ffmpeg,['-v','error',...threads,...rawArgs(top,join(root,'top.raw')),...rawArgs(bottom,join(root,'bottom.raw')),'-filter_complex',`[0:v][1:v]${filter}[out]`,'-map','[out]',...extra,'-f','rawvideo','-'],{maxBuffer:1<<26});};
const planes=(outputs:readonly VideoFrameData[])=>Buffer.concat(outputs.flatMap(frame=>{const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);return layout.planes.flatMap((plane,index)=>Array.from({length:plane.height},(_,row)=>frame.planes[index]!.subarray(row*frame.linesizes[index]!,row*frame.linesizes[index]!+plane.rowBytes)));}));

it.skipIf(!host)('records the host libm cosf the reference build calls for interpolate',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-cosf-'));
 try{
  writeFileSync(join(root,'probe.c'),'#include <math.h>\n#include <stdio.h>\nint main(int argc,char**argv){FILE*o=fopen(argv[1],"wb");for(volatile int a=0;a<256;a++){float c=cosf(a*M_PI/255);fwrite(&c,4,1,o);}fclose(o);return 0;}\n');
  const built=spawnSync('cc',['-O1','-ffp-contract=off','-o',join(root,'probe'),join(root,'probe.c')],{encoding:'utf8'});expect(built.status,built.stderr).toBe(0);
  const run=spawnSync(join(root,'probe'),[join(root,'out.bin')],{encoding:'utf8'});expect(run.status,run.stderr).toBe(0);
  const bytes=readFileSync(join(root,'out.bin'));expect(bytes.length).toBe(1024);
  expect([...new Uint32Array(blendHostCosf.buffer)]).toEqual(Array.from({length:256},(_,index)=>bytes.readUInt32LE(index*4)));
  // The host cosf is not correctly rounded: A=138 is one ulp from the binary64 cosine rounded to float32.
  expect(blendHostCosf[138]).not.toBe(Math.fround(Math.cos(Math.fround(138*Math.PI/255))));
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);

it('matches native blend for every mode and every top/bottom byte pair at several opacities through the graph path',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-pairs-'));let count=0;
 try{
  // 256x256: top = x and bottom = y give every pair in the 16-pixel vector loop; 19 and 7 columns reach the 4-pixel and scalar tails.
  const grids:Input[]=[[256,256],[19,256],[7,256]].map(([width,height])=>{const data=new Uint8Array(width!*height!);for(let y=0;y<height!;y++)for(let x=0;x<width!;x++)data[y*width!+x]=width===256?x:(x+y*7)&255;return {format:'gray',width:width!,height:height!,rate:25,data};});
  const bottoms:Input[]=grids.map(grid=>{const data=new Uint8Array(grid.data.length);for(let y=0;y<grid.height;y++)for(let x=0;x<grid.width;x++)data[y*grid.width+x]=grid.width===256?y:(y+x*13)&255;return {...grid,data};});
  for(const [index,top]of grids.entries())for(const mode of blendModes)for(const opacity of index?['1','0.3']:['1','0.5','0.77','0.001','1e-9','0.999']){
   const filter=`blend=all_mode=${mode}:all_opacity=${opacity}`;
   expect(planes(graphRun(top,bottoms[index]!,filter)),`${top.width}/${filter}`).toEqual(nativeRaw(root,top,bottoms[index]!,filter));count++;
  }
  expect(count).toBe(blendModes.length*10);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('matches native blend through the graph path for every storage format, component option and spelling',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-graph-'));let count=0;
 try{
  // Sizes give chroma planes with and without a 16-pixel vector part; rgb24 negotiates gbrp, gray beside yuv420p converts to yuv420p.
  const pairs:readonly (readonly [Input,Input])[]=[
   [raw('yuv420p',40,6,3,1),raw('yuv420p',40,6,3,2)],[raw('yuv422p',11,5,3,3),raw('yuv422p',11,5,3,4)],[raw('yuv444p',21,3,3,5),raw('yuv444p',21,3,3,6)],
   [raw('yuva420p',9,7,3,7),raw('yuva420p',9,7,3,8)],[raw('gray',37,3,3,9),raw('gray',37,3,3,10)],[raw('rgb24',19,4,3,11),raw('rgb24',19,4,3,12)],
   [raw('gbrp',16,2,3,13),raw('gbrp',16,2,3,14)],[raw('yuv420p',10,4,3,15),raw('yuv420p',10,4,3,16)],[raw('yuv420p',18,4,3,17),raw('gray',18,4,3,18)],
  ];
  const filters=['blend','blend=addition','blend=addition:multiply:screen:bleach','blend=c0_mode=bleach:c1_mode=stain:c2_mode=interpolate:c3_mode=glow:c0_opacity=0.3:c2_opacity=0.9',
   'blend=all_mode=normal:all_opacity=0.25','blend=c0_mode=normal:c0_opacity=0:c1_mode=normal:c1_opacity=0.6','blend=all_mode=difference:all_opacity=0','blend=all_mode=1+2',
   'blend=all_mode=grainmerge:c0_mode=burn','blend=c1_mode=vividlight:all_opacity=0.7:c1_opacity=0.2','blend=all_mode=addition128:c3_mode=xor','blend=all_mode=difference128',
   'blend=all_mode=bleach','blend=all_mode=bleach:all_opacity=0.6','blend=all_mode=stain','blend=all_mode=interpolate','blend=all_mode=hardoverlay','blend=all_mode=softdifference',
   'blend=all_mode=multiply128','blend=all_mode=geometric','blend=all_mode=harmonic','blend=all_mode=heat:c2_mode=freeze','blend=c0_mode=2.5:all_mode=-1','blend=all_opacity=0.5:all_mode=phoenix'];
  for(const [top,bottom]of pairs)for(const filter of filters){
   const label=`${top.format}/${bottom.format}/${filter}`;
   expect(planes(graphRun(top,bottom,filter)),label).toEqual(nativeRaw(root,top,bottom,filter));count++;
  }
  expect(count).toBe(pairs.length*filters.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('matches native blend timing and pixels on the stream path with eof_action, shortest and repeatlast',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-stream-'));let count=0;
 try{
  // The output takes top's clock wherever the framesync time base is top's: equal rates, a bottom time base that is a
  // multiple of top's (top 50, bottom 25), and any rates once the bottom leaves synchronization (repeatlast=0, eof_action=pass).
  const scenarios:readonly (readonly [Input,Input,readonly string[]])[]=[
   [raw('yuv420p',8,6,5,31,25),raw('yuv420p',8,6,3,32,25),['','eof_action=repeat','eof_action=endall','eof_action=pass','shortest=1','repeatlast=0','repeatlast=0:shortest=1']],
   [raw('gray',9,5,3,33,25),raw('gray',9,5,6,34,25),['','eof_action=endall','eof_action=pass','shortest=1','repeatlast=0']],
   [raw('yuv444p',7,5,6,35,50),raw('yuv444p',7,5,3,36,25),['','eof_action=endall','eof_action=pass','shortest=1']],
   [raw('rgb24',6,4,6,37,25),raw('rgb24',6,4,3,38,10),['repeatlast=0','eof_action=pass','eof_action=pass:shortest=1']],
   [raw('yuva420p',6,6,4,39,30),raw('yuva420p',6,6,9,40,12),['repeatlast=0','eof_action=pass']],
  ];
  for(const [top,bottom,options]of scenarios){writeFileSync(join(root,'top.raw'),top.data);writeFileSync(join(root,'bottom.raw'),bottom.data);
   const source=(input:Input):ReplayVideoSource=>({geometry:{format:input.format,width:input.width,height:input.height},timeBase:{num:1n,den:BigInt(input.rate)},open(signal){const list=frames(input);return {async *[Symbol.asyncIterator](){for(const frame of list){signal.throwIfAborted();yield frame;}}};}});
   for(const option of options){
    const filter=`blend=all_mode=average:c0_mode=bleach${option?':'+option:''}`,description=`[0:v][1:v]${filter}[out]`,label=`${top.format}@${top.rate}/${bottom.rate}/${filter}`;
    const execution=createReplayVideoExecution(description,[source(top),source(bottom)],[null],{maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<24,maxSourceTraversals:4},{arithmetic:'scalar'}),outputs:VideoFrameData[]=[];
    try{for await(const frame of execution.outputs[0]!.frames)outputs.push(frame);}finally{await execution.close();}
    const native=execFileSync(ffmpeg,['-v','error',...threads,...rawArgs(top,join(root,'top.raw')),...rawArgs(bottom,join(root,'bottom.raw')),'-filter_complex',description,'-map','[out]','-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-f','framecrc','-']).toString();
    const stamps=native.split('\n').filter(line=>/^\d+,/.test(line)).map(line=>BigInt(line.split(',')[1]!.trim()));
    expect(execution.outputs[0]!.timeBase,label).toEqual({num:1n,den:BigInt(top.rate)});expect(native,label).toContain(`#tb 0: 1/${top.rate}`);
    expect(outputs.map(frame=>frame.pts!.value),label).toEqual(stamps);expect(planes(outputs),label).toEqual(nativeRaw(root,top,bottom,filter,['-fps_mode','passthrough']));count++;
   }
  }
  expect(count).toBe(21);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('matches native blend of testsrc, color and rawvideo inputs in framecrc, framemd5 and rawvideo on the media CLI',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-cli-'));let count=0;
 try{
  const inputs:Readonly<Record<string,Input>>={
   testsrc:{format:'rgb24',width:32,height:24,rate:25,data:lavfi(root,'testsrc.raw','testsrc=size=32x24:rate=25:duration=0.24','rgb24')},
   color:{format:'rgb24',width:32,height:24,rate:25,data:lavfi(root,'color.raw','color=c=0x3080c0:size=32x24:rate=25:duration=0.16','rgb24')},
   odd:{format:'yuv420p',width:17,height:13,rate:25,data:lavfi(root,'odd.raw','testsrc=size=17x13:rate=25:duration=0.2','yuv420p')},
   oddcolor:{format:'yuv420p',width:17,height:13,rate:25,data:lavfi(root,'oddcolor.raw','color=c=orange:size=17x13:rate=25:duration=0.28','yuv420p')},
   gray:{format:'gray',width:20,height:10,rate:25,data:lavfi(root,'gray.raw','testsrc=size=20x10:rate=25:duration=0.2','gray')},
   raw:raw('gray',20,10,4,51,25),
  };
  const files=new Map(Object.entries(inputs).map(([name,input])=>['/'+name,input.data]));for(const [name,input]of Object.entries(inputs))writeFileSync(join(root,name+'.in'),input.data);
  const cases:readonly (readonly [string,string,string])[]=[
   ['testsrc','color','blend=all_mode=multiply'],['testsrc','color','blend=all_mode=screen:all_opacity=0.5'],['color','testsrc','blend=c0_mode=difference:c1_mode=overlay:c2_mode=bleach'],
   ['testsrc','color','blend=all_mode=interpolate:eof_action=endall'],['odd','oddcolor','blend=all_mode=softlight'],['oddcolor','odd','blend=all_mode=vividlight:shortest=1'],
   ['odd','oddcolor','blend=all_mode=normal:all_opacity=0.3:repeatlast=0'],['gray','raw','blend=all_mode=stain'],['raw','gray','blend=all_mode=average:eof_action=pass'],
  ];
  for(const [first,second,filter]of cases){
   const a=inputs[first]!,b=inputs[second]!,before=[...rawArgs(a,'A'),...rawArgs(b,'B'),'-filter_complex',`[0:v][1:v]${filter}[out]`,'-map','[out]','-bitexact'],label=`${first}/${second}/${filter}`;
   const native=(format:string,mode?:string)=>execFileSync(ffmpeg,['-v','error',...threads,...before.map(value=>value==='A'?join(root,first+'.in'):value==='B'?join(root,second+'.in'):value),...(mode?['-fps_mode',mode]:[]),'-f',format,'-']);
   const edge=async(format:string,mode?:string)=>{const sink=collectingOutput(),result=await frontend(files,media(),()=>sink.output).exec([...before.map(value=>value==='A'?'/'+first:value==='B'?'/'+second:value),...(mode?['-fps_mode',mode]:[]),'-f',format,'/out']);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(sink.committed,label).toBe(true);return Buffer.from(sink.bytes());};
   const framecrc=native('framecrc');expect(await edge('framecrc'),label).toEqual(framecrc);
   expect(await edge('rawvideo'),label).toEqual(native('rawvideo'));
   const hashes=nativeHashes(native('framemd5','passthrough').toString());expect(hashes.length,label).toBeGreaterThan(0);expect(frameHashes(await edge('rawvideo','passthrough'),Number(framecrc.toString().split('\n').find(line=>/^\d+,/.test(line))!.split(',')[4])),label).toEqual(hashes);count++;
  }
  expect(count).toBe(cases.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('matches native blend and tblend through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-timed-'));let count=0;
 try{
  const testsrc:Input={format:'yuv420p',width:16,height:12,rate:25,data:lavfi(root,'t.raw','testsrc=size=16x12:rate=25:duration=0.24','yuv420p')};
  const joins:readonly (readonly [Input,Input,string])[]=[
   [raw('yuv420p',8,6,5,61,25),raw('yuv420p',8,6,3,62,25),'blend=all_mode=difference'],
   [raw('yuv420p',8,6,3,63,25),raw('yuv420p',8,6,6,64,25),'blend=all_mode=multiply:eof_action=endall'],
   [raw('rgb24',9,7,6,65,25),raw('rgb24',9,7,3,66,10),'blend=all_mode=lighten:eof_action=pass'],
   [raw('yuv444p',7,5,6,67,50),raw('yuv444p',7,5,4,68,25),'blend=all_mode=bleach:shortest=1'],
   [raw('gray',20,4,4,69,30),raw('gray',20,4,2,70,12),'blend=all_mode=glow:repeatlast=0'],
   [testsrc,raw('yuv420p',16,12,4,71,25),'blend=c0_mode=interpolate:c1_mode=xor:all_opacity=0.4'],
  ];
  for(const [top,bottom,filter]of joins){const files=new Map([['/top',top.data],['/bottom',bottom.data]]);writeFileSync(join(root,'top.raw'),top.data);writeFileSync(join(root,'bottom.raw'),bottom.data);
   for(const graph of [`[0:v][1:v]${filter}[out]`,`[0:v]hflip[m];[1:v]vflip[o];[m][o]${filter},split[x][y];[x]null[out];[y]nullsink`])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const label=`${top.format}/${graph}/${format}/${scheduler}`,after=['-filter_complex',graph,'-map','[out]','-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...threads,...rawArgs(top,join(root,'top.raw')),...rawArgs(bottom,join(root,'bottom.raw')),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...rawArgs(top,'/top'),...rawArgs(bottom,'/bottom'),...after,'/out']);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  // tblend: every frame after the first over its predecessor, with the chain's own clock, beside other timed operators.
  const chains=['tblend','tblend=all_mode=difference','tblend=all_mode=average:c0_mode=bleach','tblend=c0_mode=interpolate:c1_opacity=0.5:c2_mode=phoenix','tblend=all_mode=normal:all_opacity=0.5',
   'tblend=all_mode=stain,tblend=all_mode=glow','setpts=2*PTS,tblend=all_mode=screen','tblend=all_mode=multiply,fps=10','trim=start_frame=1,tblend=all_mode=exclusion','format=gbrp,tblend=all_mode=hardmix','hflip,tblend=all_mode=subtract,vflip'];
  const sources:readonly Input[]=[testsrc,raw('gray',19,3,5,72,10),raw('yuva420p',9,7,4,73,25),raw('rgb24',6,4,1,74,25),{...raw('yuv444p',5,3,1,75,25),data:new Uint8Array(0)}];
  for(const [index,chain]of chains.entries()){const source=sources[index%sources.length]!,files=new Map([['/in',source.data]]);writeFileSync(join(root,'in.raw'),source.data);
   for(const complex of [false,true])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain],after=[...filter,'-c:v','rawvideo','-bitexact','-f',format],label=`${source.format}/${chain}/${complex}/${format}/${scheduler}`;
    rmSync(join(root,'native.out'),{force:true});
    const run=spawnSync(ffmpeg,['-v','error','-y',...threads,...rawArgs(source,join(root,'in.raw')),...after,join(root,'native.out')]);expect(run.status,label+run.stderr).toBe(0);
    const expected=existsSync(join(root,'native.out'))?readFileSync(join(root,'native.out')):Buffer.alloc(0),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...rawArgs(source,'/in'),...after,'/out']);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(expected);count++;
   }
  }
  expect(count).toBe(joins.length*8+chains.length*8);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('negotiates the formats native negotiates for blend and tblend from every executable input, or refuses them by name',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-negotiation-'));const seen=new Set<string>();let count=0;
 try{
  for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp','gray16le','yuv420p10le','yuva444p','gbrap']){
   writeFileSync(join(root,'in.raw'),new Uint8Array(frameBytes(format,4,4)*2));
   const shown=(vf:string,complex:boolean)=>{const run=spawnSync(ffmpeg,['-hide_banner',...threads,'-f','rawvideo','-pixel_format',format,'-video_size','4x4','-i',join(root,'in.raw'),...(complex?['-f','rawvideo','-pixel_format',format,'-video_size','4x4','-i',join(root,'in.raw'),'-filter_complex',`[0:v][1:v]${vf},showinfo`]:['-vf',`${vf},showinfo`]),'-f','null','-'],{encoding:'utf8'});return /fmt:([a-z0-9]+)/.exec(run.stderr)?.[1];};
   const picked=shown('blend',true),temporal=shown('tblend',false);expect(picked,format).toBeDefined();expect(temporal,format).toBe(picked);
   let actual:string;try{const plan=compileMultiInputVideoFilterGraph('[0:v][1:v]blend[out]').plan([{format,width:4,height:4},{format,width:4,height:4}],[null]);actual=plan.negotiated.nodes.find(node=>node.name==='blend')!.inputs[0]!.format;}catch(error){actual='refused '+(error as Error).message;}
   const storable=['yuv420p','yuv422p','yuv444p','yuva420p','gray','gbrp'].includes(picked!);
   if(storable)expect(actual,format).toBe(picked);else expect(actual,format).toMatch(new RegExp(`refused .*(${picked}.*not implemented|Unsupported video pixel format: ${picked})`));
   seen.add(`${format}>${storable?'':'refused '}${picked}`);
   // tblend reaches the negotiation on the timed backend only; refusals open no output.
   let opened=0;const sink=collectingOutput(),result=await frontend(new Map([['/in',new Uint8Array(frameBytes(format,4,4)*2)]]),timed('pull'),()=>{opened++;return sink.output;}).exec(['-y','-f','rawvideo','-pixel_format',format,'-video_size','4x4','-i','/in','-vf','tblend','-c:v','rawvideo','-f','rawvideo','/out']);
   if(storable)expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);else{expect(result.exitCode,format).not.toBe(0);expect(opened,format).toBe(0);expect(messages(result.diagnostics),format).toMatch(/not implemented|Unsupported video pixel format/);}
   count++;
  }
  expect(count).toBe(18);
  expect([...seen].sort()).toEqual(['abgr>refused gbrap','argb>refused gbrap','bgr24>gbrp','bgra>refused gbrap','gbrap>refused gbrap','gbrp>gbrp','gray16le>refused gray16le','gray>gray','nv12>yuv420p','nv21>yuv420p','rgb24>gbrp','rgba>refused gbrap','yuv420p10le>refused yuv420p10le','yuv420p>yuv420p','yuv422p>yuv422p','yuv444p>yuv444p','yuva420p>yuva420p','yuva444p>refused yuva444p']);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('refuses unsupported blend and tblend options, formats and clocks before opening any output on every path, and fails like native on option errors',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-blend-reject-'));let count=0;
 try{
  const even=raw('yuv420p',8,6,2,81),bottom=raw('yuv420p',8,6,2,82),slow=raw('yuv420p',8,6,2,83,10),small=raw('yuv420p',4,4,2,84),deep=raw('gray16le',8,6,2,85),alpha=raw('rgba',8,6,2,86);
  const inputs:Readonly<Record<string,Input>>={even,bottom,slow,small,deep,alpha};
  const files=new Map(Object.entries(inputs).map(([name,input])=>['/'+name,input.data]));for(const [name,input]of Object.entries(inputs))writeFileSync(join(root,name+'.raw'),input.data);
  // [filter, top, bottom, Native status (0 when Native accepts and this implementation refuses), diagnostic pattern]
  const cases:readonly (readonly [string,string,string,number,RegExp])[]=[
   ['blend=c0_mode=foo','even','bottom',234,/Unable to parse "c0_mode" option value "foo"/],['blend=all_mode=40','even','bottom',222,/'all_mode' to filter 'blend': Result too large/],
   ['blend=all_mode=-2','even','bottom',222,/Result too large/],['blend=c2_opacity=2','even','bottom',222,/'c2_opacity' to filter 'blend': Result too large/],
   ['blend=all_opacity=0/0','even','bottom',234,/Unable to parse "all_opacity"/],['blend=c0_opacity=abc','even','bottom',234,/Unable to parse "c0_opacity"/],
   ['blend=foo=1','even','bottom',8,/Option not found/],['blend=eof_action=foo','even','bottom',234,/eof_action/],['blend=eof_action=3','even','bottom',222,/'eof_action'.*Result too large/],
   ['blend=shortest=2','even','bottom',234,/shortest/],['blend=ts_sync_mode=2','even','bottom',222,/'ts_sync_mode'.*Result too large/],
   ['blend','even','small',234,/do not match the corresponding second input link bottom parameters/],
   ['blend=c0_expr=A','even','bottom',0,/expressions \(c0_expr\)/],['blend=all_expr=A*B/255','even','bottom',0,/expressions \(all_expr\)/],['blend=all_mode=addition:c3_expr=B','even','bottom',0,/c3_expr/],
   ['blend=enable=gte(t\\,0)','even','bottom',0,/timeline/],['blend=ts_sync_mode=nearest','even','bottom',0,/ts_sync_mode/],['blend=threads=2','even','bottom',0,/generic option threads/],
   ['blend','deep','deep',0,/Unsupported video pixel format: gray16le|negotiates gray16le, which is not implemented/],['blend=all_mode=average','alpha','alpha',0,/gbrap.*not implemented/],
   // A bottom time base that is not a multiple of top's makes Native's output time base the framesync gcd (1/50 here).
   ['blend','slow','even',0,/time base/],['blend=all_mode=screen','even','slow',0,/time base/],
  ];
  for(const [filter,first,second,status,pattern]of cases)for(const [path,backend]of [['stream',media()],['actor',timed('producer')],['timed',timed('pull')]] as const){
   const a=inputs[first]!,b=inputs[second]!,after=['-filter_complex',`[0:v][1:v]${filter}[out]`,'-map','[out]',...(path==='stream'?[]:['-fps_mode','passthrough','-c:v','rawvideo']),'-f','framecrc'],label=`${filter}/${first}/${second}/${path}`;
   if(path==='stream'){rmSync(join(root,'native.out'),{force:true});const native=spawnSync(ffmpeg,['-y','-v','error',...threads,...rawArgs(a,join(root,first+'.raw')),...rawArgs(b,join(root,second+'.raw')),...after,join(root,'native.out')]);expect(native.status,label).toBe(status);if(status)expect(existsSync(join(root,'native.out'))?readFileSync(join(root,'native.out')).length:0,label).toBe(0);}
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(a,'/'+first),...rawArgs(b,'/'+second),...after,'/out']);
   expect(result.exitCode,label+JSON.stringify(result.diagnostics)).not.toBe(0);if(status&&path!=='stream')expect(result.exitCode,label).toBe(status);expect(opened,label).toBe(0);expect(messages(result.diagnostics),label).toMatch(pattern);count++;
  }
  // Native's framesync time base for 10 and 25 fps inputs is 1/50, not top's.
  const gcd=execFileSync(ffmpeg,['-v','error',...threads,...rawArgs(slow,join(root,'slow.raw')),...rawArgs(even,join(root,'even.raw')),'-filter_complex','[0:v][1:v]blend[out]','-map','[out]','-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-f','framecrc','-']).toString();
  expect(gcd).toContain('#tb 0: 1/50');count++;
  // tblend options and formats on the timed backend; the media backend refuses the chain-only operator.
  const chains:readonly (readonly [string,string,number,RegExp])[]=[
   ['tblend=c0_mode=foo','even',234,/Unable to parse "c0_mode"/],['tblend=all_opacity=-1','even',222,/'all_opacity' to filter 'tblend': Result too large/],['tblend=eof_action=pass','even',8,/'eof_action' to filter 'tblend': Option not found/],
   ['tblend=shortest=1','even',8,/Option not found/],['tblend=all_expr=A','even',0,/all_expr/],['tblend=enable=1','even',0,/timeline/],['tblend','deep',0,/gray16le/],['tblend','alpha',0,/gbrap.*not implemented/],
  ];
  for(const [chain,name,status,pattern]of chains){
   const input=inputs[name]!,after=['-vf',chain,'-c:v','rawvideo','-f','framecrc'];rmSync(join(root,'native.out'),{force:true});
   const native=spawnSync(ffmpeg,['-y','-v','error',...threads,...rawArgs(input,join(root,name+'.raw')),...after,join(root,'native.out')]);expect(native.status,chain).toBe(status);
   for(const [path,backend]of [['media',media()],['actor',timed('producer')],['timed',timed('pull')]] as const){
    let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(input,'/'+name),...after,'/out']);
    expect(result.exitCode,`${chain}/${path}`).not.toBe(0);expect(opened,`${chain}/${path}`).toBe(0);
    if(path!=='media'){if(status)expect(result.exitCode,`${chain}/${path}`).toBe(status);expect(messages(result.diagnostics),`${chain}/${path}`).toMatch(pattern);}
    count++;
   }
  }
  // The graph and replay APIs refuse the same configurations at plan time.
  for(const [filter,shapes,rates]of [['blend=c0_expr=A',[even,bottom],[25n,25n]],['blend',[deep,deep],[25n,25n]],['blend',[slow,even],[10n,25n]]] as const){
   const geometry=shapes.map(input=>({format:input.format,width:input.width,height:input.height}));
   if(rates[0]===rates[1])expect(()=>compileMultiInputVideoFilterGraph(`[0:v][1:v]${filter}[out]`).plan(geometry,[null]),filter).toThrow(/not implemented|Unsupported video pixel format/);
   expect(()=>createReplayVideoExecution(`[0:v][1:v]${filter}[out]`,geometry.map((shape,index)=>({geometry:shape,timeBase:{num:1n,den:rates[index]!},open:()=>{throw new Error('Unexpected open');}})),[null],{maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<24,maxSourceTraversals:4}),filter).toThrow(/not implemented|Unsupported video pixel format/);count++;
  }
  // A single-input chain cannot feed blend: Native fails on the unconnected bottom pad, the linear path refuses.
  const native=spawnSync(ffmpeg,['-y','-v','error',...rawArgs(even,join(root,'even.raw')),'-vf','blend','-f','framecrc',join(root,'linear.out')]);expect(native.status).not.toBe(0);
  let opened=0;const linear=await frontend(files,media(),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(even,'/even'),'-vf','blend','-f','framecrc','/out']);expect(linear.exitCode).not.toBe(0);expect(opened).toBe(0);count++;
  expect(count).toBe(cases.length*3+1+chains.length*3+3+1);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
