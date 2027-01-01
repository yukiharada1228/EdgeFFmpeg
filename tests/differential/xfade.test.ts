import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {xfadeImplementedTransitions} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// Video xfade (packages/avfilter/src/video-ops/xfade.ts, video-xfade.ts) through the timed CLI backend against the pinned
// Native build: every ported transition at an even and an odd size in each executable format, conversions in front,
// the activate timing (offset, duration, first input ending early, second input ending during the transition), graphs,
// option errors and the refusals before any output opens.
const native=resolve('.build/reference/ffmpeg');
let root='';const files=new Map<string,Buffer>();
/** Structured ramps and extremes mixed with LCG noise, different per salt, so every kernel sees both inputs differ. */
function pattern(format:string,size:string,frames:number,salt:number):Buffer{
 const [width,height]=size.split('x').map(Number) as [number,number],bytes=pixelLayout(format,width,height).bytes*frames,out=Buffer.alloc(bytes);let seed=salt*7919+17;
 for(let i=0;i<bytes;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;out[i]=i%3===0?seed>>>24:i%7===0?(salt%2?255:0):(i*37+salt*101+(i>>4)*13)&255;}return out;
}
/** name -> [format, size, rate, frames, salt] */
const sources:Readonly<Record<string,readonly [string,string,string,number,number]>>={};
const source=(format:string,size:string,rate:string,frames:number,salt:number)=>{const name=`${format}-${size}-${rate.replace('/','_')}-${frames}-${salt}`;(sources as Record<string,readonly [string,string,string,number,number]>)[name]=[format,size,rate,frames,salt];return name;};
const sizes=['12x8','7x5'] as const,formats=['yuv444p','gbrp','gray'] as const;
const kernelSources=formats.flatMap(format=>sizes.map(size=>[source(format,size,'25',16,1),source(format,size,'25',16,2)] as const));
const timingA=source('yuv420p','8x6','25',12,3),timingB=source('yuv420p','8x6','25',12,4),shortA=source('yuv420p','8x6','25',3,5),shortB=source('yuv420p','8x6','25',4,6),ntscA=source('rgb24','7x5','30000/1001',10,7),ntscB=source('rgb24','7x5','30000/1001',9,8);
const mixedA=source('yuv420p','7x5','25',8,9),mixedB=source('gray','7x5','25',8,10),rgbB=source('rgb24','7x5','25',8,11),alphaA=source('yuva420p','8x6','25',6,12),emptyB=source('yuv420p','8x6','25',0,13);
const wideA=source('yuv444p','64x48','25',12,14),wideB=source('yuv444p','64x48','25',12,15),otherSize=source('yuv420p','6x4','25',6,16),otherRate=source('yuv420p','8x6','30',6,17);
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-xfade-'));
 for(const [name,[format,size,,frames,salt]]of Object.entries(sources)){const bytes=pattern(format,size,frames,salt);writeFileSync(join(root,name),bytes);files.set(name,bytes);}
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:60000};
async function candidate(args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0;
 const api=new FFmpeg({filesystem:{async openRead(path){const input=files.get(path.slice(1));if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:'darwin-arm64',maxEvents:4096,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits};
}
function reference(args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y',...args.map(arg=>arg==='/out'?out:arg.startsWith('/')&&files.has(arg.slice(1))?join(root,arg.slice(1)):arg)],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
 return {status:run.status,bytes:run.status===0?(existsSync(out)?readFileSync(out):Buffer.alloc(0)):null,stderr:run.stderr};
}
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(args:readonly string[])=>{const key=args.join('\0');let result=cached.get(key);if(!result){result=reference(args);cached.set(key,result);}return result;};
const input=(name:string,before:readonly string[]=[])=>{const [format,size,rate]=sources[name]!;return ['-f','rawvideo','-pixel_format',format,'-video_size',size,'-framerate',rate,...before,'-i','/'+name];};
const outputs={framecrc:['-c:v','rawvideo','-f','framecrc'],rawvideo:['-c:v','rawvideo','-f','rawvideo']} as const;
/** Two-input command: -filter_complex graph mapped from [out]. */
const command=(names:readonly string[],graph:string,output:keyof typeof outputs,after:readonly string[]=[])=>['-cpuflags','0',...names.flatMap(name=>input(name)),'-filter_complex',graph,'-map','[out]',...after,'-bitexact',...outputs[output],'/out'];
async function compare(args:readonly string[],scheduler:TimedVideoScheduler,failures:string[]){
 const expected=memo(args),actual=await candidate(args,scheduler),id=`${scheduler} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString('hex').slice(0,400)}\n--\n${actual.bytes.toString('hex').slice(0,400)}`);
}
it('matches Native for every ported transition at an even and an odd size in yuv444p, gbrp and gray',async()=>{
 const failures:string[]=[];let checked=0;
 for(const [t,transition]of xfadeImplementedTransitions.entries())for(const [s,[a,b]]of kernelSources.entries()){
  // duration 0.4 s and offset 0.2 s: eleven transition frames from progress 1 down to 0 at 25 fps.
  const graph=`[0:v][1:v]xfade=transition=${transition}:duration=0.4:offset=0.2[out]`,output=(t+s)%2?'framecrc':'rawvideo',scheduler=(t+s)%3===0?'activation':'pull';checked++;
  // fadegrays outside GBRP is refused (see the refusal test); the rest must match byte for byte.
  if(transition==='fadegrays'&&sources[a]![0]!=='gbrp'){const actual=await candidate(command([a,b],graph,output),scheduler);if(actual.result.exitCode!==1||actual.opens!==0)failures.push(`${a} fadegrays: expected a refusal`);continue;}
  await compare(command([a,b],graph,output),scheduler,failures);
 }
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(xfadeImplementedTransitions.length*kernelSources.length);
},1800000);
it('matches Native for every ported transition on 64x48 frames, where the circle, pixelize and dissolve arithmetic is widest',async()=>{
 const failures:string[]=[];
 for(const [t,transition]of xfadeImplementedTransitions.entries())if(transition!=='fadegrays')await compare(command([wideA,wideB],`[0:v][1:v]xfade=transition=${transition}:duration=0.36:offset=0.08[out]`,'rawvideo'),t%2?'activation':'pull',failures);
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},1800000);
/** Offsets, durations and input lengths around the activate branches: transition before, at and after the first frame,
 * duration 0 (one frame of the second input, then the first ends), an offset beyond the first input (it ends first and
 * the second continues from 0), the second input ending during the transition, offsets between frames, a negative
 * offset, and an NTSC clock. */
const timings:readonly (readonly [readonly string[],string])[]=[
 [[timingA,timingB],'xfade'],[[timingA,timingB],'xfade=duration=0.2:offset=0.1'],[[timingA,timingB],'xfade=fade:0.12:0.3'],[[timingA,timingB],'xfade=duration=0:offset=0.16'],
 [[timingA,timingB],'xfade=duration=0.3:offset=0'],[[timingA,timingB],'xfade=duration=0.1:offset=0.13'],[[timingA,timingB],'xfade=duration=0.2:offset=-0.1'],
 [[timingA,timingB],'xfade=duration=0.2:offset=1'],[[shortA,timingB],'xfade=duration=0.2:offset=0.2'],[[timingA,shortB],'xfade=duration=0.4:offset=0.08'],
 [[timingA,shortB],'xfade=duration=0.4:offset=0.4'],[[shortA,shortB],'xfade=wipeleft:duration=1:offset=0'],[[ntscA,ntscB],'xfade=transition=circleopen:duration=0.15:offset=0.1'],
 [[ntscA,ntscB],'xfade=transition=hblur:duration=60:offset=0.05'],[[timingA,timingB],'xfade=duration=0.1:offset=0.1,format=gray'],
];
const schedulers=['activation','pull','producer','read-frames','queued','scheduled'] as const;
it.each(schedulers)('matches Native xfade timing and end handling on the %s scheduler',async scheduler=>{
 const failures:string[]=[];
 for(const [index,[names,filter]]of timings.entries())for(const output of ['framecrc','rawvideo'] as const)
  await compare(command(names,`[0:v][1:v]${filter}[out]`,output,index%4===3&&index!==7?['-fps_mode','passthrough']:[]),scheduler,failures);
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},1800000);
/** Negotiation of both inputs to one xfade format (yuv420p -> yuv444p, rgb24 -> gbrp, yuv420p + gray -> yuv444p), filters
 * on either side, a split source into both inputs and chained transitions over three inputs. */
const graphs:readonly (readonly [readonly string[],string])[]=[
 [[mixedA,mixedB],'[0:v][1:v]xfade=transition=fade:duration=0.12:offset=0.08[out]'],
 [[ntscA,ntscB],'[0:v][1:v]xfade=transition=fadegrays:duration=0.12:offset=0.08[out]'],
 [[mixedA,rgbB],'[0:v][1:v]xfade=transition=distance:duration=0.12:offset=0.04[out]'],
 [[ntscA,ntscB],'[0:v][1:v]xfade=transition=fadewhite:duration=0.1:offset=0.05[out]'],
 [[mixedA,mixedB],'[0:v]hflip[a];[1:v]vflip[b];[a][b]xfade=transition=slideright:duration=0.2:offset=0.04,format=yuv420p[out]'],
 [[mixedA],'[0:v]split[a][b];[b]negate[c];[a][c]xfade=transition=pixelize:duration=0.16:offset=0.04[out]'],
 [[timingA,timingB,mixedA],'[2:v]scale=8:6[c];[0:v][1:v]xfade=duration=0.08:offset=0.08[ab];[ab][c]xfade=transition=rectcrop:duration=0.12:offset=0.28[out]'],
 [[mixedB,mixedB],'[0:v][1:v]xfade=transition=circlecrop:duration=0.2:offset=0[out]'],
];
it('matches Native xfade format negotiation, neighbouring filters, split sources and chained transitions',async()=>{
 const failures:string[]=[];
 for(const [index,[names,graph]]of graphs.entries())for(const scheduler of ['activation','pull'] as const)await compare(command(names,graph,index%2?'framecrc':'rawvideo'),scheduler,failures);
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},600000);
/** Option and configuration errors: Native's status, the message, and no output. */
const errors:readonly (readonly [readonly string[],string,number,string])[]=[
 [[timingA,timingB],'xfade=foo=1',8,"Error applying option 'foo' to filter 'xfade': Option not found"],
 [[timingA,timingB],'xfade=duration=61',222,"Error applying option 'duration' to filter 'xfade': Result too large"],
 [[timingA,timingB],'xfade=duration=-1',222,"Error applying option 'duration' to filter 'xfade': Result too large"],
 [[timingA,timingB],'xfade=offset=abc',234,"Error applying option 'offset' to filter 'xfade': Invalid argument"],
 [[timingA,timingB],'xfade=transition=bogus',176,"Error applying option 'transition' to filter 'xfade': Not yet implemented in FFmpeg, patches welcome"],
 [[timingA,timingB],'xfade=transition=3',176,"Error applying option 'transition' to filter 'xfade': Not yet implemented in FFmpeg, patches welcome"],
 [[timingA,timingB],'xfade=enable=1',176,"Timeline ('enable' option) not supported with filter 'xfade'"],
 [[timingA,timingB],'xfade=transition=custom',234,'Failed to configure output pad on Parsed_xfade_0'],
 [[timingA,otherSize],'xfade',234,'First input link main parameters (size 8x6) do not match the corresponding second input link xfade parameters (size 6x4)'],
 [[timingA,otherRate],'xfade',234,'First input link main timebase (1/25) do not match the corresponding second input link xfade timebase (1/30)'],
];
it('fails like Native for invalid xfade options and mismatched links before opening any output',async()=>{
 for(const [names,filter,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const args=command(names,`[0:v][1:v]${filter}[out]`,'framecrc'),expected=memo(args),actual=await candidate(args,scheduler),id=`${scheduler} ${filter}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id} ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect(actual.result.diagnostics.at(-1)?.message,id).toBe(message);expect(actual.opens,id).toBe(0);
 }
},300000);
/** Refusals (exit 1, unsupported-filter) before any output opens, where Native succeeds. */
const refusals:readonly (readonly [readonly string[],string,string])[]=[
 [[timingA,timingB],'xfade=transition=slideleft:duration=0.2:offset=0.1','xfade transition slideleft is not implemented'],
 [[timingA,timingB],'xfade=transition=slideup:duration=0.2:offset=0.1','xfade transition slideup is not implemented'],
 [[timingA,timingB],'xfade=transition=radial','xfade transition radial is not implemented'],
 [[timingA,timingB],'xfade=transition=zoomin:duration=0.2','xfade transition zoomin is not implemented'],
 [[timingA,timingB],'xfade=transition=custom:expr=A*P+B*(1-P)','xfade transition=custom (expr) is not implemented'],
 [[timingA,timingB],'xfade=threads=2','xfade generic option threads is not implemented'],
 [[timingA,timingB],'xfade=transition=fadegrays:duration=0.2','xfade fadegrays in pixel format yuv444p is not implemented'],
 [[mixedB,mixedB],'xfade=transition=fadegrays:duration=0.2','xfade fadegrays in pixel format gray is not implemented'],
 [[alphaA,alphaA],'xfade=duration=0.04:offset=0.04','[out] negotiates yuva444p, which is not implemented'],
];
it('refuses unported transitions, custom expressions and formats without storage before opening any output',async()=>{
 for(const [names,filter,message]of refusals)for(const scheduler of ['activation','pull'] as const){
  const args=command(names,`[0:v][1:v]${filter}[out]`,'framecrc'),expected=memo(args),actual=await candidate(args,scheduler),id=`${scheduler} ${filter}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  expect(actual.result.exitCode,`${id} ${JSON.stringify(actual.result.diagnostics)}`).toBe(1);expect(actual.result.diagnostics.at(-1)?.message,id).toContain(message.replace(/^\[out\] /,''));expect(actual.opens,id).toBe(0);
 }
 // The media backend (frame graph and replay paths) has no xfade executor.
 const media=await candidate(command([timingA,timingB],'[0:v][1:v]xfade[out]','framecrc'),'media');expect(media.result.exitCode).not.toBe(0);expect(media.opens).toBe(0);
},300000);
it('handles an empty second input like Native',async()=>{
 const failures:string[]=[];
 for(const scheduler of ['activation','pull'] as const)for(const filter of ['xfade=duration=0.08:offset=0.08','xfade=duration=0.08:offset=1'])await compare(command([timingA,emptyB],`[0:v][1:v]${filter}[out]`,'framecrc'),scheduler,failures);
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},120000);
