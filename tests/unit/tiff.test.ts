import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {TiffBudgetError,TiffDecodeError,TiffLzwDecoder,TiffLzwEncoder,TiffUnsupportedError,createTiffDecoder,encodeTiff,packBitsEncode,tiffEncoderPixelFormats,tiffEncoderSoftware,tiffPlaneRows,tiffProbeScore} from '@edge-ffmpeg/avcodec';
import type {TiffPicture} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {tiffPipePackets} from '@edge-ffmpeg/containers';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {ExecutionError,FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {prepareImage2Output} from '../../packages/avformat/src/image2-output.js';
import {parseTiffEncoderOptions,tiffEncoderTarget,tiffPacketBytes} from '../../packages/avformat/src/tiff-output.js';
import {parseArgv} from '@edge-ffmpeg/cli';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {LONG,RATIONAL,SHORT,baseline,lzwTiff,noise,packBits,writeTiff} from '../helpers/tiff-synth.js';

const rng=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
/** Bytes with long runs, short runs and noise, the shapes LZW and PackBits treat differently. */
function mixed(length:number,seed:number):Uint8Array{
 const random=rng(seed),out=new Uint8Array(length);
 for(let i=0;i<length;){const kind=random(),n=1+Math.floor(random()*(kind<0.3?200:12)),value=Math.floor(random()*256);for(let k=0;k<n&&i<length;k++,i++)out[i]=kind<0.3?value:kind<0.6?Math.floor(random()*4):Math.floor(random()*256);}
 return out;
}
/** Naive TIFF LZW decoder (TIFF 6.0 section 13): a string table of byte arrays, early change at 2^n - 1 entries. */
function naiveLzwDecode(data:Uint8Array):number[]{
 const out:number[]=[];let bit=0,width=9,table:number[][]=[],previous:number[]|null=null;
 const reset=()=>{table=Array.from({length:258},(_,i)=>i<256?[i]:[]);width=9;previous=null;};
 const read=()=>{let v=0;for(let k=0;k<width;k++){const b=bit>>3<data.length?(data[bit>>3]!>>(7-(bit&7)))&1:0;v=v*2+b;bit++;}return v;};
 reset();
 for(;;){
  if(bit+width>data.length*8)break;
  const code=read();
  if(code===257)break;
  if(code===256){reset();continue;}
  let entry:number[];
  if(code<table.length&&table[code]!.length)entry=table[code]!;
  else if(previous&&code===table.length)entry=[...previous,previous[0]!];
  else throw new Error(`bad code ${code}`);
  out.push(...entry);
  if(previous)table.push([...previous,entry[0]!]);
  previous=entry;
  if(table.length>=(1<<width)-1&&width<12)width++;
 }
 return out;
}
/** Naive PackBits decoder. */
function naivePackBitsDecode(data:Uint8Array):number[]{
 const out:number[]=[];
 for(let i=0;i<data.length;){const n=(data[i++]!<<24)>>24;if(n>=0){for(let k=0;k<=n;k++)out.push(data[i++]!);}else if(n!==-128){const v=data[i++]!;for(let k=0;k<1-n;k++)out.push(v);}}
 return out;
}
/** rle.c restated as a scan: at each position either a run of >= 2 equal bytes (up to 127), or a literal block that
 * stops before a run of >= 2, except that a pair of equal bytes followed by a different byte stays in the literal. */
function naiveRle(data:Uint8Array):number[]{
 const out:number[]=[];let x=0;const w=data.length;
 while(x<w){
  const limit=Math.min(127,w-x);
  let run=1;while(run<limit&&data[x+run]===data[x])run++;
  if(run>1){out.push((257-run)&255,data[x]!);x+=run;continue;}
  let count=1;
  while(count<limit){
   const pos=x+count;
   if(data[pos-1]!==data[pos]){count++;continue;}
   // equal pair at pos-1, pos
   if(count+1<limit&&data[pos]!==data[pos+1]){count++;continue;}
   count--;break;
  }
  out.push(count-1);for(let k=0;k<count;k++)out.push(data[x+k]!);x+=count;
 }
 return out;
}
const encodeWith=(input:Uint8Array)=>{const buffer=new Uint8Array(input.length*2+64),e=new TiffLzwEncoder();e.init(buffer,0,buffer.length);let n=e.encode(input,0,input.length);n+=e.flush();return buffer.slice(0,n);};

describe('TIFF LZW (lzw.c / lzwenc.c, FF_LZW_TIFF)',()=>{
 it('decodes naive TIFF LZW streams and its encoder output decodes with a naive table decoder',()=>{
  for(const [length,seed] of [[1,1],[2,2],[255,3],[256,4],[511,5],[1000,6],[5000,7],[40000,8],[100000,9]] as const){
   const input=mixed(length,seed);
   const decoder=new TiffLzwDecoder(),out=new Uint8Array(length);
   expect(decoder.init(8,lzwTiff(input),0,lzwTiff(input).length)).toBe(true);
   expect(decoder.decode(out,0,length),`naive stream ${length}`).toBe(length);expect(out).toEqual(input);
   const encoded=encodeWith(input);
   expect(naiveLzwDecode(encoded).slice(0,length),`port stream ${length}`).toEqual([...input]);
   const again=new TiffLzwDecoder(),round=new Uint8Array(length);again.init(8,encoded,0,encoded.length);
   expect(again.decode(round,0,length)).toBe(length);expect(round).toEqual(input);
  }
 });
 it('stops at the end code and returns short counts, rejects bad code sizes, and keeps state across calls',()=>{
  const decoder=new TiffLzwDecoder();
  expect(decoder.init(0,new Uint8Array(4),0,4)).toBe(false);expect(decoder.init(12,new Uint8Array(4),0,4)).toBe(false);
  const input=mixed(300,11),stream=encodeWith(input),out=new Uint8Array(400);
  decoder.init(8,stream,0,stream.length);
  expect(decoder.decode(out,0,100)).toBe(100);expect(decoder.decode(out,100,300)).toBe(200);expect(decoder.decode(out,0,10)).toBe(0);
  expect(out.subarray(0,300)).toEqual(input);
  // A code past the next free slot ends the stream.
  decoder.init(8,Uint8Array.from([0x80,0x00,0x7f,0xff,0xff]),0,5);expect(decoder.decode(out,0,10)).toBeLessThan(10);
  const e=new TiffLzwEncoder(),tiny=new Uint8Array(4);e.init(tiny,0,4);expect(e.encode(new Uint8Array(100),0,100)).toBe(-1);
 });
});

describe('TIFF PackBits (rle.c ff_rle_encode)',()=>{
 it('encodes like the restated scan and decodes back, with the out-of-space -1',()=>{
  for(let seed=1;seed<=60;seed++){
   const input=mixed(1+Math.floor(rng(seed)()*700),seed),out=new Uint8Array(input.length*2+4);
   const n=packBitsEncode(out,0,out.length,input,0,input.length);
   expect([...out.subarray(0,n)],`seed ${seed}`).toEqual(naiveRle(input));
   expect(naivePackBitsDecode(out.subarray(0,n))).toEqual([...input]);
  }
  expect(packBitsEncode(new Uint8Array(2),0,2,Uint8Array.from([1,2,3,4]),0,4)).toBe(-1);
  const small=new Uint8Array(4);expect([...small.subarray(0,packBitsEncode(small,0,4,Uint8Array.from([5,5,5]),0,3))]).toEqual([254,5]);
 });
});

/** A minimal independent TIFF reader: entries of IFD0 (tag -> {type, count, values}) and the raw value bytes. */
function readIfd(file:Uint8Array){
 const v=new DataView(file.buffer,file.byteOffset,file.byteLength),le=file[0]===0x49;
 const u16=(at:number)=>v.getUint16(at,le),u32=(at:number)=>v.getUint32(at,le);
 const ifd=u32(4),count=u16(ifd),entries=new Map<number,{type:number;count:number;values:number[];offset:number}>();
 const sizes=[0,1,1,2,4,8];
 for(let i=0;i<count;i++){
  const at=ifd+2+i*12,tag=u16(at),type=u16(at+2),n=u32(at+4),bytes=sizes[type]!*n,offset=bytes<=4?at+8:u32(at+8);
  const values:number[]=[];
  for(let k=0;k<n;k++){if(type===3)values.push(u16(offset+2*k));else if(type===4)values.push(u32(offset+4*k));else if(type===5)values.push(u32(offset+8*k),u32(offset+8*k+4));else values.push(file[offset+k]!);}
  entries.set(tag,{type,count:n,values,offset});
 }
 return {entries,next:u32(ifd+2+count*12),ifd};
}
const frame=(pixelFormat:string,width:number,height:number,planes:Uint8Array[],linesizes:number[]):VideoFrameData=>({width,height,pixelFormat,planes,linesizes,pts:null,metadata:{}});

describe('TIFF encoder (tiffenc.c encode_frame)',()=>{
 it('writes the directory entries, strips and out-of-line values in tiffenc.c order',()=>{
  const w=37,h=21,data=noise(w*h*3,1);
  for(const compression of ['raw','packbits','lzw'] as const)for(const bitexact of [false,true]){
   const file=encodeTiff(frame('rgb24',w,h,[data],[w*3]),{compression,bitexact,maxPacketBytes:1<<20});
   const {entries,next}=readIfd(file);
   expect([...entries.keys()]).toEqual([0xfe,0x100,0x101,0x102,0x103,0x106,0x111,0x115,0x116,0x117,0x11a,0x11b,0x128,...bitexact?[]:[0x131]]);
   expect(next).toBe(0);
   expect(entries.get(0x102)!.values).toEqual([8,8,8]);expect(entries.get(0x103)!.values).toEqual([compression==='raw'?1:compression==='lzw'?5:32773]);
   const rps=compression==='lzw'?h:Math.max(Math.floor(8192/(((w*24)>>3)+1)),1);
   expect(entries.get(0x116)!.values).toEqual([rps]);
   expect(entries.get(0x11a)!.values).toEqual([72,1]);expect(entries.get(0x128)!.values).toEqual([2]);
   if(!bitexact)expect(new TextDecoder().decode(file.subarray(entries.get(0x131)!.offset,entries.get(0x131)!.offset+entries.get(0x131)!.count))).toBe(tiffEncoderSoftware+'\0');
   // Every strip decodes back to the source rows.
   const offsets=entries.get(0x111)!.values,sizes=entries.get(0x117)!.values,rows:number[]=[];
   offsets.forEach((offset,index)=>{const strip=file.subarray(offset,offset+sizes[index]!);rows.push(...(compression==='raw'?[...strip]:compression==='packbits'?naivePackBitsDecode(strip):naiveLzwDecode(strip)));});
   expect(rows.slice(0,w*h*3)).toEqual([...data]);
  }
 });
 it('writes alpha, palette, monochrome, YCbCr, resolution and byte-swapped layouts',()=>{
  const ya=encodeTiff(frame('ya8',3,2,[noise(12,2)],[6]),{compression:'raw',bitexact:true,maxPacketBytes:1<<20});
  expect(readIfd(ya).entries.get(0x152)!.values).toEqual([2]);expect(readIfd(ya).entries.get(0x106)!.values).toEqual([1]);
  const palette=noise(1024,3),pal=encodeTiff(frame('pal8',4,2,[noise(8,4),palette],[4,1024]),{compression:'raw',bitexact:true,maxPacketBytes:1<<20});
  const map=readIfd(pal).entries.get(0x140)!.values;
  expect(map.length).toBe(768);for(const i of [0,17,255]){expect(map[i]).toBe(palette[4*i+2]!*257);expect(map[256+i]).toBe(palette[4*i+1]!*257);expect(map[512+i]).toBe(palette[4*i]!*257);}
  expect(readIfd(encodeTiff(frame('monow',9,2,[noise(4,5)],[2]),{compression:'raw',bitexact:true,maxPacketBytes:1<<20})).entries.get(0x106)!.values).toEqual([0]);
  // yuv420p: each 2x2 block as four luma samples (edges repeated) then Cb and Cr.
  const w=3,h=3,y=Uint8Array.from({length:9},(_,i)=>i),u=Uint8Array.from([100,101,102,103]),vv=Uint8Array.from([200,201,202,203]);
  const yuv=encodeTiff(frame('yuv420p',w,h,[y,u,vv],[3,2,2]),{compression:'raw',bitexact:true,maxPacketBytes:1<<20}),ifd=readIfd(yuv).entries;
  expect(ifd.get(0x212)!.values).toEqual([2,2]);expect(ifd.get(0x214)!.values).toEqual([15,1,235,1,128,1,240,1,128,1,240,1]);
  const strip=yuv.subarray(ifd.get(0x111)!.values[0]!,ifd.get(0x111)!.values[0]!+ifd.get(0x117)!.values[0]!);
  expect([...strip]).toEqual([0,1,3,4,100,200,2,2,5,5,101,201,6,7,6,7,102,202,8,8,8,8,103,203]);
  // YResolution scaled by the sample aspect ratio (av_mul_q, reduced).
  const sar=readIfd(encodeTiff(frame('gray',2,2,[noise(4,6)],[2]),{compression:'raw',bitexact:true,dpi:300,sampleAspectRatio:{num:16n,den:6n},maxPacketBytes:1<<20})).entries;
  expect(sar.get(0x11a)!.values).toEqual([300,1]);expect(sar.get(0x11b)!.values).toEqual([800,1]);
  // rgb48be input swapped to rgb48le samples.
  const be=Uint8Array.from([1,2,3,4,5,6]),swapped=encodeTiff(frame('rgb48be',1,1,[be],[6]),{compression:'raw',bitexact:true,swap16:true,maxPacketBytes:1<<20}),e=readIfd(swapped).entries;
  expect([...swapped.subarray(e.get(0x111)!.values[0]!,e.get(0x111)!.values[0]!+6)]).toEqual([2,1,4,3,6,5]);expect(e.get(0x102)!.values).toEqual([16,16,16]);
  expect(()=>encodeTiff(frame('bgr24',1,1,[be],[3]),{compression:'raw',bitexact:true,maxPacketBytes:1<<20})).toThrow(/does not take bgr24/);
  expect(()=>encodeTiff(frame('rgb24',100,100,[noise(30000,1)],[300]),{compression:'raw',bitexact:true,maxPacketBytes:1000})).toThrow(/budget/);
  expect(tiffEncoderPixelFormats).toEqual(['rgb24','rgb48le','pal8','rgba','rgba64le','gray','ya8','gray16le','ya16le','monob','monow','yuv420p','yuv422p','yuv440p','yuv444p','yuv410p','yuv411p']);
 });
 it('parses the encoder options and picks the negotiated formats',()=>{
  const opts=(...pairs:string[])=>parseTiffEncoderOptions(pairs.reduce<{name:string;value:string}[]>((list,item,index)=>index%2?list:[...list,{name:item,value:pairs[index+1]!}],[]),'darwin-arm64');
  expect(opts()).toEqual({compression:'packbits',dpi:72});
  expect(opts('-compression_algo','lzw','-dpi','300')).toEqual({compression:'lzw',dpi:300});
  expect(opts('-compression_algo','raw*5','-compression_algo','1')).toEqual({compression:'raw',dpi:72});
  expect(opts('-compression_algo','lzw')).toEqual({compression:'lzw',dpi:72});expect(opts('-compression_algo','5').compression).toBe('lzw');
  expect(opts('-dpi','max').dpi).toBe(65536);expect(opts('-dpi','2.5').dpi).toBe(2);
  const status=(fn:()=>unknown)=>{try{fn();}catch(error){return error instanceof ExecutionError?[error.code,error.exitCode]:String(error);}return 'ok';};
  expect(status(()=>opts('-dpi','0'))).toEqual(['invalid-arguments',222]);
  expect(status(()=>opts('-compression_algo','40000'))).toEqual(['invalid-arguments',222]);
  expect(status(()=>opts('-compression_algo','nope'))).toEqual(['invalid-arguments',234]);
  expect(status(()=>opts('-compression_algo','deflate'))[0]).toBe('unsupported-command');
  expect(status(()=>opts('-compression_algo','2'))[0]).toBe('unsupported-command');
  expect(tiffEncoderTarget('bgr24')).toEqual({pixelFormat:'rgb24',swap16:false});expect(tiffEncoderTarget('rgba64be')).toEqual({pixelFormat:'rgba64le',swap16:true});
  expect(tiffEncoderTarget('yuva420p')?.pixelFormat).toBe('rgba');expect(tiffEncoderTarget('bgr444be')?.pixelFormat).toBe('rgb24');expect(tiffEncoderTarget('yuv420p10le')).toBeNull();
  expect(tiffPacketBytes('yuv420p',3,3)).toBe(3*(((2*12*4)+7)>>3)*2+12+16384);expect(tiffPacketBytes('rgb24',10,2)).toBe(2*30*2+8+16384);
  expect(prepareImage2Output(parseArgv(['-f','rawvideo','-s','2x2','-i','/in','/x%d.tif']),'darwin-arm64')!.request.codec).toBe('tiff');
  expect(prepareImage2Output(parseArgv(['-f','rawvideo','-s','2x2','-i','/in','/x.TIFF']),'darwin-arm64')!.request.codec).toBe('tiff');
 });
});

/** The visible bytes of a decoded picture, plane after plane. */
const visible=(picture:TiffPicture)=>tiffPlaneRows(picture.pixelFormat,picture.width,picture.height).flatMap(([bytes,rows],index)=>{const out:number[]=[];for(let y=0;y<rows;y++)out.push(...picture.planes[index]!.subarray(y*picture.linesizes[index]!,y*picture.linesizes[index]!+bytes));return out;});
const decode=(file:Uint8Array,maxFrameBytes=1<<22)=>createTiffDecoder({maxFrameBytes}).decode(file);
const pack=(values:readonly number[],width:number,bits:number)=>{const rowBytes=(width*bits+7)>>3,rows=values.length/width,out=new Uint8Array(rowBytes*rows);for(let y=0;y<rows;y++)for(let x=0;x<width;x++){const bit=x*bits;out[y*rowBytes+(bit>>3)]!|=values[y*width+x]!<<(8-bits-(bit&7));}return out;};

describe('TIFF decoder (tiff.c decode_frame)',()=>{
 it('expands sub-byte palette indices, converts the palette and generates the grey palette',()=>{
  for(const bits of [1,2,4]){
   const w=11,h=3,values=Array.from({length:w*h},(_,i)=>(i*5+1)%(1<<bits)),map:number[]=[];
   for(let c=0;c<3;c++)for(let i=0;i<(1<<bits);i++)map.push((i*1000+c*300)&0xffff);
   const picture=decode(writeTiff(bits%2===0,[{entries:baseline({width:w,height:h,bits:[bits],photometric:3,palette:map}),strips:[pack(values,w,bits)]}]));
   expect(picture.pixelFormat).toBe('pal8');expect(visible(picture).slice(0,w*h)).toEqual(values);
   const pal=picture.planes[1]!;for(let i=0;i<(1<<bits);i++)expect([...pal.subarray(4*i,4*i+4)]).toEqual([map[2*(1<<bits)+i]!>>8,map[(1<<bits)+i]!>>8,map[i]!>>8,255]);
   expect(picture.paletteEntries).toBe(256);expect(picture.generatedPalette).toBe(false);
  }
  const grey=decode(writeTiff(true,[{entries:baseline({width:5,height:1,bits:[2],photometric:1}),strips:[pack([0,1,2,3,1],5,2)]}]));
  expect(grey.generatedPalette).toBe(true);expect(grey.paletteEntries).toBe(4);
  expect([...grey.planes[1]!.subarray(0,20)]).toEqual([0,0,0,255,85,85,85,255,170,170,170,255,255,255,255,255,0,0,0,0]);
  expect(decode(writeTiff(true,[{entries:baseline({width:9,height:2,bits:[1],photometric:1}),strips:[noise(4,1)]}])).pixelFormat).toBe('monob');
 });
 it('applies WhiteIsZero, the horizontal predictor, the planar order, 12-bit unpacking and the resolution aspect',()=>{
  const w=6,h=2,data=noise(w*h*8,7);
  const white=decode(writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:0}),strips:[data.subarray(0,w*h)]}]));
  expect(visible(white)).toEqual([...data.subarray(0,w*h)].map(v=>255-v));
  const palWhite=decode(writeTiff(true,[{entries:baseline({width:4,height:1,bits:[4],photometric:0,palette:Array(48).fill(0)}),strips:[Uint8Array.from([0x12,0xf0])]}]));
  expect(visible(palWhite).slice(0,4)).toEqual([14,13,0,15]);
  const p8=decode(writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8,8,8],photometric:2,predictor:2,rowsPerStrip:h}),strips:[data.subarray(0,w*h*3)]}]));
  const expected8:number[]=[];for(let y=0;y<h;y++)for(let x=0;x<w*3;x++){const at=y*w*3+x;expected8.push(x<3?data[at]!:(expected8[at-3]!+data[at]!)&255);}
  expect(visible(p8)).toEqual(expected8);
  for(const le of [true,false]){
   const p16=decode(writeTiff(le,[{entries:baseline({width:w,height:h,bits:[16],photometric:1,predictor:2}),strips:[data.subarray(0,w*h*2)]}]));
   expect(p16.pixelFormat).toBe(le?'gray16le':'gray16be');
   const sample=(bytes:ArrayLike<number>,i:number)=>le?bytes[2*i]!|(bytes[2*i+1]!<<8):(bytes[2*i]!<<8)|bytes[2*i+1]!,out=visible(p16),samples:number[]=[];
   for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=y*w+x;samples.push(x===0?sample(data,i):(samples[i-1]!+sample(data,i))&0xffff);}
   expect(Array.from({length:w*h},(_,i)=>sample(out,i))).toEqual(samples);
  }
  const planar=decode(writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8,8,8,8],photometric:2,planar:true,rowsPerStrip:h}),strips:[0,1,2,3].map(p=>data.subarray(p*w*h,(p+1)*w*h))}]));
  expect(planar.pixelFormat).toBe('gbrap');
  expect(visible(planar)).toEqual([...data.subarray(w*h,2*w*h),...data.subarray(2*w*h,3*w*h),...data.subarray(0,w*h),...data.subarray(3*w*h,4*w*h)]);
  const g12=decode(writeTiff(true,[{entries:baseline({width:3,height:1,bits:[12],photometric:1}),strips:[Uint8Array.from([0xab,0xcd,0xef,0x12,0x34])]}]));
  expect(g12.pixelFormat).toBe('gray12le');expect(visible(g12)).toEqual([0xbc,0x0a,0xef,0x0d,0x23,0x01]);
  const sar=decode(writeTiff(true,[{entries:baseline({width:2,height:1,bits:[8],photometric:1,extra:[{tag:0x11a,type:RATIONAL,value:[300,1]},{tag:0x11b,type:RATIONAL,value:[200,1]}]}),strips:[noise(2,1)]}]));
  expect(sar.sampleAspectRatio).toEqual({num:2n,den:3n});
 });
 it('reports Native statuses, refusals, partial pictures, the codec context and budgets',()=>{
  const w=4,h=2,px=noise(w*h,3);
  const status=(file:Uint8Array)=>{try{decode(file);return 'ok';}catch(error){return error instanceof TiffDecodeError?error.status:error instanceof TiffUnsupportedError?'unsupported':error instanceof TiffBudgetError?'budget':String(error);}};
  const gray=(extra:Parameters<typeof baseline>[0]['extra']=[],compression=1,photometric=1)=>writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric,compression,extra}),strips:[px]}]);
  expect(status(Uint8Array.from([0x49,0x49,42,0]))).toBe('INVALIDDATA');
  expect(status(gray([],32946))).toBe('ENOSYS');expect(status(gray([],8))).toBe('ENOSYS');expect(status(gray([],34925))).toBe('ENOSYS');
  expect(status(gray([],9))).toBe('INVALIDDATA');expect(status(gray([],1,4))).toBe('PATCHWELCOME');expect(status(gray([],1,99))).toBe('INVALIDDATA');
  for(const [compression,photometric] of [[7,2],[6,2],[3,0],[4,0],[2,0],[1,5],[1,6],[1,32803]])expect(status(gray([],compression,photometric))).toBe('unsupported');
  expect(status(gray([{tag:0x87af,type:SHORT,value:[1,1,0,0]}]))).toBe('unsupported');expect(status(gray([{tag:0xc612,type:1,value:[1,4,0,0]}]))).toBe('unsupported');
  expect(status(writeTiff(true,[{entries:baseline({width:w,height:h,bits:[32,32,32],photometric:2,rowsPerStrip:h}),strips:[noise(96,1)]}]))).toBe('unsupported');
  expect(status(writeTiff(true,[{entries:baseline({width:0,height:h,bits:[8],photometric:1}),strips:[px]}]))).toBe('EINVAL');
  expect(status(writeTiff(true,[{entries:[{tag:0x101,type:LONG,value:[h]},{tag:0x100,type:LONG,value:[w]}],strips:[px],unsorted:true}]))).toBe('INVALIDDATA');
  expect(status(writeTiff(true,[{entries:baseline({width:1000,height:1000,bits:[8],photometric:1}),strips:[px]}]))).toBe('ok');
  expect(()=>decode(writeTiff(true,[{entries:baseline({width:1000,height:1000,bits:[8],photometric:1}),strips:[px]}]),1000)).toThrow(TiffBudgetError);
  // A short strip: the rows after it stay zero and the picture is incomplete; tiles decode no data at all.
  const partial=decode(writeTiff(true,[{entries:baseline({width:w,height:4,bits:[8],photometric:1,rowsPerStrip:2}),strips:[px,noise(3,1)]}]));
  expect(partial.complete).toBe(false);expect(visible(partial)).toEqual([...px,...Array(8).fill(0)]);
  const tiles=decode(writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1}),{tag:0x142,type:LONG,value:[16]},{tag:0x143,type:LONG,value:[16]}],strips:[noise(256,1)],stripTags:{offsets:0x144,sizes:0x145}}]));
  expect(tiles.complete).toBe(false);expect(visible(tiles)).toEqual(Array(w*h).fill(0));
  // The codec context keeps the pixel format and size of a packet that failed after init_image.
  const decoder=createTiffDecoder({maxFrameBytes:1<<20});
  expect(()=>decoder.decode(writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8,8,8],photometric:2,rowsPerStrip:1}),{tag:0x111,type:LONG,value:[8,99999]},{tag:0x117,type:LONG,value:[12,12]}],strips:[noise(24,1)],stripTags:false}]))).toThrow(TiffDecodeError);
  expect(decoder.context).toMatchObject({width:w,height:h,pixelFormat:'rgb24'});
  // A thumbnail IFD0 decodes its SubIFD; PackBits and LZW strips decode like the raw one.
  const sub=decode(writeTiff(true,[{entries:[...baseline({width:2,height:1,bits:[8],photometric:1}),{tag:0xfe,type:LONG,value:[1]},{tag:0x14a,type:LONG,value:{ifd:1}}],strips:[noise(2,1)]},{entries:baseline({width:w,height:h,bits:[8],photometric:1}),strips:[px]}]));
  expect([sub.width,sub.height]).toEqual([w,h]);expect(visible(sub)).toEqual([...px]);
  expect(visible(decode(writeTiff(false,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:0x8005}),strips:[packBits(px,w)]}])))).toEqual([...px]);
  expect(visible(decode(writeTiff(false,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:5}),strips:[lzwTiff(px)]}])))).toEqual([...px]);
  const aborted=new AbortController();aborted.abort();
  expect(()=>createTiffDecoder({maxFrameBytes:1<<20,signal:aborted.signal}).decode(gray())).toThrow();
  expect(tiffProbeScore(Uint8Array.from([0x49,0x49,0x2a,0]))).toBe(51);expect(tiffProbeScore(Uint8Array.from([0x4d,0x4d,0,0x2a]))).toBe(51);expect(tiffProbeScore(Uint8Array.from([0x49,0x49,0,0x2a]))).toBe(0);
 });
});

describe('tiff_pipe demuxer and command routing',()=>{
 const handle=(data:Uint8Array,chunk=7):ReadHandle=>({size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,chunk));}});
 it('reads the whole input as one packet (none when empty) within the packet budget',async()=>{
  const signal=new AbortController().signal,data=noise(100,1),packets=[];
  for await(const packet of tiffPipePackets('/a.tif',handle(data),{frameRate:{num:10n,den:1n},maxPacketBytes:1000,maxReadBytes:16,signal}))packets.push(packet);
  expect(packets.length).toBe(1);expect(packets[0]!.data).toEqual(data);expect(packets[0]!.timeBase).toEqual({num:1n,den:10n});expect([packets[0]!.pts,packets[0]!.duration]).toEqual([0n,1n]);
  const none=[];for await(const packet of tiffPipePackets('/e.tif',handle(new Uint8Array(0)),{frameRate:{num:25n,den:1n},maxPacketBytes:1000,maxReadBytes:16,signal}))none.push(packet);
  expect(none).toEqual([]);
  await expect((async()=>{for await(const packet of tiffPipePackets('/b.tif',handle(data),{frameRate:{num:25n,den:1n},maxPacketBytes:50,maxReadBytes:16,signal}))void packet;})()).rejects.toThrow(/packet budget/);
 });
 const root=mkdtempSync(join(tmpdir(),'edge-tiff-unit-'));
 afterAll(()=>rmSync(root,{recursive:true,force:true}));
 writeFileSync(join(root,'a.tif'),readFileSync(resolve('tests/fixtures/tiff/rgb24-lzw2.tif')));
 writeFileSync(join(root,'image.bin'),readFileSync(resolve('tests/fixtures/tiff/gray-be.tif')));
 writeFileSync(join(root,'junk.tif'),Uint8Array.from([1,2,3,4,5,6,7,8]));
 writeFileSync(join(root,'jpeg.tif'),writeTiff(true,[{entries:baseline({width:2,height:2,bits:[8,8,8],photometric:2,compression:7,rowsPerStrip:2}),strips:[noise(12,1)]}]));
 const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000};
 const exec=async(args:readonly string[])=>{const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});return new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'aarch64'}),budget}).exec(args);};
 const message=(result:Awaited<ReturnType<typeof exec>>)=>String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message);
 it('decodes probed inputs and refuses unported options and content before writing',async()=>{
  const ok=await exec(['-y','-i','/a.tif','-f','framemd5','/ok.md5']);expect(ok.exitCode).toBe(0);expect(readFileSync(join(root,'ok.md5'),'utf8')).toContain('#dimensions 0: 31x19');
  const probed=await exec(['-y','-i','/image.bin','-f','framecrc','/ok.crc']);expect(probed.exitCode).toBe(0);expect(readFileSync(join(root,'ok.crc'),'utf8')).toContain('#codec_id 0: rawvideo');
  const cases:[readonly string[],RegExp][]=[
   [['-f','tiff_pipe','-loop','1','-i','/a.tif','-f','framemd5','/b.md5'],/tiff_pipe -loop/],
   [['-f','tiff_pipe','-frame_size','10','-i','/a.tif','-f','framemd5','/c.md5'],/tiff_pipe -frame_size/],
   [['-f','tiff_pipe','-c:v','png','-i','/a.tif','-f','framemd5','/d.md5'],/png decoder/],
   [['-f','tiff_pipe','-start_number','3','-i','/a.tif','-f','framemd5','/e.md5'],/Unsupported tiff_pipe input option/],
   [['-i','/junk.tif','-f','framemd5','/f.md5'],/tiff_probe does not claim/],
   [['-i','/jpeg.tif','-f','framemd5','/g.md5'],/JPEG/],
   [['-i','/a.tif','-vf','hflip','-f','framemd5','/h.md5'],/Unsupported output option/],
   [['-i','/a.tif','-c:v','tiff','-f','image2pipe','/i.bin'],/image encoder/],
   [['-subimage','1','-i','/a.tif','-f','framemd5','/j.md5'],/Unsupported/],
  ];
  for(const [args,pattern] of cases){
   const result=await exec(['-y',...args]);
   expect(result.exitCode,args.join(' ')).toBe(1);expect(message(result),args.join(' ')).toMatch(pattern);
   expect(existsSync(join(root,args.at(-1)!.slice(1))),args.join(' ')).toBe(false);
  }
 });
});
