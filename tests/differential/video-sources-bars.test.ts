import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {compileVideoFilterChain,compileVideoFilterGraph} from '@edge-ffmpeg/avfilter';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
let root:string;let counter=0;
beforeAll(()=>{root=mkdtempSync(join(tmpdir(),'edgeffmpeg-video-bars-'));});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
async function frontend(maxBufferBytes=1<<22){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:maxBufferBytes,maxWriteBytes:maxBufferBytes});
 return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<27,maxBufferBytes,maxPendingPackets:4,maxCpuTimeMs:60000}});
}
/** Native on `args` with the output at a fresh file under root, or its stderr and status. */
function reference(args:readonly string[],extension:string){
 const out=join(root,`native-${counter++}.${extension}`);
 const run=spawnSync(native,['-hide_banner','-nostdin','-v','error','-y',...args,out],{encoding:'utf8',timeout:60000});
 return {status:run.status,stderr:run.stderr,bytes:run.status===0?readFileSync(out):null};
}
async function candidate(ffmpeg:FFmpeg,args:readonly string[],extension:string){
 const name=`/edge-${counter++}.${extension}`,result=await ffmpeg.exec(['-y',...args,name]);
 return {result,name,bytes:result.exitCode===0?readFileSync(join(root,name.slice(1))):null,exists:existsSync(join(root,name.slice(1)))};
}
async function compare(ffmpeg:FFmpeg,args:readonly string[],extension:string,failures:string[]):Promise<void> {
 const expected=reference(args,extension),actual=await candidate(ffmpeg,args,extension),id=args.join(' ');
 if(expected.status!==0){failures.push(`${id}: native failed ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes!.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString('latin1').slice(0,400)}\n--\n${actual.bytes!.toString('latin1').slice(0,400)}`);
}
/** The same source through -f lavfi and through a zero-input -filter_complex graph. */
const both=(graph:string)=>[['-f','lavfi','-i',graph],['-filter_complex',graph]] as const;
const listings=[[['-f','framemd5'],'md5'],[['-f','framecrc'],'crc'],[['-f','rawvideo'],'raw']] as const;
const names=['smptebars','smptehdbars','pal75bars','pal100bars'] as const;
const barFormats=['yuv420p','yuv422p','yuv440p','yuv444p','yuv410p','yuv411p'];
/** Defaults, option forms (aliases, shorthand order, rates, SARs, durations) and sizes from 1x1 through odd, tiny and HD. */
const descriptions=names.flatMap(name=>[`${name}=d=0.12`,`${name}=s=1x1:d=0.08`,`${name}=s=2x2:d=0.04`,`${name}=s=3x1:d=0.04`,`${name}=s=1x5:d=0.04`,`${name}=s=5x3:d=0.08`,`${name}=s=7x13:d=0.04`,`${name}=s=33x17:r=ntsc:d=0.1`,
 `${name}=size=101x57:rate=10:duration=0.3:sar=16/15`,`${name}=64x48:30:0.1:2/4`,`${name}=s=hd720:d=0.04`,`${name}=s=qcif:r=0.5:d=5`,`${name}=s=719x479:d=0.04:sar=0.75`,`${name}=s=12x9:r=60000/1001:d=0.06`]);
it('matches native framemd5, framecrc and rawvideo for smptebars, smptehdbars, pal75bars and pal100bars option forms and sizes through -f lavfi and -filter_complex',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 for(const graph of descriptions)for(const input of both(graph))for(const [output,extension]of listings){await compare(ffmpeg,[...input,...output],extension,failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(names.length*14*6);
},900000);
it('negotiates every smptebars_pix_fmts member directly after the source in -filter_complex for odd, tiny and even sizes like native',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const sizes=['1x1','2x3','3x2','5x7','6x4','9x11','17x5','31x29','64x48','130x67','320x240'];
 for(const name of names)for(const size of sizes)for(const format of barFormats){await compare(ffmpeg,['-filter_complex',`${name}=s=${size}:d=0.04`,'-pix_fmt',format,'-f','rawvideo'],'raw',failures);runs++;}
 // A leading + keeps a member the source offers.
 for(const name of names){await compare(ffmpeg,['-filter_complex',`${name}=s=21x13:d=0.04`,'-pix_fmt','+yuv411p','-f','framemd5'],'md5',failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(names.length*(sizes.length*barFormats.length+1));
},900000);
it('converts the lavfi device format (yuv420p, BT.470BG MPEG range) to -pix_fmt through the output scaler like native',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const targets=['rgb24','bgr24','rgba','bgra','gray','yuv444p','yuv422p','nv12','yuv420p','+yuv420p'];
 for(const name of names)for(const size of ['64x48','33x17'])for(const format of targets){await compare(ffmpeg,['-f','lavfi','-i',`${name}=s=${size}:d=0.04`,'-pix_fmt',format,'-f','framemd5'],'md5',failures);runs++;}
 // The packed 4:2:2 layouts (odd output widths are refused: Native fills their last column from scaler memory past the width).
 for(const name of names)for(const size of ['64x48','34x17'])for(const format of ['yuyv422','uyvy422','yvyu422']){await compare(ffmpeg,['-f','lavfi','-i',`${name}=s=${size}:d=0.04`,'-pix_fmt',format,'-f','framemd5'],'md5',failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(names.length*2*(targets.length+3));
},900000);
it('matches native output -t, -to, -frames, md5, framehash, bitexact listings, labels and maps on bar sources',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const cases:readonly (readonly [readonly string[],string])[]=[
  [['-f','lavfi','-i','smptebars=s=32x24','-t','0.2','-f','framecrc'],'crc'],[['-filter_complex','smptehdbars=s=48x27','-frames:v','3','-f','framecrc'],'crc'],[['-f','lavfi','-i','pal75bars=s=16x8:r=30000/1001','-to','0.15','-f','framecrc'],'crc'],
  [['-filter_complex','pal100bars=s=16x8:d=0.5','-t','0.0401','-f','framecrc'],'crc'],[['-filter_complex','pal100bars=s=16x8:d=0.5','-t','0.00001','-f','framecrc'],'crc'],[['-f','lavfi','-i','smptebars=s=8x8:d=0.3','-vframes','2','-f','framecrc'],'crc'],
  [['-f','lavfi','-i','smptebars=s=64x32:d=0.2','-f','md5'],'md5'],[['-filter_complex','smptehdbars=s=64x36:d=0.12','-f','md5','-hash','sha256'],'md5'],[['-f','lavfi','-i','pal75bars=s=16x16:d=0.12','-f','framehash'],'hash'],
  [['-filter_complex','pal100bars=s=40x30:d=0.12','-f','framemd5','-hash','crc32'],'md5'],[['-f','lavfi','-i','smptebars=s=8x8:d=0.08','-bitexact','-f','framemd5'],'md5'],[['-filter_complex','smptehdbars=s=8x8:d=0.08','-fflags','+bitexact','-f','framecrc'],'crc'],
  [['-filter_complex','smptebars=s=32x16:d=0.12[v]','-map','[v]','-f','framemd5'],'md5'],[['-f','lavfi','-i','pal75bars=s=32x16:d=0.12','-map','0:v','-f','framecrc'],'crc'],[['-filter_complex','smptehdbars=s=8x8:sar=100:d=0.04','-f','framemd5'],'md5'],
  [['-filter_threads','1','-f','lavfi','-i','smptehdbars=s=40x30:d=0.12','-pix_fmt','rgb24','-f','framecrc'],'crc'],[['-cpuflags','0','-f','lavfi','-i','smptebars=s=40x30:d=0.12','-pix_fmt','rgb24','-f','framecrc'],'crc'],[['-f','lavfi','-i','smptebars=s=1x1:r=1000:d=0.004','-f','framemd5'],'md5']
 ];
 for(const [args,extension]of cases){await compare(ffmpeg,args,extension,failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(cases.length);
},600000);
it('reports native statuses before any output for invalid bar descriptions, and refuses the unported forms explicitly',async()=>{
 const ffmpeg=await frontend();
 const invalid:readonly (readonly [readonly string[],number])[]=[
  [['-f','lavfi','-i','smptebars=c=red'],8],[['-filter_complex','pal75bars=complement=1','-t','1'],8],[['-f','lavfi','-i','smptehdbars=s=abc'],234],[['-f','lavfi','-i','pal100bars=s=0x0'],234],[['-f','lavfi','-i','smptebars=s=40000x40000','-t','1'],234],
  [['-f','lavfi','-i','smptebars=r=0'],234],[['-f','lavfi','-i','pal75bars=d=-2','-t','1'],222],[['-f','lavfi','-i','smptehdbars=sar=1/0','-t','1'],222],[['-f','lavfi','-i','pal100bars=enable=1'],176],[['-filter_complex','smptebars=enable=1','-t','1'],176],
  [['-f','lavfi','-i','smptebars=64x48:25:1:1:extra'],234],[['-f','lavfi','-i','smptebars=d=0.04','-pix_fmt','+rgb24'],234],[['-filter_complex','smptehdbars=d=0.04','-pix_fmt','+rgb24'],234],[['-f','lavfi','-i','pal75bars=d=0.04','-pix_fmt','+yuv444p'],234],
  [['-filter_complex','smptebars=d=0.04[a]'],234],[['-f','lavfi','-i','smptebars=s=8x8:d=0.08','-vn'],234]
 ];
 const unported:readonly (readonly string[])[]=[
  ['-filter_complex','smptebars=d=0.04','-pix_fmt','rgb24'],['-filter_complex','pal75bars=d=0.04','-pix_fmt','gray'],['-f','lavfi','-i','smptebars=d=0.04:threads=2'],['-f','lavfi','-i','smptehdbars=d=0.04,format=rgb24'],
  ['-f','lavfi','-i','sendcmd=c=0 smptebars s 8x8,smptebars=d=0.04'],['-filter_complex','pal100bars=d=0.04;pal75bars=d=0.04'],['-f','lavfi','-i','smptebars'],['-filter_complex','pal75bars'],
  ['-filter_complex','smptehdbars@bars=d=0.04'],['-f','lavfi','-i','smptebars=d=0.04','-pix_fmt','yuv440p'],['-f','lavfi','-i','smptebars=d=0.04','-vf','negate']
 ];
 for(const [args,status]of invalid){
  const extra=args.slice(2).includes('-f')?[]:['-f','framemd5'];
  const run=spawnSync(native,['-hide_banner','-nostdin','-v','error','-y',...args,...extra,join(root,`native-${counter++}.txt`)],{encoding:'utf8',timeout:60000});
  expect(run.status,`${args.join(' ')}: ${run.stderr}`).toBe(status);
  const actual=await candidate(ffmpeg,[...args,...extra],'txt');
  expect(actual.result.exitCode,`${args.join(' ')}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);
  expect(actual.exists,args.join(' ')).toBe(false);
 }
 for(const args of unported){
  const extra=args.slice(2).includes('-f')?[]:['-f','framemd5'];
  const actual=await candidate(ffmpeg,[...args,...extra],'txt');
  expect(actual.result.exitCode,`${args.join(' ')}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(1);
  expect(actual.exists,args.join(' ')).toBe(false);
 }
 // The Native-valid refused forms run natively (bounded so that Native ends).
 for(const args of unported.filter(args=>!args.some(arg=>/threads|sendcmd/.test(arg))))
  expect(spawnSync(native,['-hide_banner','-nostdin','-v','error',...args,'-frames:v','1','-f','null','-'],{encoding:'utf8'}).status,args.join(' ')).toBe(0);
 const message=await candidate(ffmpeg,['-f','lavfi','-i','smptebars=c=red','-f','framecrc'],'crc');
 expect(message.result.diagnostics.at(-1)?.message).toBe("Error applying option 'c' to filter 'smptebars': Option not found");
 const scale=await candidate(ffmpeg,['-filter_complex','smptebars=d=0.04','-pix_fmt','rgb24','-f','framecrc'],'crc');
 expect(scale.result.diagnostics.at(-1)?.message).toMatch(/smptebars does not offer rgb24/);
 // Frames beyond the buffer budget fail before the output opens.
 const small=await frontend(4096),budget=await candidate(small,['-f','lavfi','-i','pal75bars=s=64x64:d=0.1','-f','rawvideo'],'raw');
 expect(budget.result.exitCode).toBe(1);expect(budget.result.diagnostics.at(-1)?.code).toBe('resource-budget');expect(budget.exists).toBe(false);
},600000);
it('refuses bar sources on the timed video backend and on the linear and graph planners before any output',async()=>{
 const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 for(const name of names)for(const args of [['-filter_complex',`${name}=d=0.1[v]`,'-map','[v]','-f','rawvideo','/timed.raw'],['-f','lavfi','-i',`${name}=d=0.1`,'-f','rawvideo','/timed.raw']]){
  const result=await timed.exec(args);
  expect(result.exitCode,args.join(' ')).not.toBe(0);expect(existsSync(join(root,'timed.raw'))).toBe(false);
 }
 for(const name of names){
  expect(()=>compileVideoFilterChain(`${name}=d=0.1`).plan('yuv420p',8,8),name).toThrow();
  expect(()=>compileVideoFilterGraph(`${name}=d=0.1`).plan({format:'yuv420p',width:8,height:8},[null]),name).toThrow();
 }
});
it('runs bar sources through the CLI launcher with native-identical bytes',()=>{
 const failures:string[]=[];
 for(const [args,extension]of [[['-f','lavfi','-i','smptebars=d=0.2','-f','framemd5'],'md5'],[['-filter_complex','smptehdbars=s=1280x720','-t','0.08','-pix_fmt','yuv444p','-f','rawvideo'],'raw'],[['-f','lavfi','-i','pal75bars=s=41x23','-frames:v','3','-f','framecrc'],'crc'],[['-f','lavfi','-i','pal100bars=s=32x32:d=0.1','-pix_fmt','rgb24','-f','rawvideo'],'raw']] as const){
  const expected=reference(args,extension),name=`cli-${counter++}.${extension}`;
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--max-buffer-bytes','4194304','--max-resident-bytes','134217728','--',...args,`/${name}`],{encoding:'utf8',timeout:120000});
  if(run.status!==0){failures.push(`${args.join(' ')}: ${run.status} ${run.stderr}`);continue;}
  if(!readFileSync(join(root,name)).equals(expected.bytes!))failures.push(`${args.join(' ')}: output differs`);
 }
 expect(failures.join('\n')).toBe('');
},300000);
