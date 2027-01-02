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
const root=mkdtempSync(join(tmpdir(),'edge-mpeg4-encoder-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const inputs=new Set<string>();
/**
 * A yuv420p fixture rendered by the pinned Native lavfi graph (mandelbrot zooms, life, testsrc2, cellauto and scrolling crops
 * move in ways the ported sources do not), so long vectors, f_code changes, half-pel refinement with both rounding modes,
 * skips, intra macroblocks in P-frames and escape-coded coefficients all occur. `noise` is LCG samples for tiny pictures.
 */
function fixture(source:string,width:number,height:number,frames:number,rate='25'):string[]{
 const name=`in-${source.replace(/[^a-z0-9]/gi,'_')}-${width}x${height}-${frames}.yuv`;
 if(!inputs.has(name)&&source==='noise'){
  const cw=(width+1)>>1,ch=(height+1)>>1,bytes=width*height+2*cw*ch;let seed=width*977+height;
  writeFileSync(join(root,name),Uint8Array.from({length:bytes*frames},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (i%bytes)%3?seed>>>24:(i*7)&255;}));inputs.add(name);
 }
 if(!inputs.has(name)){
  const graph=source.includes('=')?source:`${source}=size=${width}x${height}:rate=25`;
  const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i',graph,'-frames:v',String(frames),'-pix_fmt','yuv420p','-s',`${width}x${height}`,'-f','rawvideo',join(root,name)]);
  expect(made.status,String(made.stderr)).toBe(0);inputs.add(name);
 }
 return ['-f','rawvideo','-pixel_format','yuv420p','-video_size',`${width}x${height}`,'-framerate',rate,'-i',name];
}
/** Two frames of LCG samples in any rawvideo layout. */
function raw(format:string,bytes:number):string{
 const name=`in-${format}-${bytes}.raw`;
 if(!inputs.has(name)){let seed=bytes;writeFileSync(join(root,name),Uint8Array.from({length:bytes*2},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%4?seed>>>24:(i*13)&255;}));inputs.add(name);}
 return name;
}
let serial=0;
const resolveNative=(arg:string)=>inputs.has(arg)?join(root,arg):arg,resolvePort=(arg:string)=>inputs.has(arg)?'/'+arg:arg;
/**
 * Runs the command through the pinned Native ffmpeg and the port with the same output name; the exit status, the written
 * file set and every byte must match. `nativeExtra` adds Native-only options (the explicit thread count the port's
 * automatic profile stands for).
 */
async function compare(args:readonly string[],output:string,options:{readonly nativeExtra?:readonly string[];readonly label?:string}={}):Promise<number>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=options.label??`${args.join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),...(options.nativeExtra??[]),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 if(run.status!==0){expect(listing(portDirectory),label).toEqual([]);return run.status??-1;}
 const nativeFiles=listing(nativeDirectory),portFiles=listing(portDirectory);
 expect(portFiles,label).toEqual(nativeFiles);
 for(const file of nativeFiles)expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
 expect([...result.outputs].map(path=>path.slice(`/port/${id}/`.length)).sort(),label).toEqual(nativeFiles);
 return 0;
}
/** Native fails with a status; the port fails with the same status and message, before any output. */
async function fails(args:readonly string[],output:string,message:RegExp,status:number):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(status);
 expect(run.stderr).toMatch(message);
 const result=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(status);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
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
const one=['-threads','1'],m4v=['-f','m4v'];
it('encodes the ported lavfi video sources in fixed-quantizer and rate-controlled modes',async()=>{
 const sources=['testsrc=size=176x144:rate=25','testsrc=size=320x240:rate=30000/1001','rgbtestsrc=size=160x120:rate=50','smptebars=size=320x240:rate=24','color=c=0x3080c0:size=64x48:rate=25','pal75bars=size=96x64:rate=60000/1001'];
 const modes:readonly (readonly string[])[]=[['-q:v','4'],[],['-q:v','2','-flags','+aic'],['-g','5']];
 let checked=0;
 for(const source of sources)for(const mode of modes){await compare(['-f','lavfi','-i',source,'-frames:v','14','-c:v','mpeg4',...mode,...one,...m4v],'out.m4v');checked++;}
 expect(checked).toBe(24);
},900000);
it('encodes moving rawvideo pictures of every macroblock alignment, quantizer, rounding mode and slice split',async()=>{
 const cases:readonly (readonly [string,number,number,number,readonly string[]])[]=[
  ['mandelbrot',352,288,40,[]],['mandelbrot',176,144,60,['-g','15']],['mandelbrot',176,144,30,['-flags','+aic','-threads','3']],
  ['life',320,240,50,['-threads','5']],['life',320,240,30,['-q:v','2']],['life',160,112,40,['-q:v','31']],
  ['testsrc2',170,98,30,['-q:v','5']],['testsrc2',170,98,30,['-threads','3']],['testsrc2',33,17,40,['-threads','2','-g','7']],
  ['cellauto',64,48,60,['-q:v','31','-g','5','-threads','2']],['testsrc2',16,16,20,[]],['testsrc2',8,8,20,[]],
  ['noise',2,2,10,['-q:v','4']],['noise',1,1,6,[]],['noise',3,5,12,[]],['testsrc2',720,576,8,['-threads','11']],['mandelbrot',720,576,6,['-threads','32']],
  ["testsrc2=size=640x480:rate=25,crop=176:144:x='t*300':y='t*100'",176,144,30,[]],["testsrc2=size=1280x720:rate=25,crop=176:144:x='t*1500':y='t*500'",176,144,20,['-q:v','3']],
  ['cellauto=size=176x144:rate=25,noise=alls=80:allf=t',176,144,12,['-q:v','1','-qmin','1']],['cellauto=size=176x144:rate=25,noise=alls=80:allf=t',176,144,12,['-b:v','64k']],
  ['mandelbrot',96,80,90,['-b:v','64k']],['mandelbrot',96,80,90,['-b:v','2M','-flags','+aic']],['life',96,80,60,['-g','0']],['life',96,80,60,['-g','1']],
 ];
 let checked=0;
 for(const [source,width,height,frames,options] of cases){
  const threads=options.includes('-threads')?[]:one;
  await compare([...fixture(source,width,height,frames),'-c:v','mpeg4',...options,...threads,...m4v],'out.m4v');checked++;
 }
 expect(checked).toBe(25);
},1800000);
it('writes the raw m4v, AVI, MP4, MOV, ipod and Matroska muxers with Native timestamps, defaults, extradata and aspect ratios',async()=>{
 const yuv=fixture('mandelbrot',176,144,30);
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...yuv,'-f','m4v',...one],'default.m4v'],[[...yuv,'-c:v','mpeg4','-f','m4v',...one],'forced.bin'],[[...yuv,'-f','m4v','-bitexact',...one],'bitexact.m4v'],[[...yuv,'-f','m4v','-flags','+global_header',...one],'global.m4v'],
  [[...yuv,...one],'out.avi'],[[...yuv,'-c:v','mpeg4','-q:v','3',...one],'q.avi'],[[...yuv,'-bitexact','-aspect','16:9',...one],'aspect.avi'],[[...yuv,'-f','avi','-fflags','+bitexact',...one],'forced.bin'],
  [[...yuv,...one],'out.mp4'],[[...yuv,'-bitexact','-aspect','4:3',...one],'aspect.mp4'],[[...yuv,'-fflags','+bitexact','-q:v','5',...one],'q.mp4'],
  [[...yuv,...one],'out.mov'],[[...yuv,'-bitexact',...one],'bitexact.mov'],[[...yuv,'-c:v','mpeg4',...one],'out.m4v'],[[...yuv,'-c:v','mpeg4','-flags','+bitexact','-f','ipod',...one],'forced.ipod'],
  [[...yuv,'-bitexact',...one],'out.mkv'],[[...yuv,'-c:v','mpeg4','-fflags','+bitexact','-aspect','2.21',...one],'aspect.mkv'],[[...yuv,'-f','matroska','-bitexact','-threads','4'],'forced.bin'],
  [['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','20',...one],'lavfi.avi'],[['-f','lavfi','-i','smptebars=size=176x144:rate=25','-frames:v','20','-bitexact',...one],'lavfi.mkv'],
  [['-f','lavfi','-i','testsrc=size=176x144:rate=30000/1001','-frames:v','20',...one],'ntsc.mp4'],[['-f','lavfi','-i','testsrc=size=176x144:rate=30000/1001','-frames:v','20','-bitexact',...one],'ntsc.mov'],
 ];
 for(const [args,output] of cases)await compare(args,output);
 expect(cases.length).toBe(22);
},900000);
it('writes the MOV tapt atom for non-square stream aspect ratios and the other muxers without it, like Native',async()=>{
 // mov_write_trak_tag (MODE_MOV): tapt (clef/prof/enof) when st->sample_aspect_ratio is set and not 1.0; never in the MP4 family.
 const yuv=fixture('mandelbrot',96,64,10),src=['-f','lavfi','-i','testsrc=size=176x144:rate=25:sar=16/11','-frames:v','5'];
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...yuv,'-aspect','16:9',...one],'wide.mov'],[[...yuv,'-bitexact','-aspect','4:3',...one],'four.mov'],[[...yuv,'-aspect','3:2',...one],'square.mov'],
  [[...yuv,'-aspect','10:11',...one],'narrow.mov'],[[...yuv,'-aspect','300:7',...one],'extreme.mov'],[[...yuv,'-aspect','1',...one],'one.mov'],
  [[...src,...one],'sar.mov'],[[...src,'-bitexact',...one],'sar-bitexact.mov'],[['-f','lavfi','-i','testsrc=size=176x144:rate=25:sar=1/1','-frames:v','5',...one],'unit.mov'],
  [[...yuv,'-aspect','16:9',...one],'wide.mp4'],[[...yuv,'-c:v','mpeg4','-aspect','16:9',...one],'wide.m4v'],[[...src,...one],'sar.mp4'],[[...src,'-c:v','mpeg4','-f','ipod',...one],'sar.ipod'],
 ];
 for(const [args,output] of cases)await compare(args,output);
 expect(cases.length).toBe(13);
},600000);
it('ignores negative -q:v values like ffmpeg_mux_init.c and keeps the default rate control',async()=>{
 const yuv=fixture('mandelbrot',96,64,10),src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','5'];
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...src,'-q:v','-1',...one],'neg.avi'],[[...yuv,'-c:v','mpeg4','-q:v','-2',...one,...m4v],'neg.m4v'],[[...yuv,'-q:v','-0.5','-b:v','100k',...one],'neg.mp4'],
  [[...yuv,'-qscale:v','-3','-aspect','16:9',...one],'neg.mov'],[[...src,'-q','-1','-bitexact',...one],'neg.mkv'],
 ];
 for(const [args,output] of cases)await compare(args,output);
 expect(cases.length).toBe(5);
},600000);
it('encodes -flags +qscale without a usable -q:v at the fixed quality 0 (qscale qmin) like ff_mpv_encode_init',async()=>{
 const yuv=fixture('mandelbrot',96,64,10),src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','5'];
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...yuv,'-c:v','mpeg4','-flags','+qscale',...one,...m4v],'out.m4v'],[[...yuv,'-flags','+qscale',...one],'out.avi'],[[...yuv,'-flags','+qscale','-b:v','50k',...one],'rate.mp4'],
  [[...yuv,'-flags','+qscale','-q:v','-1','-qmin','4',...one],'neg.mov'],[[...src,'-flags','+qscale','-bitexact',...one],'lavfi.mkv'],[[...yuv,'-c:v','mpeg4','-flags','+qscale','-qmin','1',...one,...m4v],'qmin1.m4v'],
 ];
 for(const [args,output] of cases)await compare(args,output);
 expect(cases.length).toBe(6);
},600000);
it('follows the GOP, bit rate, quantizer, prediction, thread, DSP, aspect and frame rate options',async()=>{
 const yuv=fixture('mandelbrot',160,112,36);
 const options:readonly (readonly string[])[]=[
  ['-g','5'],['-g','2'],['-g','600'],['-g','700'],['-bf','0'],
  ['-b:v','100k'],['-b:v','3000k'],['-b:v','300M'],['-b','1M'],['-b:v:0','500k'],['-q:v','4','-b:v','1M'],
  ['-q:v','2.6'],['-q:v','0.5','-qmin','1'],['-q:v','40'],['-qscale:v','7'],['-q','8'],['-qmin','6','-qmax','12'],['-qmin','1','-q:v','1'],
  ['-flags','+aic'],['-flags','+aic','-q:v','2'],['-bitexact'],['-flags','+bitexact'],['-trellis','0','-mbd','simple','-mpeg_quant','0','-data_partitioning','0','-alternate_scan','0'],
  ['-threads','2'],['-threads','7'],['-threads','40'],['-thread_type','frame'],['-threads','4','-thread_type','slice'],
  ['-cpuflags','0'],['-cpuflags','0','-q:v','3','-flags','+aic'],
  ['-aspect','4:3'],['-aspect','16:9'],['-aspect','2.21'],['-aspect','10:11'],['-aspect','1'],['-aspect','300:7'],
  ['-r','24000/1001'],['-r','30000/1001'],['-r','50'],['-r','7'],['-r','1000'],['-frames:v','7'],['-t','0.6'],['-frames:v','0'],
 ];
 let checked=0;
 for(const option of options){
  const threaded=option.includes('-threads')||option.includes('-thread_type');
  const global=option[0]==='-cpuflags'?option.slice(0,2):[],local=option[0]==='-cpuflags'?option.slice(2):option;
  await compare([...global,...yuv,'-c:v','mpeg4',...local,...(threaded?[]:one),...m4v],'out.m4v');checked++;
 }
 expect(checked).toBe(44);
},1800000);
it('converts other rawvideo formats to yuv420p like the inserted scaler before encoding',async()=>{
 const cases:readonly (readonly [string,number])[]=[['rgb24',64*48*3],['bgra',64*48*4],['gray',64*48],['yuv444p',64*48*3],['nv12',64*48*3/2],['yuv422p',64*48*2]];
 for(const [format,bytes] of cases)await compare(['-f','rawvideo','-pixel_format',format,'-video_size','64x48','-i',raw(format,bytes),'-c:v','mpeg4','-threads','1','-f','m4v'],'out.m4v');
 await compare(['-f','rawvideo','-pixel_format','rgb24','-video_size','64x48','-i',raw('rgb24',64*48*3),'-pix_fmt','yuv420p','-threads','1'],'explicit.avi');
 await compare(['-f','rawvideo','-pixel_format','yuv420p','-video_size','64x48','-i',raw('yuv420p',64*48*3/2),'-c:v','mpeg4','-vf','hflip','-threads','1','-f','m4v'],'hflip.m4v');
 await compare(['-f','rawvideo','-pixel_format','yuv420p','-video_size','64x48','-i',raw('yuv420p',64*48*3/2),'-s','32x24','-threads','1'],'scaled.mp4');
},600000);
it('models the automatic slice thread count on the reviewed 16-CPU profile',async()=>{
 // pthread_slice.c: nb_cpus = min(cpus, (height + 15) / 16); thread_count = min(nb_cpus + 1, 16) when nb_cpus > 1.
 for(const [width,height] of [[176,144],[352,288],[64,16],[64,32],[96,240]] as const){
  const cpus=Math.min(16,Math.floor((height+15)/16)),threads=cpus>1?Math.min(cpus+1,16):1;
  await compare(['-f','lavfi','-i',`testsrc=size=${width}x${height}:rate=25`,'-frames:v','10','-c:v','mpeg4','-f','m4v'],'auto.m4v',{nativeExtra:['-threads',String(threads)]});
  await compare(['-f','lavfi','-i',`testsrc=size=${width}x${height}:rate=25`,'-frames:v','10','-threads','auto'],'auto.avi',{nativeExtra:['-threads',String(threads)]});
 }
},600000);
it('fails like Native for options the encoder and muxers reject',async()=>{
 const src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','3'];
 await fails([...src,'-c:v','mpeg4','-bf','-1','-f','m4v'],'out.m4v',/max b frames must be 0 or positive/,234);
 await fails([...src,'-c:v','mpeg4','-flags','+cgop','-f','m4v'],'out.m4v',/closed gop with scene change detection/,176);
 await fails([...src,'-c:v','mpeg4','-flags','+low_delay','-f','m4v'],'out.m4v',/low delay forcing is only available for mpeg2/,234);
 await fails([...src,'-c:v','mpeg4','-qmin','5','-qmax','3','-f','m4v'],'out.m4v',/qmin and or qmax are invalid/,234);
 await fails([...src,'-c:v','mpeg4','-qmin','0'],'out.avi',/qmin and or qmax are invalid/,234);
 await fails([...src,'-c:v','mpeg4'],'out.m1v',/mpeg1video muxer supports only codec mpeg1video for type video/,234);
 await fails([...src,'-c:v','mpeg4'],'out.m2v',/mpeg2video muxer supports only codec mpeg2video for type video/,234);
 // The encoder opens before avformat_write_header: encoder refusals win over the raw MPEG-1/2 muxers' codec check.
 await fails([...src,'-c:v','mpeg4','-qmin','0'],'out.m1v',/qmin and or qmax are invalid/,234);
 await fails([...src,'-c:v','mpeg4','-qmin','9','-qmax','3'],'out.m2v',/qmin and or qmax are invalid/,234);
 await fails([...src,'-c:v','mpeg4','-bf','-1'],'out.m1v',/max b frames must be 0 or positive/,234);
 await fails([...src,'-c:v','mpeg4','-flags','+cgop'],'out.m2v',/closed gop with scene change detection/,176);
 await fails([...src,'-c:v','mpeg4','-flags','+low_delay'],'out.m1v',/low delay forcing is only available for mpeg2/,234);
 await fails(['-f','lavfi','-i','color=size=8192x16:rate=25','-frames:v','1','-c:v','mpeg4'],'out.m1v',/dimensions too large for MPEG-4/,234);
 await fails([...src,'-c:v','mpeg4','-q:v','-1'],'out.m1v',/mpeg1video muxer supports only codec mpeg1video for type video/,234);
 await fails([...src,'-c:v','mpeg2video','-f','m4v'],'out.m4v',/m4v muxer supports only codec mpeg4 for type video/,234);
 await fails([...src,'-c:v','mpeg1video','-f','m4v'],'out.bin',/m4v muxer supports only codec mpeg4 for type video/,234);
},300000);
it('refuses the encoder features and outputs that are not ported, before any output',async()=>{
 const src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','3'],yuv=fixture('testsrc2',64,48,4);
 await refused([...src,'-c:v','mpeg4','-bf','2','-f','m4v'],'out.m4v',/B-frames \(-bf above 0\) are not implemented/);
 await refused([...src,'-bf','1'],'out.avi',/B-frames \(-bf above 0\) are not implemented/);
 await refused([...src,'-c:v','mpeg4','-flags','+qpel','-f','m4v'],'out.m4v',/quarter-pel/);
 await refused([...src,'-c:v','mpeg4','-flags','+mv4','-f','m4v'],'out.m4v',/four-vector/);
 await refused([...src,'-c:v','mpeg4','-flags','+ildct','-f','m4v'],'out.m4v',/Interlaced MPEG-4 encoding/);
 await refused([...src,'-c:v','mpeg4','-flags','+ilme'],'out.avi',/Interlaced MPEG-4 encoding/);
 await refused([...src,'-c:v','mpeg4','-data_partitioning','1','-f','m4v'],'out.m4v',/data partitioning/);
 await refused([...src,'-c:v','mpeg4','-mpeg_quant','1','-f','m4v'],'out.m4v',/MPEG quantizer \(-mpeg_quant 1\)/);
 await refused([...src,'-c:v','mpeg4','-alternate_scan','1','-f','m4v'],'out.m4v',/alternate scan/);
 await refused([...src,'-c:v','mpeg4','-trellis','1','-f','m4v'],'out.m4v',/Trellis quantization/);
 await refused([...src,'-c:v','mpeg4','-mbd','rd','-f','m4v'],'out.m4v',/Macroblock decisions other than simple/);
 await refused([...src,'-c:v','mpeg4','-mbd','bits'],'out.avi',/Macroblock decisions other than simple/);
 await refused([...src,'-c:v','mpeg4','-pass','1','-f','m4v'],'out.m4v',/-pass is not implemented/);
 await refused([...src,'-c:v','mpeg4','-flags','+pass1','-f','m4v'],'out.m4v',/Two-pass MPEG-4 encoding/);
 await refused([...src,'-c:v','mpeg4','-flags','+gray','-f','m4v'],'out.m4v',/Only the bitexact, aic and global_header codec flags/);
 await refused([...src,'-c:v','mpeg4','-flags','+loop','-f','m4v'],'out.m4v',/Only the bitexact, aic and global_header codec flags/);
 await refused([...src,'-c:v','mpeg4','-qmax','40','-f','m4v'],'out.m4v',/-qmax above 31/);
 await refused([...src,'-c:v','mpeg4','-maxrate','1M','-bufsize','1M','-f','m4v'],'out.m4v',/-maxrate is not implemented/);
 await refused([...src,'-c:v','mpeg4','-ps','200','-f','m4v'],'out.m4v',/-ps is not implemented/);
 await refused([...src,'-c:v','mpeg4','-profile:v','0','-f','m4v'],'out.m4v',/-profile:v is not implemented/);
 await refused([...src,'-c:v','mpeg4','-pix_fmt','yuv422p','-f','m4v'],'out.m4v',/-pix_fmt yuv422p is not implemented/);
 await refused([...src,'-c:v','mpeg4','-flags','+global_header'],'out.avi',/global_header with AVI output/);
 await refused([...src],'out.mkv',/Matroska output requires -bitexact/);
 await refused([...src,'-c:v','mpeg4'],'out.ts',/MPEG-4 video output is implemented for/);
 await refused([...src,'-c:v','mpeg4'],'out.3gp',/MPEG-4 video output is implemented for/);
 await refused([...yuv.slice(0,-4),'-framerate','90000/1001',...yuv.slice(-2),'-f','m4v'],'out.m4v',/90000\/1001 fps needs the reduction to 65535 terms/);
 await refused(['-f','rawvideo','-pixel_format','yuvj420p','-video_size','64x48','-i',raw('yuvj420p',64*48*3/2*2),'-c:v','mpeg4','-f','m4v'],'out.m4v',/full-range yuvj420p input/);
 const x86=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget});
 const result=await x86.exec(['-y',...src,'-c:v','mpeg4','-threads','1','-f','m4v','/x86.m4v']);
 expect(result.exitCode).toBe(1);expect(String((result.diagnostics.at(-1) as {message?:string}).message)).toMatch(/linux-x64 profile is not implemented/);
 expect(existsSync(join(root,'x86.m4v'))).toBe(false);
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i','mandelbrot=size=96x64:rate=25','-frames:v','20','-pix_fmt','yuv420p','-f','rawvideo',join(cli,'in.yuv')]);expect(made.status).toBe(0);
 const commands:readonly (readonly string[])[]=[
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-c:v','mpeg4','-q:v','4','-threads','1','-f','m4v','out.m4v'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-threads','2','out.avi'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-threads','1','out.mp4'],
  ['-f','lavfi','-i','testsrc=size=96x64:rate=25','-frames:v','10','-bitexact','-threads','1','out.mkv'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-framerate','25','-i','in.yuv','-threads','1','-aspect','16:9','out.mov'],
  ['-f','lavfi','-i','testsrc=size=96x64:rate=25','-frames:v','5','-q:v','-1','-threads','1','out.avi'],
 ];
 let index=0;
 for(const command of commands){
  const name=command.at(-1)!,id=index++,nativeName=`native-${id}-${name}`,edgeName=`edge-${id}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg==='in.yuv'?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg==='in.yuv'?'/in.yuv':arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
