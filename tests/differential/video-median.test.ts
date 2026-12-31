import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions} from '@edge-ffmpeg/avformat';
import {compileVideoFilterChain,compileVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource,TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {hasPngEncoderReferencePin,hasPngReferencePin,pinnedPngEncoderReference,pinnedPngReference} from '../helpers/png-reference.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
const ffmpeg=resolve('.build/reference/ffmpeg'),formats=['gray','yuv420p','yuv422p','yuv444p','yuva420p','gbrp'] as const;
const png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** median has no floating-point kernel (t is one float32 product, identical on every build), so the profile only selects the
 * timed expression numerics. */
const arithmetic=referencePixelArithmetic(),profile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64';
/** Defaults, positional and expression forms, the radius/radiusV/percentile extremes (radius clipping on small planes,
 * percentile 0 and 1, t rounding in float32) and planes masks. */
const options=['','radius=2','3:15:1:0.9','radius=5:percentile=0','radius=4:radiusV=7:percentile=1','planes=1:radius=20','planes=6:radius=2:radiusV=1','planes=0','planes=9:radiusV=3','radius=127:radiusV=127:percentile=0.3','radius=max/40:percentile=1/3','2:default:0:0.1','radius=1:radiusV=4:percentile=0.73','percentile=0.999999'];
const filters=options.map(option=>option?`median=${option}`:'median');
/** Frame 0 is LCG noise; frame 1 has 0/255 runs and flat blocks so many window positions tie. */
function pattern(format:string,width:number,height:number,frames=2):Uint8Array{
 const frameBytes=pixelLayout(format,width,height).bytes,data=new Uint8Array(frameBytes*frames);let seed=width*977+height*131+format.length;
 for(let frame=0;frame<frames;frame++)for(let i=0;i<frameBytes;i++){seed=seed*1103515245+12345>>>0;data[frame*frameBytes+i]=frame%2===0?seed>>>16&255:(i%7<2?0:i%7<4?255:((i>>3)*53+(i/width>>2)*97)&255);}
 return data;
}
const base=['-f','rawvideo','-framerate','25'];
const memory=(inputs:Map<string,Uint8Array>)=>{const published=new Map<string,Uint8Array>();let opened=0;const filesystem:VirtualFileSystem={async openRead(path){const bytes=inputs.get(path);if(!bytes)throw new Error('Missing input');return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,61));}};},async openWrite(path){opened++;const chunks:Uint8Array[]=[];return {async write(bytes){chunks.push(bytes.slice());},async commit(){published.set(path,Buffer.concat(chunks));},async abort(){chunks.length=0;}};}};return {filesystem,published,get opened(){return opened;}};};
const budget={maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
const media=(filesystem:VirtualFileSystem)=>new FFmpeg({filesystem,budget,backend:createMediaBackend({pixelArithmetic:arithmetic,png:{module:png}})});
const timedStore:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const timed=(filesystem:VirtualFileSystem,scheduler:'pull'|'activation'|'producer')=>new FFmpeg({filesystem,budget,backend:createTimedVideoBackend({storage:timedStore,limits:{numericProfile:profile,maxEvents:256,scheduler}})});
const tight=(frame:VideoFrameData)=>{const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(frame.planes[index]!.subarray(y*frame.linesizes[index]!,y*frame.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
beforeAll(()=>{localReferenceIdentity();});
afterAll(()=>{localReferenceIdentity();});
it('matches native median for every format, odd size, radius, percentile and planes mask on the linear and graph planners at one and default threads',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-median-matrix-'));let compared=0;
 try{
  for(const format of formats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[64,33],[33,70]] as const){
   const input=pattern(format,width,height),file=join(root,'in.raw'),frameBytes=pixelLayout(format,width,height).bytes;writeFileSync(file,input);
   const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<16}));
   const graph=`[0:v]split=${filters.length}${filters.map((_,i)=>`[s${i}]`).join('')};`+filters.map((filter,i)=>`[s${i}]${filter}[o${i}]`).join(';');
   const run=(dir:string,extra:readonly string[])=>execFileSync(ffmpeg,['-y','-v','error','-nostdin',...extra,...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-filter_complex',graph,...filters.flatMap((_,i)=>['-map',`[o${i}]`,'-f','rawvideo',join(root,`${dir}${i}.raw`)])],{timeout:60000});
   // nb_threads = min(planeheight[1]/(radiusV+1), threads) slices; one job and the default thread count must give identical bytes.
   run('a',['-filter_complex_threads','1']);run('b',[]);
   const plan=compileVideoFilterGraph(graph).plan({format,width,height},filters.map(()=>null),{arithmetic}),graphOutputs=frames.map(frame=>plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:1<<22,maxResidentBytes:1<<24}));
   for(const [i,filter]of filters.entries()){
    const native=Buffer.from(readFileSync(join(root,`a${i}.raw`))),threaded=Buffer.from(readFileSync(join(root,`b${i}.raw`))),linear=compileVideoFilterChain(filter).plan(format,width,height,{arithmetic}),label=`${format} ${width}x${height} ${filter}`;
    expect(threaded,`threads ${label}`).toEqual(native);
    expect(Buffer.concat(frames.map(frame=>tight(linear.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0})))),`linear ${label}`).toEqual(native);
    expect(Buffer.concat(graphOutputs.map(outputs=>tight(outputs[i]!))),`graph ${label}`).toEqual(native);compared+=2;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(2*filters.length*formats.length*7);
},900000);
it('matches native on tall multi-slice frames where radiusV bounds the slice count',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-median-slices-'));let compared=0;
 try{
  for(const format of ['gray','yuv420p'] as const)for(const [width,height]of [[7,200],[40,96]] as const){
   const input=pattern(format,width,height,1),file=join(root,'in.raw');writeFileSync(file,input);
   const frame=decodeRawVideo({streamIndex:0,data:input,pts:0n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<16});
   for(const filter of ['median','median=radius=1:radiusV=2','median=2:15:5:0.4','median=radius=3:radiusV=23:percentile=0.6','median=radiusV=48:percentile=0.95'])for(const threads of ['1','3','8','16']){
    const native=execFileSync(ffmpeg,['-v','error','-nostdin','-filter_threads',threads,...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',filter,'-f','rawvideo','-'],{timeout:20000});
    expect(Buffer.from(tight(compileVideoFilterChain(filter).plan(format,width,height,{arithmetic}).apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0}))),`${format} ${width}x${height} ${filter} threads=${threads}`).toEqual(native);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(2*2*5*4);
},300000);
const cliFilters=['median','median=radius=2:planes=5:percentile=0.3','median=3:15:1:0.9','median=radius=1:radiusV=4,hflip','median=planes=2,median=planes=1:radius=4:percentile=1'];
it('matches native rawvideo and framecrc bytes through the -vf, -filter_complex, multi-input and timed backend CLIs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-median-cli-'));let compared=0;
 try{
  for(const format of formats)for(const [width,height]of [[1,1],[17,9]] as const){
   const input=pattern(format,width,height,3),file=join(root,'in.raw');writeFileSync(file,input);
   for(const filter of cliFilters)for(const muxer of ['rawvideo','framecrc'])for(const mode of ['linear','graph','stream','actor','producer','timed'] as const){
    const before=[...base,'-pixel_format',format,'-s',`${width}x${height}`],stream=mode==='stream';
    // The replay stream path is the multi-input CLI; the second input is erased by nullsink.
    const graph=stream?`[0:v]${filter}[o];[1:v]nullsink`:`[0:v]${filter}[o]`,after=mode==='linear'?['-vf',filter]:['-filter_complex',graph,'-map','[o]'],tail=[...(mode==='linear'||mode==='graph'||stream?[]:['-fps_mode','passthrough','-enc_time_base','filter']),'-c:v','rawvideo','-bitexact','-f',muxer];
    const native=execFileSync(ffmpeg,['-v','error','-nostdin','-filter_threads','1','-filter_complex_threads','1',...before,'-i',file,...(stream?[...before,'-i',file]:[]),...after,...tail,'-'],{timeout:10000});
    const io=memory(new Map([['/in',input]])),engine=mode==='linear'||mode==='graph'||stream?media(io.filesystem):timed(io.filesystem,mode==='timed'?'pull':mode==='actor'?'activation':'producer');
    const result=await engine.exec([...before,'-i','/in',...(stream?[...before,'-i','/in']:[]),...after,...tail,'/out']);expect(result.exitCode,JSON.stringify({format,filter,muxer,mode,diagnostics:result.diagnostics})).toBe(0);
    expect(Buffer.from(io.published.get('/out')!),`${mode} ${format} ${width}x${height} ${filter} ${muxer}`).toEqual(native);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(formats.length*2*cliFilters.length*2*6);
},1800000);
/** enable= expressions over n, t, w and h; disabled frames pass through unchanged (TIMELINE_GENERIC). */
const timelineFilters=['median=radius=2:enable=gte(n\\,1)','median=enable=between(t\\,0.04\\,0.08):radius=1:percentile=0.2','median=3:15:1:0.9:enable=not(mod(n\\,2))','median=enable=lt(w\\,10)','median=enable=0,hflip','median=planes=1:enable=eq(n\\,3),median=radius=2:enable=gt(h\\,4)'];
it('matches native enable= timelines on the activation and producer schedulers',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-median-timeline-'));let compared=0;
 try{
  for(const format of ['gray','yuv420p','gbrp'] as const)for(const [width,height]of [[5,4],[17,9]] as const){
   const input=pattern(format,width,height,5),file=join(root,'in.raw');writeFileSync(file,input);
   for(const filter of timelineFilters)for(const muxer of ['rawvideo','framecrc'])for(const mode of ['actor','producer'] as const){
    const before=[...base,'-pixel_format',format,'-s',`${width}x${height}`],after=['-filter_complex',`[0:v]${filter}[o]`,'-map','[o]'],tail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',muxer];
    const native=execFileSync(ffmpeg,['-v','error','-nostdin',...before,'-i',file,...after,...tail,'-'],{timeout:10000});
    const io=memory(new Map([['/in',input]])),result=await timed(io.filesystem,mode==='actor'?'activation':'producer').exec([...before,'-i','/in',...after,...tail,'/out']);
    expect(result.exitCode,JSON.stringify({format,filter,mode,diagnostics:result.diagnostics})).toBe(0);
    expect(Buffer.from(io.published.get('/out')!),`${mode} ${format} ${width}x${height} ${filter} ${muxer}`).toEqual(native);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(3*2*timelineFilters.length*2*2);
},600000);
it('matches native replayed median branches frame by frame',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-median-stream-'));let checked=0;
 try{
  for(const format of formats){
   const frameBytes=pixelLayout(format,5,4).bytes,input=pattern(format,5,4,3),file=join(root,'in.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format,width:5,height:4},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width:5,height:4},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]median[out]','[in]median=radius=2:percentile=0.25,hflip[out]','[in]split[x][y];[x]median=planes=1[l];[y]median=3:15:2:0.8[r];[l][r]hstack[out]','[in]split[x][y];[x]transpose=clock,median=radius=1:radiusV=2[l];[y]nullsink;[l]null[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[null],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(tight(frame));stamps.push(frame.pts!.value);}}finally{await execution.close();}
    const native=execFileSync(ffmpeg,['-v','error','-nostdin',...base,'-pixel_format',format,'-s','5x4','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]','-f','rawvideo','-']);
    expect(Buffer.from(Buffer.concat(chunks)),`${format} ${graph}`).toEqual(native);expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(checked).toBe(24);
},120000);
it('matches native on BMP, QOI and PNG image-pipe inputs through the media backend',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-median-image-'));let compared=0;
 try{
  for(const [format,width,height]of [['rgb24',17,9],['gray',5,3],['rgb24',1,1],['gray',2,3]] as const){
   const raw=pattern(format,width,height,1),rawFile=join(root,'in.raw');writeFileSync(rawFile,raw);
   for(const codec of ['bmp','qoi','png'] as const){
    if(codec==='qoi'&&format==='gray')continue;if(codec==='png'&&!(hasPngEncoderReferencePin&&hasPngReferencePin))continue;
    const image=codec==='png'?execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:raw}):execFileSync(ffmpeg,['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',rawFile,'-c:v',codec,'-f','image2pipe','pipe:1']);
    const imageFile=join(root,codec);writeFileSync(imageFile,image);
    for(const filter of ['median','median=radius=2:percentile=0.7','median=planes=1:radius=3'])for(const muxer of ['rawvideo','framecrc']){
     const before=codec==='png'?['-f','image2pipe','-c:v','png','-framerate','25']:['-f','image2pipe','-framerate','25'],tail=['-c:v','rawvideo','-bitexact','-f',muxer];let native:Buffer;
     if(codec==='png'){
      // The main reference has no zlib: the pinned PNG decoder produces the frame, the main reference filters it.
      const decoded=execFileSync(pinnedPngReference(),['-v','error',...before,'-i','pipe:0','-f','rawvideo','pipe:1'],{input:image});expect(decoded.length).toBe(pixelLayout(format,width,height).bytes);
      native=execFileSync(ffmpeg,['-v','error','-nostdin',...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i','pipe:0','-vf',filter,...tail,'pipe:1'],{input:decoded});
     }else native=execFileSync(ffmpeg,['-v','error','-nostdin',...before,'-i',imageFile,'-vf',filter,...tail,'-']);
     const io=memory(new Map([['/in',new Uint8Array(image)]])),result=await media(io.filesystem).exec([...before,'-i','/in','-vf',filter,...tail,'/out']);const label=`${codec} ${format} ${width}x${height} ${filter} ${muxer}`;
     expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
     // framecrc stream headers differ between a png and a rawvideo source, so PNG compares the frame hashes only.
     if(codec==='png'&&muxer==='framecrc')expect(Buffer.from(io.published.get('/out')!).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').slice(4).join(',')),label).toEqual(native.toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').slice(4).join(',')));
     else expect(Buffer.from(io.published.get('/out')!),label).toEqual(native);
     compared++;
    }
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe((hasPngEncoderReferencePin&&hasPngReferencePin?3*2+2*2:2*2+1*2)*3*2);
},300000);
it('fails like native for invalid options and refuses unimplemented forms and formats without frame storage before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-median-reject-'));let count=0;
 try{
  const yuv=pattern('yuv420p',5,3,2),rgba=pattern('rgba',5,3,2),files=new Map([['/yuv',yuv],['/rgba',rgba]]);writeFileSync(join(root,'yuv'),yuv);writeFileSync(join(root,'rgba'),rgba);
  const source=(path:string,format:string)=>['-f','rawvideo','-pixel_format',format,'-video_size','5x3','-framerate','25','-i',path];
  // [filter, native fails, source format, candidate message, modes where the form is refused (all five by default)]
  const all=['linear','graph','stream','actor','timed'] as const;
  const cases:readonly (readonly [string,boolean,string,RegExp,readonly (typeof all[number])[]])[]=[
   ['median=radius=0',true,'yuv420p',/median radius/,all],['median=radius=128',true,'yuv420p',/median radius/,all],['median=planes=16',true,'yuv420p',/median planes/,all],
   ['median=radiusV=-1',true,'yuv420p',/median radiusV/,all],['median=percentile=1.01',true,'yuv420p',/median percentile/,all],['median=percentile=abc',true,'yuv420p',/median percentile/,all],
   ['median=foo=1',true,'yuv420p',/Unsupported median option/,all],['median=1:2:3:0.5:5',true,'yuv420p',/option|Missing/i,all],['median=enable=gte(n\\,',true,'yuv420p',/enable|expression|Invalid/i,['actor']],
   // enable= runs on the activation schedulers only: the scoped paths and the pull scheduler refuse it.
   ['median=enable=gte(n\\,1)',false,'yuv420p',/timeline|Inline dynamic/,['linear','graph','stream','timed']],
   ['median',false,'rgba',/gbrap/,all],['median=planes=1',false,'rgba',/gbrap/,all],
  ];
  for(const [filter,nativeFails,format,message,modes]of cases)for(const mode of modes){
   const path=format==='rgba'?'/rgba':'/yuv',stream=mode==='stream',inputs=(prefix:string)=>stream?[...source(prefix+path,format),...source(prefix+path,format)]:source(prefix+path,format);
   const after=mode==='linear'?['-vf',filter]:['-filter_complex',stream?`[0:v]${filter}[o];[1:v]nullsink`:`[0:v]${filter}[o]`,'-map','[o]'],tail=[...(mode==='actor'||mode==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[]),'-c:v','rawvideo','-f','rawvideo'];
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs(root),...after,...tail,join(root,'out.raw')],{timeout:10000});
   if(nativeFails){expect(native.status,`${mode} ${filter}`).not.toBe(0);expect(spawnSync('test',['-s',join(root,'out.raw')]).status,`${mode} ${filter}`).not.toBe(0);}else expect(native.status,`${mode} ${filter} ${native.stderr}`).toBe(0);
   rmSync(join(root,'out.raw'),{force:true});
   const io=memory(files),engine=mode==='actor'||mode==='timed'?timed(io.filesystem,mode==='timed'?'pull':'activation'):media(io.filesystem);
   const result=await engine.exec(['-y',...inputs(''),...after,...tail,'/out']);
   expect(result.exitCode,`${mode} ${filter}`).not.toBe(0);expect(io.opened,`${mode} ${filter}`).toBe(0);expect(io.published.size).toBe(0);expect(JSON.stringify(result.diagnostics),`${mode} ${filter}`).toMatch(message);count++;
  }
  expect(count).toBe(cases.reduce((sum,row)=>sum+row[4].length,0));
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('negotiates every accepted source as native does and refuses the packed-alpha gbrap picks before output on every path',async({signal})=>{
 // Native converts packed RGB with alpha to gbrap, which has no frame storage here: refused by name on every path and CLI backend.
 for(const vf of ['median','median=radius=2:planes=3','median=3:15:1:0.9']){
  const outcome=await nativeNegotiationOutcome(vf,negotiationSources,signal);
  expect(outcome.refused,vf).toEqual({argb:'gbrap',rgba:'gbrap',abgr:'gbrap',bgra:'gbrap'});
  expect(outcome.matched,vf).toEqual({yuv420p:'yuv420p',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'gbrp',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
  expect(outcome.checks,vf).toBe(89);
 }
},300000);
