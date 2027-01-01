import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {GifEncoder,LzwEncoder,gifEncoderPixelFormats,gifSystematicPalette} from '@edge-ffmpeg/avcodec';
import {GifMuxer,gifDelayOffset,gifMuxerTimeBase} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseArgv} from '@edge-ffmpeg/cli';
import {GifOutputWriter,attachGifOutput,claimGifOutput,gifEncoderPixelFormat,prepareGifOutput,refuseUnportedGif} from '../../packages/avformat/src/gif-output.js';
import type {GifOutputRequest} from '../../packages/avformat/src/gif-output.js';
import {collectingOutput} from '../helpers/output.js';

/** Deterministic LCG bytes. */
const noise=(length:number,seed:number,modulo=256)=>{let state=seed>>>0;return Uint8Array.from({length},()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return (state>>>24)%modulo;});};

/**
 * Naive GIF-variant LZW restated from the GIF89a specification plus lzwenc.c's two FFmpeg-specific choices: the code
 * width grows once the next code exceeds 2^bits (the "late" change, one code after the specification's), and the table
 * is cleared as soon as it holds 4095 codes. A string-keyed Map replaces the hash table.
 */
function naiveLzw(rows:readonly Uint8Array[]):Uint8Array{
 const bytes:number[]=[];let accumulator=0,count=0,width=9;
 const put=(code:number)=>{accumulator|=code<<count;count+=width;while(count>=8){bytes.push(accumulator&255);accumulator>>>=8;count-=8;}};
 let table=new Map<string,number>(),next=258,current:string|null=null;
 const clear=()=>{put(256);width=9;table=new Map();next=258;};
 clear();
 for(const row of rows)for(const value of row){
  const symbol=String.fromCharCode(value);
  if(current===null){current=symbol;continue;}
  const extended:string=current+symbol;
  if(current.length&&table.has(extended)){current=extended;continue;}
  put(current.length===1?current.charCodeAt(0):table.get(current)!);
  table.set(extended,next++);
  if(next>=(1<<width)+1)width++;
  current=symbol;
  if(next>=4095)clear();
 }
 if(current!==null)put(current.length===1?current.charCodeAt(0):table.get(current)!);
 put(257);count+=1;
 while(count>0){bytes.push(accumulator&255);accumulator>>>=8;count=Math.max(0,count-8);}
 return Uint8Array.from(bytes);
}
function lzw(rows:readonly Uint8Array[]):Uint8Array{
 const encoder=new LzwEncoder(),size=rows.reduce((sum,row)=>sum+row.length,0)*2+1000,buffer=new Uint8Array(size);encoder.init(buffer);let length=0;
 for(const row of rows)length+=encoder.encode(row,0,row.length);
 length+=encoder.flush();
 return buffer.slice(0,length);
}
/** Minimal GIF decoder from the GIF89a specification: logical screen, GCE disposal/transparency, local and global tables, LZW. */
function decodeGif(data:Uint8Array):{width:number;height:number;loop:number|null;frames:{delay:number;rgb:Uint8Array}[]}{
 let at=0;const byte=()=>data[at++]!,le16=()=>{const value=data[at]!|data[at+1]!<<8;at+=2;return value;};
 expect(String.fromCharCode(...data.subarray(0,6))).toBe('GIF89a');at=6;
 const width=le16(),height=le16(),flags=byte();byte();byte();
 let global:Uint8Array|null=null;if(flags&0x80){const size=3*(1<<((flags&7)+1));global=data.slice(at,at+size);at+=size;}
 const canvas=new Uint8Array(width*height*3),frames:{delay:number;rgb:Uint8Array}[]=[];let loop:number|null=null,delay=0,transparent=-1,disposal=0;
 for(;;){
  const block=byte();
  if(block===0x3b)break;
  if(block===0x21){
   const label=byte();const chunks:Uint8Array[]=[];for(let size=byte();size;size=byte()){chunks.push(data.slice(at,at+size));at+=size;}
   if(label===0xf9){const gce=chunks[0]!;disposal=(gce[0]!>>2)&7;transparent=gce[0]!&1?gce[3]!:-1;delay=gce[1]!|gce[2]!<<8;}
   if(label===0xff&&String.fromCharCode(...chunks[0]!)==='NETSCAPE2.0')loop=chunks[1]![1]!|chunks[1]![2]!<<8;
   continue;
  }
  expect(block).toBe(0x2c);
  const x=le16(),y=le16(),w=le16(),h=le16(),local=byte();let table=global!;
  if(local&0x80){const size=3*(1<<((local&7)+1));table=data.slice(at,at+size);at+=size;}
  const minimum=byte();expect(minimum).toBe(8);
  const parts:number[]=[];for(let size=byte();size;size=byte()){for(let i=0;i<size;i++)parts.push(data[at+i]!);at+=size;}
  // LZW decode.
  const indices:number[]=[];let bit=0,codeWidth=9,dictionary:number[][]=[],previous:number[]|null=null;
  const reset=()=>{dictionary=Array.from({length:258},(_,i)=>i<256?[i]:[]);codeWidth=9;previous=null;};reset();
  for(;;){
   let code=0;for(let i=0;i<codeWidth;i++){code|=((parts[(bit+i)>>3]!>>((bit+i)&7))&1)<<i;}bit+=codeWidth;
   if(code===256){reset();continue;}
   if(code===257)break;
   let entry:number[];
   if(code<dictionary.length)entry=dictionary[code]!;else entry=[...previous!,previous![0]!];
   indices.push(...entry);
   if(previous)dictionary.push([...previous,entry[0]!]);
   previous=entry;
   if(dictionary.length===(1<<codeWidth)&&codeWidth<12)codeWidth++;
  }
  expect(indices.length).toBe(w*h);
  const before=canvas.slice();
  for(let row=0;row<h;row++)for(let column=0;column<w;column++){const index=indices[row*w+column]!;if(index===transparent)continue;const target=((y+row)*width+x+column)*3;canvas.set(table.subarray(index*3,index*3+3),target);}
  frames.push({delay,rgb:canvas.slice()});
  if(disposal===2)for(let row=0;row<h;row++)canvas.fill(0,((y+row)*width+x)*3,((y+row)*width+x+w)*3);
  void before;
 }
 return {width,height,loop,frames};
}
/** avpriv_set_systematic_pal2 restated with explicit bit fields, unsigned 32-bit wrap included. */
function naivePalette(format:string,index:number):number{
 const field=(shift:number,bits:number)=>(index>>>shift)&((1<<bits)-1);
 const rgb:Record<string,()=>[number,number,number]>={
  rgb8:()=>[(index>>>5)*36,field(2,3)*36,field(0,2)*85],
  bgr8:()=>[field(0,3)*36,field(3,3)*36,(index>>>6)*85],
  rgb4_byte:()=>[(index>>>3)*255,field(1,2)*85,field(0,1)*255],
  bgr4_byte:()=>[field(0,1)*255,field(1,2)*85,(index>>>3)*255],
  gray:()=>[index,index,index]
 };
 const [r,g,b]=rgb[format]!();
 return Number((BigInt(b)+BigInt(g)*256n+BigInt(r)*65536n+0xff000000n)%(1n<<32n));
}
const colorOf=(format:string,palette:Uint32Array|null,index:number)=>{const value=palette?palette[index]!:naivePalette(format,index);return [(value>>>16)&255,(value>>>8)&255,value&255];};
function encodeStream(frames:readonly Uint8Array[],options:{width:number;height:number;pixelFormat:string;flags?:number;image?:boolean;globalPalette?:boolean;loop?:number;finalDelay?:number;pts?:readonly bigint[]}):Uint8Array{
 const encoder=new GifEncoder({width:options.width,height:options.height,pixelFormat:options.pixelFormat,flags:options.flags??3,image:options.image??false,globalPalette:options.globalPalette??true,sampleAspectRatio:{num:0n,den:1n}});
 const muxer=new GifMuxer({loop:options.loop??0,finalDelay:options.finalDelay??-1}),parts:Uint8Array[]=[];
 frames.forEach((frame,index)=>{const packet=encoder.encode(frame);parts.push(muxer.write({data:packet.data,pts:options.pts?.[index]??BigInt(index*4),duration:4n}));});
 parts.push(muxer.finish());
 return Uint8Array.from(parts.flatMap(part=>[...part]));
}
describe('gif encoder and muxer port',()=>{
 it('compresses like a naive GIF LZW over row splits, table clears and every code width',()=>{
  const cases:readonly (readonly Uint8Array[])[]=[
   [Uint8Array.of(7)],[new Uint8Array(1)],[new Uint8Array(5000)],[noise(1,1)],[noise(300,2,2)],[noise(20000,3)],[noise(70000,4,4)],[noise(90000,5)],
   Array.from({length:37},(_,row)=>noise(53,row+9,row%5+1)),Array.from({length:200},(_,row)=>noise(300,row+77)),[Uint8Array.from({length:9000},(_,i)=>i&255)]
  ];
  for(const [index,rows]of cases.entries())expect(Buffer.from(lzw(rows)).equals(Buffer.from(naiveLzw(rows))),String(index)).toBe(true);
  // ff_lzw_encode refuses input that could overrun the remaining output buffer (insize * 3 > remaining * 2).
  const small=new LzwEncoder();small.init(new Uint8Array(10));expect(small.encode(new Uint8Array(7),0,7)).toBe(-1);
 });
 it('derives the systematic palettes of avpriv_set_systematic_pal2, including the wrapped 4-bit entries',()=>{
  for(const format of ['rgb8','bgr8','rgb4_byte','bgr4_byte','gray']){const palette=gifSystematicPalette(format)!;for(let i=0;i<256;i++)expect(palette[i],`${format}/${i}`).toBe(naivePalette(format,i));}
  expect(gifSystematicPalette('pal8')).toBeNull();
  // Index 16 of rgb4_byte wraps its red (510 << 16) into alpha 0x00, which get_palette_transparency_index then picks.
  expect(gifSystematicPalette('rgb4_byte')![16]!>>>24).toBe(0);
  expect([...gifEncoderPixelFormats]).toEqual(['rgb8','bgr8','rgb4_byte','bgr4_byte','gray','pal8']);
  // CODEC_PIXFMTS restated from the pinned gif.c.
  const source=readFileSync('upstream/ffmpeg/libavcodec/gif.c','utf8'),list=/CODEC_PIXFMTS\(([^)]*)\)/.exec(source)![1]!.split(',').map(name=>name.trim().replace('AV_PIX_FMT_','').toLowerCase().replace('gray8','gray'));
  expect(list).toEqual([...gifEncoderPixelFormats]);
 });
 it('round-trips opaque streams through an independent GIF decoder for every format, flag and palette mode',()=>{
  const width=23,height=17,pixels=width*height;let checked=0;
  for(const pixelFormat of gifEncoderPixelFormats)for(const flags of [0,1,2,3])for(const globalPalette of [true,false])for(const image of [false,true]){
   // One palette without duplicate colors: gif.c crops a frame whose palette returns to the first one against the previous
   // frame's indices alone, and with global_palette=0 transdiff compares the previous indices with the remapped ones, so
   // palette switches and duplicate entries are not decodable to the source colors (the native differential suite covers them).
   const palettes=pixelFormat==='pal8'?[2,2,2,2].map(seed=>{const p=new Uint32Array(256);for(let i=0;i<256;i++)p[i]=(0xff000000|(i%3===0&&seed===1?0x102030:noise(1,i*7+seed)[0]!<<16|noise(1,i*11+seed)[0]!<<8|noise(1,i*13+seed)[0]!))>>>0;return p;}):null;
   const frames=Array.from({length:4},(_,frame)=>{const data=new Uint8Array(pixels+(palettes?1024:0));for(let i=0;i<pixels;i++){const x=i%width,y=Math.floor(i/width);data[i]=(x>5+frame&&x<15+frame&&y>3&&y<12?(x*y+frame*29)&255:(x+y)&255)%(pixelFormat.endsWith('4_byte')?16:256);}if(palettes)new Uint8Array(palettes[frame]!.buffer).forEach((value,index)=>{data[pixels+index]=value;});return data;});
   const first=decodeGif(encodeStream(frames.slice(0,1),{width,height,pixelFormat,flags,image,globalPalette}));
   if(image){expect(first.frames.length).toBe(1);checked++;continue;}
   const decoded=decodeGif(encodeStream(frames,{width,height,pixelFormat,flags,image,globalPalette}));
   expect(decoded.frames.length).toBe(4);
   decoded.frames.forEach((frame,index)=>{for(let i=0;i<pixels;i++)expect([...frame.rgb.subarray(i*3,i*3+3)],`${pixelFormat}/${flags}/${globalPalette}/${index}/${i}`).toEqual(colorOf(pixelFormat,palettes?.[index]??null,frames[index]![i]!));});
   expect(decoded.frames.map(frame=>frame.delay)).toEqual([4,4,4,4]);
   checked++;
  }
  expect(checked).toBe(6*4*2*2);
 });
 it('crops translucent pal8 frames, picks the transparency index and writes GCE fields like gif.c',()=>{
  const width=8,height=6,pixels=width*height,palette=new Uint32Array(256).fill(0xff112233);palette[5]=0x10445566;palette[9]=0x7f000000;
  const frame=new Uint8Array(pixels+1024);frame.fill(5,0,pixels);frame[2*width+3]=1;frame[3*width+4]=2;new Uint8Array(palette.buffer).forEach((value,index)=>{frame[pixels+index]=value;});
  const encoder=new GifEncoder({width,height,pixelFormat:'pal8',flags:1,image:false,globalPalette:true,sampleAspectRatio:{num:1n,den:1n}}),packet=encoder.encode(frame).data;
  // Header: 8x6, global table of 256 entries, background = smallest-alpha index 5, aspect (64 - 15).
  expect([...packet.subarray(6,13)]).toEqual([8,0,6,0,0xf7,5,49]);
  const gce=13+768;
  // Disposal background (2) with transparency, delay placeholder 5, transparent index 5, then the image cropped to rows 2..3
  // and, because crop_left/right only scan rows y_start..y_end-1, to column 3 alone: 1x2 at (3, 2).
  expect([...packet.subarray(gce,gce+8)]).toEqual([0x21,0xf9,4,2<<2|1,5,0,5,0]);
  expect([...packet.subarray(gce+8,gce+18)]).toEqual([0x2c,3,0,2,0,1,0,2,0,0]);
  // Without offsetting the whole frame is coded.
  const whole=new GifEncoder({width,height,pixelFormat:'pal8',flags:0,image:false,globalPalette:true,sampleAspectRatio:{num:0n,den:1n}}).encode(frame).data;
  expect([...whole.subarray(gce+8,gce+18)]).toEqual([0x2c,0,0,0,0,8,0,6,0,0]);
  // SAR outside 0..255 after *64/den - 15 writes 0.
  for(const [num,den,aspect] of [[1n,1n,49],[4n,1n,241],[5n,1n,0],[1n,4n,1],[1n,5n,0],[0n,1n,0],[1n,0n,0]] as const)expect(new GifEncoder({width:2,height:2,pixelFormat:'gray',flags:3,image:false,globalPalette:true,sampleAspectRatio:{num,den}}).encode(new Uint8Array(4)).data[12]).toBe(aspect);
 });
 it('muxes packets with NETSCAPE loops, pts-derived delays, final_delay, held packets and the trailer',()=>{
  const packet=(global:boolean,body:number[])=>Uint8Array.from([...[0x47,0x49,0x46,0x38,0x39,0x61,2,0,2,0,global?0xf7:0x70,0x1f,0],...(global?new Array(768).fill(9):[]),...body]);
  const gce=[0x21,0xf9,4,4,5,0,0x1f,0],image=[0x2c,0,0,0,0,2,0,2,0,0,8,2,0x4c,0x01,0];
  const first=packet(true,[...gce,...image]),later=Uint8Array.from([...gce,...image]);
  const run=(loop:number,finalDelay:number,pts:readonly (bigint|null)[],durations:readonly bigint[])=>{const muxer=new GifMuxer({loop,finalDelay}),parts:Uint8Array[]=[];pts.forEach((value,index)=>parts.push(muxer.write({data:index?later:first,pts:value,duration:durations[index]!})));parts.push(muxer.finish());return Uint8Array.from(parts.flatMap(part=>[...part]));};
  const netscape=[0x21,0xff,0x0b,...[...'NETSCAPE2.0'].map(c=>c.charCodeAt(0)),3,1];
  const delayed=(delay:number)=>[0x21,0xf9,4,4,delay&255,delay>>8,0x1f,0];
  const expected=(loop:number|null,delays:readonly number[])=>[...first.subarray(0,13+768),...(loop===null?[]:[...netscape,loop&255,loop>>8,0]),...delays.flatMap(delay=>[...delayed(delay),...image]),0x3b];
  expect([...run(0,-1,[0n,7n,20n],[3n,3n,9n])]).toEqual(expected(0,[7,13,9]));
  expect([...run(-1,-1,[0n,7n],[3n,0n])]).toEqual(expected(null,[7,7]));
  expect([...run(65535,250,[0n,70000n],[3n,3n])]).toEqual(expected(65535,[65535,250]));
  // av_clip_uint16 of the int-narrowed difference: negative clips to 0, 2^32 + 3 narrows to 3.
  expect([...run(2,-1,[10n,4n,4n+(1n<<32n)+3n],[1n,1n,1n])]).toEqual(expected(2,[0,3,1]));
  expect([...run(1,0,[0n],[5n])]).toEqual(expected(1,[0]));
  expect(()=>new GifMuxer({loop:0,finalDelay:-1}).finish()).toThrow(/Error writing trailer/);
  expect(()=>new GifMuxer({loop:65536,finalDelay:-1})).toThrow(/out of range/);
  expect(gifMuxerTimeBase).toEqual({num:1n,den:100n});
  // gif_parse_packet skips non-GCE extensions and stops at the first non-extension byte.
  expect(gifDelayOffset(Uint8Array.from([0x21,0xfe,2,1,2,0,0x21,0xf9,4,0,0,0,0,0]))).toBe(10);
  expect(gifDelayOffset(Uint8Array.from([0x2c,0x21,0xf9]))).toBe(0);
  expect(gifDelayOffset(new Uint8Array(0))).toBe(0);
 });
 it('concatenates whole images with -gifimage and picks the transdiff index from the histogram of the current frame',()=>{
  const frames=[noise(16,1,4),noise(16,2,4)],stream=encodeStream(frames,{width:4,height:4,pixelFormat:'gray',image:true});
  // Two complete GIF images: the second keeps its own header and its placeholder delay 5, then one trailer.
  const text=Buffer.from(stream).toString('latin1');expect(text.indexOf('GIF89a',6)).toBeGreaterThan(6);expect(text.split('GIF89a').length).toBe(3);
  expect(stream.at(-1)).toBe(0x3b);
  // transdiff: unchanged pixels become the first palette entry the current (cropped) frame does not use, here 1.
  const encoder=new GifEncoder({width:4,height:1,pixelFormat:'gray',flags:2,image:false,globalPalette:true,sampleAspectRatio:{num:0n,den:1n}});
  encoder.encode(Uint8Array.of(0,1,2,3));const packet=encoder.encode(Uint8Array.of(0,9,2,3)).data;
  expect([...packet.subarray(0,8)]).toEqual([0x21,0xf9,4,1<<2|1,5,0,1,0]);
 });
});
describe('gif output selection and options',()=>{
 const prepare=(argv:string)=>prepareGifOutput(parseArgv(argv.split(' ')),'darwin-arm64');
 const failure=(run:()=>unknown)=>{try{run();}catch(error){if(error instanceof ExecutionError)return {code:error.code,exitCode:error.exitCode??null,message:error.message};throw error;}return null;};
 it('selects -f gif or a .gif path and rewrites the output to rawvideo with the parsed encoder and muxer options',()=>{
  expect(prepare('-f rawvideo -i /in /out.raw')).toBeNull();
  expect(prepare('-f rawvideo -i /in -f rawvideo /out.gif')).toBeNull();
  const selected=prepare('-f rawvideo -i /in /OUT.GIF')!;
  expect(selected.request).toEqual({url:'/OUT.GIF',flags:3,image:false,globalPalette:true,loop:0,finalDelay:-1,pixelFormat:null,exitOnError:false});
  expect(selected.command.outputs[0]!.options).toEqual([{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
  const declared=prepare('-xerror -f rawvideo -i /in -f gif -c:v gif -pix_fmt pal8 -gifflags -offsetting -gifimage yes -global_palette 0 -loop 2.5 -final_delay 3.5 /out.bin')!;
  expect(declared.request).toEqual({url:'/out.bin',flags:2,image:true,globalPalette:false,loop:2,finalDelay:4,pixelFormat:'pal8',exitOnError:true});
  expect(declared.command.outputs[0]!.options).toEqual([{name:'-f',value:'rawvideo'},{name:'-pix_fmt',value:'pal8'},{name:'-c:v',value:'rawvideo'}]);
 });
 it('parses gifflags with FLAGS dictionary appends and stream specifiers, and booleans like set_string_bool',()=>{
  const flags=(options:string)=>prepare(`-f rawvideo -i /in ${options} /o.gif`)!.request.flags;
  expect([flags('-gifflags 0'),flags('-gifflags offsetting'),flags('-gifflags -transdiff'),flags('-gifflags 4'),flags('-gifflags all'),flags('-gifflags none+transdiff')]).toEqual([0,1,1,4,4294967295,2]);
  // A later + or - value appends to the earlier text of the same key: "-offsetting" then "+transdiff" stays 2.
  expect(flags('-gifflags -offsetting -gifflags +transdiff')).toBe(2);
  expect(flags('-gifflags 0 -gifflags:v offsetting')).toBe(1);
  expect(flags('-gifflags:a 0')).toBe(3);
  const bool=(value:string)=>prepare(`-f rawvideo -i /in -gifimage ${value} /o.gif`)!.request.image;
  for(const value of ['1','true','Y','on','ENABLED','+1'])expect(bool(value),value).toBe(true);
  for(const value of ['0','false','no','off','disable','-0'])expect(bool(value),value).toBe(false);
  for(const value of ['2','-1','auto','1.0','x',''])expect(failure(()=>bool(value)),value).toEqual({code:'invalid-arguments',exitCode:234,message:`Unable to parse "gifimage" option value "${value}" as boolean`});
  expect(failure(()=>flags('-gifflags bogus'))).toMatchObject({exitCode:234});
 });
 it('parses the loop and final_delay muxer options with their ranges and refuses what native rejects or is not ported',()=>{
  expect(failure(()=>prepare('-f rawvideo -i /in -loop 65536 /o.gif'))).toMatchObject({exitCode:222});
  expect(failure(()=>prepare('-f rawvideo -i /in -final_delay -2 /o.gif'))).toMatchObject({exitCode:222});
  expect(failure(()=>prepare('-f rawvideo -i /in -loop abc /o.gif'))).toMatchObject({exitCode:234});
  expect(prepare('-f rawvideo -i /in -loop max -final_delay min /o.gif')!.request).toMatchObject({loop:65535,finalDelay:-1});
  expect(prepare('-f rawvideo -i /in -loop 1 -loop -1 /o.gif')!.request.loop).toBe(-1);
  for(const codec of ['rawvideo','copy','bmp','qoi'])expect(failure(()=>prepare(`-f rawvideo -i /in -c:v ${codec} /o.gif`)),codec).toEqual({code:'invalid-arguments',exitCode:234,message:'gif muxer supports only codec gif for type video'});
  for(const argv of ['-c:v libx264 /o.gif','-loop:v 1 /o.gif','-pix_fmt rgb24 /o.gif','-pix_fmt +bgr8 /o.gif','-c:a pcm_s16le /o.gif','-flags +bitexact /o.gif','/a.gif /b.gif'])
   expect(failure(()=>prepare(`-f rawvideo -i /in ${argv}`)),argv).toMatchObject({code:'unsupported-command'});
  expect(failure(()=>prepare('-f rawvideo -i /a -f rawvideo -i /b /o.gif'))).toMatchObject({code:'unsupported-command'});
  expect(failure(()=>prepare('-f rawvideo -i /a -filter_complex null /o.gif'))).toMatchObject({code:'unsupported-command'});
  expect(prepare('-filter_complex testsrc /o.gif')).not.toBeNull();
  for(const argv of ['-f gif -i /in.bin /o.raw','-c:v gif -i /in /o.raw','-i /in.GIF /o.raw'])
   expect(failure(()=>refuseUnportedGif(parseArgv(argv.split(' ')))),argv).toMatchObject({code:'unsupported-command'});
  // palettegen and paletteuse are registry operators now: their refusals come from the backends, not the GIF scope check.
  for(const argv of ['-f rawvideo -i /in -vf palettegen /o.png','-f rawvideo -i /a -f rawvideo -i /b -lavfi [0:v][1:v]paletteuse=dither=none /o.gif'])
   expect(failure(()=>refuseUnportedGif(parseArgv(argv.split(' ')))),argv).toBeNull();
  expect(prepare('-f rawvideo -i /a -f rawvideo -i /b -lavfi [0:v][1:v]paletteuse /o.gif')).not.toBeNull();
  expect(failure(()=>refuseUnportedGif(parseArgv('-f rawvideo -i /in.gif -vf hflip /o.gif'.split(' '))))).toBeNull();
 });
 it('chooses the encoder input format like pick_format over CODEC_PIXFMTS',()=>{
  const request=prepare('-f rawvideo -i /in /o.gif')!.request;
  // Probed against the pinned reference (rawvideo input, no -pix_fmt).
  const expected:Record<string,string>={yuv420p:'bgr8',rgb24:'bgr8',bgr24:'bgr8',gray:'gray',rgba:'bgr8',yuv444p:'bgr8',pal8:'pal8',rgb8:'rgb8',bgr8:'bgr8',rgb4_byte:'rgb4_byte',bgr4_byte:'bgr4_byte',monow:'bgr4_byte',gray16be:'gray',rgb565le:'bgr8',nv12:'bgr8',yuva420p:'bgr8',bgra:'bgr8'};
  for(const [natural,format]of Object.entries(expected))expect(gifEncoderPixelFormat(request,natural),natural).toBe(format);
  expect(gifEncoderPixelFormat({...request,pixelFormat:'rgb4_byte'},'rgb24')).toBe('rgb4_byte');
 });
 it('rescales into the 1/100 muxer clock, repairs non-monotonic DTS unless -xerror, and refuses empty streams and budgets',()=>{
  const request:GifOutputRequest={url:'/o.gif',flags:3,image:false,globalPalette:true,loop:-1,finalDelay:-1,pixelFormat:null,exitOnError:false};
  const writer=new GifOutputWriter(request,{width:2,height:2,pixelFormat:'gray',sampleAspectRatio:{num:0n,den:1n}});
  const timeBase={num:1n,den:300n},rate={num:300n,den:1n},bytes=[writer.push(noise(4,1),0n,1n,timeBase,rate),writer.push(noise(4,2),1n,1n,timeBase,rate),writer.push(noise(4,3),2n,1n,timeBase,rate),writer.finish()];
  const delaysOf=(parts:readonly Uint8Array[])=>{const stream=Uint8Array.from(parts.flatMap(part=>[...part])),found:number[]=[];for(let i=0;i+5<stream.length;i++)if(stream[i]===0x21&&stream[i+1]===0xf9&&stream[i+2]===4)found.push(stream[i+4]!|stream[i+5]!<<8);return found;};
  // pts 0, 0.33, 0.67 centiseconds round to 0, 0, 1 and are bumped to 0, 1, 2; the last duration rounds to 0, the
  // guessed 1/300 s period rounds to 0 as well, so the previous delay is kept.
  expect(delaysOf(bytes)).toEqual([1,1,1]);
  // guess_pkt_duration restated: a zero (or negative) muxer duration becomes round(100 / fps) centiseconds when the rate
  // is known; with an unknown rate it becomes 1 tick, because the 1/100 time base is coarser than 1 ms.
  const guessed=(fps:{num:bigint;den:bigint})=>fps.num>0n&&fps.den>0n?Math.floor((100*Number(fps.den))/Number(fps.num)+0.5):1;
  for(const [fps,duration] of [[{num:25n,den:1n},0n],[{num:30000n,den:1001n},0n],[{num:7n,den:1n},-3n],[{num:0n,den:0n},0n],[{num:0n,den:1n},0n]] as const){
   const coarse={num:1n,den:7n},clip=new GifOutputWriter(request,{width:2,height:2,pixelFormat:'gray',sampleAspectRatio:{num:0n,den:1n}});
   // pts 0, 1, 2 in 1/7 s are 0, 14, 29 centiseconds: delays 14, 15, then the guessed last one.
   const parts=[clip.push(noise(4,1),0n,duration,coarse,fps),clip.push(noise(4,2),1n,duration,coarse,fps),clip.push(noise(4,3),2n,duration,coarse,fps),clip.finish()];
   expect(delaysOf(parts),`${fps.num}/${fps.den} ${duration}`).toEqual([14,15,guessed(fps)]);
  }
  const strict=new GifOutputWriter({...request,exitOnError:true},{width:2,height:2,pixelFormat:'gray',sampleAspectRatio:{num:0n,den:1n}});
  strict.push(noise(4,1),0n,1n,timeBase,rate);
  expect(failure(()=>strict.push(noise(4,2),1n,1n,timeBase,rate))).toMatchObject({code:'invalid-arguments',exitCode:234});
  expect(failure(()=>new GifOutputWriter(request,{width:2,height:2,pixelFormat:'gray',sampleAspectRatio:{num:0n,den:1n}}).finish())).toMatchObject({exitCode:234});
  expect(failure(()=>new GifOutputWriter(request,{width:70000,height:1,pixelFormat:'gray',sampleAspectRatio:{num:0n,den:1n}}))).toMatchObject({code:'unsupported-command'});
  expect(failure(()=>new GifOutputWriter(request,{width:2,height:2,pixelFormat:'rgb24',sampleAspectRatio:{num:0n,den:1n}}))).toMatchObject({code:'unsupported-command'});
  const big=new GifOutputWriter(request,{width:640,height:480,pixelFormat:'gray',sampleAspectRatio:{num:0n,den:1n}});
  expect(failure(()=>big.assertBudget({maxBufferBytes:1<<16,maxResidentBytes:1<<30},0))).toMatchObject({code:'resource-budget'});
  expect(failure(()=>big.assertBudget({maxBufferBytes:1<<30,maxResidentBytes:1<<20},0))).toMatchObject({code:'resource-budget'});
  expect(failure(()=>big.assertBudget({maxBufferBytes:1<<30,maxResidentBytes:1<<30},0))).toBeNull();
  const controller=new AbortController();controller.abort();
  expect(()=>writer.push(noise(4,4),9n,1n,timeBase,rate,controller.signal)).toThrow();
 });
 it('defers opening the destination until the first byte and refuses unclaimed backends',async()=>{
  let opened=0;const sink=collectingOutput();
  const context={filesystem:{openRead:()=>Promise.reject(new Error('unused')),openWrite:()=>{opened++;return Promise.resolve(sink.output);}},signal:new AbortController().signal,budget:{maxResidentBytes:1<<20,maxBufferBytes:1<<16,maxCpuTimeMs:1000,maxPendingPackets:4}};
  const command:ParsedCommand=parseArgv('-f rawvideo -i /in /o.gif'.split(' ')),prepared=prepareGifOutput(command,'darwin-arm64')!;
  const unclaimed=attachGifOutput(context,prepared.request);
  await expect(unclaimed.filesystem.openWrite('/o.gif')).rejects.toThrow(/not implemented for this input/);
  const attached=attachGifOutput(context,prepared.request);
  expect(claimGifOutput(attached,'/other.gif')).toBeNull();
  expect(claimGifOutput(attached,'/o.gif')).toEqual(prepared.request);
  const handle=await attached.filesystem.openWrite('/o.gif');expect(opened).toBe(0);
  await handle.abort(new Error('refused'));expect(opened).toBe(0);
  const second=await attached.filesystem.openWrite('/o.gif');await second.write(Uint8Array.of(1));expect(opened).toBe(1);await second.commit();expect(sink.committed).toBe(true);
  // Other paths pass through.
  await attached.filesystem.openWrite('/x.raw');expect(opened).toBe(2);
 });
});
