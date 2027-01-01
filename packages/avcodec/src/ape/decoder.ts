// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of the pinned FFmpeg 9.0.2 Monkey's Audio decoder (commit 946fcce0): libavcodec/apedec.c (every entropy coder
// from file version 0000 to 3990, the 3800/3930/3950 predictors, the NN filters of every compression level, the 24-bit
// interim mode, ape_decode_frame's packet split into max_samples=4608 frames) and the C path of
// libavcodec/lossless_audiodsp.c (scalarproduct_and_madd_int16), over the safe big-endian get_bits.h reader. Integer
// arithmetic follows the C types: uint32 wraps, int16 stores, truncating division, and the 64-bit predictor. The 64-bit
// predictor state is held exactly in doubles; a state beyond 2^53 (never reached by encoder output) is refused as
// unsupported rather than approximated. Copyright (c) 2007 Benjamin Zores, based upon libdemac from Dave Chapman.
// See ../../NOTICE-APE.

const MAX_CHANNELS=2;
const APE_FRAMECODE_STEREO_SILENCE=3,APE_FRAMECODE_PSEUDO_STEREO=4;
const HISTORY_SIZE=512,PREDICTOR_ORDER=8,PREDICTOR_SIZE=50;
const YDELAYA=18+PREDICTOR_ORDER*4,YDELAYB=18+PREDICTOR_ORDER*3,XDELAYA=18+PREDICTOR_ORDER*2,XDELAYB=18+PREDICTOR_ORDER;
const YADAPTCOEFFSA=18,XADAPTCOEFFSA=14,YADAPTCOEFFSB=10,XADAPTCOEFFSB=5;
const COMPRESSION_LEVEL_FAST=1000,COMPRESSION_LEVEL_HIGH=3000,COMPRESSION_LEVEL_EXTRA_HIGH=4000,COMPRESSION_LEVEL_INSANE=5000;
const APE_FILTER_LEVELS=3;
/** ape_filter_orders / ape_filter_fracbits by compression level / 1000 - 1. */
export const APE_FILTER_ORDERS:readonly (readonly number[])[]=[[0,0,0],[16,0,0],[64,0,0],[32,256,0],[16,256,1280]];
export const APE_FILTER_FRACBITS:readonly (readonly number[])[]=[[0,0,0],[11,0,0],[11,0,0],[10,13,0],[11,13,15]];
/** The max_samples decoder option default (samples decoded per call). */
export const APE_BLOCKS_PER_LOOP=4608;
const BOTTOM_VALUE=(2**31)/256,EXTRA_BITS=7,MODEL_ELEMENTS=64,MIN_CACHE_BITS=25;
/** AV_INPUT_BUFFER_PADDING_SIZE: zero bytes after the byte-swapped packet. */
const PADDING=64;
const COUNTS_3970=Uint16Array.of(0,14824,28224,39348,47855,53994,58171,60926,62682,63786,64463,64878,65126,65276,65365,65419,65450,65469,65480,65487,65491,65493);
const COUNTS_DIFF_3970=Uint16Array.of(14824,13400,11124,8507,6139,4177,2755,1756,1104,677,415,248,150,89,54,31,19,11,7,4,2);
const COUNTS_3980=Uint16Array.of(0,19578,36160,48417,56323,60899,63265,64435,64971,65232,65351,65416,65447,65466,65476,65482,65485,65488,65490,65491,65492,65493);
const COUNTS_DIFF_3980=Uint16Array.of(19578,16582,12257,7906,4576,2366,1170,536,261,119,65,31,19,10,6,3,3,2,1,1,1);
const INITIAL_COEFFS_3930=[360,317,-109,98];
const TWO53=2**53;

export type ApeSampleFormat='u8p'|'s16p'|'s32p';
export class ApeDecodeError extends Error {
 constructor(message:string,readonly code:'invalid-data'|'unsupported'|'resource-limit'='invalid-data'){super(message);}
}
export interface ApeDecoderConfig {
 /** The 6-byte extradata the ape demuxer writes: file version, compression level, format flags (little-endian). */
 readonly extradata:Uint8Array;
 readonly channels:number;
 /** bits_per_coded_sample (8, 16 or 24). */
 readonly bitsPerCodedSample:number;
 /** Largest sample count one call may decode (files before 3930 decode a whole frame at once); beyond it the call throws. */
 readonly maxDecodeSamples?:number;
}
export interface ApeDecodedFrame {
 readonly samples:number;readonly channels:number;readonly sampleFormat:ApeSampleFormat;
 /** One plane per channel: Uint8Array (u8p), Int16Array (s16p) or Int32Array (s32p, 24-bit samples << 8). */
 readonly planes:readonly (Uint8Array|Int16Array|Int32Array)[];
}
/** One ape_decode_frame call: an output frame (got_frame), whether the packet is consumed, or the error Native returns. */
export interface ApeDecodeStep {
 readonly frame:ApeDecodedFrame|null;
 /** The call returned avpkt->size (the packet is consumed) or an error; false means the same packet is sent again. */
 readonly done:boolean;
 /** av_log messages of the call, in order (warnings and errors). */
 readonly messages:readonly string[];
 /** Set when the call returned a negative status (AVERROR_INVALIDDATA); the packet is dropped. */
 readonly error:boolean;
}

/** lossless_audiodsp.c scalarproduct_and_madd_int16_c over one Int16Array: v1 += mul * v3 while summing v1 * v2 (unsigned). */
export function scalarproductAndMaddInt16(buf:Int16Array,v1:number,v2:number,v3:number,order:number,mul:number):number{
 let res=0;
 do{
  res=(res+Math.imul(buf[v1]!,buf[v2++]!))|0;buf[v1]=buf[v1]!+Math.imul(mul,buf[v3++]!);v1++;
  res=(res+Math.imul(buf[v1]!,buf[v2++]!))|0;buf[v1]=buf[v1]!+Math.imul(mul,buf[v3++]!);v1++;
 }while((order-=2));
 return res;
}
/** APESIGN(int32_t): -1 for positive, 1 for negative, 0 for zero; 64-bit arguments are narrowed to int32 first. */
const apesign=(x:number)=>(x<0?1:0)-(x>0?1:0);
const clipInt16=(x:number)=>x<-32768?-32768:x>32767?32767:x;
/** av_log2 of a 32-bit unsigned value. */
const avLog2=(x:number)=>31-Math.clz32(x|1);
const unsupportedState=():never=>{throw new ApeDecodeError('APE 64-bit predictor state beyond 2^53 is not implemented','unsupported');};
/** An int64 value held in a double: refuses when it is not exactly representable. */
function exact(x:number):number{if(!(Math.abs(x)<TWO53))unsupportedState();return x;}
/** (int64)(x * 31) >> 5 for an exactly held int64. */
const scale31=(x:number)=>Math.floor(exact(x*31)/32);
/** The exact int64 sum of products a[i] * b[i] (wrapping as C's int64/uint64 arithmetic), held in a double. */
function dot64(values:Float64Array,index:readonly number[],coeffs:Float64Array,offset:number,count:number):number{
 let sum=0,safe=true;
 for(let i=0;i<count;i++){const product=values[index[i]!]!*coeffs[offset+i]!;if(!(Math.abs(product)<2**50)){safe=false;break;}sum+=product;}
 if(safe)return sum;
 let big=0n;
 for(let i=0;i<count;i++)big+=BigInt(values[index[i]!]!)*BigInt(coeffs[offset+i]!);
 return exact(Number(BigInt.asIntN(64,big)));
}
/** The low 32 bits (as int32) of the int64 sum of products: (int32_t) of the C expression. */
function dot32(values:Float64Array,index:readonly number[],coeffs:Float64Array,offset:number,count:number):number{
 let sum=0;
 for(let i=0;i<count;i++)sum=(sum+Math.imul(values[index[i]!]!|0,coeffs[offset+i]!|0))|0;
 return sum;
}

interface Filter {buf:Int16Array;order:number;delay:number;adapt:number;avg:number}
interface Predictor {
 history:Int32Array;buf:number;lastA:Int32Array;filterA:Int32Array;filterB:Int32Array;
 /** uint32 coefficients, stored as int32 bit patterns. */
 coeffsA:Int32Array;coeffsB:Int32Array;samplePos:number;
}
interface Predictor64 {
 history:Float64Array;buf:number;lastA:Float64Array;filterA:Float64Array;filterB:Float64Array;
 /** uint64 coefficients; they move by at most one per sample from small initial values, so they stay exact. */
 coeffsA:Float64Array;coeffsB:Float64Array;
}
const newPredictor64=():Predictor64=>({history:new Float64Array(HISTORY_SIZE+PREDICTOR_SIZE),buf:0,lastA:new Float64Array(2),filterA:new Float64Array(2),filterB:new Float64Array(2),coeffsA:new Float64Array(8),coeffsB:new Float64Array(10)});
function copyPredictor64(p:Predictor64):Predictor64{
 return {history:p.history.slice(),buf:p.buf,lastA:p.lastA.slice(),filterA:p.filterA.slice(),filterB:p.filterB.slice(),coeffsA:p.coeffsA.slice(),coeffsB:p.coeffsB.slice()};
}

/** The safe big-endian get_bits.h reader over a zero-padded buffer (the index stops 8 bits past the end). */
class BitReader {
 index=0;
 constructor(private readonly data:Uint8Array,private readonly start:number,private readonly sizeInBits:number){}
 private get sizePlus8(){return this.sizeInBits+8;}
 private bit(position:number):number{const byte=this.data[this.start+(position>>3)]??0;return (byte>>(7-(position&7)))&1;}
 getBits(n:number):number{
  let value=0;
  for(let i=0;i<n;i++)value=value*2+this.bit(this.index+i);
  this.index=Math.min(this.sizePlus8,this.index+n);
  return value;
 }
 getBits1():number{const value=this.bit(this.index);if(this.index<this.sizePlus8)this.index++;return value;}
 getBitsLong(n:number):number{if(!n)return 0;if(n<=MIN_CACHE_BITS)return this.getBits(n);const high=this.getBits(16);return (high*2**(n-16)+this.getBits(n-16))>>>0;}
 skipBitsLong(n:number):void{this.index+=Math.max(-this.index,Math.min(n,this.sizePlus8-this.index));}
 get left():number{return this.sizeInBits-this.index;}
 /** get_unary(gb, 1, len): zeros up to the first 1 bit, at most len. */
 unary(len:number):number{let i=0;for(;i<len&&this.getBits1()!==1;i++);return i;}
}

/** The APE decoder (apedec.c APEContext): one instance per stream, fed packets in order. */
export class ApeDecoder {
 readonly fileVersion:number;readonly compressionLevel:number;readonly flags:number;
 readonly channels:number;readonly bps:number;readonly sampleFormat:ApeSampleFormat;
 /** bits_per_raw_sample as ape_decode_init sets it. */
 readonly bitsPerRawSample:number;
 private readonly fset:number;
 private interimMode:number;
 private samples=0;
 private data:Uint8Array|null=null;private dataEnd=0;private ptr=0;
 private gb:BitReader|null=null;
 private crc=0;private frameflags=0;
 private error=0;
 private rcLow=0;private rcRange=0;private rcHelp=0;private rcBuffer=0;
 private readonly riceX={k:0,ksum:0};private readonly riceY={k:0,ksum:0};
 private readonly predictor:Predictor={history:new Int32Array(HISTORY_SIZE+PREDICTOR_SIZE),buf:0,lastA:new Int32Array(2),filterA:new Int32Array(2),filterB:new Int32Array(2),coeffsA:new Int32Array(8),coeffsB:new Int32Array(10),samplePos:0};
 private predictor64:Predictor64=newPredictor64();
 private readonly filters:Filter[][]=[];
 private decoded:[Int32Array,Int32Array]=[new Int32Array(0),new Int32Array(0)];
 private interim:[Int32Array,Int32Array]=[new Int32Array(0),new Int32Array(0)];
 private messages:string[]=[];
 private readonly maxDecodeSamples:number;

 constructor(config:ApeDecoderConfig){
  const {extradata,channels,bitsPerCodedSample}=config;
  this.maxDecodeSamples=config.maxDecodeSamples??1<<22;
  if(extradata.length!==6)throw new ApeDecodeError('Incorrect extradata');
  if(channels>2)throw new ApeDecodeError('Only mono and stereo is supported');
  if(!Number.isInteger(channels)||channels<1)throw new ApeDecodeError('APE streams without channels are not supported','unsupported');
  this.bps=bitsPerCodedSample;
  switch(this.bps){
   case 8:this.sampleFormat='u8p';this.interimMode=0;break;
   case 16:this.sampleFormat='s16p';this.interimMode=0;break;
   case 24:this.sampleFormat='s32p';this.interimMode=-1;break;
   default:throw new ApeDecodeError(`${this.bps} bits per coded sample is not implemented`,'unsupported');
  }
  this.bitsPerRawSample=this.bps;
  this.channels=channels;
  const view=new DataView(extradata.buffer,extradata.byteOffset,6);
  this.fileVersion=view.getUint16(0,true);this.compressionLevel=view.getUint16(2,true);this.flags=view.getUint16(4,true);
  // AV_RL16 into int: the version and level are unsigned 16-bit values.
  if(this.compressionLevel%1000||this.compressionLevel>COMPRESSION_LEVEL_INSANE||!this.compressionLevel||(this.fileVersion<3930&&this.compressionLevel===COMPRESSION_LEVEL_INSANE))throw new ApeDecodeError(`Incorrect compression level ${this.compressionLevel}`);
  this.fset=this.compressionLevel/1000-1;
  for(let i=0;i<APE_FILTER_LEVELS;i++){
   const order=APE_FILTER_ORDERS[this.fset]![i]!;if(!order)break;
   // filterbuf[i]: two filters of order * 3 + HISTORY_SIZE int16 each.
   this.filters.push([0,1].map(()=>({buf:new Int16Array(order*3+HISTORY_SIZE),order,delay:0,adapt:0,avg:0})));
  }
 }

 /** ape_flush: drop the rest of the current packet. */
 flush():void{this.samples=0;}

 /**
  * One ape_decode_frame call. The caller sends the same packet again while `done` is false (libavcodec keeps a
  * partially consumed packet), then the next packet.
  */
 decode(packet:Uint8Array):ApeDecodeStep{
  this.messages=[];
  const fail=(message:string):ApeDecodeStep=>{this.messages.push(message);return {frame:null,done:true,messages:this.messages,error:true};};
  if(!this.samples){
   if(!packet.length)return {frame:null,done:true,messages:this.messages,error:false};
   if(packet.length<8)return fail('Packet is too small');
   let bufSize=packet.length&~3;
   if(bufSize!==packet.length)this.messages.push('packet size is not a multiple of 4. extra bytes at the end will be skipped.');
   // previous versions overread two bytes
   if(this.fileVersion<3950)bufSize+=2;
   // bswap_buf of bufSize >> 2 words, then the bufSize & 3 trailing bytes zeroed; av_fast_padded_malloc zero padding.
   const data=new Uint8Array(bufSize+PADDING),words=bufSize>>2;
   for(let w=0;w<words;w++){const at=w*4;data[at]=packet[at+3]??0;data[at+1]=packet[at+2]??0;data[at+2]=packet[at+1]??0;data[at+3]=packet[at]??0;}
   this.data=data;this.ptr=0;this.dataEnd=bufSize;
   const nblocks=this.be32(),offset=this.be32();
   if(this.fileVersion>=3900){
    if(offset>3){this.data=null;return fail('Incorrect offset passed');}
    if(this.dataEnd-this.ptr<offset)return fail('Packet is too small');
    this.ptr+=offset;this.gb=null;
   }else{
    this.gb=new BitReader(data,this.ptr,(this.dataEnd-this.ptr)*8);
    if(this.fileVersion>3800)this.gb.skipBitsLong(offset*8);
    else this.gb.skipBitsLong(offset);
   }
   // nblocks > INT_MAX / 2 / sizeof(*s->decoded_buffer) - 8
   if(!nblocks||nblocks>268435447)return fail(`Invalid sample count: ${nblocks}.`);
   if(this.initFrameDecoder()<0)return fail('Error reading frame header');
   this.samples=nblocks;
  }
  if(!this.data)return {frame:null,done:true,messages:this.messages,error:false};
  let blockstodecode=Math.min(APE_BLOCKS_PER_LOOP,this.samples);
  // for old files coefficients were not interleaved, so we need to decode all of them at once
  if(this.fileVersion<3930)blockstodecode=this.samples;
  if(blockstodecode>this.maxDecodeSamples)throw new ApeDecodeError(`APE frame of ${blockstodecode} samples exceeds the decode budget`,'resource-limit');
  const aligned=(blockstodecode+7)&~7;
  const buffer=new Int32Array(2*aligned);
  this.decoded=[buffer.subarray(0,aligned),buffer.subarray(aligned)];
  if(this.interimMode<0){const interim=new Int32Array(2*aligned);this.interim=[interim.subarray(0,aligned),interim.subarray(aligned)];}
  else this.interim=[new Int32Array(0),new Int32Array(0)];
  this.error=0;
  if(this.channels===1||(this.frameflags&APE_FRAMECODE_PSEUDO_STEREO))this.unpackMono(blockstodecode);
  else this.unpackStereo(blockstodecode);
  if(this.error){this.samples=0;return fail('Error decoding frame');}
  const planes:(Uint8Array|Int16Array|Int32Array)[]=[];
  for(let ch=0;ch<this.channels;ch++){
   const source=this.decoded[ch]!;
   if(this.bps===8){const plane=new Uint8Array(blockstodecode);for(let i=0;i<blockstodecode;i++)plane[i]=(source[i]!+0x80)&0xff;planes.push(plane);}
   else if(this.bps===16){const plane=new Int16Array(blockstodecode);for(let i=0;i<blockstodecode;i++)plane[i]=source[i]!;planes.push(plane);}
   else{const plane=new Int32Array(blockstodecode);for(let i=0;i<blockstodecode;i++)plane[i]=source[i]!<<8;planes.push(plane);}
  }
  this.samples-=blockstodecode;
  return {frame:{samples:blockstodecode,channels:this.channels,sampleFormat:this.sampleFormat,planes},done:!this.samples,messages:this.messages,error:false};
 }

 private be32():number{const d=this.data!,p=this.ptr;this.ptr+=4;return ((d[p]!<<24)|(d[p+1]!<<16)|(d[p+2]!<<8)|d[p+3]!)>>>0;}

 // ---- range coder ----
 private rangeStartDecoding(){this.rcBuffer=this.data![this.ptr++]!;this.rcLow=this.rcBuffer>>>(8-EXTRA_BITS);this.rcRange=1<<EXTRA_BITS;}
 private rangeDecNormalize(){
  while(this.rcRange<=BOTTOM_VALUE){
   this.rcBuffer=(this.rcBuffer<<8)>>>0;
   if(this.ptr<this.dataEnd){this.rcBuffer=(this.rcBuffer+this.data![this.ptr]!)>>>0;this.ptr++;}
   else this.error=1;
   this.rcLow=((this.rcLow<<8)|((this.rcBuffer>>>1)&0xff))>>>0;
   this.rcRange=(this.rcRange<<8)>>>0;
  }
 }
 private rangeDecodeCulfreq(totF:number):number{this.rangeDecNormalize();this.rcHelp=Math.floor(this.rcRange/(totF>>>0))>>>0;return Math.floor(this.rcLow/this.rcHelp);}
 private rangeDecodeCulshift(shift:number):number{this.rangeDecNormalize();this.rcHelp=this.rcRange>>>shift;return Math.floor(this.rcLow/this.rcHelp);}
 private rangeDecodeUpdate(syF:number,ltF:number){this.rcLow=(this.rcLow-Math.imul(this.rcHelp,ltF))>>>0;this.rcRange=Math.imul(this.rcHelp,syF)>>>0;}
 private rangeDecodeBits(n:number):number{const sym=this.rangeDecodeCulshift(n);this.rangeDecodeUpdate(1,sym);return sym;}
 private rangeGetSymbol(counts:Uint16Array,countsDiff:Uint16Array):number{
  const cf=this.rangeDecodeCulshift(16);
  if(cf>65492){
   const symbol=cf-65535+63;
   this.rangeDecodeUpdate(1,cf);
   if(cf>65535)this.error=1;
   return symbol;
  }
  let symbol=0;
  // figure out the symbol inefficiently; a binary search would be much better
  for(;counts[symbol+1]!<=cf;symbol++);
  this.rangeDecodeUpdate(countsDiff[symbol]!,counts[symbol]!);
  return symbol;
 }

 // ---- entropy decoding ----
 private static updateRice(rice:{k:number;ksum:number},x:number){
  const lim=rice.k?(1<<(rice.k+4))>>>0:0;
  rice.ksum=(rice.ksum+((((x+1)>>>0)>>>1)-((rice.ksum+16)>>>5)))>>>0;
  if(rice.ksum<lim)rice.k--;
  else if(rice.ksum>=(1<<(rice.k+5))>>>0&&rice.k<24)rice.k++;
 }
 private static toSigned(x:number):number{return ((((x>>>1)^(((x&1)-1)>>>0))>>>0)+1)|0;}
 private getRiceOok(k:number):number{
  const gb=this.gb!;
  let x=gb.unary(gb.left);
  if(k)x=((x<<k)|gb.getBits(k))>>>0;
  return x|0;
 }
 private decodeValue3860(rice:{k:number;ksum:number}):number{
  const gb=this.gb!;
  let overflow=gb.unary(gb.left)>>>0;
  if(this.fileVersion>3880){while(overflow>=16){overflow-=16;rice.k+=4;}}
  let x:number;
  if(!rice.k)x=overflow;
  else if(rice.k<=MIN_CACHE_BITS)x=(((overflow<<rice.k)>>>0)+gb.getBits(rice.k))>>>0;
  else{this.messages.push(`Too many bits: ${rice.k>>>0}`);this.error=1;return -1094995529;}
  rice.ksum=(rice.ksum+(x-((rice.ksum+8)>>>4)))>>>0;
  if(rice.ksum<(rice.k?(1<<(rice.k+4))>>>0:0))rice.k--;
  else if(rice.ksum>=(1<<(rice.k+5))>>>0&&rice.k<24)rice.k++;
  return ApeDecoder.toSigned(x);
 }
 private decodeValue3900(rice:{k:number;ksum:number}):number{
  let overflow=this.rangeGetSymbol(COUNTS_3970,COUNTS_DIFF_3970)>>>0,tmpk:number;
  if(overflow===MODEL_ELEMENTS-1){tmpk=this.rangeDecodeBits(5);overflow=0;}
  else tmpk=rice.k<1?0:rice.k-1;
  let x:number;
  if(tmpk<=16||this.fileVersion<3910){
   if(tmpk>23){this.messages.push(`Too many bits: ${tmpk}`);return -1094995529;}
   x=this.rangeDecodeBits(tmpk);
  }else if(tmpk<=31){
   x=this.rangeDecodeBits(16);
   x=(x|(this.rangeDecodeBits(tmpk-16)<<16))>>>0;
  }else{this.messages.push(`Too many bits: ${tmpk}`);return -1094995529;}
  x=(x+((overflow<<tmpk)>>>0))>>>0;
  ApeDecoder.updateRice(rice,x);
  return ApeDecoder.toSigned(x);
 }
 private decodeValue3990(rice:{k:number;ksum:number}):number{
  const pivot=Math.max(rice.ksum>>>5,1);
  let overflow=this.rangeGetSymbol(COUNTS_3980,COUNTS_DIFF_3980)>>>0;
  if(overflow===MODEL_ELEMENTS-1){
   overflow=(this.rangeDecodeBits(16)<<16)>>>0;
   overflow=(overflow|this.rangeDecodeBits(16))>>>0;
  }
  let base:number;
  if(pivot<0x10000){
   base=this.rangeDecodeCulfreq(pivot);
   this.rangeDecodeUpdate(1,base);
  }else{
   let baseHi=pivot,bbits=0;
   while(baseHi&~0xffff){baseHi>>=1;bbits++;}
   baseHi=this.rangeDecodeCulfreq(baseHi+1);
   this.rangeDecodeUpdate(1,baseHi);
   const baseLo=this.rangeDecodeCulfreq(1<<bbits);
   this.rangeDecodeUpdate(1,baseLo);
   base=((baseHi<<bbits)+baseLo)|0;
  }
  const x=(base+Math.imul(overflow,pivot))>>>0;
  ApeDecoder.updateRice(rice,x);
  return ApeDecoder.toSigned(x);
 }
 private decodeArray0000(out:Int32Array,rice:{k:number;ksum:number},blockstodecode:number){
  const gb=this.gb!,getK=(ksum:number)=>avLog2(ksum)+(ksum?1:0);
  let i=0;
  rice.ksum=0;
  for(;i<Math.min(blockstodecode,5);i++){out[i]=this.getRiceOok(10);rice.ksum=(rice.ksum+out[i]!)>>>0;}
  done:{
   if(blockstodecode<=5)break done;
   rice.k=getK(Math.floor(rice.ksum/10));
   if(rice.k>=24)return;
   for(;i<Math.min(blockstodecode,64);i++){
    out[i]=this.getRiceOok(rice.k);
    rice.ksum=(rice.ksum+out[i]!)>>>0;
    rice.k=getK(Math.floor(rice.ksum/((i+1)*2)));
    if(rice.k>=24)return;
   }
   if(blockstodecode<=64)break done;
   rice.k=getK(rice.ksum>>>7);
   let ksummax=(1<<(rice.k+7))>>>0,ksummin=rice.k?(1<<(rice.k+6))>>>0:0;
   for(;i<blockstodecode;i++){
    if(gb.left<1){this.error=1;return;}
    out[i]=this.getRiceOok(rice.k);
    rice.ksum=(rice.ksum+((out[i]!-(out[i-64]!>>>0))>>>0))>>>0;
    while(rice.ksum<ksummin){rice.k--;ksummin=rice.k?ksummin>>>1:0;ksummax>>>=1;}
    while(rice.ksum>=ksummax){
     rice.k++;
     if(rice.k>24)return;
     ksummax=(ksummax<<1)>>>0;
     ksummin=ksummin?(ksummin<<1)>>>0:128;
    }
   }
  }
  for(i=0;i<blockstodecode;i++){const v=out[i]!;out[i]=(((v>>1)^((v&1)-1))+1)|0;}
 }
 private entropyDecodeMono(blockstodecode:number){
  const d0=this.decoded[0],v=this.fileVersion;
  if(v<3860)this.decodeArray0000(d0,this.riceY,blockstodecode);
  else if(v<3900)for(let i=0;i<blockstodecode;i++)d0[i]=this.decodeValue3860(this.riceY);
  else if(v<3990)for(let i=0;i<blockstodecode;i++)d0[i]=this.decodeValue3900(this.riceY);
  else for(let i=0;i<blockstodecode;i++)d0[i]=this.decodeValue3990(this.riceY);
 }
 private entropyDecodeStereo(blockstodecode:number){
  const [d0,d1]=this.decoded,v=this.fileVersion;
  if(v<3860){this.decodeArray0000(d0,this.riceY,blockstodecode);this.decodeArray0000(d1,this.riceX,blockstodecode);}
  else if(v<3900){
   for(let i=0;i<blockstodecode;i++)d0[i]=this.decodeValue3860(this.riceY);
   for(let i=0;i<blockstodecode;i++)d1[i]=this.decodeValue3860(this.riceX);
  }else if(v<3930){
   for(let i=0;i<blockstodecode;i++)d0[i]=this.decodeValue3900(this.riceY);
   this.rangeDecNormalize();
   // because of some implementation peculiarities we need to backpedal here
   this.ptr-=1;
   this.rangeStartDecoding();
   for(let i=0;i<blockstodecode;i++)d1[i]=this.decodeValue3900(this.riceX);
  }else if(v<3990){
   for(let i=0;i<blockstodecode;i++){d0[i]=this.decodeValue3900(this.riceY);d1[i]=this.decodeValue3900(this.riceX);}
  }else{
   for(let i=0;i<blockstodecode;i++){d0[i]=this.decodeValue3990(this.riceY);d1[i]=this.decodeValue3990(this.riceX);}
  }
 }
 private initEntropyDecoder():number{
  // Read the CRC
  if(this.fileVersion>=3900){
   if(this.dataEnd-this.ptr<6)return -1;
   this.crc=this.be32();
  }else this.crc=this.gb!.getBitsLong(32);
  // Read the frame flags if they exist
  this.frameflags=0;
  if(this.fileVersion>3820&&(this.crc&0x80000000)){
   this.crc=(this.crc&0x7fffffff)>>>0;
   if(this.dataEnd-this.ptr<6)return -1;
   this.frameflags=this.be32()|0;
  }
  // Initialize the rice structs
  this.riceX.k=10;this.riceX.ksum=(1<<10)*16;
  this.riceY.k=10;this.riceY.ksum=(1<<10)*16;
  if(this.fileVersion>=3900){
   // The first 8 bits of input are ignored.
   this.ptr++;
   this.rangeStartDecoding();
  }
  return 0;
 }

 // ---- predictors ----
 private initPredictorDecoder(){
  const p=this.predictor,p64=this.predictor64;
  p.history.fill(0,0,PREDICTOR_SIZE);p64.history.fill(0,0,PREDICTOR_SIZE);
  p.buf=0;p64.buf=0;
  if(this.fileVersion<3930){
   if(this.compressionLevel===COMPRESSION_LEVEL_FAST){p.coeffsA[0]=375;p.coeffsA[4]=375;}
   else{p.coeffsA.set([64,115,64],0);p.coeffsA.set([64,115,64],4);}
  }else{
   p.coeffsA.set(INITIAL_COEFFS_3930,0);p.coeffsA.set(INITIAL_COEFFS_3930,4);
   p64.coeffsA.set(INITIAL_COEFFS_3930,0);p64.coeffsA.set(INITIAL_COEFFS_3930,4);
  }
  p.coeffsB.fill(0);p64.coeffsB.fill(0);
  if(this.fileVersion<3930){p.coeffsB.set([740,0],0);p.coeffsB.set([740,0],5);}
  p.filterA.fill(0);p.filterB.fill(0);p.lastA.fill(0);
  p64.filterA.fill(0);p64.filterB.fill(0);p64.lastA.fill(0);
  p.samplePos=0;
 }
 private filterFast3320(decoded:number,filter:number,delayA:number):number{
  const p=this.predictor,h=p.history,b=p.buf;
  h[b+delayA]=p.lastA[filter]!;
  if(p.samplePos<3){p.lastA[filter]=decoded;p.filterA[filter]=decoded;return decoded;}
  const predictionA=(Math.imul(h[b+delayA]!,2)-h[b+delayA-1]!)|0;
  p.lastA[filter]=decoded+(Math.imul(predictionA,p.coeffsA[filter*4]!)>>9);
  if((decoded^predictionA)>0)p.coeffsA[filter*4]=p.coeffsA[filter*4]!+1;
  else p.coeffsA[filter*4]=p.coeffsA[filter*4]!-1;
  p.filterA[filter]=p.filterA[filter]!+p.lastA[filter]!;
  return p.filterA[filter]!;
 }
 private filter3800(decoded:number,filter:number,delayA:number,delayB:number,start:number,shift:number):number{
  const p=this.predictor,h=p.history,b=p.buf,a=filter*4,c=filter*5;
  h[b+delayA]=p.lastA[filter]!;
  h[b+delayB]=p.filterB[filter]!;
  if(p.samplePos<start){
   const predictionA=(decoded+p.filterA[filter]!)|0;
   p.lastA[filter]=decoded;p.filterB[filter]=decoded;p.filterA[filter]=predictionA;
   return predictionA;
  }
  const d2=h[b+delayA]!;
  const d1=Math.imul((h[b+delayA]!-h[b+delayA-1]!)|0,2);
  const d0=(h[b+delayA]!+Math.imul((h[b+delayA-2]!-h[b+delayA-1]!)|0,8))|0;
  const d3=(Math.imul(h[b+delayB]!,2)-h[b+delayB-1]!)|0;
  const d4=h[b+delayB]!;
  const predictionA=(Math.imul(d0,p.coeffsA[a]!)+Math.imul(d1,p.coeffsA[a+1]!)+Math.imul(d2,p.coeffsA[a+2]!))|0;
  let sign=apesign(decoded|0);
  p.coeffsA[a]=p.coeffsA[a]!+Math.imul(((d0>>30)&2)-1,sign);
  p.coeffsA[a+1]=p.coeffsA[a+1]!+Math.imul(((d1>>28)&8)-4,sign);
  p.coeffsA[a+2]=p.coeffsA[a+2]!+Math.imul(((d2>>28)&8)-4,sign);
  const predictionB=(Math.imul(d3,p.coeffsB[c]!)-Math.imul(d4,p.coeffsB[c+1]!))|0;
  p.lastA[filter]=decoded+(predictionA>>11);
  sign=apesign(p.lastA[filter]!);
  p.coeffsB[c]=p.coeffsB[c]!+Math.imul(((d3>>29)&4)-2,sign);
  p.coeffsB[c+1]=p.coeffsB[c+1]!-Math.imul(((d4>>30)&2)-1,sign);
  p.filterB[filter]=p.lastA[filter]!+(predictionB>>shift);
  p.filterA[filter]=p.filterB[filter]!+(Math.imul(p.filterA[filter]!,31)>>5);
  return p.filterA[filter]!;
 }
 private static longFilterHigh3800(buffer:Int32Array,start:number,order:number,shift:number,length:number){
  if(order>=length)return;
  const coeffs=new Int32Array(order),delay=new Int32Array(512);
  let delayp=0;
  for(let i=0;i<order;i++)delay[i]=buffer[start+i]!;
  for(let i=order;i<length;i++){
   let dotprod=0;
   const sign=apesign(buffer[start+i]!);
   if(sign===1){
    for(let j=0;j<order;j++){dotprod=(dotprod+Math.imul(delay[delayp+j]!,coeffs[j]!))|0;coeffs[j]=coeffs[j]!+((delay[delayp+j]!>>31)|1);}
   }else if(sign===-1){
    for(let j=0;j<order;j++){dotprod=(dotprod+Math.imul(delay[delayp+j]!,coeffs[j]!))|0;coeffs[j]=coeffs[j]!-((delay[delayp+j]!>>31)|1);}
   }else{
    for(let j=0;j<order;j++)dotprod=(dotprod+Math.imul(delay[delayp+j]!,coeffs[j]!))|0;
   }
   buffer[start+i]=buffer[start+i]!-(dotprod>>shift);
   delayp++;
   delay[delayp+order-1]=buffer[start+i]!;
   if(delayp===256){delay.copyWithin(0,256,512);delayp=0;}
  }
 }
 private static longFilterEhigh3830(buffer:Int32Array,start:number,length:number){
  const delay=new Int32Array(8),coeffs=new Int32Array(8);
  for(let i=0;i<length;i++){
   let dotprod=0;
   const sign=apesign(buffer[start+i]!);
   for(let j=7;j>=0;j--){
    dotprod=(dotprod+Math.imul(delay[j]!,coeffs[j]!))|0;
    coeffs[j]=coeffs[j]!+Math.imul((delay[j]!>>31)|1,sign);
   }
   for(let j=7;j>0;j--)delay[j]=delay[j-1]!;
   delay[0]=buffer[start+i]!;
   buffer[start+i]=buffer[start+i]!-(dotprod>>9);
  }
 }
 private advance32(){
  const p=this.predictor;
  p.buf++;
  if(p.buf===HISTORY_SIZE){p.history.copyWithin(0,HISTORY_SIZE,HISTORY_SIZE+PREDICTOR_SIZE);p.buf=0;}
 }
 private predictorDecode3800(count:number,stereo:boolean){
  const p=this.predictor,[d0,d1]=this.decoded;
  let start=4,shift=10;
  if(this.compressionLevel===COMPRESSION_LEVEL_HIGH){
   start=16;
   ApeDecoder.longFilterHigh3800(d0,0,16,9,count);
   if(stereo)ApeDecoder.longFilterHigh3800(d1,0,16,9,count);
  }else if(this.compressionLevel===COMPRESSION_LEVEL_EXTRA_HIGH){
   let order=128,shift2=11;
   if(this.fileVersion>=3830){
    order<<=1;shift++;shift2++;
    ApeDecoder.longFilterEhigh3830(d0,order,count-order);
    if(stereo)ApeDecoder.longFilterEhigh3830(d1,order,count-order);
   }
   start=order;
   ApeDecoder.longFilterHigh3800(d0,0,order,shift2,count);
   if(stereo)ApeDecoder.longFilterHigh3800(d1,0,order,shift2,count);
  }
  for(let i=0;i<count;i++){
   if(stereo){
    const X=d0[i]!,Y=d1[i]!;
    if(this.compressionLevel===COMPRESSION_LEVEL_FAST){d0[i]=this.filterFast3320(Y,0,YDELAYA);d1[i]=this.filterFast3320(X,1,XDELAYA);}
    else{d0[i]=this.filter3800(Y,0,YDELAYA,YDELAYB,start,shift);d1[i]=this.filter3800(X,1,XDELAYA,XDELAYB,start,shift);}
   }else if(this.compressionLevel===COMPRESSION_LEVEL_FAST)d0[i]=this.filterFast3320(d0[i]!,0,YDELAYA);
   else d0[i]=this.filter3800(d0[i]!,0,YDELAYA,YDELAYB,start,shift);
   this.advance32();
   p.samplePos++;
  }
 }
 private predictorUpdate3930(decoded:number,filter:number,delayA:number):number{
  const p=this.predictor,h=p.history,b=p.buf,a=filter*4;
  h[b+delayA]=p.lastA[filter]!;
  const d0=h[b+delayA]!,d1=(h[b+delayA]!-h[b+delayA-1]!)|0,d2=(h[b+delayA-1]!-h[b+delayA-2]!)|0,d3=(h[b+delayA-2]!-h[b+delayA-3]!)|0;
  const predictionA=(Math.imul(d0,p.coeffsA[a]!)+Math.imul(d1,p.coeffsA[a+1]!)+Math.imul(d2,p.coeffsA[a+2]!)+Math.imul(d3,p.coeffsA[a+3]!))|0;
  p.lastA[filter]=decoded+(predictionA>>9);
  p.filterA[filter]=p.lastA[filter]!+(Math.imul(p.filterA[filter]!,31)>>5);
  const sign=apesign(decoded);
  p.coeffsA[a]=p.coeffsA[a]!+Math.imul((d0<0?1:0)*2-1,sign);
  p.coeffsA[a+1]=p.coeffsA[a+1]!+Math.imul((d1<0?1:0)*2-1,sign);
  p.coeffsA[a+2]=p.coeffsA[a+2]!+Math.imul((d2<0?1:0)*2-1,sign);
  p.coeffsA[a+3]=p.coeffsA[a+3]!+Math.imul((d3<0?1:0)*2-1,sign);
  return p.filterA[filter]!;
 }
 private predictorDecode3930(count:number,stereo:boolean){
  const [d0,d1]=this.decoded;
  this.applyFilters(d0,stereo?d1:null,count);
  for(let i=0;i<count;i++){
   if(stereo){const Y=d1[i]!,X=d0[i]!;d0[i]=this.predictorUpdate3930(Y,0,YDELAYA);d1[i]=this.predictorUpdate3930(X,1,XDELAYA);}
   else d0[i]=this.predictorUpdate3930(d0[i]!,0,YDELAYA);
   this.advance32();
  }
 }
 /** predictor_update_filter; the return value is the int the C function returns (filterA narrowed to 32 bits). */
 private static predictorUpdateFilter(p:Predictor64,decoded:number,filter:number,delayA:number,delayB:number,adaptA:number,adaptB:number,interimMode:number):number{
  const h=p.history,b=p.buf,a=filter*4,c=filter*5;
  h[b+delayA]=p.lastA[filter]!;
  h[b+adaptA]=apesign(h[b+delayA]!|0);
  h[b+delayA-1]=exact(h[b+delayA]!-h[b+delayA-1]!);
  h[b+adaptA-1]=apesign(h[b+delayA-1]!|0);
  const indexA=[b+delayA,b+delayA-1,b+delayA-2,b+delayA-3];
  // Apply a scaled first-order filter compression
  h[b+delayB]=exact(p.filterA[filter^1]!-scale31(p.filterB[filter]!));
  h[b+adaptB]=apesign(h[b+delayB]!|0);
  h[b+delayB-1]=exact(h[b+delayB]!-h[b+delayB-1]!);
  h[b+adaptB-1]=apesign(h[b+delayB-1]!|0);
  p.filterB[filter]=p.filterA[filter^1]!;
  const indexB=[b+delayB,b+delayB-1,b+delayB-2,b+delayB-3,b+delayB-4];
  if(interimMode<1){
   const predictionA=dot32(h,indexA,p.coeffsA,a,4),predictionB=dot32(h,indexB,p.coeffsB,c,5);
   p.lastA[filter]=(decoded+(((predictionA+(predictionB>>1))|0)>>10))|0;
  }else{
   const predictionA=dot64(h,indexA,p.coeffsA,a,4),predictionB=dot64(h,indexB,p.coeffsB,c,5);
   p.lastA[filter]=exact(decoded+Math.floor(exact(predictionA+Math.floor(predictionB/2))/1024));
  }
  p.filterA[filter]=exact(p.lastA[filter]!+scale31(p.filterA[filter]!));
  const sign=apesign(decoded);
  p.coeffsA[a]=p.coeffsA[a]!+h[b+adaptA]!*sign;
  p.coeffsA[a+1]=p.coeffsA[a+1]!+h[b+adaptA-1]!*sign;
  p.coeffsA[a+2]=p.coeffsA[a+2]!+h[b+adaptA-2]!*sign;
  p.coeffsA[a+3]=p.coeffsA[a+3]!+h[b+adaptA-3]!*sign;
  p.coeffsB[c]=p.coeffsB[c]!+h[b+adaptB]!*sign;
  p.coeffsB[c+1]=p.coeffsB[c+1]!+h[b+adaptB-1]!*sign;
  p.coeffsB[c+2]=p.coeffsB[c+2]!+h[b+adaptB-2]!*sign;
  p.coeffsB[c+3]=p.coeffsB[c+3]!+h[b+adaptB-3]!*sign;
  p.coeffsB[c+4]=p.coeffsB[c+4]!+h[b+adaptB-4]!*sign;
  return p.filterA[filter]!|0;
 }
 private static advance64(p:Predictor64){
  p.buf++;
  if(p.buf===HISTORY_SIZE){p.history.copyWithin(0,HISTORY_SIZE,HISTORY_SIZE+PREDICTOR_SIZE);p.buf=0;}
 }
 private predictorDecodeStereo3950(count:number){
  const pDefault=this.predictor64;
  let pInterim:Predictor64|null=null,numPasses=1;
  const lcount=count;
  this.applyFilters(this.decoded[0],this.decoded[1],count);
  if(this.interimMode===-1){
   pInterim=copyPredictor64(pDefault);
   numPasses++;
   this.interim[0].set(this.decoded[0].subarray(0,count));
   this.interim[1].set(this.decoded[1].subarray(0,count));
  }
  for(let pass=0;pass<numPasses;pass++){
   const interimMode=this.interimMode>0||pass?1:0;
   const p=pass?pInterim!:pDefault,[d0,d1]=pass?this.interim:this.decoded;
   p.buf=0;
   for(let i=0;i<lcount;i++){
    // Predictor Y
    const a0=ApeDecoder.predictorUpdateFilter(p,d0[i]!,0,YDELAYA,YDELAYB,YADAPTCOEFFSA,YADAPTCOEFFSB,interimMode);
    const a1=ApeDecoder.predictorUpdateFilter(p,d1[i]!,1,XDELAYA,XDELAYB,XADAPTCOEFFSA,XADAPTCOEFFSB,interimMode);
    d0[i]=a0;d1[i]=a1;
    if(numPasses>1){
     const left=(a1-Math.trunc(a0/2))|0,right=(left+a0)|0;
     const nabs=(v:number)=>v<=0?v:-v;
     if(Math.min(nabs(left),nabs(right))<-(1<<23)){
      this.interimMode=interimMode?0:1;
      this.messages.push(`Interim mode: ${this.interimMode}`);
      break;
     }
    }
    // Combined
    ApeDecoder.advance64(p);
   }
  }
  if(numPasses>1&&this.interimMode>0){
   this.decoded[0].set(this.interim[0].subarray(0,lcount));
   this.decoded[1].set(this.interim[1].subarray(0,lcount));
   this.predictor64=pInterim!;
   this.predictor64.buf=0;
  }
 }
 private predictorDecodeMono3950(count:number){
  const p=this.predictor64,h=p.history,d0=this.decoded[0];
  this.applyFilters(d0,null,count);
  let currentA=p.lastA[0]!|0;
  for(let i=0;i<count;i++){
   const A=d0[i]!,b=p.buf;
   h[b+YDELAYA]=currentA;
   h[b+YDELAYA-1]=exact(h[b+YDELAYA]!-h[b+YDELAYA-1]!);
   // int32_t predictionA: the 64-bit sum of products is narrowed on assignment.
   const predictionA=dot32(h,[b+YDELAYA,b+YDELAYA-1,b+YDELAYA-2,b+YDELAYA-3],p.coeffsA,0,4);
   currentA=(A+(predictionA>>10))|0;
   h[b+YADAPTCOEFFSA]=apesign(h[b+YDELAYA]!|0);
   h[b+YADAPTCOEFFSA-1]=apesign(h[b+YDELAYA-1]!|0);
   const sign=apesign(A);
   p.coeffsA[0]=p.coeffsA[0]!+h[b+YADAPTCOEFFSA]!*sign;
   p.coeffsA[1]=p.coeffsA[1]!+h[b+YADAPTCOEFFSA-1]!*sign;
   p.coeffsA[2]=p.coeffsA[2]!+h[b+YADAPTCOEFFSA-2]!*sign;
   p.coeffsA[3]=p.coeffsA[3]!+h[b+YADAPTCOEFFSA-3]!*sign;
   ApeDecoder.advance64(p);
   p.filterA[0]=exact(currentA+scale31(p.filterA[0]!));
   d0[i]=p.filterA[0]!|0;
  }
  p.lastA[0]=currentA;
 }

 // ---- NN filters ----
 private static initFilter(f:Filter){
  const order=f.order;
  f.buf.fill(0,0,order*3);
  f.delay=order+order*2;f.adapt=order+order;f.avg=0;
 }
 private doApplyFilter(f:Filter,data:Int32Array,count:number,order:number,fracbits:number){
  const buf=f.buf,history=order,round=2**(fracbits-1),scale=2**fracbits;
  for(let i=0;i<count;i++){
   // round fixedpoint scalar product
   let res=scalarproductAndMaddInt16(buf,0,f.delay-order,f.adapt-order,order,apesign(data[i]!));
   res=Math.floor((res+round)/scale);
   res=(res+data[i]!)|0;
   data[i]=res;
   // Update the output history
   buf[f.delay++]=clipInt16(res);
   if(this.fileVersion<3980){
    // Version ??? to < 3.98 files (untested)
    buf[f.adapt]=res===0?0:((res>>28)&8)-4;
    buf[f.adapt-4]=buf[f.adapt-4]!>>1;
    buf[f.adapt-8]=buf[f.adapt-8]!>>1;
   }else{
    // Version 3.98 and later files: update the adaption coefficients
    const absres=Math.abs(res);
    if(absres)buf[f.adapt]=apesign(res)*(8<<((absres>f.avg*3?1:0)+(absres>((f.avg+Math.floor(f.avg/3))>>>0)?1:0)));
    else buf[f.adapt]=0;
    f.avg=(f.avg+Math.trunc(((absres-f.avg)|0)/16))>>>0;
    buf[f.adapt-1]=buf[f.adapt-1]!>>1;
    buf[f.adapt-2]=buf[f.adapt-2]!>>1;
    buf[f.adapt-8]=buf[f.adapt-8]!>>1;
   }
   f.adapt++;
   // Have we filled the history buffer?
   if(f.delay===history+HISTORY_SIZE+order*2){
    buf.copyWithin(history,f.delay-order*2,f.delay);
    f.delay=history+order*2;
    f.adapt=history+order;
   }
  }
 }
 private applyFilters(d0:Int32Array,d1:Int32Array|null,count:number){
  for(let i=0;i<this.filters.length;i++){
   const order=APE_FILTER_ORDERS[this.fset]![i]!,fracbits=APE_FILTER_FRACBITS[this.fset]![i]!,pair=this.filters[i]!;
   this.doApplyFilter(pair[0]!,d0,count,order,fracbits);
   if(d1)this.doApplyFilter(pair[1]!,d1,count,order,fracbits);
  }
 }
 private initFrameDecoder():number{
  if(this.initEntropyDecoder()<0)return -1;
  this.initPredictorDecoder();
  for(const pair of this.filters)for(const f of pair)ApeDecoder.initFilter(f);
  return 0;
 }
 private unpackMono(count:number){
  if(this.frameflags&APE_FRAMECODE_STEREO_SILENCE)return;// We are pure silence, so we're done.
  this.entropyDecodeMono(count);
  if(this.error)return;
  // Now apply the predictor decoding
  if(this.fileVersion<3930)this.predictorDecode3800(count,false);
  else if(this.fileVersion<3950)this.predictorDecode3930(count,false);
  else this.predictorDecodeMono3950(count);
  // Pseudo-stereo - just copy left channel to right channel
  if(this.channels===2)this.decoded[1].set(this.decoded[0].subarray(0,count));
 }
 private unpackStereo(count:number){
  const [d0,d1]=this.decoded;
  if((this.frameflags&APE_FRAMECODE_STEREO_SILENCE)===APE_FRAMECODE_STEREO_SILENCE)return;// pure silence
  this.entropyDecodeStereo(count);
  if(this.error)return;
  if(this.fileVersion<3930)this.predictorDecode3800(count,true);
  else if(this.fileVersion<3950)this.predictorDecode3930(count,true);
  else this.predictorDecodeStereo3950(count);
  // Decorrelate and scale to output depth
  for(let i=0;i<count;i++){
   const left=(d1[i]!-Math.trunc(d0[i]!/2))|0,right=(left+d0[i]!)|0;
   d0[i]=left;d1[i]=right;
  }
 }
}
export const APE_MAX_CHANNELS=MAX_CHANNELS;
