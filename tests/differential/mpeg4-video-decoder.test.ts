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
import {notCodedAviChunks,notCodedVops,packAviBFrames,replaceUserData,voidDefaultDuration} from '../helpers/mpeg4-synth.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-mpeg4-decoder-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
let clipSerial=0;
/** A clip encoded by the pinned Native mpeg4 encoder from a lavfi source (the input name inside the shared root). */
function clip(source:string,args:readonly string[],extension:string,frames=12):string{
 const name=`clip-${clipSerial++}.${extension}`;
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i',source,'-frames:v',String(frames),'-c:v','mpeg4',...args,...(extension==='m4v'?['-f','m4v']:[]),join(root,name)]);
 expect(made.status,`${source} ${args.join(' ')} ${String(made.stderr)}`).toBe(0);
 return name;
}
/** The same kind of clip encoded by the port's own mpeg4 encoder. */
async function portClip(source:string,args:readonly string[],extension:string,frames=12):Promise<string>{
 const name=`port-${clipSerial++}.${extension}`;
 const result=await api.exec(['-y','-f','lavfi','-i',source,'-frames:v',String(frames),'-c:v','mpeg4',...args,...(extension==='m4v'?['-f','m4v']:[]),`/${name}`]);
 expect(result.exitCode,JSON.stringify(result.diagnostics.at(-1))).toBe(0);
 return name;
}
/** A derived stream written next to the clips. */
function derived(name:string,data:Uint8Array):string{writeFileSync(join(root,name),data);return name;}
const bytes=(name:string)=>new Uint8Array(readFileSync(join(root,name)));
let serial=0;
const isClip=(arg:string)=>/^(clip|port|edit)-\d+\.\w+$/.test(arg);
/** Runs the decode command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${args.join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(arg=>isClip(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...args.map(arg=>isClip(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 expect(run.status,label).toBe(0);
 expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
 for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native succeeds; the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp,backend:FFmpeg=api):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>isClip(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(0);
 const result=await backend.exec(['-y',...args.map(arg=>isClip(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
const md5=(name:string,pre:readonly string[]=[])=>compare([...pre,'-i',name,'-f','framemd5'],'out.md5');

it('decodes raw m4v streams of every picture type, B-frame, 4MV, quantiser and slice variant to framemd5',async()=>{
 const t2='testsrc2=size=176x144:rate=25',mb='mandelbrot=size=160x120:rate=25';
 const cases:readonly (readonly [string,readonly string[],number?])[]=[
  [t2,[]],[t2,['-bf','1']],[t2,['-bf','2']],[t2,['-bf','3','-g','30'],20],[t2,['-flags','+mv4']],[t2,['-flags','+mv4','-bf','2']],
  [t2,['-mpeg_quant','1']],[t2,['-mpeg_quant','1','-bf','2','-flags','+mv4']],[t2,['-q:v','1']],[t2,['-q:v','31','-bf','2']],
  [t2,['-flags','+aic','-bf','2']],[t2,['-threads','4','-bf','2']],[t2,['-threads','8','-flags','+mv4']],[t2,['-mbd','rd','-bf','2','-flags','+mv4']],
  [t2,['-trellis','1','-bf','1']],[t2,['-bf','3','-b_strategy','2'],20],[mb,['-bf','2','-b:v','100k'],16],[mb,['-bf','2','-b:v','2M','-flags','+mv4+aic'],16],
  ['testsrc2=size=97x71:rate=25',['-bf','2','-flags','+mv4'],15],['mandelbrot=size=33x17:rate=25',['-bf','1']],['testsrc2=size=16x16:rate=25',['-bf','2'],10],
  ['testsrc2=size=8x8:rate=25',['-bf','1'],6],['life=size=128x96:rate=25:mold=10:ratio=0.5',['-bf','2','-flags','+mv4'],24],['cellauto=size=144x112:rate=25',['-bf','3'],20],
  ['nullsrc=size=96x80:rate=25,geq=random(1)*255:128:128',['-bf','2','-q:v','2'],10],[t2,['-bf','2','-g','5'],30],[t2,['-g','1'],6],[t2,['-bf','2','-bitexact']],
  [t2,['-bf','2','-ps','200']],[t2,['-bf','2','-flags','+cgop','-sc_threshold','1000000000']],[t2,['-bf','2','-qmin','1','-qmax','3','-b:v','5M'],20],
  ['testsrc=size=320x240:rate=25,crop=200:150:mod(n*7\\,120):mod(n*3\\,90)',['-bf','2','-flags','+mv4'],20],['testsrc=size=352x288:rate=25,crop=176:144:mod(n*29\\,176):mod(n*17\\,144)',['-bf','2','-me_range','64'],20],
 ];
 for(const [source,args,frames] of cases)await md5(clip(source,args,'m4v',frames??12));
 expect(cases.length).toBe(33);
},1800000);
it('carries the VOL clock and aspect ratios: integer rates up to 210, the pixel aspect codes and the extended ratio',async()=>{
 for(const rate of ['1','10','24','30','50','60','120','210'])await md5(clip(`testsrc2=size=64x48:rate=${rate}`,['-bf','2'],'m4v',9));
 for(const sar of ['16/11','12/11','10/11','40/33','3/2','1/1'])await md5(clip(`testsrc2=size=176x144:rate=25:sar=${sar}`,['-bf','1'],'m4v',6));
},900000);
it('writes rawvideo and framecrc, honours frame limits, -f m4v, probed names, the IDCT choices and decoder thread options',async()=>{
 const bframes=clip('mandelbrot=size=176x144:rate=25',['-bf','2','-g','7','-flags','+mv4'],'m4v',20),low=clip('testsrc2=size=170x98:rate=25',[],'m4v',14);
 await compare(['-i',bframes,'-f','rawvideo'],'out.yuv');
 await compare(['-i',low],'out.yuv');
 await compare(['-i',bframes,'-f','framecrc'],'out.crc');
 await compare(['-i',bframes,'-frames:v','5','-f','framemd5'],'out.md5');
 await compare(['-i',bframes,'-c:v','rawvideo','-pix_fmt','yuv420p','-f','framemd5'],'out.md5');
 await compare(['-i',bframes,'-bitexact','-an','-f','framemd5'],'out.md5');
 await compare(['-f','m4v','-i',bframes,'-f','framemd5'],'out.md5');
 await compare(['-c:v','mpeg4','-threads','1','-i',bframes,'-f','framemd5'],'out.md5');
 await compare(['-idct','simple','-i',bframes,'-f','framemd5'],'out.md5');
 await compare(['-idct','simpleneon','-i',low,'-f','framemd5'],'out.md5');
 await compare(['-cpuflags','0','-i',bframes,'-f','framemd5'],'out.md5');
 await compare(['-cpuflags','0','-i',low,'-f','rawvideo'],'out.yuv');
 const renamed=derived('edit-9000.bin',bytes(bframes));
 await compare(['-i',renamed,'-f','framemd5'],'out.md5');
},900000);
it('applies ff_mpeg4_workaround_bugs for Xvid, old FFmpeg and DivX user data (Xvid IDCT, edge and DC clipping workarounds)',async()=>{
 const mv4=clip('testsrc2=size=176x144:rate=25',['-flags','+mv4','-bf','2'],'m4v',16),odd=clip('testsrc2=size=97x71:rate=25',['-bf','2','-flags','+mv4'],'m4v',12);
 const pan=clip('testsrc=size=320x240:rate=25,crop=200:150:mod(n*7\\,120):mod(n*3\\,90)',['-bf','2','-flags','+mv4'],'m4v',16);
 const text=(value:string)=>new TextEncoder().encode(value);
 let id=9100;
 for(const data of ['XviD0050abcd','XviD0012abcd','XviD0030abcd'])for(const source of [mv4,odd])await md5(derived(`edit-${id++}.m4v`,replaceUserData(bytes(source),text(data))));
 await md5(derived(`edit-${id++}.m4v`,replaceUserData(bytes(odd),Uint8Array.of(...text('ffmpeg'),0,0,0,0,0,0))));
 await md5(derived(`edit-${id++}.m4v`,replaceUserData(bytes(pan),Uint8Array.of(...text('ffmpeg'),0,0,0,0,0,0))));
 await md5(derived(`edit-${id++}.m4v`,replaceUserData(bytes(pan),text('DivX400b100x'))));
 await md5(derived(`edit-${id++}.m4v`,replaceUserData(bytes(mv4),text('FFmpegb4700x'))));
 // The Xvid IDCT under -cpuflags 0 is the same C code.
 await md5(derived(`edit-${id++}.m4v`,replaceUserData(bytes(odd),text('XviD0050abcd'))),['-cpuflags','0']);
},900000);
it('drops not-coded VOPs and repeats the last picture after a trailing one in low-delay streams',async()=>{
 const low=clip('testsrc2=size=176x144:rate=25',[],'m4v',10),bf=clip('testsrc2=size=176x144:rate=25',['-bf','2'],'m4v',12);
 await md5(derived('edit-9200.m4v',notCodedVops(bytes(low),5,[9])));
 await md5(derived('edit-9201.m4v',notCodedVops(bytes(low),5,[4,6])));
 await md5(derived('edit-9202.m4v',notCodedVops(bytes(bf),5,[2,6])));
 await compare(['-i',derived('edit-9203.m4v',notCodedVops(bytes(low),5,[9])),'-f','rawvideo'],'out.yuv');
 await compare(['-i','edit-9202.m4v','-f','rawvideo'],'out.yuv');
},600000);
it('decodes AVI (FMP4, XVID, DX50, DIVX tags), packed DivX B-frames and dropped frames',async()=>{
 const t2='testsrc2=size=176x144:rate=25';
 const cases:readonly (readonly [string,readonly string[]])[]=[
  [t2,[]],[t2,['-bf','2']],[t2,['-bf','3','-vtag','XVID']],['mandelbrot=size=176x144:rate=25',['-bf','2','-vtag','DX50','-flags','+mv4']],
  ['mandelbrot=size=98x66:rate=25',['-bf','2','-vtag','XVID','-flags','+mv4']],['testsrc2=size=176x144:rate=30000/1001',['-bf','1']],[t2,['-vtag','DIVX','-bf','1']],
 ];
 for(const [source,args] of cases){const name=clip(source,args,'avi',14);await md5(name);await compare(['-i',name,'-f','rawvideo'],'out.yuv');}
 const unpacked=clip(t2,['-bf','1'],'avi',14);
 const packed=derived('edit-9300.avi',packAviBFrames(bytes(unpacked)));
 await md5(packed);
 await compare(['-i',packed,'-f','rawvideo'],'out.yuv');
 await compare(['-f','avi','-i',packed,'-f','framecrc'],'out.crc');
 const mv4=clip('mandelbrot=size=160x112:rate=25',['-bf','1','-flags','+mv4'],'avi',16);
 await md5(derived('edit-9301.avi',packAviBFrames(bytes(mv4),'DivX503b1393p')));
 const dropped=derived('edit-9302.avi',notCodedAviChunks(bytes(clip(t2,[],'avi',10)),5,[3,7]));
 await md5(dropped);
 await compare(['-i',dropped,'-f','rawvideo'],'out.yuv');
},900000);
it('decodes MOV/MP4 (esds extradata, pasp, ctts) and Matroska (CodecPrivate, display size) tracks',async()=>{
 const cases:readonly (readonly [string,readonly string[],string])[]=[
  ['testsrc2=size=176x144:rate=25',['-bf','2'],'mp4'],['testsrc2=size=176x144:rate=25',['-flags','+mv4'],'mov'],['mandelbrot=size=160x120:rate=30000/1001',['-bf','1'],'mp4'],
  ['testsrc2=size=176x144:rate=25:sar=16/11',['-bf','2'],'mp4'],['testsrc2=size=176x144:rate=25',['-bf','2','-aspect','16:9'],'mov'],
  ['testsrc2=size=176x144:rate=25',['-bf','2','-bitexact'],'mkv'],['testsrc2=size=176x144:rate=30',['-bf','1','-bitexact'],'mkv'],['testsrc2=size=176x144:rate=24000/1001',['-bf','2','-bitexact'],'mkv'],
  ['mandelbrot=size=98x66:rate=25',['-bf','2','-bitexact','-aspect','4:3','-flags','+mv4'],'mkv'],
 ];
 for(const [source,args,extension] of cases){
  const name=clip(source,args,extension,14);
  await md5(name);
  await compare(['-f',extension==='mkv'?'matroska':'mp4','-i',name,'-f','rawvideo'],'out.yuv');
 }
},900000);
it('takes the Matroska frame rate from DefaultDuration, else from the VOL clock or ff_rfps_calculate, whatever the block timestamp spacing',async()=>{
 // A DefaultDuration rate in (5, 1000) is r_frame_rate from the header on; without one, tb_unreliable judges the decoder's
 // VOL rate and only an unreliable one (above 100 or below 5 per second) lets ff_rfps_calculate guess from the timestamps.
 const t2='testsrc2=size=176x144:rate=25';
 const cases:readonly (readonly [string,readonly string[]])[]=[
  [t2,['-vf','setpts=N*2/25/TB','-fps_mode','vfr','-bf','2']],[t2,['-vf','setpts=N*2/25/TB','-fps_mode','vfr']],
  [t2,['-vf','setpts=N*2/25/TB','-fps_mode','vfr','-bf','1','-bitexact']],[t2,['-vf','setpts=N*3/25/TB','-fps_mode','vfr','-bf','2']],
  ['testsrc2=size=176x144:rate=50',['-vf','setpts=N*2/50/TB','-fps_mode','vfr','-bf','2']],
  [t2,['-vf','setpts=N+floor(N/5)*3','-fps_mode','vfr','-bf','1']],['testsrc2=size=96x64:rate=12',['-vf','setpts=N*4/12/TB','-fps_mode','vfr']],
  // VOL rates tb_unreliable rejects (above 100 or below 5 per second): ff_rfps_calculate over the timestamps.
  ['testsrc2=size=96x64:rate=120',['-vf','setpts=N*2/120/TB','-fps_mode','vfr','-bf','1']],['testsrc2=size=96x64:rate=4',['-vf','setpts=N*2/4/TB','-fps_mode','vfr']],
  ['testsrc2=size=96x64:rate=30000/1001',['-vf','setpts=N*2/(30000/1001)/TB','-fps_mode','vfr','-bf','2']],
  [t2,['-bf','2']],['testsrc2=size=96x64:rate=120',['-bf','1']],
 ];
 let id=9500;
 for(const [source,args] of cases){
  const name=clip(source,args,'mkv',20);
  await md5(name);
  await compare(['-i',name,'-f','rawvideo'],'out.yuv');
  const bare=derived(`edit-${id++}.mkv`,voidDefaultDuration(bytes(name)));
  await md5(bare);
  await compare(['-i',bare,'-f','rawvideo'],'out.yuv');
 }
 expect(cases.length).toBe(12);
 // Without DefaultDuration, a guess above 210 per second leaves av_guess_frame_rate to find_stream_info's average estimate.
 await refused(['-i',derived(`edit-${id++}.mkv`,voidDefaultDuration(bytes(clip('testsrc2=size=64x48:rate=240',['-bf','1'],'mkv',12)))),'-f','framemd5'],'out.md5',/frame rate guess is .* not implemented/);
},900000);
it('matches Native on raw m4v streams whose VOL is out of band (-flags +global_header)',async()=>{
 const sources:readonly (readonly [string,readonly string[],number])[]=[
  ['testsrc2=size=176x144:rate=25',['-bf','2'],183],['testsrc2=size=176x144:rate=25',[],183],['mandelbrot=size=320x240:rate=25',['-flags','+mv4','-bf','1'],0],
 ];
 for(const [source,args,undeclared] of sources){
  const name=clip(source,[...args,'-flags','+global_header'],'m4v',20);
  // -f m4v: every packet fails to decode, the output is left empty and the decode error rate gives exit 69.
  for(const [format,output] of [['framemd5','out.md5'],['rawvideo','out.yuv'],['framecrc','out.crc']] as const){
   const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id));
   mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
   const run=spawnSync(native,['-v','quiet','-nostdin','-y','-f','m4v','-i',join(root,name),'-f',format,join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
   const result=await api.exec(['-y','-f','m4v','-i','/'+name,'-f',format,`/port/${id}/${output}`]);
   expect(run.status,`${name} ${format}`).toBe(69);
   expect(result.exitCode,`${name} ${format} ${JSON.stringify(result.diagnostics.at(-1))}`).toBe(69);
   expect(result.outputs).toEqual([`/port/${id}/${output}`]);
   expect(readdirSync(portDirectory)).toEqual(readdirSync(nativeDirectory));
   expect(readFileSync(join(portDirectory,output)).equals(readFileSync(join(nativeDirectory,output)))).toBe(true);
   expect(readFileSync(join(portDirectory,output)).length).toBe(0);
  }
  // Undeclared: mpeg4video_probe rejects the stream; Native fails with 183 when no other probe takes it, while h261_probe
  // takes the third one (decoded as H.261, exit 0). The port refuses explicitly, before any output, instead of reaching an unrelated route.
  const id=serial++;mkdirSync(join(root,'port',String(id)),{recursive:true});
  const run=spawnSync(native,['-v','quiet','-nostdin','-y','-i',join(root,name),'-f','framemd5',join(root,'native',`undeclared-${id}.md5`)],{encoding:'utf8',timeout:60000,cwd:root});
  expect(run.status,name).toBe(undeclared);
  const result=await api.exec(['-y','-i','/'+name,'-f','framemd5',`/port/${id}/out.md5`]);
  expect(result.exitCode).toBe(1);expect(result.outputs).toEqual([]);
  expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message)).toMatch(/without in-band VOL headers/);
  expect(existsSync(join(root,'port',String(id),'out.md5'))).toBe(false);
 }
},600000);
it('decodes the port\'s own mpeg4 encoder output from raw m4v, AVI, MP4 and Matroska files like Native',async()=>{
 const cases:readonly (readonly [string,readonly string[],string])[]=[
  ['testsrc=size=176x144:rate=25',[],'m4v'],['rgbtestsrc=size=160x112:rate=25',['-flags','+aic','-q:v','3'],'m4v'],['testsrc=size=97x71:rate=25',['-threads','4'],'avi'],
  ['testsrc=size=176x144:rate=25',[],'mp4'],['smptebars=size=320x240:rate=25',['-bitexact'],'mkv'],
 ];
 for(const [source,args,extension] of cases)await md5(await portClip(source,args,extension,14));
 expect(cases.length).toBe(5);
},900000);
it('refuses streams and options outside the ported subset, before any output',async()=>{
 const t2='testsrc2=size=176x144:rate=25',base=clip(t2,['-bf','2'],'m4v',8);
 await refused(['-i',clip(t2,['-flags','+qpel'],'m4v',6),'-f','framemd5'],'out.md5',/quarter-pel/);
 await refused(['-i',clip(t2,['-data_partitioning','1'],'m4v',6),'-f','framemd5'],'out.md5',/data partitioning/);
 await refused(['-i',clip(t2,['-flags','+ildct+ilme','-bf','1'],'m4v',6),'-f','framemd5'],'out.md5',/Interlaced MPEG-4/);
 await refused(['-i',clip('testsrc2=size=176x144:rate=30000/1001',[],'m4v',6),'-f','framemd5'],'out.md5',/not consecutive ticks/);
 await refused(['-i',clip('testsrc2=size=64x48:rate=240',['-bf','1'],'m4v',6),'-f','framemd5'],'out.md5',/VOL time base is not implemented/);
 await refused(['-i',base,'-vf','hflip','-f','framemd5'],'out.md5',/-vf on decoded/);
 await refused(['-i',base,'-pix_fmt','rgb24','-f','framemd5'],'out.md5',/Converting decoded MPEG-4 video/);
 await refused(['-ss','0.1','-i',base,'-f','framemd5'],'out.md5',/-ss on Raw MPEG-4 video input/);
 await refused(['-f','m4v','-i',base,'-c:v','mpeg2video'],'out.m2v',/outputs only|rawvideo encoder only/);
 await refused(['-i',base,'-f','framemd5'],'out.md5',/linux-x64 profile is not implemented/,new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget}));
 // A stream cut after its first VOP: the P-VOP that follows lost its reference (Native outputs a grey dummy).
 const low=bytes(clip(t2,[],'m4v',6)),vops:number[]=[];
 for(let i=0;i+3<low.length;i++)if(low[i]===0&&low[i+1]===0&&low[i+2]===1&&low[i+3]===0xb6)vops.push(i);
 let headerEnd=0;for(let i=0;i+3<low.length;i++)if(low[i]===0&&low[i+1]===0&&low[i+2]===1&&low[i+3]===0xb3){headerEnd=i;break;}
 await refused(['-i',derived('edit-9400.m4v',Uint8Array.from([...low.subarray(0,headerEnd),...low.subarray(vops[1]!)])),'-f','framemd5'],'out.md5',/do not start with an I-VOP/);
 // A truncated last VOP: Native conceals the missing macroblocks.
 await refused(['-i',derived('edit-9401.m4v',low.subarray(0,low.length-300)),'-f','framemd5'],'out.md5',/error concealment is not implemented/);
},600000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i','mandelbrot=size=96x64:rate=25','-frames:v','12','-c:v','mpeg4','-bf','2','-f','m4v',join(cli,'in.m4v')]);expect(made.status).toBe(0);
 for(const [index,command] of [['-i','in.m4v','-f','framemd5','out.md5'],['-i','in.m4v','out.yuv']].entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg==='in.m4v'?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg==='in.m4v'?'/in.m4v':arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
