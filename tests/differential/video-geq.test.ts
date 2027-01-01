import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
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
const ffmpeg=resolve('.build/reference/ffmpeg'),EOF=-541478725;
/** Every executable member of the two vf_geq.c lists. */
const yuvFormats=['yuv444p','yuv422p','yuv420p','yuva420p','gray'] as const;
/** Frame-invariant expressions are slice-independent; the reference still runs one filter thread where a case says so. */
const single=['-filter_threads','1'];
/** Structured ramps and extremes in even bytes, LCG noise in odd bytes. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%2?seed>>>24:i%10===0?0:i%10===2?255:(i*37+salt*13)&255;});};
const tight=(frame:VideoFrameData)=>{const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);return Buffer.concat(layout.planes.flatMap((plane,index)=>Array.from({length:plane.height},(_,row)=>frame.planes[index]!.subarray(row*frame.linesizes[index]!,row*frame.linesizes[index]!+plane.rowBytes))));};
const decode=(input:Uint8Array,format:string,width:number,height:number,n:number,timeBase={num:1n,den:25n})=>{const bytes=pixelLayout(format,width,height).bytes;return decodeRawVideo({streamIndex:0,data:input.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase,flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<18});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<23,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:30000}});
const media=()=>createMediaBackend({pixelArithmetic:'scalar'});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,value);},async read(index:number){return records.get(index) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'darwin-arm64',maxEvents:128,scheduler}});
/** Frame-invariant YCbCr expressions: the issue's gaussian vignette, bilinear and nearest sampling at fractional, negative and
 * out-of-frame positions, every plane function, the summed-area integrals with their mirrored edges, the chroma fallbacks, the
 * alpha default (0: init formats it before bps is set), W/H/SW/SH, libm calls with darwin ports, pow, and
 * the int conversion of negative, huge and NaN values. */
const invariant=[
 'geq=lum=255*gauss((X/W-0.5)*3)*gauss((Y/H-0.5)*3)/gauss(0)/gauss(0):cb=128:cr=128',
 'geq=lum_expr=lum(X\\,Y)',
 'geq=lum=p(X/2.3\\,Y*0.7+0.3):cb=cb(X+0.5\\,Y-0.25)',
 'geq=lum=p(W-1-X\\,Y):cr=p(X\\,H-1-Y):interpolation=nearest',
 'geq=lum(X*1.7-3\\,Y/3+0.5):i=n',
 'geq=lum=lumsum(X\\,Y)/(X+1)/(Y+1):cb=psum(X+3\\,Y-2)/7:cr=psum(X-W\\,Y+H)/9',
 'geq=lum=(lumsum(X+2\\,Y+2)-lumsum(X-3\\,Y+2)-lumsum(X+2\\,Y-3)+lumsum(X-3\\,Y-3))/25',
 'geq=lum=psum(X*3\\,-Y*2)/50+psum(nan\\,Y)',
 'geq=X*SW*16+Y*SH*8:a=alpha(X\\,Y)/2',
 'geq=lum=-1:cb=1e10:cr=-1e10',
 'geq=lum=0/0:cb=300.7:cr=-0.5',
 'geq=lum=cb(X\\,Y)+cr(X\\,Y)/2+alpha(X\\,Y):cb=lum(X*2\\,Y*2)',
 'geq=lum=128+100*sin(X/3)*cos(Y/2)+log(X+1)+exp(Y/10)+hypot(X\\,Y)+atan2(Y\\,X+1)+tan(X/20)',
 'geq=lum=pow(X+1\\,1.5)+(Y/3)^2+squish(X/10)*50',
 'geq=lum=if(gt(X\\,W/2)\\,lum(X\\,Y)\\,255-lum(X\\,Y)):cb=clip(cb(X\\,Y)*2-128\\,16\\,240):cr=between(X\\,2\\,4)*200',
 'geq=lum=H*W:cb=W:cr=H',
] as const;
it('matches native geq on every executable format, size and frame-invariant expression on the linear plan',()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-geq-kernel-'));let accepted=0;
 try{
  const run=(format:string,description:string,width:number,height:number,threads:readonly string[])=>{
   const input=pattern(pixelLayout(format,width,height).bytes*2,width*height+description.length),file=join(root,'input.raw');writeFileSync(file,input);
   const label=`${format}/${width}x${height}/${description}/${threads.join(' ')}`;
   const native=spawnSync(ffmpeg,['-v','error',...threads,'-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:20000});expect(native.error,label).toBeUndefined();expect(native.status,label+native.stderr).toBe(0);
   const plan=compileVideoFilterChain(description).plan(format,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe(format);
   const actual=Buffer.concat([0,1].map(n=>tight(plan.apply(decode(input,format,width,height,n),{maxFrameBytes:1<<18,maxStateBytes:plan.stateBytes}))));
   expect(actual,label).toEqual(native.stdout);accepted++;
  };
  for(const format of yuvFormats)for(const [width,height]of [[7,5],[6,4],[13,9],[1,1]] as const)for(const description of invariant)run(format,description,width,height,single);
  // RGB mode: gbrp with its g/b/r functions, the g(X,Y)/b(X,Y)/r(X,Y) defaults and the sums.
  for(const [width,height]of [[7,5],[6,4],[13,9]] as const)for(const description of ['geq=r=b(X*1.1\\,Y):g=g(X\\,Y)/2:b=r(X\\,Y)+300','geq=r=255-r(X\\,Y)','geq=g=gsum(X\\,Y)/(X+1)/(Y+1):b=bsum(X-1\\,Y+1)/4:r=psum(X\\,Y)-psum(X-1\\,Y)','geq=b=p(X/2\\,Y/2):i=nearest:a=7'])run('gbrp',description,width,height,single);
  // Default filter threads: the slices of a frame-invariant expression never change bytes.
  for(const description of invariant.slice(0,6))run('yuv420p',description,48,40,[]);
  // av_expr_parse strips whitespace, so a split sum name still reads (and computes) the luma sums.
  for(const description of ['geq=lum=lum sum(X\\,Y)/(X+1):cb=128:cr=128','geq=lum=ps um(X\\,Y)/(Y+1):cb=lum sum(X\\,Y)/9:cr=p (X\\,Y)'])run('yuv420p',description,6,4,single);
  expect(accepted).toBe(yuvFormats.length*4*invariant.length+3*4+6+2);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native geq CLI rawvideo and framecrc on the linear path, including implicit conversions',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',7,5],['yuv422p',6,4],['bgr24',5,3],['nv12',6,4],['gray',5,3],['rgb24',4,4]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width*height),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-geq-cli-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['geq=lum=255*gauss((X/W-0.5)*3)*gauss((Y/H-0.5)*3)/gauss(0)/gauss(0):cb=128:cr=128','geq=lum=p(X+0.5\\,Y):cb=255-cb(X\\,Y)','geq=r=g(X\\,Y):g=b(X\\,Y):b=r(X\\,Y)'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf',description,'-bitexact','-f',format],native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...single,...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,media(),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);const label=`${source}/${width}x${height}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed).toBe(true);count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(6*3*2);
},300000);
it('matches native geq filter_complex branches on the graph path in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();let count=0;
 for(const [source,width,height]of [['yuv420p',7,5],['yuv444p',5,3],['gbrp',6,4]] as const){
  const input=pattern(pixelLayout(source,width,height).bytes*3,width+7),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-geq-graph-'));
  try{writeFileSync(join(root,'input.raw'),input);
   for(const description of ['geq=lum=lumsum(X\\,Y)/(X+1)/(Y+1)','geq=r=b(X\\,Y):b=r(X\\,Y)'])for(const format of ['rawvideo','framecrc']){
    const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],outputs=(prefix:string)=>['left','right'].flatMap((label,index)=>['-map',`[${label}]`,'-bitexact','-f',format,prefix+index+'.out']);
    const graph=`[0:v]split[a][b];[a]${description}[left];[b]hflip,${description}[right]`;
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...single,...before,'-i',join(root,'input.raw'),'-filter_complex',graph,...outputs(root+'/')]);const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const result=await frontend(files,media(),path=>{const sink=collectingOutput();sinks.set(path,sink);return sink.output;}).exec([...before,'-i','/in','-filter_complex',graph,...outputs('/')]);const label=`${source}/${description}/${format}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
    for(const index of [0,1]){const sink=sinks.get(`/${index}.out`)!;expect(sink.committed,label).toBe(true);expect(Buffer.from(sink.bytes()),`${label}/${index}`).toEqual(readFileSync(join(root,index+'.out')));}count++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(count).toBe(3*2*2);
},300000);
it('matches native geq on the stream path through replay execution and the multi-input CLI',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-geq-stream-'));let checked=0;
 try{
  for(const [source,target]of [['yuv444p',null],['yuv420p','rgba'],['gbrp','gbrp']] as const){
   const frameBytes=pixelLayout(source,5,3).bytes,input=pattern(frameBytes*3,frameBytes),file=join(root,'input.raw');writeFileSync(file,input);
   const replay:ReplayVideoSource={geometry:{format:source,width:5,height:3},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield decode(input,source,5,3,index);}}};}};
   for(const graph of ['[in]geq=lum=p(X/2\\,Y/2):cb=128[out]','[in]split[x][y];[x]geq=lum=255-lum(X\\,Y)[l];[y]hflip,geq=r=b(X\\,Y):b=r(X\\,Y)[r];[l][r]hstack[out]']){
    const execution=createReplayVideoExecution(graph,[replay],[target],{maxFrameBytes:4096,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'}),chunks:Buffer[]=[],stamps:bigint[]=[];
    try{for await(const frame of execution.outputs[0]!.frames){chunks.push(tight(frame));stamps.push(frame.pts!.value);}}finally{await execution.close();}
    execFileSync(ffmpeg,['-y','-v','error','-cpuflags','0',...single,'-f','rawvideo','-pixel_format',source,'-s','5x3','-i',file,'-filter_complex',graph.replace('[in]','[0:v]'),'-map','[out]',...(target?['-pix_fmt',target]:[]),'-f','rawvideo',join(root,'native.raw')]);
    expect(Buffer.concat(chunks),`${source}/${target}/${graph}`).toEqual(readFileSync(join(root,'native.raw')));expect(stamps).toEqual([0n,1n,2n]);checked++;
   }
  }
  const left=pattern(pixelLayout('yuv420p',5,3).bytes*3,3),right=pattern(pixelLayout('yuv420p',5,3).bytes*3,4),files=new Map([['/a',left],['/b',right]]);writeFileSync(join(root,'a.raw'),left);writeFileSync(join(root,'b.raw'),right);
  for(const format of ['rawvideo','framecrc']){
   const input=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i',path],after=['-filter_complex','[0:v]geq=lum=lum(X\\,Y)/2[a];[1:v]geq=lum=psum(X\\,Y)/(X+1)/(Y+1),vflip[b];[a][b]vstack[out]','-map','[out]','-bitexact','-f',format];
   const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...single,...input(join(root,'a.raw')),...input(join(root,'b.raw')),...after,'-']),sink=collectingOutput();
   const result=await frontend(files,media(),()=>sink.output).exec([...input('/a'),...input('/b'),...after,'/out']);expect(result.exitCode,format+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),format).toEqual(native);checked++;
  }
  expect(checked).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** Expressions that vary across frames: N, T, and the seeded random/randomi generators and st/ld registers that persist in each
 * slice job's AVExpr copy. Slice-threaded Native output differs from single-threaded output for the stateful ones (each job
 * restarts its own generator); the job split is reproduced, so each thread count is compared with the same count. */
const varying=['geq=lum=255*random(1):cb=128+N*10+T*3:cr=st(0\\,ld(0)+1)','geq=lum=lum(X\\,Y)+randomi(2\\,-20\\,20):cb=cb(X\\,Y):cr=cr(X\\,Y)','geq=lum=p(X+N\\,Y):cb=128+64*sin(T):cr=128','geq=lum=255*ran dom(1):cb=128+N*10:cr=s t(0\\,l d(0)+1)','geq=r=random(0)*255:g=g(X\\,Y):b=N*40'] as const;
it('matches native geq through activation actors for frame-varying expressions at one, three and sixteen filter threads',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-geq-actor-'));let count=0;
 try{
  for(const [format,width,height]of [['yuv420p',17,11],['gray',9,6],['gbrp',6,5]] as const){
   const input=pattern(pixelLayout(format,width,height).bytes*5,width+height),file=join(root,'input.raw');writeFileSync(file,input);const timeBase={num:1n,den:2n},decoded=[0,1,2,3,4].map(n=>decode(input,format,width,height,n,timeBase)),geometry={format,width,height};
   for(const description of varying)for(const threads of [1,3,16]){
    if(format==='gbrp'!==description.startsWith('geq=r='))continue;
    const args=['-v','error','-filter_threads',String(threads),'-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-framerate','2','-i',file,'-vf',description];
    const native=execFileSync(ffmpeg,[...args,'-f','rawvideo','-']);
    const actors=createFrameActors(description,{filterThreads:threads,maxSteps:4096,maxQueuedFrames:8,maxQueuedBytes:1<<20,maxFrameBytes:1<<16,arithmetic:'scalar',numericProfile:'darwin-arm64',inputs:[{timeBase,frameRate:{num:2n,den:1n},geometry}]}),chunks:Buffer[]=[];
    try{for(const frame of decoded)actors.sendFrameInput(0,{kind:'frame',duration:1n,frame});actors.endInput(0,EOF,5n);for(let attempt=0;;attempt++){expect(attempt).toBeLessThan(16);const result=await actors.readFrame(0);if(result.code!==0){expect(result.code).toBe(EOF);break;}chunks.push(tight(result.event!.frame));}}finally{actors.dispose();}
    const label=`actor ${format}/${width}x${height}/${description}/${threads}`;
    expect(Buffer.concat(chunks),label).toEqual(native);
    // framemd5 is not a muxer here: the per-frame MD5 lines of Native's framemd5 are checked against the actor frames.
    const md5=execFileSync(ffmpeg,[...args,'-f','framemd5','-']).toString().split('\n').filter(line=>line&&!line.startsWith('#')).map(line=>line.split(',').at(-1)!.trim());
    expect(chunks.map(chunk=>createHash('md5').update(chunk).digest('hex')),`framemd5 ${label}`).toEqual(md5);count++;
   }
  }
  // yuv420p and gray run the four YCbCr expressions (one with whitespace-split names, which av_expr_parse strips), gbrp the RGB
  // one, each at three thread counts.
  expect(count).toBe(2*4*3+1*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},180000);
it('matches native geq through the timed backend on both schedulers in rawvideo and framecrc',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-geq-timed-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',7,5],['rgb24',6,4],['yuv422p',6,4]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*4,width*31),files=new Map([['/in',input]]);writeFileSync(join(root,'input.raw'),input);
   for(const description of [...varying.slice(0,3),'geq=lum=255-lum(X\\,Y)'])for(const format of ['rawvideo','framecrc'])for(const scheduler of ['producer','pull'] as const){
    const before=['-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-framerate','2'],after=['-vf',description,'-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-bitexact','-f',format];
    // The timed backend runs the reviewed 16-thread slice profile: Native is pinned to it for the stateful expressions.
    const native=execFileSync(ffmpeg,['-v','error','-filter_threads','16',...before,'-i',join(root,'input.raw'),...after,'-']),sink=collectingOutput();
    const result=await frontend(files,timed(scheduler),()=>sink.output).exec(['-y',...before,'-i','/in',...after,'/out']);const label=`${source}/${description}/${format}/${scheduler}`;
    expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),label).toEqual(native);expect(sink.committed,label).toBe(true);count++;
   }
  }
  expect(count).toBe(3*4*2*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('fails like native for invalid geq options and refuses unsupported forms before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-geq-reject-'));let count=0;
 try{
  const input=pattern(pixelLayout('yuv420p',5,3).bytes*2,1),files=new Map([['/in',input],['/b',input]]);writeFileSync(join(root,'input.raw'),input);
  const source=(path:string,format='yuv420p')=>['-f','rawvideo','-pixel_format',format,'-video_size','5x3','-framerate','25','-i',path];
  // Native fails every one of these (missing expressions, mixed modes, invalid expressions and options).
  const failing:readonly (readonly [string,readonly string[],ExecutionBackend])[]=[
   ['linear',['-vf','geq=cb=1','-f','rawvideo','OUT0'],media()],
   ['linear-mixed',['-vf','geq=lum=1:r=2','-f','framecrc','OUT0'],media()],
   ['graph',['-filter_complex','[0:v]split[a][b];[a]geq=lum=foo(X)[l];[b]null[r]','-map','[l]','-f','rawvideo','OUT0','-map','[r]','-f','rawvideo','OUT1'],media()],
   ['stream',['-filter_complex','[0:v]geq=zz=1[a];[1:v]null[b];[a][b]hstack[out]','-map','[out]','-f','rawvideo','OUT0'],media()],
   ['actor',['-vf','geq=lum=1:interpolation=2','-c:v','rawvideo','-f','framecrc','OUT0'],timed('producer')],
   ['timed',['-vf','geq=lum=Z','-c:v','rawvideo','-f','framecrc','OUT0'],timed('pull')],
   ['linear-p-arity',['-vf','geq=lum=p(X)','-f','rawvideo','OUT0'],media()],
   ['linear-rgb-names',['-vf','geq=r=lum(X\\,Y)','-f','rawvideo','OUT0'],media()],
  ];
  for(const [path,after,backend]of failing){
   const inputs=path==='stream'?[...source(join(root,'input.raw')),...source(join(root,'input.raw'))]:source(join(root,'input.raw'));
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs,...after.map(value=>value.startsWith('OUT')?join(root,value):value)],{timeout:10000});expect(native.status,path).not.toBe(0);
   for(const name of ['OUT0','OUT1'])expect(existsSync(join(root,name))?readFileSync(join(root,name)).length:0,path).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...(path==='stream'?[...source('/in'),...source('/b')]:source('/in')),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,path).not.toBe(0);expect(opened,path).toBe(0);expect(JSON.stringify(result.diagnostics),path).toMatch(/geq|expression|Invalid|option|mandatory|YCbCr/i);count++;
  }
  // Native accepts these; they are refused explicitly: frame-varying expressions on the stateless scoped paths, enable=, the clock,
  // unported libm calls and generic options. Formats without an eight-bit kernel here are refused by negotiation (last test).
  const refused:readonly (readonly [string,readonly string[],ExecutionBackend,RegExp,string?])[]=[
   ['linear-random',['-vf','geq=lum=random(1)*255','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
   // av_expr_parse strips whitespace: split names are the same calls and must be refused the same way.
   ['linear-random-split',['-vf','geq=lum=ran dom(1)*255:cb=128:cr=128','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
   ['time-split',['-vf','geq=lum=ti me(0)*0+5','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/'time'/],
   ['sinh-split',['-vf','geq=lum=sin h(X)','-f','rawvideo','OUT0'],media(),/sinh/],
   ['graph-N',['-filter_complex','[0:v]geq=lum=N[x]','-map','[x]','-f','rawvideo','OUT0'],media(),/actor and timed paths only/],
   ['enable',['-vf','geq=lum=1:enable=1','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('producer'),/timeline/],
   ['time',['-vf','geq=lum=time(0)','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/time/],
   ['sinh',['-vf','geq=lum=sinh(X)','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/sinh/],
   ['generic',['-vf','geq=lum=1:threads=2','-c:v','rawvideo','-f','rawvideo','OUT0'],timed('pull'),/generic option threads/],
  ];
  for(const [label,after,backend,message]of refused){
   const native=spawnSync(ffmpeg,['-y','-v','error',...source(join(root,'input.raw')),...after.map(value=>value.startsWith('OUT')?join(root,'accepted.out'):value)],{timeout:10000});expect(native.status,label+native.stderr).toBe(0);
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),...after.map(value=>value.startsWith('OUT')?'/'+value:value)]);
   expect(result.exitCode,label).not.toBe(0);expect(opened,label).toBe(0);expect(JSON.stringify(result.diagnostics),label+JSON.stringify(result.diagnostics)).toMatch(message);count++;
  }
  // Native dereferences a NULL pixel_sums table (a crash) when a plane reads the sums of a plane it has not summed; refused here.
  for(const description of ['geq=lum=cbsum(X\\,Y):cb=128','geq=lum=1:cb=crsum(X\\,Y):cr=psum(X\\,Y)']){
   const native=spawnSync(ffmpeg,['-y','-v','quiet',...single,...source(join(root,'input.raw')),'-vf',description,'-f','rawvideo',join(root,'crash.out')],{timeout:10000});expect(native.status,description).not.toBe(0);
   let opened=0;const result=await frontend(files,media(),()=>{opened++;return collectingOutput().output;}).exec(['-y',...source('/in'),'-vf',description,'-f','rawvideo','/OUT0']);
   expect(result.exitCode,description).not.toBe(0);expect(opened,description).toBe(0);expect(JSON.stringify(result.diagnostics),description).toMatch(/has not computed/);count++;
  }
  expect(count).toBe(19);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('negotiates every accepted source as native does in the YCbCr and RGB modes',async({signal})=>{
 const yuv=await nativeNegotiationOutcome('geq=lum=lum(X\\,Y)',negotiationSources,signal);
 const rgb=await nativeNegotiationOutcome('geq=r=r(X\\,Y)',negotiationSources,signal);
 // YCbCr mode: legacy yuvj links take their planar yuv member (geq lists no yuvj); packed RGBA picks yuva444p, which has no storage here.
 expect(yuv.matched).toEqual({yuv420p:'yuv420p',rgb24:'yuv444p',bgr24:'yuv444p',yuv422p:'yuv422p',yuv444p:'yuv444p',gray:'gray',nv12:'yuv420p',nv21:'yuv420p',yuva420p:'yuva420p',gbrp:'yuv444p',yuvj420p:'yuv420p',yuvj422p:'yuv422p',yuvj444p:'yuv444p'});
 expect(yuv.refused).toEqual({argb:'yuva444p',rgba:'yuva444p',abgr:'yuva444p',bgra:'yuva444p'});expect(yuv.checks).toBe(89);
 // RGB mode: every source without alpha converts to gbrp; alpha sources pick gbrap, which has no storage here.
 expect(rgb.matched).toEqual({yuv420p:'gbrp',rgb24:'gbrp',bgr24:'gbrp',yuv422p:'gbrp',yuv444p:'gbrp',gray:'gbrp',nv12:'gbrp',nv21:'gbrp',gbrp:'gbrp',yuvj420p:'gbrp',yuvj422p:'gbrp',yuvj444p:'gbrp'});
 expect(rgb.refused).toEqual({argb:'gbrap',rgba:'gbrap',abgr:'gbrap',bgra:'gbrap',yuva420p:'gbrap'});expect(rgb.checks).toBe(93);
},120000);
it('stops explicitly on trigonometric arguments past the libsystem_m large-argument threshold, where Native continues',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-geq-trig-'));
 try{
  const input=pattern(pixelLayout('yuv420p',6,4).bytes*2,3),file=join(root,'input.raw');writeFileSync(file,input);
  const source=(path:string)=>['-f','rawvideo','-pixel_format','yuv420p','-video_size','6x4','-framerate','25','-i',path];
  // Below 524288.617 the Cody-Waite reduction is ported: byte-exact. Past it (Payne-Hanek, not reproduced) the run fails with an
  // explicit error when the value is first evaluated (a documented known limit); Native writes the frames.
  const exact='geq=lum=128+100*sin(X*87381+Y*0.37):cb=128+100*cos(-X*87381):cr=128+tan(Y*131072)';
  const native=spawnSync(ffmpeg,['-v','error',...single,...source(file),'-vf',exact,'-f','rawvideo','-'],{timeout:10000});expect(native.status,String(native.stderr)).toBe(0);
  const sink=collectingOutput(),ok=await frontend(new Map([['/in',input]]),media(),()=>sink.output).exec(['-y',...source('/in'),'-vf',exact,'-f','rawvideo','/out']);
  expect(ok.exitCode,JSON.stringify(ok.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes())).toEqual(native.stdout);
  for(const description of ['geq=lum=128+100*sin(X*1e6):cb=128:cr=128','geq=lum=lum(X\\,Y):cb=128+cos(Y*6e5):cr=128']){
   const reference=spawnSync(ffmpeg,['-v','error',...single,...source(file),'-vf',description,'-f','rawvideo','-'],{timeout:10000});expect(reference.status,description).toBe(0);expect(reference.stdout.length,description).toBe(pixelLayout('yuv420p',6,4).bytes*2);
   const result=await frontend(new Map([['/in',input]]),media(),()=>collectingOutput().output).exec(['-y',...source('/in'),'-vf',description,'-f','rawvideo','/out']);
   expect(result.exitCode,description).not.toBe(0);expect(JSON.stringify(result.diagnostics),description).toMatch(/beyond the reproduced libsystem_m range/);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
