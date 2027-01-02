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
const root=mkdtempSync(join(tmpdir(),'edge-dvenc-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<23,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<23,maxWriteBytes:1<<23});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
let sourceSerial=0;
/** A raw picture file (-f rawvideo) rendered by Native from a lavfi graph. */
function picture(graph:string,pixelFormat:string,frames:number):string{
 const name=`src-${sourceSerial++}.yuv`;
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i',graph,'-frames:v',String(frames),'-pix_fmt',pixelFormat,'-f','rawvideo',join(root,name)]);
 expect(made.status,`${graph} ${String(made.stderr)}`).toBe(0);
 return name;
}
/** Raw s16le PCM rendered by Native. */
function pcm(graph:string,seconds:string,channels=2):string{
 const name=`src-${sourceSerial++}.pcm`;
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i',graph,'-t',seconds,'-ac',String(channels),'-f','s16le',join(root,name)]);
 expect(made.status,`${graph} ${String(made.stderr)}`).toBe(0);
 return name;
}
const isSource=(arg:string)=>/^src-\d+\.\w+$/.test(arg);
let serial=0;
const nativeArgs=(args:readonly string[])=>args.map(arg=>isSource(arg)?join(root,arg):arg);
const portArgs=(args:readonly string[])=>args.map(arg=>isSource(arg)?'/'+arg:arg);
/** Runs the command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string,pre:readonly string[]=[]):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${[...pre,...args].join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...pre,...nativeArgs(args),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...pre,...portArgs(args),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 expect(run.status,label).toBe(0);
 expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
 for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native fails with a status (and an empty output); the port fails with the same status and opens nothing. */
async function fails(args:readonly string[],output:string,status:number,message:RegExp):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y',...nativeArgs(args),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,args.join(' ')).toBe(status);
 const result=await api.exec(['-y',...portArgs(args),`/port/${id}/${output}`]);
 expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics.at(-1))}`).toBe(status);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(readdirSync(join(root,'port',String(id))),args.join(' ')).toEqual([]);
}
/** Native succeeds (or fails with nativeStatus); the port refuses before writing anything, temporary files included, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp,backend:FFmpeg=api,pre:readonly string[]=[],nativeStatus=0):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y',...pre,...nativeArgs(args),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(nativeStatus);
 const result=await backend.exec(['-y',...pre,...portArgs(args),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(readdirSync(join(root,'port',String(id))),args.join(' ')).toEqual([]);
}
const PAL='testsrc2=size=720x576:rate=25',NTSC='testsrc2=size=720x480:rate=30000/1001';
const raw=(name:string,pixelFormat:string,size:string,rate:string)=>['-f','rawvideo','-pixel_format',pixelFormat,'-video_size',size,'-framerate',rate,'-i',name];
const palRaw=(name:string,pixelFormat='yuv420p')=>raw(name,pixelFormat,'720x576','25');
const ntscRaw=(name:string)=>raw(name,'yuv422p','720x480','30000/1001');
const s16=(name:string,rate=48000,channels=2)=>['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',name];
/** Pictures with alternating-line detail (2-4-8 DCT under +ildct), noise (the quantiser search down to qno 0 and the final
 * coefficient pruning) and gradients. */
const NOISE='nullsrc=size=%s:rate=%r,geq=lum=random(1)*255:cb=random(2)*255:cr=random(3)*255';
const LINES='testsrc2=size=%s:rate=%r,geq=lum=\'if(mod(Y\\,2)\\,lum(X\\,Y)\\,255-lum(X\\,Y))\':cb=\'cb(X\\,Y)\':cr=\'cr(X\\,Y)\'';
const FIELDS='testsrc2=size=%s:rate=%r,geq=lum=\'if(mod(Y\\,2)\\,lum(X\\,Y)\\,lum(X+7\\,Y))\':cb=\'cb(X\\,Y)\':cr=\'cr(X\\,Y)\'';
const sized=(graph:string,size:string,rate:string)=>graph.replace('%s',size).replace('%r',rate);

it('encodes PAL DV25 4:2:0 video byte-exactly to dv, framemd5, framecrc and rawvideo',async()=>{
 const pal=picture(PAL,'yuv420p',6);
 await compare([...palRaw(pal),'-c:v','dvvideo','-f','framemd5'],'out.md5');
 await compare([...palRaw(pal),'-c:v','dvvideo','-f','framecrc'],'out.crc');
 await compare([...palRaw(pal),'-c:v','dvvideo','-f','rawvideo'],'out.raw');
 await compare([...palRaw(pal),'-f','dv'],'out.dv');
 await compare([...palRaw(pal)],'out.dv');
 await compare([...palRaw(pal),'-c:v','dvvideo','-bitexact'],'out.dv');
 await compare([...palRaw(pal),'-vcodec','dvvideo','-frames:v','3','-f','framemd5','-bitexact'],'out.md5');
 await compare([...palRaw(pal),'-codec:v','dvvideo','-vframes','2','-pix_fmt','yuv420p'],'out.dv');
 for(const graph of ['mandelbrot=size=720x576:rate=25','cellauto=size=720x576:rate=25','smptebars=size=720x576:rate=25',sized(NOISE,'720x576','25'),sized(LINES,'720x576','25'),'color=c=black:size=720x576:rate=25','color=c=white:size=720x576:rate=25'])
  await compare([...palRaw(picture(graph,'yuv420p',2)),'-c:v','dvvideo','-f','framemd5'],'out.md5');
},900000);
it('encodes DVCPRO50 4:2:2 in NTSC and PAL',async()=>{
 const ntsc=picture(NTSC,'yuv422p',4),pal=picture(PAL,'yuv422p',3);
 await compare([...ntscRaw(ntsc),'-c:v','dvvideo','-f','framemd5'],'out.md5');
 await compare([...ntscRaw(ntsc)],'out.dv');
 await compare([...palRaw(pal,'yuv422p'),'-c:v','dvvideo','-f','framemd5'],'out.md5');
 await compare([...palRaw(pal,'yuv422p')],'out.dv');
 for(const graph of [sized(NOISE,'720x480','30000/1001'),sized(LINES,'720x480','30000/1001'),'mandelbrot=size=720x480:rate=30000/1001'])
  await compare([...ntscRaw(picture(graph,'yuv422p',2)),'-c:v','dvvideo','-f','framemd5'],'out.md5');
 await compare([...palRaw(picture(sized(NOISE,'720x576','25'),'yuv422p',2),'yuv422p'),'-c:v','dvvideo','-f','framemd5'],'out.md5');
},900000);
it('matches the 2-4-8 DCT choice of -flags +ildct, quant_deadzone and the forward DCT choices',async()=>{
 for(const [graph,size,rate,format] of [[FIELDS,'720x576','25','yuv420p'],[LINES,'720x576','25','yuv420p'],[FIELDS,'720x480','30000/1001','yuv422p'],[NOISE,'720x576','25','yuv422p']] as const){
  const name=picture(sized(graph,size,rate),format,2),input=raw(name,format,size,rate);
  await compare([...input,'-c:v','dvvideo','-flags','+ildct','-f','framemd5'],'out.md5');
  await compare([...input,'-c:v','dvvideo','-flags','ildct+bitexact','-dct','int','-f','framemd5'],'out.md5');
 }
 const pal=picture(sized(FIELDS,'720x576','25'),'yuv420p',2);
 for(const deadzone of ['0','1','20','1024','default','max'])await compare([...palRaw(pal),'-c:v','dvvideo','-quant_deadzone',deadzone,'-f','framemd5'],'out.md5');
 await compare([...palRaw(pal),'-c:v','dvvideo','-quant_deadzone:v','3','-flags:v','+ildct','-f','framemd5'],'out.md5');
 for(const dct of ['auto','int','mmx','altivec','neon','2'])await compare([...palRaw(pal),'-c:v','dvvideo','-dct',dct,'-f','framemd5'],'out.md5');
 await compare([...palRaw(pal),'-c:v','dvvideo','-f','framemd5'],'out.md5',['-cpuflags','0']);
 await compare([...palRaw(pal),'-c:v','dvvideo','-flags','+ildct','-f','framemd5'],'out.md5',['-cpuflags','0']);
 await compare([...palRaw(pal),'-c:v','dvvideo','-threads','1','-f','framemd5'],'out.md5');
 await compare([...palRaw(pal),'-c:v','dvvideo','-flags','+ildct','-ildctcmp','vsad','-f','framemd5'],'out.md5');
 await compare([...palRaw(pal),'-c:v','dvvideo','-ildctcmp','vsse','-f','framemd5'],'out.md5');
 for(const value of ['w53','vsad+chroma','max','-5'])await compare([...palRaw(pal),'-c:v','dvvideo','-ildctcmp',value,'-f','framemd5'],'out.md5');
 await compare([...palRaw(pal),'-c:v','dvvideo','-threads','4','-thread_type','slice','-f','framemd5'],'out.md5');
},900000);
it('muxes pcm_s16le audio into the dv muxer at 48, 44.1 and 32 kHz, including the NTSC sample pattern',async()=>{
 const pal=picture(PAL,'yuv420p',25),ntsc=picture(NTSC,'yuv422p',12),pal422=picture(PAL,'yuv422p',5);
 const sine48=pcm('sine=f=440:r=48000','1'),sine44=pcm('sine=f=1000:r=44100','1'),sine32=pcm('sine=f=300:r=32000','1');
 await compare([...palRaw(pal),...s16(sine48)],'out.dv');
 await compare([...palRaw(pal),...s16(sine48),'-c:v','dvvideo','-c:a','pcm_s16le','-f','dv'],'out.dv');
 await compare([...palRaw(pal),...s16(sine44,44100)],'out.dv');
 await compare([...palRaw(pal),...s16(sine32,32000)],'out.dv');
 await compare([...ntscRaw(ntsc),...s16(sine48)],'out.dv');
 await compare([...palRaw(pal422,'yuv422p'),...s16(sine48)],'out.dv');
 // Longer audio than video: the audio left in the FIFOs is dropped; slightly shorter audio drops the last video frame.
 await compare([...palRaw(picture(PAL,'yuv420p',10)),...s16(sine48)],'out.dv');
 await compare([...palRaw(pal),...s16(pcm('sine=f=440:r=48000','0.99'))],'out.dv');
 await compare([...ntscRaw(ntsc),...s16(pcm('anoisesrc=r=48000:a=0.5:seed=7','0.4'))],'out.dv');
 // framemd5/framecrc of the same streams (4096-sample PCM packets interleaved by dts), -an.
 await compare([...palRaw(pal),...s16(sine48),'-c:v','dvvideo','-f','framemd5'],'out.md5');
 await compare([...ntscRaw(ntsc),...s16(sine32,32000),'-c:v','dvvideo','-f','framecrc'],'out.crc');
 await compare([...palRaw(pal),...s16(pcm('sine=f=440:r=48000','1',1),48000,1),'-c:v','dvvideo','-f','framemd5'],'out.md5');
 await compare([...palRaw(pal),...s16(sine48),'-an'],'out.dv');
},900000);
it('reproduces Native encoder-open and dv muxer header failures with their statuses',async()=>{
 const pal=picture(PAL,'yuv420p',2),sine48=pcm('sine=f=440:r=48000','0.2'),ntsc=picture(NTSC,'yuv422p',2);
 await fails([...raw(pal,'yuv420p','720x570','25'),'-c:v','dvvideo','-f','framemd5'],'out.md5',234,/Found no DV profile for 720x570 yuv420p/);
 await fails([...raw(pal,'yuv422p','720x288','25'),'-f','dv'],'out.dv',234,/Found no DV profile for 720x288 yuv422p/);
 // ildctcmp is applied with the encoder options even without +ildct.
 await fails([...palRaw(pal),'-c:v','dvvideo','-ildctcmp','bogus','-f','framemd5'],'out.md5',234,/ildctcmp/);
 await fails([...palRaw(pal),'-c:v','dvvideo','-ildctcmp','bogus','-flags','+ildct','-f','framemd5'],'out.md5',234,/ildctcmp/);
 await fails([...palRaw(pal),'-c:v','dvvideo','-ildctcmp','2147483648','-f','framemd5'],'out.md5',222,/ildctcmp out of range/);
 await fails([...palRaw(pal),...s16(pcm('sine=f=440:r=48000','0.2',1),48000,1)],'out.dv',183,/only 2 channels are supported/);
 await fails([...palRaw(pal),'-f','s16le','-i',sine48],'out.dv',183,/only 2 channels are supported/);
 await fails([...ntscRaw(ntsc),...s16(pcm('sine=f=440:r=44100','0.2'),44100)],'out.dv',183,/must be 48000/);
 await fails([...palRaw(pal),...s16(pcm('sine=f=440:r=22050','0.2'),22050)],'out.dv',183,/only 32000, 44100, and 48000 are supported/);
},600000);
it('refuses inputs and options outside the ported subset, before any output',async()=>{
 const pal=picture(PAL,'yuv420p',2),sine48=pcm('sine=f=440:r=48000','0.2');
 await refused([...raw(picture('testsrc2=size=720x480:rate=30000/1001','yuv411p',2),'yuv411p','720x480','30000/1001'),'-c:v','dvvideo','-f','framemd5'],'out.md5',/4:1:1 profiles/);
 await refused([...raw(picture('testsrc2=size=720x576:rate=25','yuv411p',2),'yuv411p','720x576','25'),'-f','dv'],'out.dv',/4:1:1 profiles/);
 await refused([...raw(picture('testsrc2=size=960x720:rate=50','yuv422p',1),'yuv422p','960x720','50'),'-f','dv'],'out.dv',/DVCPRO HD/);
 await refused([...raw(picture('testsrc2=size=1440x1080:rate=25','yuv422p',1),'yuv422p','1440x1080','25'),'-c:v','dvvideo','-f','framemd5'],'out.md5',/DVCPRO HD/);
 await refused([...raw(pal,'yuv420p','720x576','30'),'-f','dv'],'out.dv',/fps is not implemented/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-dct','faan','-f','framemd5'],'out.md5',/-dct faan/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-dct','fastint','-f','framemd5'],'out.md5',/-dct fastint/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-ildctcmp','vsse','-flags','+ildct','-f','framemd5'],'out.md5',/-ildctcmp/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-pix_fmt','yuv422p','-f','framemd5'],'out.md5',/Pixel format conversion/);
 // Native converts other input formats to the encoder's best format (yuv420p here) and then picks the profile.
 await refused([...raw(picture(PAL,'yuv444p',2),'yuv444p','720x576','25'),'-f','dv'],'out.dv',/Pixel format conversion of yuv444p/);
 await refused([...raw(picture(PAL,'rgb24',2),'rgb24','720x576','25'),'-f','dv'],'out.dv',/Pixel format conversion of rgb24/);
 await refused([...raw(picture(PAL,'gray',2),'gray','720x576','25'),'-c:v','dvvideo','-f','framemd5'],'out.md5',/Pixel format conversion of gray/);
 // Native fails on the converted 720x288 yuv420p frames; the port refuses the conversion the same way.
 await refused([...raw(picture('testsrc2=size=720x288:rate=25','yuv444p',2),'yuv444p','720x288','25'),'-f','dv'],'out.dv',/Pixel format conversion of yuv444p/,api,[],234);
 await refused([...palRaw(pal),...s16(pcm('sine=f=440:r=48000','0.2',3),48000,3),'-c:v','dvvideo','-f','framemd5'],'out.md5',/more than two channels/);
 await refused([...palRaw(pal),...s16(pcm('sine=f=440:r=48000','0.2',3),48000,3),'-c:v','dvvideo','-f','framecrc'],'out.crc',/more than two channels/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-aspect','16:9','-f','dv'],'out.dv',/-aspect is not implemented/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-vf','hflip','-f','dv'],'out.dv',/-vf is not implemented/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-f','avi'],'out.avi',/dv, framemd5, framecrc and rawvideo muxers only/);
 
 await refused([...palRaw(pal),...s16(sine48),'-c:a','pcm_s24le','-c:v','dvvideo','-f','framemd5'],'out.md5',/pcm_s24le audio encoder/);
 await refused(['-f','lavfi','-i',PAL,'-t','0.08','-c:v','dvvideo','-pix_fmt','yuv420p','-f','dv'],'out.dv',/declared rawvideo input/);
 await refused([...palRaw(pal),'-c:v','dvvideo','-f','framemd5'],'out.md5',/linux-x64 profile is not implemented/,new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget}));
 // Native writes a partial file and then fails (exit 234) for these; the port refuses before opening the output.
 const portRefuses=async(args:readonly string[],message:RegExp)=>{
  const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
  const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(args),join(nativeDirectory,'out.dv')],{encoding:'utf8',timeout:60000,cwd:root});
  expect(run.status,args.join(' ')).toBe(234);expect(run.stderr).toMatch(/Insufficient audio data/);
  const result=await api.exec(['-y',...portArgs(args),`/port/${id}/out.dv`]);
  expect(result.exitCode).toBe(1);expect(String((result.diagnostics.at(-1) as {message?:string}).message)).toMatch(message);
  expect(readdirSync(join(root,'port',String(id)))).toEqual([]);
 };
 // Audio ending well before the video: Native's dv muxer fails mid-file ("Insufficient audio data").
 await portRefuses([...palRaw(picture(PAL,'yuv420p',10)),...s16(sine48)],/Insufficient audio data/);
 // A video frame limit with audio: the sync queue cuts the audio at whole packets, which leaves frames without audio.
 await portRefuses([...palRaw(picture(PAL,'yuv420p',10)),...s16(pcm('sine=f=440:r=48000','0.5')),'-frames:v','6','-f','dv'],/frame limit/);
},600000);
it('decodes Edge-encoded DV identically to Native-encoded DV',async()=>{
 const pal=picture(PAL,'yuv420p',3),sine48=pcm('sine=f=440:r=48000','0.12');
 const id=serial++;mkdirSync(join(root,'port',String(id)),{recursive:true});
 const result=await api.exec(['-y',...portArgs([...palRaw(pal),...s16(sine48)]),`/port/${id}/edge.dv`]);
 expect(result.exitCode).toBe(0);
 const made=spawnSync(native,['-v','error','-y',...nativeArgs([...palRaw(pal),...s16(sine48)]),join(root,'native-made.dv')]);expect(made.status).toBe(0);
 expect(readFileSync(join(root,'port',String(id),'edge.dv')).equals(readFileSync(join(root,'native-made.dv')))).toBe(true);
 writeFileSync(join(root,'src-999.dv'),readFileSync(join(root,'port',String(id),'edge.dv')));
 await compare(['-i','src-999.dv','-f','framemd5'],'out.md5');
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 for(const [name,args] of [['v.yuv',['-f','lavfi','-i',PAL,'-frames:v','3','-f','rawvideo']],['a.pcm',['-f','lavfi','-i','sine=r=48000','-t','0.12','-ac','2','-f','s16le']]] as const){
  const made=spawnSync(native,['-v','error','-y',...args,join(cli,name)]);expect(made.status).toBe(0);
 }
 for(const [index,command] of [[...raw('v.yuv','yuv420p','720x576','25'),...s16('a.pcm'),'out.dv'],[...raw('v.yuv','yuv420p','720x576','25'),'-c:v','dvvideo','-f','framemd5','out.md5']].entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const local=(arg:string)=>arg==='v.yuv'||arg==='a.pcm';
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>local(arg)?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','8388608','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>local(arg)?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
