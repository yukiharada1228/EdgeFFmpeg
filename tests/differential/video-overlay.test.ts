import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileMultiInputVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
// Native runs vf_overlay's blend in slices on several threads; with a straight-alpha 4:2:0 main (yuva420p) one slice's
// chroma reads main alpha rows another slice's alpha_composite may already have written, so Native output depends on
// thread scheduling. Every Native run here pins one filtergraph thread, which is the deterministic single-slice result.
const ffmpeg=resolve('.build/reference/ffmpeg'),threads=['-filter_complex_threads','1'];
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes: every alpha value class (0, 255, between). */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:(i*37+salt*13)&255;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:20000}});
const media=(arithmetic:PixelArithmetic)=>createMediaBackend({pixelArithmetic:arithmetic});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:256,scheduler}});
/** A Native lavfi source rendered to rawvideo: testsrc/color/testsrc2 with a geq alpha ramp. */
const lavfi=(root:string,name:string,source:string,format:string)=>{const file=join(root,name);execFileSync(ffmpeg,['-y','-v','error','-f','lavfi','-i',source,'-pix_fmt',format,'-f','rawvideo',file]);return new Uint8Array(readFileSync(file));};
/** Per-frame MD5 of a rawvideo stream, compared with the hash column of Native framemd5. */
const frameHashes=(raw:Uint8Array,frameBytes:number)=>Array.from({length:raw.length/frameBytes},(_,index)=>createHash('md5').update(raw.subarray(index*frameBytes,(index+1)*frameBytes)).digest('hex'));
const nativeHashes=(text:string)=>text.split('\n').filter(line=>/^\d+,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
interface Input {readonly format:string;readonly width:number;readonly height:number;readonly rate:number;readonly data:Uint8Array}
const rawArgs=(input:Input,path:string)=>['-f','rawvideo','-pixel_format',input.format,'-video_size',`${input.width}x${input.height}`,'-framerate',String(input.rate),'-i',path];
const frames=(input:Input,count=input.data.length/pixelLayout(input.format,input.width,input.height).bytes)=>{const bytes=pixelLayout(input.format,input.width,input.height).bytes;return Array.from({length:count},(_,n)=>decodeRawVideo({streamIndex:0,data:input.data.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:BigInt(input.rate)},flags:1},{pixelFormat:input.format,width:input.width,height:input.height},{maxFrameBytes:1<<20}));};
const raw=(format:string,width:number,height:number,count:number,salt:number,rate=25):Input=>({format,width,height,rate,data:pattern(pixelLayout(format,width,height).bytes*count,salt)});

it('matches native overlay blending through the graph path for every implemented mode, main format and placement',()=>{
 const arithmetic=referencePixelArithmetic(),root=mkdtempSync(join(tmpdir(),'edge-overlay-graph-'));let count=0;
 try{
  const pairs:readonly (readonly [Input,Input])[]=[
   [raw('yuv420p',9,7,3,1),raw('yuva420p',5,3,3,2)],[raw('yuv420p',8,6,3,3),raw('yuva420p',4,4,3,4)],[raw('yuva420p',8,6,3,5),raw('yuva420p',5,3,3,6)],
   [raw('yuv444p',7,5,3,7),raw('rgba',4,3,3,8)],[raw('rgba',7,5,3,9),raw('rgba',4,3,3,10)],[raw('bgra',6,6,3,11),raw('argb',3,5,3,12)],
   [raw('rgb24',7,5,3,13),raw('abgr',5,4,3,14)],[raw('gbrp',6,4,3,15),raw('bgra',4,2,3,16)],[raw('nv12',8,6,3,17),raw('yuva420p',5,3,3,18)],
   [raw('nv21',8,6,3,19),raw('yuv420p',4,4,3,20)],[raw('gray',6,6,3,21),raw('rgb24',3,3,3,22)],
  ];
  const refused:string[]=[],filters=['overlay','overlay=2:1','overlay=-2:-1','overlay=x=W-w:y=H-h','overlay=x=(W-w)/2:y=(H-h)/2:eval=init','overlay=W:0','overlay=-w:0','overlay=3:1:format=rgb','overlay=1:3:format=auto','overlay=x=y+1:y=hsub*2:eval=init'];
  for(const [main,overlay]of pairs){writeFileSync(join(root,'main.raw'),main.data);writeFileSync(join(root,'overlay.raw'),overlay.data);
   for(const filter of filters)for(const scalar of [false,true]){
    const description=`[0:v][1:v]${filter}[out]`,label=`${main.format}/${overlay.format}/${filter}/${scalar}`,compiled=compileMultiInputVideoFilterGraph(description),shapes=[main,overlay].map(input=>({format:input.format,width:input.width,height:input.height}));
    // An odd 4:2:0 main negotiates yuva420p here; placements reaching its last chroma row or column with overlay rows or
    // columns to spare read main alpha padding in Native and are refused at plan time.
    let plan:ReturnType<typeof compiled.plan>;try{plan=compiled.plan(shapes,[null],{arithmetic:scalar?'scalar':arithmetic});}catch(error){expect((error as Error).message,label).toMatch(/reads main alpha padding/);refused.push(label);continue;}
    execFileSync(ffmpeg,['-y','-v','error',...threads,...(scalar?['-cpuflags','0']:[]),...rawArgs(main,join(root,'main.raw')),...rawArgs(overlay,join(root,'overlay.raw')),'-filter_complex',description,'-map','[out]','-f','rawvideo',join(root,'native.raw')]);
    const mainFrames=frames(main),overlayFrames=frames(overlay),outputs=mainFrames.map((frame,index)=>plan.applyBatch([frame,overlayFrames[index]!],{maxFrameBytes:1<<20,maxStateBytes:plan.stateBytes,maxResidentBytes:1<<24})[0]!);
    expect(Buffer.concat(outputs.flatMap(frame=>frame.planes)),label).toEqual(readFileSync(join(root,'native.raw')));
    expect(outputs.map(frame=>frame.pts?.value),label).toEqual([0n,1n,2n]);expect(outputs[0]!.width,label).toBe(main.width);count++;
   }
  }
  expect([...new Set(refused.map(label=>label.replace(/\/(true|false)$/,'')))]).toEqual(['yuv444p/rgba/overlay=W:0','yuv444p/rgba/overlay=x=y+1:y=hsub*2:eval=init','rgba/rgba/overlay=W:0','rgba/rgba/overlay=x=y+1:y=hsub*2:eval=init','rgb24/abgr/overlay=W:0','rgb24/abgr/overlay=x=y+1:y=hsub*2:eval=init']);
  expect(count+refused.length).toBe(pairs.length*filters.length*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('matches native overlay timing and pixels on the stream path through replay execution, with eof_action, shortest and repeatlast',async()=>{
 const arithmetic=referencePixelArithmetic(),root=mkdtempSync(join(tmpdir(),'edge-overlay-stream-'));let count=0;
 try{
  const scenarios:readonly (readonly [Input,Input])[]=[
   [raw('yuv420p',8,6,5,31,25),raw('yuva420p',4,4,3,32,25)],
   [raw('yuv420p',8,6,3,33,25),raw('rgba',4,4,7,34,25)],
   [raw('rgb24',9,7,6,35,25),raw('rgba',5,3,3,36,10)],
   [raw('yuv444p',7,5,4,37,10),raw('yuva420p',4,3,9,38,30)],
   [raw('rgba',6,4,5,39,30),raw('argb',3,3,2,40,12)],
  ];
  const filters=['overlay=1:1','overlay=1:1:eof_action=repeat','overlay=1:1:eof_action=endall','overlay=1:1:eof_action=pass','overlay=1:1:shortest=1','overlay=1:1:repeatlast=0','overlay=-1:2:format=rgb:repeatlast=0:shortest=1','overlay=2:0:format=auto:eof_action=pass'];
  for(const [main,overlay]of scenarios){writeFileSync(join(root,'main.raw'),main.data);writeFileSync(join(root,'overlay.raw'),overlay.data);
   const source=(input:Input):ReplayVideoSource=>({geometry:{format:input.format,width:input.width,height:input.height},timeBase:{num:1n,den:BigInt(input.rate)},open(signal){const list=frames(input);return {async *[Symbol.asyncIterator](){for(const frame of list){signal.throwIfAborted();yield frame;}}};}});
   for(const filter of filters){
    const description=`[0:v][1:v]${filter}[out]`,label=`${main.format}@${main.rate}/${overlay.format}@${overlay.rate}/${filter}`;
    const execution=createReplayVideoExecution(description,[source(main),source(overlay)],[null],{maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<24,maxSourceTraversals:4},{arithmetic}),outputs:VideoFrameData[]=[];
    try{for await(const frame of execution.outputs[0]!.frames)outputs.push(frame);}finally{await execution.close();}
    const native=execFileSync(ffmpeg,['-v','error',...threads,...rawArgs(main,join(root,'main.raw')),...rawArgs(overlay,join(root,'overlay.raw')),'-filter_complex',description,'-map','[out]','-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-f','framecrc','-']).toString();
    execFileSync(ffmpeg,['-y','-v','error',...threads,...rawArgs(main,join(root,'main.raw')),...rawArgs(overlay,join(root,'overlay.raw')),'-filter_complex',description,'-map','[out]','-fps_mode','passthrough','-f','rawvideo',join(root,'native.raw')]);
    const stamps=native.split('\n').filter(line=>/^\d+,/.test(line)).map(line=>BigInt(line.split(',')[1]!.trim()));
    expect(execution.outputs[0]!.timeBase,label).toEqual({num:1n,den:BigInt(main.rate)});
    expect(outputs.map(frame=>frame.pts!.value),label).toEqual(stamps);expect(Buffer.concat(outputs.flatMap(frame=>frame.planes)),label).toEqual(readFileSync(join(root,'native.raw')));count++;
   }
  }
  expect(count).toBe(scenarios.length*filters.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('matches native overlay of testsrc and color sources and a rawvideo input in framecrc, framemd5 and rawvideo on the media CLI',async()=>{
 const arithmetic=referencePixelArithmetic(),root=mkdtempSync(join(tmpdir(),'edge-overlay-cli-'));let count=0;
 try{
  const inputs:Readonly<Record<string,Input>>={
   testsrc:{format:'rgb24',width:32,height:24,rate:25,data:lavfi(root,'testsrc.raw','testsrc=size=32x24:rate=25:duration=0.24','rgb24')},
   odd:{format:'yuv420p',width:17,height:13,rate:25,data:lavfi(root,'odd.raw','testsrc=size=17x13:rate=25:duration=0.2','yuv420p')},
   color:{format:'rgba',width:9,height:7,rate:25,data:lavfi(root,'color.raw','color=c=0x3080c0@0.6:size=9x7:rate=25:duration=0.16,format=rgba','rgba')},
   ramp:{format:'rgba',width:11,height:9,rate:10,data:lavfi(root,'ramp.raw',"testsrc=size=11x9:rate=10:duration=0.5,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='mod(X*37+Y*53+N*11,256)'",'rgba')},
   yuva:{format:'yuva420p',width:8,height:6,rate:25,data:lavfi(root,'yuva.raw',"testsrc2=size=8x6:rate=25:duration=0.2,format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='mod(X*61+Y*29+N*7,256)'",'yuva420p')},
   raw:raw('yuv444p',10,8,4,51,25),
  };
  const files=new Map(Object.entries(inputs).map(([name,input])=>['/'+name,input.data]));for(const [name,input]of Object.entries(inputs))writeFileSync(join(root,name+'.in'),input.data);
  const cases:readonly (readonly [string,string,string])[]=[
   ['testsrc','color','overlay=10:5'],['testsrc','ramp','overlay=x=W-w-3:y=H-h-2'],['testsrc','yuva','overlay=-3:-2:format=rgb'],['testsrc','ramp','overlay=4:4:format=auto'],
   ['odd','color','overlay=9:7'],['odd','yuva','overlay=1:1:eof_action=pass'],['odd','ramp','overlay=2:3:shortest=1'],['raw','color','overlay=3:2:eof_action=endall'],
   ['raw','ramp','overlay=-4:1:repeatlast=0'],['color','raw','overlay=1:1'],['testsrc','raw','overlay=20:16:format=rgb'],['raw','testsrc','overlay=-5:-3'],
   ['testsrc','ramp','overlay=4:4:format=auto:alpha=straight'],['odd','yuva','overlay=x=W/3:y=H/4:alpha=straight:eval=frame'],
  ];
  for(const [first,second,filter]of cases)for(const scalar of [false,true]){
   const a=inputs[first]!,b=inputs[second]!,before=[...rawArgs(a,'A'),...rawArgs(b,'B'),'-filter_complex',`[0:v][1:v]${filter}[out]`,'-map','[out]','-bitexact'],label=`${first}/${second}/${filter}/${scalar}`;
   const native=(format:string,mode?:string)=>execFileSync(ffmpeg,['-v','error',...threads,...(scalar?['-cpuflags','0']:[]),...before.map(value=>value==='A'?join(root,first+'.in'):value==='B'?join(root,second+'.in'):value),...(mode?['-fps_mode',mode]:[]),'-f',format,'-']);
   const edge=async(format:string,mode?:string)=>{const sink=collectingOutput(),result=await frontend(files,media(scalar?'scalar':arithmetic),()=>sink.output).exec([...before.map(value=>value==='A'?'/'+first:value==='B'?'/'+second:value),...(mode?['-fps_mode',mode]:[]),'-f',format,'/out']);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(sink.committed,label).toBe(true);return Buffer.from(sink.bytes());};
   const framecrc=native('framecrc');expect(await edge('framecrc'),label).toEqual(framecrc);
   const rawvideo=await edge('rawvideo');expect(rawvideo,label).toEqual(native('rawvideo'));
   // framemd5 is a variable-rate muxer and rawvideo a constant-rate one: both run passthrough for the per-frame hashes.
   const hashes=nativeHashes(native('framemd5','passthrough').toString());expect(hashes.length,label).toBeGreaterThan(0);expect(frameHashes(await edge('rawvideo','passthrough'),Number(framecrc.toString().split('\n').find(line=>/^\d+,/.test(line))!.split(',')[4])),label).toEqual(hashes);count++;
  }
  expect(count).toBe(cases.length*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('matches native overlay through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-overlay-timed-'));let count=0;
 try{
  const scenarios:readonly (readonly [Input,Input,string])[]=[
   [raw('yuv420p',8,6,5,61,25),raw('yuva420p',4,4,3,62,25),'overlay=1:1'],
   [raw('yuv420p',8,6,3,63,25),raw('rgba',4,4,6,64,25),'overlay=2:2:eof_action=endall'],
   [raw('rgb24',9,7,6,65,25),raw('rgba',5,3,3,66,10),'overlay=-1:1:eof_action=pass'],
   [raw('yuv444p',7,5,4,67,10),raw('yuva420p',4,3,9,68,30),'overlay=x=W-w:y=0:shortest=1'],
   [raw('rgba',6,4,5,69,30),raw('argb',3,3,2,70,12),'overlay=1:1:format=rgb:repeatlast=0'],
   [raw('yuva420p',8,6,4,71,25),raw('yuva420p',3,3,4,72,25),'overlay=2:2:format=auto'],
   // eval=init evaluates x, y, x once at configuration, so randomi's PRNG state is fixed for the stream.
   [raw('yuv420p',8,6,4,73,25),raw('yuva420p',4,4,4,74,25),'overlay=x=randomi(0\\,0\\,6):y=1:eval=init'],
  ];
  for(const [main,overlay,filter]of scenarios){const files=new Map([['/main',main.data],['/overlay',overlay.data]]);writeFileSync(join(root,'main.raw'),main.data);writeFileSync(join(root,'overlay.raw'),overlay.data);
   for(const graph of [`[0:v][1:v]${filter}[out]`,`[0:v]hflip[m];[1:v]vflip[o];[m][o]${filter},split[x][y];[x]null[out];[y]nullsink`])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const label=`${main.format}/${overlay.format}/${graph}/${format}/${scheduler}`,after=['-filter_complex',graph,'-map','[out]','-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    const native=execFileSync(ffmpeg,['-v','error',...threads,...rawArgs(main,join(root,'main.raw')),...rawArgs(overlay,join(root,'overlay.raw')),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...rawArgs(main,'/main'),...rawArgs(overlay,'/overlay'),...after,'/out']);
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(scenarios.length*2*2*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('negotiates the main, overlay and output formats native negotiates for every mode and source pair',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-overlay-negotiation-'));let count=0;
 try{
  const sources=['yuv420p','yuv444p','yuva420p','nv12','gray','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'],modes=['','format=rgb','format=auto'],seen=new Set<string>();
  for(const main of sources)for(const overlay of ['yuv420p','yuva420p','rgba','rgb24','gbrp'])for(const mode of modes){
   for(const [format,name]of [[main,'m'],[overlay,'o']] as const)writeFileSync(join(root,name+'.raw'),new Uint8Array(pixelLayout(format,4,4).bytes));
   const filter=`overlay${mode?'='+mode:''}`,log=spawnSync(ffmpeg,['-v','verbose','-f','rawvideo','-pixel_format',main,'-s','4x4','-i',join(root,'m.raw'),'-f','rawvideo','-pixel_format',overlay,'-s','4x4','-i',join(root,'o.raw'),'-filter_complex',`[0:v][1:v]${filter}[out]`,'-map','[out]','-f','null','-']).stderr.toString();
   const match=/main w:4 h:4 fmt:(\S+) overlay w:4 h:4 fmt:(\S+)/.exec(log)!,label=`${main}/${overlay}/${mode}`;expect(match,label).not.toBeNull();
   let actual:readonly string[]|string;try{const plan=compileMultiInputVideoFilterGraph(`[0:v][1:v]${filter}[out]`).plan([{format:main,width:4,height:4},{format:overlay,width:4,height:4}],[null]);const node=plan.negotiated.nodes.find(node=>node.name==='overlay')!;actual=[node.inputs[0]!.format,node.inputs[1]!.format,node.outputs[0]!.format];}catch(error){actual=(error as Error).message;}
   const expected=[match[1]!,match[2]!,match[1]!];
   // Formats without frame storage here are refused before output.
   if(typeof actual==='string'){expect(actual,label).toMatch(/not implemented/);seen.add(`refused ${expected.join(',')}`);}
   else{expect(actual,label).toEqual(expected);seen.add(expected.join(','));}
   count++;
  }
  expect(count).toBe(12*5*3);
  expect([...seen].sort()).toEqual(['abgr,abgr,abgr','abgr,argb,abgr','abgr,rgba,abgr','argb,argb,argb','argb,rgba,argb','bgr24,argb,bgr24','bgr24,rgba,bgr24','bgra,argb,bgra','bgra,bgra,bgra','bgra,rgba,bgra','nv12,yuva420p,nv12','refused yuva444p,yuva444p,yuva444p','rgb24,argb,rgb24','rgb24,rgba,rgb24','rgba,argb,rgba','rgba,rgba,rgba','yuv420p,yuva420p,yuv420p','yuva420p,yuva420p,yuva420p']);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);

it('refuses unsupported overlay options, formats and placements before opening any output on every path, and fails like native on option errors',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-overlay-reject-'));let count=0;
 try{
  const main=raw('yuva420p',9,7,2,81),even=raw('yuv420p',8,6,2,82),overlay=raw('yuva420p',4,4,2,83),files=new Map([['/main',main.data],['/even',even.data],['/overlay',overlay.data]]);writeFileSync(join(root,'main.raw'),main.data);writeFileSync(join(root,'even.raw'),even.data);writeFileSync(join(root,'overlay.raw'),overlay.data);
  writeFileSync(join(root,'still.raw'),new Uint8Array(pixelLayout('yuv420p',8,6).bytes*6));writeFileSync(join(root,'still-overlay.raw'),new Uint8Array(pixelLayout('yuva420p',4,4).bytes*6));
  // [filter, main input, Native status (0 when Native accepts and this implementation refuses), diagnostic pattern]
  const cases:readonly (readonly [string,'main'|'even',number,RegExp])[]=[
   ['overlay=x=pos','even',234,/expression 'pos' for x/],['overlay=y=3+','even',234,/expression '3\+' for y/],['overlay=eof_action=foo','even',234,/eof_action/],
   ['overlay=format=yuv999','even',234,/format/],['overlay=shortest=2','even',234,/shortest/],['overlay=foo=1','even',8,/Option not found/],
   ['overlay=alpha=premultiplied','even',0,/premultiplied/],['overlay=format=yuv444','even',0,/format=yuv444/],['overlay=format=gbrp','even',0,/format=gbrp/],
   ['overlay=format=yuv422','even',0,/format=yuv422/],['overlay=format=yuv420p10','even',0,/format=yuv420p10/],['overlay=x=t*10','even',0,/reading t/],
   ['overlay=x=n:eval=init','even',0,/reading n/],['overlay=x=x+1','even',0,/eval=frame/],['overlay=x=st(0\\,ld(0)+1)','even',0,/stateful/],
   // randomi advances the AVExpr's PRNG state on every eval=frame evaluation, so Native moves the overlay each frame.
   ['overlay=x=randomi(0\\,0\\,6):y=0','even',0,/stateful/],['overlay=x=random(0)*6','even',0,/stateful/],
   // write_number's range check fails with ERANGE, NaN with set_string_number's EINVAL.
   ['overlay=eval=2','even',222,/'eval' to filter 'overlay': Result too large/],['overlay=eof_action=-1','even',222,/'eof_action'.*Result too large/],
   ['overlay=ts_sync_mode=2','even',222,/'ts_sync_mode'.*Result too large/],['overlay=alpha=9','even',222,/'alpha'.*Result too large/],
   ['overlay=format=9','even',222,/'format'.*Result too large/],['overlay=eval=1/0','even',222,/Result too large/],['overlay=eval=0/0','even',234,/Unable to parse/],
   ['overlay=enable=gte(t\\,0)','even',0,/timeline/],['overlay=ts_sync_mode=nearest','even',0,/ts_sync_mode/],['overlay=8:0','main',0,/alpha padding/],
   ['overlay=x=1e10','even',0,/int range/],
  ];
  for(const [filter,input,status,pattern]of cases)for(const [path,backend]of [['stream',media('aarch64')],['actor',timed('producer')],['timed',timed('pull')]] as const){
   const source=input==='main'?main:even,after=['-filter_complex',`[0:v][1:v]${filter}[out]`,'-map','[out]',...(path==='stream'?[]:['-fps_mode','passthrough','-c:v','rawvideo']),'-f','framecrc'],label=`${filter}/${path}`;
   if(path==='stream'){rmSync(join(root,'native.out'),{force:true});const native=spawnSync(ffmpeg,['-y','-v','error',...threads,...rawArgs(source,join(root,input+'.raw')),...rawArgs(overlay,join(root,'overlay.raw')),...after,join(root,'native.out')]);expect(native.status,label).toBe(status);if(status)expect(existsSync(join(root,'native.out'))?readFileSync(join(root,'native.out')).length:0,label).toBe(0);}
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(source,'/'+input),...rawArgs(overlay,'/overlay'),...after,'/out']);
   // The media backend reports complex-graph option errors with status 1; the timed backend keeps Native's status.
   expect(result.exitCode,label+JSON.stringify(result.diagnostics)).not.toBe(0);if(status&&path!=='stream')expect(result.exitCode,label).toBe(status);expect(opened,label).toBe(0);expect(JSON.stringify(result.diagnostics),label).toMatch(pattern);count++;
  }
  // Native re-evaluates the randomi position on every frame (eval=frame), which a per-frame recompilation cannot reproduce.
  const moving=spawnSync(ffmpeg,['-v','debug',...threads,...rawArgs({...even,data:new Uint8Array(pixelLayout('yuv420p',8,6).bytes*6)},join(root,'still.raw')),...rawArgs({...overlay,data:new Uint8Array(pixelLayout('yuva420p',4,4).bytes*6)},join(root,'still-overlay.raw')),'-filter_complex','[0:v][1:v]overlay=x=randomi(0\\,0\\,6):y=0[out]','-map','[out]','-f','null','-']);
  expect(new Set([...moving.stderr.toString().matchAll(/ n:\d+\.\d+ t:\S+ x:\S+ xi:(-?\d+)/g)].map(match=>match[1])).size).toBeGreaterThan(1);
  // The graph and replay APIs refuse the same configurations at plan time.
  for(const filter of ['overlay=alpha=premultiplied','overlay=format=yuv444','overlay=x=t','overlay=8:0']){
   const shapes=[{format:'yuva420p',width:9,height:7},{format:'yuva420p',width:4,height:4}];
   expect(()=>compileMultiInputVideoFilterGraph(`[0:v][1:v]${filter}[out]`).plan(shapes,[null]),filter).toThrow(/not implemented/);
   expect(()=>createReplayVideoExecution(`[0:v][1:v]${filter}[out]`,shapes.map(geometry=>({geometry,timeBase:{num:1n,den:25n},open:()=>{throw new Error('Unexpected open');}})),[null],{maxFrameBytes:1<<20,maxStateBytes:1<<20,maxResidentBytes:1<<24,maxSourceTraversals:4}),filter).toThrow(/not implemented/);count++;
  }
  // A single-input chain cannot feed overlay: Native fails on the unconnected overlay pad, the linear path refuses.
  const native=spawnSync(ffmpeg,['-y','-v','error',...rawArgs(even,join(root,'even.raw')),'-vf','overlay','-f','framecrc',join(root,'linear.out')]);expect(native.status).not.toBe(0);
  let opened=0;const linear=await frontend(files,media('aarch64'),()=>{opened++;return collectingOutput().output;}).exec(['-y',...rawArgs(even,'/even'),'-vf','overlay','-f','framecrc','/out']);expect(linear.exitCode).not.toBe(0);expect(opened).toBe(0);count++;
  expect(count).toBe(cases.length*3+5);
 }finally{rmSync(root,{recursive:true,force:true});}
},240000);
