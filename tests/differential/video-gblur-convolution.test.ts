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
/** The Native arithmetic this checkout's reference was built with (aarch64 fuses the IIR updates and sum*rdiv+bias;
 * x86_64 rounds every operation). -cpuflags 0 selects the 'scalar' profile, which runs the fused kernels. */
const arithmetic=referencePixelArithmetic(),profile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64';
const sharpen='0 -1 0 -1 5 -1 0 -1 0',ones5=Array(25).fill('1').join(' '),binomial5='1 4 6 4 1 4 16 24 16 4 6 24 36 24 6 4 16 24 16 4 1 4 6 4 1';
const seven=Array.from({length:49},(_,i)=>String((i*37)%11-5)).join(' ');
/** gblur: defaults, the issue's settings, sigma 0 (set_params fallbacks), tiny and maximal sigma (overflow to inf, NaN
 * after the postscale product, clipped to 0), every step count, planes masks, sigmaV, positional and expression forms. */
const gblurFilters=['gblur','gblur=sigma=2:steps=1','gblur=sigma=5:sigmaV=1:planes=1','gblur=sigma=0','gblur=sigma=0.1','gblur=sigma=1024:steps=6','gblur=sigma=3:steps=6','gblur=sigma=0.7:steps=3:planes=6','gblur=sigmaV=0:sigma=4','gblur=2:2:9:0.3','gblur=sigma=50:steps=4','gblur=sigma=1.5:sigmaV=20:steps=2','gblur=planes=0','gblur=sigma=max/512:steps=max:sigmaV=-1'];
/** convolution: the identity default and copies, the issue's sharpen and 5x5 blur with rdiv, automatic rdiv (1/sum, 1 when
 * the sum is 0), negative sums, bias, 7x7, row and column modes (1..49 taps, 16-column groups), 0mode=column on the default
 * 3x3 matrix (a 9-tap column), int32 saturation of the float result, wrapped unsigned sums and sscanf token forms. */
const convolutionFilters=[
 'convolution',`convolution=${sharpen}:${sharpen}:${sharpen}:${sharpen}`,`convolution=0m=${binomial5}:0rdiv=1/256:1m=${binomial5}:1rdiv=1/256:2m=${binomial5}:2rdiv=1/256`,
 `convolution=0m=${ones5}:1m=1 1 1 1 1 1 1 1 1:3m=${ones5}`,'convolution=0m=-1 -1 -1 -1 8 -1 -1 -1 -1:0bias=128:1m=1 2 1 0 0 0 -1 -2 -1:1bias=128:2m=1 1 1 1 -9 1 1 1 1',
 `convolution=0m=${seven}:0bias=40:1m=${seven}:1rdiv=0.1:2m=${seven}:2rdiv=3`,'convolution=0m=1 2 3 2 1:0mode=row:1m=1 0 -1:1mode=row:1bias=128:2m=7:2mode=row:2rdiv=0.25',
 'convolution=0m=1 2 3 4 5 6 7 8 9 10 11:0mode=column:1m=1|-2|1:1mode=column:1bias=100:2m=-1 0 1:2mode=2:2bias=128','convolution=0mode=column:1mode=row:2mode=column',
 'convolution=0m=0 0 0 0 100 0 0 0 0:0rdiv=100000000:1m=0 0 0 0 -100 0 0 0 0:1rdiv=100000000:2m=0 0 0 0 1 0 0 0 1:2bias=300','convolution=0rdiv=1:0bias=0:1m=0 0 0 0 2 0 0 0 0:1rdiv=0.5:2m=0 0 0 0 1 0 0 1 0:2bias=0.4',
 'convolution=0m=1 abc 1 1.5 +2 1 1 -0 1:1m=99999999999 0 0 0 1 0 0 0 0:1rdiv=1e-9:2m=4294967297 -4294967297 0 0 2147483648 0 0 0 0:2rdiv=0.001',
 'convolution=0m=2147483647 2147483647 2147483647 2147483647 2147483647 2147483647 2147483647 2147483647 2147483647:0rdiv=0.0000001:1m=1|1|1|1|1|1|1|1|1:1rdiv=0.111:2m=3 3 3 3 3 3 3 3 3',
 'convolution=0m=1 1 1 1 1 1 1 1 1:0rdiv=0.06:0bias=0.3:1m=0 0 0 0 1 0 0 1 0:1rdiv=0.7:1bias=0.4:2m=1 0 0 0 1 0 0 0 0:2rdiv=0.7:2bias=0.3:3m=1 2 1:3mode=row:3rdiv=0.06:3bias=0.3',
 `convolution=0m=${Array(50).fill('1').join(' ')}:0mode=row:1m=${Array(49).fill('1').join(' ')}:1mode=column:2m=1 1 1 1 1 1 1 1 1:2rdiv=1/9`,
];
const filters=[...gblurFilters,...convolutionFilters];
const sizes=[[1,1],[2,3],[3,1],[1,5],[17,9],[64,33],[37,20],[160,90]] as const;
const columnMode=(filter:string)=>/mode=(?:column|2)/.test(filter);
/** -cpuflags 0 drops av_cpu_max_align from 16 (NEON) to 8, so the output linesizes are FFALIGN(plane width, 8): when the last
 * 16-column group of filter_column ends past that, Native writes its samples into the start of the next row (out of bounds
 * of the row; docs/contributing/convolution.md). Those column-mode rows are not comparable; every other row is. */
const columnSpills=(format:string,width:number,height:number)=>pixelLayout(format,width,height).planes.some(plane=>(plane.width-1)%16+1<=8);
/** Frame 0 is LCG noise; frame 1 has 0/255 runs and blocks so the sums reach their extremes. */
function pattern(format:string,width:number,height:number,frames=2):Uint8Array{
 const frameBytes=pixelLayout(format,width,height).bytes,data=new Uint8Array(frameBytes*frames);let seed=width*977+height*131+format.length;
 for(let frame=0;frame<frames;frame++)for(let i=0;i<frameBytes;i++){seed=seed*1103515245+12345>>>0;data[frame*frameBytes+i]=frame%2===0?seed>>>16&255:(i%7<2?0:i%7<4?255:((i>>2)*53+(i/width>>1)*97)&255);}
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
it('matches native gblur and convolution for every format, size and option set on the linear and graph planners, at one and default threads and with -cpuflags 0',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gblur-convolution-matrix-'));let compared=0,threadedColumns=0,spilled=0;
 try{
  for(const format of formats)for(const [width,height]of sizes){
   const input=pattern(format,width,height),file=join(root,'in.raw'),frameBytes=pixelLayout(format,width,height).bytes;writeFileSync(file,input);
   const frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:input.slice(n*frameBytes,(n+1)*frameBytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<16}));
   // Batches keep each native description under the 4096 byte graph limit.
   for(let group=0;group<filters.length;group+=5){
    const batch=filters.slice(group,group+5),graph=`[0:v]split=${batch.length}${batch.map((_,i)=>`[s${i}]`).join('')};`+batch.map((filter,i)=>`[s${i}]${filter}[o${i}]`).join(';');
    const run=(dir:string,extra:readonly string[])=>execFileSync(ffmpeg,['-y','-v','error','-nostdin',...extra,...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-filter_complex',graph,...batch.flatMap((_,i)=>['-map',`[o${i}]`,'-f','rawvideo',join(root,`${dir}${i}.raw`)])],{timeout:30000});
    // Rows (gblur horizontal, square and row kernels), columns (gblur vertical) and samples (postscale) are independent, so
    // the default thread count gives the one-thread bytes. Column-mode convolution is the exception: each column slice runs
    // filter_column over 16-column groups that write past the slice end, so threaded Native can overwrite visible samples
    // of the next row (docs/contributing/convolution.md); those rows compare at one thread only.
    run('a',['-filter_complex_threads','1']);run('b',[]);run('c',['-cpuflags','0','-filter_complex_threads','1']);
    const plan=compileVideoFilterGraph(graph).plan({format,width,height},batch.map(()=>null),{arithmetic}),graphOutputs=frames.map(frame=>plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:1<<22,maxResidentBytes:1<<24}));
    for(const [i,filter]of batch.entries()){
     const native=Buffer.from(readFileSync(join(root,`a${i}.raw`))),linear=compileVideoFilterChain(filter).plan(format,width,height,{arithmetic}),label=`${format} ${width}x${height} ${filter}`;
     if(!columnMode(filter))expect(Buffer.from(readFileSync(join(root,`b${i}.raw`))),`threads ${label}`).toEqual(native);else threadedColumns++;
     expect(Buffer.concat(frames.map(frame=>tight(linear.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0})))),`linear ${label}`).toEqual(native);
     expect(Buffer.concat(graphOutputs.map(outputs=>tight(outputs[i]!))),`graph ${label}`).toEqual(native);
     // 'scalar' runs the fused kernels, which is the darwin-arm64 reference; on an x86_64 reference only the default rows compare.
     if(arithmetic!=='x86_64'&&columnMode(filter)&&columnSpills(format,width,height))spilled++;
     else if(arithmetic!=='x86_64'){const scalarPlan=compileVideoFilterChain(filter).plan(format,width,height,{arithmetic:'scalar'});expect(Buffer.concat(frames.map(frame=>tight(scalarPlan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0})))),`scalar ${label}`).toEqual(Buffer.from(readFileSync(join(root,`c${i}.raw`))));}
     compared++;
    }
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(filters.length*formats.length*sizes.length);expect(threadedColumns).toBe(filters.filter(columnMode).length*formats.length*sizes.length);expect(spilled).toBe(arithmetic==='x86_64'?0:filters.filter(columnMode).length*formats.flatMap(format=>sizes.filter(([width,height])=>columnSpills(format,width,height))).length);
},1200000);
const cliFilters=['gblur=sigma=2:steps=1','gblur=sigma=5:sigmaV=1:planes=1','gblur=1.2:3,hflip',`convolution=${sharpen}:${sharpen}:${sharpen}:${sharpen}`,`convolution=0m=${binomial5}:0rdiv=1/256`,'convolution=0m=1 2 1:0mode=row:1m=1|0|-1:1mode=column:1bias=128','gblur=planes=1,convolution=0m=-1 -1 -1 -1 8 -1 -1 -1 -1:0bias=20'];
it('matches native rawvideo and framecrc bytes through the -vf, -filter_complex, multi-input and timed backend CLIs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gblur-convolution-cli-'));let compared=0;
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
it('matches native -cpuflags 0 runs on the media and timed CLIs with the scalar profile',async()=>{
 // 'scalar' is the fused darwin-arm64 shape; an x86_64 reference rounds every operation (docs/contributing/gblur.md).
 if(arithmetic==='x86_64')return;
 const root=mkdtempSync(join(tmpdir(),'edge-gblur-convolution-cpuflags-'));let compared=0;
 try{
  for(const format of ['yuv420p','gbrp'] as const){
   const input=pattern(format,17,9,2),file=join(root,'in.raw');writeFileSync(file,input);
   for(const filter of cliFilters.filter(filter=>!(columnMode(filter)&&columnSpills(format,17,9))))for(const mode of ['linear','graph','producer','timed'] as const){
    const before=[...base,'-pixel_format',format,'-s','17x9'],after=mode==='linear'?['-vf',filter]:['-filter_complex',`[0:v]${filter}[o]`,'-map','[o]'],tail=[...(mode==='producer'||mode==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[]),'-c:v','rawvideo','-bitexact','-f','framecrc'];
    const native=execFileSync(ffmpeg,['-v','error','-nostdin','-cpuflags','0',...before,'-i',file,...after,...tail,'-'],{timeout:10000});
    const io=memory(new Map([['/in',input]])),engine=mode==='linear'||mode==='graph'?media(io.filesystem):timed(io.filesystem,mode==='timed'?'pull':'producer');
    const result=await engine.exec(['-cpuflags','0',...before,'-i','/in',...after,...tail,'/out']);expect(result.exitCode,JSON.stringify({format,filter,mode,diagnostics:result.diagnostics})).toBe(0);
    expect(Buffer.from(io.published.get('/out')!),`${mode} ${format} ${filter}`).toEqual(native);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 // 17x9 spills in every format (luma width 17), so the column-mode filter is left out on both.
 expect(compared).toBe(2*cliFilters.filter(filter=>!columnMode(filter)).length*4);
},300000);
it('matches native replayed gblur and convolution branches frame by frame',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gblur-convolution-stream-'));let checked=0;
 try{
  for(const format of formats){
   const frameBytes=pixelLayout(format,5,4).bytes,input=pattern(format,5,4,3),file=join(root,'in.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format,width:5,height:4},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width:5,height:4},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]gblur=sigma=2[out]',`[in]convolution=${sharpen},hflip[out]`,'[in]split[x][y];[x]gblur=sigma=5:sigmaV=1:planes=1[l];[y]convolution=0m=1 2 1:0mode=column[r];[l][r]hstack[out]','[in]split[x][y];[x]transpose=clock,gblur=0.6:2[l];[y]nullsink;[l]null[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[null],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(tight(frame));stamps.push(frame.pts!.value);}}finally{await execution.close();}
    const native=execFileSync(ffmpeg,['-v','error','-nostdin','-filter_complex_threads','1',...base,'-pixel_format',format,'-s','5x4','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]','-f','rawvideo','-']);
    expect(Buffer.from(Buffer.concat(chunks)),`${format} ${graph}`).toEqual(native);expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(checked).toBe(24);
},120000);
it('matches native on BMP, QOI and PNG image-pipe inputs through the media backend',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gblur-convolution-image-'));let compared=0;
 try{
  for(const [format,width,height]of [['rgb24',17,9],['gray',5,3],['rgb24',1,1],['gray',2,3]] as const){
   const raw=pattern(format,width,height,1),rawFile=join(root,'in.raw');writeFileSync(rawFile,raw);
   for(const codec of ['bmp','qoi','png'] as const){
    if(codec==='qoi'&&format==='gray')continue;if(codec==='png'&&!(hasPngEncoderReferencePin&&hasPngReferencePin))continue;
    const image=codec==='png'?execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:raw}):execFileSync(ffmpeg,['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',rawFile,'-c:v',codec,'-f','image2pipe','pipe:1']);
    const imageFile=join(root,codec);writeFileSync(imageFile,image);
    for(const filter of ['gblur','gblur=sigma=3:steps=2:planes=5',`convolution=${sharpen}:${sharpen}:${sharpen}`,'convolution=0m=1 2 3 2 1:0mode=row:2m=1|1|1:2mode=column'])for(const muxer of ['rawvideo','framecrc']){
     const before=codec==='png'?['-f','image2pipe','-c:v','png','-framerate','25']:['-f','image2pipe','-framerate','25'],tail=['-c:v','rawvideo','-bitexact','-f',muxer];let native:Buffer;
     if(codec==='png'){
      // The main reference has no zlib: the pinned PNG decoder produces the frame, the main reference filters it.
      const decoded=execFileSync(pinnedPngReference(),['-v','error',...before,'-i','pipe:0','-f','rawvideo','pipe:1'],{input:image});expect(decoded.length).toBe(pixelLayout(format,width,height).bytes);
      native=execFileSync(ffmpeg,['-v','error','-nostdin','-filter_threads','1',...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i','pipe:0','-vf',filter,...tail,'pipe:1'],{input:decoded});
     }else native=execFileSync(ffmpeg,['-v','error','-nostdin','-filter_threads','1',...before,'-i',imageFile,'-vf',filter,...tail,'-']);
     const io=memory(new Map([['/in',new Uint8Array(image)]])),result=await media(io.filesystem).exec([...before,'-i','/in','-vf',filter,...tail,'/out']);const label=`${codec} ${format} ${width}x${height} ${filter} ${muxer}`;
     expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
     // framecrc stream headers differ between a png and a rawvideo source, so PNG compares the rawvideo payload only.
     if(codec==='png'&&muxer==='framecrc')expect(Buffer.from(io.published.get('/out')!).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').slice(4).join(',')),label).toEqual(native.toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').slice(4).join(',')));
     else expect(Buffer.from(io.published.get('/out')!),label).toEqual(native);
     compared++;
    }
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe((hasPngEncoderReferencePin&&hasPngReferencePin?3*2+2*2:2*2+1*2)*4*2);
},300000);
it('fails like native for invalid options and matrices, and refuses timelines and formats without frame storage before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gblur-convolution-reject-'));let count=0;
 try{
  const yuv=pattern('yuv420p',5,3,2),rgba=pattern('rgba',5,3,2),tenbit=pattern('gray',10,3,2),files=new Map([['/yuv',yuv],['/rgba',rgba],['/p10',tenbit]]);writeFileSync(join(root,'yuv'),yuv);writeFileSync(join(root,'rgba'),rgba);writeFileSync(join(root,'p10'),tenbit);
  const source=(path:string,format:string)=>['-f','rawvideo','-pixel_format',format,'-video_size','5x3','-framerate','25','-i',path];
  // [filter, native fails, source format, candidate message]
  const cases:readonly (readonly [string,boolean,string,RegExp])[]=[
   ['gblur=sigma=-1',true,'yuv420p',/gblur sigma/],['gblur=sigma=1025',true,'yuv420p',/gblur sigma/],['gblur=steps=0',true,'yuv420p',/gblur steps/],['gblur=steps=7',true,'yuv420p',/gblur steps/],
   ['gblur=planes=16',true,'yuv420p',/gblur planes/],['gblur=sigmaV=-2',true,'yuv420p',/gblur sigmaV/],['gblur=sigma=abc',true,'yuv420p',/gblur sigma/],['gblur=foo=1',true,'yuv420p',/Unsupported gblur option/],
   ['gblur=1:2:3:4:5',true,'yuv420p',/option|Missing/i],['gblur=enable=1',false,'yuv420p',/timeline/],['gblur',false,'rgba',/gbrap/],
   ['convolution=0m=1 2',true,'yuv420p',/must be odd/],['convolution=3m=1 2 3 4',true,'yuv420p',/must be odd/],['convolution=0m=',true,'yuv420p',/must be odd/],['convolution=1m=1 2 3 4 5',true,'yuv420p',/9, 25 or 49/],
   [`convolution=2m=${Array(11).fill('1').join(' ')}`,true,'yuv420p',/9, 25 or 49/],['convolution=0bias=1',true,'yuv420p',/identity/],['convolution=2rdiv=0.5',true,'yuv420p',/identity/],[`convolution=0m=${Array(25).fill(0).map((_,i)=>i===12?1:0).join(' ')}:0bias=2`,true,'gray',/identity/],['convolution=0mode=3',true,'yuv420p',/0mode/],['convolution=1mode=foo',true,'yuv420p',/1mode/],['convolution=0rdiv=-1',true,'yuv420p',/0rdiv/],
   ['convolution=2bias=-0.5',true,'yuv420p',/2bias/],['convolution=0rdiv=3000000000',true,'yuv420p',/0rdiv/],['convolution=4m=1',true,'yuv420p',/Unsupported convolution option/],['convolution=enable=1',false,'yuv420p',/timeline/],
   ['convolution',false,'rgba',/gbrap/],['convolution=0m=1 1 1 1 1 1 1 1 1',false,'gray10le',/gray10le|not supported|not implemented/],['gblur',false,'gray10le',/gray10le|not supported|not implemented/],
  ];
  for(const [filter,nativeFails,format,message]of cases)for(const mode of ['linear','graph','stream','actor','timed'] as const){
   const path=format==='rgba'?'/rgba':format==='gray10le'?'/p10':'/yuv',stream=mode==='stream',inputs=(prefix:string)=>stream?[...source(prefix+path,format),...source(prefix+path,format)]:source(prefix+path,format);
   const after=mode==='linear'?['-vf',filter]:['-filter_complex',stream?`[0:v]${filter}[o];[1:v]nullsink`:`[0:v]${filter}[o]`,'-map','[o]'],tail=[...(mode==='actor'||mode==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[]),'-c:v','rawvideo','-f','rawvideo'];
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs(root),...after,...tail,join(root,'out.raw')],{timeout:10000});
   if(nativeFails){expect(native.status,`${mode} ${filter}`).not.toBe(0);expect(spawnSync('test',['-s',join(root,'out.raw')]).status,`${mode} ${filter}`).not.toBe(0);}else expect(native.status,`${mode} ${filter} ${native.stderr}`).toBe(0);
   rmSync(join(root,'out.raw'),{force:true});
   const io=memory(files),engine=mode==='actor'||mode==='timed'?timed(io.filesystem,mode==='timed'?'pull':'activation'):media(io.filesystem);
   const result=await engine.exec(['-y',...inputs(''),...after,...tail,'/out']);
   expect(result.exitCode,`${mode} ${filter}`).not.toBe(0);expect(io.opened,`${mode} ${filter}`).toBe(0);expect(io.published.size).toBe(0);expect(JSON.stringify(result.diagnostics),`${mode} ${filter}`).toMatch(message);count++;
  }
  expect(count).toBe(cases.length*5);
 }finally{rmSync(root,{recursive:true,force:true});}
},180000);
it('negotiates every accepted source as native does and refuses the packed-alpha gbrap picks before output on every path',async({signal})=>{
 // Native converts packed RGB with alpha to gbrap, which has no frame storage here: refused by name on every path and CLI backend.
 for(const vf of ['gblur','gblur=sigma=3:planes=1','convolution',`convolution=${sharpen}`]){
  const outcome=await nativeNegotiationOutcome(vf,negotiationSources,signal);
  expect(outcome.refused,vf).toEqual({argb:'gbrap',rgba:'gbrap',abgr:'gbrap',bgra:'gbrap'});
  expect(outcome.matched,vf).toEqual({yuv420p:'yuv420p',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'gbrp',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
  expect(outcome.checks,vf).toBe(89);
 }
},300000);
