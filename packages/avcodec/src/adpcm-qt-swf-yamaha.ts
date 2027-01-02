/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 adaptation of the ADPCM_IMA_QT, ADPCM_SWF and ADPCM_YAMAHA paths of libavcodec/adpcm.c
 * (adpcm_decode_init channel limits, get_nb_samples, ff_adpcm_ima_qt_expand_nibble, adpcm_yamaha_expand_nibble,
 * adpcm_swf_decode and the adpcm_decode_frame cases) and libavcodec/adpcmenc.c (adpcm_encode_init geometry,
 * adpcm_ima_qt_compress_sample, adpcm_ima_compress_sample, adpcm_yamaha_compress_sample and the non-trellis
 * adpcm_encode_frame cases), with the libavcodec/adpcm_data.c tables.
 * See ../NOTICE-ADPCM-QT-SWF-YAMAHA and ../COPYING.LGPLv2.1.
 */
import {ADPCM_INDEX_TABLE,ADPCM_STEP_TABLE,ADPCM_SWF_INDEX_TABLES,ADPCM_YAMAHA_DIFFLOOKUP,ADPCM_YAMAHA_INDEXSCALE,clipInt16,clipStepIndex,imaCompressSample} from './adpcm-tables.js';

export type AdpcmQtSwfYamahaCodec='adpcm_ima_qt'|'adpcm_swf'|'adpcm_yamaha';
export class AdpcmCodecError extends Error {
 constructor(readonly code:'invalid-argument'|'invalid-data'|'resource-limit',message:string){super(message);}
}
/** The block_size AVOption of adpcmenc.c (adpcm_yamaha's AVClass): AV_OPT_TYPE_INT, default 1024, range 32..8192. */
export const ADPCM_YAMAHA_BLOCK_SIZE_MIN=32,ADPCM_YAMAHA_BLOCK_SIZE_MAX=8192,ADPCM_YAMAHA_BLOCK_SIZE_DEFAULT=1024;
/** CODEC_SAMPLERATES of the adpcm_swf encoder. */
export const ADPCM_SWF_SAMPLE_RATES:readonly number[]=Object.freeze([11025,22050,44100]);
/** The hardcoded adpcm_swf frame size ("according to the SWF spec"). */
export const ADPCM_SWF_FRAME_SIZE=4096;
export const ADPCM_IMA_QT_FRAME_SIZE=64;

export interface AdpcmEncoderGeometry {
 /** avctx->frame_size: samples per channel in one packet. */
 readonly frameSize:number;
 /** avctx->block_align: bytes of every packet. */
 readonly blockAlign:number;
}
const checkChannels=(channels:number,codec:string)=>{
 if(!Number.isSafeInteger(channels)||channels<1||channels>2)throw new AdpcmCodecError('invalid-argument',`${codec} encodes mono or stereo only`);
};
/**
 * adpcm_encode_init for the three codecs. adpcm_ima_qt and adpcm_swf have no AVClass, so their block_size stays 0 (it
 * passes the power-of-two check); adpcm_yamaha's must be a power of two ("block size must be power of 2", AVERROR(EINVAL)).
 */
export function adpcmEncoderGeometry(codec:AdpcmQtSwfYamahaCodec,channels:number,blockSize=ADPCM_YAMAHA_BLOCK_SIZE_DEFAULT):AdpcmEncoderGeometry{
 checkChannels(channels,codec);
 if(codec==='adpcm_ima_qt')return Object.freeze({frameSize:ADPCM_IMA_QT_FRAME_SIZE,blockAlign:34*channels});
 // (2 + channels * (22 + 4 * (frame_size - 1)) + 7) / 8: the 2-bit code size, then per channel a 16-bit sample, a 6-bit
 // step index and 4095 4-bit codes.
 if(codec==='adpcm_swf')return Object.freeze({frameSize:ADPCM_SWF_FRAME_SIZE,blockAlign:Math.trunc((2+channels*(22+4*(ADPCM_SWF_FRAME_SIZE-1))+7)/8)});
 if(!Number.isSafeInteger(blockSize)||blockSize<ADPCM_YAMAHA_BLOCK_SIZE_MIN||blockSize>ADPCM_YAMAHA_BLOCK_SIZE_MAX)throw new AdpcmCodecError('invalid-argument','Invalid adpcm_yamaha block size');
 if(blockSize&(blockSize-1))throw new AdpcmCodecError('invalid-argument','block size must be power of 2');
 return Object.freeze({frameSize:Math.trunc(blockSize*2/channels),blockAlign:blockSize});
}

interface ImaStatus {prevSample:number;stepIndex:number}
interface YamahaStatus {predictor:number;step:number}
/** adpcm_ima_qt_compress_sample: successive approximation of |delta| against step, step >> 1 and step >> 2. */
function imaQtCompressSample(c:ImaStatus,sample:number):number{
 let delta=sample-c.prevSample,step=ADPCM_STEP_TABLE[c.stepIndex]!,nibble=delta<0?8:0;
 delta=Math.abs(delta);
 let diff=delta+(step>>3);
 if(delta>=step){nibble|=4;delta-=step;}
 step>>=1;
 if(delta>=step){nibble|=2;delta-=step;}
 step>>=1;
 if(delta>=step){nibble|=1;delta-=step;}
 diff-=delta;
 c.prevSample=clipInt16(nibble&8?c.prevSample-diff:c.prevSample+diff);
 c.stepIndex=clipStepIndex(c.stepIndex+ADPCM_INDEX_TABLE[nibble]!);
 return nibble;
}
/** adpcm_yamaha_compress_sample; a zero step (the zeroed priv_data) starts at predictor 0, step 127. */
function yamahaCompressSample(c:YamahaStatus,sample:number):number{
 if(!c.step){c.predictor=0;c.step=127;}
 const delta=sample-c.predictor;
 const nibble=Math.min(7,Math.trunc(Math.abs(delta)*4/c.step))+(delta<0?8:0);
 c.predictor=clipInt16(c.predictor+Math.trunc(c.step*ADPCM_YAMAHA_DIFFLOOKUP[nibble]!/8));
 const step=(c.step*ADPCM_YAMAHA_INDEXSCALE[nibble]!)>>8;
 c.step=step<127?127:step>24576?24576:step;
 return nibble;
}

/** MSB-first put_bits into a zero-filled buffer of exactly the packet size; flush_put_bits pads with zero bits. */
class BitWriter {
 private at=0;
 constructor(readonly out:Uint8Array){}
 put(bits:number,value:number){
  for(let i=bits-1;i>=0;i--){
   if((value>>>i)&1){const byte=this.at>>3;if(byte>=this.out.length)throw new AdpcmCodecError('invalid-data','ADPCM packet overflow');this.out[byte]=this.out[byte]!|(0x80>>(this.at&7));}
   this.at++;
  }
  if(this.at>this.out.length*8)throw new AdpcmCodecError('invalid-data','ADPCM packet overflow');
 }
 get bitCount(){return this.at;}
}
/** MSB-first get_bits over a buffer of size bytes (callers bound every read as adpcm_swf_decode does). */
class BitReader {
 private at=0;
 constructor(private readonly data:Uint8Array){}
 get(bits:number):number{
  let value=0;
  for(let i=0;i<bits;i++){const byte=this.data[this.at>>3]??0;value=(value<<1)|((byte>>(7-(this.at&7)))&1);this.at++;}
  return value;
 }
 /** get_sbits: sign-extended. */
 signed(bits:number):number{const value=this.get(bits);return (value<<(32-bits))>>(32-bits);}
 get count(){return this.at;}
}

export interface AdpcmEncoder {
 readonly codec:AdpcmQtSwfYamahaCodec;
 readonly channels:number;
 readonly geometry:AdpcmEncoderGeometry;
 /**
  * Encodes one frame of exactly frameSize samples per channel (the caller pads a short last frame with silence, as
  * encode.c pad_last_frame does: none of these encoders has AV_CODEC_CAP_SMALL_LAST_FRAME). planes[c] holds channel c's
  * int16 samples. Returns a fresh block_align packet.
  */
 encodeFrame(planes:readonly Int16Array[],signal?:AbortSignal):Uint8Array;
}
/**
 * Stateful non-trellis encoder. ADPCMChannelStatus starts zeroed and carries across packets: adpcm_ima_qt keeps its
 * unquantised prev_sample and step index (the header stores the top 9 bits of prev_sample), adpcm_swf clips the carried
 * step index to 6 bits and restarts prev_sample from each frame's first sample, adpcm_yamaha keeps predictor and step.
 */
export function createAdpcmEncoder(options:{readonly codec:AdpcmQtSwfYamahaCodec;readonly channels:number;readonly blockSize?:number}):AdpcmEncoder{
 const {codec,channels}=options,geometry=adpcmEncoderGeometry(codec,channels,options.blockSize),{frameSize,blockAlign}=geometry;
 const ima:ImaStatus[]=Array.from({length:channels},()=>({prevSample:0,stepIndex:0}));
 const yamaha:YamahaStatus[]=Array.from({length:channels},()=>({predictor:0,step:0}));
 const stereo=channels===2;
 return Object.freeze({codec,channels,geometry,encodeFrame(planes:readonly Int16Array[],signal?:AbortSignal):Uint8Array{
  signal?.throwIfAborted();
  if(!Array.isArray(planes)||planes.length!==channels||planes.some(plane=>!(plane instanceof Int16Array)||plane.length!==frameSize))throw new AdpcmCodecError('invalid-data',`${codec} frames must hold frame_size samples per channel`);
  const out=new Uint8Array(blockAlign);
  if(codec==='adpcm_ima_qt'){
   const pb=new BitWriter(out);
   for(let ch=0;ch<channels;ch++){
    const status=ima[ch]!,plane=planes[ch]!;
    pb.put(9,(status.prevSample&0xffff)>>7);
    pb.put(7,status.stepIndex);
    for(let i=0;i<64;i+=2){
     const t1=imaQtCompressSample(status,plane[i]!),t2=imaQtCompressSample(status,plane[i+1]!);
     pb.put(4,t2);pb.put(4,t1);
    }
   }
   if(pb.bitCount!==blockAlign*8)throw new AdpcmCodecError('invalid-data','adpcm_ima_qt block geometry mismatch');
  }else if(codec==='adpcm_swf'){
   const pb=new BitWriter(out);
   pb.put(2,2);// AdpcmCodeSize: 4-bit codes
   for(let i=0;i<channels;i++){
    const status=ima[i]!,first=planes[i]![0]!;
    status.stepIndex=status.stepIndex<0?0:status.stepIndex>63?63:status.stepIndex;// av_clip_uintp2(step_index, 6)
    pb.put(16,first&0xffff);pb.put(6,status.stepIndex);
    status.prevSample=first;
   }
   for(let i=1;i<frameSize;i++){
    if((i&1023)===0)signal?.throwIfAborted();
    pb.put(4,imaCompressSample(ima[0]!,planes[0]![i]!));
    if(stereo)pb.put(4,imaCompressSample(ima[1]!,planes[1]![i]!));
   }
  }else{
   // Interleaved s16 input: one byte per two samples, the low nibble from status[0], the high one from status[st].
   let dst=0,index=0;
   const sample=(n:number)=>planes[n%channels]![Math.trunc(n/channels)]!;
   for(let n=(frameSize>>1)*channels;n>0;n--){
    if((n&1023)===0)signal?.throwIfAborted();
    const low=yamahaCompressSample(yamaha[0]!,sample(index++));
    out[dst++]=low|(yamahaCompressSample(yamaha[stereo?1:0]!,sample(index++))<<4);
   }
   if(dst!==blockAlign||index!==frameSize*channels)throw new AdpcmCodecError('invalid-data','adpcm_yamaha block geometry mismatch');
  }
  return out;
 }});
}

/**
 * get_nb_samples for one packet (0: "invalid number of samples in packet", AVERROR_INVALIDDATA). adpcm_ima_qt needs
 * 34 * channels bytes and yields 64 samples (the decoder consumes one block per call); adpcm_yamaha yields
 * buf_size * 2 / channels; adpcm_swf counts the 4096-sample blocks and the samples of a partial last block from the
 * code size in the first two bits.
 */
export function adpcmPacketSamples(codec:AdpcmQtSwfYamahaCodec,data:Uint8Array,channels:number):number{
 const size=data.length;
 if(channels<=0||size>Math.trunc(2147483647/14))return 0;
 if(codec==='adpcm_ima_qt')return size<34*channels?0:64;
 if(codec==='adpcm_yamaha')return Math.trunc(size*2/channels);
 if(!size)return 0;
 const bufBits=size*8-2,nbits=(data[0]!>>6)+2,header=22*channels,block=header+nbits*channels*4095;
 const blocks=Math.trunc(bufBits/block),left=bufBits-blocks*block;
 let samples=blocks*4096;
 if(left>=header)samples+=1+Math.trunc((left-header)/(nbits*channels));
 return samples;
}

export interface AdpcmDecodedPacket {
 /** Interleaved s16 samples (adpcm_ima_qt's s16p planes repacked). */
 readonly samples:Int16Array;
 /** Samples per channel. */
 readonly count:number;
 /** bytestream2_tell after the call: the caller resubmits the rest of the packet (decode.c) when it is shorter than the packet. */
 readonly consumed:number;
}
export interface AdpcmDecoder {
 readonly codec:AdpcmQtSwfYamahaCodec;
 readonly channels:number;
 /** One adpcm_decode_frame call on the (remaining) packet bytes. */
 decode(data:Uint8Array,signal?:AbortSignal):AdpcmDecodedPacket;
 /** adpcm_flush: the zeroed context of a seek. */
 flush():void;
}
/**
 * Stateful decoder. adpcm_ima_qt keeps each channel's predictor across blocks while a block header repeats the step index
 * with a predictor within 0x7f; adpcm_yamaha keeps predictor and step; adpcm_swf restarts from every block header.
 */
export function createAdpcmDecoder(options:{readonly codec:AdpcmQtSwfYamahaCodec;readonly channels:number;readonly maxSamples?:number}):AdpcmDecoder{
 const {codec,channels}=options,maxSamples=options.maxSamples??1<<22;
 // adpcm_decode_init: min 1, max 2 channels for all three codecs ("Invalid number of channels", AVERROR(EINVAL)).
 if(!Number.isSafeInteger(channels)||channels<1||channels>2)throw new AdpcmCodecError('invalid-argument','Invalid number of channels');
 let status:{predictor:number;stepIndex:number;step:number}[]=[];
 const flush=()=>{status=Array.from({length:channels},()=>({predictor:0,stepIndex:0,step:0}));};
 flush();
 const stereo=channels===2;
 const qtExpand=(c:{predictor:number;stepIndex:number},nibble:number)=>{
  const step=ADPCM_STEP_TABLE[c.stepIndex]!,stepIndex=clipStepIndex(c.stepIndex+ADPCM_INDEX_TABLE[nibble]!);
  let diff=step>>3;
  if(nibble&4)diff+=step;
  if(nibble&2)diff+=step>>1;
  if(nibble&1)diff+=step>>2;
  c.predictor=clipInt16(nibble&8?c.predictor-diff:c.predictor+diff);
  c.stepIndex=stepIndex;
  return c.predictor;
 };
 const yamahaExpand=(c:{predictor:number;step:number},nibble:number)=>{
  if(!c.step){c.predictor=0;c.step=127;}
  c.predictor=clipInt16(c.predictor+Math.trunc(c.step*ADPCM_YAMAHA_DIFFLOOKUP[nibble]!/8));
  const step=(c.step*ADPCM_YAMAHA_INDEXSCALE[nibble]!)>>8;
  c.step=step<127?127:step>24576?24576:step;
  return c.predictor;
 };
 return Object.freeze({codec,channels,flush,decode(data:Uint8Array,signal?:AbortSignal):AdpcmDecodedPacket{
  signal?.throwIfAborted();
  if(!(data instanceof Uint8Array))throw new AdpcmCodecError('invalid-data',`Invalid ${codec} packet`);
  const count=adpcmPacketSamples(codec,data,channels);
  if(count<=0)throw new AdpcmCodecError('invalid-data','invalid number of samples in packet');
  if(count>maxSamples)throw new AdpcmCodecError('resource-limit',`${codec} frame exceeds allocation limit`);
  const out=new Int16Array(count*channels);
  let consumed:number;
  if(codec==='adpcm_ima_qt'){
   let at=0;
   for(let channel=0;channel<channels;channel++){
    const cs=status[channel]!;
    // (pppppp) (piiiiiii): bits 15-7 are the top 9 bits of the 16-bit initial predictor.
    let predictor=((data[at]!<<8|data[at+1]!)<<16)>>16;at+=2;
    const stepIndex=predictor&0x7f;
    predictor&=~0x7f;
    if(cs.stepIndex!==stepIndex||Math.abs(predictor-cs.predictor)>0x7f){cs.stepIndex=stepIndex;cs.predictor=predictor;}
    if(cs.stepIndex>88)throw new AdpcmCodecError('invalid-data',`ERROR: step_index[${channel}] = ${cs.stepIndex}`);
    for(let m=0;m<64;m+=2){
     const byte=data[at++]!;
     out[m*channels+channel]=qtExpand(cs,byte&0x0f);
     out[(m+1)*channels+channel]=qtExpand(cs,byte>>4);
    }
   }
   consumed=at;
  }else if(codec==='adpcm_yamaha'){
   let at=0,dst=0;
   for(let n=count>>(stereo?0:1);n>0;n--){
    if((n&4095)===0)signal?.throwIfAborted();
    const v=data[at++]!;
    out[dst++]=yamahaExpand(status[0]!,v&0x0f);
    out[dst++]=yamahaExpand(status[stereo?1:0]!,v>>4);
   }
   consumed=at;
  }else{
   // adpcm_swf_decode: the whole packet is consumed (bytestream2_seek to the end).
   const gb=new BitReader(data),size=data.length*8;
   const nbBits=gb.get(2)+2,table=ADPCM_SWF_INDEX_TABLES[nbBits-2]!,k0=1<<(nbBits-2),signMask=1<<(nbBits-1);
   let dst=0;
   while(gb.count<=size-22*channels){
    signal?.throwIfAborted();
    for(let i=0;i<channels;i++){
     const c=status[i]!;
     c.predictor=gb.signed(16);out[dst++]=c.predictor;
     c.stepIndex=gb.get(6);
    }
    for(let n=0;gb.count<=size-nbBits*channels&&n<4095;n++){
     for(let i=0;i<channels;i++){
      const c=status[i]!,delta=gb.get(nbBits);
      let step=ADPCM_STEP_TABLE[c.stepIndex]!,vpdiff=0,k=k0;
      do{if(delta&k)vpdiff+=step;step>>=1;k>>=1;}while(k);
      vpdiff+=step;
      c.predictor+=delta&signMask?-vpdiff:vpdiff;
      c.stepIndex=clipStepIndex(c.stepIndex+table[delta&~signMask]!);
      c.predictor=clipInt16(c.predictor);
      out[dst++]=c.predictor;
     }
    }
   }
   if(dst!==count*channels)throw new AdpcmCodecError('invalid-data','adpcm_swf sample count mismatch');
   consumed=data.length;
  }
  return {samples:out,count,consumed};
 }});
}
