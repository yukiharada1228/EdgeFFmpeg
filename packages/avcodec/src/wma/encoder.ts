// SPDX-License-Identifier: LGPL-2.1-or-later
// WMA v1/v2 encoders adapted from the pinned FFmpeg 9.0.2 libavcodec/wmaenc.c (encode_init, apply_window_and_mdct,
// init_exp, encode_exp_vlc, encode_block, encode_frame, encode_superframe) on top of the shared ff_wma_init state that the
// decoder port computes (libavcodec/wma.c: block sizes, exponent bands, coefs_end, high bands, coefficient VLC choice) and
// libavcodec/put_bits.h. Input is planar binary32 (AV_SAMPLE_FMT_FLTP), one frame_len frame per call; output is one
// block_align superframe. The arithmetic follows the darwin-arm64 reference: the NEON AVFloatDSPContext kernels
// (vector_fmul_scalar, vector_fmul_reverse, vector_fmul, each product rounded), the forward av_tx MDCT of
// ./mdct-forward.ts, binary32 quantisation (the float quotient widened for lrint) and ff_exp10 through the reference exp2
// model. See ../../NOTICE-WMA-ENCODER.
import {darwinExp2} from '@edge-ffmpeg/swresample';
import {WmaDecoder,WmaDecodeError,wmaTotalGainToBits} from './decoder.js';
import {ForwardMdct} from './mdct-forward.js';
import {aacScalefactorBits,aacScalefactorCode,coefVlcs} from './tables.js';

const F=Math.fround;
const MAX_CHANNELS=2,MAX_CODED_SUPERFRAME_SIZE=32768;
const M_LOG2_10=3.32192809488736234787;
/** AVERROR(EINVAL) as a process exit status. */
const EINVAL_STATUS=234;

export class WmaEncodeError extends Error {
 /** exitCode: the Native process status for the same failure (the negated AVERROR, modulo 256). */
 constructor(readonly code:'invalid-argument'|'unsupported',message:string,readonly exitCode?:number){super(message);}
}
export interface WmaEncoderConfig {
 /** 1 for wmav1, 2 for wmav2. */
 readonly version:1|2;
 readonly sampleRate:number;readonly channels:number;
 /** AVCodecContext.bit_rate (the "b" option, 128000 from the ffmpeg CLI audio default). */
 readonly bitRate:number;
}

/** ff_exp10(x) = exp2(M_LOG2_10 * x) with the reference libm exp2. */
const exp10=(x:number)=>darwinExp2(M_LOG2_10*x);
/** lrint in the default round-to-nearest-even mode, for |x| <= 32768. */
function lrint(x:number):number{
 const lower=Math.floor(x),fraction=x-lower;
 return (fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1)|0;
}

/** The PutBitContext of libavcodec/put_bits.h over a fixed buffer (big-endian, most significant bit first). */
class PutBits {
 private bitBuf=0;private bitLeft=32;private at=0;private overflow=false;
 constructor(private readonly buffer:Uint8Array){}
 reset(){this.bitBuf=0;this.bitLeft=32;this.at=0;this.overflow=false;}
 /** put_bits(n, value) for 0 < n <= 31 (value < 2^n). */
 put(n:number,value:number):void{
  if(n<this.bitLeft){this.bitBuf=(this.bitBuf*2**n+value)>>>0;this.bitLeft-=n;return;}
  const rest=n-this.bitLeft;
  const word=((this.bitBuf*2**this.bitLeft)+Math.floor(value/2**rest))>>>0;
  this.store(word);
  this.bitBuf=rest?value&((1<<rest)-1):0;this.bitLeft=32-rest;
 }
 private store(word:number){
  if(this.at+4>this.buffer.length){this.overflow=true;return;}
  this.buffer[this.at]=word>>>24;this.buffer[this.at+1]=(word>>>16)&255;this.buffer[this.at+2]=(word>>>8)&255;this.buffer[this.at+3]=word&255;this.at+=4;
 }
 /** put_bits_count. */
 count():number{return this.at*8+32-this.bitLeft;}
 /** align_put_bits. */
 align():void{const pad=(32-this.bitLeft)&7;if(pad)this.put(8-pad,0);}
 /** flush_put_bits: the pending whole and partial bytes. */
 flush():void{
  let value=this.bitBuf*2**this.bitLeft,remaining=32-this.bitLeft;
  while(remaining>0){if(this.at<this.buffer.length)this.buffer[this.at]=Math.floor(value/2**24)&255;this.at++;value=(value*256)%2**32;remaining-=8;}
  this.bitBuf=0;this.bitLeft=32;
 }
 get failed():boolean{return this.overflow;}
}

interface CoefEncodeTable {readonly huffbits:Uint8Array;readonly huffcodes:Uint32Array;readonly levels:Uint16Array;readonly maxLevel:number;readonly intTable:Uint16Array}
/** init_coef_vlc's int_table (the first code index of every level) plus the raw code tables. */
function coefEncodeTable(index:number):CoefEncodeTable{
 const spec=coefVlcs[index]!,intTable=new Uint16Array(spec.levels.length);
 let i=2,k=0;
 while(i<spec.n){intTable[k]=i;i+=spec.levels[k++]!;}
 return {huffbits:spec.huffbits,huffcodes:spec.huffcodes,levels:spec.levels,maxLevel:spec.levels.length,intTable};
}
/** The fixed exponent of every band (wmaenc.c fixed_exp). */
const FIXED_EXP=20;

/** The WMACodecContext of one open wmav1/wmav2 encoder. */
export class WmaEncoder {
 readonly version:1|2;readonly channels:number;readonly sampleRate:number;readonly bitRate:number;
 /** AVCodecContext.extradata: flags1 = 0 and flags2 = 1 (VLC exponents only). */
 readonly extradata:Uint8Array;
 /** AVCodecContext.block_align: the size of every packet. */
 readonly blockAlign:number;
 /** AVCodecContext.frame_size and initial_padding: frame_len. */
 readonly frameLen:number;
 readonly frameLenBits:number;readonly useNoiseCoding:boolean;readonly coefTableIndex:number;
 private readonly coefsStart:number;private readonly coefsEnd:number;private readonly exponentBands:Int32Array;private readonly exponentHighSize:number;
 private readonly window:Float32Array;private readonly mdct:ForwardMdct;private readonly msStereo:boolean;
 private readonly coef:readonly [CoefEncodeTable,CoefEncodeTable];
 private readonly frameOut:Float32Array[];private readonly output:Float32Array;private readonly coefs:Float32Array[];private readonly coefs1:Int32Array[];
 private readonly exponents:Float32Array;private readonly maxExponent:number;private readonly mdctNorm:number;
 private readonly buffer=new Uint8Array(2*MAX_CODED_SUPERFRAME_SIZE);private readonly pb=new PutBits(this.buffer);

 constructor(config:WmaEncoderConfig){
  const {version,sampleRate,channels,bitRate}=config;
  if(version!==1&&version!==2)throw new WmaEncodeError('unsupported','Only WMA v1 and v2 encoders are implemented');
  if(![sampleRate,channels,bitRate].every(Number.isSafeInteger)||channels<1||sampleRate<1)throw new WmaEncodeError('invalid-argument','Invalid WMA encoder parameters');
  // encode_init
  if(channels>MAX_CHANNELS)throw new WmaEncodeError('invalid-argument',`too many channels: got ${channels}, need ${MAX_CHANNELS} or fewer`,EINVAL_STATUS);
  if(sampleRate>48000)throw new WmaEncodeError('invalid-argument',`sample rate is too high: ${sampleRate} > 48kHz`,EINVAL_STATUS);
  if(bitRate<24000)throw new WmaEncodeError('invalid-argument',`bitrate too low: got ${bitRate}, need 24000 or higher`,EINVAL_STATUS);
  this.version=version;this.channels=channels;this.sampleRate=sampleRate;this.bitRate=bitRate;
  const flags2=1;
  this.extradata=version===1?Uint8Array.of(0,0,flags2,0):Uint8Array.of(0,0,0,0,flags2,0,0,0,0,0);
  // ff_wma_init(avctx, flags2) is shared with the decoder; its state (and its -1 / AVERROR_PATCHWELCOME failures) come
  // from the decoder port, opened with the same extradata. block_align is not used by ff_wma_init.
  let shared:WmaDecoder;
  try{shared=new WmaDecoder({version,sampleRate,channels,bitRate,blockAlign:1,extradata:this.extradata});}
  catch(error){
   if(error instanceof WmaDecodeError)throw new WmaEncodeError(error.code==='unsupported'?'unsupported':'invalid-argument',error.message,error.exitCode);
   throw error;
  }
  this.msStereo=channels===2;
  this.frameLenBits=shared.frameLenBits;this.frameLen=shared.frameLen;this.useNoiseCoding=shared.useNoiseCoding;
  this.coefsStart=shared.coefsStart;this.coefsEnd=shared.coefsEnd[0]!;this.exponentBands=shared.exponentBands[0]!;this.exponentHighSize=shared.exponentHighSizes[0]!;
  this.coefTableIndex=shared.coefTableIndex;
  this.coef=[coefEncodeTable(2*shared.coefTableIndex),coefEncodeTable(2*shared.coefTableIndex+1)];
  this.window=shared.windows[0]!;
  this.mdct=new ForwardMdct(this.frameLen,1);
  // block_align = bit_rate * (int64_t)frame_len / (sample_rate * 8), at most MAX_CODED_SUPERFRAME_SIZE.
  const align=BigInt(bitRate)*BigInt(this.frameLen)/(BigInt(sampleRate)*8n);
  const clamped=align>BigInt(MAX_CODED_SUPERFRAME_SIZE)?MAX_CODED_SUPERFRAME_SIZE:Number(align);
  // avctx->block_align is an int: the 64-bit quotient is truncated to 32 bits (only reachable with absurd bit rates).
  this.blockAlign=clamped|0;
  if(this.blockAlign<=0)throw new WmaEncodeError('unsupported','WMA encoder block_align would be zero or negative');
  const blockLen=this.frameLen;
  this.frameOut=Array.from({length:channels},()=>new Float32Array(2*blockLen));
  this.output=new Float32Array(2*blockLen);
  this.coefs=Array.from({length:channels},()=>new Float32Array(blockLen));
  this.coefs1=Array.from({length:channels},()=>new Int32Array(blockLen));
  // init_exp with fixed_exp: every band gets ff_exp10(20 / 16.0) rounded to float, which is also max_exponent.
  const v=F(exp10(FIXED_EXP*(1/16)));
  this.exponents=new Float32Array(blockLen).fill(v);this.maxExponent=v;
  // mdct_norm = 1.0 / (float)n4, times sqrt(n4) for version 1.
  const n4=blockLen/2;
  let norm=F(1/F(n4));
  if(version===1)norm=F(norm*Math.sqrt(n4));
  this.mdctNorm=norm;
 }

 /**
  * encode_superframe for one frame of frame_len samples per channel (encode.c has padded the last one with silence).
  * Returns the block_align bytes of the packet.
  */
 encode(planes:readonly Float32Array[]):Uint8Array{
  if(planes.length!==this.channels||planes.some(plane=>plane.length<this.frameLen))throw new WmaEncodeError('invalid-argument','WMA encoder frames must carry frame_len samples per channel');
  this.applyWindowAndMdct(planes);
  if(this.msStereo){
   const c0=this.coefs[0]!,c1=this.coefs[1]!;
   for(let i=0;i<this.frameLen;i++){const a=F(c0[i]!*0.5),b=F(c1[i]!*0.5);c0[i]=F(a+b);c1[i]=F(a-b);}
  }
  let totalGain=128,error=0;
  for(let i=64;i;i>>=1){
   error=this.encodeFrame(totalGain-i);
   if(error<=0)totalGain-=i;
  }
  while(totalGain<=128&&error>0)error=this.encodeFrame(totalGain++);
  if(error>0)throw new WmaEncodeError('invalid-argument','Invalid input data or requested bitrate too low, cannot encode',EINVAL_STATUS);
  const pb=this.pb;
  let pad=this.blockAlign-(pb.count()>>3);
  while(pad-->0)pb.put(8,0x4e);
  pb.flush();
  return this.buffer.slice(0,this.blockAlign);
 }

 private applyWindowAndMdct(planes:readonly Float32Array[]):void{
  const windowLen=this.frameLen,win=this.window,output=this.output;
  const n=F(2*32768/windowLen);
  for(let ch=0;ch<this.channels;ch++){
   const frameOut=this.frameOut[ch]!,audio=planes[ch]!;
   output.set(frameOut.subarray(0,windowLen));
   for(let i=0;i<windowLen;i++)frameOut[i]=F(audio[i]!*n);
   for(let i=0;i<windowLen;i++)output[windowLen+i]=F(frameOut[i]!*win[windowLen-1-i]!);
   for(let i=0;i<windowLen;i++)frameOut[i]=F(frameOut[i]!*win[i]!);
   this.mdct.run(this.coefs[ch]!,output);
   if(!Number.isFinite(this.coefs[ch]![0]!))throw new WmaEncodeError('invalid-argument','Input contains NaN/+-Inf',EINVAL_STATUS);
  }
 }

 /** encode_frame: the byte count beyond block_align (INT_MAX when encode_block fails). */
 private encodeFrame(totalGain:number):number{
  this.pb.reset();
  if(this.encodeBlock(totalGain)<0)return 2147483647;
  this.pb.align();
  if(this.pb.failed)throw new WmaEncodeError('unsupported','WMA superframe exceeds the put_bits buffer');
  return (this.pb.count()>>3)-this.blockAlign;
 }

 private encodeBlock(totalGain:number):number{
  const channels=this.channels,pb=this.pb,blockLen=this.frameLen;
  const nbCoefs=this.coefsEnd-this.coefsStart;
  if(channels===2)pb.put(1,this.msStereo?1:0);
  // channel_coded is always 1; init_exp has run in the constructor.
  for(let ch=0;ch<channels;ch++){
   const coefs1=this.coefs1[ch]!,src=this.coefs[ch]!,exponents=this.exponents;
   let mult=F(exp10(totalGain*0.05)/this.maxExponent);
   mult=F(mult*this.mdctNorm);
   for(let i=0;i<nbCoefs;i++){
    const t=F(src[this.coefsStart+i]!/F(exponents[i]!*mult));
    if(t<-32768||t>32767)return -1;
    coefs1[i]=lrint(t);
   }
  }
  for(let ch=0;ch<channels;ch++)pb.put(1,1);
  let v=totalGain-1;
  for(;v>=127;v-=127)pb.put(7,127);
  pb.put(7,v);
  const coefNbBits=wmaTotalGainToBits(totalGain);
  if(this.useNoiseCoding)for(let ch=0;ch<channels;ch++)for(let i=0;i<this.exponentHighSize;i++)pb.put(1,0);
  // block_len_bits == frame_len_bits: no parse_exponents bit. encode_exp_vlc with fixed_exp.
  for(let ch=0;ch<channels;ch++){
   const bands=this.exponentBands;let q=0,ptr=0,lastExp:number;
   if(this.version===1){lastExp=FIXED_EXP;pb.put(5,lastExp-10);q+=bands[ptr++]!;}
   else lastExp=36;
   while(q<blockLen){
    const code=FIXED_EXP-lastExp+60;
    pb.put(aacScalefactorBits[code]!,aacScalefactorCode[code]!);
    q+=bands[ptr++]!;lastExp=FIXED_EXP;
   }
  }
  for(let ch=0;ch<channels;ch++){
   const table=this.coef[ch===1&&this.msStereo?1:0],coefs1=this.coefs1[ch]!;
   let run=0;
   for(let i=0;i<nbCoefs;i++){
    const level=coefs1[i]!;
    if(level){
     const absLevel=Math.abs(level);let code=0;
     if(absLevel<=table.maxLevel&&run<table.levels[absLevel-1]!)code=run+table.intTable[absLevel-1]!;
     pb.put(table.huffbits[code]!,table.huffcodes[code]!);
     if(code===0){
      if(1<<coefNbBits<=absLevel)return -1;
      pb.put(coefNbBits,absLevel);
      pb.put(this.frameLenBits,run);
     }
     pb.put(1,level<0?1:0);
     run=0;
    }else run++;
   }
   if(run)pb.put(table.huffbits[1]!,table.huffcodes[1]!);
   if(this.version===1&&channels>=2)pb.align();
  }
  return 0;
 }
}
