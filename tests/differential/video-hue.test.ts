import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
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
const ffmpeg=resolve('.build/reference/ffmpeg'),formats=['yuv420p','yuv422p','yuv444p','yuva420p'] as const;
const png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** hue has no floating-point pixel kernel: the tables come from two libm calls and integer arithmetic, so the profile only selects
 * the timed expression numerics. */
const arithmetic=referencePixelArithmetic(),profile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64';
/** Defaults; h in degrees (positive, negative, beyond a turn, fractional), H in radians, s (0, fractional, negative, clipped beyond
 * +-10, NaN), b (positive, negative, fractional, clipped, NaN), positional h:s:H:b, constant expressions and the NaN hue. */
const options=['','h=90','h=-90','h=180','h=-30:s=0.4','h=45.5:s=2','h=720.25','h=-1e3:s=1.5:b=0.7','s=0','s=0:b=-1.3','s=-1','s=-2.75:h=10','s=12','s=-11.5:b=11','s=0/0','b=1','b=-0.1','b=3.33:s=0.9','b=-10.5','b=0/0','H=PI/3','H=-2*PI/5:s=1.2','H=1/0','h=1/0','-60:1.7','0:1:b=2','150:0.5:b=-2.5','h=sin(1)*100:s=sqrt(2)','h=0.001:s=0.999','H=1e-6:s=10:b=-0.04'];
const filters=options.map(option=>option?`hue=${option}`:'hue');
/** Frame 0 is LCG noise; frame 1 has 0/16/128/235/255 runs and gradients. */
function pattern(format:string,width:number,height:number,frames=2):Uint8Array{
 const frameBytes=pixelLayout(format,width,height).bytes,data=new Uint8Array(frameBytes*frames);let seed=width*977+height*131+format.length;
 for(let frame=0;frame<frames;frame++)for(let i=0;i<frameBytes;i++){seed=seed*1103515245+12345>>>0;data[frame*frameBytes+i]=frame%2===0?seed>>>16&255:[0,16,128,235,255][i%5]!*(i%3===0?1:0)+(i%3===0?0:((i>>2)*37+(i/width>>1)*59)&255);}
 return data;
}
const base=['-f','rawvideo','-framerate','25'];
const memory=(inputs:Map<string,Uint8Array>)=>{const published=new Map<string,Uint8Array>();let opened=0;const filesystem:VirtualFileSystem={async openRead(path){const bytes=inputs.get(path);if(!bytes)throw new Error('Missing input');return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,61));}};},async openWrite(path){opened++;const chunks:Uint8Array[]=[];return {async write(bytes){chunks.push(bytes.slice());},async commit(){published.set(path,Buffer.concat(chunks));},async abort(){chunks.length=0;}};}};return {filesystem,published,get opened(){return opened;}};};
const budget={maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
const media=(filesystem:VirtualFileSystem)=>new FFmpeg({filesystem,budget,backend:createMediaBackend({pixelArithmetic:arithmetic,png:{module:png}})});
const timedStore:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const timed=(filesystem:VirtualFileSystem,scheduler:'pull'|'activation'|'producer')=>new FFmpeg({filesystem,budget,backend:createTimedVideoBackend({storage:timedStore,limits:{numericProfile:profile,maxEvents:256,scheduler}})});
const tight=(frame:VideoFrameData)=>{const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(frame.planes[index]!.subarray(y*frame.linesizes[index]!,y*frame.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
const decode=(format:string,width:number,height:number,input:Uint8Array,count:number)=>{const frameBytes=pixelLayout(format,width,height).bytes;return Array.from({length:count},(_,n)=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<20}));};
beforeAll(()=>{localReferenceIdentity();});
afterAll(()=>{localReferenceIdentity();});
it('matches native hue for every format, odd size and h/H/s/b combination on the linear and graph planners',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-matrix-'));let compared=0;
 try{
  for(const format of formats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[64,33],[33,70]] as const){
   const input=pattern(format,width,height),file=join(root,'in.raw');writeFileSync(file,input);
   const frames=decode(format,width,height,input,2);
   const graph=`[0:v]split=${filters.length}${filters.map((_,i)=>`[s${i}]`).join('')};`+filters.map((filter,i)=>`[s${i}]${filter}[o${i}]`).join(';');
   execFileSync(ffmpeg,['-y','-v','error','-nostdin','-filter_complex_threads','1',...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-filter_complex',graph,...filters.flatMap((_,i)=>['-map',`[o${i}]`,'-f','rawvideo',join(root,`a${i}.raw`)])],{timeout:60000});
   const plan=compileVideoFilterGraph(graph).plan({format,width,height},filters.map(()=>null),{arithmetic}),graphOutputs=frames.map(frame=>plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:1<<22,maxResidentBytes:1<<24}));
   for(const [i,filter]of filters.entries()){
    const native=Buffer.from(readFileSync(join(root,`a${i}.raw`))),linear=compileVideoFilterChain(filter).plan(format,width,height,{arithmetic}),label=`${format} ${width}x${height} ${filter}`;
    expect(Buffer.concat(frames.map(frame=>tight(linear.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0})))),`linear ${label}`).toEqual(native);
    expect(Buffer.concat(graphOutputs.map(outputs=>tight(outputs[i]!))),`graph ${label}`).toEqual(native);compared+=2;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(2*filters.length*formats.length*7);
},900000);
/** A 256x256 yuv444p frame whose (U, V) pairs cover all 65536 table entries and whose luma covers 0..255, for a sweep of hue
 * angles (both units) and saturations: every entry of create_chrominance_lut and create_luma_lut is compared. */
const sweep=[...Array.from({length:49},(_,i)=>`hue=h=${-360+i*15}`),...Array.from({length:21},(_,i)=>`hue=s=${(-10+i)/2}:h=33`),...['hue=h=0.0001','hue=h=89.99:s=3','hue=H=0.5:s=7.77','hue=H=-3:s=-0.3','hue=h=270:b=9.9','hue=h=12.3:s=0.001:b=-9.99','hue=h=-180:s=10','hue=h=60:s=1/3:b=0.04','hue=H=PI:s=-10','hue=h=1e9','hue=H=1e9:s=0.5','hue=s=65535.5/65536','hue=s=32768.5/65536','hue=s=-32768.5/65536','hue=s=16384.5/65536','hue=s=32769.5/65536:b=-0.5','hue=H=PI/2:s=65533.5/65536']];
it('matches native over every chroma table entry and luma value for a sweep of hue angles, saturations and brightnesses',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-sweep-'));let compared=0;
 try{
  const size=256,input=new Uint8Array(size*size*3);
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){input[y*size+x]=(x+y)&255;input[size*size+y*size+x]=x;input[2*size*size+y*size+x]=y;}
  const file=join(root,'in.raw');writeFileSync(file,input);const [frame]=decode('yuv444p',size,size,input,1);
  for(let start=0;start<sweep.length;start+=20){
   const batch=sweep.slice(start,start+20),graph=`[0:v]split=${batch.length}${batch.map((_,i)=>`[s${i}]`).join('')};`+batch.map((filter,i)=>`[s${i}]${filter}[o${i}]`).join(';');
   execFileSync(ffmpeg,['-y','-v','error','-nostdin',...base,'-pixel_format','yuv444p','-s',`${size}x${size}`,'-i',file,'-filter_complex',graph,...batch.flatMap((_,i)=>['-map',`[o${i}]`,'-f','rawvideo',join(root,`a${i}.raw`)])],{timeout:60000});
   for(const [i,filter]of batch.entries()){
    const native=Buffer.from(readFileSync(join(root,`a${i}.raw`)));
    expect(Buffer.from(tight(compileVideoFilterChain(filter).plan('yuv444p',size,size,{arithmetic}).apply(frame!,{maxFrameBytes:1<<20,maxStateBytes:0}))),filter).toEqual(native);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(sweep.length);
},300000);
/** Native's framemd5 lines carry the MD5 of each output frame; the project writes no video framemd5, so the hashes are compared with
 * the MD5 of the frames EdgeFFmpeg produces. */
it('matches the per-frame MD5 of native framemd5 output on yuv420p and yuv444p',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-framemd5-'));let compared=0;
 try{
  for(const format of ['yuv420p','yuv444p'] as const)for(const [width,height]of [[33,70],[64,48]] as const){
   const input=pattern(format,width,height,4),file=join(root,'in.raw');writeFileSync(file,input);const frames=decode(format,width,height,input,4);
   for(const filter of filters){
    const native=execFileSync(ffmpeg,['-v','error','-nostdin',...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',filter,'-c:v','rawvideo','-bitexact','-f','framemd5','-'],{timeout:10000}).toString();
    const hashes=native.split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim());expect(hashes).toHaveLength(4);
    const plan=compileVideoFilterChain(filter).plan(format,width,height,{arithmetic});
    expect(frames.map(frame=>createHash('md5').update(tight(plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0}))).digest('hex')),`${format} ${width}x${height} ${filter}`).toEqual(hashes);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(2*2*filters.length);
},300000);
const cliFilters=['hue','hue=h=90:s=2:b=1','hue=-45:0.5','hue=s=0,hflip','hue=H=PI/4:s=-1.5,hue=h=30:b=-0.5'];
it('matches native rawvideo and framecrc bytes through the -vf, -filter_complex, multi-input and timed backend CLIs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-cli-'));let compared=0;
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
const timelineFilters=['hue=h=90:enable=gte(n\\,1)','hue=enable=between(t\\,0.04\\,0.08):s=0','hue=-30:2:enable=not(mod(n\\,2))','hue=b=1:enable=lt(w\\,10)','hue=enable=0:h=10,hflip','hue=s=0.5:enable=eq(n\\,3),hue=H=1:enable=gt(h\\,4)'];
it('matches native enable= timelines on the activation and producer schedulers',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-timeline-'));let compared=0;
 try{
  for(const format of ['yuv420p','yuv444p','yuva420p'] as const)for(const [width,height]of [[5,4],[17,9]] as const){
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
it('matches native replayed hue branches frame by frame',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-stream-'));let checked=0;
 try{
  for(const format of formats){
   const frameBytes=pixelLayout(format,5,4).bytes,input=pattern(format,5,4,3),file=join(root,'in.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format,width:5,height:4},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width:5,height:4},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]hue[out]','[in]hue=h=120:s=1.5,hflip[out]','[in]split[x][y];[x]hue=s=0[l];[y]hue=-90:2:b=0.5[r];[l][r]hstack[out]','[in]split[x][y];[x]transpose=clock,hue=H=2[l];[y]nullsink;[l]null[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[null],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(tight(frame));stamps.push(frame.pts!.value);}}finally{await execution.close();}
    const native=execFileSync(ffmpeg,['-v','error','-nostdin',...base,'-pixel_format',format,'-s','5x4','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]','-f','rawvideo','-']);
    expect(Buffer.from(Buffer.concat(chunks)),`${format} ${graph}`).toEqual(native);expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(checked).toBe(16);
},120000);
it('matches native on BMP, QOI and PNG image-pipe inputs through the media backend',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-image-'));let compared=0;
 try{
  for(const [format,width,height]of [['rgb24',17,9],['gray',5,3],['rgb24',1,1],['gray',2,3]] as const){
   const raw=pattern(format,width,height,1),rawFile=join(root,'in.raw');writeFileSync(rawFile,raw);
   for(const codec of ['bmp','qoi','png'] as const){
    if(codec==='qoi'&&format==='gray')continue;if(codec==='png'&&!(hasPngEncoderReferencePin&&hasPngReferencePin))continue;
    const image=codec==='png'?execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:raw}):execFileSync(ffmpeg,['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',rawFile,'-c:v',codec,'-f','image2pipe','pipe:1']);
    const imageFile=join(root,codec);writeFileSync(imageFile,image);
    for(const filter of ['hue','hue=h=60:s=1.8:b=0.3','hue=s=0'])for(const muxer of ['rawvideo','framecrc']){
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
it('fails like native for invalid options and refuses time-varying expressions, unimplemented forms and formats before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-hue-reject-'));let count=0;
 try{
  // Two 5x3 frames; yuv420p10le (30 + 2*12 bytes, samples below 1024) and yuva444p (4*15 bytes) have no frame layout here.
  const noise=(length:number,mask:number)=>Uint8Array.from({length},(_,i)=>i%2&&mask!==255?(i*7)&mask:(i*89+13)&255);
  const sources=new Map([['yuv420p',pattern('yuv420p',5,3,2)],['yuv420p10le',noise(2*54,3)],['yuva444p',noise(2*60,255)],['rgba',pattern('rgba',5,3,2)]]);
  for(const [name,data]of sources)writeFileSync(join(root,name),data);
  const files=new Map([...sources].map(([name,data])=>[`/${name}`,data] as const));
  const source=(path:string,format:string)=>['-f','rawvideo','-pixel_format',format,'-video_size','5x3','-framerate','25','-i',path];
  // [filter, native fails, source format, candidate message, modes where the form is refused (all five by default)]
  const all=['linear','graph','stream','actor','timed'] as const;
  const cases:readonly (readonly [string,boolean,string,RegExp,readonly (typeof all[number])[]])[]=[
   ['hue=h=1:H=1',true,'yuv420p',/H and h options are incompatible/,all],['hue=foo',true,'yuv420p',/expression 'foo' for h/,all],['hue=h=',true,'yuv420p',/expression '' for h/,all],
   ['hue=s=1:b=',true,'yuv420p',/expression '' for b/,all],['hue=h=sin(',true,'yuv420p',/for h/,all],['hue=s=t:b=(',true,'yuv420p',/for b/,all],['hue=x=1',true,'yuv420p',/Option not found/,all],
   ['hue=1:2:3:4:5',true,'yuv420p',/option|Missing/i,all],['hue=h=1:enable=gte(n\\,',true,'yuv420p',/enable|expression|Invalid/i,['actor']],
   // Native accepts these; they vary per frame (or per link) and are refused.
   ['hue=h=t*10',false,'yuv420p',/per-frame variable 't'/,all],['hue=s=n',false,'yuv420p',/per-frame variable 'n'/,all],['hue=b=pts/1e6',false,'yuv420p',/per-frame variable 'pts'/,all],
   ['hue=H=r/10',false,'yuv420p',/per-frame variable 'r'/,all],['hue=h=tb*1000',false,'yuv420p',/per-frame variable 'tb'/,all],['hue=h=random(0)*90',false,'yuv420p',/'random'/,all],
   // Beyond the evaluator's own bounds (128 operations, 256 characters, 32 nesting levels) but accepted by Native: refused, not
   // reported as Native's EINVAL. Native fails 126+ terms with ENOMEM (eval.c MAX_DEPTH) and 120 nested parentheses with
   // EINVAL; the port refuses those too rather than claim Native's outcome.
   [`hue=h=${Array(70).fill('1').join('+')}`,false,'yuv420p',/evaluator's bounds/,all],[`hue=s=${'0'.repeat(300)}1`,false,'yuv420p',/evaluator's bounds/,all],
   [`hue=b=${'('.repeat(40)}1${')'.repeat(40)}`,false,'yuv420p',/evaluator's bounds/,all],[`hue=h=${Array(130).fill('1').join('+')}`,true,'yuv420p',/evaluator's bounds/,all],
   [`hue=H=${'('.repeat(120)}1${')'.repeat(120)}`,true,'yuv420p',/evaluator's bounds/,all],
   ['hue=s=st(0\\,2)',false,'yuv420p',/'st'/,all],['hue=h=time(0)',false,'yuv420p',/'time'/,all],['hue=s=1e20',false,'yuv420p',/int range/,all],['hue=threads=2',false,'yuv420p',/generic option threads/,all],
   // enable= runs on the activation schedulers only: the scoped paths and the pull scheduler refuse it.
   ['hue=h=9:enable=gte(n\\,1)',false,'yuv420p',/timeline|Inline dynamic/,['linear','graph','stream','timed']],
   // Negotiated formats without an eight-bit implementation here.
   ['hue',false,'yuv420p10le',/yuv420p10le/,all],['hue=h=30',false,'yuva444p',/yuva444p/,all],['hue',false,'rgba',/yuva444p/,all],
  ];
  for(const [filter,nativeFails,format,message,modes]of cases)for(const mode of modes){
   const stream=mode==='stream',inputs=(prefix:string)=>stream?[...source(`${prefix}/${format}`,format),...source(`${prefix}/${format}`,format)]:source(`${prefix}/${format}`,format);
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
},180000);
it('negotiates every accepted source as native does and refuses the yuva444p picks of packed RGBA before output on every path',async({signal})=>{
 for(const vf of ['hue','hue=h=90:s=2','hue=-30:0.5:b=1']){
  const outcome=await nativeNegotiationOutcome(vf,negotiationSources,signal);
  // Native converts packed RGB with alpha to yuva444p, which has no frame storage here: refused by name on every path and CLI backend.
  expect(outcome.refused,vf).toEqual({argb:'yuva444p',rgba:'yuva444p',abgr:'yuva444p',bgra:'yuva444p'});
  // No yuvj member: legacy JPEG-range sources convert to the limited-range sibling; gray, packed RGB and gbrp convert to yuv444p.
  expect(outcome.matched,vf).toEqual({yuv420p:'yuv420p',rgb24:'yuv444p',bgr24:'yuv444p',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'yuv444p',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'yuv444p',yuvj420p:'yuv420p',yuvj422p:'yuv422p',yuvj444p:'yuv444p'});
  expect(outcome.checks,vf).toBe(89);
 }
},300000);
