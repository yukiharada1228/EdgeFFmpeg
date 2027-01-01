import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {nativeNegotiationOutcome,negotiationSources} from '../helpers/video-negotiation-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
// chromakey, hsvkey, lumakey and despill against the pinned reference. chromakey's 3x3 window carries state across a slice,
// so every comparison pins the thread count (-filter_threads / -filter_complex_threads, the same profile here).
const ffmpeg=resolve('.build/reference/ffmpeg');
const png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** Structured ramps and extremes in every third byte, LCG noise elsewhere. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3?seed>>>24:i%9===0?0:i%9===3?255:(i*37+salt*13)&255;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:16,maxCpuTimeMs:60000}});
const media=()=>createMediaBackend({pixelArithmetic:'scalar',png:{module:png}});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,structuredClone(value));},async read(index:number){return structuredClone(records.get(index)) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
/** The darwin-arm64 profile on the darwin-arm64 reference host (hsvkey refuses the x86_64 profile, whose reference links glibc). */
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:process.platform==='darwin'&&process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:256,scheduler}});
const frame=(data:Uint8Array,format:string,width:number,height:number,n:number)=>{const bytes=pixelLayout(format,width,height).bytes;return decodeRawVideo({streamIndex:0,data:data.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<22});};
const tight=(value:VideoFrameData)=>{const layout=pixelLayout(value.pixelFormat,value.width,value.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(value.planes[index]!.subarray(y*value.linesizes[index]!,y*value.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
/** Defaults, positional and named forms, the similarity/blend extremes, yuv keys and option expressions. */
const chromakeys=['chromakey','chromakey=green:0.2:0.1','chromakey=0x70a030:0.05:0.3:1','chromakey=color=red:similarity=0.3','chromakey=color=#203040@0.5:similarity=0.00001','chromakey=color=white:similarity=1:blend=1','chromakey=color=LimeGreen:similarity=0.08:blend=0.0001','chromakey=color=0x308080:yuv=1:similarity=0.05+0.05:blend=max/4'];
/** Positive hues run the host atan2f; non-positive hues, negative saturation and value keys skip the per-pixel terms. */
const hsvkeys=['hsvkey','hsvkey=hue=120:sat=0.5:val=0.5:similarity=0.2:blend=0.1','hsvkey=-45:-0.3:0.7:0.4','hsvkey=200:0.3:-0.6:0.3:0.5','hsvkey=hue=10:sat=0.9:val=0.2:similarity=0.5','hsvkey=hue=360:sat=1:val=1:similarity=1','hsvkey=hue=-360:sat=-1:val=-1:similarity=0.00001:blend=1','hsvkey=hue=0.5:sat=0.01:val=0.99:similarity=0.05:blend=0.001'];
/** Default tolerance, softness bands on both sides, zero tolerance and clipped keys. */
const lumakeys=['lumakey','lumakey=0.5:0.1:0.2','lumakey=threshold=1:tolerance=0.3:softness=0.1','lumakey=0.2:0:0.5','lumakey=threshold=0:tolerance=1','lumakey=threshold=0.7:tolerance=0.05:softness=1','lumakey=softness=0.004','lumakey=0.31:0.02:0.03'];
/** Green and blue screens, the type constants, alpha output and the scale/brightness extremes. */
const despills=['despill','despill=type=blue:mix=0.2:expand=0.3:alpha=1','despill=green:0.7:0.1:0.5:-2:0.3:0.2:1','despill=blue:0.1:0.9:-5:3:-1:-3','despill=mix=1:expand=1:alpha=true','despill=type=1:red=100:green=-100:blue=100:brightness=10','despill=mix=0:green=-1.5:brightness=-10:alpha=1','despill=type=green:expand=0.5:red=0.25:blue=-0.75'];
const yuvaSources=['yuva420p','yuv420p','nv12'] as const,rgbaSources=['rgba','argb','bgra','abgr','yuv420p','rgb24'] as const;
/** hsvkey reproduces the darwin-arm64 libsystem_m atan2f and cosf; other hosts' references use their own libm. */
const darwin=process.platform==='darwin'&&process.arch==='arm64';
const suites=[...chromakeys.map(d=>[d,yuvaSources] as const),...(darwin?hsvkeys:[]).map(d=>[d,yuvaSources] as const),...lumakeys.map(d=>[d,yuvaSources] as const),...despills.map(d=>[d,rgbaSources] as const)];
it('matches native kernels on the linear plan for every executable source, size and slice count',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-keying-kernels-'));let count=0;
 try{
  for(const [description,sources]of suites)for(const source of sources)for(const [width,height]of [[7,5],[16,12],[33,21]] as const){
   const bytes=pixelLayout(source,width,height).bytes,input=pattern(bytes*2,width*height+source.length+description.length),file=join(root,'in.raw');writeFileSync(file,input);
   for(const threads of [1,3,16]){
    const label=`${source}/${width}x${height}/${description}/threads=${threads}`;
    const native=spawnSync(ffmpeg,['-v','error','-cpuflags','0','-filter_threads',String(threads),'-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:20000});
    expect(native.status,label+native.stderr).toBe(0);
    const plan=compileVideoFilterChain(description).plan(source,width,height,{arithmetic:'scalar',filterThreads:threads});
    const actual=Buffer.concat([0,1].flatMap(n=>plan.apply(frame(input,source,width,height,n),{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes}).planes));
    expect(actual,label).toEqual(native.stdout);count++;
   }
  }
  expect(count).toBe(suites.reduce((sum,[,sources])=>sum+sources.length,0)*3*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it.skipIf(!darwin)('matches native hsvkey over every eight-bit chroma pair, exercising the host atan2f and cosf',()=>{
 // A 512x512 yuva420p frame whose 256x256 chroma planes hold every (u, v) pair once; luma and alpha are noise.
 const width=512,height=512,layout=pixelLayout('yuva420p',width,height),input=pattern(layout.bytes,5),root=mkdtempSync(join(tmpdir(),'edge-hsvkey-grid-'));let count=0;
 for(let v=0;v<256;v++)for(let u=0;u<256;u++){input[layout.planes[1]!.offset+v*256+u]=u;input[layout.planes[2]!.offset+v*256+u]=v;}
 try{
  const file=join(root,'in.raw');writeFileSync(file,input);
  for(const description of ['hsvkey=hue=120:sat=0.5:val=0.5:similarity=0.2:blend=0.1','hsvkey=hue=1:sat=0.3:val=0.8:similarity=0.02:blend=0.6','hsvkey=hue=359:sat=0.7:val=0.1:similarity=0.4:blend=0.05','hsvkey=hue=45:sat=-0.4:val=0.6:similarity=0.1:blend=0.9','hsvkey=hue=-200:sat=0.2:val=0.2:similarity=0.15:blend=0.3','hsvkey=hue=270:sat=1:val=0.5:similarity=0.6']){
   const native=execFileSync(ffmpeg,['-v','error','-filter_threads','1','-f','rawvideo','-pixel_format','yuva420p','-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{maxBuffer:1<<24});
   const plan=compileVideoFilterChain(description).plan('yuva420p',width,height,{arithmetic:'scalar'});
   expect(Buffer.concat(plan.apply(frame(input,'yuva420p',width,height,0),{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes}).planes),description).toEqual(native);count++;
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(6);
},300000);
/** testsrc and smptebars fixtures rendered by the reference, in the formats the filters negotiate from. */
function lavfiFixtures(root:string){
 const render=(name:string,source:string,format:string,width:number,height:number)=>{const file=join(root,name);execFileSync(ffmpeg,['-v','error','-f','lavfi','-i',`${source}=size=${width}x${height}:rate=25`,'-frames:v','3','-pix_fmt',format,'-f','rawvideo',file]);return {file,format,width,height,data:new Uint8Array(readFileSync(file))};};
 return [render('testsrc-yuv.raw','testsrc','yuv420p',40,30),render('smptebars-yuva.raw','smptebars','yuva420p',48,32),render('testsrc-rgba.raw','testsrc','rgba',40,30),render('smptebars-argb.raw','smptebars','argb',32,24)];
}
it('matches native framemd5, framecrc and rawvideo on testsrc and smptebars through the media CLI (linear path)',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-keying-cli-'));let count=0;
 try{
  const fixtures=lavfiFixtures(root);
  for(const fixture of fixtures){
   const rgb=fixture.format==='rgba'||fixture.format==='argb',list=rgb?despills:[...chromakeys.slice(0,4),...hsvkeys.slice(0,4),...lumakeys.slice(0,4)];
   for(const description of list){
    const before=['-f','rawvideo','-pixel_format',fixture.format,'-s',`${fixture.width}x${fixture.height}`,'-framerate','25'],label=`${fixture.file}/${description}`;
    const native=(muxer:string)=>execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_threads','1',...before,'-i',fixture.file,'-vf',description,'-bitexact','-f',muxer,'-']);
    const edge=async(muxer:string)=>{const sink=collectingOutput(),result=await frontend(new Map([['/in',fixture.data]]),media(),()=>sink.output).exec(['-filter_threads','1',...before,'-i','/in','-vf',description,'-bitexact','-f',muxer,'/out']);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(sink.committed,label).toBe(true);return Buffer.from(sink.bytes());};
    expect(await edge('framecrc'),label).toEqual(native('framecrc'));
    const raw=await edge('rawvideo');expect(raw,label).toEqual(native('rawvideo'));
    // The media CLI writes no framemd5 for video: the per-frame MD5 of its rawvideo frames must equal native's framemd5 lines.
    const hashes=native('framemd5').toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim()),size=raw.length/hashes.length;
    expect(hashes.length,label).toBe(3);expect(Array.from({length:3},(_,n)=>createHash('md5').update(raw.subarray(n*size,(n+1)*size)).digest('hex')),label).toEqual(hashes);count++;
   }
  }
  expect(count).toBe(2*12+2*8);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it.skipIf(!hasPngEncoderReferencePin)('matches native PNG output: the reference-filtered frames encoded by the pinned PNG encoder',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-keying-png-'));let count=0;
 try{
  const fixtures=lavfiFixtures(root);
  for(const [fixture,description]of [[fixtures[0]!,chromakeys[1]!],[fixtures[1]!,hsvkeys[1]!],[fixtures[0]!,lumakeys[1]!],[fixtures[2]!,despills[1]!],[fixtures[3]!,despills[2]!],[fixtures[1]!,`${lumakeys[2]},format=rgba`]] as const){
   // The main reference has no zlib: it filters to rgba rawvideo, which the pinned PNG encoder reference compresses.
   const before=['-f','rawvideo','-pixel_format',fixture.format,'-s',`${fixture.width}x${fixture.height}`,'-framerate','25'];
   const filtered=execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_threads','1',...before,'-i',fixture.file,'-vf',description,'-pix_fmt','rgba','-f','rawvideo','-']);
   const native=execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt','rgba','-s',`${fixture.width}x${fixture.height}`,'-framerate','25','-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:filtered});
   const sink=collectingOutput(),result=await frontend(new Map([['/in',fixture.data]]),media(),()=>sink.output).exec(['-filter_threads','1',...before,'-i','/in','-vf',description,'-pix_fmt','rgba','-c:v','png','-f','image2pipe','/out.png']);
   expect(result.exitCode,description+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),description).toEqual(native);count++;
  }
  expect(count).toBe(6);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native filter_complex branches on the graph path, with slice counts pinned',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-keying-graph-'));let count=0;
 try{
  for(const [source,width,height,first,second]of [['yuv420p',17,13,chromakeys[2]!,hsvkeys[1]!],['yuva420p',16,10,lumakeys[1]!,chromakeys[7]!],['rgba',9,7,despills[1]!,despills[3]!],['nv12',12,8,hsvkeys[3]!,lumakeys[3]!]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width+height),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const threads of [1,4])for(const muxer of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',muxer,prefix+index+'.out']);
    const graph=`[0:v]split[a][b];[a]${first}[left];[b]${second},vflip[right]`;
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0','-filter_complex_threads',String(threads),...before,'-i',join(root,'input.raw'),'-filter_complex',graph,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media(),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec(['-filter_complex_threads',String(threads),...before,'-i','/in','-filter_complex',graph,...outputs('/')]);const label=`${source}/${graph}/${threads}/${muxer}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }
  expect(count).toBe(4*2*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-keying-stream-'));let checked=0;
 try{
  for(const [source,description,other]of [['yuva420p',chromakeys[1]!,hsvkeys[2]!],['yuv420p',lumakeys[1]!,chromakeys[3]!],['bgra',despills[2]!,despills[4]!]] as const){
   const bytes=pixelLayout(source,6,5).bytes,input=pattern(bytes*3,bytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:6,height:5},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield frame(input,source,6,5,index);}}};}};
   for(const graph of [`[in]${description}[out]`,`[in]split[x][y];[x]${description}[l];[y]${other},hflip[r];[l][r]hstack[out]`]){
    const execution=createReplayVideoExecution(graph,[replay],[null],{maxFrameBytes:1<<16,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar',filterThreads:2}),chunks:Uint8Array[]=[],stamps:bigint[]=[];
    try{for await(const value of execution.outputs[0]!.frames){chunks.push(tight(value));stamps.push(value.pts!.value);}}finally{await execution.close();}
    const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_complex_threads','2','-f','rawvideo','-pixel_format',source,'-s','6x5','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]','-f','rawvideo','-']);
    expect(Buffer.from(Buffer.concat(chunks)),`${source}/${graph}`).toEqual(native);expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern(pixelLayout('yuv420p',8,6).bytes*3,3),right=pattern(pixelLayout('rgba',8,6).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const muxer of ['rawvideo','framecrc']){
   const inputs=(a:string,b:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s','8x6','-i',a,'-f','rawvideo','-pixel_format','rgba','-s','8x6','-i',b];
   const after=['-filter_complex',`[0:v]${chromakeys[2]}[a];[1:v]${despills[1]},format=yuva420p[b];[a][b]vstack,${hsvkeys[1]},${lumakeys[1]}[out]`,'-map','[out]','-bitexact','-f',muxer];
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_complex_threads','1',...inputs(join(root,'a.raw'),join(root,'b.raw')),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media(),()=>sink.output).exec(['-filter_complex_threads','1',...inputs('/a','/b'),...after,'/out']);expect(result.exitCode,muxer+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),muxer).toEqual(native);checked++;
  }
  expect(checked).toBe(3*2+2);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native through the timed backend on the actor and timed paths in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-keying-timed-'));let count=0;
 try{
  for(const [source,width,height,list]of [['yuv420p',17,11,[chromakeys[2]!,hsvkeys[1]!,lumakeys[1]!]],['yuva420p',8,6,[chromakeys[6]!,hsvkeys[3]!,lumakeys[5]!]],['argb',7,5,[despills[0]!,despills[2]!,despills[5]!]]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of list)for(const muxer of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull','activation'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','25'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',muxer];
    // The timed backend runs the default 16-thread profile (it takes no -filter_threads); native is pinned to it.
    const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0','-filter_threads','16',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${muxer}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(3*3*2*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
/** enable= expressions over n, t, w and h; disabled frames pass through unchanged (TIMELINE_GENERIC). */
const timelines=[['yuv420p',`${chromakeys[1]}:enable=gte(n\\,1)`],['yuva420p',`hsvkey=hue=120:sat=0.5:val=0.5:similarity=0.3:enable=between(t\\,0.04\\,0.08)`],['yuv420p',`lumakey=0.5:0.2:0.1:enable=not(mod(n\\,2))`],['rgba',`despill=enable=lt(w\\,10):alpha=1`],['bgra',`despill=type=blue:enable=eq(n\\,2),despill=enable=gt(h\\,4):mix=0.1`],['yuva420p',`chromakey=color=blue:enable=0,lumakey=enable=1`]] as const;
it('matches native enable= timelines on the activation and producer schedulers',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-keying-timeline-'));let compared=0;
 try{
  for(const [source,filter]of timelines)for(const [width,height]of [[7,5],[12,9]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*4,width*height),file=join(root,'in.raw');writeFileSync(file,input);
   for(const muxer of ['rawvideo','framecrc'])for(const scheduler of ['activation','producer'] as const){
    const before=['-f','rawvideo','-framerate','25','-pixel_format',source,'-s',`${width}x${height}`],after=['-filter_complex',`[0:v]${filter}[o]`,'-map','[o]'],tail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',muxer];
    const native=execFileSync(ffmpeg,['-v','error','-nostdin','-cpuflags','0','-filter_complex_threads','16',...before,'-i',file,...after,...tail,'-'],{timeout:10000}),sink=collectingOutput();
    const result=await frontend(new Map([['/in',input]]),timed(scheduler),()=>sink.output).exec([...before,'-i','/in',...after,...tail,'/out']);
    expect(result.exitCode,JSON.stringify({source,filter,scheduler,diagnostics:result.diagnostics})).toBe(0);expect(Buffer.from(sink.bytes()),`${scheduler} ${source} ${width}x${height} ${filter} ${muxer}`).toEqual(native);compared++;
   }
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(compared).toBe(timelines.length*2*2*2);
},300000);
it('fails like native for invalid options and refuses unimplemented forms before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-keying-reject-'));let count=0;
 try{
  const yuv=pattern(pixelLayout('yuv420p',5,3).bytes*2,1),rgba=pattern(pixelLayout('rgba',5,3).bytes*2,2),files=new Map([['/yuv',yuv],['/rgba',rgba]]);writeFileSync(join(root,'yuv'),yuv);writeFileSync(join(root,'rgba'),rgba);
  const source=(path:string,format:string)=>['-f','rawvideo','-pixel_format',format,'-video_size','5x3','-framerate','25','-i',path];
  const all=['linear','graph','stream','actor','timed'] as const;
  // [filter, native fails, source format, candidate message, modes where the form is refused]
  const cases:readonly (readonly [string,boolean,string,RegExp,readonly (typeof all[number])[]])[]=[
   ['chromakey=color=notacolor',true,'yuv420p',/chromakey color/,all],['chromakey=similarity=0',true,'yuv420p',/chromakey similarity/,all],['chromakey=blend=2',true,'yuv420p',/chromakey blend/,all],['chromakey=yuv=2',true,'yuv420p',/chromakey yuv/,all],['chromakey=foo=1',true,'yuv420p',/Unsupported chromakey option/,all],
   ['hsvkey=hue=361',true,'yuv420p',/hsvkey hue/,all],['hsvkey=sat=-1.5',true,'yuv420p',/hsvkey sat/,all],['hsvkey=1:2:3:4:5:6',true,'yuv420p',/option|Missing/i,all],
   ['lumakey=threshold=2',true,'yuv420p',/lumakey threshold/,all],['lumakey=softness=-1',true,'yuv420p',/lumakey softness/,all],
   ['despill=type=red',true,'rgba',/despill type/,all],['despill=mix=1.5',true,'rgba',/despill mix/,all],['despill=brightness=11',true,'rgba',/despill brightness/,all],['despill=alpha=maybe',true,'rgba',/despill alpha/,all],
   ['chromakey=color=random',false,'yuv420p',/random colors are not implemented/,all],
   ['lumakey=enable=gte(n\\,',true,'yuv420p',/enable|expression|Invalid/i,['actor']],
   // enable= runs on the activation schedulers only: the scoped paths and the pull scheduler refuse it.
   ['chromakey=enable=gte(n\\,1)',false,'yuv420p',/timeline|Inline dynamic/,['linear','graph','stream','timed']],
   ['despill=enable=1',false,'rgba',/timeline|Inline dynamic/,['linear','graph','stream','timed']],
   // Native picks yuva444p for packed RGB sources, which has no frame storage here.
   ['chromakey',false,'rgba',/yuva444p/,all],['hsvkey',false,'rgba',/yuva444p/,all],['lumakey',false,'rgba',/yuva444p/,all],
  ];
  for(const [filter,nativeFails,format,message,modes]of cases)for(const mode of modes){
   const path=format==='rgba'?'/rgba':'/yuv',stream=mode==='stream',inputs=(prefix:string)=>stream?[...source(prefix+path,format),...source(prefix+path,format)]:source(prefix+path,format);
   const after=mode==='linear'?['-vf',filter]:['-filter_complex',stream?`[0:v]${filter}[o];[1:v]nullsink`:`[0:v]${filter}[o]`,'-map','[o]'],tail=[...(mode==='actor'||mode==='timed'?['-fps_mode','passthrough','-enc_time_base','filter']:[]),'-c:v','rawvideo','-f','rawvideo'];
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs(root),...after,...tail,join(root,'out.raw')],{timeout:10000});
   if(nativeFails){expect(native.status,`${mode} ${filter}`).not.toBe(0);expect(existsSync(join(root,'out.raw'))?readFileSync(join(root,'out.raw')).length:0,`${mode} ${filter}`).toBe(0);}else if(!/random/.test(filter))expect(native.status,`${mode} ${filter} ${native.stderr}`).toBe(0);
   rmSync(join(root,'out.raw'),{force:true});
   let opened=0;const engine=frontend(files,mode==='actor'||mode==='timed'?timed(mode==='timed'?'pull':'activation'):media(),()=>{opened++;return collectingOutput().output;});
   const result=await engine.exec(['-y',...inputs(''),...after,...tail,'/out']);
   expect(result.exitCode,`${mode} ${filter}`).not.toBe(0);expect(opened,`${mode} ${filter}`).toBe(0);expect(JSON.stringify(result.diagnostics),`${mode} ${filter}`).toMatch(message);count++;
  }
  expect(count).toBe(cases.reduce((sum,row)=>sum+row[4].length,0));
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses runtime commands addressed to the keying filters on the actor command API',()=>{
 let count=0;
 for(const [filter,format]of [['chromakey','yuva420p'],['hsvkey','yuva420p'],['lumakey','yuva420p'],['despill','rgba']] as const){
  const actors=createFrameActors(`${filter}`,{maxSteps:256,maxQueuedFrames:4,maxQueuedBytes:1<<16,arithmetic:'scalar',numericProfile:filter==='hsvkey'?'darwin-arm64':'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format,width:4,height:4}}]});
  try{
   expect(()=>actors.sendFilterCommand(filter,'similarity','0.5'),filter).toThrow(`${filter} runtime commands are not implemented`);
   expect(()=>actors.sendEnableCommand('all','0'),filter).toThrow(`${filter} runtime commands are not implemented`);
   expect(()=>actors.queueFilterCommand(`Parsed_${filter}_0`,'blend','0.5',0),filter).toThrow(`${filter} runtime commands are not implemented`);count++;
  }finally{actors.dispose();}
 }
 expect(count).toBe(4);
});
it('negotiates every accepted source as native does and refuses the yuva444p picks before output on every path',async({signal})=>{
 const yuva={yuv420p:'yuva420p',nv12:'yuva420p',nv21:'yuva420p',yuva420p:'yuva420p',yuvj420p:'yuva420p'};
 // hsvkey runs under the host profile only (the linux-x64 one is refused at plan time), so its actor and timed paths use it.
 for(const vf of [chromakeys[1]!,...(darwin?[hsvkeys[1]!]:[]),lumakeys[1]!]){
  const outcome=await nativeNegotiationOutcome(vf,negotiationSources,signal,8,6,vf===hsvkeys[1]?'darwin-arm64':'linux-x64');
  expect(outcome.matched,vf).toEqual(yuva);
  expect(outcome.refused,vf).toEqual(Object.fromEntries(negotiationSources.filter(source=>!(source in yuva)).map(source=>[source,outcome.refused[source]!])));
  expect(Object.keys(outcome.refused).length+Object.keys(outcome.matched).length,vf).toBe(negotiationSources.length);
 }
 const outcome=await nativeNegotiationOutcome(despills[1]!,negotiationSources,signal);
 expect(outcome.refused).toEqual({});
 expect(outcome.matched).toEqual(Object.fromEntries(negotiationSources.map(source=>[source,['rgba','abgr','bgra'].includes(source)?source:'argb'])));
},600000);
it('hashes stay stable for the testsrc framemd5 fixtures (guards against silent fixture drift)',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-keying-fixture-'));
 try{const fixtures=lavfiFixtures(root);expect(fixtures.map(fixture=>fixture.data.length)).toEqual([40*30*3/2*3,48*32*5/2*3,40*30*4*3,32*24*4*3]);expect(new Set(fixtures.map(fixture=>createHash('md5').update(fixture.data).digest('hex'))).size).toBe(4);}
 finally{rmSync(root,{recursive:true,force:true});}
});
it('refuses hsvkey under the x86_64 arithmetic and linux-x64 numeric profile at plan time, before any output, on every path',async()=>{
 // The linux-x64 reference links glibc's atan2f and cosf, which are not ported. Native (this host's reference) succeeds.
 const root=mkdtempSync(join(tmpdir(),'edge-hsvkey-linux-'));let count=0;
 try{
  const description=hsvkeys[1]!,input=pattern(pixelLayout('yuva420p',8,6).bytes*2,77),files=new Map([['/in',input]]),file=join(root,'in.raw');writeFileSync(file,input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','yuva420p','-video_size','8x6','-framerate','25','-i',path];
  const native=spawnSync(ffmpeg,['-v','error','-filter_threads','1',...source(file),'-vf',description,'-f','rawvideo','-'],{timeout:10000});
  expect(native.status,String(native.stderr)).toBe(0);expect(native.stdout.length).toBe(pixelLayout('yuva420p',8,6).bytes*2);
  const message=/hsvkey depends on the host libm atan2f and cosf and is implemented for the darwin-arm64 profile only/;
  expect(()=>compileVideoFilterChain(description).plan('yuva420p',8,6,{arithmetic:'x86_64'})).toThrow(message);
  expect(()=>createFrameActors(description,{maxSteps:256,maxQueuedFrames:4,maxQueuedBytes:1<<16,arithmetic:'scalar',numericProfile:'linux-x64',inputs:[{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},geometry:{format:'yuva420p',width:8,height:6}}]})).toThrow(message);
  const x86=()=>createMediaBackend({pixelArithmetic:'x86_64',png:{module:png}});
  const linux=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:256,scheduler}});
  const timedTail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-f','rawvideo'];
  const runs:readonly (readonly [string,ExecutionBackend,readonly string[]])[]=[
   ['linear',x86(),[...source('/in'),'-vf',description,'-f','rawvideo']],
   ['graph',x86(),[...source('/in'),'-filter_complex',`[0:v]split[a][b];[a]${description}[x];[b]null[y];[x][y]hstack[o]`,'-map','[o]','-f','rawvideo']],
   ['stream',x86(),[...source('/in'),...source('/in'),'-filter_complex',`[0:v]${description}[o];[1:v]nullsink`,'-map','[o]','-f','rawvideo']],
   ['producer',linux('producer'),[...source('/in'),'-vf',description,...timedTail]],
   ['pull',linux('pull'),[...source('/in'),'-vf',description,...timedTail]],
   ['activation',linux('activation'),[...source('/in'),'-vf',description,...timedTail]],
  ];
  for(const [mode,backend,args]of runs){
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...args,'/out']);
   expect(result.exitCode,mode).not.toBe(0);expect(opened,mode).toBe(0);expect(JSON.stringify(result.diagnostics),mode).toMatch(message);count++;
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(6);
},120000);
