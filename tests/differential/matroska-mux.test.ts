import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';

// Byte-exact Matroska files against the pinned Native reference with -bitexact, plus the framemd5 of the muxed packets
// as Native demuxes them, on the backend API and the Node CLI launcher for every scoped route:
// PCM (the PCM backend registry muxer), rawvideo encoding, H.264 stream copy from MP4 and FLAC stream copy.
const native=resolve('.build/reference/ffmpeg');
let root='';
beforeAll(()=>{pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-matroska-'));});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){const result=spawnSync(native,['-hide_banner','-v','error',...args],{cwd:root,encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);return result;}
function framemd5(file:string):string{const result=spawnSync(native,['-hide_banner','-v','error','-i',file,'-map','0','-c','copy','-f','framemd5','-'],{cwd:root,encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});expect(result.status,result.stderr).toBe(0);return result.stdout;}
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:4*1024*1024,maxPendingPackets:64,maxCpuTimeMs:60000};
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget}).exec(args);}
/** Native writes <name>.native.mkv from a relative argv; Edge writes /<name>.edge.mkv from the same argv with absolute VFS paths. */
async function compare(name:string,inputArgs:readonly string[],input:string,outputArgs:readonly string[]):Promise<void>{
 run([...inputArgs,'-i',input,...outputArgs,'-y',`${name}.native.mkv`]);
 const result=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,`/${name}.edge.mkv`]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(0);
 const expected=readFileSync(join(root,`${name}.native.mkv`)),actual=readFileSync(join(root,`${name}.edge.mkv`));
 expect(actual.length,name).toBe(expected.length);expect(Buffer.compare(actual,expected),name).toBe(0);
 expect(framemd5(`${name}.edge.mkv`),name).toBe(framemd5(`${name}.native.mkv`));
}
function launcherRefuses(args:readonly string[],message:RegExp){const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});expect(result.status,result.stdout).not.toBe(0);expect(result.stdout+result.stderr).toMatch(message);}
function launcher(args:readonly string[]){const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});expect(result.status,result.stderr+result.stdout).toBe(0);}
function wav(name:string,rate:number,channels:number,codec:string,seconds:number,frequency=441):string{const file=`${name}.wav`;if(!existsSync(join(root,file)))run(['-f','lavfi','-i',`sine=frequency=${frequency}:sample_rate=${rate}:duration=${seconds}`,'-ac',String(channels),'-c:a',codec,'-bitexact','-y',file]);return file;}
function pattern(bytes:number,seed:number):Uint8Array{const out=new Uint8Array(bytes);let x=seed>>>0||1;for(let i=0;i<bytes;i++){x^=x<<13;x^=x>>>17;x^=x<<5;out[i]=x&255;}return out;}

it('matches Native PCM Matroska files for s16/s24/s32/f32 encoding and copy across rates, layouts and cluster splits',async()=>{
 const cases:[string,number,number,string,number,string][]=[
  ['m8k',8000,1,'pcm_s16le',7,'pcm_s16le'],['m8kcopy',8000,1,'pcm_s16le',7,'copy'],
  ['st44',44100,2,'pcm_s16le',0.5,'pcm_s16le'],['st48long',48000,2,'pcm_s16le',12.3,'pcm_s16le'],['st48to24',48000,2,'pcm_s16le',3,'pcm_s24le'],
  ['s24copy',44100,2,'pcm_s24le',6,'copy'],['s24to32',44100,2,'pcm_s24le',2,'pcm_s32le'],['s32m22',22050,1,'pcm_s32le',11,'pcm_s32le'],
  ['s32tof32',22050,1,'pcm_s32le',4,'pcm_f32le'],['f32copy',96000,2,'pcm_f32le',5.5,'copy'],['f32',96000,2,'pcm_f32le',1,'pcm_f32le'],['s16to32',16000,1,'pcm_s16le',9,'pcm_s32le'],
 ];
 for(const [name,rate,channels,codec,seconds,output] of cases)await compare('pcm-'+name,[],wav(`pcm-${rate}-${channels}-${codec}-${seconds}`,rate,channels,codec,seconds),['-c:a',output,'-bitexact']);
 // Output time selection, frame limits and the -fflags +bitexact spelling reach the same muxer.
 const long=wav('pcm-44100-2-pcm_s16le-8',44100,2,'pcm_s16le',8);
 await compare('pcm-ss-t',[],long,['-ss','1.25','-t','5.5','-c:a','pcm_s16le','-bitexact']);
 await compare('pcm-frames',[],long,['-frames:a','77','-c:a','pcm_s24le','-fflags','+bitexact']);
 await compare('pcm-format',[],long,['-c:a','pcm_s16le','-bitexact','-f','matroska']);
 await compare('pcm-input-ss',['-ss','2'],long,['-c:a','copy','-bitexact']);
 // Filtered, resampled and remixed PCM regroups to the Native packet schedule and sections before muxing.
 const mono=wav('pcm-8000-1-pcm_s16le-7',8000,1,'pcm_s16le',7),stereo=wav('pcm-48000-2-pcm_s16le-12.3',48000,2,'pcm_s16le',12.3);
 await compare('pcm-volume',['-cpuflags','0'],stereo,['-af','volume=0.5','-c:a','pcm_s16le','-bitexact']);
 await compare('pcm-atrim',[],stereo,['-af','atrim=start=1:end=3','-c:a','pcm_s16le','-bitexact']);
 await compare('pcm-apad',[],mono,['-af','apad=pad_dur=2','-c:a','pcm_s16le','-bitexact']);
 await compare('pcm-resample',['-cpuflags','0'],stereo,['-ar','44100','-c:a','pcm_s16le','-bitexact']);
 await compare('pcm-remix',[],stereo,['-ac','1','-c:a','pcm_s16le','-bitexact']);
 await compare('pcm-asetnsamples',[],mono,['-af','asetnsamples=n=1000','-c:a','pcm_s32le','-bitexact']);
 writeFileSync(join(root,'pcm.s16'),pattern(32000,11));
 await compare('pcm-raw-input',['-f','s16le','-ar','16000','-ac','1'],'pcm.s16',['-c:a','pcm_s24le','-bitexact']);
},240000);

it('refuses WAV/AIFF/AU inputs whose global metadata Native copies into Matroska Info/Title and Tags, and matches Native without it',async()=>{
 const sine=['-f','lavfi','-i','sine=frequency=441:sample_rate=44100:duration=0.5'];
 const tagged:[string,string[],string][]=[
  ['meta-title.wav',['-c:a','pcm_s16le','-metadata','title=hello'],'hello'],
  ['meta-artist.wav',['-c:a','pcm_s16le','-metadata','artist=Bob','-metadata','comment=hi'],'Bob'],
  ['meta-title.aiff',['-c:a','pcm_s16be','-metadata','title=TitleT'],'TitleT'],
  ['meta-author.aiff',['-c:a','pcm_s16be','-metadata','author=Ann'],'Ann'],
  ['meta-title.au',['-c:a','pcm_s16be','-metadata','title=AuT','-metadata','artist=AuA'],'AuA'],
 ];
 for(const [file,args,text] of tagged){
  run([...sine,...args,'-y',file]);
  // Native carries the tag into the Matroska file, so accepting the input would silently differ.
  run(['-i',file,'-c:a','pcm_s16le','-bitexact','-y',`${file}.native.mkv`]);
  expect(readFileSync(join(root,`${file}.native.mkv`)).includes(Buffer.from(text)),file).toBe(true);
  const result=await edge(['-y','-i','/'+file,'-c:a','pcm_s16le','-bitexact',`/${file}.edge.mkv`]);
  expect(result.exitCode,file).not.toBe(0);expect(result.diagnostics.at(-1)?.message,file).toMatch(/Input metadata for the Matroska muxer is not implemented/);
  expect(existsSync(join(root,`${file}.edge.mkv`)),file).toBe(false);
  launcherRefuses(['-y','-i','/'+file,'-c:a','pcm_s16le','-bitexact',`/${file}.cli.mkv`],/Input metadata for the Matroska muxer/);
  expect(existsSync(join(root,`${file}.cli.mkv`)),file).toBe(false);
 }
 // The same inputs were silently mismatched by the WAV, AIFF and AU muxers, which also write these tags: now refused too.
 for(const [file,extension,label] of [['meta-title.wav','wav','WAV'],['meta-title.aiff','aiff','AIFF'],['meta-title.au','au','AU']] as const){
  run(['-i',file,'-bitexact','-y',`${file}.native.${extension}`]);
  const result=await edge(['-y','-i','/'+file,'-bitexact',`/${file}.edge.${extension}`]);
  expect(result.exitCode,file).not.toBe(0);expect(result.diagnostics.at(-1)?.message,file).toBe(`Input metadata for the ${label} muxer is not implemented`);
  expect(existsSync(join(root,`${file}.edge.${extension}`)),file).toBe(false);
 }
 expect(readFileSync(join(root,'meta-title.wav.native.wav')).includes(Buffer.from('INAM')),'wav INAM').toBe(true);
 expect(readFileSync(join(root,'meta-title.aiff.native.aiff')).includes(Buffer.from('NAME')),'aiff NAME').toBe(true);
 expect(readFileSync(join(root,'meta-title.au.native.au')).includes(Buffer.from('AuT')),'au title').toBe(true);
 // Inputs whose header exports nothing a muxer writes stay byte-identical: an ISFT-only INFO list (non-bitexact Lavf WAV,
 // "encoder" is deleted under bitexact), an AU comment (not an au.c annotation key), an unterminated AU annotation entry
 // and an INFO list with a zero-code entry.
 run([...sine,'-c:a','pcm_s16le','-y','meta-isft.wav']);
 await compare('meta-isft',[],'meta-isft.wav',['-c:a','pcm_s16le','-bitexact']);
 run([...sine,'-c:a','pcm_s16be','-metadata','comment=zz','-y','meta-comment.au']);
 await compare('meta-comment-au',[],'meta-comment.au',['-c:a','pcm_s24le','-bitexact']);
 const samples=pattern(4000,9),unterminated=Buffer.alloc(32+samples.length);
 [0x2e736e64,32,samples.length,3,8000,1].forEach((value,i)=>unterminated.writeUInt32BE(value,i*4));unterminated.write('title=ab',24,'latin1');unterminated.set(samples,32);
 writeFileSync(join(root,'meta-unterminated.au'),unterminated);
 await compare('meta-unterminated-au',[],'meta-unterminated.au',['-c:a','pcm_s16le','-bitexact']);
 const isft=readFileSync(join(root,'meta-isft.wav')),listAt=isft.indexOf('LIST'),listSize=isft.readUInt32LE(listAt+4),zero=Buffer.alloc(8);
 const withZero=Buffer.concat([isft.subarray(0,listAt+8+4),zero,isft.subarray(listAt+8+4)]);withZero.writeUInt32LE(listSize+8,listAt+4);withZero.writeUInt32LE(withZero.length-8,4);
 writeFileSync(join(root,'meta-zero-info.wav'),withZero);
 await compare('meta-zero-info',[],'meta-zero-info.wav',['-c:a','pcm_s16le','-bitexact']);
},120000);

it('matches Native rawvideo V_UNCOMPRESSED files for every scoped pixel format, rates and selections',async()=>{
 writeFileSync(join(root,'video.raw'),pattern(1000000,7));
 const cases:[string,string[],string[]][]=[
  ['yuv420p',['-pix_fmt','yuv420p','-s','16x8'],['-frames:v','40']],
  ['yuv422p-ntsc',['-pix_fmt','yuv422p','-s','32x18','-framerate','30000/1001'],['-frames:v','200']],
  ['gray-clusters',['-pix_fmt','gray','-s','64x48','-framerate','24'],[]],
  ['nv12',['-pix_fmt','nv12','-s','22x14','-framerate','10'],['-frames:v','300']],
  ['nv21',['-pix_fmt','nv21','-s','16x16'],['-frames:v','5']],
  ['rgba',['-pix_fmt','rgba','-s','8x8','-framerate','60'],['-frames:v','400']],
  ['yuv420p-t',['-pix_fmt','yuv420p','-s','16x8'],['-t','3']],
  ['yuv420p-ss',['-pix_fmt','yuv420p','-s','16x8'],['-ss','1','-frames:v','30']],
  ['yuv420p-odd',['-pix_fmt','yuv420p','-s','15x9','-framerate','12.5'],['-frames:v','90']],
 ];
 for(const [name,input,output] of cases)await compare('raw-'+name,['-f','rawvideo',...input],'video.raw',[...output,'-c:v','rawvideo','-bitexact']);
},240000);

it('matches Native H.264 stream copy from every frozen scoped MP4 input, with maps and a declared input format',async()=>{
 const corpus=loadH264Mp4Corpus(),inputs=corpus.inputs.filter(row=>!row.id.startsWith('hd-'));
 expect(inputs.length).toBe(24);
 for(const row of inputs){writeFileSync(join(root,`h264-${row.id}.mp4`),Buffer.from(row.data,'base64'));await compare('h264-'+row.id,[],`h264-${row.id}.mp4`,['-c','copy','-bitexact']);}
 await compare('h264-multi-map0',[],'h264-multi.mp4',['-map','0','-c','copy','-bitexact']);
 await compare('h264-multi-second',[],'h264-multi.mp4',['-map','0:v:1','-c:v','copy','-bitexact']);
 await compare('h264-declared',['-f','mp4'],'h264-manual.mp4',['-an','-vcodec','copy','-fflags','+bitexact','-f','matroska']);
},240000);

it('matches Native H.264 stream copy of the cropped 1918x1078 HD inputs across cluster size limits',async()=>{
 const corpus=loadH264Mp4Corpus();
 for(const row of corpus.inputs.filter(item=>item.id.startsWith('hd-'))){
  writeFileSync(join(root,`${row.id}.mp4`),Buffer.from(row.data,'base64'));
  run(['-i',`${row.id}.mp4`,'-c','copy','-bitexact','-y',`${row.id}.native.mkv`]);
  const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024}),result=await new FFmpeg({filesystem,backend:createMediaBackend(),budget:{...budget,maxResidentBytes:128*1024*1024}}).exec(['-y','-i',`/${row.id}.mp4`,'-c','copy','-bitexact',`/${row.id}.edge.mkv`]);
  expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
  expect(Buffer.compare(readFileSync(join(root,`${row.id}.edge.mkv`)),readFileSync(join(root,`${row.id}.native.mkv`)))).toBe(0);
 }
},240000);

it('matches Native FLAC stream copy for encoded mono/stereo 16/24-bit inputs, comments and copy time selection',async()=>{
 const sources:[string,string[]][]=[
  ['mono16',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=6','-c:a','flac','-bitexact']],
  ['stereo16',['-f','lavfi','-i','sine=frequency=500:sample_rate=48000:duration=11','-ac','2','-c:a','flac','-bitexact']],
  ['stereo24',['-f','lavfi','-i','sine=frequency=700:sample_rate=96000:duration=3','-ac','2','-c:a','flac','-sample_fmt','s32','-bitexact']],
  ['encoder-tag',['-f','lavfi','-i','sine=frequency=900:sample_rate=22050:duration=4','-c:a','flac']],
  ['small-blocks',['-f','lavfi','-i','sine=frequency=1000:sample_rate=8000:duration=7','-c:a','flac','-frame_size','576','-bitexact']],
 ];
 for(const [name,args] of sources){run([...args,'-y',`flac-${name}.flac`]);await compare('flac-'+name,[],`flac-${name}.flac`,['-c','copy','-bitexact']);}
 await compare('flac-declared',['-f','flac'],'flac-stereo16.flac',['-c:a','copy','-vn','-bitexact']);
 await compare('flac-output-t',[],'flac-stereo16.flac',['-t','4','-c','copy','-bitexact']);
 await compare('flac-input-ss',['-ss','2.5'],'flac-mono16.flac',['-acodec','copy','-bitexact']);
},240000);

it('produces the same bytes through the Node CLI launcher on every route',async()=>{
 const pcm=wav('pcm-44100-2-pcm_s16le-0.5',44100,2,'pcm_s16le',0.5);
 run(['-f','lavfi','-i','sine=frequency=500:sample_rate=48000:duration=2','-c:a','flac','-bitexact','-y','cli.flac']);
 writeFileSync(join(root,'cli.raw'),pattern(16*8*3/2*20,3));
 const corpus=loadH264Mp4Corpus();writeFileSync(join(root,'cli.mp4'),Buffer.from(corpus.inputs.find(row=>row.id==='cabac-1')!.data,'base64'));
 const routes:[string,string[],string,string[]][]=[['pcm',[],pcm,['-c:a','pcm_s32le','-bitexact']],['flac',[],'cli.flac',['-c','copy','-bitexact']],['raw',['-f','rawvideo','-pix_fmt','yuv420p','-s','16x8'],'cli.raw',['-c:v','rawvideo','-bitexact']],['h264',[],'cli.mp4',['-c','copy','-bitexact']]];
 for(const [name,input,file,output] of routes){
  run([...input,'-i',file,...output,'-y',`cli-${name}.native.mkv`]);
  launcher(['-y',...input,'-i','/'+file,...output,`/cli-${name}.edge.mkv`]);
  expect(Buffer.compare(readFileSync(join(root,`cli-${name}.edge.mkv`)),readFileSync(join(root,`cli-${name}.native.mkv`))),name).toBe(0);
 }
},240000);

it('refuses unscoped Matroska requests before creating any output',async()=>{
 const pcm=wav('pcm-44100-2-pcm_s16le-0.5',44100,2,'pcm_s16le',0.5);
 writeFileSync(join(root,'refuse.raw'),pattern(16*8*3*4,5));
 const corpus=loadH264Mp4Corpus();writeFileSync(join(root,'refuse.mp4'),Buffer.from(corpus.inputs.find(row=>row.id==='manual')!.data,'base64'));
 run(['-f','lavfi','-i','sine=frequency=500:sample_rate=48000:duration=1','-c:a','flac','-metadata','title=x','-bitexact','-y','refuse-title.flac']);
 run(['-f','lavfi','-i','sine=frequency=500:sample_rate=48000:duration=1','-c:a','aac','-bitexact','-y','refuse-aac.mp4']);
 const refusals:[string[],RegExp][]=[
  [['-i','/'+pcm,'-c:a','pcm_s16le','/r1.mkv'],/requires -bitexact/],
  // A WAV input without -c:a is AC-3 encoded like Native (the matroska default audio codec; tests/differential/ac3-encoder.test.ts);
  // other inputs still need an explicit PCM codec.
  [['-f','s16le','-ar','44100','-ac','2','-i','/refuse.raw','-bitexact','/r2.mkv'],/explicit PCM audio codec/],
  [['-i','/'+pcm,'-c:a','pcm_u8','-bitexact','/r3.mkv'],/does not support pcm_u8/],
  [['-i','/'+pcm,'-c:a','pcm_s16le','-bitexact','/r4.webm'],/Could not write header/],
  [['-f','rawvideo','-pix_fmt','rgb24','-s','16x8','-i','/refuse.raw','-c:v','rawvideo','-bitexact','/r5.mkv'],/Matroska rawvideo output supports/],
  [['-f','rawvideo','-pix_fmt','yuv420p','-s','16x8','-i','/refuse.raw','-bitexact','/r6.mkv'],/explicit -c:v rawvideo/],
  [['-f','rawvideo','-pix_fmt','yuv420p','-s','16x8','-i','/refuse.raw','-c:v','rawvideo','-vf','hflip','-bitexact','/r7.mkv'],/does not implement filters/],
  [['-i','/refuse.mp4','-c','copy','/r8.mkv'],/requires -bitexact/],
  [['-i','/refuse-aac.mp4','-c','copy','-bitexact','/r9.mkv'],/only avc1 H.264 video/],
  [['-f','mp4','-i','/refuse.mp4','-c','copy','-bitexact','-f','webm','/r10.mkv'],/Could not write header/],
  [['-i','/refuse-title.flac','-c','copy','-bitexact','/r11.mkv'],/Vorbis comments other than ENCODER/],
  [['-i','/refuse-title.flac','-c:a','pcm_s16le','-bitexact','/r12.mkv'],/requires stream copy/],
  [['-f','mp4','-i','/refuse.mp4','-c','copy','-bitexact','-cluster_size_limit','1000','/r13.mkv'],/only for WebM outputs/],
  [['-i','/'+pcm,'-af','asetpts=PTS+100','-c:a','pcm_s16le','-bitexact','/r14.mkv'],/asetpts retiming/],
 ];
 for(const [index,[args,message]] of refusals.entries()){
  const result=await edge(args);expect(result.exitCode,args.join(' ')).not.toBe(0);expect(result.diagnostics.at(-1)?.message,args.join(' ')).toMatch(message);
  expect(existsSync(join(root,`r${index+1}.mkv`))).toBe(false);expect(existsSync(join(root,`r${index+1}.webm`))).toBe(false);
 }
},120000);
