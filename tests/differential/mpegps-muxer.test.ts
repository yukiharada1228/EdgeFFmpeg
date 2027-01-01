import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-mpegps-muxer-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const inputs=new Set<string>();
/** A fixture written by the pinned Native ffmpeg (the arguments before the output name). */
function made(name:string,args:readonly string[]):string{
 if(!inputs.has(name)){
  const run=spawnSync(native,['-v','error','-y',...args,join(root,name)]);
  expect(run.status,String(run.stderr)).toBe(0);inputs.add(name);
 }
 return name;
}
/** A yuv420p rawvideo fixture rendered by the Native lavfi sources, as rawvideo input arguments. */
function yuv(source:string,width:number,height:number,frames:number):string[]{
 const name=made(`in-${source}-${width}x${height}-${frames}.yuv`,['-f','lavfi','-i',`${source}=size=${width}x${height}:rate=25`,'-frames:v',String(frames),'-pix_fmt','yuv420p','-f','rawvideo']);
 return ['-f','rawvideo','-pixel_format','yuv420p','-video_size',`${width}x${height}`,'-framerate','25','-i',name];
}
let serial=0;
const resolveNative=(arg:string)=>inputs.has(arg)?join(root,arg):arg,resolvePort=(arg:string)=>inputs.has(arg)?'/'+arg:arg;
/** Runs the command through the pinned Native ffmpeg and the port with the same output name; status, file set and bytes must match. */
async function compare(args:readonly string[],output:string,label=`${args.join(' ')} ${output}`):Promise<number>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id));
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 if(run.status!==0){expect(listing(portDirectory),label).toEqual([]);return run.status??-1;}
 const nativeFiles=listing(nativeDirectory),portFiles=listing(portDirectory);
 expect(portFiles,label).toEqual(nativeFiles);
 for(const file of nativeFiles)expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
 return 0;
}
/** Native fails with a status and message; the port fails alike, before any output. */
async function fails(args:readonly string[],output:string,message:RegExp,status:number):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(status);
 expect(run.stderr).toMatch(message);
 const result=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(status);expect(result.outputs).toEqual([]);
 expect(result.diagnostics.map(entry=>String((entry as {message?:string}).message)).join('\n'),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
/** Native succeeds; the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(0);
 const result=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
const one=['-threads','1'];
it('muxes encoded MPEG-1/2 video into every program stream muxer',async()=>{
 const input=yuv('mandelbrot',176,144,30);
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...input,...one],'default.mpg'],[[...input,...one],'default.mpeg'],[[...input,...one],'default.vob'],[[...input,...one],'default.dvd'],
  [[...input,'-f','vob',...one],'forced.vob'],[[...input,'-f','vcd',...one],'out.vcd'],[[...input,'-f','svcd',...one],'out.svcd'],
  [[...input,'-bf','2',...one],'bf.mpg'],[[...input,'-bf','2',...one],'bf.dvd'],[[...input,'-c:v','mpeg2video','-bf','2','-f','vob',...one],'bf.bin'],
  [[...input,'-c:v','mpeg2video',...one],'m2.mpg'],[[...input,'-c:v','mpeg1video','-f','dvd',...one],'m1.dvd'],
  [[...input,'-q:v','2',...one],'q2.dvd'],[[...input,'-q:v','2','-f','vob',...one],'q2.vob'],[[...input,'-q:v','2','-f','vcd',...one],'q2.vcd'],
 ];
 for(const [args,output] of cases)await compare(args,output);
},900000);
const fixtures=resolve('tests/fixtures');
/** A committed fixture copied into the sandbox root. */
function fixture(path:string):string{
 const name=path.replace(/\//g,'-');
 if(!inputs.has(name)){const data=readFileSync(join(fixtures,path));mkdirSync(root,{recursive:true});writeFileSync(join(root,name),data);inputs.add(name);}
 return name;
}
it('copies MPEG-TS H.264 and MPEG audio programs and MP3/MP2 files into every program stream muxer',async()=>{
 const sources=['mpegts/h264-b2-mp3-44k.m2t','mpegts/h264-wrap-mp3-32k.m2t','mpegts/mp2-44k.m2t','mpegts/h264-main-b1.m2t','mpegts/h264-long-mp3-vbr.m2t','mpegts/h264-m2ts-mp3-48k.m2t','mpegts/mp3-22k-probe.m2t'];
 let checked=0;
 for(const source of sources)for(const output of ['out.mpg','out.vob','out.dvd']){await compare(['-i',fixture(source),'-c','copy'],output);checked++;}
 for(const source of ['mp2/l2-s44-joint-192.mp2','mp2/s48-stereo-192-mp2.mp2','mp3/s44-joint-cbr128.mp3','mp3/s32-mono-cbr64.mp3','mp3/s22-intensity-cbr64.mp3'])for(const output of ['out.mpg','out.vob']){await compare(['-i',fixture(source),'-c','copy'],output);checked++;}
 expect(checked).toBe(31);
},900000);
/** A pcm_s16le WAV fixture from the Native sine source. */
function wav(rate:number,channels:number,seconds:number,frequency=440):string{
 return made(`sine-${rate}-${channels}-${seconds}-${frequency}.wav`,['-f','lavfi','-i',`sine=frequency=${frequency}:sample_rate=${rate}:duration=${seconds}`,'-af',channels===2?'pan=stereo|c0=c0|c1=0.5*c0':'anull','-c:a','pcm_s16le']);
}
it('encodes WAV input with the mp2 and AC-3 encoders into every program stream muxer',async()=>{
 const cases:readonly (readonly [readonly string[],string])[]=[
  [['-i',wav(44100,2,3)],'default.mpg'],[['-i',wav(48000,2,3)],'default.vob'],[['-i',wav(48000,2,3)],'default.dvd'],[['-i',wav(44100,1,2)],'mono.mpg'],
  [['-i',wav(32000,2,2),'-b:a','64k'],'b64.mpg'],[['-i',wav(48000,2,3),'-c:a','mp2fixed'],'fixed.mpg'],[['-i',wav(48000,2,3),'-c:a','mp2','-b:a','384k','-f','vob'],'b384.bin'],
  [['-i',wav(22050,1,2),'-f','vcd'],'lsf.vcd'],[['-i',wav(24000,2,2),'-f','svcd'],'lsf.svcd'],[['-i',wav(48000,2,12)],'long.mpg'],[['-i',wav(48000,2,12)],'long.dvd'],
  [['-i',wav(48000,2,3),'-c:a','ac3'],'ac3.vob'],[['-i',wav(48000,2,3),'-c:a','ac3_fixed'],'ac3.mpg'],[['-i',wav(48000,2,3),'-c:a','ac3'],'ac3.dvd'],
  [['-i',wav(44100,2,3),'-c:a','ac3','-b:a','640k'],'ac3-640.vob'],[['-i',wav(32000,1,2),'-c:a','ac3_fixed','-f','vcd'],'ac3.vcd'],[['-i',wav(48000,2,12),'-c:a','ac3','-f','svcd'],'ac3-long.bin'],
 ];
 for(const [args,output] of cases)await compare(args,output);
},900000);
it('encodes a video input and a WAV input into one program stream like the roadmap commands',async()=>{
 const input=yuv('mandelbrot',176,144,50);
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...input,'-i',wav(44100,2,2),'-c:v','mpeg2video','-c:a','mp2',...one],'av.mpg'],[[...input,'-i',wav(48000,2,2),...one],'default.mpg'],
  [[...input,'-i',wav(48000,2,2),...one],'default.vob'],[[...input,'-i',wav(48000,2,2),...one],'default.dvd'],[[...input,'-i',wav(48000,2,2),'-bf','2',...one],'bf.dvd'],
  [[...input,'-i',wav(48000,2,3),'-bf','2','-b:a','256k',...one],'longer-audio.mpg'],[[...input,'-i',wav(44100,1,1),'-q:v','3',...one],'shorter-audio.vob'],
  [[...input,'-i',wav(48000,2,2),'-map','1:a','-map','0:v',...one],'audio-first.mpg'],[[...input,'-i',wav(48000,2,2),'-map','0','-map','1',...one],'maps.dvd'],
  [[...input,'-i',wav(44100,2,2),'-f','vcd','-c:a','mp2fixed',...one],'av.vcd'],[[...input,'-i',wav(48000,2,2),'-f','svcd','-c:v','mpeg2video','-bf','1',...one],'av.svcd'],
  [['-f','lavfi','-i','testsrc=size=160x120:rate=25:d=2','-i',wav(48000,2,2),'-c:v','mpeg2video',...one],'lavfi.mpg'],
 ];
 for(const [args,output] of cases)await compare(args,output);
},900000);
it('applies -packetsize, -muxrate and -preload like the muxer AVOptions',async()=>{
 const input=yuv('mandelbrot',176,144,30),ts=fixture('mpegts/h264-b2-mp3-44k.m2t');
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...input,'-packetsize','4096',...one],'p4096.mpg'],[[...input,'-packetsize','2324',...one],'p2324.vob'],[[...input,'-packetsize','20',...one],'p20.mpg'],[[...input,'-packetsize','64',...one],'p64.dvd'],[[...input,'-packetsize','800','-bf','2',...one],'p800.mpg'],
  [[...input,'-muxrate','10080000',...one],'rate.dvd'],[[...input,'-muxrate','1000000',...one],'slow.mpg'],[[...input,'-muxrate','400',...one],'tiny.vob'],
  [[...input,'-preload','0',...one],'preload0.mpg'],[[...input,'-preload','2000000','-bf','2',...one],'preload2.mpg'],[[...input,'-preload','0',...one],'preload0.dvd'],
  [['-i',ts,'-c','copy','-preload','0'],'copy-preload0.mpg'],[['-i',fixture('mpegts/h264-aac.m2t'),'-c','copy','-map','0:v'],'video-only.mpg'],[['-i',ts,'-c','copy','-preload','90000000'],'copy-preload90.vob'],[['-i',ts,'-c','copy','-muxrate','2000000','-packetsize','1024'],'copy-rate.mpg'],
  [['-i',wav(48000,2,3),'-packetsize','512'],'audio512.mpg'],[['-i',wav(48000,2,3),'-muxrate','100000'],'underflow.mpg'],[['-i',wav(48000,2,3),'-preload','0','-f','dvd'],'audio.dvd'],
 ];
 for(const [args,output] of cases)await compare(args,output);
},900000);
it('fails like Native where the muxer or the encoders reject the streams',async()=>{
 const input=yuv('mandelbrot',64,48,5);
 await fails([...input,'-packetsize','19',...one],'out.mpg',/Invalid packet size 19/,234);
 await fails(['-i',wav(48000,2,1),'-packetsize','10','-f','vob'],'out.bin',/Invalid packet size 10/,234);
 await fails(['-i',wav(48000,2,1),'-c:a','pcm_s16le'],'out.mpg',/Unsupported audio codec\. Must be one of mp1, mp2, mp3/,234);
 await fails(['-i',wav(48000,2,1),'-c','copy'],'out.dvd',/Unsupported audio codec/,234);
 await fails(['-i',wav(48000,2,1),'-b:a','1k'],'out.mpg',/bitrate 1 is not allowed in mp2/,234);
 await fails([...input,'-i',wav(48000,2,1),'-c:a','pcm_s16le',...one],'av.mpg',/Unsupported audio codec/,234);
 await fails([...input,'-bf','-1',...one],'out.vob',/max b frames must be 0 or positive/,234);
},300000);
it('refuses the program stream requests that are not ported, before any output',async()=>{
 const input=yuv('mandelbrot',64,48,5),ts=fixture('mpegts/h264-b2-mp3-44k.m2t');
 await refused([...input,'-muxdelay','0.2',...one],'out.mpg',/muxer option -muxdelay is not implemented/);
 await refused([...input,'-muxpreload','1',...one],'out.mpg',/muxer option -muxpreload is not implemented/);
 await refused([...input,'-muxrate','1M',...one],'out.mpg',/-muxrate "1M" is not implemented/);
 await refused(['-i',ts,'-c','copy','-packetsize','0x800'],'out.mpg',/-packetsize "0x800" is not implemented/);
 await refused(['-i',ts,'-c','copy','-avoid_negative_ts','make_zero'],'out.mpg',/-avoid_negative_ts/);
 await refused(['-ss','0.5','-i',ts,'-c','copy'],'out.mpg',/Input time selection/);
 await refused(['-i',ts,'-c:v','copy'],'out.mpg',/MPEG program stream output requires stream copy/);
 await refused(['-i',ts],'out.vob',/MPEG program stream output requires stream copy/);
 await refused(['-i',wav(44100,2,1),'-c:a','ac3','-muxrate','1000000'],'ac3.vob',/Unsupported AC-3 encoding output option: -muxrate/);
 await refused(['-i',wav(11025,2,1)],'rate.mpg',/encodes 44100, 48000, 32000, 22050, 24000, 16000 Hz/);
 await refused([...input,'-i',wav(48000,2,1),'-t','0.1',...one],'trim.mpg',/-t with an MPEG program stream output of a video and a WAV input/);
 await refused([...input,'-i',wav(48000,2,1),'-c:a','ac3',...one],'ac3.mpg',/mp2 and mp2fixed encoders/);
 await refused([...input,'-i',wav(48000,2,1),'-map','0:v',...one],'map.mpg',/one map of the video input/);
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const inputs=[['-f','lavfi','-i','mandelbrot=size=96x64:rate=25','-frames:v','20','-pix_fmt','yuv420p','-f','rawvideo','in.yuv'],['-f','lavfi','-i','sine=sample_rate=48000:duration=1','-c:a','pcm_s16le','in.wav']];
 for(const args of inputs){const run=spawnSync(native,['-v','error','-y',...args.slice(0,-1),join(cli,args.at(-1)!)]);expect(run.status).toBe(0);}
 const commands:readonly (readonly string[])[]=[
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-i','in.wav','-c:v','mpeg2video','-c:a','mp2','-threads','1','out.mpg'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-bf','2','-threads','1','out.dvd'],
  ['-i','in.wav','-c:a','ac3','-f','vob','out.bin'],
 ];
 let index=0;
 for(const command of commands){
  const name=command.at(-1)!,id=index++,nativeName=`native-${id}-${name}`,edgeName=`edge-${id}-${name}`,local=(arg:string)=>arg.startsWith('in.');
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>local(arg)?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>local(arg)?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
