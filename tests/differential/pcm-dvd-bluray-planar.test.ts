import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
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
const root=mkdtempSync(join(tmpdir(),'edge-pcm-dvd-bluray-planar-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
// A small buffer budget splits every PCM read into 4 KiB chunks, so regrouping (planar packets, encoder frames) is exercised
// across chunk boundaries; the wide instance carries the program stream, transport stream and video routes.
const small=new FFmpeg({filesystem:await createNodeFileSystem({root,maxReadBytes:4096,maxWriteBytes:4096}),backend:createMediaBackend(),budget:{maxResidentBytes:1<<23,maxBufferBytes:4096,maxPendingPackets:2,maxCpuTimeMs:600000}});
const wide=new FFmpeg({filesystem:await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22}),backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget:{maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000}});
const inputs=new Set<string>();
/** A fixture written by the pinned Native ffmpeg (the arguments before the output name). */
function made(name:string,args:readonly string[]):string{
 if(!inputs.has(name)){
  const run=spawnSync(native,['-v','error','-y',...args,join(root,name)]);
  expect(run.status,String(run.stderr)).toBe(0);inputs.add(name);
 }
 return name;
}
const pans:Readonly<Record<string,string>>={
 mono:'mono|c0=c0',stereo:'stereo|c0=c0|c1=0.6*c0','3.0':'3.0|c0=c0|c1=0.5*c0|c2=0.3*c0','3.0(back)':'3.0(back)|c0=c0|c1=0.5*c0|c2=0.3*c0',
 '4.0':'4.0|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.2*c0',quad:'quad|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.2*c0','quad(side)':'quad(side)|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.2*c0',
 '5.0':'5.0|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.2*c0|c4=0.7*c0','5.0(side)':'5.0(side)|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.2*c0|c4=0.7*c0',
 '5.1':'5.1|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.1*c0|c4=0.7*c0|c5=0.2*c0','5.1(side)':'5.1(side)|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.1*c0|c4=0.7*c0|c5=0.2*c0',
 '7.0':'7.0|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.2*c0|c4=0.7*c0|c5=0.4*c0|c6=0.6*c0','7.1':'7.1|c0=c0|c1=0.5*c0|c2=0.3*c0|c3=0.1*c0|c4=0.7*c0|c5=0.2*c0|c6=0.4*c0|c7=0.6*c0',
};
/** A WAV of a full-scale-ish chirp plus noise in the given layout, codec, rate and sample count. */
function wav(layout:string,codec:string,rate:number,samples:number):string{
 const name=`in-${layout.replace(/[()]/g,'_')}-${codec}-${rate}-${samples}.wav`;
 return made(name,['-f','lavfi','-i',`aevalsrc=0.9*sin(2*PI*(200+900*t)*t)+0.08*(random(0)-0.5):s=${rate}:d=1`,'-af',`pan=${pans[layout]},atrim=end_sample=${samples}`,'-c:a',codec]);
}
let serial=0;
const resolveNative=(arg:string)=>inputs.has(arg)?join(root,arg):arg,resolvePort=(arg:string)=>inputs.has(arg)?'/'+arg:arg;
/** Runs the command through the pinned Native ffmpeg and the port with the same output name; status, file set and bytes must match. */
async function compare(api:FFmpeg,args:readonly string[],output:string,label=`${args.join(' ')} ${output}`):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id));
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(run.status,`${label} native ${run.stderr}`).toBe(0);
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))}`).toBe(0);
 expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
 for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native fails with a status and message; the port fails alike, before any output. */
async function fails(api:FFmpeg,args:readonly string[],output:string,message:RegExp,status:number):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(status);
 expect(run.stderr).toMatch(message);
 const result=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(status);expect(result.outputs).toEqual([]);
 expect(result.diagnostics.map(entry=>String((entry as {message?:string}).message)).join('\n'),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
/** Native succeeds (or fails differently); the port refuses before writing anything, with an explicit message. */
async function refused(api:FFmpeg,args:readonly string[],output:string,message:RegExp,nativeStatus=0):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(nativeStatus);
 const result=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
const PLANAR:readonly (readonly [string,string])[]=[['pcm_s8_planar','pcm_u8'],['pcm_s16le_planar','pcm_s16le'],['pcm_s16be_planar','pcm_s16le'],['pcm_s24le_planar','pcm_s24le'],['pcm_s32le_planar','pcm_s32le']];
it('encodes every planar PCM codec to the per-packet listing muxers and null like Native',async()=>{
 let compared=0;
 for(const [codec,source] of PLANAR)for(const layout of ['mono','stereo','5.1'])for(const samples of [1,4097,9000]){
  const input=wav(layout,source,44100,samples);
  for(const muxer of ['framecrc','framemd5','framehash']){await compare(small,['-i',input,'-c:a',codec,...(compared%2?['-bitexact']:[]),'-f',muxer],`${codec}-${layout}-${samples}.${muxer}`);compared++;}
 }
 // Time selection, frame limits, a conversion from another sample format and a raw input keep Native's packet boundaries.
 const stereo=wav('stereo','pcm_s16le',48000,30000),wide24=wav('stereo','pcm_s24le',48000,30000);
 for(const [args,name] of [
  [['-ss','0.1','-t','0.2','-i',stereo,'-c:a','pcm_s16le_planar','-f','framecrc'],'seek.crc'],
  [['-i',stereo,'-ss','0.05','-t','0.3','-c:a','pcm_s16be_planar','-f','framemd5'],'output-seek.md5'],
  [['-i',stereo,'-frames:a','3','-c:a','pcm_s32le_planar','-f','framecrc'],'frames.crc'],
  [['-i',wide24,'-c:a','pcm_s16le_planar','-f','framecrc'],'s24-to-s16.crc'],
  [['-i',stereo,'-c:a','pcm_s24le_planar','-f','framemd5'],'s16-to-s24.md5'],
  [['-f','s16le','-ar','22050','-ac','2','-i',made('raw.s16',['-i',join(root,stereo),'-f','s16le']),'-c:a','pcm_s16le_planar','-f','framecrc'],'raw.crc'],
 ] as const){await compare(small,args,name);compared++;}
 expect(compared).toBe(141);
 const result=await small.exec(['-i','/'+stereo,'-c:a','pcm_s8_planar','-f','null','/null-output']);
 expect(result.exitCode).toBe(0);expect(result.outputs).toEqual([]);expect(existsSync(join(root,'null-output'))).toBe(false);
},900000);
// The forced decoder reads Native's demuxer packets whole, so the wide budget holds one (the small one refuses it).
it('decodes WAV and raw packets with a forced planar decoder like Native',async()=>{
 let compared=0;
 for(const [codec,source] of PLANAR){
  if(codec==='pcm_s16be_planar')continue;
  for(const layout of ['mono','stereo','5.1'])for(const [output,format] of [['crc','framecrc'],['wav','wav']] as const){
   const input=wav(layout,source,44100,9000);
   await compare(wide,['-c:a',codec,'-i',input,...(format==='framecrc'?['-f','framecrc']:[])],`dec-${codec}-${layout}.${output}`);compared++;
  }
 }
 const raw=made('raw-be.s16',['-i',join(root,wav('stereo','pcm_s16le',44100,9000)),'-f','s16be']);
 await compare(wide,['-f','s16be','-ar','44100','-ac','2','-c:a','pcm_s16be_planar','-i',raw,'-f','framecrc'],'dec-be.crc');compared++;
 await compare(wide,['-f','s16be','-ar','44100','-ac','2','-acodec','pcm_s16be_planar','-i',raw,'-c:a','pcm_s24le','-f','framemd5'],'dec-be.md5');compared++;
 expect(compared).toBe(26);
},600000);
it('encodes pcm_dvd and pcm_bluray to the frame listings like Native',async()=>{
 let compared=0;
 for(const codec of ['pcm_dvd','pcm_bluray'])for(const source of ['pcm_s16le','pcm_s24le','pcm_s32le','pcm_u8','pcm_alaw'])for(const layout of ['mono','stereo','7.1'])for(const samples of [1,169,4801]){
  const input=wav(layout,source,48000,samples);
  await compare(small,['-i',input,'-c:a',codec,'-f',compared%3===0?'framemd5':compared%3===1?'framecrc':'framehash'],`${codec}-${source}-${layout}-${samples}.txt`);compared++;
 }
 // Rates, the Blu-ray layout table, the back-to-side relabelling, float input (scalar conversion) and the whole-stream hashes.
 for(const layout of ['3.0','3.0(back)','4.0','quad','quad(side)','5.0','5.0(side)','5.1','5.1(side)','7.0'])for(const source of ['pcm_s16le','pcm_s24le']){await compare(small,['-i',wav(layout,source,96000,5000),'-c:a','pcm_bluray','-f','framecrc'],`bluray-${layout}-${source}.crc`);compared++;}
 for(const rate of [96000,192000]){await compare(small,['-i',wav('stereo','pcm_s24le',rate,7000),'-c:a','pcm_bluray','-f','framemd5'],`bluray-${rate}.md5`);compared++;}
 for(const layout of ['5.1','5.1(side)']){await compare(small,['-i',wav(layout,'pcm_s16le',96000,5000),'-c:a','pcm_dvd','-f','framecrc'],`dvd-${layout}.crc`);compared++;}
 await compare(small,['-i',wav('stereo','pcm_s24le',96000,7001),'-c:a','pcm_dvd','-f','framecrc'],'dvd-96k.crc');compared++;
 await compare(small,['-cpuflags','0','-i',wav('stereo','pcm_f32le',48000,5000),'-c:a','pcm_dvd','-f','framecrc'],'dvd-f32.crc');compared++;
 await compare(small,['-cpuflags','0','-i',wav('mono','pcm_f64le',48000,5000),'-c:a','pcm_bluray','-f','framecrc'],'bluray-f64.crc');compared++;
 for(const muxer of ['md5','crc','streamhash']){await compare(small,['-i',wav('stereo','pcm_s16le',48000,4801),'-c:a','pcm_bluray','-f',muxer],`bluray.${muxer}`);await compare(small,['-i',wav('stereo','pcm_s24le',48000,4801),'-c:a','pcm_dvd','-f',muxer],`dvd.${muxer}`);compared+=2;}
 await compare(small,['-ss','0.02','-t','0.05','-i',wav('stereo','pcm_s16le',48000,9000),'-c:a','pcm_dvd','-f','framecrc'],'dvd-seek.crc');compared++;
 expect(compared).toBe(124);
},900000);
it('muxes pcm_dvd into the program stream muxers like Native, alone and beside MPEG-2 video',async()=>{
 let compared=0;
 for(const format of ['vob','dvd','mpeg','svcd','vcd'])for(const [layout,source,rate,samples] of [['stereo','pcm_s16le',48000,24000],['mono','pcm_s24le',48000,9001],['5.1','pcm_s16le',48000,20000],['7.1','pcm_s24le',48000,20000],['stereo','pcm_s24le',96000,30000],['stereo','pcm_s32le',48000,171]] as const){
  await compare(wide,['-i',wav(layout,source,rate,samples),'-c:a','pcm_dvd','-f',format],`ps-${format}-${layout}-${source}-${rate}.bin`);compared++;
 }
 const s16=wav('stereo','pcm_s16le',48000,48000);
 for(const name of ['named.vob','named.dvd','named.mpg']){await compare(wide,['-i',s16,'-c:a','pcm_dvd'],name);compared++;}
 for(const [option,value] of [['-packetsize','4096'],['-muxrate','10080000'],['-preload','200000']] as const){await compare(wide,['-i',s16,'-c:a','pcm_dvd',option,value,'-f','dvd'],`opt${option}.dvd`);compared++;}
 const video=made('in.yuv',['-f','lavfi','-i','mandelbrot=size=96x64:rate=25','-frames:v','20','-pix_fmt','yuv420p','-f','rawvideo']);
 const raw=['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i',video];
 await compare(wide,[...raw,'-i',s16,'-c:v','mpeg2video','-c:a','pcm_dvd','-threads','1'],'video.dvd');
 await compare(wide,[...raw,'-i',wav('stereo','pcm_s24le',48000,48000),'-c:v','mpeg2video','-c:a','pcm_dvd','-threads','1','-f','vob'],'video.vob');
 compared+=2;
 expect(compared).toBe(38);
 // pcm_dvd_encode_init's bit rate ceiling (EINVAL) and refusals of what Native converts first.
 await fails(wide,['-i',wav('7.1','pcm_s16le',96000,2000),'-c:a','pcm_dvd','-f','vob'],'big.vob',/Too big bitrate: reduce sample rate, bitdepth or channels\./,234);
 await fails(small,['-i',wav('5.1','pcm_s24le',96000,2000),'-c:a','pcm_dvd','-f','framecrc'],'big.crc',/Too big bitrate/,234);
 await refused(wide,['-i',wav('stereo','pcm_s16le',44100,2000),'-c:a','pcm_dvd','-f','vob'],'rate.vob',/pcm_dvd encodes 48000, 96000 Hz/);
 await refused(wide,['-i',wav('4.0','pcm_s16le',48000,2000),'-c:a','pcm_dvd','-f','vob'],'layout.vob',/pcm_dvd encodes the mono, stereo/);
 await refused(wide,['-i',wav('stereo','pcm_u8',48000,2000),'-c:a','pcm_dvd','-f','vob'],'u8.vob',/pcm_dvd encoding of pcm_u8 WAV input is not implemented/);
 await refused(wide,['-i',s16,'-c:a','pcm_dvd','-b:a','128k','-f','vob'],'bitrate.vob',/-b:a with the pcm_dvd encoder/);
},900000);
it('demuxes and decodes Native-muxed pcm_dvd program streams like Native',async()=>{
 let compared=0;
 const video=made('in.yuv',['-f','lavfi','-i','mandelbrot=size=96x64:rate=25','-frames:v','20','-pix_fmt','yuv420p','-f','rawvideo']);
 for(const format of ['vob','dvd','mpeg','svcd','vcd'])for(const [layout,source,rate,samples] of [['stereo','pcm_s16le',48000,24000],['mono','pcm_s24le',48000,9001],['5.1','pcm_s16le',48000,20000],['7.1','pcm_s24le',48000,20000],['stereo','pcm_s24le',96000,30000],['stereo','pcm_s32le',48000,171],['mono','pcm_s16le',96000,30001]] as const){
  const name=made(`src-${format}-${layout}-${source}-${rate}-${samples}.${format==='mpeg'?'mpg':format}`,['-i',join(root,wav(layout,source,rate,samples)),'-c:a','pcm_dvd','-f',format]);
  await compare(wide,['-i',name,'-f','framemd5'],`dec-${name}.md5`);
  await compare(wide,['-i',name],`dec-${name}.wav`);
  compared+=2;
 }
 const big=made('src-big.vob',['-i',join(root,wav('stereo','pcm_s24le',48000,48000)),'-c:a','pcm_dvd','-packetsize','8192','-f','vob']);
 for(const [args,name] of [[['-i',big,'-f','framecrc'],'big.crc'],[['-f','mpeg','-i',big,'-f','framemd5'],'declared.md5'],[['-i',big,'-c:a','pcm_s24le','-f','framemd5'],'s24.md5'],[['-i',big,'-map','0:a','-f','s32le'],'big.raw'],[['-i',big],'big.aiff'],[['-cpuflags','0','-i',big,'-c:a','pcm_f32le','-f','framecrc'],'f32.crc']] as const){await compare(wide,args,name);compared++;}
 expect(compared).toBe(76);
 const withVideo=made('src-video.dvd',['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i',join(root,video),'-i',join(root,wav('stereo','pcm_s16le',48000,48000)),'-c:v','mpeg2video','-c:a','pcm_dvd','-threads','1']);
 await refused(wide,['-i',withVideo,'-map','0:a','-f','framemd5'],'video.md5',/mpeg2video stream .* is not implemented: only pcm_dvd audio is decoded/);
 await refused(wide,['-i',big,'-af','volume=0.5','-f','framemd5'],'filter.md5',/-af with decoded MPEG program stream pcm_dvd audio is not implemented/);
 await refused(wide,['-i',big,'-t','0.1','-f','framemd5'],'trim.md5',/-t with decoded MPEG program stream pcm_dvd audio is not implemented/);
},900000);
it('muxes pcm_bluray into MPEG-TS and M2TS like Native and decodes it back',async()=>{
 let compared=0;
 const cases:readonly (readonly [string,string,number,number])[]=[['stereo','pcm_s16le',48000,24000],['mono','pcm_s16le',48000,4801],['stereo','pcm_s24le',48000,24001],['3.0(back)','pcm_s24le',96000,9000],['5.1','pcm_s16le',48000,20000],['5.1(side)','pcm_s24le',48000,20000],['7.0','pcm_s16le',48000,20000],['7.1','pcm_s24le',48000,20000],['7.1','pcm_s16le',192000,30000],['quad','pcm_s16le',48000,9000],['stereo','pcm_s32le',48000,9000]];
 for(const [layout,source,rate,samples] of cases){
  const input=wav(layout,source,rate,samples),tag=`${layout.replace(/[()]/g,'_')}-${source}-${rate}`;
  await compare(wide,['-i',input,'-c:a','pcm_bluray'],`bd-${tag}.m2ts`);
  await compare(wide,['-i',input,'-c:a','pcm_bluray'],`bd-${tag}.ts`);
  compared+=2;
 }
 const s16=wav('stereo','pcm_s16le',48000,48000);
 for(const [args,name] of [[['-mpegts_m2ts_mode','1','-f','mpegts'],'forced.bin'],[['-mpegts_m2ts_mode','0'],'off.m2ts'],[['-mpegts_m2ts_mode','true'],'true.ts'],[['-f','mpegts'],'declared.m2ts'],[['-map','0:a'],'mapped.mts']] as const){await compare(wide,['-i',s16,'-c:a','pcm_bluray',...args],name);compared++;}
 // Native-muxed M2TS files decoded by both sides (framecrc, framemd5, WAV and converted PCM).
 for(const [layout,source,rate,samples] of cases){
  const m2ts=made(`src-${layout.replace(/[()]/g,'_')}-${source}-${rate}.m2ts`,['-i',join(root,wav(layout,source,rate,samples)),'-c:a','pcm_bluray']);
  await compare(wide,['-i',m2ts,'-f','framecrc'],`dec-${m2ts}.crc`);
  await compare(wide,['-i',m2ts,'-f','framemd5'],`dec-${m2ts}.md5`);
  await compare(wide,['-i',m2ts],`dec-${m2ts}.wav`);
  compared+=3;
 }
 const m2ts=made('src-conv.m2ts',['-i',join(root,wav('stereo','pcm_s24le',48000,9000)),'-c:a','pcm_bluray']);
 await compare(wide,['-i',m2ts,'-c:a','pcm_s16le','-f','framecrc'],'dec-conv-s16.crc');
 await compare(wide,['-cpuflags','0','-i',m2ts,'-c:a','pcm_f32le','-f','framemd5'],'dec-conv-f32.md5');
 await compare(wide,['-f','mpegts','-i',m2ts,'-map','0:a','-c:a','pcm_s24le'],'dec-declared.wav');
 await compare(wide,['-i',m2ts],'dec.aiff');
 await compare(wide,['-i',m2ts,'-f','s16le'],'dec.raw');
 compared+=5;
 expect(compared).toBe(65);
 await refused(wide,['-i',wav('stereo','pcm_s16le',44100,2000),'-c:a','pcm_bluray'],'rate.m2ts',/pcm_bluray encodes 48000, 96000, 192000 Hz/);
 await refused(wide,['-i',wav('quad','pcm_s32le',48000,2000),'-c:a','pcm_bluray'],'s32-relabel.m2ts',/relabelled as Native's rematrix does/);
 await refused(wide,['-i',s16,'-c:a','pcm_bluray','-muxrate','10000000'],'muxrate.m2ts',/Unsupported output option for pcm_bluray MPEG-TS encoding: -muxrate/);
 await refused(wide,['-i',m2ts,'-c:a','copy','-f','framecrc'],'copy.crc',/not supported for decoding or stream copy/);
},900000);
it('writes the WAV fact chunk of decoded pcm_dvd program streams from the packet timestamps like Native',async()=>{
 // wavenc.c writes maxpts - minpts + last_duration for every tag but WAVE_FORMAT_PCM; the PS PTS leave gaps, so the count
 // differs from the sample count (48420 against 48000 for one second of stereo s16).
 let compared=0;
 for(const [layout,source,rate,samples,format] of [['stereo','pcm_s16le',48000,48000,'vob'],['5.1','pcm_s24le',48000,62400,'vob'],['mono','pcm_s16le',96000,30001,'dvd'],['stereo','pcm_s24le',48000,9001,'mpeg']] as const){
  const name=made(`fact-${format}-${layout}-${source}-${rate}-${samples}.${format==='mpeg'?'mpg':format}`,['-i',join(root,wav(layout,source,rate,samples)),'-c:a','pcm_dvd','-f',format]);
  for(const codec of ['pcm_f32le','pcm_f64le','pcm_alaw','pcm_mulaw']){await compare(wide,['-cpuflags','0','-i',name,'-c:a',codec],`fact-${name}-${codec}.wav`);compared++;}
 }
 const big=made('fact-big.vob',['-i',join(root,wav('stereo','pcm_s24le',48000,48000)),'-c:a','pcm_dvd','-packetsize','8192','-f','vob']);
 await compare(wide,['-cpuflags','0','-i',big,'-c:a','pcm_f32le','-f','wav'],'fact-big.wav');compared++;
 expect(compared).toBe(17);
},900000);
it('writes multichannel AIFF CHAN chunks with the mov layout tag like Native',async()=>{
 // ff_mov_write_chan: a layout listed in isom.c mov_channel_layout (5.1, 5.1(side), 7.1, 4.0, ...) is written as its tag.
 let compared=0;
 for(const layout of ['3.0','4.0','quad','5.0','5.1','5.1(side)','7.1']){await compare(small,['-i',wav(layout,'pcm_s16le',48000,4000)],`chan-${layout.replace(/[()]/g,'_')}.aiff`);compared++;}
 const vob=made('chan-51.vob',['-i',join(root,wav('5.1','pcm_s24le',48000,20000)),'-c:a','pcm_dvd','-f','vob']);
 await compare(wide,['-i',vob],'chan-vob.aiff');compared++;
 for(const layout of ['5.1','7.1','5.1(side)']){
  const m2ts=made(`chan-${layout.replace(/[()]/g,'_')}.m2ts`,['-i',join(root,wav(layout,'pcm_s16le',48000,20000)),'-c:a','pcm_bluray']);
  await compare(wide,['-i',m2ts],`chan-m2ts-${layout.replace(/[()]/g,'_')}.aiff`);compared++;
 }
 expect(compared).toBe(11);
},900000);
it('parses -mpegts_m2ts_mode as set_string_bool does',async()=>{
 const s16=wav('stereo','pcm_s16le',48000,4800);let compared=0;
 for(const [value,name] of [['enabled','enabled.ts'],['disabled','disabled.m2ts'],['TRUE','upper.ts'],['Off','off.m2ts'],['','empty.m2ts'],[' 1','space.ts'],['+1','plus.ts'],['-1','minus.m2ts'],['-0','zero.m2ts'],['4294967297','wrap.ts'],['99999999999999999999','saturate.m2ts']] as const){
  await compare(wide,['-i',s16,'-c:a','pcm_bluray','-mpegts_m2ts_mode',value],name);compared++;
 }
 expect(compared).toBe(11);
 for(const value of ['AUTO','Auto','2','1x',' ','1 ','+','0x1','En'])await fails(wide,['-i',s16,'-c:a','pcm_bluray','-mpegts_m2ts_mode',value],'bad.m2ts',new RegExp(`Unable to parse "mpegts_m2ts_mode" option value "${value.replace(/[+]/g,'\\+')}" as boolean`),234);
},300000);
it('names the pcm_dvd program stream route in its refusals',async()=>{
 const s16=wav('stereo','pcm_s16le',48000,24000);
 await refused(wide,['-i',s16,'-t','0.3','-c:a','pcm_dvd'],'trim.vob',/^Unsupported output option for pcm_dvd program stream encoding: -t$/);
 await refused(wide,['-i',s16,'-c:a','pcm_dvd','-ss','0.1','-f','dvd'],'seek.dvd',/^Unsupported output option for pcm_dvd program stream encoding: -ss$/);
 await refused(wide,['-i',s16,'-c:a','mp2','-t','0.3','-f','vob'],'trim-mp2.vob',/^Unsupported output option for MP2 program stream encoding: -t$/);
},300000);
it('refuses planar and LPCM codecs where this port or Native does, before any output',async()=>{
 const stereo=wav('stereo','pcm_s16le',48000,4000);
 for(const [codec,output,status] of [['pcm_s16le_planar','planar.wav',178],['pcm_s16le_planar','planar.au',234],['pcm_s24le_planar','planar.flv',178],['pcm_dvd','dvd.wav',178],['pcm_bluray','bluray.aiff',234]] as const){
  await refused(small,['-i',stereo,'-c:a',codec],output,/muxer does not support/,status);
 }
 await refused(small,['-i',stereo,'-c:a','pcm_s16le_planar','-f','md5'],'planar.md5',/md5 muxer output of the planar pcm_s16le_planar codec is not implemented/);
 await refused(small,['-i',stereo,'-c:a','pcm_s16le_planar','-af','volume=0.5','-f','framecrc'],'filter.crc',/pcm_s16le_planar with -af is not implemented/);
 await refused(small,['-i',stereo,'-c:a','pcm_dvd','-frames:a','2','-f','framecrc'],'frames.crc',/pcm_dvd with -frames is not implemented/);
 await refused(small,['-c:a','pcm_s16le_planar','-i',stereo,'-t','0.01','-f','framecrc'],'dec-t.crc',/decoder with -ss, -t or -to is not implemented/);
 await refused(small,['-c:a','pcm_s24le_planar','-i',stereo,'-f','framecrc'],'dec-mismatch.crc',/implemented for input packets of 3-byte samples, not pcm_s16le/);
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const run0=spawnSync(native,['-v','error','-y','-f','lavfi','-i','sine=sample_rate=48000:duration=0.6','-ac','2','-c:a','pcm_s24le',join(cli,'in.wav')]);expect(run0.status).toBe(0);
 const bd=spawnSync(native,['-v','error','-y','-i',join(cli,'in.wav'),'-c:a','pcm_bluray',join(cli,'in.m2ts')]);expect(bd.status).toBe(0);
 const vob=spawnSync(native,['-v','error','-y','-i',join(cli,'in.wav'),'-c:a','pcm_dvd','-f','vob',join(cli,'in.vob')]);expect(vob.status).toBe(0);
 const commands:readonly (readonly string[])[]=[
  ['-i','in.wav','-c:a','pcm_dvd','-f','vob','out.vob'],
  ['-i','in.wav','-c:a','pcm_bluray','out.m2ts'],
  ['-i','in.wav','-c:a','pcm_s24le_planar','-f','framemd5','out.md5'],
  ['-i','in.m2ts','-f','framemd5','dec.md5'],
  ['-c:a','pcm_s24le_planar','-i','in.wav','out.wav'],
  ['-i','in.vob','-f','framemd5','dec-vob.md5'],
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
