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
const png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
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
const ffmpeg=resolve('.build/reference/ffmpeg'),formats=['yuv420p','yuv422p','yuv444p','yuva420p','rgb24','bgr24','rgba','bgra','argb','abgr'] as const;
/** The blends are contracted fmadd (double on planar YUV, float on packed RGB) on the reference: the port models that single
 * rounding on every arithmetic profile, so the profile only selects the timed expression numerics. */
const arithmetic=referencePixelArithmetic(),profile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64';
/** Defaults; positionals; odd offsets; boxes clipped at every frame edge (negative x/y, w/h past the frame, int-wrapping sums);
 * t=fill and negative or zero thickness; zero and negative sizes (replaced by the input size); named, hex and @alpha colours,
 * 0xRRGGBBAA alpha, invert; replace on alpha and non-alpha formats; expressions over every variable and fill, cross-referenced
 * rounds and truncation; drawgrid offsets (negative, wrapping), cells and thicknesses. */
const filters=['drawbox','drawbox=1:1:4:3:red:1','drawbox=x=-2:y=5:w=6:h=6:c=0x40c08080:t=fill','drawbox=x=3:y=1:w=iw-5:h=ih/2:c=green@0.77:t=fill','drawbox=x=-1:y=-1:w=iw+2:h=ih+2:t=1:c=yellow',
 'drawbox=x=iw-2:y=ih-3:w=10:h=10:t=2:c=0x123456@0.5','drawbox=x=2147483000:w=2147483000:t=fill','drawbox=y=-2147483600:h=2147483640:t=2147483647:c=white@0.5','drawbox=w=-5:h=-1:t=-3','drawbox=t=0','drawbox=t=-2147483648',
 'drawbox=2:2:3:3:invert:t=1','drawbox=c=invert:replace=1:t=fill','drawbox=c=red@0.3:replace=1:t=2','drawbox=x=1:y=1:w=3:h=3:c=#ff00ff80:replace=1:t=1','drawbox=c=Darkorange@0x80:t=fill','drawbox=c=blue@0:t=fill','drawbox=c=lime@1:t=4',
 'drawbox=x=w/2:w=iw/3:y=h:h=ih/4:c=SkyBlue@0.6','drawbox=x=(iw-w)/2:y=(ih-h)/2:w=iw/2:h=ih/2:c=0xffffff10','drawbox=x=hsub+1:y=vsub*3:w=dar*4:h=sar*3:t=1','drawbox=w=fill-2:h=fill:x=1:y=2:t=fill:c=0x806040c0',
 'drawbox=x=1.9:y=-0.9:w=3.99:h=2.5:t=1.7:c=white','drawbox=x=st(0\\,3)+ld(0):t=1','drawbox=x=w:w=5:t=1',
 'drawgrid','drawgrid=w=3:h=3:t=1:c=white','drawgrid=1:2:4:3:blue@0.5:2','drawgrid=w=iw/2:h=ih/2:c=invert','drawgrid=x=-7:y=-3:w=4:h=3:t=0','drawgrid=x=-2147483648:y=2147483647:w=5:h=4:t=2:c=yellow@0.01',
 'drawgrid=w=2:h=1:t=1:c=Darkorange@0x80:replace=1','drawgrid=x=5:y=3:w=7:h=5:t=fill:c=0x00ff0040','drawgrid=w=1:h=1:t=1:c=red@0.5','drawgrid=width=3:height=2:thickness=1:color=invert:replace=1'];
it('matches native drawbox and drawgrid for every format, odd size and option set on the linear and graph planners',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-matrix-'));let compared=0;
 try{
  for(const format of formats)for(const [width,height]of [[1,1],[2,3],[3,1],[1,5],[17,9],[64,33],[33,70]] as const){
   const input=pattern(format,width,height),file=join(root,'in.raw');writeFileSync(file,input);
   const frames=decode(format,width,height,input,2);
   // The graph parser takes a bounded number of labels: the split fans out to at most 18 branches per run.
   for(let start=0;start<filters.length;start+=18){
   const batch=filters.slice(start,start+18);
   const graph=`[0:v]split=${batch.length}${batch.map((_,i)=>`[s${i}]`).join('')};`+batch.map((filter,i)=>`[s${i}]${filter}[o${i}]`).join(';');
   execFileSync(ffmpeg,['-y','-v','error','-nostdin','-filter_complex_threads','1',...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-filter_complex',graph,...batch.flatMap((_,i)=>['-map',`[o${i}]`,'-f','rawvideo',join(root,`a${i}.raw`)])],{timeout:60000});
   const plan=compileVideoFilterGraph(graph).plan({format,width,height},batch.map(()=>null),{arithmetic}),graphOutputs=frames.map(frame=>plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:1<<22,maxResidentBytes:1<<24}));
   for(const [i,filter]of batch.entries()){
    const native=Buffer.from(readFileSync(join(root,`a${i}.raw`))),linear=compileVideoFilterChain(filter).plan(format,width,height,{arithmetic}),label=`${format} ${width}x${height} ${filter}`;
    expect(Buffer.concat(frames.map(frame=>tight(linear.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0})))),`linear ${label}`).toEqual(native);
    expect(Buffer.concat(graphOutputs.map(outputs=>tight(outputs[i]!))),`graph ${label}`).toEqual(native);compared+=2;
   }
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(2*filters.length*formats.length*7);
},900000);
/** Every sample value under every alpha byte (0xRRGGBBAA) for three colours with t=fill: the double fmadd of draw_region on
 * yuv444p, its repeated chroma blends on yuv420p (each chroma sample blended once per covered luma sample) and yuva420p, and the
 * float fmaddf of draw_region_rgb_packed on rgb24 and bgra (alpha byte untouched). */
const sweep=[0x000000,0xffffff,0x3c9be1].flatMap(rgb=>Array.from({length:256},(_,alpha)=>`drawbox=t=fill:c=0x${rgb.toString(16).padStart(6,'0')}${alpha.toString(16).padStart(2,'0')}`));
it('matches native over every sample value and alpha byte of the planar double and packed float blends',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-sweep-'));let compared=0;
 try{
  for(const format of ['yuv444p','yuv420p','yuva420p','rgb24','bgra'] as const){
   const width=256,height=4,layout=pixelLayout(format,width,height),input=new Uint8Array(layout.bytes);
   for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++)input[plane.offset+y*plane.rowBytes+x]=(index*85+x*(y%2?255:1)+y*31)&255;
   const file=join(root,'in.raw');writeFileSync(file,input);const [frame]=decode(format,width,height,input,1);
   for(let start=0;start<sweep.length;start+=48){
    const batch=sweep.slice(start,start+48),graph=`[0:v]split=${batch.length}${batch.map((_,i)=>`[s${i}]`).join('')};`+batch.map((filter,i)=>`[s${i}]${filter}[o${i}]`).join(';');
    execFileSync(ffmpeg,['-y','-v','error','-nostdin',...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-filter_complex',graph,...batch.flatMap((_,i)=>['-map',`[o${i}]`,'-f','rawvideo',join(root,`a${i}.raw`)])],{timeout:60000});
    for(const [i,filter]of batch.entries()){
     const native=Buffer.from(readFileSync(join(root,`a${i}.raw`)));
     expect(Buffer.from(tight(compileVideoFilterChain(filter).plan(format,width,height,{arithmetic}).apply(frame!,{maxFrameBytes:1<<20,maxStateBytes:0}))),`${format} ${filter}`).toEqual(native);compared++;
    }
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(5*sweep.length);
},600000);
/** Native's framemd5 lines carry the MD5 of each output frame; the project writes no video framemd5, so the hashes are compared with
 * the MD5 of the frames EdgeFFmpeg produces. */
it('matches the per-frame MD5 of native framemd5 output on yuv420p, yuv444p, rgb24 and rgba',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-framemd5-'));let compared=0;
 const picked=filters.filter((_,i)=>i%3===0);
 try{
  for(const format of ['yuv420p','yuv444p','rgb24','rgba'] as const)for(const [width,height]of [[33,70],[64,48]] as const){
   const input=pattern(format,width,height,4),file=join(root,'in.raw');writeFileSync(file,input);const frames=decode(format,width,height,input,4);
   for(const filter of picked){
    const native=execFileSync(ffmpeg,['-v','error','-nostdin',...base,'-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',filter,'-c:v','rawvideo','-bitexact','-f','framemd5','-'],{timeout:10000}).toString();
    const hashes=native.split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim());expect(hashes).toHaveLength(4);
    const plan=compileVideoFilterChain(filter).plan(format,width,height,{arithmetic});
    expect(frames.map(frame=>createHash('md5').update(tight(plan.apply(frame,{maxFrameBytes:1<<16,maxStateBytes:0}))).digest('hex')),`${format} ${width}x${height} ${filter}`).toEqual(hashes);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(4*2*picked.length);
},300000);
const cliFilters=['drawbox','drawbox=x=-1:y=2:w=5:h=9:c=red@0.4:t=2','drawbox=1:1:3:3:invert:fill,hflip','drawgrid=w=3:h=2:c=0x20e0a0c0:replace=1','drawgrid=x=1:y=-1:w=4:h=4:t=1:c=white@0.5,drawbox=x=(iw-w)/2:w=iw/2:t=1'];
it('matches native rawvideo and framecrc bytes through the -vf, -filter_complex, multi-input and timed backend CLIs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-cli-'));let compared=0;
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
/** The activation schedulers configure the link with its sample aspect ratio: sar and dar read the setsar value as native does
 * (setsar is not implemented on the pull scheduler). */
it('matches native sar and dar expressions after setsar on the timed backends',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-sar-'));let compared=0;
 try{
  for(const format of ['yuv420p','rgb24'] as const){
   const input=pattern(format,16,8,2),file=join(root,'in.raw');writeFileSync(file,input);
   for(const filter of ['setsar=3/2,drawbox=w=sar*4:h=dar*2:t=1:c=red','setsar=1/3,drawgrid=w=dar*3+1:h=6*sar+1:c=white@0.5'])for(const mode of ['actor','producer'] as const){
    const before=[...base,'-pixel_format',format,'-s','16x8'],after=['-filter_complex',`[0:v]${filter}[o]`,'-map','[o]'],tail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f','rawvideo'];
    const native=execFileSync(ffmpeg,['-v','error','-nostdin',...before,'-i',file,...after,...tail,'-'],{timeout:10000});
    const io=memory(new Map([['/in',input]])),result=await timed(io.filesystem,mode==='actor'?'activation':'producer').exec([...before,'-i','/in',...after,...tail,'/out']);
    expect(result.exitCode,JSON.stringify({format,filter,mode,diagnostics:result.diagnostics})).toBe(0);
    expect(Buffer.from(io.published.get('/out')!),`${mode} ${format} ${filter}`).toEqual(native);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(2*2*2);
},300000);
/** enable= expressions over n, t, w and h; disabled frames pass through unchanged (TIMELINE_GENERIC). */
const timelineFilters=['drawbox=1:1:3:3:red:enable=gte(n\\,1)','drawgrid=enable=between(t\\,0.04\\,0.08):w=3:h=3','drawbox=t=fill:c=blue@0.5:enable=not(mod(n\\,2))','drawgrid=c=white:enable=lt(w\\,10)','drawbox=enable=0:c=red,hflip','drawbox=t=1:enable=eq(n\\,3),drawgrid=w=2:h=2:enable=gt(h\\,4)'];
it('matches native enable= timelines on the activation and producer schedulers',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-timeline-'));let compared=0;
 try{
  for(const format of ['yuv420p','yuv444p','rgba'] as const)for(const [width,height]of [[5,4],[17,9]] as const){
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
it('matches native replayed drawbox and drawgrid branches frame by frame',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-stream-'));let checked=0;
 try{
  for(const format of formats){
   const frameBytes=pixelLayout(format,5,4).bytes,input=pattern(format,5,4,3),file=join(root,'in.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format,width:5,height:4},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decodeRawVideo({streamIndex:0,data:input.slice(index*frameBytes,(index+1)*frameBytes),pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width:5,height:4},{maxFrameBytes:4096});}}};}};
   for(const graph of ['[in]drawbox[out]','[in]drawbox=1:1:2:2:red@0.5:1,hflip[out]','[in]split[x][y];[x]drawgrid=w=2:h=2[l];[y]drawbox=-1:-1:4:9:invert:1[r];[l][r]hstack[out]','[in]split[x][y];[x]transpose=clock,drawgrid=c=white@0.3[l];[y]nullsink;[l]null[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[null],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(tight(frame));stamps.push(frame.pts!.value);}}finally{await execution.close();}
    const native=execFileSync(ffmpeg,['-v','error','-nostdin',...base,'-pixel_format',format,'-s','5x4','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]','-f','rawvideo','-']);
    expect(Buffer.from(Buffer.concat(chunks)),`${format} ${graph}`).toEqual(native);expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(checked).toBe(formats.length*4);
},180000);
it('matches native on BMP, QOI and PNG image-pipe inputs through the media backend',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-image-'));let compared=0;
 try{
  for(const [format,width,height]of [['rgb24',17,9],['gray',5,3],['rgb24',1,1],['gray',2,3]] as const){
   const raw=pattern(format,width,height,1),rawFile=join(root,'in.raw');writeFileSync(rawFile,raw);
   for(const codec of ['bmp','qoi','png'] as const){
    if(codec==='qoi'&&format==='gray')continue;if(codec==='png'&&!(hasPngEncoderReferencePin&&hasPngReferencePin))continue;
    const image=codec==='png'?execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:raw}):execFileSync(ffmpeg,['-v','error','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',rawFile,'-c:v',codec,'-f','image2pipe','pipe:1']);
    const imageFile=join(root,codec);writeFileSync(imageFile,image);
    for(const filter of ['drawbox','drawbox=1:1:3:2:red@0.5:1','drawgrid=w=2:h=2:c=invert'])for(const muxer of ['rawvideo','framecrc']){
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
it('fails like native for invalid options and expressions and refuses unimplemented forms and formats before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-drawbox-reject-'));let count=0;
 try{
  // Two 5x3 frames; yuv440p (3*15 bytes) has no frame layout here.
  const noise=(length:number)=>Uint8Array.from({length},(_,i)=>(i*89+13)&255);
  const sources=new Map([['yuv420p',pattern('yuv420p',5,3,2)],['yuv440p',noise(2*45)],['rgba',pattern('rgba',5,3,2)]]);
  for(const [name,data]of sources)writeFileSync(join(root,name),data);
  const files=new Map([...sources].map(([name,data])=>[`/${name}`,data] as const));
  const source=(path:string,format:string)=>['-f','rawvideo','-pixel_format',format,'-video_size','5x3','-framerate','25','-i',path];
  // [filter, native fails, source format, candidate message, modes where the form is refused (all five by default)]
  const all=['linear','graph','stream','actor','timed'] as const;
  const cases:readonly (readonly [string,boolean,string,RegExp,readonly (typeof all[number])[]])[]=[
   ['drawbox=c=foo',true,'yuv420p',/Cannot find color 'foo'/,all],['drawbox=c=0x12345',true,'yuv420p',/Invalid 0xRRGGBB/,all],['drawgrid=c=red@2',true,'rgba',/Invalid alpha value/,all],
   ['drawbox=zz=1',true,'yuv420p',/Option not found/,all],['drawgrid=box_source=a',true,'yuv420p',/Option not found/,all],['drawbox=replace=2',true,'yuv420p',/Invalid argument/,all],
   ['drawbox=box_source=zz',true,'yuv420p',/Error box source/,all],['drawbox=1:2:3:4:red:5:1:x:9',true,'yuv420p',/No option name/,all],
   ['drawbox=x=foo',true,'yuv420p',/expression 'foo'/,all],['drawbox=x=0/0',true,'rgba',/expression '0\/0'/,all],['drawbox=x=w:w=x',true,'yuv420p',/expression 'w'/,all],['drawgrid=t=t',true,'yuv420p',/expression 't'/,all],
   ['drawgrid=h=(',true,'rgba',/expression '\('/,all],['drawbox=t=1:enable=gte(n\\,',true,'yuv420p',/enable|expression|Invalid/i,['actor']],
   // Native accepts these; they are refused.
   ['drawbox=x=1e10',false,'yuv420p',/int range/,all],['drawgrid=t=-1/0',false,'yuv420p',/int range/,all],['drawbox=x=w:w=fill',false,'rgba',/int range or NaN/,all],
   ['drawbox=x=time(0)',false,'yuv420p',/'time'/,all],['drawbox=w=random(1)*4',false,'yuv420p',/'random'/,all],['drawgrid=c=random',false,'yuv420p',/random/,all],
   ['drawbox=box_source=side_data_detection_bboxes',false,'yuv420p',/box_source/,all],['drawgrid=threads=2',false,'yuv420p',/generic option threads/,all],
   [`drawbox=x=${Array(70).fill('1').join('+')}`,false,'yuv420p',/evaluator's bounds/,all],[`drawgrid=y=${'0'.repeat(300)}1`,false,'yuv420p',/evaluator's bounds/,all],
   // enable= runs on the activation schedulers only: the scoped paths and the pull scheduler refuse it.
   ['drawbox=t=1:enable=gte(n\\,1)',false,'yuv420p',/timeline|Inline dynamic/,['linear','graph','stream','timed']],
   // Negotiated formats without frame storage here.
   ['drawbox',false,'yuv440p',/yuv440p/,all],['drawgrid=t=2',false,'yuv440p',/yuv440p/,all],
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
it('negotiates every accepted source as native does, legacy yuvj sources included',async({signal})=>{
 for(const vf of ['drawbox','drawgrid=w=3:h=3','drawbox=1:1:2:2:red@0.5:fill']){
  const outcome=await nativeNegotiationOutcome(vf,negotiationSources,signal);
  // Every accepted source runs with native's bytes on every path: packed RGB(A) keeps its layout, gray and gbrp convert to rgb24,
  // NV12/NV21 to yuv420p, and the legacy yuvj sources (linear chains only, the only path they exist on) keep their JPEG-range
  // names, stored as their planar YUV sibling; the colour is always the CCIR conversion.
  expect(outcome.refused,vf).toEqual({});
  expect(outcome.matched,vf).toEqual({yuv420p:'yuv420p',rgb24:'rgb24',bgr24:'bgr24',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'rgb24',nv12:'yuv420p',nv21:'yuv420p',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra',yuva420p:'yuva420p',gbrp:'rgb24',yuvj420p:'yuvj420p',yuvj422p:'yuvj422p',yuvj444p:'yuvj444p'});
  expect(outcome.checks,vf).toBe(73);
 }
},300000);
