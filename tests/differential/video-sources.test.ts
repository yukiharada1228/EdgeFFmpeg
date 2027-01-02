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
beforeAll(()=>{root=mkdtempSync(join(tmpdir(),'edgeffmpeg-video-sources-'));});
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
 if(!actual.bytes!.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString('latin1').slice(0,500)}\n--\n${actual.bytes!.toString('latin1').slice(0,500)}`);
}
/** The same source through -f lavfi and through a zero-input -filter_complex graph. */
const both=(graph:string)=>[['-f','lavfi','-i',graph],['-filter_complex',graph]] as const;
const listings=[[['-f','framemd5'],'md5'],[['-f','framecrc'],'crc'],[['-f','rawvideo'],'raw']] as const;
const colors=['color=d=0.2','color=c=red:d=0.12','color=color=0x336699@0.5:s=33x17:d=0.2','color=green:qcif:30:0.1','color=c=#ffcc00:size=vga:rate=ntsc:duration=0.2','color=c=DarkSlateBlue@0x80:s=1x1:d=0.08','color=c=white:s=5x3:r=1:d=3',
 'color=c=0x10203040:s=64x48:d=0.08:sar=2/4','color=c=navy:s=16x9:d=0.08:sar=0.75','color=c=Orange@0.25:s=31x31:r=60000/1001:d=0.06','color=c=gray:s=7x9:d=0.1:sar=0','color=c=black:s=hd480:d=0.04','color=c=aqua:s=2x2:r=0.5:d=5','color=r=25*2:s=8x8:d=0.1'];
const testsrcs=['testsrc=d=0.4','testsrc=s=160x120:d=1.2','testsrc=s=80x26:d=0.4','testsrc=s=79x40:d=0.2','testsrc=s=640x360:r=10:d=1.1','testsrc=s=96x48:r=30000/1001:d=0.5:n=3','testsrc=s=160x90:r=7:d=2:decimals=2','testsrc=decimals=5:s=200x100:r=1001/3:d=0.05',
 'testsrc=s=17x5:r=1:d=3','testsrc=s=1x1:d=0.2','testsrc=s=81x13:r=1000:d=0.02','testsrc=s=323x161:r=2:d=6','testsrc=320x240:25:0.12:1/1:1','testsrc=s=240x80:r=100:d=0.3:n=17','testsrc=s=8x400:r=3:d=1','testsrc=s=160x120:r=1/7:d=30'];
const rgbs=['rgbtestsrc=d=0.12','rgbtestsrc=s=37x21:d=0.08','rgbtestsrc=s=64x64:co=1:d=0.08','rgbtestsrc=s=7x13:complement=true:d=0.08','rgbtestsrc=s=1x6:co=yes:d=0.04','rgbtestsrc=s=300x7:r=12:d=0.25','rgbtestsrc=s=97x55:co=0:d=0.08:sar=16/15'];
const nulls=['nullsrc=d=0.12','nullsrc=s=16x16:d=0.12','nullsrc=s=3x5:r=50:d=0.1','nullsrc=s=cif:r=15:d=0.2:sar=12/11','nullsrc=640x480:10:0.3'];
it('matches native framemd5, framecrc and rawvideo for color, testsrc, rgbtestsrc and nullsrc option forms, sizes, rates and durations through -f lavfi and -filter_complex',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 for(const graph of [...colors,...testsrcs,...rgbs,...nulls])for(const input of both(graph))for(const [output,extension]of listings){await compare(ffmpeg,[...input,...output],extension,failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe((colors.length+testsrcs.length+rgbs.length+nulls.length)*6);
},900000);
it('resets SARs that av_image_check_sar rejects at rawvideo encoder open to 0/1 in the listing headers like native',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 // Small frames make the scaled dimension truncate to zero for large or small SARs; 320x240 and 1000/1001 are controls that keep the SAR.
 const sars=['100','max','1e9','65535','300/7','1/300','1e-7','1/2147483647','9','1/9','8','1/8','1000/1001','2/17'];
 const graphs=[...sars.map(sar=>`color=s=8x8:sar=${sar}:d=0.04`),'testsrc=s=8x8:sar=9:d=0.04','rgbtestsrc=s=8x8:sar=1/9:d=0.04','nullsrc=s=3x5:sar=1/3:d=0.04','nullsrc=s=3x5:sar=6:d=0.04','nullsrc=s=3x5:sar=5:d=0.04','color=s=320x240:sar=100:d=0.04','testsrc=s=8x400:sar=1/9:r=5:d=0.4'];
 const outputs=[[['-f','framemd5'],'md5'],[['-f','framecrc'],'crc'],[['-f','framehash'],'hash']] as const;
 for(const graph of graphs)for(const input of both(graph))for(const [output,extension]of outputs){await compare(ffmpeg,[...input,...output],extension,failures);runs++;}
 // The lavfi output scaler path keeps the same encoder check.
 for(const sar of ['100','1/300']){await compare(ffmpeg,['-f','lavfi','-i',`color=s=8x8:sar=${sar}:d=0.04`,'-pix_fmt','rgb24','-f','framemd5'],'md5',failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(graphs.length*6+2);
},600000);
it('negotiates every implemented pixel format directly after the source in -filter_complex like native',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const cases:readonly (readonly [string,readonly string[]])[]=[
  ['color=c=0x2080e0@0.75:s=33x19:d=0.08',['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','rgba','bgra','yuva420p','nv12']],
  ['color=c=white:s=6x4:d=0.04',['gray','yuv420p','nv12']],
  ['rgbtestsrc=s=50x30:d=0.04',['rgba','argb','bgra','abgr','bgr24','rgb24','gbrp']],
  ['rgbtestsrc=s=23x12:co=1:d=0.04',['rgba','argb','abgr','rgb24','bgr24','gbrp']],
  ['nullsrc=s=9x7:d=0.04',['yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','gray','rgb24','bgr24','rgba','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gbrp','ya8','gray16be','rgb48be','rgba64be','rgb565le','bgr565le','rgb555le','bgr555le','rgb444le','bgr444le']],
  ['testsrc=s=96x40:d=0.08',['rgb24']]
 ];
 for(const [graph,formats]of cases)for(const format of formats){await compare(ffmpeg,['-filter_complex',graph,'-pix_fmt',format,'-f','framemd5'],'md5',failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(cases.reduce((sum,[,formats])=>sum+formats.length,0));
},600000);
it('converts the lavfi device format to -pix_fmt through the output scaler like native',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const cases:readonly (readonly [string,readonly string[]])[]=[
  ['color=c=red:d=0.08',['rgba','rgb24','bgr24','yuv444p','yuv422p','gray','argb','nv12','yuv420p']],
  ['color=c=0x3c8d2f@0.5:s=34x20:d=0.04',['rgba','bgra','rgb24','yuv444p']],
  ['testsrc=s=160x120:d=0.2',['yuv420p','yuv444p','gray','bgr24','rgba']],
  ['rgbtestsrc=s=64x36:d=0.04',['rgb24','yuv420p','gbrp','bgra']],
  ['nullsrc=s=32x16:d=0.04',['rgb24','gray','pal8']],
  ['color=c=0x804020:s=24x16:d=0.04',['pal8','rgb8','monow','rgb565le']]
 ];
 for(const [graph,formats]of cases)for(const format of formats){await compare(ffmpeg,['-f','lavfi','-i',graph,'-pix_fmt',format,'-f','framemd5'],'md5',failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(cases.reduce((sum,[,formats])=>sum+formats.length,0));
},600000);
it('matches native output -t, -to and -frames on bounded and endless sources, including the zero-tick trim',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const graphs=['testsrc=s=64x48:d=0.5','testsrc=s=64x48','color=c=blue:s=16x16:r=30000/1001','color=c=pink:s=8x8:r=0.5:d=7','rgbtestsrc=s=20x12:r=7','nullsrc=s=4x4:r=1000'];
 const times=[['-t','0.2'],['-t','0.0399'],['-t','0.04'],['-t','0.0401'],['-t','0.00001'],['-t','0'],['-to','0.15'],['-frames:v','3'],['-vframes','2'],['-frames','0'],['-t','0.3','-frames:v','4'],['-t','2.5'],['-to','0.07']];
 for(const graph of graphs)for(const time of times){
  if(!graph.includes('d=')&&!time.some(option=>['-t','-to','-frames:v','-vframes','-frames'].includes(option)))continue;
  for(const input of both(graph)){await compare(ffmpeg,[...input,...time,'-f','framecrc'],'crc',failures);runs++;}
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(graphs.length*times.length*2);
},600000);
it('matches native md5, framehash, -hash digests, bitexact listings, labels, maps and the null muxer',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];let runs=0;
 const cases:readonly (readonly [readonly string[],string])[]=[
  [['-f','lavfi','-i','testsrc=s=64x32:d=0.2','-f','md5'],'md5'],[['-filter_complex','color=c=teal:s=16x8:d=0.12','-f','md5'],'md5'],[['-filter_complex','testsrc=s=64x32:d=0.2','-f','md5','-hash','sha256'],'md5'],
  [['-f','lavfi','-i','rgbtestsrc=s=16x16:d=0.12','-f','framehash'],'hash'],[['-filter_complex','testsrc=s=64x32:d=0.2','-f','framehash','-hash','md5'],'hash'],[['-filter_complex','testsrc=s=64x32:d=0.2','-f','framemd5','-hash','crc32'],'md5'],
  [['-filter_complex','testsrc=s=64x32:d=0.2','-f','framemd5','-hash','adler32'],'md5'],[['-f','lavfi','-i','color=s=8x8:d=0.08','-bitexact','-f','framemd5'],'md5'],[['-filter_complex','color=s=8x8:d=0.08','-fflags','+bitexact','-f','framecrc'],'crc'],
  [['-filter_complex','testsrc=s=32x16:d=0.12[v]','-map','[v]','-f','framemd5'],'md5'],[['-filter_complex','color=c=red:s=4x4:d=0.08[out]','-map','[out]','-f','rawvideo'],'raw'],[['-f','lavfi','-i','testsrc=s=32x16:d=0.12','-map','0:v','-f','framecrc'],'crc'],
  [['-f','lavfi','-i','testsrc=s=32x16:d=0.12','-map','0','-an','-c:v','rawvideo','-f','framecrc'],'crc'],[['-filter_complex','color=s=4x4:d=0.08','-codec:v','rawvideo','-vcodec','rawvideo','-sn','-dn','-f','framecrc'],'crc'],
  [['-filter_complex_threads','1','-filter_complex','testsrc=s=40x30:d=0.12','-f','framecrc'],'crc'],
  // The lavfi device's yuv420p into the packed 4:2:2 layouts through the output scaler.
  [['-f','lavfi','-i','color=d=0.04','-pix_fmt','yuyv422','-f','framemd5'],'md5'],[['-f','lavfi','-i','testsrc=s=40x30:d=0.12','-pix_fmt','uyvy422','-f','framecrc'],'crc'],[['-f','lavfi','-i','color=c=red:s=16x8:d=0.08','-pix_fmt','yvyu422','-f','rawvideo'],'raw'],[['-filter_threads','1','-f','lavfi','-i','testsrc=s=40x30:d=0.12','-pix_fmt','yuv420p','-f','framecrc'],'crc'],[['-f','lavfi','-i',"color=c='red':s=8x8:d=0.08",'-f','framemd5'],'md5'],[['-filter_complex',"testsrc='s=40x30:d=0.12'",'-f','framecrc'],'crc'],[['-f','lavfi','-i','testsrc=s=32x16:d=0.08','-pix_fmt','+rgb24','-f','framemd5'],'md5'],[['-f','lavfi','-i','testsrc=s=32x16:d=0.08','-pix_fmt','+','-f','framemd5'],'md5'],[['-filter_complex','color=c=red:s=8x6:d=0.08','-pix_fmt','+rgba','-f','framemd5'],'md5'],[['-filter_complex','color=s=8x6:d=0.08','-pix_fmt','+','-f','framemd5'],'md5'],[['-f','lavfi','-i','testsrc=s=96x48:r=1/100000','-frames:v','300','-f','framemd5'],'md5'],[['-f','lavfi','-i','testsrc=s=96x48:r=1000000:d=0.004','-f','framemd5'],'md5'],[['-f','lavfi','-i','testsrc=s=160x26:r=3/7:n=9','-frames:v','40','-f','framemd5'],'md5'],[['-cpuflags','0','-f','lavfi','-i','testsrc=s=40x30:d=0.12','-pix_fmt','yuv420p','-f','framecrc'],'crc']
 ];
 for(const [args,extension]of cases){await compare(ffmpeg,args,extension,failures);runs++;}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(runs).toBe(cases.length);
 // The null muxer opens nothing and writes nothing.
 const nullRun=await ffmpeg.exec(['-f','lavfi','-i','testsrc=d=0.2','-f','null','-']);expect(nullRun.exitCode,JSON.stringify(nullRun.diagnostics)).toBe(0);expect(nullRun.outputs).toEqual([]);
 expect(spawnSync(native,['-v','error','-f','lavfi','-i','testsrc=d=0.2','-f','null','-']).status).toBe(0);
},600000);
it('reports native statuses before any output for invalid descriptions, and refuses the unported forms explicitly',async()=>{
 const ffmpeg=await frontend();
 // [arguments, native status]: Native rejections keep their status; Native-valid but unported forms fail with status 1. No output is created.
 const invalid:readonly (readonly [readonly string[],number])[]=[
  [['-f','lavfi','-i','color=c=foo'],234],[['-filter_complex','color=c=foo','-t','1'],234],[['-f','lavfi','-i','color=c=#12345'],234],[['-f','lavfi','-i','color=c=red@2'],234],[['-f','lavfi','-i','color=s=abc'],234],[['-filter_complex','testsrc=s=abc','-t','1'],234],
  [['-f','lavfi','-i','color=s=0x0'],234],[['-f','lavfi','-i','testsrc=s=-4x4'],234],[['-f','lavfi','-i','color=s=none','-t','1'],234],[['-f','lavfi','-i','testsrc=s=40000x40000','-t','1'],234],[['-f','lavfi','-i','color=r=0'],234],[['-f','lavfi','-i','color=r=-5'],234],[['-f','lavfi','-i','testsrc=r=abc'],234],
  [['-f','lavfi','-i','testsrc=n=18'],222],[['-filter_complex','testsrc=n=-1','-t','1'],222],[['-f','lavfi','-i','testsrc=n=abc('],234],[['-f','lavfi','-i','color=sar=1/0','-t','1'],222],[['-f','lavfi','-i','color=sar=-1','-t','1'],222],[['-f','lavfi','-i','color=sar=0/0','-t','1'],234],
  [['-f','lavfi','-i','color=d=-2','-t','1'],222],[['-f','lavfi','-i','color=d=abc'],234],[['-f','lavfi','-i','color=bogus=1'],8],[['-filter_complex','testsrc=bogus=1','-t','1'],8],[['-f','lavfi','-i','color=enable=1'],176],[['-filter_complex','color=enable=1','-t','1'],176],
  [['-f','lavfi','-i','rgbtestsrc=co=maybe','-t','1'],234],[['-f','lavfi','-i','rgbtestsrc=co=2','-t','1'],234],[['-f','lavfi','-i','color=red:320x240:25:1:1:extra'],234],[['-f','lavfi','-i','color=d=1:red'],234],
  [['-filter_complex','color=d=0.04[a]'],234],[['-filter_complex','color=d=0.04[a]','-map','[b]'],234],[['-filter_complex','color=d=0.04','-map','0'],234],[['-filter_complex','color=d=0.04','-c:v','copy','-f','rawvideo'],234],
  [['-filter_complex','color=d=0.1','-ss','0.05','-to','0.02'],234],[['-f','lavfi','-i','color=d=0.04','-pix_fmt','nosuchfmt'],234],[['-f','lavfi','-i','testsrc=d=0.04','-f','framemd5','-hash','nosuchhash'],234],[['-f','lavfi','-i','color=c=red\\,:d=0.04'],234],[['-f','lavfi','-i','color=d=0.04','-pix_fmt','+rgba'],234],[['-filter_complex','testsrc=d=0.04','-pix_fmt','+yuv420p'],234],
  // -vn leaves a lavfi output without its only stream; opt_map rejects missing files and specifiers; map_manual rejects reused or
  // missing labels; fg_finalise_bindings rejects labeled outputs left unmapped.
  [['-f','lavfi','-i','color=red:s=8x8:d=0.08','-vn'],234],[['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0','-vn'],234],[['-f','lavfi','-i','color=s=8x8:d=0.08','-vn','-c:v','png'],234],[['-f','lavfi','-i','color=s=8x8:d=0.08','-map','1'],234],[['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0:a'],234],
  [['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0:v:1'],234],[['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0:1'],234],[['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0:s'],234],[['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0:d:0'],234],
  [['-filter_complex','color=s=8x8:d=0.08[a]','-map','[a]','-map','[a]'],234],[['-filter_complex','color=s=8x8:d=0.08[a]','-map','[a]','-map','[b]'],234],[['-filter_complex','color=s=8x8:d=0.08','-map','[a]'],234],
  [['-filter_complex','color=s=8x8:d=0.08,split[a][b]','-map','[a]'],234],[['-filter_complex','color=s=8x8:d=0.08,split[a][b]'],234],[['-filter_complex','color=s=8x8:d=0.08,split[a]'],234],[['-filter_complex','color=s=8x8:d=0.08,null[a]'],234],[['-filter_complex','color=s=8x8:d=0.08[a];testsrc=s=8x8:d=0.08[b]','-map','[a]'],234]
 ];
 const unported:readonly (readonly string[])[]=[
  ['-f','lavfi','-i','testsrc2=d=0.04'],['-f','lavfi','-i','yuvtestsrc=d=0.04'],['-f','lavfi','-i','zoneplate=d=0.04'],['-filter_complex','allyuv=d=0.04'],['-filter_complex','testsrc2=d=0.04'],['-f','lavfi','-i','color=c=random:d=0.04'],
  ['-f','lavfi','-i','color=d=0.04,format=rgba'],['-filter_complex','testsrc=d=0.04,negate'],['-filter_complex','color=d=0.04;testsrc=d=0.04'],['-f','lavfi','-i','color=d=0.04:threads=2'],
  ['-f','lavfi','-i','color=d=0.04','-vf','negate'],['-f','lavfi','-i','color=d=0.04','-s','64x48'],['-f','lavfi','-i','color=d=0.04','-r','10'],['-f','lavfi','-i','color=d=0.04','-ss','0.01'],['-f','lavfi','-t','1','-i','color'],
  ['-filter_complex','color=d=0.04','-pix_fmt','argb'],['-filter_complex','testsrc=d=0.04','-pix_fmt','yuv420p'],['-filter_complex','rgbtestsrc=d=0.04','-pix_fmt','rgb48le'],['-filter_complex','color=d=0.04','-pix_fmt','+argb'],
  ['-f','lavfi','-i','testsrc=d=0.04','-c:v','png','-f','rawvideo'],['-f','lavfi','-i','color=c=red'],['-filter_complex','testsrc'],['-filter_complex','nullsrc=d=0.04','-pix_fmt','pal8'],
  // rgbtest_config_props aborts the pinned reference (ff_fill_rgba_map assertion) for the packed 16-bit members: not run natively.
  ['-filter_complex','rgbtestsrc=d=0.04','-pix_fmt','rgb565le'],['-filter_complex','rgbtestsrc=d=0.04','-pix_fmt','bgr444'],['-filter_complex','rgbtestsrc=d=0.04','-pix_fmt','rgb555le'],['-f','lavfi','-i','sendcmd=c=0 color c red,color=d=0.04'],
  // Native-valid forms with a chained filter or more than one stream.
  ['-filter_complex','color=s=8x8:d=0.08,split[a][b]','-map','[b]','-map','[a]'],['-filter_complex','color=s=8x8:d=0.08,split'],['-filter_complex','color=s=8x8:d=0.08,null[a]','-map','[a]'],['-f','lavfi','-i','color=s=8x8:d=0.08','-map','0','-map','0'],['-filter_complex','color=s=8x8:d=0.08;testsrc=s=8x8:d=0.08']
 ];
 for(const [args,status]of invalid){
  const run=spawnSync(native,['-hide_banner','-nostdin','-v','error','-y',...args,...(args.slice(2).includes('-f')?[]:['-f','framemd5']),join(root,`native-${counter++}.txt`)],{encoding:'utf8',timeout:60000});
  expect(run.status,`${args.join(' ')}: ${run.stderr}`).toBe(status);
  const actual=await candidate(ffmpeg,[...args,...(args.slice(2).includes('-f')?[]:['-f','framemd5'])],'txt');
  expect(actual.result.exitCode,`${args.join(' ')}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);
  expect(actual.exists,args.join(' ')).toBe(false);
 }
 for(const args of unported){
  const extra=args.slice(2).includes('-f')?[]:['-f','framemd5'];
  const actual=await candidate(ffmpeg,[...args,...extra],'txt');
  expect(actual.result.exitCode,`${args.join(' ')}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(1);
  expect(actual.exists,args.join(' ')).toBe(false);
 }
 // The Native-valid unported forms run natively (the endless ones are bounded here so Native ends).
 for(const args of unported.filter(args=>!args.some(arg=>/random|threads|\\,|nosuch|^-r$|^-t$|^-ss$|sendcmd|png|rgbtestsrc|pal8/.test(arg))&&!args.includes('color=c=red')&&!args.includes('testsrc')))
  expect(spawnSync(native,['-hide_banner','-nostdin','-v','error',...args,'-frames:v','1','-f','null','-'],{encoding:'utf8'}).status,args.join(' ')).toBe(0);
 // Endless sources without an output limit are refused: Native itself never ends on them (not run here).
 for(const graph of ['color','testsrc=s=8x8','rgbtestsrc','nullsrc=d=-0.000001']){const endless=await candidate(ffmpeg,['-f','lavfi','-i',graph,'-f','framecrc'],'crc');expect(endless.result.exitCode).toBe(1);expect(endless.result.diagnostics.at(-1)?.message).toMatch(/needs an output -t, -to or -frames limit/);expect(endless.exists).toBe(false);}
 // Range messages follow write_number.
 const range=await candidate(ffmpeg,['-f','lavfi','-i','testsrc=n=18','-f','framecrc'],'crc');
 expect(range.result.diagnostics.at(-1)?.message).toBe("Value 18.000000 for parameter 'n' out of range [0 - 17]; Error applying option 'n' to filter 'testsrc': Result too large");
 const sar=await candidate(ffmpeg,['-f','lavfi','-i','color=sar=1/0','-f','framecrc'],'crc');
 expect(sar.result.diagnostics.at(-1)?.message).toBe("Value inf for parameter 'sar' out of range [0 - 2.14748e+09]; Error applying option 'sar' to filter 'color': Result too large");
 // Frames beyond the buffer budget fail before the output opens.
 const small=await frontend(4096),budget=await candidate(small,['-f','lavfi','-i','testsrc=s=64x64:d=0.1','-f','rawvideo'],'raw');
 expect(budget.result.exitCode).toBe(1);expect(budget.result.diagnostics.at(-1)?.code).toBe('resource-budget');expect(budget.exists).toBe(false);
},600000);
it('ignores -vn for -filter_complex outputs like native',async()=>{
 const ffmpeg=await frontend(),failures:string[]=[];
 for(const args of [['-filter_complex','color=s=8x8:d=0.08','-vn','-f','framemd5'],['-filter_complex','color=s=8x8:d=0.08[a]','-map','[a]','-vn','-an','-f','framemd5']]){await compare(ffmpeg,args,'md5',failures);}
 expect(failures.join('\n')).toBe('');
 const message=await candidate(ffmpeg,['-filter_complex','color=s=8x8:d=0.08,split[a][b]','-map','[a]','-f','framecrc'],'crc');
 expect(message.result.diagnostics.at(-1)?.message).toBe("Filter 'split' has output 1 (b) unconnected");
 const source=await candidate(ffmpeg,['-filter_complex','color=s=8x8:d=0.08[a];testsrc=s=8x8:d=0.08[b]','-map','[a]','-f','framecrc'],'crc');
 expect(source.result.diagnostics.at(-1)?.message).toBe("Filter 'testsrc:default' has output 1 (b) unconnected");
},120000);
it('refuses video sources on the timed video backend and on the linear and graph planners before any output',async()=>{
 const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 for(const args of [['-filter_complex','testsrc=d=0.1[v]','-map','[v]','-f','rawvideo','/timed.raw'],['-f','lavfi','-i','color=d=0.1','-f','rawvideo','/timed.raw']]){
  const result=await timed.exec(args);
  expect(result.exitCode,args.join(' ')).not.toBe(0);expect(existsSync(join(root,'timed.raw'))).toBe(false);
 }
 for(const name of ['color','nullsrc','testsrc','rgbtestsrc']){
  expect(()=>compileVideoFilterChain(`${name}=d=0.1`).plan('rgb24',8,8),name).toThrow();
  expect(()=>compileVideoFilterGraph(`${name}=d=0.1`).plan({format:'rgb24',width:8,height:8},[null]),name).toThrow();
 }
});
it('runs through the CLI launcher with native-identical bytes',()=>{
 const failures:string[]=[];
 for(const [args,extension]of [[['-f','lavfi','-i','testsrc=d=0.4','-f','framemd5'],'md5'],[['-filter_complex','color=c=red@0.5:s=64x48','-t','0.2','-pix_fmt','rgba','-f','rawvideo'],'raw'],[['-f','lavfi','-i','rgbtestsrc=s=40x30:co=1','-frames:v','3','-f','framecrc'],'crc'],[['-f','lavfi','-i','color=c=blue:s=32x32:d=0.1','-pix_fmt','rgb24','-f','rawvideo'],'raw'],[['-filter_complex','nullsrc=s=16x16:d=0.12','-f','framemd5'],'md5']] as const){
  const expected=reference(args,extension),name=`cli-${counter++}.${extension}`;
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--max-buffer-bytes','1048576','--max-resident-bytes','134217728','--',...args,`/${name}`],{encoding:'utf8',timeout:120000});
  if(run.status!==0){failures.push(`${args.join(' ')}: ${run.status} ${run.stderr}`);continue;}
  if(!readFileSync(join(root,name)).equals(expected.bytes!))failures.push(`${args.join(' ')}: output differs`);
 }
 expect(failures.join('\n')).toBe('');
},300000);
