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
const root=mkdtempSync(join(tmpdir(),'edge-h263-flv-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<23,maxWriteBytes:1<<23});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const inputs=new Set<string>();
/** A file the pinned Native ffmpeg writes from a lavfi graph (the reference encoders' output is the decoder corpus). */
function made(name:string,args:readonly string[]):string{
 if(!inputs.has(name)){
  const run=spawnSync(native,['-v','error','-nostdin','-y',...args,join(root,name)],{encoding:'utf8',timeout:120000});
  expect(run.status,`${name} ${run.stderr}`).toBe(0);inputs.add(name);
 }
 return name;
}
const lavfi=(graph:string,frames:number)=>['-f','lavfi','-i',graph,'-frames:v',String(frames)];
/** A yuv420p rawvideo fixture rendered by Native lavfi (moving content for vectors, skips and intra macroblocks). */
function yuv(source:string,width:number,height:number,frames:number,rate='25'):string[]{
 const name=`in-${source.replace(/[^a-z0-9]/gi,'_')}-${width}x${height}-${frames}.yuv`;
 made(name,[...lavfi(source.includes('=')?source:`${source}=size=${width}x${height}:rate=25`,frames),'-pix_fmt','yuv420p','-s',`${width}x${height}`,'-f','rawvideo']);
 return ['-f','rawvideo','-pixel_format','yuv420p','-video_size',`${width}x${height}`,'-framerate',rate,'-i',name];
}
/** Rewrites FLV1 picture types of the given video tags to 2 (droppable inter pictures), as Sorenson encoders write them. */
function droppable(source:string,name:string,tags:readonly number[]):string{
 const bytes=new Uint8Array(readFileSync(join(root,source)));
 let at=new DataView(bytes.buffer).getUint32(5)+4,index=0;
 while(at+11<=bytes.length){
  const type=bytes[at]!&0x1f,size=(bytes[at+1]!<<16)|(bytes[at+2]!<<8)|bytes[at+3]!,body=at+11;
  if(type===9){
   if(tags.includes(index)){
    let bits=0n;for(let i=0;i<8;i++)bits=(bits<<8n)|BigInt(bytes[body+1+i]!);
    const format=Number((bits>>31n)&7n),position=33n+(format===0?16n:format===1?32n:0n),shift=64n-position-2n;
    expect(Number((bits>>shift)&3n)).toBe(1);
    bits=(bits&~(3n<<shift))|(2n<<shift);
    for(let i=7;i>=0;i--){bytes[body+1+i]=Number(bits&255n);bits>>=8n;}
   }
   index++;
  }
  at=body+size+4;
 }
 writeFileSync(join(root,name),bytes);inputs.add(name);
 return name;
}
/** The raw H.263 stream without its first pictures (starting at a P picture: the dummy reference). */
function cut(source:string,name:string,picture:number):string{
 const bytes=readFileSync(join(root,source)),starts:number[]=[];
 for(let p=0;p+2<bytes.length;p++)if(bytes[p]===0&&bytes[p+1]===0&&(bytes[p+2]!&0xfc)===0x80)starts.push(p);
 writeFileSync(join(root,name),bytes.subarray(starts[picture]!));inputs.add(name);
 return name;
}
/** The FLV file without its first video tags (starting at a P picture: the dummy reference), as a cut-off recording. */
function flvCut(source:string,name:string,drop:number):string{
 const bytes=new Uint8Array(readFileSync(join(root,source))),parts:Uint8Array[]=[];
 let at=new DataView(bytes.buffer).getUint32(5)+4,index=0;
 parts.push(bytes.subarray(0,at));
 while(at+11<=bytes.length){
  const type=bytes[at]!&0x1f,size=(bytes[at+1]!<<16)|(bytes[at+2]!<<8)|bytes[at+3]!,end=at+11+size+4;
  if(type!==9||index++>=drop)parts.push(bytes.subarray(at,end));
  at=end;
 }
 writeFileSync(join(root,name),Buffer.concat(parts));inputs.add(name);
 return name;
}
let serial=0;
const resolveNative=(arg:string)=>inputs.has(arg)?join(root,arg):arg,resolvePort=(arg:string)=>inputs.has(arg)?'/'+arg:arg;
/** The framemd5 listing Native gives when decoding one file. */
function nativeFramemd5(file:string):string{
 const run=spawnSync(native,['-v','error','-nostdin','-i',file,'-f','framemd5','-'],{encoding:'utf8',timeout:120000});
 expect(run.status,run.stderr).toBe(0);return run.stdout;
}
/**
 * Runs the command through the pinned Native ffmpeg and the port with the same output name; the exit status, the written
 * file set and every byte must match. `framemd5` also decodes both outputs with Native and compares the listings.
 */
async function compare(args:readonly string[],output:string,options:{readonly label?:string;readonly framemd5?:boolean;readonly global?:readonly string[]}={}):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=options.label??`${args.join(' ')} ${output}`,global=options.global??[];
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...global,...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 expect(run.status,`${label} native ${run.stderr}`).toBe(0);
 const result:ExecResult=await api.exec(['-y',...global,...args.map(resolvePort),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))}`).toBe(0);
 const nativeFiles=listing(nativeDirectory);
 expect(listing(portDirectory),label).toEqual(nativeFiles);
 for(const file of nativeFiles)expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
 expect([...result.outputs].map(path=>path.slice(`/port/${id}/`.length)).sort(),label).toEqual(nativeFiles);
 if(options.framemd5){
  const decoded=nativeFramemd5(join(portDirectory,output));
  expect(decoded.split('\n').filter(line=>line&&!line.startsWith('#')).length,label).toBeGreaterThan(0);
  expect(decoded,label).toBe(nativeFramemd5(join(nativeDirectory,output)));
 }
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
async function refused(args:readonly string[],output:string,message:RegExp,global:readonly string[]=[]):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...global,...args.map(resolveNative),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(0);
 const result=await api.exec(['-y',...global,...args.map(resolvePort),`/port/${id}/${output}`]);
 expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}

// ------------------------------------------------------------------------------------------------ the decoder corpus

const h263Corpus=():string[]=>[
 made('qcif.h263',[...lavfi('testsrc=size=176x144:rate=25',12),'-c:v','h263']),
 made('sqcif-q31.h263',[...lavfi('testsrc2=size=128x96:rate=25',15),'-c:v','h263','-q:v','31']),
 made('cif-q1.h263',[...lavfi('mandelbrot=size=352x288:rate=25',10),'-c:v','h263','-q:v','1','-qmin','1']),
 made('4cif.h263',[...lavfi('testsrc2=size=704x576:rate=25',5),'-c:v','h263']),
 made('16cif.h263',[...lavfi('testsrc2=size=1408x1152:rate=25',3),'-c:v','h263','-q:v','6']),
 made('gob.h263',[...lavfi('mandelbrot=size=176x144:rate=25',20),'-c:v','h263','-ps','200']),
 made('gob-cif.h263',[...lavfi('life=size=352x288:rate=25:mold=10',12),'-c:v','h263','-ps','500','-q:v','3']),
 made('gob-4cif.h263',[...lavfi('testsrc2=size=704x576:rate=25',4),'-c:v','h263','-ps','1000']),
 made('mv4.h263',[...lavfi('mandelbrot=size=176x144:rate=25',20),'-c:v','h263','-flags','+mv4']),
 made('intra.h263',[...lavfi('testsrc2=size=176x144:rate=25',6),'-c:v','h263','-g','1']),
 made('rate.h263',[...lavfi('life=size=128x96:rate=25:mold=10',40),'-c:v','h263','-b:v','32k']),
 made('one.h263',[...lavfi('testsrc=size=128x96:rate=25',1),'-c:v','h263']),
 made('ntsc.h263',[...lavfi("testsrc2=size=1280x720:rate=30000/1001,crop=176:144:x='t*700':y='t*200'",24),'-c:v','h263']),
];
const flvCorpus=():string[]=>[
 made('qvga.flv',[...lavfi('testsrc=size=320x240:rate=25',12),'-c:v','flv']),
 made('qcif.flv',[...lavfi('mandelbrot=size=176x144:rate=25',20),'-c:v','flv']),
 made('cif.flv',[...lavfi('testsrc2=size=352x288:rate=25',10),'-c:v','flv','-q:v','4']),
 made('sqcif.flv',[...lavfi('testsrc2=size=128x96:rate=25',10),'-c:v','flv']),
 made('qqvga.flv',[...lavfi('life=size=160x120:rate=25:mold=10',20),'-c:v','flv']),
 made('small.flv',[...lavfi('testsrc2=size=100x50:rate=25',15),'-c:v','flv']),
 made('odd.flv',[...lavfi('mandelbrot=size=101x51:rate=25',15),'-c:v','flv']),
 made('vga-q1.flv',[...lavfi('testsrc2=size=640x480:rate=25',6),'-c:v','flv','-q:v','1','-qmin','1']),
 made('q31.flv',[...lavfi('mandelbrot=size=320x240:rate=25',15),'-c:v','flv','-q:v','31']),
 made('mv4.flv',[...lavfi('mandelbrot=size=176x144:rate=25',20),'-c:v','flv','-flags','+mv4']),
 made('intra.flv',[...lavfi('testsrc2=size=320x240:rate=25',6),'-c:v','flv','-g','1']),
 made('r30.flv',[...lavfi('testsrc2=size=176x144:rate=30',40),'-c:v','flv']),
 made('ntsc.flv',[...lavfi('testsrc2=size=176x144:rate=30000/1001',40),'-c:v','flv','-b:v','300k']),
 made('r24.flv',[...lavfi('mandelbrot=size=176x144:rate=24',30),'-c:v','flv']),
 made('r12_5.flv',[...lavfi('testsrc2=size=176x144:rate=12.5',20),'-c:v','flv']),
 made('r60.flv',[...lavfi('testsrc2=size=176x144:rate=60',30),'-c:v','flv']),
 made('fast.flv',[...lavfi("testsrc2=size=1280x720:rate=25,crop=320:240:x='t*900':y='t*300'",20),'-c:v','flv']),
];

it('decodes raw H.263 streams Native writes to framemd5 like the pinned h263 decoder (probed and -f h263)',async()=>{
 let checked=0;
 for(const file of h263Corpus()){await compare(['-i',file,'-f','framemd5'],'out.md5');checked++;}
 for(const file of ['qcif.h263','gob.h263','mv4.h263']){await compare(['-f','h263','-i',file,'-f','framemd5'],'out.md5');checked++;}
 expect(checked).toBe(16);
},1800000);
it('decodes raw H.263 to framecrc and rawvideo, with frame limits, decoder and IDCT options and a first P picture',async()=>{
 h263Corpus();
 await compare(['-i','qcif.h263','-f','framecrc'],'out.crc');
 await compare(['-i','gob-cif.h263','-f','rawvideo'],'out.yuv');
 await compare(['-i','mv4.h263'],'out.yuv');
 await compare(['-i','gob.h263','-frames:v','7','-f','framemd5'],'out.md5');
 await compare(['-c:v','h263','-i','qcif.h263','-f','framemd5'],'out.md5');
 await compare(['-idct','simple','-i','cif-q1.h263','-f','framemd5'],'out.md5');
 await compare(['-i','gob.h263','-f','framemd5'],'out.md5',{global:['-cpuflags','0']});
 await compare(['-i','qcif.h263','-f','framemd5','-bitexact'],'out.md5');
 await compare(['-i',cut('qcif.h263','p-first.h263',1),'-f','framemd5'],'out.md5');
 await compare(['-i',cut('rate.h263','p-first2.h263',5),'-f','rawvideo'],'out.yuv');
},1800000);
it('decodes FLV1 streams Native writes at every picture size code, escape range and standard rate',async()=>{
 let checked=0;
 for(const file of flvCorpus()){await compare(['-i',file,'-f','framemd5'],'out.md5');checked++;}
 expect(checked).toBe(17);
},1800000);
it('decodes FLV1 to framecrc and rawvideo, with droppable pictures, audio disabled, -f flv and decoder options',async()=>{
 flvCorpus();
 await compare(['-i','qvga.flv','-f','framecrc'],'out.crc');
 await compare(['-i','odd.flv','-f','rawvideo'],'out.yuv');
 await compare(['-i','ntsc.flv'],'out.yuv');
 await compare(['-f','flv','-i','cif.flv','-f','framemd5'],'out.md5');
 await compare(['-c:v','flv','-i','qcif.flv','-frames:v','9','-f','framemd5'],'out.md5');
 await compare(['-i','mv4.flv','-f','framemd5'],'out.md5',{global:['-cpuflags','0']});
 // ff_h263_decode_frame skips droppable pictures until a reference exists; the others are decoded and never referenced.
 await compare(['-i',droppable('qvga.flv','drop-early.flv',[1,2,5]),'-f','framemd5'],'out.md5');
 await compare(['-i',droppable('r30.flv','drop-late.flv',[3,4,5,20,39]),'-f','framemd5'],'out.md5');
 await compare(['-i',droppable('qcif.flv','drop-raw.flv',[2,7,8]),'-f','rawvideo'],'out.yuv');
 // A first P picture predicts from color_frame's dummy: luma 16 / chroma 128 over the visible size only, the macroblock
 // padding of sizes that are not multiples of 16 keeps the zeroed pool memory.
 await compare(['-i',flvCut('small.flv','p-first-small.flv',1),'-f','framemd5'],'out.md5');
 await compare(['-i',flvCut('odd.flv','p-first-odd.flv',1),'-f','rawvideo'],'out.yuv');
 await compare(['-i',flvCut('qcif.flv','p-first-qcif.flv',2),'-f','framemd5'],'out.md5');
 const av=made('av.flv',['-f','lavfi','-i','testsrc2=size=320x240:rate=25','-f','lavfi','-i','sine=r=22050','-t','1','-c:v','flv','-c:a','adpcm_swf']);
 await compare(['-i',av,'-an','-f','framemd5'],'out.md5');
 await compare(['-i',av,'-map','0:v','-f','framecrc'],'out.crc');
 await compare(['-i',av,'-f','rawvideo'],'out.yuv');
},1800000);

// ------------------------------------------------------------------------------------------------ the encoder

it('encodes lavfi sources to FLV with the default rate control and fixed quantizers like the pinned flv encoder',async()=>{
 const sources=['testsrc=size=320x240:rate=25','testsrc=size=176x144:rate=30000/1001','rgbtestsrc=size=352x288:rate=24','smptebars=size=100x50:rate=25','color=c=0x3080c0:size=640x480:rate=12.5','pal75bars=size=160x120:rate=60000/1001'];
 const modes:readonly (readonly string[])[]=[[],['-q:v','4'],['-g','5','-q:v','2']];
 let checked=0;
 for(const source of sources)for(const mode of modes){await compare([...lavfi(source,10),...mode],'out.flv',{framemd5:checked%3===0});checked++;}
 expect(checked).toBe(18);
},1800000);
it('encodes moving rawvideo pictures with long vectors, skips, intra macroblocks, the 11-bit escapes and odd sizes',async()=>{
 const cases:readonly (readonly [string,number,number,number,readonly string[]])[]=[
  ['mandelbrot',320,240,30,[]],['mandelbrot',176,144,40,['-q:v','3']],['life',352,288,20,['-g','15']],
  ['testsrc2',128,96,20,['-q:v','31']],['testsrc2',101,51,20,[]],['mandelbrot',255,255,8,['-q:v','2']],['testsrc2',256,144,8,[]],
  ["testsrc2=size=1280x720:rate=25,crop=320:240:x='t*900':y='t*300'",320,240,20,[]],["mandelbrot=size=800x600:rate=25,crop=176:144:x='t*250':y='t*90'",176,144,20,['-q:v','4']],
  ['cellauto=size=176x144:rate=25,noise=alls=80:allf=t',176,144,12,['-q:v','1','-qmin','1']],['cellauto=size=176x144:rate=25,noise=alls=80:allf=t',176,144,12,['-b:v','64k']],
  ['mandelbrot',160,120,60,['-b:v','32k']],['mandelbrot',160,120,60,['-b:v','2M']],['life',176,144,30,['-g','1']],['life',176,144,30,['-g','0']],
 ];
 let checked=0;
 for(const [source,width,height,frames,options] of cases){await compare([...yuv(source,width,height,frames),'-c:v','flv',...options],'out.flv',{framemd5:checked%4===0});checked++;}
 expect(checked).toBe(15);
},1800000);
it('follows the muxer, bitexact, GOP, bit rate, quantizer, thread, DSP and frame rate options',async()=>{
 const input=yuv('mandelbrot',176,144,30);
 const options:readonly (readonly string[])[]=[
  ['-f','flv'],['-bitexact'],['-fflags','+bitexact'],['-flags','+bitexact'],['-flags','+aic'],['-flags','+global_header'],
  ['-g','3'],['-g','700'],['-bf','0'],['-b:v','100k'],['-b:v','3M'],['-b','500k'],['-q:v','2.6'],['-qscale:v','7'],['-qmin','6','-qmax','12'],['-q:v','-1'],['-flags','+qscale'],
  ['-threads','4'],['-thread_type','slice'],['-r','30000/1001'],['-r','50'],['-r','7'],['-frames:v','5'],['-t','0.5'],['-aspect','16:9'],
 ];
 let checked=0;
 for(const option of options){await compare([...input,'-c:v','flv',...option],option[0]==='-f'?'out.bin':'out.flv');checked++;}
 await compare([...input],'default.flv',{framemd5:true});
 await compare([...input,'-c:v','flv'],'out.flv',{global:['-cpuflags','0']});
 expect(checked).toBe(25);
},1800000);
it('round-trips the port\'s own FLV1 output through its decoder like Native',async()=>{
 await compare([...lavfi('testsrc=size=320x240:rate=25',12),'-c:v','flv'],'own.flv');
 const id=serial-1,own=`own-${id}.flv`;
 writeFileSync(join(root,own),readFileSync(join(root,'port',String(id),'own.flv')));inputs.add(own);
 await compare(['-i',own,'-f','framemd5'],'out.md5');
},600000);

// ------------------------------------------------------------------------------------------------ failures and refusals

it('fails like Native for the flv encoder open checks',async()=>{
 const src=(size='176x144')=>['-f','lavfi','-i',`testsrc=size=${size}:rate=25`,'-frames:v','2'];
 await fails([...src('65536x16')],'out.flv',/FLV does not support resolutions above 16bit/,234);
 await fails([...src(),'-bf','2'],'out.flv',/B-frames not supported by codec/,234);
 await fails([...src(),'-flags','+qpel'],'out.flv',/qpel not supported by codec/,234);
 await fails([...src(),'-flags','+ildct'],'out.flv',/interlacing not supported by codec/,234);
 await fails([...src(),'-flags','+cgop'],'out.flv',/closed gop with scene change detection/,176);
 await fails([...src(),'-flags','+low_delay'],'out.flv',/low delay forcing is only available for mpeg2/,234);
 await fails([...src(),'-qmin','5','-qmax','3'],'out.flv',/qmin and or qmax are invalid/,234);
},300000);
it('refuses unported encoder features, decoder inputs and routes before any output',async()=>{
 const src=['-f','lavfi','-i','testsrc=size=176x144:rate=25','-frames:v','3'];
 await refused([...src,'-flags','+mv4'],'out.flv',/FLV1 four-vector macroblocks/);
 await refused([...src,'-trellis','1'],'out.flv',/Trellis quantization/);
 await refused([...src,'-mbd','rd'],'out.flv',/Macroblock decisions other than simple/);
 await refused([...src,'-flvflags','no_metadata'],'out.flv',/-flvflags is not implemented for FLV1 video outputs/);
 await refused([...src,'-c:v','flv'],'out.mkv',/FLV1 \(Sorenson H\.263\) video output is implemented for the flv muxer/);
 await refused([...src,'-c:v','flv'],'out.avi',/FLV1 \(Sorenson H\.263\) video output is implemented for the flv muxer/);
 await refused([...src,'-pix_fmt','yuv422p'],'out.flv',/-pix_fmt yuv422p is not implemented/);
 flvCorpus();
 await refused(['-i','qvga.flv','-c','copy','-f','framemd5'],'out.md5',/Stream copy and remuxing of FLV1/);
 await refused(['-i','qvga.flv','-c','copy'],'copy.flv',/Stream copy and remuxing of FLV1/);
 const av=made('av.flv',['-f','lavfi','-i','testsrc2=size=320x240:rate=25','-f','lavfi','-i','sine=r=22050','-t','1','-c:v','flv','-c:a','adpcm_swf']);
 await refused(['-i',av,'-f','framemd5'],'out.md5',/accompanied by other streams/);
 await refused(['-i',made('r33.flv',[...lavfi('testsrc2=size=176x144:rate=33.3',20),'-c:v','flv']),'-f','framemd5'],'out.md5',/constant-rate streams of at least 4 frames/);
 await refused(['-i',made('few.flv',[...lavfi('testsrc2=size=176x144:rate=25',2),'-c:v','flv']),'-f','framemd5'],'out.md5',/constant-rate streams of at least 4 frames/);
 await refused(['-i','qvga.flv','-vf','hflip','-f','framemd5'],'out.md5',/-vf on decoded FLV1 video input is not implemented/);
 await refused(['-i','qvga.flv','-pix_fmt','rgb24','-f','framemd5'],'out.md5',/Converting decoded FLV1 video to rgb24 is not implemented/);
 const plus=made('plus.h263',[...lavfi('testsrc2=size=176x144:rate=25',3),'-c:v','h263p','-f','rawvideo']);
 await refused(['-f','h263','-i',plus,'-f','framemd5'],'out.md5',/H\.263\+ \(H\.263-1998 PLUSPTYPE\) pictures are not supported/);
 await refused(['-f','h263','-i',made('obmc.h263',[...lavfi('testsrc2=size=176x144:rate=25',3),'-c:v','h263','-obmc','1']),'-f','framemd5'],'out.md5',/Annex F/);
 h263Corpus();
 await refused(['-i','qcif.h263','-pix_fmt','rgb24','-f','framemd5'],'out.md5',/Converting decoded Raw H\.263 video to rgb24 is not implemented/);
 await refused(['-i','qcif.h263','-c','copy','-f','framemd5'],'out.md5',/Stream copy of Raw H\.263 video input is not implemented/);
 await refused(['-f','h263','-i','qcif.h263','-c:v','mpeg4'],'out.avi',/Raw H\.263 video input is implemented for rawvideo, framecrc, framemd5 outputs only/);
 const x86=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget});
 const encoded=await x86.exec(['-y',...src,'/x86.flv']);
 expect(encoded.exitCode).toBe(1);expect(String((encoded.diagnostics.at(-1) as {message?:string}).message)).toMatch(/flv encoder on the linux-x64 profile is not implemented/);
 const decoded=await x86.exec(['-y','-i','/qcif.h263','-f','framemd5','/x86.md5']);
 expect(decoded.exitCode).toBe(1);expect(String((decoded.diagnostics.at(-1) as {message?:string}).message)).toMatch(/linux-x64 profile is not implemented/);
 expect(existsSync(join(root,'x86.flv'))||existsSync(join(root,'x86.md5'))).toBe(false);
},600000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const reference=(args:readonly string[],name:string)=>{const run=spawnSync(native,['-v','error','-y',...args,join(cli,name)]);expect(run.status).toBe(0);};
 reference([...lavfi('mandelbrot=size=176x144:rate=25',20),'-pix_fmt','yuv420p','-f','rawvideo'],'in.yuv');
 reference([...lavfi('testsrc2=size=176x144:rate=25',10),'-c:v','h263'],'in.h263');
 reference([...lavfi('testsrc2=size=320x240:rate=25',10),'-c:v','flv'],'in.flv');
 const commands:readonly (readonly string[])[]=[
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i','in.yuv','-c:v','flv','-q:v','4','out.flv'],
  ['-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i','in.yuv','out.flv'],
  ['-f','lavfi','-i','testsrc=size=320x240:rate=25','-frames:v','10','-bitexact','out.flv'],
  ['-i','in.h263','-f','framemd5','out.md5'],
  ['-i','in.flv','-f','framecrc','out.crc'],
 ];
 const local=(arg:string)=>['in.yuv','in.h263','in.flv'].includes(arg);
 let index=0;
 for(const command of commands){
  const name=command.at(-1)!,id=index++,nativeName=`native-${id}-${name}`,edgeName=`edge-${id}-${name}`;
  const run=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>local(arg)?join(cli,arg):arg),join(cli,nativeName)]);
  expect(run.status).toBe(0);
  const edge=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>local(arg)?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(edge.status,edge.stderr+edge.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
 const failed=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y','-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i','/in.yuv','-c:v','flv','-qmin','9','-qmax','3','/bad.flv'],{encoding:'utf8',timeout:120000});
 const nativeFailed=spawnSync(native,['-v','error','-y','-f','rawvideo','-pixel_format','yuv420p','-video_size','176x144','-i',join(cli,'in.yuv'),'-c:v','flv','-qmin','9','-qmax','3',join(cli,'native-bad.flv')],{encoding:'utf8'});
 expect(failed.status).toBe(nativeFailed.status);expect(failed.stderr).toMatch(/qmin and or qmax are invalid/);
 expect(existsSync(join(cli,'bad.flv'))).toBe(false);
},300000);
