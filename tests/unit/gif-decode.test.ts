import {describe,expect,it} from 'vitest';
import {createGifDecoder,GifDecodeError,GifLzwDecoder,GifResourceError} from '@edge-ffmpeg/avcodec';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {GifParser,probeGifData,readGifHeader} from '@edge-ffmpeg/containers';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {createMediaBackend,gifDemuxPackets,guessGifFrameRate,probeGifStreamInfo} from '@edge-ffmpeg/avformat';
import type {GifDemuxerOptions} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';
import {buildGif,indexPattern} from '../helpers/gif-fixtures.js';
import {gifPalette,handCraftedGifs} from '../helpers/gif-cases.js';
const reader=(data:Uint8Array):ReadHandle=>({size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,777));}});
const options=(format:'gif'|'gif_pipe'='gif'):GifDemuxerOptions=>({format,defaultDelay:10,ignoreLoop:true,frameRate:{num:25n,den:1n},numericProfile:'darwin-arm64',maxPacketBytes:1<<20,maxReadBytes:4096});
const packet=(data:Uint8Array,pts=0n):MediaPacket=>({streamIndex:0,data,pts,dts:pts,duration:10n,timeBase:{num:1n,den:100n},flags:0});
/** Textbook dictionary LZW encoder (variable width, early change at 2^n, clear at 4096). */
function lzwEncode(indices:ArrayLike<number>,minCodeSize:number):number[]{
 const clear=1<<minCodeSize,end=clear+1,out:number[]=[];let width=minCodeSize+1,next=end+1,buffer=0,bits=0,table=new Map<string,number>();
 const put=(code:number)=>{buffer|=code<<bits;bits+=width;while(bits>=8){out.push(buffer&255);buffer>>>=8;bits-=8;}};
 const reset=()=>{table=new Map();for(let i=0;i<clear;i++)table.set(String(i),i);width=minCodeSize+1;next=end+1;};
 reset();put(clear);let current=String(indices[0]);
 for(let i=1;i<indices.length;i++){
  const extended=current+','+indices[i];
  if(table.has(extended)){current=extended;continue;}
  put(table.get(current)!);
  if(next<4096){table.set(extended,next++);if(next>(1<<width)&&width<12)width++;}else{put(clear);reset();}
  current=String(indices[i]);
 }
 put(table.get(current)!);put(end);if(bits)out.push(buffer&255);return out;
}
/** Independent restatement of the gifdec.c compositing rules on a full-canvas model. */
function naiveDecode(data:Uint8Array,transColor=0x00ffffff):Uint32Array[]{
 const le=(at:number)=>data[at]!|(data[at+1]!<<8),width=le(6),height=le(8),flags=data[10]!,global:number[]=[];let at=13;
 if(flags&0x80){for(let i=0;i<1<<((flags&7)+1);i++,at+=3)global.push((0xff000000|(data[at]!<<16)|(data[at+1]!<<8)|data[at+2]!)>>>0);}
 // Palettes are persistent 256-entry arrays: indices past a short palette read stale entries.
 const localTable=new Array<number>(256).fill(0),globalTable=new Array<number>(256).fill(0);global.forEach((color,i)=>{globalTable[i]=color;});
 const bg=globalTable[data[11]!]!,canvas=new Uint32Array(width*height),frames:Uint32Array[]=[];
 let transparent=-1,disposal=0,prev=0,prevRect=[0,0,0,0],saved:Uint32Array|null=null,savedBg=0,first=true;
 while(at<data.length){
  const code=data[at++]!;
  if(code===0x21){const label=data[at++]!;let size=data[at++]!;if(label===0xf9&&size===4){const f=data[at]!;transparent=f&1?data[at+3]!:-1;disposal=(f>>2)&7;if(disposal>3)disposal=0;at+=4;size=data[at++]!;}while(size){at+=size;size=data[at++]!;}continue;}
  if(code!==0x2c)break;
  const left=le(at),top=le(at+2);let w=le(at+4),h=le(at+6);const imageFlags=data[at+8]!;at+=9;let palette=globalTable;
  if(imageFlags&0x80){palette=localTable;for(let i=0;i<1<<((imageFlags&7)+1);i++,at+=3)localTable[i]=(0xff000000|(data[at]!<<16)|(data[at+1]!<<8)|data[at+2]!)>>>0;}
  if(first)canvas.fill(transparent===-1&&global.length?bg:transColor>>>0);first=false;
  if(!w||w>width)w=width;if(!h||h>height)h=height;const pw=Math.min(w,width-left);h=Math.min(h,height-top);
  const rect=(r:number[],fn:(i:number)=>void)=>{for(let y=r[1]!;y<r[1]!+r[3]!;y++)for(let x=r[0]!;x<r[0]!+r[2]!;x++)fn(y*width+x);};
  if(prev===2)rect(prevRect,i=>{canvas[i]=savedBg;});else if(prev===3)rect(prevRect,i=>{canvas[i]=saved![i]!;});
  prev=disposal;if(disposal){prevRect=[left,top,pw,h];if(disposal===2)savedBg=transparent>=0?transColor>>>0:bg;if(disposal===3){saved=canvas.slice();}}
  const codeSize=data[at++]!,lzw:number[]=[];for(let size=data[at++]!;size;size=data[at++]!){for(let i=0;i<size;i++)lzw.push(data[at+i]!);at+=size;}
  const indices=naiveLzwDecode(lzw,codeSize),rows:number[]=[];
  if(imageFlags&0x40){for(const [start,step] of [[0,8],[4,8],[2,4],[1,2]] as const)for(let y=start;y<h;y+=step)rows.push(y);}else for(let y=0;y<h;y++)rows.push(y);
  rows.forEach((y,row)=>{for(let x=0;x<pw;x++){const index=indices[row*w+x]!;if(index!==transparent)canvas[(top+y)*width+left+x]=palette[index]!;}});
  frames.push(canvas.slice());transparent=-1;disposal=0;
 }
 return frames;
}
function naiveLzwDecode(bytes:readonly number[],minCodeSize:number):number[]{
 const clear=1<<minCodeSize,end=clear+1,out:number[]=[];let width=minCodeSize+1,table:number[][]=[],previous:number[]|null=null,bit=0;
 const reset=()=>{table=Array.from({length:clear+2},(_,i)=>[i]);width=minCodeSize+1;previous=null;};reset();
 for(;;){
  if(bit+width>bytes.length*8)break;let code=0;for(let i=0;i<width;i++,bit++)code|=((bytes[bit>>3]!>>(bit&7))&1)<<i;
  if(code===clear){reset();continue;}if(code===end)break;
  const entry:number[]|null=code<table.length?table[code]!:previous?[...previous,previous[0]!]:null;if(!entry)break;
  out.push(...entry);if(previous&&table.length<4096)table.push([...previous,entry[0]!]);previous=entry;
  if(table.length>=(1<<width)&&width<12)width++;
 }
 return out;
}
describe('GIF LZW decoding',()=>{
 it('decodes variable-width dictionary streams, width growth to 12 bits and clears like a textbook decoder',()=>{
  for(const [count,colors,codeSize] of [[9000,256,8],[5000,4,2],[3000,2,2],[70000,16,4]] as const){
   const indices=Uint8Array.from({length:count},(_,i)=>((i*i)>>>3^(i>>5))%colors),bytes=lzwEncode(indices,codeSize);
   const lzw=new GifLzwDecoder(),blocks:number[]=[];for(let at=0;at<bytes.length;at+=255){const part=bytes.slice(at,at+255);blocks.push(part.length,...part);}blocks.push(0);
   const data=Uint8Array.from(blocks);expect(lzw.init(codeSize,data,0,data.length)).toBe(true);
   const out=new Uint8Array(count);expect(lzw.decode(out,count)).toBe(count);expect(out).toEqual(indices);
   expect(naiveLzwDecode(bytes,codeSize)).toEqual(Array.from(indices));expect(lzw.tail()).toBe(data.length);
  }
 });
 it('refuses code sizes outside [1,11] and returns short counts on truncation',()=>{
  const lzw=new GifLzwDecoder(),data=new Uint8Array(4);
  expect(lzw.init(0,data,0,4)).toBe(false);expect(lzw.init(12,data,0,4)).toBe(false);expect(lzw.init(11,data,0,4)).toBe(true);
  const bytes=lzwEncode(Uint8Array.from({length:100},(_,i)=>i&3),2),truncated=Uint8Array.from([10,...bytes.slice(0,10)]);
  lzw.init(2,truncated,0,truncated.length);const out=new Uint8Array(100);const count=lzw.decode(out,100);expect(count).toBeGreaterThan(0);expect(count).toBeLessThan(100);expect(lzw.decode(out,10)).toBe(0);
 });
});
describe('GIF decoder',()=>{
 it('matches an independent compositing restatement on every well-formed hand-crafted fixture',()=>{
  let frames=0;
  for(const name of ['disposal','transparent-first','interlace','interlace-tall','local-palette','mixed-palette','gif87a-no-gce','aspect-comment','zero-delay','odd-gce','many-frames-variable']){
   const data=handCraftedGifs().get(name)!,expected=naiveDecode(data),decoder=createGifDecoder({maxFrameBytes:1<<20}),parser=new GifParser();
   const packets=[...parser.push(data,0n)];const last=parser.flush();if(last)packets.push(last);
   const actual=packets.flatMap(entry=>{try{return [new Uint32Array(decoder.decode(packet(entry.data)).planes[0]!.buffer)];}catch(error){if(error instanceof GifDecodeError&&error.code==='EOF')return [];throw error;}});
   // A GIF without extensions is one packet, so the decoder shows only its first image.
   expect(actual.length,name).toBe(name==='gif87a-no-gce'?1:expected.length);actual.forEach((frame,index)=>expect(frame,`${name}/${index}`).toEqual(expected[index]));frames+=actual.length;
  }
  expect(frames).toBeGreaterThan(80);
 });
 it('applies trans_color to keyframe fills and background disposal, and reports header aspect and key flags',()=>{
  const data=buildGif({width:4,height:3,globalPalette:gifPalette,aspect:49,frames:[{width:2,height:2,indices:[1,2,3,4],gce:{transparent:9,disposal:2,delay:3}},{width:1,height:1,left:3,top:2,indices:[5],gce:{delay:3}}]});
  const decoder=createGifDecoder({maxFrameBytes:1<<16,transColor:0x80112233}),parser=new GifParser(),packets=[...parser.push(data,0n),parser.flush()!];
  const first=new Uint32Array(decoder.decode(packet(packets[0]!.data)).planes[0]!.buffer);expect(decoder.keyFrame).toBe(true);expect(decoder.sampleAspectRatio).toEqual({num:64n,den:64n});
  expect(first[3]).toBe(0x80112233);expect(naiveDecode(data,0x80112233)[0]).toEqual(first);
  const second=new Uint32Array(decoder.decode(packet(packets[1]!.data)).planes[0]!.buffer);expect(decoder.keyFrame).toBe(false);expect(second[0]).toBe(0x80112233);expect(second).toEqual(naiveDecode(data,0x80112233)[1]);
 });
 it('returns Native statuses: INVALIDDATA, EPERM on LZW init, EINVAL dimensions, EOF on trailers and missing keyframes',()=>{
  const decode=(bytes:Uint8Array,decoder=createGifDecoder({maxFrameBytes:1<<16}))=>{try{decoder.decode(packet(bytes));return 'frame';}catch(error){return error instanceof GifDecodeError?error.code:String(error);}};
  expect(decode(Uint8Array.from([0x21,0xf9,4,0,0,0,0,0,0x2c]))).toBe('INVALIDDATA');
  expect(decode(buildGif({width:4,height:4,frames:[{width:4,height:4,indices:new Array(16).fill(0)}]}))).toBe('INVALIDDATA');
  expect(decode(buildGif({width:4,height:4,globalPalette:gifPalette,frames:[{width:4,height:4,indices:new Array(16).fill(0),minCodeSize:12}]}))).toBe('EPERM');
  expect(decode(Uint8Array.from([0x47,0x49,0x46,0x38,0x39,0x61,0,0,4,0,0,0,0,0x3b]))).toBe('EINVAL');
  expect(decode(buildGif({width:4,height:4,globalPalette:gifPalette,frames:[]}))).toBe('EOF');
  expect(decode(Uint8Array.from([0x3b]))).toBe('INVALIDDATA');
  expect(decode(buildGif({width:4,height:4,globalPalette:gifPalette,frames:[{width:4,height:4,indices:new Array(16).fill(1),left:4}]}))).toBe('INVALIDDATA');
  expect(new GifDecodeError('EPERM','').message).toBe('Operation not permitted');
 });
 it('rejects invalid options, budgets, storage and cancellation explicitly',()=>{
  expect(()=>createGifDecoder({maxFrameBytes:1<<16,transColor:-1})).toThrow(GifResourceError);
  expect(()=>createGifDecoder({maxFrameBytes:1<<16,transColor:2**32})).toThrow(GifResourceError);
  expect(()=>createGifDecoder({maxFrameBytes:0})).toThrow(GifResourceError);
  const big=buildGif({width:200,height:200,globalPalette:gifPalette,frames:[{width:1,height:1,indices:[0]}]});
  expect(()=>createGifDecoder({maxFrameBytes:1000}).decode(packet(big))).toThrow(GifResourceError);
  expect(()=>createGifDecoder({maxFrameBytes:1<<16}).decode({...packet(big),data:[] as unknown as Uint8Array})).toThrow(GifResourceError);
  const controller=new AbortController();controller.abort();expect(()=>createGifDecoder({maxFrameBytes:1<<20,signal:controller.signal}).decode(packet(big))).toThrow();
 });
});
describe('GIF parser and demuxer',()=>{
 it('splits frames at the following extension, carries the GCE delay (or 10) and flags the signature packet',()=>{
  const data=handCraftedGifs().get('disposal')!,parser=new GifParser(),frames=[...parser.push(data,0n)],last=parser.flush();if(last)frames.push(last);
  expect(frames.map(frame=>frame.duration)).toEqual([10,20,5,10,7,3,12,9]);
  expect(frames.map(frame=>frame.keyFrame)).toEqual([true,false,false,false,false,false,false,false]);
  expect(frames.slice(1).every(frame=>frame.data[0]===0x21)).toBe(true);expect(frames.reduce((sum,frame)=>sum+frame.data.length,0)).toBe(data.length);
  let offset=0n;for(const frame of frames){expect(frame.offset).toBe(offset);offset+=BigInt(frame.data.length);}
  // Chunks that keep the leading signature whole frame identically (the signature memcmp cannot cross a chunk).
  const single=new GifParser(),bytes:number[][]=[];for(let i=0;i<data.length;i+=7)for(const frame of single.push(data.subarray(i,i+7),BigInt(i)))bytes.push([...frame.data]);const tail=single.flush();if(tail)bytes.push([...tail.data]);
  expect(bytes).toEqual(frames.map(frame=>[...frame.data]));
 });
 it('scans headers: frame count, default-delay duration, loop count, comment, aspect and average rate',async()=>{
  const header=await readGifHeader(reader(handCraftedGifs().get('aspect-comment')!),{defaultDelay:10,maxReadBytes:4096});
  expect(header).toMatchObject({dataOffset:0n,width:9,height:7,nbFrames:2n,duration:30n,sampleAspectRatio:{num:48n,den:64n},avgFrameRate:{num:20n,den:3n},comment:'hello gif',loopCount:0});
  expect(await readGifHeader(reader(handCraftedGifs().get('zero-delay')!),{defaultDelay:7,maxReadBytes:4096})).toMatchObject({duration:21n,avgFrameRate:{num:100n,den:7n}});
  expect(await readGifHeader(reader(handCraftedGifs().get('loop-forever')!),{defaultDelay:10,maxReadBytes:4096})).toMatchObject({loopCount:-1});
  expect(await readGifHeader(reader(handCraftedGifs().get('leading-garbage')!),{defaultDelay:10,maxReadBytes:4096})).toMatchObject({dataOffset:6n});
  expect(await readGifHeader(reader(Uint8Array.from([1,2,3])),{defaultDelay:10,maxReadBytes:4096})).toBe('EOF');
  expect(await readGifHeader(reader(Uint8Array.from([0x47,0x49,0x46,0x38,0x37,0x61,0,0,3,0])),{defaultDelay:10,maxReadBytes:4096})).toBe('INVALIDDATA');
  expect(probeGifData(handCraftedGifs().get('disposal')!,'gif')).toBe(100);expect(probeGifData(handCraftedGifs().get('disposal')!,'gif_pipe')).toBe(99);expect(probeGifData(Uint8Array.from([0x47,0x49,0x46,0x38,0x39,0x61]),'gif')).toBe(0);
 });
 it('estimates r_frame_rate from the delay gcd and replays -ignore_loop 0 with continuing timestamps',async()=>{
  const regular=await probeGifStreamInfo(reader(handCraftedGifs().get('many-frames-regular')!),options());if(typeof regular==='string')throw new Error(regular);
  expect(regular.rFrameRate).toEqual({num:25n,den:1n});expect(guessGifFrameRate(regular)).toEqual({num:25n,den:1n});expect(regular.avgFrameRate).toEqual({num:25n,den:1n});
  const pipe=await probeGifStreamInfo(reader(handCraftedGifs().get('many-frames-regular')!),options('gif_pipe'));if(typeof pipe==='string')throw new Error(pipe);
  expect(pipe).toMatchObject({rFrameRate:{num:25n,den:1n},timeBase:{num:1n,den:25n},duration:null,nbFrames:null,startTime:null,width:7,height:5});
  expect(guessGifFrameRate({rFrameRate:{num:240n,den:1n},avgFrameRate:{num:30n,den:1n}})).toEqual({num:30n,den:1n});
  const loop=handCraftedGifs().get('loop-twice')!,info=await probeGifStreamInfo(reader(loop),{...options(),ignoreLoop:false});if(typeof info==='string')throw new Error(info);
  const stamps:string[]=[];for await(const entry of gifDemuxPackets(reader(loop),{...options(),ignoreLoop:false},info))stamps.push(`${entry.pts}+${entry.duration}@${entry.pos}`);
  expect(stamps).toEqual(['0+10@0','10+20@'+String(loop.length-31),'30+10@0','40+20@'+String(loop.length-31)]);
 });
});
describe('GIF command routing',()=>{
 const gif=handCraftedGifs().get('disposal')!;
 async function exec(args:readonly string[],data=gif,signal?:AbortSignal){
  const sink=collectingOutput();let opened=false;
  const engine=new FFmpeg({filesystem:{async openRead(){return reader(data);},async openWrite(){opened=true;return sink.output;}},backend:createMediaBackend()});
  const result=await engine.exec(args,signal?{signal}:{});return {result,opened,sink};
 }
 it('refuses unconnected options, codecs and formats before any output opens',async()=>{
  for(const args of [
   ['-i','/in.gif','-vf','hflip','-f','rawvideo','/out'],['-i','/in.gif','-ss','1','-f','rawvideo','/out'],['-t','1','-i','/in.gif','-f','rawvideo','/out'],
   ['-i','/in.gif','-c:v','copy','-f','rawvideo','/out'],['-i','/in.gif','-f','image2pipe','/out'],['-i','/in.gif','-c:v','png','-f','image2pipe','/out'],
   ['-i','/in.gif','-c:v','qoi','-pix_fmt','yuv420p','-f','image2pipe','/out'],['-i','/in.gif','-pix_fmt','nonesuch','-f','rawvideo','/out'],['-i','/in.gif','/out.bmp'],
   ['-f','gif','-framerate','5','-i','/in.gif','-f','rawvideo','/out'],['-f','gif_pipe','-default_delay','5','-i','/in.gif','-f','rawvideo','/out'],
   ['-trans_color','1.5','-i','/in.gif','-f','rawvideo','/out'],['-f','gif','-c:v','rawvideo','-i','/in.gif','-f','rawvideo','/out'],['-i','/in.gif','-r','5','-f','rawvideo','/out'],
   ['-filter_complex','[0:v]null','-i','/in.gif','-f','rawvideo','/out'],['-i','/in.gif','-map','0:a','-f','rawvideo','/out'],['-i','/in.gif','-i','/in.gif','-f','rawvideo','/out'],
  ]){const {result,opened}=await exec(args);expect(result.exitCode,args.join(' ')).not.toBe(0);expect(opened,args.join(' ')).toBe(false);}
 });
 it('routes GIF-signature input past the other output adapters, and refuses the outputs they would rewrite',async()=>{
  // A .gif name or input -c:v gif reaches the gif demuxer before the image2/gif/yuv4mpegpipe/AVI output adapters, whose
  // formats the GIF route does not drive; a GIF-signature input under another name is refused once an adapter claimed the output.
  for(const args of [['-i','/in.gif','/out.gif'],['-i','/in.gif','-f','yuv4mpegpipe','/out'],['-i','/in.bin','/out.gif'],['-i','/in.bin','-f','yuv4mpegpipe','/out'],['-i','/in.bin','-f','image2','/out%d.bmp'],['-c:v','gif','-i','/in.bin','/out.gif']]){
   const {result,opened}=await exec(args);
   expect(result.exitCode,args.join(' ')).not.toBe(0);expect(opened,args.join(' ')).toBe(false);
   expect(result.diagnostics.at(-1)?.code,args.join(' ')).toBe('unsupported-command');
  }
  for(const args of [['-i','/in.bin','-f','rawvideo','/out'],['-c:v','gif','-i','/in.bin','-f','framecrc','/out']]){const {result,opened}=await exec(args);expect(result.exitCode,args.join(' ')).toBe(0);expect(opened,args.join(' ')).toBe(true);}
  // Without the signature a .gif name or input -c:v gif stays a scope refusal (extension-only detection is not ported).
  const notGif=new Uint8Array(64).fill(7);
  for(const args of [['-i','/in.gif','-f','rawvideo','/out'],['-c:v','gif','-i','/in.bin','-f','rawvideo','/out']]){const {result,opened}=await exec(args,notGif);expect(result.diagnostics.at(-1)?.code,args.join(' ')).toBe('unsupported-command');expect(opened,args.join(' ')).toBe(false);}
 });
 it('maps option range and boolean errors to Native exit statuses without opening output',async()=>{
  for(const [args,exit] of [[['-default_delay','6001'],222],[['-max_gif_delay','-1'],222],[['-trans_color','4294967296'],222],[['-ignore_loop','3'],234]] as const){
   const {result,opened}=await exec([...args,'-i','/in.gif','-f','rawvideo','/out']);expect(result.exitCode,args.join(' ')).toBe(exit);expect(opened).toBe(false);
  }
  const endless=await exec(['-ignore_loop','0','-i','/in.gif','-f','rawvideo','/out'],handCraftedGifs().get('loop-forever')!);expect(endless.result.exitCode).not.toBe(0);expect(endless.opened).toBe(false);
  const eof=await exec(['-f','gif','-i','/in.gif','-f','rawvideo','/out'],Uint8Array.from([1,2,3]));expect(eof.result.exitCode).toBe(187);expect(eof.opened).toBe(false);
 });
 it('ignores embedded headers the parser attaches to a previous packet, and refuses oversized canvases and cancellation',async()=>{
  // The second header never starts a packet, so the decoder keeps the first screen (Native behaviour, not a size change).
  const resized=Uint8Array.from([...gif,...buildGif({width:5,height:5,globalPalette:gifPalette,frames:[{width:5,height:5,indices:indexPattern(5,5,16)}]})]);
  const kept=await exec(['-f','gif_pipe','-i','/in.gif','-f','rawvideo','/out'],resized);expect(kept.result.exitCode).toBe(0);expect(kept.sink.bytes().length%(9*7*4)).toBe(0);
  const big=buildGif({width:400,height:400,globalPalette:gifPalette,frames:[{width:1,height:1,indices:[0]}]});
  const budget=await exec(['-i','/in.gif','-f','rawvideo','/out'],big);expect(budget.result.exitCode).not.toBe(0);expect(budget.opened).toBe(false);
  const controller=new AbortController();controller.abort();const cancelled=await exec(['-i','/in.gif','-f','rawvideo','/out'],gif,controller.signal);expect(cancelled.result.exitCode).not.toBe(0);expect(cancelled.opened).toBe(false);
 });
 it('decodes probed and declared input to committed rawvideo, framecrc and framemd5',async()=>{
  const raw=await exec(['-i','/in.gif','-f','rawvideo','/out']);expect(raw.result.exitCode).toBe(0);expect(raw.sink.committed).toBe(true);
  // VSCFR at the guessed rate duplicates frames across their delays.
  expect(raw.sink.bytes().length%(9*7*4)).toBe(0);expect(raw.sink.bytes().length).toBeGreaterThan(9*7*4*8);
  const crc=await exec(['-f','gif','-i','/in.gif','-bitexact','-f','framecrc','/out']);expect(new TextDecoder().decode(crc.sink.bytes()).split('\n')[0]).toBe('#tb 0: 1001/60000');
  const md5=await exec(['-f','gif','-i','/in.gif','-frames:v','1','-bitexact','-f','framemd5','/out']);expect(new TextDecoder().decode(md5.sink.bytes())).toMatch(/^#format: frame checksums\n#version: 2\n#hash: MD5\n#tb 0: 1001\/60000\n[\s\S]*\n0, {10}0, {10}0, +\d+, {6}252, [0-9a-f]{32}\n$/);
 });
});
