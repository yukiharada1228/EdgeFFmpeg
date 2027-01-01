/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/mpegaudioenc.c adaptation: the MPEG audio Layer II encoders mp2 (USE_FLOATS
 * quantizer, scale_factor_inv_table) and mp2fixed (scale_factor_shift/scale_factor_mult), with the libavcodec/mpegaudiotab.h
 * tables, the libavcodec/mpegaudiodata.c allocation/quantizer/bitrate tables, ff_mpa_enwindow (mpegaudiodsp_data.c) and
 * ff_mpa_l2_select_table (mpegaudio.c). See ../NOTICE-MP2-ENCODER and ../COPYING.LGPLv2.1.
 */
import {mpaAllocTables,mpaL2SelectTable,mpaQuantBits,mpaQuantSteps,mpaSblimitTable} from './mp3/layer12.js';
import {mpaBitrateTab,mpaEnwindow,mpaFreqTab} from './mp3/tables.js';
import {referenceExp2} from './mp3/reference-libm.js';

export class Mp2EncodeError extends Error {
 constructor(readonly code:'invalid-argument'|'invalid-data',message:string){super(message);}
}
/** MPA_FRAME_SIZE: samples per channel in every frame (avctx->frame_size). */
export const MP2_FRAME_SIZE=1152;
/** avctx->initial_padding = 512 - 32 + 1: packet pts = frame pts - 481. */
export const MP2_INITIAL_PADDING=481;
/** CODEC_SAMPLERATES of ff_mp2_encoder and ff_mp2fixed_encoder, in declaration order. */
export const MP2_ENCODER_SAMPLE_RATES:readonly number[]=Object.freeze([44100,48000,32000,22050,24000,16000]);
/** The mp2_defaults "b" value: 0 selects the highest Layer II bitrate index (14). */
export const MP2_DEFAULT_BIT_RATE=0n;
/** mp2 uses the float quantizer (USE_FLOATS build of ff_mp2_encoder); mp2fixed the integer one (is_fixed). */
export type Mp2EncoderArithmetic='float'|'fixed';
const SBLIMIT=32,FRAC_BITS=15,WFRAC_BITS=14,WSHIFT=WFRAC_BITS+15-FRAC_BITS,P=15,SAMPLES_BUF_SIZE=4096;
/** FIX(a) = (int)(a * (1 << FRAC_BITS)) with FRAC_BITS 15. */
const fix=(value:number)=>Math.trunc(value*(1<<FRAC_BITS));
/** costab32 (mpegaudiotab.h). */
const costab32=Int32Array.from([
 0.54119610014619701222,1.3065629648763763537,
 0.50979557910415917998,2.5629154477415054814,0.89997622313641556513,0.60134488693504528634,
 0.5024192861881556782,5.1011486186891552563,0.78815462345125020249,0.64682178335999007679,0.56694403481635768927,1.0606776859903470633,1.7224470982383341955,0.52249861493968885462,
 10.19000812354803287,0.674808341455005678,1.1694399334328846596,0.53104259108978413284,2.0577810099534108446,0.58293496820613388554,0.83934964541552681272,0.50547095989754364798,
 3.4076084184687189804,0.62250412303566482475,0.97256823786196078263,0.51544730992262455249,1.4841646163141661852,0.5531038960344445421,0.74453627100229857749,0.5006029982351962726,
].map(fix));
/** FIX(M_SQRT2*0.5). */
const SQRT_HALF=fix(Math.SQRT2*0.5);
/** bitinv32 (mpegaudiotab.h). */
const bitinv32=Uint8Array.of(0,16,8,24,4,20,12,28,2,18,10,26,6,22,14,30,1,17,9,25,5,21,13,29,3,19,11,27,7,23,15,31);
/** quant_snr (mpegaudiotab.h): dB * 10 per quantizer. */
const quantSnr=Uint16Array.of(70,110,160,208,253,316,378,439,499,559,620,680,740,800,861,920,980);
/** fixed_smr (mpegaudiotab.h, binary32 values, all exact). */
const fixedSmr=Float32Array.of(30,17,16,10,3,12,8,2.5,5,5,6,6,5,6,10,6,-4,-10,-21,-30,-42,-55,-68,-75,-75,-75,-75,-75,-91,-107,-110,-108);
/** nb_scale_factors (mpegaudiotab.h). */
const nbScaleFactors=Uint8Array.of(3,2,1,2);
/**
 * psycho_acoustic_model: smr[i] = (int)(fixed_smr[i] * 10), a binary32 product stored in a short. Every channel gets the same
 * values, so the table is computed once.
 */
const smrTable=Int16Array.from(fixedSmr,value=>Math.trunc(Math.fround(value*10)));
/** MUL(a,b) = ((int64_t)a * b) >> FRAC_BITS, stored back into an int: every product here is below 2^53, so it is exact. */
const mul=(a:number,b:number)=>Math.floor(a*b/32768)|0;
/** av_log2 for a positive int. */
const log2=(value:number)=>31-Math.clz32(value);

/** The mpa_encode_init results that depend on the stream (header fields, frame size, padding increment, allocation table). */
export interface Mp2EncoderPlan {
 readonly sampleRate:number;readonly channels:1|2;
 /** 1 for the MPEG-2 LSF rates (16000, 22050, 24000 Hz). */
 readonly lsf:0|1;
 readonly freqIndex:number;readonly bitrateIndex:number;
 /** avctx->bit_rate after init: the requested value, or bitrate_index 14's rate in bit/s when it was 0. */
 readonly bitRate:bigint;
 /** Layer II bitrate in kb/s (ff_mpa_bitrate_tab[lsf][1][bitrate_index]). */
 readonly kbps:number;
 /** s->frame_size: frame bits without padding (a multiple of 8). */
 readonly frameBits:number;
 /** s->frame_frac_incr: the 16.16 padding increment. */
 readonly frameFracIncr:number;
 /** ff_mpa_l2_select_table and ff_mpa_sblimit_table. */
 readonly table:number;readonly sblimit:number;
}
/**
 * mpa_encode_init's stream setup. bitRate is avctx->bit_rate (int64): it is converted to int and divided by 1000 (C truncation)
 * before the ff_mpa_bitrate_tab[lsf][1] lookup; 0 selects index 14. Other values fail with native's
 * "bitrate %d is not allowed in mp2" (AVERROR(EINVAL)). Rates outside CODEC_SAMPLERATES and other channel counts never reach
 * the native encoder (format negotiation converts them), so they are refused here.
 */
export function planMp2Encoder(options:{readonly sampleRate:number;readonly channels:number;readonly bitRate:bigint}):Mp2EncoderPlan{
 const {sampleRate,channels,bitRate}=options;
 if(channels!==1&&channels!==2)throw new Mp2EncodeError('invalid-argument','mp2 encodes mono or stereo only');
 if(!MP2_ENCODER_SAMPLE_RATES.includes(sampleRate))throw new Mp2EncodeError('invalid-argument',`mp2 does not support the sample rate ${sampleRate}`);
 if(typeof bitRate!=='bigint'||bitRate<0n||bitRate>0x7fffffffffffffffn)throw new Mp2EncodeError('invalid-argument','Invalid mp2 bit rate');
 let lsf:0|1=0,freqIndex=0;
 for(;;freqIndex++){
  if(mpaFreqTab[freqIndex]===sampleRate)break;
  if(Math.trunc(mpaFreqTab[freqIndex]!/2)===sampleRate){lsf=1;break;}
 }
 // int bitrate = avctx->bit_rate; bitrate = bitrate / 1000;
 let kbps=Math.trunc(Number(BigInt.asIntN(32,bitRate))/1000),index=1,avctxBitRate=bitRate;
 const rates=mpaBitrateTab[lsf]![1]!;
 for(;index<15;index++)if(rates[index]===kbps)break;
 if(index===15&&bitRate===0n){index=14;kbps=rates[14]!;avctxBitRate=BigInt(kbps*1000);}
 if(index===15)throw new Mp2EncodeError('invalid-argument',`bitrate ${kbps} is not allowed in mp2`);
 // a = (float)(bitrate * 1000 * MPA_FRAME_SIZE) / (freq * 8.0), stored in a float.
 const a=Math.fround(Math.fround(kbps*1000*MP2_FRAME_SIZE)/(sampleRate*8.0));
 const frameBits=Math.trunc(a)*8,frameFracIncr=Math.trunc((a-Math.floor(a))*65536.0);
 const table=mpaL2SelectTable(kbps,channels,sampleRate,lsf);
 return Object.freeze({sampleRate,channels,lsf,freqIndex,bitrateIndex:index,bitRate:avctxBitRate,kbps,frameBits,frameFracIncr,table,sblimit:mpaSblimitTable[table]!});
}
/**
 * Packet byte sizes in frame order: frame_size / 8 plus the padding byte of compute_bit_allocation's 16.16 frame_frac
 * accumulator. Returns a stateful iterator-like function (the n-th call gives the n-th packet's size).
 */
export function mp2PacketSizer(plan:Pick<Mp2EncoderPlan,'frameBits'|'frameFracIncr'>):()=>number{
 let frac=0;
 return ()=>{frac+=plan.frameFracIncr;if(frac>=65536){frac-=65536;return plan.frameBits/8+1;}return plan.frameBits/8;};
}

/** The mpa_encode_init tables that do not depend on the stream. */
export interface Mp2EncoderTables {
 /** filter_bank[512] (int16): ff_mpa_enwindow rounded to WFRAC_BITS and mirrored. */
 readonly filterBank:Int16Array;
 /** scale_factor_table[64]: (int)(exp2((3 - i) / 3.0) * (1 << 20)), at least 1. */
 readonly scaleFactorTable:Int32Array;
 /** mp2fixed: scale_factor_shift (int8) and scale_factor_mult (unsigned short). */
 readonly scaleFactorShift:Int8Array;readonly scaleFactorMult:Uint16Array;
 /** mp2: scale_factor_inv_table (float): exp2(-(3 - i) / 3.0) / (float)(1 << 20). */
 readonly scaleFactorInv:Float32Array;
 readonly scaleDiffTable:Uint8Array;
 /** total_quant_bits[17] (unsigned short). */
 readonly totalQuantBits:Uint16Array;
}
let tablesCache:Mp2EncoderTables|undefined;
/** mpa_encode_init's constant tables. exp2 is the libm call of the reference build (referenceExp2; see mp3/reference-libm.ts). */
export function mp2EncoderTables():Mp2EncoderTables{
 if(tablesCache)return tablesCache;
 const filterBank=new Int16Array(512);
 for(let i=0;i<257;i++){
  let v=mpaEnwindow[i]!;
  v=(v+(1<<(16-WFRAC_BITS-1)))>>(16-WFRAC_BITS);
  filterBank[i]=v;
  if((i&63)!==0)v=-v;
  if(i!==0)filterBank[512-i]=v;
 }
 const scaleFactorTable=new Int32Array(64),scaleFactorShift=new Int8Array(64),scaleFactorMult=new Uint16Array(64),scaleFactorInv=new Float32Array(64);
 for(let i=0;i<64;i++){
  let v=Math.trunc(referenceExp2((3-i)/3.0)*(1<<20));
  if(v<=0)v=1;
  scaleFactorTable[i]=v;
  scaleFactorShift[i]=21-P-Math.trunc(i/3);
  scaleFactorMult[i]=Math.trunc((1<<P)*referenceExp2((i%3)/3.0));
  scaleFactorInv[i]=referenceExp2(-(3-i)/3.0)/(1<<20);
 }
 const scaleDiffTable=new Uint8Array(128);
 for(let i=0;i<128;i++){const v=i-64;scaleDiffTable[i]=v<=-3?0:v<0?1:v===0?2:v<3?3:4;}
 const totalQuantBits=new Uint16Array(17);
 for(let i=0;i<17;i++){const v=mpaQuantBits[i]!;totalQuantBits[i]=12*(v<0?-v:v*3);}
 tablesCache=Object.freeze({filterBank,scaleFactorTable,scaleFactorShift,scaleFactorMult,scaleFactorInv,scaleDiffTable,totalQuantBits});
 return tablesCache;
}

/** idct32: 32 point fixed-point IDCT without the 1/sqrt(2) zero coefficient scaling; C int arithmetic wraps. */
function idct32(out:Int32Array,outOffset:number,tab:Int32Array):void{
 for(let j=31;j>=3;j-=2)tab[j]=(tab[j]!+tab[j-2]!)|0;
 for(let t=30;t!==2;t-=4){tab[t]=(tab[t]!+tab[t-4]!)|0;tab[t+1]=(tab[t+1]!+tab[t-3]!)|0;}
 for(let t=28;t!==4;t-=8)for(let k=0;k<4;k++)tab[t+k]=(tab[t+k]!+tab[t+k-8]!)|0;
 for(let t=0;t!==32;t+=16)for(const k of [3,6,11,12,13,15])tab[t+k]=-tab[t+k]!|0;
 let xp=0;
 for(let t=0;t!==8;t++){
  let x3=mul(tab[t+16]!,SQRT_HALF);
  const x4=(tab[t]!-x3)|0;
  x3=(tab[t]!+x3)|0;
  let x2=mul(-((tab[t+24]!+tab[t+8]!)|0)|0,SQRT_HALF);
  const x1=mul((tab[t+8]!-x2)|0,costab32[xp]!);
  x2=mul((tab[t+8]!+x2)|0,costab32[xp+1]!);
  tab[t]=(x3+x1)|0;tab[t+8]=(x4-x2)|0;tab[t+16]=(x4+x2)|0;tab[t+24]=(x3-x1)|0;
 }
 xp+=2;
 for(let t=0;t!==4;t++){
  let xr=mul(tab[t+28]!,costab32[xp]!);
  tab[t+28]=(tab[t]!-xr)|0;tab[t]=(tab[t]!+xr)|0;
  xr=mul(tab[t+4]!,costab32[xp+1]!);
  tab[t+4]=(tab[t+24]!-xr)|0;tab[t+24]=(tab[t+24]!+xr)|0;
  xr=mul(tab[t+20]!,costab32[xp+2]!);
  tab[t+20]=(tab[t+8]!-xr)|0;tab[t+8]=(tab[t+8]!+xr)|0;
  xr=mul(tab[t+12]!,costab32[xp+3]!);
  tab[t+12]=(tab[t+16]!-xr)|0;tab[t+16]=(tab[t+16]!+xr)|0;
 }
 xp+=4;
 for(let i=0;i<4;i++){
  let xr=mul(tab[30-i*4]!,costab32[xp]!);
  tab[30-i*4]=(tab[i*4]!-xr)|0;tab[i*4]=(tab[i*4]!+xr)|0;
  xr=mul(tab[2+i*4]!,costab32[xp+1]!);
  tab[2+i*4]=(tab[28-i*4]!-xr)|0;tab[28-i*4]=(tab[28-i*4]!+xr)|0;
  xr=mul(tab[31-i*4]!,costab32[xp]!);
  tab[31-i*4]=(tab[1+i*4]!-xr)|0;tab[1+i*4]=(tab[1+i*4]!+xr)|0;
  xr=mul(tab[3+i*4]!,costab32[xp+1]!);
  tab[3+i*4]=(tab[29-i*4]!-xr)|0;tab[29-i*4]=(tab[29-i*4]!+xr)|0;
  xp+=2;
 }
 for(let t=30,t1=1;t>=0;t-=2,t1+=2,xp++){
  const xr=mul(tab[t1]!,costab32[xp]!);
  tab[t1]=(tab[t]!-xr)|0;tab[t]=(tab[t]!+xr)|0;
 }
 for(let i=0;i<32;i++)out[outOffset+i]=tab[bitinv32[i]!]!;
}

/** Big-endian PutBitContext over a packet buffer; flush zero-fills the partial byte. */
class BitWriter {
 private position=0;private buffer=0;private bits=0;
 constructor(readonly data:Uint8Array){}
 put(n:number,value:number):void{
  for(let left=n;left>0;){
   const take=Math.min(left,8-this.bits);
   left-=take;
   this.buffer=(this.buffer<<take)|((value>>>left)&((1<<take)-1));
   this.bits+=take;
   if(this.bits===8){
    if(this.position>=this.data.length)throw new Mp2EncodeError('invalid-data','mp2 frame overflows its computed size');
    this.data[this.position++]=this.buffer;this.buffer=0;this.bits=0;
   }
  }
 }
 /** put_bits_left. */
 left():number{return (this.data.length-this.position)*8-this.bits;}
 flush():void{if(this.bits)this.put(8-this.bits,0);}
}

export interface Mp2Encoder {
 readonly arithmetic:Mp2EncoderArithmetic;
 readonly plan:Mp2EncoderPlan;
 /**
  * mpa_encode_frame for one frame of exactly MP2_FRAME_SIZE interleaved s16 samples per channel (AV_SAMPLE_FMT_S16; the
  * caller pads a short last frame with silence, as encode.c pad_last_frame does). Returns a fresh packet of frame_size / 8
  * bytes plus the padding byte when compute_bit_allocation adds one.
  */
 encodeFrame(samples:Int16Array,signal?:AbortSignal):Uint8Array;
}
/**
 * Stateful mp2 / mp2fixed encoder: the analysis filter keeps samples_buf and samples_offset per channel, and the padding
 * accumulator frame_frac persists between frames, exactly like the zero-initialized MpegAudioContext.
 */
export function createMp2Encoder(options:{readonly arithmetic:Mp2EncoderArithmetic;readonly sampleRate:number;readonly channels:number;readonly bitRate:bigint}):Mp2Encoder{
 const {arithmetic}=options,isFixed=arithmetic==='fixed';
 if(arithmetic!=='float'&&arithmetic!=='fixed')throw new Mp2EncodeError('invalid-argument','Unknown mp2 encoder arithmetic');
 const plan=planMp2Encoder(options),tables=mp2EncoderTables();
 const {channels,sblimit}=plan,allocTable=mpaAllocTables[plan.table]!;
 const {filterBank,scaleFactorTable,scaleFactorShift,scaleFactorMult,scaleFactorInv,scaleDiffTable,totalQuantBits}=tables;
 // Offsets of every subband's row in the allocation table (the encoder walks alloc += 1 << alloc[0]).
 const allocOffsets=new Int32Array(SBLIMIT+1);
 for(let i=0,j=0;i<sblimit;i++){allocOffsets[i]=j;j+=1<<allocTable[j]!;allocOffsets[i+1]=j;}
 let headerAllocBits=32;
 for(let i=0;i<sblimit;i++)headerAllocBits+=allocTable[allocOffsets[i]!]!*channels;
 const samplesBuf=Array.from({length:channels},()=>new Int16Array(SAMPLES_BUF_SIZE)),samplesOffset=new Int32Array(channels);
 // sb_samples[ch][3][12][SBLIMIT] flattened to [ch][36 * 32].
 const sbSamples=Array.from({length:channels},()=>new Int32Array(36*SBLIMIT));
 const scaleFactors=Array.from({length:channels},()=>new Uint8Array(SBLIMIT*3)),scaleCode=Array.from({length:channels},()=>new Uint8Array(SBLIMIT));
 const bitAlloc=Array.from({length:channels},()=>new Uint8Array(SBLIMIT)),smr=Array.from({length:channels},()=>new Int16Array(SBLIMIT)),status=Array.from({length:channels},()=>new Uint8Array(SBLIMIT));
 const tmp=new Int32Array(64),tmp1=new Int32Array(32);
 let frameFrac=0,doPadding=0;
 /** filter(): 36 blocks of 32 samples through the polyphase window and idct32. */
 function filter(ch:number,samples:Int16Array):void{
  const buf=samplesBuf[ch]!,out=sbSamples[ch]!;
  let offset=samplesOffset[ch]!,s=ch,o=0;
  for(let j=0;j<36;j++){
   for(let i=0;i<32;i++){buf[offset+(31-i)]=samples[s]!;s+=channels;}
   for(let i=0;i<64;i++){
    const p=offset+i;
    let sum=Math.imul(buf[p]!,filterBank[i]!);
    for(let k=1;k<8;k++)sum=(sum+Math.imul(buf[p+k*64]!,filterBank[i+k*64]!))|0;
    tmp[i]=sum;
   }
   tmp1[0]=tmp[16]!>>WSHIFT;
   for(let i=1;i<=16;i++)tmp1[i]=((tmp[i+16]!+tmp[16-i]!)|0)>>WSHIFT;
   for(let i=17;i<=31;i++)tmp1[i]=((tmp[i+16]!-tmp[80-i]!)|0)>>WSHIFT;
   idct32(out,o,tmp1);
   offset-=32;o+=32;
   if(offset<0){buf.copyWithin(SAMPLES_BUF_SIZE-(512-32),0,512-32);offset=SAMPLES_BUF_SIZE-512;}
  }
  samplesOffset[ch]=offset;
 }
 /** compute_scale_factors. */
 function computeScaleFactors(ch:number):void{
  const sb=sbSamples[ch]!,sf=scaleFactors[ch]!,codes=scaleCode[ch]!;
  for(let j=0;j<sblimit;j++){
   const f=j*3;
   for(let i=0;i<3;i++){
    let p=i*12*SBLIMIT+j,vmax=Math.abs(sb[p]!)|0;
    for(let k=1;k<12;k++){p+=SBLIMIT;const v=Math.abs(sb[p]!)|0;if(v>vmax)vmax=v;}
    let index:number;
    if(vmax>1){
     const n=log2(vmax);
     index=(21-n)*3-3;
     if(index>=0){while(vmax<=scaleFactorTable[index+1]!)index++;}
     else index=0;
    }else index=62;
    sf[f+i]=index;
   }
   const d1=scaleDiffTable[sf[f]!-sf[f+1]!+64]!,d2=scaleDiffTable[sf[f+1]!-sf[f+2]!+64]!;
   let code:number;
   switch(d1*5+d2){
    case 0:case 4:case 19:case 20:case 24:code=0;break;
    case 1:case 2:case 21:case 22:code=3;sf[f+2]=sf[f+1]!;break;
    case 3:case 23:code=3;sf[f+1]=sf[f+2]!;break;
    case 5:case 9:case 14:code=1;sf[f+1]=sf[f]!;break;
    case 6:case 7:case 10:case 11:case 12:code=2;sf[f+1]=sf[f+2]=sf[f]!;break;
    case 13:case 18:code=2;sf[f]=sf[f+1]=sf[f+2]!;break;
    case 15:case 16:case 17:code=2;sf[f]=sf[f+2]=sf[f+1]!;break;
    case 8:code=2;if(sf[f]!>sf[f+2]!)sf[f]=sf[f+2]!;sf[f+1]=sf[f+2]=sf[f]!;break;
    default:code=0;
   }
   codes[j]=code;
  }
 }
 /** compute_bit_allocation: returns the packet bytes and the padding bits left after the subband samples. */
 function computeBitAllocation():{readonly bytes:number;readonly padding:number}{
  for(let ch=0;ch<channels;ch++){smr[ch]!.set(smrTable);status[ch]!.fill(0);bitAlloc[ch]!.fill(0);}
  let maxFrameSize=plan.frameBits;
  frameFrac+=plan.frameFracIncr;
  if(frameFrac>=65536){frameFrac-=65536;doPadding=1;maxFrameSize+=8;}else doPadding=0;
  let current=headerAllocBits;
  for(;;){
   let maxSb=-1,maxCh=-1,maxSmr=-2147483648;
   for(let ch=0;ch<channels;ch++){
    const values=smr[ch]!,states=status[ch]!;
    for(let i=0;i<sblimit;i++)if(values[i]!>maxSmr&&states[i]!==2){maxSmr=values[i]!;maxSb=i;maxCh=ch;}
   }
   if(maxSb<0)break;
   const alloc=allocOffsets[maxSb]!,allocs=bitAlloc[maxCh]!;
   let incr:number;
   if(status[maxCh]![maxSb]===0)incr=2+nbScaleFactors[scaleCode[maxCh]![maxSb]!]!*6+totalQuantBits[allocTable[alloc+1]!]!;
   else{const b=allocs[maxSb]!;incr=totalQuantBits[allocTable[alloc+b+1]!]!-totalQuantBits[allocTable[alloc+b]!]!;}
   if(current+incr<=maxFrameSize){
    const b=++allocs[maxSb]!;
    current+=incr;
    smr[maxCh]![maxSb]=smrTable[maxSb]!-quantSnr[allocTable[alloc+b]!]!;
    status[maxCh]![maxSb]=b===(1<<allocTable[alloc]!)-1?2:1;
   }else status[maxCh]![maxSb]=2;
  }
  const padding=maxFrameSize-current;
  if(padding<0)throw new Mp2EncodeError('invalid-data','mp2 bit allocation exceeds the frame size');
  return {bytes:maxFrameSize>>>3,padding};
 }
 /** encode_subbands' quantizer for one sample: float (scale_factor_inv_table) or fixed (shift, mult). */
 function quantize(sample:number,e:number,steps:number):number{
  let q:number;
  if(!isFixed){
   // float a = (float)sample * inv; q = (int)((a + 1.0) * steps * 0.5): binary32 product, double sum and products.
   const a=Math.fround(Math.fround(sample)*scaleFactorInv[e]!);
   q=Math.trunc((a+1.0)*steps*0.5);
  }else{
   const shift=scaleFactorShift[e]!,mult=scaleFactorMult[e]!;
   let q1=shift<0?Math.imul(sample,1<<-shift):sample>>shift;
   q1=Math.imul(q1,mult)>>P;
   q1=(q1+(1<<P))|0;
   if(q1<0)q1=0;
   q=(Math.imul(q1,steps)>>>0)>>>(P+1);
  }
  if(q>=steps)q=steps-1;
  if(q<0)throw new Mp2EncodeError('invalid-data','mp2 quantizer produced a negative value');
  return q;
 }
 function encodeFrameBits(data:Uint8Array,padding:number):void{
  const p=new BitWriter(data);
  p.put(12,0xfff);p.put(1,1-plan.lsf);p.put(2,4-2);p.put(1,1);p.put(4,plan.bitrateIndex);p.put(2,plan.freqIndex);p.put(1,doPadding);p.put(1,0);
  p.put(2,channels===2?0:3);p.put(2,0);p.put(1,0);p.put(1,1);p.put(2,0);
  for(let i=0;i<sblimit;i++){const bits=allocTable[allocOffsets[i]!]!;for(let ch=0;ch<channels;ch++)p.put(bits,bitAlloc[ch]![i]!);}
  for(let i=0;i<sblimit;i++)for(let ch=0;ch<channels;ch++)if(bitAlloc[ch]![i])p.put(2,scaleCode[ch]![i]!);
  for(let i=0;i<sblimit;i++)for(let ch=0;ch<channels;ch++){
   if(!bitAlloc[ch]![i])continue;
   const sf=scaleFactors[ch]!,f=i*3;
   switch(scaleCode[ch]![i]){
    case 0:p.put(18,sf[f]!<<12|sf[f+1]!<<6|sf[f+2]!);break;
    case 3:case 1:p.put(12,sf[f]!<<6|sf[f+2]!);break;
    case 2:p.put(6,sf[f]!);break;
   }
  }
  for(let k=0;k<3;k++)for(let l=0;l<12;l+=3)for(let i=0;i<sblimit;i++){
   const j=allocOffsets[i]!;
   for(let ch=0;ch<channels;ch++){
    const b=bitAlloc[ch]![i]!;
    if(!b)continue;
    const qindex=allocTable[j+b]!,steps=mpaQuantSteps[qindex]!,e=scaleFactors[ch]![i*3+k]!,sb=sbSamples[ch]!;
    const q0=quantize(sb[(k*12+l)*SBLIMIT+i]!,e,steps),q1=quantize(sb[(k*12+l+1)*SBLIMIT+i]!,e,steps),q2=quantize(sb[(k*12+l+2)*SBLIMIT+i]!,e,steps);
    const bits=mpaQuantBits[qindex]!;
    if(bits<0)p.put(-bits,q0+steps*(q1+steps*q2));
    else{p.put(bits,q0);p.put(bits,q1);p.put(bits,q2);}
   }
  }
  if(p.left()!==padding)throw new Mp2EncodeError('invalid-data','mp2 frame bits differ from the allocation');
  p.flush();
 }
 return Object.freeze({arithmetic,plan,encodeFrame(samples:Int16Array,signal?:AbortSignal):Uint8Array{
  signal?.throwIfAborted();
  if(!(samples instanceof Int16Array)||samples.length!==MP2_FRAME_SIZE*channels)throw new Mp2EncodeError('invalid-data','mp2 frames must hold 1152 interleaved samples per channel');
  for(let ch=0;ch<channels;ch++)filter(ch,samples);
  for(let ch=0;ch<channels;ch++)computeScaleFactors(ch);
  const {bytes,padding}=computeBitAllocation();
  const data=new Uint8Array(bytes);
  encodeFrameBits(data,padding);
  return data;
 }});
}
