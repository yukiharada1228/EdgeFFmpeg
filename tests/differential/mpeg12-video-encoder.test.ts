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
const root=mkdtempSync(join(tmpdir(),'edge-mpeg12-encoder-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const inputs=new Set<string>();
/**
 * A yuv420p fixture rendered by the pinned Native lavfi sources (mandelbrot zooms, life, testsrc2 and cellauto move in
 * ways the ported sources do not), so motion search, half-pel refinement, skips and intra decisions all occur.
 */
function fixture(source:string,width:number,height:number,frames:number,rate='25'):string[]{
 const name=`in-${source}-${width}x${height}-${frames}.yuv`;
 if(!inputs.has(name)&&source==='noise'){
  // Pictures below the lavfi sources' minimum sizes: LCG samples, shifted per frame.
  const cw=(width+1)>>1,ch=(height+1)>>1,bytes=width*height+2*cw*ch;let seed=width*977+height;
  writeFileSync(join(root,name),Uint8Array.from({length:bytes*frames},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (i%bytes)%3?seed>>>24:(i*7)&255;}));inputs.add(name);
 }
 if(!inputs.has(name)){
  const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i',`${source}=size=${width}x${height}:rate=25`,'-frames:v',String(frames),'-pix_fmt','yuv420p','-f','rawvideo',join(root,name)]);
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
const one=['-threads','1'];
it('encodes the ported lavfi video sources through both encoders in fixed-quantizer and rate-controlled modes',async()=>{
 const sources=['testsrc=size=176x144:rate=25','testsrc=size=320x240:rate=30000/1001','rgbtestsrc=size=160x120:rate=50','smptebars=size=320x240:rate=24','color=c=0x3080c0:size=64x48:rate=25','pal75bars=size=96x64:rate=60000/1001'];
 const modes:readonly (readonly string[])[]=[['-q:v','4'],[],['-q:v','2','-bf','2'],['-bf','2']];
 let checked=0;
 for(const source of sources)for(const codec of ['mpeg1video','mpeg2video'])for(const mode of modes){
  await compare(['-f','lavfi','-i',source,'-frames:v','14','-c:v',codec,...mode,...one],codec==='mpeg1video'?'out.m1v':'out.m2v');checked++;
 }
 expect(checked).toBe(48);
},900000);
it('encodes moving rawvideo pictures of every macroblock alignment, quantizer, B-frame count and slice split',async()=>{
 const cases:readonly (readonly [string,number,number,number,readonly string[]])[]=[
  ['mandelbrot',352,288,40,[]],['mandelbrot',352,288,40,['-bf','2']],['mandelbrot',176,144,60,['-c:v','mpeg1video','-bf','3','-g','15']],
  ['life',320,240,50,['-threads','5']],['life',320,240,30,['-q:v','2','-bf','1']],['life',160,112,40,['-q:v','31']],
  ['testsrc2',170,98,30,['-q:v','5']],['testsrc2',170,98,30,['-c:v','mpeg1video','-bf','2','-threads','3']],['testsrc2',33,17,40,['-bf','4','-threads','2','-g','7']],
  ['cellauto',64,48,60,['-c:v','mpeg1video','-q:v','31','-bf','2','-g','5','-threads','2']],['testsrc2',16,16,20,['-bf','2']],['testsrc2',8,8,20,[]],
  ['noise',2,2,10,['-c:v','mpeg1video','-q:v','4','-bf','1']],['noise',1,1,6,[]],['noise',3,5,12,['-bf','2']],['testsrc2',720,576,8,['-threads','11']],['mandelbrot',720,576,6,['-threads','32','-bf','2']],
  ['testsrc2',48,2832,3,['-c:v','mpeg1video','-q:v','5','-threads','4']],['testsrc2',48,2832,3,['-q:v','5','-threads','3']],['testsrc2',48,2832,3,['-bf','1']],
  ['mandelbrot',96,80,90,['-b:v','64k']],['mandelbrot',96,80,90,['-b:v','2M','-bf','2']],['life',96,80,60,['-g','0']],['life',96,80,60,['-g','1','-c:v','mpeg1video']],
 ];
 let checked=0;
 for(const [source,width,height,frames,options] of cases){
  const codec=options.includes('mpeg1video')?'mpeg1video':'mpeg2video',rest=options.filter(option=>option!=='-c:v'&&option!=='mpeg1video');
  const threads=rest.includes('-threads')?[]:one;
  await compare([...fixture(source,width,height,frames),'-c:v',codec,...rest,...threads],codec==='mpeg1video'?'out.m1v':'out.m2v');checked++;
 }
 expect(checked).toBe(24);
},1800000);
it('writes the raw muxers, MPEG-TS and Matroska with Native timestamps, defaults and aspect ratios',async()=>{
 const yuv=fixture('mandelbrot',176,144,30);
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...yuv,...one],'default.m2v'],[[...yuv,...one],'default.m1v'],[[...yuv,'-c:v','mpeg2video','-f','mpeg2video',...one],'forced.bin'],[[...yuv,'-c:v','mpeg1video','-f','mpeg1video',...one],'forced1.bin'],[[...yuv,'-f','mpeg2video',...one],'noext'],
  [[...yuv,...one],'out.ts'],[[...yuv,'-bf','2',...one],'bf.ts'],[[...yuv,'-c:v','mpeg1video','-bf','2',...one],'m1.ts'],[[...yuv,'-q:v','3','-f','mpegts',...one],'forced.mts'],[[...yuv,'-aspect','16:9',...one],'aspect.ts'],
  [[...yuv,'-c:v','mpeg2video','-bitexact',...one],'out.mkv'],[[...yuv,'-c:v','mpeg2video','-bf','2','-fflags','+bitexact',...one],'bf.mkv'],[[...yuv,'-c:v','mpeg1video','-bitexact','-aspect','4:3',...one],'m1.mkv'],[[...yuv,'-c:v','mpeg2video','-f','matroska','-bitexact','-aspect','2.21',...one],'forced.bin'],
  [['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','20','-bf','2',...one],'lavfi.ts'],[['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','20','-c:v','mpeg2video','-bitexact',...one],'lavfi.mkv'],
 ];
 for(const [args,output] of cases)await compare(args,output);
 expect(cases.length).toBe(16);
},900000);
it('encodes -flags +qscale without -q:v at the fixed quality 0 (qscale qmin) like ff_mpv_encode_init',async()=>{
 const yuv=fixture('mandelbrot',176,144,20);
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...yuv,'-flags','+qscale',...one],'out.m2v'],[[...yuv,'-flags','+qscale','-bf','2',...one],'bf.m2v'],[[...yuv,'-flags','+qscale','-b:v','50k','-qmin','3',...one],'rate.m1v'],
  [[...yuv,'-flags','+qscale','-qmin','1',...one],'qmin1.ts'],
 ];
 for(const [args,output] of cases)await compare(args,output);
 expect(cases.length).toBe(4);
},600000);
it('follows the GOP, B-frame, bit rate, quantizer, VLC, thread, DSP, aspect and frame rate options',async()=>{
 const yuv=fixture('mandelbrot',160,112,36);
 const options:readonly (readonly string[])[]=[
  ['-g','5'],['-g','2','-bf','2'],['-g','600','-bf','1'],['-g','700'],['-bf','16'],['-bf','20'],['-bf','3','-g','4'],
  ['-b:v','100k'],['-b:v','3000k'],['-b:v','300M'],['-b','1M'],['-b:v:0','500k'],['-q:v','4','-b:v','1M'],
  ['-q:v','2.6'],['-q:v','0.5','-qmin','1'],['-q:v','40'],['-qscale:v','7'],['-q','8'],['-qmin','6','-qmax','12'],['-qmin','1','-q:v','1'],
  ['-intra_vlc','1'],['-intra_vlc','1','-q:v','2','-bf','2'],['-bitexact'],['-flags','+bitexact','-bf','2'],['-trellis','0','-mbd','simple'],
  ['-threads','2'],['-threads','7'],['-threads','40'],['-thread_type','frame'],['-threads','4','-thread_type','slice'],
  ['-cpuflags','0'],['-cpuflags','0','-bf','2','-q:v','3'],
  ['-aspect','4:3'],['-aspect','16:9'],['-aspect','2.21'],['-aspect','10:11'],['-aspect','1'],
  ['-r','24000/1001'],['-r','30000/1001'],['-r','50'],['-r','60'],['-frames:v','7'],['-t','0.6'],['-frames:v','0'],
 ];
 let checked=0;
 for(const option of options){
  const threaded=option.includes('-threads')||option.includes('-thread_type');
  const global=option[0]==='-cpuflags'?option.slice(0,2):[],local=option[0]==='-cpuflags'?option.slice(2):option;
  await compare([...global,...yuv,'-c:v','mpeg2video',...local,...(threaded?[]:one)],'out.m2v');checked++;
  if(['-g','-bf','-q:v','-aspect','-cpuflags'].includes(option[0]!)){await compare([...global,...yuv,'-c:v','mpeg1video',...local,...(threaded?[]:one)],'out.m1v');checked++;}
 }
 expect(checked).toBe(62);
},1800000);
it('converts other rawvideo formats to yuv420p like the inserted scaler before encoding',async()=>{
 const cases:readonly (readonly [string,number])[]=[['rgb24',64*48*3],['bgra',64*48*4],['gray',64*48],['yuv444p',64*48*3],['nv12',64*48*3/2],['rgba',64*48*4]];
 for(const [format,bytes] of cases)for(const codec of ['mpeg1video','mpeg2video']){
  await compare(['-f','rawvideo','-pixel_format',format,'-video_size','64x48','-i',raw(format,bytes),'-c:v',codec,'-threads','1'],codec==='mpeg1video'?'out.m1v':'out.m2v');
 }
 await compare(['-f','rawvideo','-pixel_format','rgb24','-video_size','64x48','-i',raw('rgb24',64*48*3),'-c:v','mpeg2video','-pix_fmt','yuv420p','-threads','1'],'explicit.m2v');
 await compare(['-f','rawvideo','-pixel_format','yuv420p','-video_size','64x48','-i',raw('yuv420p',64*48*3/2),'-c:v','mpeg2video','-vf','hflip','-threads','1'],'hflip.m2v');
 await compare(['-f','rawvideo','-pixel_format','yuv420p','-video_size','64x48','-i',raw('yuv420p',64*48*3/2),'-c:v','mpeg1video','-s','32x24','-threads','1'],'scaled.m1v');
},600000);
it('models the automatic slice thread count on the reviewed 16-CPU profile',async()=>{
 // pthread_slice.c: nb_cpus = min(cpus, (height + 15) / 16); thread_count = min(nb_cpus + 1, 16) when nb_cpus > 1.
 for(const [width,height] of [[176,144],[352,288],[64,16],[64,32],[96,240]] as const){
  const cpus=Math.min(16,Math.floor((height+15)/16)),threads=cpus>1?Math.min(cpus+1,16):1;
  await compare(['-f','lavfi','-i',`testsrc=size=${width}x${height}:rate=25`,'-frames:v','10','-c:v','mpeg2video','-bf','1'],'auto.m2v',{nativeExtra:['-threads',String(threads)]});
  await compare(['-f','lavfi','-i',`testsrc=size=${width}x${height}:rate=25`,'-frames:v','10','-c:v','mpeg1video','-threads','auto'],'auto.m1v',{nativeExtra:['-threads',String(threads)]});
 }
},600000);
it('fails like Native for options the encoders and raw muxers reject',async()=>{
 const src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','3'];
 await fails([...src,'-c:v','mpeg2video','-bf','-1'],'out.m2v',/max b frames must be 0 or positive/,234);
 await fails([...src,'-c:v','mpeg2video','-flags','+mv4'],'out.m2v',/4MV not supported by codec/,234);
 await fails([...src,'-c:v','mpeg1video','-flags','+qpel'],'out.m1v',/qpel not supported by codec/,234);
 await fails([...src,'-c:v','mpeg1video','-flags','+ildct'],'out.m1v',/interlacing not supported by codec/,234);
 await fails([...src,'-c:v','mpeg2video','-flags','+cgop'],'out.m2v',/closed gop with scene change detection/,176);
 await fails([...src,'-c:v','mpeg2video','-qmin','5','-qmax','3'],'out.m2v',/qmin and or qmax are invalid/,234);
 await fails([...src,'-c:v','mpeg2video','-qmin','0'],'out.m2v',/qmin and or qmax are invalid/,234);
 await fails([...src,'-c:v','mpeg2video','-non_linear_quant','1'],'out.m2v',/non linear quant only supports qmax <= 28 currently/,176);
 await fails([...src,'-c:v','mpeg2video'],'out.m1v',/mpeg1video muxer supports only codec mpeg1video for type video/,234);
 await fails([...src,'-c:v','mpeg1video'],'out.m2v',/mpeg2video muxer supports only codec mpeg2video for type video/,234);
 const yuv=fixture('testsrc2',64,48,4);
 await fails([...yuv.slice(0,-4),'-framerate','15',...yuv.slice(-2),'-c:v','mpeg1video'],'out.m1v',/MPEG-1\/2 does not support 15\/1 fps/,234);
 await fails([...yuv.slice(0,-4),'-framerate','12',...yuv.slice(-2),'-c:v','mpeg1video'],'out.m1v',/MPEG-1\/2 does not support 12\/1 fps/,234);
 await fails([...yuv.slice(0,-4),'-framerate','10',...yuv.slice(-2),'-c:v','mpeg1video'],'out.m1v',/MPEG-1\/2 does not support 10\/1 fps/,234);
 await fails([...yuv.slice(0,-4),'-framerate','5',...yuv.slice(-2),'-c:v','mpeg1video','-f','mpegts'],'out.ts',/MPEG-1\/2 does not support 5\/1 fps/,234);
},300000);
it('writes the program stream muxers and refuses the encoder features that are not ported, before any output',async()=>{
 const src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','3'],yuv=fixture('testsrc2',64,48,4);
 // The program stream muxers are ported now (tests/differential/mpegps-muxer.test.ts); these are byte-exact.
 await compare([...src,...one],'out.mpg');
 await compare([...src,'-c:v','mpeg1video','-f','mpeg',...one],'out.bin');
 await compare([...src,'-c:v','mpeg2video','-f','vob',...one],'out.vob');
 await compare([...src,'-c:v','mpeg2video','-f','dvd',...one],'out.dvd');
 await refused([...src,'-c:v','mpeg2video','-trellis','1'],'out.m2v',/Trellis quantization/);
 await refused([...src,'-c:v','mpeg2video','-mbd','rd'],'out.m2v',/Macroblock decisions other than simple/);
 await refused([...src,'-c:v','mpeg2video','-mbd','bits'],'out.m2v',/Macroblock decisions other than simple/);
 await refused([...src,'-c:v','mpeg2video','-flags','+ildct'],'out.m2v',/Interlaced \(field\) MPEG-2 encoding/);
 await refused([...src,'-c:v','mpeg2video','-flags','+ilme'],'out.m2v',/Interlaced \(field\) MPEG-2 encoding/);
 await refused([...src,'-c:v','mpeg2video','-pix_fmt','yuv422p'],'out.m2v',/-pix_fmt yuv422p is not implemented/);
 await refused([...src,'-c:v','mpeg1video','-pix_fmt','yuv422p'],'out.m1v',/-pix_fmt yuv422p is not implemented/);
 await refused([...src,'-c:v','mpeg2video','-profile:v','0'],'out.m2v',/-profile:v is not implemented/);
 await refused([...src,'-c:v','mpeg2video','-alternate_scan','1'],'out.m2v',/alternate scan/);
 await refused([...src,'-c:v','mpeg2video','-non_linear_quant','1','-qmax','28'],'out.m2v',/non-linear quantizer/);
 await refused([...src,'-c:v','mpeg2video','-maxrate','1M','-bufsize','1M'],'out.m2v',/-maxrate is not implemented/);
 await refused([...src,'-c:v','mpeg2video','-sc_threshold','1000000000'],'out.m2v',/-sc_threshold is not implemented/);
 await refused([...src,'-c:v','mpeg2video','-pass','1'],'out.m2v',/-pass is not implemented/);
 await refused([...src,'-c:v','mpeg2video','-flags','+pass1'],'out.m2v',/Two-pass MPEG-1\/2 encoding/);
 await refused([...src,'-c:v','mpeg2video','-flags','+gray'],'out.m2v',/Only the bitexact codec flag/);
 await refused([...src,'-c:v','mpeg2video','-qmax','40'],'out.m2v',/-qmax above 31/);
 await refused([...src,'-c:v','mpeg2video'],'out.mkv',/Matroska output requires -bitexact/);
 await refused([...src,'-c:v','mpeg2video'],'out.mp4',/raw mpeg1video\/mpeg2video muxers/);
 await refused([...src,'-c:v','mpeg2video'],'out.m2ts',/M2TS output/);
 await refused([...src,'-c:v','mpeg2video','-r','7'],'out.m2v',/Unsupported output option for video source graphs: -r/);
 await refused([...yuv,'-c:v','mpeg2video','-r','7'],'out.m2v',/7\/1 fps is not a rate the mpeg2video encoder lists/);
 await refused([...yuv.slice(0,-4),'-framerate','20',...yuv.slice(-2),'-c:v','mpeg1video'],'out.m1v',/20\/1 fps is not a rate/);
 await refused(['-f','rawvideo','-pixel_format','yuv422p','-video_size','64x48','-i',raw('yuv422p',64*48*2),'-c:v','mpeg2video'],'out.m2v',/would encode yuv422p input as yuv422p/);
 await refused(['-f','rawvideo','-pixel_format','yuvj420p','-video_size','64x48','-i',raw('yuvj420p',64*48*3/2*2),'-c:v','mpeg1video'],'out.m1v',/full-range yuvj420p input/);
 const x86=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget});
 const result=await x86.exec(['-y',...src,'-c:v','mpeg2video','-threads','1','/x86.m2v']);
 expect(result.exitCode).toBe(1);expect(String((result.diagnostics.at(-1) as {message?:string}).message)).toMatch(/linux-x64 profile is not implemented/);
 expect(existsSync(join(root,'x86.m2v'))).toBe(false);
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i','mandelbrot=size=96x64:rate=25','-frames:v','20','-pix_fmt','yuv420p','-f','rawvideo',join(cli,'in.yuv')]);expect(made.status).toBe(0);
 const commands:readonly (readonly string[])[]=[
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-c:v','mpeg2video','-q:v','4','-threads','1','out.m2v'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-bf','2','-threads','1','out.m1v'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','96x64','-i','in.yuv','-threads','2','out.ts'],
  ['-f','lavfi','-i','testsrc=size=96x64:rate=25','-frames:v','10','-c:v','mpeg2video','-bitexact','-threads','1','out.mkv'],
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
