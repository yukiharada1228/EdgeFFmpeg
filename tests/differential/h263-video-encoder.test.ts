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
const root=mkdtempSync(join(tmpdir(),'edge-h263-encoder-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<23,maxWriteBytes:1<<23});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const inputs=new Set<string>();
/**
 * A yuv420p fixture rendered by the pinned Native lavfi graph (mandelbrot zooms, life, testsrc2, cellauto and scrolling crops
 * move in ways the ported sources do not), so vectors up to and beyond the +-16 pixel H.263 range, half-pel refinement,
 * skips, intra macroblocks in P pictures and escape-coded coefficients all occur. `blocks` is a scrolling pattern of flat
 * 8x8 blocks at 0, 2, 128, 253 and 255 with LCG noise blocks, whose intra DCs hit the 1..254 clamp and the 128 -> 0xff code.
 */
function fixture(source:string,width:number,height:number,frames:number,rate='25'):string[]{
 const name=`in-${source.replace(/[^a-z0-9]/gi,'_')}-${width}x${height}-${frames}.yuv`;
 if(!inputs.has(name)&&source==='blocks'){
  const cw=width>>1,ch=height>>1,bytes=width*height+2*cw*ch,levels=[0,2,128,253,255,-1],data=new Uint8Array(bytes*frames);let seed=width;
  for(let f=0;f<frames;f++)for(let i=0;i<bytes;i++){
   const luma=i<width*height,plane=luma?i:(i-width*height)%(cw*ch),stride=luma?width:cw,x=plane%stride+(luma?3*f:f),y=Math.floor(plane/stride)+(luma?f:f>>1);
   const level=levels[((x>>3)*7+(y>>3)*3)%levels.length]!;seed=(Math.imul(seed,1664525)+1013904223)>>>0;
   data[f*bytes+i]=level<0?seed>>>24:level;
  }
  writeFileSync(join(root,name),data);inputs.add(name);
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
/** The framemd5 listing Native's h263 decoder gives for a raw H.263 file (-f h263: the probe rejects some valid streams). */
function decodedFramemd5(file:string):string{
 const run=spawnSync(native,['-v','error','-nostdin','-f','h263','-i',file,'-f','framemd5','-'],{encoding:'utf8',timeout:120000});
 expect(run.status,run.stderr).toBe(0);return run.stdout;
}
/**
 * Runs the command through the pinned Native ffmpeg and the port with the same output name; the exit status, the written
 * file set and every byte must match. `framemd5` also decodes both outputs with Native and compares the frame listings.
 */
async function compare(args:readonly string[],output:string,options:{readonly label?:string;readonly framemd5?:boolean}={}):Promise<number>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=options.label??`${args.join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...args.map(resolvePort),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 if(run.status!==0){expect(listing(portDirectory),label).toEqual([]);return run.status??-1;}
 const nativeFiles=listing(nativeDirectory),portFiles=listing(portDirectory);
 expect(portFiles,label).toEqual(nativeFiles);
 for(const file of nativeFiles)expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
 expect([...result.outputs].map(path=>path.slice(`/port/${id}/`.length)).sort(),label).toEqual(nativeFiles);
 if(options.framemd5){
  const listing=decodedFramemd5(join(portDirectory,output));
  expect(listing.split('\n').filter(line=>line&&!line.startsWith('#')).length,label).toBeGreaterThan(0);
  expect(listing,label).toBe(decodedFramemd5(join(nativeDirectory,output)));
 }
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
const h263=['-c:v','h263'];
it('encodes the ported lavfi video sources at the five picture sizes in fixed-quantizer and rate-controlled modes',async()=>{
 const sources=['testsrc=size=128x96:rate=25','testsrc=size=176x144:rate=30000/1001','rgbtestsrc=size=352x288:rate=50','smptebars=size=704x576:rate=24','color=c=0x3080c0:size=1408x1152:rate=25','pal75bars=size=176x144:rate=60000/1001'];
 const modes:readonly (readonly string[])[]=[['-q:v','4'],[],['-g','5','-q:v','2']];
 let checked=0;
 for(const source of sources)for(const mode of modes){await compare(['-f','lavfi','-i',source,'-frames:v',source.includes('1408')?'4':'12',...h263,...mode],'out.h263',{framemd5:checked%3===0});checked++;}
 expect(checked).toBe(18);
},900000);
it('encodes moving rawvideo pictures with long vectors, skips, intra macroblocks in P pictures, DC clamps and escapes',async()=>{
 const cases:readonly (readonly [string,number,number,number,readonly string[]])[]=[
  ['mandelbrot',176,144,60,[]],['mandelbrot',352,288,40,['-g','15']],['mandelbrot',128,96,40,['-q:v','3']],
  ['life',352,288,40,[]],['life',176,144,30,['-q:v','2']],['life',128,96,40,['-q:v','31']],
  ['testsrc2',176,144,30,['-q:v','5']],['testsrc2',704,576,8,[]],['mandelbrot',1408,1152,4,['-q:v','6']],
  ['cellauto',128,96,60,['-q:v','31','-g','5']],
  ["testsrc2=size=640x480:rate=25,crop=176:144:x='t*300':y='t*100'",176,144,30,[]],["testsrc2=size=1280x720:rate=25,crop=176:144:x='t*1500':y='t*500'",176,144,20,['-q:v','3']],
  ["mandelbrot=size=800x600:rate=25,crop=352:288:x='t*250':y='t*90'",352,288,20,['-q:v','4']],
  ['cellauto=size=176x144:rate=25,noise=alls=80:allf=t',176,144,12,['-q:v','1','-qmin','1']],['cellauto=size=176x144:rate=25,noise=alls=80:allf=t',176,144,12,['-b:v','64k']],
  ["color=c=white:size=176x144:rate=25,drawbox=x='mod(t*200,150)':y=20:w=20:h=90:c=black:t=fill",176,144,20,['-q:v','1','-qmin','1']],
  ['blocks',176,144,12,['-q:v','2']],['blocks',128,96,12,[]],['blocks',352,288,6,['-q:v','1','-qmin','1','-g','3']],
  ['mandelbrot',128,96,90,['-b:v','32k']],['mandelbrot',176,144,90,['-b:v','2M']],['life',176,144,60,['-g','0']],['life',176,144,60,['-g','1']],
 ];
 let checked=0;
 for(const [source,width,height,frames,options] of cases){await compare([...fixture(source,width,height,frames),...h263,...options],'out.h263',{framemd5:checked%4===0});checked++;}
 expect(checked).toBe(23);
},1800000);
it('writes the raw h263, MOV, 3GP and 3G2 muxers with Native defaults, tags, timestamps and aspect ratios',async()=>{
 const yuv=fixture('mandelbrot',176,144,30);
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...yuv],'default.h263'],[[...yuv,...h263,'-f','h263'],'forced.bin'],[[...yuv,'-f','h263','-bitexact'],'bitexact.h263'],[[...yuv,'-aspect','16:9'],'aspect.h263'],
  [[...yuv],'out.3gp'],[[...yuv,'-bitexact'],'bitexact.3gp'],[[...yuv,'-q:v','5','-aspect','4:3'],'aspect.3gp'],[[...yuv,'-f','3gp','-fflags','+bitexact'],'forced.bin'],
  [[...yuv],'out.3g2'],[[...yuv,'-bitexact','-aspect','16:9'],'aspect.3g2'],
  [[...yuv,...h263],'out.mov'],[[...yuv,...h263,'-bitexact'],'bitexact.mov'],[[...yuv,...h263,'-aspect','16:9'],'aspect.mov'],[[...yuv,...h263,'-flags','+bitexact','-f','mov'],'forced.bin'],
  [['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','20'],'lavfi.3gp'],[['-f','lavfi','-i','smptebars=size=352x288:rate=25','-frames:v','10',...h263],'lavfi.mov'],
  [['-f','lavfi','-i','testsrc=size=176x144:rate=30000/1001','-frames:v','20'],'ntsc.3gp'],[['-f','lavfi','-i','testsrc=size=128x96:rate=30000/1001','-frames:v','20','-bitexact',...h263],'ntsc.mov'],
  [['-f','lavfi','-i','testsrc=size=176x144:rate=25:sar=12/11','-frames:v','5'],'sar.3gp'],[['-f','lavfi','-i','testsrc=size=176x144:rate=25:sar=12/11','-frames:v','5',...h263],'sar.mov'],
 ];
 for(const [args,output] of cases)await compare(args,output,{framemd5:output.endsWith('.h263')});
 expect(cases.length).toBe(20);
},900000);
it('follows the GOP, bit rate, quantizer, no-op flag and thread, DSP, aspect and frame rate options',async()=>{
 const yuv=fixture('mandelbrot',176,144,36);
 const options:readonly (readonly string[])[]=[
  ['-g','5'],['-g','2'],['-g','600'],['-g','700'],['-bf','0'],
  ['-b:v','100k'],['-b:v','3000k'],['-b:v','300M'],['-b','1M'],['-b:v:0','500k'],['-q:v','4','-b:v','1M'],
  ['-q:v','2.6'],['-q:v','0.5','-qmin','1'],['-q:v','40'],['-qscale:v','7'],['-q','8'],['-qmin','6','-qmax','12'],['-qmin','1','-q:v','1'],['-q:v','-1'],
  ['-flags','+aic'],['-flags','+global_header'],['-bitexact'],['-flags','+bitexact'],['-trellis','0','-mbd','simple','-obmc','0','-mb_info','0'],
  ['-threads','2'],['-threads','7'],['-thread_type','frame'],['-threads','4','-thread_type','slice'],
  ['-cpuflags','0'],['-cpuflags','0','-q:v','3'],
  ['-aspect','4:3'],['-aspect','300:7'],
  ['-r','24000/1001'],['-r','30000/1001'],['-r','50'],['-r','7'],['-r','1000'],['-r','90000/1001'],['-frames:v','7'],['-t','0.6'],['-frames:v','0'],
 ];
 let checked=0;
 for(const option of options){
  const global=option[0]==='-cpuflags'?option.slice(0,2):[],local=option[0]==='-cpuflags'?option.slice(2):option;
  await compare([...global,...yuv,...h263,...local],'out.h263');checked++;
 }
 expect(checked).toBe(41);
},1800000);
it('encodes -flags +qscale without a usable -q:v at the fixed quality 0 (qscale qmin) like ff_mpv_encode_init',async()=>{
 const yuv=fixture('mandelbrot',176,144,20),src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','12'];
 const cases:readonly (readonly [readonly string[],string])[]=[
  [[...yuv,'-flags','+qscale'],'out.h263'],[[...yuv,'-flags','+qscale','-b:v','50k'],'rate.h263'],[[...yuv,'-flags','+qscale','-q:v','-1'],'neg.h263'],
  [[...yuv,'-flags','+qscale','-qmin','5'],'qmin.h263'],[[...yuv,'-flags','+qscale','-qmin','1'],'qmin1.h263'],[[...yuv,'-flags','+qscale','-q:v','5'],'q5.h263'],
  [[...yuv,'-flags','+qscale+bitexact','-g','4'],'gop.h263'],[[...src,'-flags','+qscale'],'lavfi.3gp'],[[...yuv,...h263,'-flags','+qscale'],'out.mov'],
 ];
 for(const [args,output] of cases)await compare(args,output,{framemd5:output.endsWith('.h263')});
 expect(cases.length).toBe(9);
},900000);
it('converts other rawvideo formats and scales to a standard size like the inserted scaler before encoding',async()=>{
 const cases:readonly (readonly [string,number])[]=[['rgb24',128*96*3],['bgra',128*96*4],['gray',128*96],['yuv444p',128*96*3],['nv12',128*96*3/2],['yuv422p',128*96*2]];
 for(const [format,bytes] of cases)await compare(['-f','rawvideo','-pixel_format',format,'-video_size','128x96','-i',raw(format,bytes),...h263],'out.h263');
 await compare(['-f','rawvideo','-pixel_format','rgb24','-video_size','128x96','-i',raw('rgb24',128*96*3),'-pix_fmt','yuv420p'],'explicit.3gp');
 await compare(['-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i',raw('yuv420p',176*144*3/2),'-vf','hflip'],'hflip.h263');
 await compare(['-f','rawvideo','-pixel_format','yuv420p','-video_size','64x48','-i',raw('yuv420p',64*48*3/2),'-s','128x96'],'scaled.h263');
 await compare(['-f','rawvideo','-pixel_format','yuv420p','-video_size','320x240','-i',raw('yuv420p',320*240*3/2),'-s','qcif'],'qcif.h263');
},600000);
it('fails like Native for sizes, options and muxers the encoder and muxers reject',async()=>{
 const src=(size='176x144')=>['-f','lavfi','-i',`testsrc=size=${size}:rate=25`,'-frames:v','3'];
 await fails([...src('100x100'),...h263],'out.h263',/The specified picture size of 100x100 is not valid for the H.263 codec\.\nValid sizes are 128x96, 176x144, 352x288, 704x576, and 1408x1152\. Try H\.263\+\./,234);
 await fails([...src('320x240')],'out.3gp',/picture size of 320x240 is not valid for the H\.263 codec/,234);
 await fails([...src('64x48'),...h263],'out.mov',/picture size of 64x48 is not valid/,234);
 await fails([...src('130x98'),...h263],'out.h263',/width and height must be a multiple of 4/,234);
 await fails([...fixture('testsrc2',2052,1152,1),...h263],'out.h263',/H\.263 does not support resolutions above 2048x1152/,234);
 await fails([...fixture('testsrc2',2048,1156,1),...h263],'out.h263',/H\.263 does not support resolutions above 2048x1152/,234);
 await fails([...src(),...h263,'-bf','2'],'out.h263',/B-frames not supported by codec/,234);
 await fails([...src(),'-bf','20'],'out.3gp',/B-frames not supported by codec/,234);
 await fails([...src(),...h263,'-bf','-1'],'out.h263',/max b frames must be 0 or positive/,234);
 await fails([...src(),...h263,'-flags','+qpel'],'out.h263',/qpel not supported by codec/,234);
 await fails([...src('130x98'),...h263,'-flags','+qpel'],'out.h263',/qpel not supported by codec/,234);
 await fails([...src(),...h263,'-obmc','1','-mbd','rd'],'out.h263',/OBMC is only supported with simple mb decision/,234);
 await fails([...src(),...h263,'-flags','+ildct'],'out.h263',/interlacing not supported by codec/,234);
 await fails([...src('100x100'),...h263,'-flags','+ilme'],'out.h263',/interlacing not supported by codec/,234);
 await fails([...src('130x98'),...h263,'-flags','+ilme'],'out.h263',/width and height must be a multiple of 4/,234);
 await fails([...src(),...h263,'-flags','+cgop'],'out.h263',/closed gop with scene change detection/,176);
 await fails([...src(),...h263,'-flags','+low_delay'],'out.h263',/low delay forcing is only available for mpeg2/,234);
 await fails([...src(),...h263,'-qmin','5','-qmax','3'],'out.h263',/qmin and or qmax are invalid/,234);
 await fails([...src('100x100'),...h263,'-qmin','0'],'out.h263',/qmin and or qmax are invalid/,234);
 await fails([...src(),...h263],'out.mp4',/Could not find tag for codec h263 in stream #0, codec not currently supported in container/,234);
 await fails([...src(),...h263],'out.m4v',/Could not find tag for codec h263/,234);
 await fails([...src(),...h263,'-f','psp'],'out.bin',/Could not find tag for codec h263/,234);
 await fails([...src('100x100'),...h263],'out.mp4',/picture size of 100x100 is not valid/,234);
 await fails([...src(),...h263,'-f','m4v'],'out.m4v',/m4v muxer supports only codec mpeg4 for type video/,234);
 await fails([...src(),...h263],'out.m1v',/mpeg1video muxer supports only codec mpeg1video for type video/,234);
 await fails([...src(),...h263],'out.m2v',/mpeg2video muxer supports only codec mpeg2video for type video/,234);
 await fails([...src(),'-c:v','mpeg4','-f','h263'],'out.bin',/h263 muxer supports only codec h263 for type video/,234);
 await fails([...src(),'-c:v','mpeg4'],'out.h263',/h263 muxer supports only codec h263 for type video/,234);
 await fails([...src(),'-c:v','mpeg2video'],'out.h263',/h263 muxer supports only codec h263 for type video/,234);
},300000);
it('refuses the encoder features, codecs and outputs that are not ported, before any output',async()=>{
 const src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','3'];
 await refused([...src,...h263,'-obmc','1'],'out.h263',/overlapped block motion compensation/);
 await refused([...src,...h263,'-mb_info','500'],'out.h263',/macroblock info side data/);
 await refused([...src,...h263,'-flags','+mv4'],'out.h263',/four-vector/);
 await refused([...src,...h263,'-flags','+loop'],'out.h263',/Only the bitexact, aic \(no effect on h263\) and global_header codec flags/);
 await refused([...src,...h263,'-flags','+gray'],'out.h263',/Only the bitexact, aic/);
 await refused([...src,...h263,'-flags','+pass1'],'out.h263',/Two-pass H\.263 encoding/);
 await refused([...src,...h263,'-pass','1'],'out.h263',/-pass is not implemented/);
 await refused([...src,...h263,'-trellis','1'],'out.h263',/Trellis quantization/);
 await refused([...src,...h263,'-mbd','rd'],'out.h263',/Macroblock decisions other than simple/);
 await refused([...src,...h263,'-qmax','40'],'out.h263',/-qmax above 31/);
 await refused([...src,...h263,'-ps','200'],'out.h263',/-ps is not implemented/);
 await refused([...src,...h263,'-maxrate','1M','-bufsize','1M'],'out.h263',/-maxrate is not implemented/);
 await refused([...src,...h263,'-pix_fmt','yuv422p'],'out.h263',/-pix_fmt yuv422p is not implemented/);
 await refused([...src,...h263,'-movflags','+faststart'],'out.mov',/-movflags is not implemented/);
 await refused([...src,...h263],'out.mkv',/H\.263 video output is implemented for/);
 await refused([...src,...h263],'out.avi',/H\.263 video output is implemented for/);
 await refused([...src,...h263],'out.ts',/H\.263 video output is implemented for/);
 await refused([...src,...h263,'-f','framemd5'],'out.md5',/H\.263 video output is implemented for/);
 await refused([...src,'-c:v','h263p'],'out.mkv',/h263p encoder \(H\.263\+\) is not implemented/);
 await refused([...src,'-c:v','flv'],'out.mkv',/FLV1 \(Sorenson H\.263\) video output is implemented for the flv muxer/);
 await refused(['-f','rawvideo','-pixel_format','yuvj420p','-video_size','128x96','-i',raw('yuvj420p',128*96*3/2)],'out.h263',/full-range yuvj420p input/);
 const x86=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget});
 const result=await x86.exec(['-y',...src,...h263,'/x86.h263']);
 expect(result.exitCode).toBe(1);expect(String((result.diagnostics.at(-1) as {message?:string}).message)).toMatch(/linux-x64 profile is not implemented/);
 expect(existsSync(join(root,'x86.h263'))).toBe(false);
},300000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i','mandelbrot=size=176x144:rate=25','-frames:v','20','-pix_fmt','yuv420p','-f','rawvideo',join(cli,'in.yuv')]);expect(made.status).toBe(0);
 const commands:readonly (readonly string[])[]=[
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i','in.yuv','-c:v','h263','-q:v','4','out.h263'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i','in.yuv','out.h263'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i','in.yuv','-b:v','64k','out.3gp'],
  ['-f','lavfi','-i','testsrc=size=128x96:rate=25','-frames:v','10','-bitexact','-c:v','h263','out.mov'],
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
 const failed=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--','-y','-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i','/in.yuv','-s','160x120','/bad.h263'],{encoding:'utf8',timeout:120000});
 const nativeFailed=spawnSync(native,['-v','error','-y','-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i',join(cli,'in.yuv'),'-s','160x120',join(cli,'native-bad.h263')],{encoding:'utf8'});
 expect(failed.status).toBe(nativeFailed.status);expect(failed.stderr).toMatch(/picture size of 160x120 is not valid for the H\.263 codec/);
 expect(existsSync(join(cli,'bad.h263'))).toBe(false);
},300000);
