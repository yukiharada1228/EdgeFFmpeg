// SPDX-License-Identifier: LGPL-2.1-or-later
// Baseline MJPEG encoder for 8-bit 4:2:0, 4:2:2 and 4:4:4 pictures with a fixed quantizer, adapted from the
// pinned FFmpeg 9.0.2 sources: libavcodec/mjpegenc.c (record_block/encode_block, mjpeg_encode_mb,
// mjpeg_build_optimal_huffman, ff_mjpeg_encode_stuffing), libavcodec/mjpegenc_common.c
// (ff_mjpeg_encode_picture_header, jpeg_put_comments, jpeg_table_header, ff_mjpeg_init_hvsample,
// ff_mjpeg_escape_FF, ff_mjpeg_encode_dc, ff_mjpeg_encode_picture_trailer), the intra path of
// libavcodec/mpegvideo_enc.c (update_qscale, the MJPEG matrix scaling of encode_picture, ff_convert_matrix,
// encode_mb_internal with emulated_edge_mc, dct_quantize_c, clip_coeffs) and libavcodec/put_bits.h.
// See ../NOTICE-MJPEG.
import type {MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {fdctNeon,jpegFdctIslow8} from './mjpeg-fdct.js';
import {buildHuffmanCodes,optimalHuffmanTable} from './mjpeg-huffman-encode.js';
import {mjpegBitsAcChrominance,mjpegBitsAcLuminance,mjpegBitsDcChrominance,mjpegBitsDcLuminance,mjpegValAcChrominance,mjpegValAcLuminance,mjpegValDc,zigzagDirect} from './mjpeg-tables.js';
export class MjpegEncoderError extends Error {}
/** LIBAVCODEC_IDENT of the pinned build, written as the COM segment unless bitexact. */
export const mjpegEncoderIdent='Lavc63.1.102';
/** FF_QP2LAMBDA. */
export const ffQp2Lambda=118;
/** ff_mpeg1_default_intra_matrix (natural order). */
const mpeg1DefaultIntraMatrix=Uint16Array.of(
 8,16,19,22,26,27,29,34,16,16,22,24,27,29,34,37,19,22,26,27,29,34,34,38,22,22,26,27,29,34,37,40,
 22,26,27,29,32,35,40,48,26,27,29,32,35,40,48,58,26,27,29,34,38,46,56,69,27,29,35,38,46,56,69,83);
/** Pixel formats the encoder lists (CODEC_PIXFMTS of ff_mjpeg_encoder). */
export const mjpegEncoderPixelFormats:readonly string[]=Object.freeze(['yuvj420p','yuvj422p','yuvj444p','yuv420p','yuv422p','yuv444p']);
export type MjpegHuffman='default'|'optimal';
/** fdct=auto resolves to ff_fdct_neon on the AArch64 reference, ff_jpeg_fdct_islow_8 without NEON (-cpuflags 0) or for dct=int. */
export type MjpegForwardDct='neon'|'islow';
export interface MjpegEncoderOptions {
 /** The encoder's qscale after update_qscale (mjpegQscale). */
 readonly qscale:number;
 readonly huffman:MjpegHuffman;
 readonly fdct:MjpegForwardDct;
 /** AV_CODEC_FLAG_BITEXACT: no LIBAVCODEC_IDENT comment. */
 readonly bitexact:boolean;
 /** avctx->sample_aspect_ratio: a JFIF APP0 is written when both terms are positive. */
 readonly sampleAspectRatio?:Rational;
 /** avctx->color_range: MPEG (or unspecified on yuv4xxp) adds the CS=ITU601 comment. Defaults to JPEG. */
 readonly colorRange?:'jpeg'|'mpeg'|'unspecified';
 readonly forceDuplicatedMatrix?:boolean;
 readonly maxFrameBytes:number;
 readonly maxPacketBytes:number;
 readonly signal?:AbortSignal;
}
/**
 * update_qscale for a fixed quantizer: global_quality (FF_QP2LAMBDA * -q:v, truncated) is the lambda,
 * qscale = (lambda * 139 + FF_LAMBDA_SCALE * 64) >> (FF_LAMBDA_SHIFT + 7), clipped to [qmin, qmax].
 */
export function mjpegQscale(globalQuality:number,qmin:number,qmax:number):number{
 if(!Number.isInteger(globalQuality)||!Number.isInteger(qmin)||!Number.isInteger(qmax))throw new MjpegEncoderError('Invalid MJPEG quantizer');
 const q=Number((BigInt(globalQuality)*139n+8192n)>>14n);
 return Math.min(Math.max(q,qmin),qmax);
}
/** The luma and chroma quantizer tables written to DQT: clip_uint8(default * qscale >> 3), DC 8. */
export function mjpegQuantMatrix(qscale:number):Uint16Array{
 const matrix=new Uint16Array(64);matrix[0]=8;
 for(let i=1;i<64;i++)matrix[i]=Math.min(255,Math.max(0,(mpeg1DefaultIntraMatrix[i]!*qscale)>>3));
 return matrix;
}
const QMAT_SHIFT=21,QUANT_BIAS_SHIFT=8,intraQuantBias=3<<(QUANT_BIAS_SHIFT-3),maxQcoeff=1023,minQcoeff=-1023;
/** big-endian PutBitContext. */
class BitWriter {
 data:Uint8Array;length=0;private accumulator=0;private bits=0;
 constructor(capacity:number,private readonly limit:number){this.data=new Uint8Array(Math.min(Math.max(capacity,64),limit));}
 private byte(value:number){
  if(this.length>=this.data.length){if(this.length>=this.limit)throw new MjpegEncoderError('MJPEG packet exceeds allocation budget');const next=new Uint8Array(Math.min(this.limit,this.data.length*2));next.set(this.data);this.data=next;}
  this.data[this.length++]=value;
 }
 put(count:number,value:number){
  for(let bit=count-1;bit>=0;bit--){
   this.accumulator=(this.accumulator<<1)|((value>>>bit)&1);
   if(++this.bits===8){this.byte(this.accumulator);this.accumulator=0;this.bits=0;}
  }
 }
 /** put_sbits: the low n bits of a signed value. */
 putSigned(count:number,value:number){this.put(count,value&((1<<count)-1));}
 get bitCount(){return this.length*8+this.bits;}
 /** put_bits with the (8 - n) one bits ff_mjpeg_escape_FF pads with, then a flush. */
 padOnes(){const pad=(8-this.bits)&7;if(pad)this.put(pad,(1<<pad)-1);}
 marker(code:number){this.put(8,0xff);this.put(8,code);}
 reserve(){const at=this.length;this.put(16,0);return at;}
 patch16(at:number,value:number){this.data[at]=value>>8;this.data[at+1]=value&255;}
 string(text:string){for(let i=0;i<text.length;i++)this.put(8,text.charCodeAt(i));this.put(8,0);}
}
interface Layout {readonly chroma:420|422|444;readonly hsample:readonly number[];readonly vsample:readonly number[];readonly blocks:number}
function layoutOf(pixelFormat:string):Layout{
 switch(pixelFormat){
  case 'yuv420p':case 'yuvj420p':return {chroma:420,hsample:[2,1,1],vsample:[2,1,1],blocks:6};
  case 'yuv422p':case 'yuvj422p':return {chroma:422,hsample:[2,1,1],vsample:[2,2,2],blocks:8};
  case 'yuv444p':case 'yuvj444p':return {chroma:444,hsample:[1,1,1],vsample:[2,2,2],blocks:12};
  default:throw new MjpegEncoderError(`The MJPEG encoder does not support ${pixelFormat}`);
 }
}
/** ff_convert_matrix for qscale 8 (qscale2 16): qmat = (2 << QMAT_SHIFT) / (16 * matrix). */
function quantizerOf(matrix:Uint16Array):Int32Array{
 const qmat=new Int32Array(64);
 for(let i=0;i<64;i++)qmat[i]=Math.floor((2*2**QMAT_SHIFT)/(16*matrix[i]!));
 return qmat;
}
/** dct_quantize_c for an intra block at qscale 8 (DC divisor 8 << 3) followed by clip_coeffs; returns last_non_zero. */
function quantize(block:Int16Array,qmat:Int32Array,fdct:MjpegForwardDct):number{
 if(fdct==='neon')fdctNeon(block);else jpegFdctIslow8(block);
 block[0]=Math.trunc((block[0]!+32)/64);
 const bias=intraQuantBias*(1<<(QMAT_SHIFT-QUANT_BIAS_SHIFT)),threshold1=(1<<QMAT_SHIFT)-bias-1;
 let lastNonZero=0,max=0;
 for(let i=63;i>=1;i--){
  const j=zigzagDirect[i]!,level=block[j]!*qmat[j]!;
  if(level>threshold1||level< -threshold1){lastNonZero=i;break;}
  block[j]=0;
 }
 for(let i=1;i<=lastNonZero;i++){
  const j=zigzagDirect[i]!;let level=block[j]!*qmat[j]!;
  if(level>threshold1||level< -threshold1){
   if(level>0){level=Math.floor((bias+level)/2**QMAT_SHIFT);block[j]=level;}
   else{level=Math.floor((bias-level)/2**QMAT_SHIFT);block[j]=-level;}
   max|=level;
  }else block[j]=0;
 }
 if(maxQcoeff<max)for(let i=1;i<=lastNonZero;i++){const j=zigzagDirect[i]!,level=block[j]!;block[j]=level>maxQcoeff?maxQcoeff:level<minQcoeff?minQcoeff:level;}
 return lastNonZero;
}
/** av_log2_16bit(v) + 1 for 1 <= v <= 65535. */
const magnitudeBits=(value:number)=>32-Math.clz32(value);
/** The Huffman symbols of one picture in coding order, as mjpeg_encode_coef records them (table, code, mantissa). */
class SymbolBuffer {
 table:Uint8Array;code:Uint8Array;mant:Int32Array;count=0;
 constructor(capacity:number){this.table=new Uint8Array(capacity);this.code=new Uint8Array(capacity);this.mant=new Int32Array(capacity);}
 push(table:number,code:number,mant=0){this.table[this.count]=table;this.code[this.count]=code;this.mant[this.count]=mant;this.count++;}
 coefficient(table:number,value:number,run:number){
  if(value===0){this.push(table,0);return;}
  let mant=value,magnitude=value;if(value<0){magnitude=-value;mant--;}
  this.push(table,(run<<4)|magnitudeBits(magnitude),mant);
 }
}
function recordBlock(symbols:SymbolBuffer,block:Int16Array,n:number,lastIndex:number,lastDc:Int32Array):void{
 const component=n<=3?0:(n&1)+1,dcTable=n<=3?0:1,dc=block[0]!;
 symbols.coefficient(dcTable,dc-lastDc[component]!,0);lastDc[component]=dc;
 const acTable=dcTable|2;let run=0;
 for(let i=1;i<=lastIndex;i++){
  const value=block[zigzagDirect[i]!]!;
  if(value===0)run++;
  else{while(run>=16){symbols.push(acTable,0xf0);run-=16;}symbols.coefficient(acTable,value,run);run=0;}
 }
 if(lastIndex<63||run!==0)symbols.push(acTable,0);
}
function planeCheck(frame:VideoFrameData,layout:Layout,maxFrameBytes:number):void{
 if(frame.planes.length!==3||frame.linesizes.length!==3)throw new MjpegEncoderError('Invalid MJPEG input plane count');
 const cw=layout.chroma===444?frame.width:(frame.width+1)>>1,ch=layout.chroma===420?(frame.height+1)>>1:frame.height;let resident=0;
 for(let p=0;p<3;p++){
  const plane=frame.planes[p],stride=frame.linesizes[p]!,w=p?cw:frame.width,h=p?ch:frame.height;
  if(!(plane instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<w||plane.length<stride*(h-1)+w)throw new MjpegEncoderError('Invalid MJPEG input stride or storage');
  resident+=plane.length;
 }
 if(resident>maxFrameBytes)throw new MjpegEncoderError('MJPEG frame exceeds allocation budget');
}
/** Encodes one picture into a complete JPEG (SOI..EOI) packet, as ff_mpv_encode_picture does for the mjpeg encoder. */
export function encodeMjpeg(frame:VideoFrameData,options:MjpegEncoderOptions):MediaPacket{
 const signal=options.signal;signal?.throwIfAborted();
 for(const value of [options.maxFrameBytes,options.maxPacketBytes])if(!Number.isSafeInteger(value)||value<1||value>2147483647)throw new MjpegEncoderError('Invalid MJPEG resource budget');
 if(!Number.isInteger(options.qscale)||options.qscale<1||options.qscale>1024)throw new MjpegEncoderError('Invalid MJPEG qscale');
 if(options.huffman!=='default'&&options.huffman!=='optimal')throw new MjpegEncoderError('Invalid MJPEG Huffman strategy');
 if(options.fdct!=='neon'&&options.fdct!=='islow')throw new MjpegEncoderError('Invalid MJPEG forward DCT');
 const layout=layoutOf(frame.pixelFormat),{width,height}=frame;
 if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1)throw new MjpegEncoderError('Invalid MJPEG picture size');
 if(width>65500||height>65500)throw new MjpegEncoderError('JPEG does not support resolutions above 65500x65500');
 planeCheck(frame,layout,options.maxFrameBytes);
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new MjpegEncoderError('Invalid MJPEG timestamp');
 const matrix=mjpegQuantMatrix(options.qscale),qmat=quantizerOf(matrix);
 const mbWidth=(width+15)>>4,mbHeight=(height+15)>>4,cw=layout.chroma===444?width:(width+1)>>1,ch=layout.chroma===420?(height+1)>>1:height;
 const blockWidth=layout.chroma===444?16:8,blockHeight=layout.chroma===420?8:16;
 // At most 64 symbols per block (alloc_huffman).
 const symbols=new SymbolBuffer(mbWidth*mbHeight*layout.blocks*64);
 const blocks=Array.from({length:layout.blocks},()=>new Int16Array(64)),last=new Int32Array(layout.blocks),lastDc=Int32Array.of(128,128,128);
 // get_pixels from the picture, or from emulated_edge_mc's clamped copy when the macroblock crosses the luma edge.
 const fetch=(target:Int16Array,plane:number,x0:number,y0:number,w:number,h:number)=>{
  const data=frame.planes[plane]!,stride=frame.linesizes[plane]!;
  for(let y=0;y<8;y++){const row=Math.min(y0+y,h-1)*stride;for(let x=0;x<8;x++)target[y*8+x]=data[row+Math.min(x0+x,w-1)]!;}
 };
 for(let mbY=0;mbY<mbHeight;mbY++){
  signal?.throwIfAborted();
  for(let mbX=0;mbX<mbWidth;mbX++){
   const lx=mbX*16,ly=mbY*16,cx=mbX*blockWidth,cy=mbY*blockHeight;
   fetch(blocks[0]!,0,lx,ly,width,height);fetch(blocks[1]!,0,lx+8,ly,width,height);fetch(blocks[2]!,0,lx,ly+8,width,height);fetch(blocks[3]!,0,lx+8,ly+8,width,height);
   fetch(blocks[4]!,1,cx,cy,cw,ch);fetch(blocks[5]!,2,cx,cy,cw,ch);
   if(layout.chroma===422){fetch(blocks[6]!,1,cx,cy+8,cw,ch);fetch(blocks[7]!,2,cx,cy+8,cw,ch);}
   else if(layout.chroma===444){
    fetch(blocks[6]!,1,cx+8,cy,cw,ch);fetch(blocks[7]!,2,cx+8,cy,cw,ch);fetch(blocks[8]!,1,cx,cy+8,cw,ch);fetch(blocks[9]!,2,cx,cy+8,cw,ch);fetch(blocks[10]!,1,cx+8,cy+8,cw,ch);fetch(blocks[11]!,2,cx+8,cy+8,cw,ch);
   }
   for(let n=0;n<layout.blocks;n++)last[n]=quantize(blocks[n]!,qmat,options.fdct);
   const record=(n:number)=>recordBlock(symbols,blocks[n]!,n,last[n]!,lastDc);
   if(layout.chroma===444){
    for(const n of [0,2,4,8,5,9])record(n);
    if(16*mbX+8<width)for(const n of [1,3,6,10,7,11])record(n);
   }else{
    for(let n=0;n<5;n++)record(n);
    if(layout.chroma===420)record(5);else for(const n of [6,5,7])record(n);
   }
  }
 }
 // The default tables, or mjpeg_build_optimal_huffman over the recorded symbols.
 const tables=[[mjpegBitsDcLuminance,mjpegValDc],[mjpegBitsDcChrominance,mjpegValDc],[mjpegBitsAcLuminance,mjpegValAcLuminance],[mjpegBitsAcChrominance,mjpegValAcChrominance]] as [ArrayLike<number>,ArrayLike<number>][];
 if(options.huffman==='optimal'){
  const counts=Array.from({length:4},()=>new Int32Array(256));
  for(let i=0;i<symbols.count;i++)counts[symbols.table[i]!]![symbols.code[i]!]!++;
  for(let t=0;t<4;t++){const table=optimalHuffmanTable(counts[t]!);tables[t]=[table.bits,table.values];}
 }
 const codes=tables.map(([bits,values])=>buildHuffmanCodes(bits,values));
 let totalBits=0;for(let i=0;i<symbols.count;i++){const code=symbols.code[i]!;totalBits+=codes[symbols.table[i]!]!.size[code]!+(code&15);}
 const writer=new BitWriter(1024+Math.ceil(totalBits/8)*2,options.maxPacketBytes);
 writeHeader(writer,frame,layout,matrix,tables,options);
 const escapeStart=writer.length;
 for(let i=0;i<symbols.count;i++){
  if((i&65535)===0)signal?.throwIfAborted();
  const table=codes[symbols.table[i]!]!,code=symbols.code[i]!,nbits=code&15;
  writer.put(table.size[code]!,table.code[code]!);
  if(nbits)writer.putSigned(nbits,symbols.mant[i]!);
 }
 // ff_mjpeg_encode_stuffing: one-bit padding and the 0x00 after every 0xFF of the entropy-coded segment, then EOI.
 writer.padOnes();
 const scan=writer.data.slice(escapeStart,writer.length);writer.length=escapeStart;
 for(const value of scan){writer.put(8,value);if(value===0xff)writer.put(8,0);}
 writer.marker(0xd9);
 const data=writer.data.slice(0,writer.length);
 const timeBase=frame.pts?{...frame.pts.timeBase}:{num:1n,den:25n},pts=frame.pts?.value??null;
 return {streamIndex:0,data,pts,dts:pts,duration:1n,timeBase,flags:1};
}
function writeHuffmanTable(writer:BitWriter,tableClass:number,id:number,bits:ArrayLike<number>,values:ArrayLike<number>):number{
 writer.put(4,tableClass);writer.put(4,id);let n=0;
 for(let i=1;i<=16;i++){n+=bits[i]??0;writer.put(8,bits[i]??0);}
 for(let i=0;i<n;i++)writer.put(8,values[i]!);
 return n+17;
}
/** ff_mjpeg_encode_picture_header for the mjpeg encoder (one slice context, 8-bit, three components). */
function writeHeader(writer:BitWriter,frame:VideoFrameData,layout:Layout,matrix:Uint16Array,tables:readonly (readonly [ArrayLike<number>,ArrayLike<number>])[],options:MjpegEncoderOptions):void{
 writer.marker(0xd8);
 // jpeg_put_comments
 const sar=options.sampleAspectRatio;
 if(sar&&sar.num>0n&&sar.den>0n){
  let num=sar.num,den=sar.den;
  if(num>65535n||den>65535n)({num,den}=reduceBoundedRational(num,den,65535n));
  writer.marker(0xe0);writer.put(16,16);writer.string('JFIF');writer.put(16,0x0102);writer.put(8,0);writer.put(16,Number(num));writer.put(16,Number(den));writer.put(8,0);writer.put(8,0);
 }
 if(!options.bitexact){writer.marker(0xfe);const at=writer.reserve();writer.string(mjpegEncoderIdent);writer.patch16(at,mjpegEncoderIdent.length+3);}
 const range=options.colorRange??'jpeg';
 if(['yuv420p','yuv422p','yuv444p'].includes(frame.pixelFormat)&&range!=='jpeg'||range==='mpeg'){writer.marker(0xfe);const at=writer.reserve();writer.string('CS=ITU601');writer.patch16(at,12);}
 // jpeg_table_header: the luma and chroma matrices are equal, so one DQT table unless force_duplicated_matrix.
 const matrixCount=options.forceDuplicatedMatrix?2:1;
 writer.marker(0xdb);writer.put(16,2+matrixCount*65);
 for(let t=0;t<matrixCount;t++){writer.put(4,0);writer.put(4,t);for(let i=0;i<64;i++)writer.put(8,matrix[zigzagDirect[i]!]!);}
 writer.marker(0xc4);const at=writer.reserve();let size=2;
 size+=writeHuffmanTable(writer,0,0,...tables[0]!);size+=writeHuffmanTable(writer,0,1,...tables[1]!);
 size+=writeHuffmanTable(writer,1,0,...tables[2]!);size+=writeHuffmanTable(writer,1,1,...tables[3]!);
 writer.patch16(at,size);
 writer.marker(0xc0);writer.put(16,17);writer.put(8,8);writer.put(16,frame.height);writer.put(16,frame.width);writer.put(8,3);
 for(let c=0;c<3;c++){writer.put(8,c+1);writer.put(4,layout.hsample[c]!);writer.put(4,layout.vsample[c]!);writer.put(8,0);}
 writer.marker(0xda);writer.put(16,12);writer.put(8,3);
 for(let c=0;c<3;c++){writer.put(8,c+1);writer.put(4,c?1:0);writer.put(4,c?1:0);}
 writer.put(8,0);writer.put(8,63);writer.put(8,0);
}
