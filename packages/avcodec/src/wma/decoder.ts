// SPDX-License-Identifier: LGPL-2.1-or-later
// WMA v1/v2 decoder adapted from the pinned FFmpeg 9.0.2 libavcodec/wmadec.c (wma_decode_init, the LSP and VLC
// exponent decoders, wma_window, wma_decode_block, wma_decode_frame, wma_decode_superframe), libavcodec/wma.c
// (ff_wma_init, init_coef_vlc, ff_wma_total_gain_to_bits, ff_wma_run_level_decode), libavcodec/wma_common.c
// (ff_wma_get_frame_len_bits) and libavcodec/sinewin_tablegen.h (ff_sine_window_init). Output is planar binary32.
// The arithmetic follows the darwin-arm64 reference objects: binary32 where wmadec.o/wma.o compute in single precision,
// binary64 where they widen, the two fused multiply-adds wmadec.o contains (pow_m1_4's a + b*t and the high-band power
// sum e2 += v*v), the NEON AVFloatDSPContext kernels (vector_fmul_add fused, vector_fmul_reverse, butterflies_float) and
// the av_tx full inverse MDCT of ./mdct.ts. exp2()/cos() come from the reference libm model of @edge-ffmpeg/swresample;
// sinf()/exp2f() are rounded from binary64 and checked against the reference tables (see tests/unit/wma.test.ts).
// See ../../NOTICE-WMA.
import {darwinCos,darwinExp2,fma32} from '@edge-ffmpeg/swresample';
import {WmaBitReader} from './bits.js';
import {vlcFromCodes,vlcFromLengths} from './vlc.js';
import type {VlcTable} from './vlc.js';
import {FullInverseMdct} from './mdct.js';
import {aacScalefactorBits,aacScalefactorCode,coefVlcs,criticalFreqs,exponentBand22050,exponentBand32000,exponentBand44100,hgainHufftab,lspCodebook,powTab} from './tables.js';

const F=Math.fround;
const BLOCK_MIN_BITS=7,BLOCK_NB_SIZES=5,HIGH_BAND_MAX_SIZE=16,NB_LSP_COEFS=10,MAX_CODED_SUPERFRAME_SIZE=32768,NOISE_TAB_SIZE=8192,LSP_POW_BITS=7;
const VLCBITS=9,VLCMAX=3,EXPVLCBITS=8,EXPMAX=3,HGAINVLCBITS=9,HGAINMAX=2,PADDING=64;
const M_LOG2_10=3.32192809488736234787;

export class WmaDecodeError extends Error {
 /** exitCode: the Native process status when avcodec_open2 fails the same way (the negated AVERROR, modulo 256). */
 constructor(readonly code:'invalid-data'|'unsupported',message:string,readonly exitCode?:number){super(message);}
}
/** Native exit statuses of decoder open failures: AVERROR(EINVAL), ff_wma_init's bare -1 and AVERROR_PATCHWELCOME. */
const EINVAL_STATUS=234,MINUS_ONE_STATUS=255,PATCHWELCOME_STATUS=176;
export interface WmaDecoderConfig {
 /** 1 for wmav1 (format tag 0x160), 2 for wmav2 (0x161). */
 readonly version:1|2;
 readonly sampleRate:number;readonly channels:number;
 /** AVCodecParameters.bit_rate: the WAVEFORMATEX average bytes per second times eight. */
 readonly bitRate:number;
 readonly blockAlign:number;
 readonly extradata:Uint8Array;
}
export interface WmaDecodedFrame {readonly samples:number;readonly planes:readonly Float32Array[]}
/** One wma_decode_superframe call: bytes consumed (0 on error), the frame if got_frame, the log lines it printed. */
export interface WmaDecodeResult {readonly consumed:number;readonly frame:WmaDecodedFrame|null;readonly error:string|null;readonly warnings:readonly string[]}

/** ff_wma_get_frame_len_bits(sample_rate, version, 0) for versions 1 and 2. */
export function wmaFrameLenBits(sampleRate:number,version:number):number{
 if(sampleRate<=16000)return 9;
 if(sampleRate<=22050||(sampleRate<=32000&&version===1))return 10;
 return 11;
}
/** av_log2 of a non-negative int (0 for 0). */
const log2=(value:number)=>value>0?31-Math.clz32(value):0;
/** ff_wma_total_gain_to_bits. */
export function wmaTotalGainToBits(totalGain:number):number{return totalGain<15?13:totalGain<32?12:totalGain<40?11:totalGain<45?10:9;}

/**
 * The reference libsystem_m sinf (macOS 26.5, arm64) is not correctly rounded: at these window indices it returns the
 * binary32 neighbour of the correctly rounded sine. Measured with tools/differential-runner/wma/oracle.c against the
 * pinned static libavcodec (the 1024- and 128-point lists equal the AAC decoder's); tests/unit/wma.test.ts checks every
 * window value against the oracle again.
 */
const SINF_NEIGHBOURS:Readonly<Record<number,readonly (readonly [number,number])[]>>={
 2048:[[179,0x3e0c88b7],[337,0x3e830f8c],[338,0x3e8370b8],[375,0x3e916dad],[392,0x3e97d119],[440,0x3ea9b632],[442,0x3eaa73d7],[513,0x3ec47a5f],[561,0x3ed5bf51],[610,0x3ee713d6],[628,0x3eed5ced],[636,0x3ef02461],[671,0x3efc3168],[678,0x3efe94e7],[704,0x3f03b1ca],[713,0x3f0534ec],[754,0x3f0c03af],[788,0x3f118e18],[799,0x3f13539d],[904,0x3f23b0fd],[919,0x3f25f1e8],[954,0x3f2b1e0e]],
 1024:[[57,0x3db4684e],[223,0x3eac1e29],[289,0x3edbf8fd],[309,0x3eea0d1c],[311,0x3eeb727a],[322,0x3ef315c2],[356,0x3f051f75],[375,0x3f0b7046],[441,0x3f206c6b],[446,0x3f21f2ec],[461,0x3f2677b7],[462,0x3f26c40a],[481,0x3f2c5ae8],[482,0x3f2ca530]],
 512:[[79,0x3e7749a7],[103,0x3e9fdbef],[152,0x3ee6e6fa],[164,0x3ef790dc]],
 256:[[19,0x3df475c0],[30,0x3e3e853e],[44,0x3e8a11f8],[57,0x3eb0eacb],[92,0x3f099f4e],[119,0x3f2b561b]],
 128:[[15,0x3e419b38],[19,0x3e72b651],[24,0x3e97a117]],
};
const sineCache=new Map<number,Float32Array>();
/** ff_sine_windows[bits] (128 to 2048 points): sinf((i + 0.5) * (M_PI / (2.0 * n))) of the float-rounded argument. */
export function wmaSineWindow(bits:number):Float32Array{
 let window=sineCache.get(bits);
 if(!window){
  const n=1<<bits,step=Math.PI/(2*n),neighbours=SINF_NEIGHBOURS[n];
  if(!neighbours)throw new RangeError('Unsupported WMA sine window length '+n);
  window=new Float32Array(n);
  const words=new Uint32Array(window.buffer);
  for(let i=0;i<n;i++)window[i]=Math.sin(F((i+0.5)*step));
  for(const [index,value] of neighbours){
   if(Math.abs(words[index]!-value)!==1)throw new Error('Unexpected sinf neighbour table');
   words[index]=value;
  }
  sineCache.set(bits,window);
 }
 return window;
}
interface CoefTable {readonly vlc:VlcTable;readonly run:Uint16Array;readonly level:Float32Array}
const coefCache=new Map<number,CoefTable>();
/** init_coef_vlc: the VLC plus the run and level of every code index from 2. */
function coefTable(index:number):CoefTable{
 let table=coefCache.get(index);
 if(!table){
  const spec=coefVlcs[index]!,n=spec.n,run=new Uint16Array(n),level=new Float32Array(n);
  let i=2,lvl=1,k=0;
  while(i<n){const l=spec.levels[k++]!;for(let j=0;j<l;j++){run[i]=j;level[i]=lvl;i++;}lvl++;}
  table=Object.freeze({vlc:vlcFromCodes(VLCBITS,spec.huffbits,spec.huffcodes),run,level});
  coefCache.set(index,table);
 }
 return table;
}
let expVlc:VlcTable|undefined,hgainVlc:VlcTable|undefined;
const expTable=()=>expVlc??=vlcFromCodes(EXPVLCBITS,aacScalefactorBits,aacScalefactorCode);
const hgainTable=()=>{
 if(!hgainVlc){const lens:number[]=[],syms:number[]=[];for(let i=0;i<37;i++){syms.push(hgainHufftab[2*i]!);lens.push(hgainHufftab[2*i+1]!);}hgainVlc=vlcFromLengths(HGAINVLCBITS,lens,syms,-18);}
 return hgainVlc;
};

const u32=new Uint32Array(1),f32=new Float32Array(u32.buffer);
const floatBits=(x:number)=>{f32[0]=x;return u32[0]!;};
const bitsFloat=(bits:number)=>{u32[0]=bits;return f32[0]!;};

/** The WMACodecContext of one open wmav1/wmav2 decoder. */
export class WmaDecoder {
 readonly version:1|2;readonly channels:number;readonly sampleRate:number;readonly blockAlign:number;
 readonly useExpVlc:boolean;readonly useBitReservoir:boolean;readonly useVariableBlockLen:boolean;readonly useNoiseCoding:boolean;
 readonly frameLenBits:number;readonly frameLen:number;readonly nbBlockSizes:number;readonly byteOffsetBits:number;
 /** AVCodecContext.delay, also the initial skip_samples of decode.c. */
 readonly delay:number;
 /** Init-time log lines (the use_variable_block_len workaround warning). */
 readonly initWarnings:readonly string[];
 readonly coefsStart:number;readonly coefsEnd:Int32Array;readonly highBandStart:Int32Array;
 readonly exponentSizes:Int32Array;readonly exponentBands:Int32Array[];readonly exponentHighSizes:Int32Array;readonly exponentHighBands:Int32Array[];
 readonly noiseMult:number;readonly noiseTable:Float32Array;
 readonly lspCosTable:Float32Array;readonly lspPowETable:Float32Array;readonly lspPowMTable1:Float32Array;readonly lspPowMTable2:Float32Array;
 readonly windows:Float32Array[];
 /** The coefficient VLC pair: coef_vlcs[2 * index] and coef_vlcs[2 * index + 1]. */
 readonly coefTableIndex:number;
 private readonly coef:readonly [CoefTable,CoefTable];
 private readonly mdct:FullInverseMdct[];
 private readonly gb=new WmaBitReader();
 private resetBlockLengths=true;private blockLenBits:number;private nextBlockLenBits:number;private prevBlockLenBits:number;
 private blockLen=0;private blockPos=0;private msStereo=0;
 private readonly channelCoded=new Uint8Array(2);private readonly exponentsBsize=new Int32Array(2);private readonly exponentsInitialized=new Uint8Array(2);
 private readonly exponents=[new Float32Array(2048),new Float32Array(2048)];private readonly maxExponent=Float32Array.of(1,1);
 private readonly coefs1=[new Float32Array(2048),new Float32Array(2048)];private readonly coefs=[new Float32Array(2048),new Float32Array(2048)];
 private readonly output=new Float32Array(4096);private readonly frameOut=[new Float32Array(4096),new Float32Array(4096)];
 private readonly highBandCoded=[new Int32Array(HIGH_BAND_MAX_SIZE),new Int32Array(HIGH_BAND_MAX_SIZE)];private readonly highBandValues=[new Int32Array(HIGH_BAND_MAX_SIZE),new Int32Array(HIGH_BAND_MAX_SIZE)];
 private readonly lastSuperframe=new Uint8Array(MAX_CODED_SUPERFRAME_SIZE+PADDING);private lastBitoffset=0;private lastSuperframeLen=0;
 private noiseIndex=0;private eofDone=false;
 private warnings:string[]=[];

 constructor(config:WmaDecoderConfig){
  const {version,sampleRate,channels,bitRate,blockAlign,extradata}=config;
  if(version!==1&&version!==2)throw new WmaDecodeError('unsupported','Only WMA v1 and v2 are implemented');
  if(!Number.isSafeInteger(sampleRate)||!Number.isSafeInteger(channels)||!Number.isSafeInteger(bitRate)||!Number.isSafeInteger(blockAlign)||!(extradata instanceof Uint8Array))throw new WmaDecodeError('invalid-data','Invalid WMA decoder parameters');
  // avcodec_open2 refuses a decoder without channels before calling wma_decode_init.
  if(channels<1)throw new WmaDecodeError('invalid-data','Decoder requires channel layout to be set',EINVAL_STATUS);
  // wma_decode_init
  if(!blockAlign)throw new WmaDecodeError('invalid-data','block_align is not set',EINVAL_STATUS);
  this.version=version;this.channels=channels;this.sampleRate=sampleRate;this.blockAlign=blockAlign;
  let flags2=0;
  if(version===1&&extradata.length>=4)flags2=extradata[2]!|extradata[3]!<<8;
  else if(version===2&&extradata.length>=6)flags2=extradata[4]!|extradata[5]!<<8;
  this.useExpVlc=(flags2&1)!==0;this.useBitReservoir=(flags2&2)!==0;let vbl=(flags2&4)!==0;
  const warnings:string[]=[];
  if(version===2&&extradata.length>=8&&(extradata[4]!|extradata[5]!<<8)===0xd&&vbl){
   warnings.push('Disabling use_variable_block_len, if this fails contact the ffmpeg developers and send us the file');vbl=false;
  }
  this.useVariableBlockLen=vbl;this.initWarnings=Object.freeze(warnings);
  // ff_wma_init
  if(sampleRate>50000||channels>2||bitRate<=0)throw new WmaDecodeError('invalid-data','Unsupported WMA stream parameters (sample rate above 50000, more than two channels or no bit rate)',MINUS_ONE_STATUS);
  if(sampleRate<1)throw new WmaDecodeError('invalid-data','Invalid WMA sample rate');
  // ff_wma_init fills only exponent_bands[0] for WMA v1 (from the smallest block size), so decode_exp_vlc on any
  // other block length walks past that row into the rest of WMACodecContext. That memory walk is not modelled.
  if(version===1&&this.useExpVlc&&vbl)throw new WmaDecodeError('unsupported','WMA v1 with both VLC exponents and variable block lengths reads exponent bands outside the decoder tables in Native; this combination is not implemented');
  const frameLenBits=wmaFrameLenBits(sampleRate,version);
  this.frameLenBits=frameLenBits;this.blockLenBits=this.nextBlockLenBits=this.prevBlockLenBits=frameLenBits;
  const frameLen=this.frameLen=1<<frameLenBits;
  if(vbl){let nb=((flags2>>3)&3)+1;if(Math.trunc(bitRate/channels)>=32000)nb+=2;const nbMax=frameLenBits-BLOCK_MIN_BITS;if(nb>nbMax)nb=nbMax;this.nbBlockSizes=nb+1;}
  else this.nbBlockSizes=1;
  let useNoiseCoding=true,highFreq=F(sampleRate*0.5);
  let sampleRate1=sampleRate;
  if(version===2){
   if(sampleRate1>=44100)sampleRate1=44100;else if(sampleRate1>=22050)sampleRate1=22050;else if(sampleRate1>=16000)sampleRate1=16000;else if(sampleRate1>=11025)sampleRate1=11025;else if(sampleRate1>=8000)sampleRate1=8000;
  }
  const bps=F(F(bitRate)/F(channels*sampleRate));
  this.byteOffsetBits=log2(Math.trunc(F(bps*frameLen)/8+0.5))+2;
  if(this.byteOffsetBits+3>25)throw new WmaDecodeError('unsupported',`byte_offset_bits ${this.byteOffsetBits} is too large`,PATCHWELCOME_STATUS);
  let bps1=bps;if(channels===2)bps1=F(bps*1.6);
  if(sampleRate1===44100){if(bps1>=0.61)useNoiseCoding=false;else highFreq=F(highFreq*0.4);}
  else if(sampleRate1===22050){if(bps1>=1.16)useNoiseCoding=false;else if(bps1>=0.72)highFreq=F(highFreq*0.7);else highFreq=F(highFreq*0.6);}
  else if(sampleRate1===16000){if(bps>0.5)highFreq=F(highFreq*0.5);else highFreq=F(highFreq*0.3);}
  else if(sampleRate1===11025)highFreq=F(highFreq*0.7);
  else if(sampleRate1===8000){if(bps<=0.625)highFreq=F(highFreq*0.5);else if(bps>0.75)useNoiseCoding=false;else highFreq=F(highFreq*0.65);}
  else{if(bps>=0.8)highFreq=F(highFreq*0.75);else if(bps>=0.6)highFreq=F(highFreq*0.6);else highFreq=F(highFreq*0.5);}
  this.useNoiseCoding=useNoiseCoding;
  // scale factor band sizes for each MDCT block size
  const exponentSizes=new Int32Array(BLOCK_NB_SIZES),exponentBands=Array.from({length:BLOCK_NB_SIZES},()=>new Int32Array(25));
  const coefsEnd=new Int32Array(BLOCK_NB_SIZES),highBandStart=new Int32Array(BLOCK_NB_SIZES),exponentHighSizes=new Int32Array(BLOCK_NB_SIZES),exponentHighBands=Array.from({length:BLOCK_NB_SIZES},()=>new Int32Array(HIGH_BAND_MAX_SIZE));
  this.coefsStart=version===1?3:0;
  for(let k=0;k<this.nbBlockSizes;k++){
   const blockLen=frameLen>>k;
   if(version===1){
    let lpos=0,i=0;
    for(;i<25;i++){
     const a=criticalFreqs[i]!,b=sampleRate;
     let pos=Math.trunc((blockLen*2*a+(b>>1))/b);
     if(pos>blockLen)pos=blockLen;
     exponentBands[0]![i]=pos-lpos;
     if(pos>=blockLen){i++;break;}
     lpos=pos;
    }
    exponentSizes[0]=i;
   }else{
    let table:Uint8Array|null=null;const a=frameLenBits-BLOCK_MIN_BITS-k;
    if(a<3){if(sampleRate>=44100)table=exponentBand44100.subarray(a*25,a*25+25);else if(sampleRate>=32000)table=exponentBand32000.subarray(a*25,a*25+25);else if(sampleRate>=22050)table=exponentBand22050.subarray(a*25,a*25+25);}
    if(table){const n=table[0]!;for(let i=0;i<n;i++)exponentBands[k]![i]=table[1+i]!;exponentSizes[k]=n;}
    else{
     let j=0,lpos=0;
     for(let i=0;i<25;i++){
      const a2=criticalFreqs[i]!,b=sampleRate;
      let pos=Math.trunc((blockLen*2*a2+(b<<1))/(4*b));
      pos<<=2;
      if(pos>blockLen)pos=blockLen;
      if(pos>lpos)exponentBands[k]![j++]=pos-lpos;
      if(pos>=blockLen)break;
      lpos=pos;
     }
     exponentSizes[k]=j;
    }
   }
   coefsEnd[k]=(frameLen-Math.trunc(frameLen*9/100))>>k;
   highBandStart[k]=Math.trunc(F(F(F(blockLen*2)*highFreq)/F(sampleRate))+0.5);
   const n=exponentSizes[k]!;let j=0,pos=0;
   for(let i=0;i<n;i++){
    let start=pos;pos+=exponentBands[k]![i]!;let end=pos;
    if(start<highBandStart[k]!)start=highBandStart[k]!;
    if(end>coefsEnd[k]!)end=coefsEnd[k]!;
    if(end>start){if(j>=HIGH_BAND_MAX_SIZE)throw new WmaDecodeError('unsupported','WMA high band table overflow');exponentHighBands[k]![j++]=end-start;}
   }
   exponentHighSizes[k]=j;
  }
  this.exponentSizes=exponentSizes;this.exponentBands=exponentBands;this.coefsEnd=coefsEnd;this.highBandStart=highBandStart;this.exponentHighSizes=exponentHighSizes;this.exponentHighBands=exponentHighBands;
  this.windows=[];for(let i=0;i<this.nbBlockSizes;i++)this.windows.push(wmaSineWindow(frameLenBits-i));
  // noise generator
  this.noiseTable=new Float32Array(NOISE_TAB_SIZE);this.noiseMult=0;
  if(useNoiseCoding){
   this.noiseMult=this.useExpVlc?F(0.02):F(0.04);
   const norm=F((1/2147483648)*Math.sqrt(3)*this.noiseMult);let seed=1;
   for(let i=0;i<NOISE_TAB_SIZE;i++){seed=(Math.imul(seed,314159)+1)>>>0;this.noiseTable[i]=F(F(seed|0)*norm);}
  }
  // coefficient VLC tables
  let coefVlcTable=2;
  if(sampleRate>=32000){if(bps1<0.72)coefVlcTable=0;else if(bps1<1.16)coefVlcTable=1;}
  this.coefTableIndex=coefVlcTable;this.coef=[coefTable(coefVlcTable*2),coefTable(coefVlcTable*2+1)];
  // wma_decode_init, continued: MDCTs, VLCs, LSP tables
  this.mdct=[];for(let i=0;i<this.nbBlockSizes;i++)this.mdct.push(new FullInverseMdct(1<<(frameLenBits-i),1/32768));
  if(useNoiseCoding)hgainTable();
  this.lspCosTable=new Float32Array(this.useExpVlc?0:frameLen);this.lspPowETable=new Float32Array(this.useExpVlc?0:256);
  this.lspPowMTable1=new Float32Array(this.useExpVlc?0:1<<LSP_POW_BITS);this.lspPowMTable2=new Float32Array(this.useExpVlc?0:1<<LSP_POW_BITS);
  if(this.useExpVlc)expTable();
  else{
   const wdel=F(Math.PI/frameLen);
   for(let i=0;i<frameLen;i++)this.lspCosTable[i]=F(2*darwinCos(F(wdel*i)));
   for(let i=0;i<256;i++)this.lspPowETable[i]=exp2f(F((i-126)*-0.25));
   let b=F(1);
   for(let i=(1<<LSP_POW_BITS)-1;i>=0;i--){
    const m=(1<<LSP_POW_BITS)+i,a=F(1/Math.sqrt(Math.sqrt(F(m*(0.5/(1<<LSP_POW_BITS))))));
    this.lspPowMTable1[i]=F(2*a-b);this.lspPowMTable2[i]=F(b-a);b=a;
   }
  }
  this.delay=frameLen*2;
 }

 /** pow_m1_4: x^-0.25 from the exponent table and the interpolated mantissa tables. */
 private powM14(x:number):number{
  const v=floatBits(x),e=v>>>23,m=(v>>>(23-LSP_POW_BITS))&((1<<LSP_POW_BITS)-1);
  const t=bitsFloat(((v<<LSP_POW_BITS)&((1<<23)-1))|(127<<23));
  const a=this.lspPowMTable1[m]!,b=this.lspPowMTable2[m]!;
  return F(this.lspPowETable[e]!*fma32(b,t,a));
 }
 private lspToCurve(out:Float32Array,n:number,lsp:Float32Array):number{
  let valMax=0;
  for(let i=0;i<n;i++){
   let p=F(0.5),q=F(0.5);const w=this.lspCosTable[i]!;
   for(let j=1;j<NB_LSP_COEFS;j+=2){q=F(q*F(w-lsp[j-1]!));p=F(p*F(w-lsp[j]!));}
   p=F(p*F(p*F(2-w)));q=F(q*F(q*F(2+w)));
   const v=this.powM14(F(p+q));
   if(v>valMax)valMax=v;
   out[i]=v;
  }
  return valMax;
 }
 private decodeExpLsp(ch:number):void{
  const lsp=new Float32Array(NB_LSP_COEFS);
  for(let i=0;i<NB_LSP_COEFS;i++){const val=i===0||i>=8?this.gb.bits(3):this.gb.bits(4);lsp[i]=lspCodebook[i*16+val]!;}
  this.maxExponent[ch]=this.lspToCurve(this.exponents[ch]!,this.blockLen,lsp);
 }
 private decodeExpVlc(ch:number):string|null{
  const bands=this.exponentBands[this.frameLenBits-this.blockLenBits]!,q=this.exponents[ch]!,qEnd=this.blockLen;
  let ptr=0,at=0,maxScale=0,lastExp:number;
  // switch (n & 3) do { 4 stores } while ((n -= 4) > 0): n & 3 stores (4 when n & 3 is 0), then 4 per further pass.
  const duff=(value:number)=>{let n=bands[ptr++]!;let count=n&3?n&3:4;for(;;){for(let i=0;i<count;i++)q[at++]=value;if((n-=4)<=0)break;count=4;}};
  if(this.version===1){
   lastExp=this.gb.bits(5)+10;const v=powTab[60+lastExp]!;maxScale=v;duff(v);
  }else lastExp=36;
  while(at<qEnd){
   const code=this.gb.vlc(expTable(),EXPVLCBITS,EXPMAX);
   lastExp+=code-60;
   if((lastExp+60)>>>0>=powTab.length)return `Exponent out of range: ${lastExp}`;
   const v=powTab[60+lastExp]!;if(v>maxScale)maxScale=v;duff(v);
  }
  this.maxExponent[ch]=maxScale;
  return null;
 }
 /** wma_window: overlap-add s->output into out at outAt with the sine windows. */
 private window(out:Float32Array,outAt:number):void{
  const input=this.output;let inAt=0;
  if(this.blockLenBits<=this.prevBlockLenBits){
   const blockLen=this.blockLen,win=this.windows[this.frameLenBits-this.blockLenBits]!;
   for(let i=0;i<blockLen;i++)out[outAt+i]=fma32(input[inAt+i]!,win[i]!,out[outAt+i]!);
  }else{
   const blockLen=1<<this.prevBlockLenBits,n=(this.blockLen-blockLen)/2,win=this.windows[this.frameLenBits-this.prevBlockLenBits]!;
   for(let i=0;i<blockLen;i++)out[outAt+n+i]=fma32(input[inAt+n+i]!,win[i]!,out[outAt+n+i]!);
   out.set(input.subarray(inAt+n+blockLen,inAt+n+blockLen+n),outAt+n+blockLen);
  }
  outAt+=this.blockLen;inAt+=this.blockLen;
  if(this.blockLenBits<=this.nextBlockLenBits){
   const blockLen=this.blockLen,win=this.windows[this.frameLenBits-this.blockLenBits]!;
   for(let i=0;i<blockLen;i++)out[outAt+i]=F(input[inAt+i]!*win[blockLen-1-i]!);
  }else{
   const blockLen=1<<this.nextBlockLenBits,n=(this.blockLen-blockLen)/2,win=this.windows[this.frameLenBits-this.nextBlockLenBits]!;
   out.set(input.subarray(inAt,inAt+n),outAt);
   for(let i=0;i<blockLen;i++)out[outAt+n+i]=F(input[inAt+n+i]!*win[blockLen-1-i]!);
   out.fill(0,outAt+n+blockLen,outAt+n+blockLen+n);
  }
 }
 /** wma_decode_block: 0 if OK, 1 on the last block of the frame, or an error message. */
 private decodeBlock():0|1|string{
  const channels=this.channels,gb=this.gb;
  let n:number,v:number,a:number;
  if(this.useVariableBlockLen){
   n=log2(this.nbBlockSizes-1)+1;
   if(this.resetBlockLengths){
    this.resetBlockLengths=false;
    v=gb.bits(n);
    if(v>=this.nbBlockSizes)return `prev_block_len_bits ${this.frameLenBits-v} out of range`;
    this.prevBlockLenBits=this.frameLenBits-v;
    v=gb.bits(n);
    if(v>=this.nbBlockSizes)return `block_len_bits ${this.frameLenBits-v} out of range`;
    this.blockLenBits=this.frameLenBits-v;
   }else{this.prevBlockLenBits=this.blockLenBits;this.blockLenBits=this.nextBlockLenBits;}
   v=gb.bits(n);
   if(v>=this.nbBlockSizes)return `next_block_len_bits ${this.frameLenBits-v} out of range`;
   this.nextBlockLenBits=this.frameLenBits-v;
  }else{this.nextBlockLenBits=this.prevBlockLenBits=this.blockLenBits=this.frameLenBits;}
  if(this.frameLenBits-this.blockLenBits>=this.nbBlockSizes)return 'block_len_bits not initialized to a valid value';
  this.blockLen=1<<this.blockLenBits;
  if(this.blockPos+this.blockLen>this.frameLen)return 'frame_len overflow';
  if(channels===2)this.msStereo=gb.bit();
  v=0;
  for(let ch=0;ch<channels;ch++){a=gb.bit();this.channelCoded[ch]=a;v|=a;}
  const bsize=this.frameLenBits-this.blockLenBits;
  if(v){
   let totalGain=1;
   for(;;){
    if(gb.left()<7)return 'total_gain overread';
    a=gb.bits(7);totalGain+=a;
    if(a!==127)break;
   }
   const coefNbBits=wmaTotalGainToBits(totalGain);
   n=this.coefsEnd[bsize]!-this.coefsStart;
   const nbCoefs=Int32Array.of(n,n);
   if(this.useNoiseCoding){
    for(let ch=0;ch<channels;ch++)if(this.channelCoded[ch]){
     const m=this.exponentHighSizes[bsize]!;
     for(let i=0;i<m;i++){const coded=gb.bit();this.highBandCoded[ch]![i]=coded;if(coded)nbCoefs[ch]=nbCoefs[ch]!-this.exponentHighBands[bsize]![i]!;}
    }
    for(let ch=0;ch<channels;ch++)if(this.channelCoded[ch]){
     const m=this.exponentHighSizes[bsize]!;let val=-2147483648;
     for(let i=0;i<m;i++)if(this.highBandCoded[ch]![i]){
      if(val===-2147483648)val=gb.bits(7)-19;
      else val=(val+gb.vlc(hgainTable(),HGAINVLCBITS,HGAINMAX))|0;
      this.highBandValues[ch]![i]=val;
     }
    }
   }
   if(this.blockLenBits===this.frameLenBits||gb.bit()){
    for(let ch=0;ch<channels;ch++)if(this.channelCoded[ch]){
     if(this.useExpVlc){const error=this.decodeExpVlc(ch);if(error!==null)return error;}
     else this.decodeExpLsp(ch);
     this.exponentsBsize[ch]=bsize;this.exponentsInitialized[ch]=1;
    }
   }
   for(let ch=0;ch<channels;ch++)if(this.channelCoded[ch]&&!this.exponentsInitialized[ch])return 'exponents not initialized';
   for(let ch=0;ch<channels;ch++){
    if(this.channelCoded[ch]){
     const tindex=ch===1&&this.msStereo?1:0,ptr=this.coefs1[ch]!;
     ptr.fill(0,0,this.blockLen);
     const error=this.runLevelDecode(this.coef[tindex],ptr,nbCoefs[ch]!,this.blockLen,coefNbBits);
     if(error!==null)return error;
    }
    if(this.version===1&&channels>=2)gb.align();
   }
   let mdctNorm:number;
   {const n4=this.blockLen/2;mdctNorm=F(1/F(n4));if(this.version===1)mdctNorm=F(mdctNorm*Math.sqrt(n4));}
   for(let ch=0;ch<channels;ch++)if(this.channelCoded[ch]){
    const coefs1=this.coefs1[ch]!,exps=this.exponents[ch]!,esize=this.exponentsBsize[ch]!,coefs=this.coefs[ch]!;
    let mult=F(darwinExp2(totalGain*0.05*M_LOG2_10)/this.maxExponent[ch]!);
    mult=F(mult*mdctNorm);
    let c=0,c1=0;
    if(this.useNoiseCoding){
     let mult1=mult;
     for(let i=0;i<this.coefsStart;i++){coefs[c++]=F(F(this.noiseTable[this.noiseIndex]!*exps[(i<<bsize)>>esize]!)*mult1);this.noiseIndex=(this.noiseIndex+1)&(NOISE_TAB_SIZE-1);}
     const n1=this.exponentHighSizes[bsize]!,expPower=new Float32Array(HIGH_BAND_MAX_SIZE);
     let e=(this.highBandStart[bsize]!<<bsize)>>esize,lastHighBand=0;
     for(let j=0;j<n1;j++){
      const m=this.exponentHighBands[bsize]![j]!;
      if(this.highBandCoded[ch]![j]){
       let e2=0;
       for(let i=0;i<m;i++){const x=exps[e+((i<<bsize)>>esize)]!;e2=fma32(x,x,e2);}
       expPower[j]=F(e2/m);lastHighBand=j;
      }
      e+=(m<<bsize)>>esize;
     }
     e=(this.coefsStart<<bsize)>>esize;
     for(let j=-1;j<n1;j++){
      const m=j<0?this.highBandStart[bsize]!-this.coefsStart:this.exponentHighBands[bsize]![j]!;
      if(j>=0&&this.highBandCoded[ch]![j]){
       mult1=F(Math.sqrt(F(expPower[j]!/expPower[lastHighBand]!)));
       mult1=F(mult1*darwinExp2(this.highBandValues[ch]![j]!*0.05*M_LOG2_10));
       mult1=F(mult1/F(this.maxExponent[ch]!*this.noiseMult));
       mult1=F(mult1*mdctNorm);
       for(let i=0;i<m;i++){const noise=this.noiseTable[this.noiseIndex]!;this.noiseIndex=(this.noiseIndex+1)&(NOISE_TAB_SIZE-1);coefs[c++]=F(F(noise*exps[e+((i<<bsize)>>esize)]!)*mult1);}
       e+=(m<<bsize)>>esize;
      }else{
       for(let i=0;i<m;i++){const noise=this.noiseTable[this.noiseIndex]!;this.noiseIndex=(this.noiseIndex+1)&(NOISE_TAB_SIZE-1);coefs[c++]=F(F(F(coefs1[c1++]!+noise)*exps[e+((i<<bsize)>>esize)]!)*mult);}
       e+=(m<<bsize)>>esize;
      }
     }
     const tail=this.blockLen-this.coefsEnd[bsize]!;
     mult1=F(mult*exps[e+((-(1<<bsize))>>esize)]!);
     for(let i=0;i<tail;i++){coefs[c++]=F(this.noiseTable[this.noiseIndex]!*mult1);this.noiseIndex=(this.noiseIndex+1)&(NOISE_TAB_SIZE-1);}
    }else{
     for(let i=0;i<this.coefsStart;i++)coefs[c++]=0;
     const m=nbCoefs[ch]!;
     for(let i=0;i<m;i++)coefs[c++]=F(F(coefs1[i]!*exps[(i<<bsize)>>esize]!)*mult);
     const tail=this.blockLen-this.coefsEnd[bsize]!;
     for(let i=0;i<tail;i++)coefs[c++]=0;
    }
   }
   if(this.msStereo&&this.channelCoded[1]){
    if(!this.channelCoded[0]){this.coefs[0]!.fill(0,0,this.blockLen);this.channelCoded[0]=1;}
    const c0=this.coefs[0]!,c1=this.coefs[1]!;
    for(let i=0;i<this.blockLen;i++){const x=c0[i]!,y=c1[i]!;c0[i]=x+y;c1[i]=x-y;}
   }
  }
  // next:
  const mdct=this.mdct[bsize]!;
  for(let ch=0;ch<channels;ch++){
   const n4=this.blockLen/2;
   if(this.channelCoded[ch])mdct.run(this.output,this.coefs[ch]!);
   else if(!(this.msStereo&&ch===1))this.output.fill(0);
   const index=this.frameLen/2+this.blockPos-n4;
   this.window(this.frameOut[ch]!,index);
  }
  this.blockPos+=this.blockLen;
  return this.blockPos>=this.frameLen?1:0;
 }
 /** ff_wma_run_level_decode(version 0): returns an error message or null. */
 private runLevelDecode(table:CoefTable,ptr:Float32Array,numCoefs:number,blockLen:number,coefNbBits:number):string|null{
  const gb=this.gb,mask=blockLen-1;let offset=0;
  for(;offset<numCoefs;offset++){
   const code=gb.vlc(table.vlc,VLCBITS,VLCMAX);
   if(code>1){
    offset+=table.run[code]!;
    const sign=gb.bit()-1;
    // iptr[offset & mask] = ilvl[code] ^ (sign & 0x80000000)
    const level=table.level[code]!;
    ptr[offset&mask]=sign?-level:level;
   }else if(code===1)break;
   else{
    const level=gb.bits(coefNbBits);
    offset+=gb.bits(this.frameLenBits);
    const sign=gb.bit()-1;
    ptr[offset&mask]=((level^sign)-sign)|0;
   }
  }
  if(offset>numCoefs)return `overflow (${offset} > ${numCoefs}) in spectral RLE, ignoring`;
  return null;
 }
 /** wma_decode_frame into planes at sample offset. */
 private decodeFrame(planes:Float32Array[],offset:number):string|null{
  this.blockPos=0;
  for(;;){
   const ret=this.decodeBlock();
   if(typeof ret==='string')return ret;
   if(ret)break;
  }
  for(let ch=0;ch<this.channels;ch++){
   const out=this.frameOut[ch]!;
   planes[ch]!.set(out.subarray(0,this.frameLen),offset);
   out.copyWithin(0,this.frameLen,2*this.frameLen);
  }
  return null;
 }
 private result(consumed:number,frame:WmaDecodedFrame|null,error:string|null):WmaDecodeResult{
  const warnings=this.warnings;this.warnings=[];
  return Object.freeze({consumed,frame,error,warnings:Object.freeze(warnings)});
 }
 private fail(message:string):WmaDecodeResult{this.lastSuperframeLen=0;return this.result(0,null,message);}
 /**
  * wma_decode_superframe on one packet remainder (block_align bytes are decoded; the bytes after them in `data`
  * are what the C reader sees past its end). An empty `data` drains the delayed samples once.
  */
 decode(data:Uint8Array):WmaDecodeResult{
  const channels=this.channels;
  if(data.length===0){
   if(this.eofDone)return this.result(0,null,null);
   const planes=Array.from({length:channels},(_,ch)=>Float32Array.from(this.frameOut[ch]!.subarray(0,this.frameLen)));
   this.lastSuperframeLen=0;this.eofDone=true;
   return this.result(0,{samples:this.frameLen,planes},null);
  }
  if(data.length<this.blockAlign)return this.result(0,null,`Input packet size too small (${data.length} < ${this.blockAlign})`);
  const bufSize=this.blockAlign,gb=this.gb;
  gb.init(data,0,bufSize*8);
  let nbFrames:number;
  if(this.useBitReservoir){
   gb.skip(4);
   nbFrames=gb.bits(4)-(this.lastSuperframeLen<=0?1:0);
   if(nbFrames<=0){
    const isError=nbFrames<0||gb.left()<=8;
    const message=`nb_frames is ${nbFrames} bits left ${gb.left()}`;
    if(isError)return this.result(0,null,message);
    this.warnings.push(message);
    if(this.lastSuperframeLen+bufSize-1>MAX_CODED_SUPERFRAME_SIZE)return this.fail('Invalid data found when processing input');
    let q=this.lastSuperframeLen;
    for(let len=bufSize-1;len>0;len--)this.lastSuperframe[q++]=gb.bits(8);
    this.lastSuperframe.fill(0,q,q+PADDING);
    this.lastSuperframeLen+=8*bufSize-8;
    return this.result(bufSize,null,null);
   }
  }else nbFrames=1;
  const samples=nbFrames*this.frameLen,planes=Array.from({length:channels},()=>new Float32Array(samples));
  let offset=0;
  if(this.useBitReservoir){
   const bitOffset=gb.bits(this.byteOffsetBits+3);
   if(bitOffset>gb.left())return this.fail(`Invalid last frame bit offset ${bitOffset} > buf size ${gb.left()} (${bufSize})`);
   if(this.lastSuperframeLen>0){
    if(this.lastSuperframeLen+((bitOffset+7)>>3)>MAX_CODED_SUPERFRAME_SIZE)return this.fail('Invalid data found when processing input');
    let q=this.lastSuperframeLen,len=bitOffset;
    while(len>7){this.lastSuperframe[q++]=gb.bits(8);len-=8;}
    if(len>0)this.lastSuperframe[q++]=(gb.bits(len)<<(8-len))&255;
    this.lastSuperframe.fill(0,q,q+PADDING);
    gb.init(this.lastSuperframe,0,this.lastSuperframeLen*8+bitOffset);
    if(this.lastBitoffset>0)gb.skip(this.lastBitoffset);
    const error=this.decodeFrame(planes,offset);
    if(error!==null)return this.fail(error);
    offset+=this.frameLen;nbFrames--;
   }
   let pos=bitOffset+4+4+this.byteOffsetBits+3;
   if(pos>=MAX_CODED_SUPERFRAME_SIZE*8||pos>bufSize*8)return this.result(0,null,'Invalid data found when processing input');
   gb.init(data,pos>>3,(bufSize-(pos>>3))*8);
   const len=pos&7;
   if(len>0)gb.skip(len);
   this.resetBlockLengths=true;
   for(let i=0;i<nbFrames;i++){
    const error=this.decodeFrame(planes,offset);
    if(error!==null)return this.fail(error);
    offset+=this.frameLen;
   }
   pos=gb.index+((bitOffset+4+4+this.byteOffsetBits+3)&~7);
   this.lastBitoffset=pos&7;
   pos>>=3;
   const rest=bufSize-pos;
   if(rest>MAX_CODED_SUPERFRAME_SIZE||rest<0)return this.fail(`len ${rest} invalid`);
   this.lastSuperframeLen=rest;
   this.lastSuperframe.set(data.subarray(pos,pos+rest),0);
  }else{
   const error=this.decodeFrame(planes,offset);
   if(error!==null)return this.fail(error);
   offset+=this.frameLen;
  }
  return this.result(bufSize,{samples,planes},null);
 }
 /** flush(): the decoder state a seek leaves (skip_samples is the caller's). */
 flush():void{this.lastBitoffset=0;this.lastSuperframeLen=0;this.eofDone=false;}
}

/** exp2f of a float argument that is a multiple of 1/4 in [-32.5, 31.5]: the correctly rounded binary32 value. */
function exp2f(x:number):number{return F(2**x);}
