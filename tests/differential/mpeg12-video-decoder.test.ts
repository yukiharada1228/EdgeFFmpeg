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
const root=mkdtempSync(join(tmpdir(),'edge-mpeg12-decoder-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
let clipSerial=0;
/** An MPEG-1/2 clip encoded by the pinned Native encoder from a lavfi source (the input name inside the shared root). */
function clip(source:string,args:readonly string[],extension:string,frames=12):string{
 const name=`clip-${clipSerial++}.${extension}`;
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i',source,'-frames:v',String(frames),...args,join(root,name)]);
 expect(made.status,`${source} ${args.join(' ')} ${String(made.stderr)}`).toBe(0);
 return name;
}
/** The same clip encoded by the port's own mpeg1video/mpeg2video encoder. */
async function portClip(source:string,args:readonly string[],extension:string,frames=12):Promise<string>{
 const name=`port-${clipSerial++}.${extension}`;
 const result=await api.exec(['-y','-f','lavfi','-i',source,'-frames:v',String(frames),...args,'-threads','1',`/${name}`]);
 expect(result.exitCode,JSON.stringify(result.diagnostics.at(-1))).toBe(0);
 return name;
}
let serial=0;
const isClip=(arg:string)=>/^(clip|port|cut|trunc)-\d+\.\w+$/.test(arg);
/** Runs the decode command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string,options:{readonly nativeExtra?:readonly string[]}={}):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${args.join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...(options.nativeExtra??[]),...args.map(arg=>isClip(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...args.map(arg=>isClip(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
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
const m2=(args:readonly string[]=[])=>['-c:v','mpeg2video',...args,'-threads','1'];
const m1=(args:readonly string[]=[])=>['-c:v','mpeg1video',...args,'-threads','1'];

it('decodes raw MPEG-2 streams of every picture type, GOP, B-frame, quantiser, scan and VLC variant to framemd5',async()=>{
 const sources=['testsrc=size=176x144:rate=25','mandelbrot=size=320x240:rate=25','testsrc2=size=170x98:rate=25','life=size=100x60:rate=25','cellauto=size=33x17:rate=25'];
 const variants:readonly (readonly string[])[]=[
  ['-g','1'],[],['-bf','2','-g','6'],['-bf','3','-g','12','-q:v','4'],['-bf','1','-b:v','300k'],['-q:v','31','-bf','2'],['-q:v','1','-qmin','1'],
  ['-intra_vlc','1','-bf','2'],['-alternate_scan','1','-bf','2'],['-non_linear_quant','1','-qmax','28','-bf','1'],['-dc','9'],['-dc','10','-bf','2'],['-dc','11','-intra_vlc','1'],
  ['-flags','+ildct+ilme','-bf','2'],['-flags','+ildct'],['-flags','+ilme','-bf','1'],['-flags','+bitexact','-bf','2'],
 ];
 let checked=0;
 for(const source of sources)for(const variant of variants){
  if(source.startsWith('testsrc=')||variant.length<3){await compare(['-i',clip(source,m2(variant),'m2v',source.startsWith('mandelbrot')?18:12),'-f','framemd5'],'out.md5');checked++;}
 }
 expect(checked).toBe(33);
},1800000);
it('decodes raw MPEG-1 streams (I/P/B, half-pel and full search vectors, every aspect code) to framemd5',async()=>{
 const cases:readonly (readonly [string,readonly string[]])[]=[
  ['testsrc=size=176x144:rate=25',['-g','1']],['testsrc=size=176x144:rate=25',[]],['testsrc=size=176x144:rate=25',['-bf','2','-g','6']],
  ['mandelbrot=size=322x238:rate=25',['-bf','1','-b:v','300k']],['mandelbrot=size=176x144:rate=25',['-bf','3','-g','15','-q:v','3']],
  ['cellauto=size=97x33:rate=25',['-bf','2','-g','9']],['life=size=64x48:rate=25',['-q:v','31','-bf','2']],['testsrc2=size=48x2832:rate=25',['-q:v','5']],
  ['testsrc2=size=352x288:rate=30000/1001',['-bf','2']],['testsrc2=size=352x288:rate=24000/1001',['-bf','1']],['testsrc2=size=160x120:rate=50',[]],['testsrc2=size=160x120:rate=60',['-bf','2']],
  ['testsrc=size=176x144:rate=25',['-aspect','4:3']],['testsrc=size=176x144:rate=25',['-aspect','16:9']],['testsrc=size=176x144:rate=25',['-aspect','10:11']],['testsrc=size=176x144:rate=25',['-aspect','2.21']],
 ];
 for(const [source,args] of cases)await compare(['-i',clip(source,m1(args),'m1v',source.includes('2832')?3:14),'-f','framemd5'],'out.md5');
 expect(cases.length).toBe(16);
},900000);
it('carries the MPEG-2 frame rates, frame rate extensions and sample aspect ratios into the output clock',async()=>{
 const rates=['24000/1001','24','25','30000/1001','30','50','60000/1001','60','15','12','10','2'];
 for(const rate of rates)await compare(['-i',clip(`testsrc=size=96x64:rate=${rate}`,m2(['-bf','1']),'m2v',8),'-f','framemd5'],'out.md5');
 for(const aspect of ['4:3','16:9','2.21','1','10:11'])await compare(['-i',clip('testsrc=size=176x144:rate=25',m2(['-aspect',aspect]),'m2v',6),'-f','framemd5'],'out.md5');
 // The sequence display extension (bars sources negotiate bt470bg) and its pan-scan size.
 await compare(['-i',clip('smptebars=size=320x240:rate=25',m2(['-bf','2']),'m2v',8),'-f','framemd5'],'out.md5');
 await compare(['-i',clip('smptebars=size=320x240:rate=25',m2(['-aspect','16:9']),'m2v',8),'-f','framemd5'],'out.md5');
},900000);
it('writes rawvideo and framecrc, honours output frame limits, -f mpegvideo, the IDCT choices and the container inputs',async()=>{
 const bframes=clip('mandelbrot=size=176x144:rate=25',m2(['-bf','2','-g','7']),'m2v',20),one=clip('testsrc2=size=170x98:rate=25',m1(['-bf','2']),'m1v',14);
 await compare(['-i',bframes,'-f','rawvideo'],'out.yuv');
 await compare(['-i',one],'out.yuv');
 await compare(['-i',bframes,'-f','framecrc'],'out.crc');
 await compare(['-i',bframes,'-frames:v','5','-f','framemd5'],'out.md5');
 await compare(['-i',one,'-t','0.2','-f','framemd5'],'out.md5');
 await compare(['-i',bframes,'-c:v','rawvideo','-pix_fmt','yuv420p','-f','framemd5'],'out.md5');
 await compare(['-i',bframes,'-bitexact','-f','framemd5'],'out.md5');
 await compare(['-i',bframes,'-an','-f','framemd5'],'out.md5');
 await compare(['-idct','simple','-i',bframes,'-f','framemd5'],'out.md5');
 await compare(['-idct','simpleneon','-i',one,'-f','framemd5'],'out.md5');
 await compare(['-cpuflags','0','-i',bframes,'-f','framemd5'],'out.md5');
 await compare(['-cpuflags','0','-i',one,'-f','rawvideo'],'out.yuv');
 const renamed='clip-9001.es';writeFileSync(join(root,renamed),readFileSync(join(root,bframes)));
 await compare(['-f','mpegvideo','-i',renamed,'-f','framemd5'],'out.md5');
 await compare(['-f','mpegvideo','-c:v','mpeg2video','-i',renamed,'-f','framemd5'],'out.md5');
 const containers:readonly (readonly [string,readonly string[],string])[]=[
  ['testsrc=size=176x144:rate=25',m2(['-bf','2']),'ts'],['mandelbrot=size=160x112:rate=25',m1(['-bf','2']),'ts'],['testsrc2=size=352x288:rate=24000/1001',m2(['-bf','1']),'ts'],
  ['testsrc=size=176x144:rate=25',m2(['-bf','2','-bitexact']),'mkv'],['mandelbrot=size=160x112:rate=30000/1001',m2(['-bf','2','-bitexact']),'mkv'],['testsrc2=size=170x98:rate=25',m1(['-bitexact','-aspect','4:3']),'mkv'],
 ];
 for(const [source,args,extension] of containers){
  const name=clip(source,args,extension,16);
  await compare(['-i',name,'-f','framemd5'],'out.md5');
  await compare(['-f',extension==='ts'?'mpegts':'matroska','-i',name,'-f','rawvideo'],'out.yuv');
 }
},900000);
it('decodes the port\'s own mpeg1video/mpeg2video encoder output from raw, MPEG-TS and Matroska files like Native',async()=>{
 const cases:readonly (readonly [string,readonly string[],string])[]=[
  ['testsrc=size=176x144:rate=25',['-c:v','mpeg2video','-bf','2'],'m2v'],['testsrc=size=160x112:rate=25',['-c:v','mpeg1video','-bf','3','-g','9'],'m1v'],
  ['rgbtestsrc=size=170x98:rate=30000/1001',['-c:v','mpeg2video','-q:v','3'],'m2v'],['smptebars=size=320x240:rate=25',['-c:v','mpeg2video','-bf','1','-aspect','16:9'],'m2v'],
  ['testsrc=size=176x144:rate=25',['-bf','2'],'ts'],['testsrc=size=176x144:rate=25',['-c:v','mpeg2video','-bf','2','-bitexact'],'mkv'],['pal75bars=size=96x64:rate=25',['-c:v','mpeg1video','-bitexact'],'mkv'],
 ];
 for(const [source,args,extension] of cases){const name=await portClip(source,args,extension,18);await compare(['-i',name,'-f','framemd5'],'out.md5');}
 expect(cases.length).toBe(7);
},900000);
/** Inserts bytes before the first start code of the given value (the GOP header for 0xb8). */
function insertBefore(name:string,code:number,insert:Uint8Array,out:string):string{
 const bytes=readFileSync(join(root,name));let at=-1;
 for(let i=0;i+3<bytes.length;i++)if(bytes[i]===0&&bytes[i+1]===0&&bytes[i+2]===1&&bytes[i+3]===code){at=i;break;}
 expect(at).toBeGreaterThan(0);
 writeFileSync(join(root,out),Buffer.concat([bytes.subarray(0,at),insert,bytes.subarray(at)]));
 return out;
}
it('applies the TMPGEXS user data signature (intra_dc_precision 3, intra_matrix[0] 1) like mpeg_decode_user_data',async()=>{
 const tmpg=(offset:number)=>Buffer.concat([Buffer.from([0,0,1,0xb2]),Buffer.alloc(offset),Buffer.from('\0TMPGEXS\0','latin1'),Buffer.alloc(30,0xff)]);
 const cases:readonly (readonly [string,readonly string[],string,number])[]=[
  ['testsrc=size=176x144:rate=25',m1(['-bf','1']),'m1v',0],['mandelbrot=size=160x112:rate=25',m1(['-bf','2','-g','5']),'m1v',7],
  ['testsrc=size=176x144:rate=25',m2(['-bf','2']),'m2v',0],['testsrc2=size=170x98:rate=25',m1(['-g','1']),'m1v',19],
 ];
 let serialTmpg=0;
 for(const [source,args,extension,offset] of cases){
  const name=insertBefore(clip(source,args,extension,6),0xb8,tmpg(offset),`clip-${8000+serialTmpg++}.${extension}`);
  await compare(['-i',name,'-f','framemd5'],'out.md5');
 }
 // Offsets 20 and beyond are outside the 20-position search window: the signature is ignored.
 const late=insertBefore(clip('testsrc=size=176x144:rate=25',m1(['-bf','1']),'m1v',6),0xb8,tmpg(20),'clip-8100.m1v');
 await compare(['-i',late,'-f','framemd5'],'out.md5');
},600000);
it('refuses MPEG-2 sequence headers with an invalid frame_rate_index and keeps the MPEG-1 substitution',async()=>{
 const patch=(name:string,index:number,out:string):string=>{
  const bytes=Buffer.from(readFileSync(join(root,name)));let headers=0;
  for(let i=0;i+7<bytes.length;i++)if(bytes[i]===0&&bytes[i+1]===0&&bytes[i+2]===1&&bytes[i+3]===0xb3){bytes[i+7]=(bytes[i+7]!&0xf0)|index;headers++;}
  expect(headers).toBeGreaterThan(0);writeFileSync(join(root,out),bytes);return out;
 };
 const two=clip('testsrc=size=176x144:rate=25',m2(['-bf','2']),'m2v',8),one=clip('testsrc=size=176x144:rate=25',m1(['-bf','2']),'m1v',8);
 for(const index of [0,14,15]){
  await refused(['-i',patch(two,index,`clip-${8200+index}.m2v`),'-f','framemd5'],'out.md5',/invalid MPEG-2 frame_rate_index/);
  await compare(['-i',patch(one,index,`clip-${8300+index}.m1v`),'-f','framemd5'],'out.md5');
 }
},300000);
it('refuses streams and options outside the ported subset, before any output',async()=>{
 const base=clip('testsrc=size=176x144:rate=25',m2(['-bf','2','-g','4']),'m2v',14);
 await refused(['-i',clip('testsrc=size=176x144:rate=25',['-c:v','mpeg2video','-pix_fmt','yuv422p'],'m2v',4),'-f','framemd5'],'out.md5',/4:2:2 chroma is not supported/);
 await refused(['-i',base,'-vf','hflip','-f','framemd5'],'out.md5',/Filtering, scaling or converting decoded MPEG video/);
 await refused(['-i',base,'-pix_fmt','rgb24','-f','framemd5'],'out.md5',/Filtering, scaling or converting decoded MPEG video/);
 await refused(['-i',base,'-s','88x72','-f','rawvideo'],'out.yuv',/Filtering, scaling or converting decoded MPEG video/);
 await refused(['-i',base,'-c','copy','-f','framemd5'],'out.md5',/Stream copy of MPEG video input/);
 await refused(['-ss','0.2','-i',base,'-f','framemd5'],'out.md5',/Seeking and time selection on MPEG video input/);
 await refused(['-i',base,'-c:v','mpeg2video'],'out.m2v',/rawvideo, framecrc, framemd5 outputs only|rawvideo encoder only/);
 await refused(['-i',base,'-f','framemd5'],'out.md5',/linux-x64 profile is not implemented/,new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget}));
 // An open GOP cut: the stream starts at the second GOP, whose leading B-frames reference a picture before the cut.
 const bytes=readFileSync(join(root,base)),gops:number[]=[];
 for(let i=0;i+3<bytes.length&&gops.length<2;i++)if(bytes[i]===0&&bytes[i+1]===0&&bytes[i+2]===1&&bytes[i+3]===0xb8)gops.push(i);
 expect(gops.length).toBe(2);
 const second=gops[1]!,header=bytes.subarray(0,gops[0]);
 writeFileSync(join(root,'cut-1.m2v'),Buffer.concat([header,bytes.subarray(second)]));
 await refused(['-i','cut-1.m2v','-f','framemd5'],'out.md5',/open GOP/);
 // A truncated last picture: Native conceals the missing macroblocks.
 writeFileSync(join(root,'trunc-1.m2v'),bytes.subarray(0,bytes.length-200));
 await refused(['-i','trunc-1.m2v','-f','framemd5'],'out.md5',/error concealment is not implemented/);
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i','mandelbrot=size=96x64:rate=25','-frames:v','12','-c:v','mpeg2video','-bf','2','-threads','1',join(cli,'in.m2v')]);expect(made.status).toBe(0);
 for(const [index,command] of [['-i','in.m2v','-f','framemd5','out.md5'],['-i','in.m2v','out.yuv']].entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg==='in.m2v'?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg==='in.m2v'?'/in.m2v':arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
