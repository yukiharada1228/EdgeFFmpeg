/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/ac3dec.c / ac3dec_float.c, eac3dec.c
 * (ff_eac3_parse_header), ac3.c, ac3dsp.c, fmtconvert.c, kbdwin.c,
 * libavutil/mathematics.c (av_bessel_i0) and libavutil/aarch64/float_dsp_neon.S
 * (vector_fmul_window) adaptation: the float AC-3 (bsid <= 10) and E-AC-3
 * (bsid 11-16, independent substream 0) decoder with Native arm64 default
 * arithmetic. Dependent substreams, the decoder-internal downmix/target
 * level/heavy compression options and drc_scale values other than 0 and 1 are
 * refused by the caller.
 * See ../../NOTICE-AC3 and ../../COPYING.LGPLv2.1.
 */
import {BitReader} from './bits.js';
import {findAc3Syncword,parseAc3Header,EAC3_FRAME_TYPE_DEPENDENT,EAC3_FRAME_TYPE_INDEPENDENT,EAC3_FRAME_TYPE_RESERVED,EAC3_SR_CODE_REDUCED} from './header.js';
import {applySpectralExtension,decodeAhtChannel} from './eac3.js';
import {frmExpstr} from './eac3-tables.js';
import type {Ac3Header} from './header.js';
import {Lfg} from './lfg.js';
import {calcBap,calcMask,calcPsd} from './bitalloc.js';
import type {BitAllocParams} from './bitalloc.js';
import {fmaf,InverseMdct} from './tx.js';
import {
 AV_CH_LOW_FREQUENCY,bap1Mantissas,bap2Mantissas,bap3Mantissas,bap4Mantissas,bap5Mantissas,channelLayoutTab,
 dbPerBitTab,decChannelMap,defaultCplBandStruct,defaultSpxBandStruct,dynamicRangeTab,fastDecayTab,fastGainTab,floorTab,
 hebapTab,quantizationTab,rematrixBandTab,slowDecayTab,slowGainTab,ungroup3in7,bapTab,
} from './tables.js';
const F=Math.fround;
const AC3_MAX_CHANNELS=7,CPL_CH=0,AC3_BLOCK_SIZE=256,AC3_FRAME_BUFFER_SIZE=32768,AV_INPUT_BUFFER_PADDING_SIZE=64;
const EXP_REUSE=0,EXP_D45=3,DBA_NEW=1,DBA_NONE=2,DBA_RESERVED=3;
const AC3_CHMODE_DUALMONO=0,AC3_CHMODE_MONO=1,AC3_CHMODE_STEREO=2,AC3_CHMODE_2F1R=4,AC3_CHMODE_3F1R=5,AC3_CHMODE_2F2R=6,AC3_CHMODE_3F2R=7,AC3_CHMODE_3F=3;
const AC3_OUTPUT_LFEON=8;
export interface Ac3DecoderOptions {
 /** AVOption drc_scale: only 0 and 1 are reproduced (powf(x,1)=x, powf(x,0)=1). */
 readonly drcScale?:0|1;
 /** AVCodecContext.sample_rate from stream parameters (the parser), used until a frame decodes cleanly. */
 readonly sampleRate?:number;
 /** Decode E-AC-3 (bsid 11-16) frames, as the eac3 decoder does; otherwise they are refused ('unsupported-eac3'). */
 readonly eac3?:boolean;
}
export interface Ac3DecodedFrame {
 readonly sampleRate:number;readonly channels:number;readonly channelLayout:number;readonly bitRate:number;
 /** fltp planes, numBlocks*256 samples each, in the output layout order. */
 readonly planes:readonly Float32Array[];
 readonly samples:number;
 /** FF_DECODE_ERROR_INVALID_BITSTREAM: blocks were concealed. */
 readonly concealed:boolean;
 /** Bytes of the packet consumed. */
 readonly consumed:number;
 /** Native av_log error/warning lines the frame produced, in order. */
 readonly messages:readonly string[];
 /** AC-3 side data: stream parameters exported for swresample (AVDownmixInfo). */
 readonly downmix:{readonly centerMixLevel:number;readonly surroundMixLevel:number}|null;
 readonly bitstreamId:number;
}
/** error 'no-frame': the decoder consumed bytes without output or error (an E-AC-3 dependent frame without its independent frame). */
export type Ac3DecodeResult={readonly frame:Ac3DecodedFrame}|{readonly frame:null;readonly consumed:number;readonly error:'invalid-data'|'patch-welcome'|'unsupported-eac3'|'no-frame';readonly messages:readonly string[]};
export class Ac3DecodeError extends Error {readonly code:'invalid-data'|'unsupported';constructor(code:'invalid-data'|'unsupported',message:string){super(message);this.code=code;}}
/** av_bessel_i0: minimax rational approximations, evaluated unfused as compiled. */
const p1=[-2.2335582639474375249e+15,-5.5050369673018427753e+14,-3.2940087627407749166e+13,-8.4925101247114157499e+11,-1.1912746104985237192e+10,-1.0313066708737980747e+08,-5.9545626019847898221e+05,-2.4125195876041896775e+03,-7.0935347449210549190e+00,-1.5453977791786851041e-02,-2.5172644670688975051e-05,-3.0517226450451067446e-08,-2.6843448573468483278e-11,-1.5982226675653184646e-14,-5.2487866627945699800e-18];
const q1=[-2.2335582639474375245e+15,7.8858692566751002988e+12,-1.2207067397808979846e+10,1.0377081058062166144e+07,-4.8527560179962773045e+03,1.0];
const p2=[-2.2210262233306573296e-04,1.3067392038106924055e-02,-4.4700805721174453923e-01,5.5674518371240761397e+00,-2.3517945679239481621e+01,3.1611322818701131207e+01,-9.6090021968656180000e+00];
const q2=[-5.5194330231005480228e-04,3.2547697594819615062e-02,-1.1151759188741312645e+00,1.3982595353892851542e+01,-6.0228002066743340583e+01,8.5539563258012929600e+01,-3.1446690275135491500e+01,1.0];
const evalPoly=(c:readonly number[],x:number)=>{let sum=c[c.length-1]!;for(let i=c.length-2;i>=0;i--)sum=sum*x+c[i]!;return sum;};
export function besselI0(x:number):number{
 if(x===0)return 1;x=Math.abs(x);
 if(x<=15){const y=x*x;return evalPoly(p1,y)/evalPoly(q1,y);}
 const y=1/x-1/15,r=evalPoly(p2,y)/evalPoly(q2,y);return Math.exp(x)/Math.sqrt(x)*r;
}
/** ff_kbd_window_init(window, 5.0, 256). */
export function kbdWindow(alpha:number,n:number):Float32Array{
 const temp=new Float64Array(n/2+1),a=F(alpha)*Math.PI/n,alpha2=a*4*a,window=new Float32Array(n);
 let scale=0,sum=0;
 for(let i=0;i<=n/2;i++){temp[i]=besselI0(Math.sqrt(i*(n-i)*alpha2));scale+=temp[i]!*(1+(i&&i<n/2?1:0));}
 scale=1/(scale+1);
 let i=0;for(;i<=n/2;i++){sum+=temp[i]!;window[i]=Math.sqrt(sum*scale);}
 for(;i<n;i++){sum+=temp[n-i]!;window[i]=Math.sqrt(sum*scale);}
 return window;
}
/** MULH: high 32 bits of the signed 64-bit product of two int32 values. */
function mulh(a:number,b:number):number{const high=a>>16,low=a&0xffff;return Math.floor((high*b+Math.floor(low*b/65536))/65536)|0;}
export class Ac3Decoder {
 private readonly drcScale:number;
 private readonly input=new Uint8Array(AC3_FRAME_BUFFER_SIZE+AV_INPUT_BUFFER_PADDING_SIZE);
 private readonly gbc=new BitReader(this.input,0,0);
 private readonly mdct256=new InverseMdct(256);
 private readonly mdct128=new InverseMdct(128);
 private readonly window=kbdWindow(5,256);
 private readonly dith=new Lfg(0);
 // Flushable state (zero at init).
 private frameSize=0;private sampleRate=0;private avSampleRate=0;private numBlocks=0;private bitstreamId=0;private channelMode=0;private lfeOn=0;
 private channels=0;private fbwChannels=0;private lfeCh=0;private outChannels=0;private outputMode=0;private downmixed=1;private bitRate=0;
 private centerMixLevel=0;private surroundMixLevel=0;
 private readonly dynamicRange=new Float32Array(2);
 private readonly bap:BitAllocParams={srCode:0,srShift:0,slowGain:0,slowDecay:0,fastDecay:0,dbPerBit:0,floor:0,cplFastLeak:0,cplSlowLeak:0};
 private readonly cplInUse=new Int32Array(6);private readonly channelInCpl=new Int32Array(7);private phaseFlagsInUse=0;private readonly phaseFlags=new Int32Array(18);
 private numCplBands=0;private readonly cplBandStruct=new Uint8Array(18);private readonly cplBandSizes=new Uint8Array(18);
 private readonly firstCplCoords=new Int32Array(7);private readonly cplCoords=Array.from({length:7},()=>new Int32Array(18));
 private numRematrixingBands=0;private readonly rematrixingFlags=new Int32Array(4);
 private readonly startFreq=new Int32Array(7);private readonly endFreq=new Int32Array(7);private readonly numExpGroups=new Int32Array(7);
 private readonly dexps=Array.from({length:7},()=>new Int8Array(256));private readonly expStrategy=Array.from({length:6},()=>new Int32Array(7));
 private readonly snrOffset=new Int32Array(7);private readonly fastGain=new Int32Array(7);
 private readonly baps=Array.from({length:7},()=>new Uint8Array(256));private readonly psd=Array.from({length:7},()=>new Int16Array(256));
 private readonly bandPsd=Array.from({length:7},()=>new Int16Array(50));private readonly mask=Array.from({length:7},()=>new Int16Array(50));
 private readonly dbaMode=new Int32Array(7);private readonly dbaNsegs=new Int32Array(7);
 private readonly dbaOffsets=Array.from({length:7},()=>new Uint8Array(8));private readonly dbaLengths=Array.from({length:7},()=>new Uint8Array(8));private readonly dbaValues=Array.from({length:7},()=>new Uint8Array(8));
 private readonly ditherFlag=new Int32Array(7);private readonly blockSwitch=new Int32Array(7);
 private readonly fixedCoeffs=Array.from({length:7},()=>new Int32Array(256));private readonly transformCoeffs=Array.from({length:7},()=>new Float32Array(256));
 private readonly delay=Array.from({length:7},()=>new Float32Array(256));
 private readonly tmpOutput=new Float32Array(256);
 /** s->output: the last block of each channel (error concealment). */
 private readonly lastBlock=Array.from({length:7},()=>new Float32Array(256));
 private readonly outputBuffer=Array.from({length:7},()=>new Float32Array(256*6));
 // E-AC-3 syntax state (ff_eac3_parse_header); AC-3 frames set the AC-3 values in parseFrameHeader.
 private readonly allowEac3:boolean;
 private eac3=0;private frameType=0;private substreamId=0;private superframeSize=0;
 private snrOffsetStrategy=0;private blockSwitchSyntax=0;private ditherFlagSyntax=0;private bitAllocationSyntax=0;
 private fastGainSyntax=0;private firstCplLeak=0;private dbaSyntax=0;private skipSyntax=0;
 private readonly cplStrategyExists=new Int32Array(6);private readonly channelUsesAht=new Int32Array(7);
 private readonly preMantissa=Array.from({length:7},()=>new Int32Array(256*6));
 private spxInUse=0;private readonly channelUsesSpx=new Int32Array(7);private readonly spxAttenCode=new Int32Array(7);
 private spxSrcStartFreq=0;private spxDstEndFreq=0;private spxDstStartFreq=0;private numSpxBands=0;
 private readonly spxBandStruct=new Uint8Array(17);private readonly spxBandSizes=new Uint8Array(17);private readonly firstSpxCoords=new Int32Array(7);
 private readonly spxNoiseBlend=Array.from({length:7},()=>new Float32Array(17));private readonly spxSignalBlend=Array.from({length:7},()=>new Float32Array(17));
 private messages:string[]=[];
 constructor(options:Ac3DecoderOptions={}){
  const drc=options.drcScale??1;
  if(drc!==0&&drc!==1)throw new Ac3DecodeError('unsupported','AC-3 drc_scale other than 0 or 1 is not implemented');
  this.drcScale=drc;this.avSampleRate=options.sampleRate??0;this.allowEac3=options.eac3===true;
 }
 private dynamic(range:number){return this.drcScale===1?range:1;}
 private parseFrameHeader():Ac3Header|string{
  const hdr=parseAc3Header(this.gbc);
  if(typeof hdr==='string')return hdr;
  this.bap.srCode=hdr.srCode;this.bitstreamId=hdr.bitstreamId;this.channelMode=hdr.channelMode;this.lfeOn=hdr.lfeOn;this.bap.srShift=hdr.srShift;
  this.sampleRate=hdr.sampleRate;this.bitRate=hdr.bitRate;this.channels=hdr.channels;this.fbwChannels=this.channels-this.lfeOn;this.lfeCh=this.fbwChannels+1;
  this.frameSize=hdr.frameSize;this.superframeSize+=hdr.frameSize;this.numBlocks=hdr.numBlocks;this.frameType=hdr.frameType;this.substreamId=hdr.substreamId;
  if(hdr.bitstreamId<=10){this.centerMixLevel=hdr.centerMixLevel;this.surroundMixLevel=hdr.surroundMixLevel;}
  if(this.lfeOn){this.startFreq[this.lfeCh]=0;this.endFreq[this.lfeCh]=7;this.numExpGroups[this.lfeCh]=2;this.channelInCpl[this.lfeCh]=0;}
  if(hdr.bitstreamId<=10){
   this.eac3=0;this.snrOffsetStrategy=2;this.blockSwitchSyntax=1;this.ditherFlagSyntax=1;this.bitAllocationSyntax=1;
   this.fastGainSyntax=0;this.firstCplLeak=0;this.dbaSyntax=1;this.skipSyntax=1;this.channelUsesAht.fill(0);
   return hdr;
  }
  if(!this.allowEac3)return 'eac3';
  this.eac3=1;
  return this.parseEac3Header(hdr);
 }
 /** ff_eac3_parse_header after the common header fields (volume, mixing and informational metadata are not used for decoding). */
 private parseEac3Header(hdr:Ac3Header):Ac3Header|string{
  const gbc=this.gbc;
  // Reserved frame types and nonzero substream ids already fail ff_ac3_parse_header.
  if(this.frameType===EAC3_FRAME_TYPE_RESERVED||this.substreamId)return 'frame-type';
  if(this.bap.srCode===EAC3_SR_CODE_REDUCED){this.messages.push('Reduced sampling rate is not implemented. Update your FFmpeg version to the newest one from Git. If the problem still occurs, it means that your file has a feature which has not been implemented.');return 'patch-welcome';}
  this.centerMixLevel=hdr.centerMixLevel;this.surroundMixLevel=hdr.surroundMixLevel;
  let ac3ExponentStrategy:number,parseAhtInfo:number;
  if(this.numBlocks===6){ac3ExponentStrategy=gbc.bit();parseAhtInfo=gbc.bit();}else{ac3ExponentStrategy=1;parseAhtInfo=0;}
  this.snrOffsetStrategy=gbc.bits(2);const parseTransientProcInfo=gbc.bit();
  this.blockSwitchSyntax=gbc.bit();if(!this.blockSwitchSyntax)this.blockSwitch.fill(0);
  this.ditherFlagSyntax=gbc.bit();if(!this.ditherFlagSyntax)for(let ch=1;ch<=this.fbwChannels;ch++)this.ditherFlag[ch]=1;
  this.ditherFlag[CPL_CH]=0;this.ditherFlag[this.lfeCh]=0;
  this.bitAllocationSyntax=gbc.bit();
  if(!this.bitAllocationSyntax){const p=this.bap;p.slowDecay=slowDecayTab[2];p.fastDecay=fastDecayTab[1];p.slowGain=slowGainTab[1];p.dbPerBit=dbPerBitTab[2];p.floor=floorTab[7];}
  this.fastGainSyntax=gbc.bit();this.dbaSyntax=gbc.bit();this.skipSyntax=gbc.bit();const parseSpxAttenData=gbc.bit();
  let numCplBlocks=0;
  if(this.channelMode>1){
   for(let blk=0;blk<this.numBlocks;blk++){
    this.cplStrategyExists[blk]=!blk||gbc.bit()?1:0;
    this.cplInUse[blk]=this.cplStrategyExists[blk]?gbc.bit():this.cplInUse[blk-1]!;
    numCplBlocks+=this.cplInUse[blk]!;
   }
  }else this.cplInUse.fill(0);
  if(ac3ExponentStrategy){
   for(let blk=0;blk<this.numBlocks;blk++)for(let ch=this.cplInUse[blk]?0:1;ch<=this.fbwChannels;ch++)this.expStrategy[blk]![ch]=gbc.bits(2);
  }else{
   for(let ch=this.channelMode>1&&numCplBlocks?0:1;ch<=this.fbwChannels;ch++){
    const frmchexpstr=gbc.bits(5);
    for(let blk=0;blk<6;blk++)this.expStrategy[blk]![ch]=frmExpstr[frmchexpstr]![blk]!;
   }
  }
  if(this.lfeOn)for(let blk=0;blk<this.numBlocks;blk++)this.expStrategy[blk]![this.lfeCh]=gbc.bit();
  if(this.frameType===EAC3_FRAME_TYPE_INDEPENDENT&&(this.numBlocks===6||gbc.bit()))gbc.skip(5*this.fbwChannels);
  if(parseAhtInfo){
   this.channelUsesAht[CPL_CH]=0;
   for(let ch=numCplBlocks!==6?1:0;ch<=this.channels;ch++){
    let useAht=1;
    for(let blk=1;blk<6;blk++)if(this.expStrategy[blk]![ch]!==EXP_REUSE||(!ch&&this.cplStrategyExists[blk])){useAht=0;break;}
    this.channelUsesAht[ch]=useAht&&gbc.bit();
   }
  }else this.channelUsesAht.fill(0);
  if(!this.snrOffsetStrategy){
   const csnroffst=(gbc.bits(6)-15)<<4,snroffst=(csnroffst+gbc.bits(4))<<2;
   for(let ch=0;ch<=this.channels;ch++)this.snrOffset[ch]=snroffst;
  }
  if(parseTransientProcInfo)for(let ch=1;ch<=this.fbwChannels;ch++)if(gbc.bit()){gbc.skip(10);gbc.skip(8);}
  for(let ch=1;ch<=this.fbwChannels;ch++)this.spxAttenCode[ch]=parseSpxAttenData&&gbc.bit()?gbc.bits(5):-1;
  if(this.numBlocks>1&&gbc.bit()){
   gbc.skipLong((this.numBlocks-1)*(4+(31-Math.clz32(this.frameSize-2))));
   this.messages.push('Block start info is not implemented. Update your FFmpeg version to the newest one from Git. If the problem still occurs, it means that your file has a feature which has not been implemented.');
  }
  for(let ch=1;ch<=this.fbwChannels;ch++){this.firstSpxCoords[ch]=1;this.firstCplCoords[ch]=1;}
  this.firstCplLeak=1;
  return hdr;
 }
 private decodeExponents(expStrategy:number,ngrps:number,absexp:number,dexps:Int8Array,at:number):boolean{
  const gbc=this.gbc,dexp:number[]=[],groupSize=expStrategy+(expStrategy===EXP_D45?1:0);
  for(let grp=0;grp<ngrps;grp++){
   const expacc=gbc.bits(7);
   if(expacc>=125){this.messages.push(`expacc ${expacc} is out-of-range`);return false;}
   const g=ungroup3in7[expacc]!;dexp.push(g[0],g[1],g[2]);
  }
  let prevexp=absexp;
  for(let i=0;i<ngrps*3;i++){
   prevexp+=dexp[i]!-2;
   if(prevexp<0||prevexp>24){this.messages.push(`exponent ${prevexp} is out-of-range`);return false;}
   for(let k=0;k<groupSize;k++)dexps[at++]=prevexp;
  }
  return true;
 }
 private calcTransformCoeffsCpl(){
  let bin=this.startFreq[CPL_CH]!;
  for(let band=0;band<this.numCplBands;band++){
   const bandStart=bin,bandEnd=bin+this.cplBandSizes[band]!;
   for(let ch=1;ch<=this.fbwChannels;ch++){
    if(this.channelInCpl[ch]){
     const cplCoord=(this.cplCoords[ch]![band]!<<5)|0,src=this.fixedCoeffs[CPL_CH]!,dst=this.fixedCoeffs[ch]!;
     for(bin=bandStart;bin<bandEnd;bin++)dst[bin]=mulh(Math.imul(src[bin]!,16),cplCoord);
     if(ch===2&&this.phaseFlags[band])for(bin=bandStart;bin<bandEnd;bin++)dst[bin]=-dst[bin]!|0;
    }
   }
   bin=bandEnd;
  }
 }
 private decodeTransformCoeffsCh(ch:number,m:{b1m:[number,number];b2m:[number,number];b4m:number;b1:number;b2:number;b4:number}){
  const start=this.startFreq[ch]!,end=this.endFreq[ch]!,baps=this.baps[ch]!,exps=this.dexps[ch]!,coeffs=this.fixedCoeffs[ch]!,dither=ch===CPL_CH||this.ditherFlag[ch]!==0,gbc=this.gbc;
  for(let freq=start;freq<end;freq++){
   let bap=baps[freq]!,mantissa:number;
   switch(bap){
    case 0:mantissa=dither?((((this.dith.next()>>>8)*181)>>>8)-5931008)|0:0;break;
    case 1:if(m.b1){m.b1--;mantissa=m.b1m[m.b1]!;}else{const bits=gbc.bits(5),t=bap1Mantissas[bits]!;mantissa=t[0]!;m.b1m[1]=t[1]!;m.b1m[0]=t[2]!;m.b1=2;}break;
    case 2:if(m.b2){m.b2--;mantissa=m.b2m[m.b2]!;}else{const bits=gbc.bits(7),t=bap2Mantissas[bits]!;mantissa=t[0]!;m.b2m[1]=t[1]!;m.b2m[0]=t[2]!;m.b2=2;}break;
    case 3:mantissa=bap3Mantissas[gbc.bits(3)]!;break;
    case 4:if(m.b4){m.b4=0;mantissa=m.b4m;}else{const bits=gbc.bits(7),t=bap4Mantissas[bits]!;mantissa=t[0]!;m.b4m=t[1]!;m.b4=1;}break;
    case 5:mantissa=bap5Mantissas[gbc.bits(4)]!;break;
    default:
     if(bap>15){this.messages.push(`bap ${bap} is invalid in plain AC-3`);bap=15;}
     mantissa=gbc.sbits(quantizationTab[bap]!)<<(24-quantizationTab[bap]!);
   }
   coeffs[freq]=mantissa>>exps[freq]!;
  }
 }
 /** decode_transform_coeffs_ch: AHT channels read all six blocks' mantissas in block 0. */
 private decodeChannel(blk:number,ch:number,m:{b1m:[number,number];b2m:[number,number];b4m:number;b1:number;b2:number;b4:number}){
  if(!this.channelUsesAht[ch]){this.decodeTransformCoeffsCh(ch,m);return;}
  const pre=this.preMantissa[ch]!,exps=this.dexps[ch]!,coeffs=this.fixedCoeffs[ch]!;
  if(!blk)decodeAhtChannel(this.gbc,this.baps[ch]!,this.startFreq[ch]!,this.endFreq[ch]!,pre,this.dith,this.messages);
  for(let bin=this.startFreq[ch]!;bin<this.endFreq[ch]!;bin++)coeffs[bin]=pre[bin*6+blk]!>>exps[bin]!;
 }
 private decodeTransformCoeffs(blk:number){
  const m={b1m:[0,0] as [number,number],b2m:[0,0] as [number,number],b4m:0,b1:0,b2:0,b4:0};let got=false;
  for(let ch=1;ch<=this.channels;ch++){
   this.decodeChannel(blk,ch,m);
   let end:number;
   if(this.channelInCpl[ch]){if(!got){this.decodeChannel(blk,CPL_CH,m);this.calcTransformCoeffsCpl();got=true;}end=this.endFreq[CPL_CH]!;}
   else end=this.endFreq[ch]!;
   const coeffs=this.fixedCoeffs[ch]!;do coeffs[end]=0;while(++end<256);
  }
  for(let ch=1;ch<=this.fbwChannels;ch++)if(!this.ditherFlag[ch]&&this.channelInCpl[ch])for(let i=this.startFreq[CPL_CH]!;i<this.endFreq[CPL_CH]!;i++)if(!this.baps[CPL_CH]![i])this.fixedCoeffs[ch]![i]=0;
 }
 private doRematrixing(){
  const end=Math.min(this.endFreq[1]!,this.endFreq[2]!),c1=this.fixedCoeffs[1]!,c2=this.fixedCoeffs[2]!;
  for(let bnd=0;bnd<this.numRematrixingBands;bnd++)if(this.rematrixingFlags[bnd]){
   const bndend=Math.min(end,rematrixBandTab[bnd+1]!);
   for(let i=rematrixBandTab[bnd]!;i<bndend;i++){const tmp0=c1[i]!;c1[i]=(c1[i]!+c2[i]!)|0;c2[i]=(tmp0-c2[i]!)|0;}
  }
 }
 /** vector_fmul_window (NEON): dst[i] = s0*wj - s1*wi and dst[j] = s0*wi + s1*wj with the second product fused. */
 private fmulWindow(dst:Float32Array,dstOffset:number,src0:Float32Array,src1:Float32Array,win:Float32Array,len:number){
  for(let i=-len,j=len-1;i<0;i++,j--){
   const s0=src0[len+i]!,s1=src1[j]!,wi=win[len+i]!,wj=win[len+j]!;
   dst[dstOffset+len+i]=fmaf(-s1,wi,F(s0*wj));dst[dstOffset+len+j]=fmaf(s1,wj,F(s0*wi));
  }
 }
 private doImdct(channels:number,outptr:readonly {buf:Float32Array;at:number}[]){
  const tmp=this.tmpOutput;
  for(let ch=1;ch<=channels;ch++){
   const out=outptr[ch-1]!,delay=this.delay[ch-1]!,coeffs=this.transformCoeffs[ch]!;
   if(this.blockSwitch[ch]){
    // x = tmp_output + 128 holds the even coefficients; the 128-point transform writes tmp_output.
    this.mdct128.inverse(tmp,0,coeffs,0,2);
    this.fmulWindow(out.buf,out.at,delay,tmp,this.window,128);
    this.mdct128.inverse(delay,0,coeffs,1,2);
   }else{
    this.mdct256.inverse(tmp,0,coeffs,0,1);
    this.fmulWindow(out.buf,out.at,delay,tmp,this.window,128);
    delay.set(tmp.subarray(128,256));
   }
  }
 }
 private upmixDelay(){
  const d=this.delay;
  switch(this.channelMode){
   case AC3_CHMODE_DUALMONO:case AC3_CHMODE_STEREO:d[1]!.set(d[0]!);break;
   case AC3_CHMODE_2F2R:d[3]!.fill(0);d[2]!.fill(0);break;
   case AC3_CHMODE_2F1R:d[2]!.fill(0);break;
   case AC3_CHMODE_3F2R:d[4]!.fill(0);d[3]!.fill(0);d[2]!.set(d[1]!);d[1]!.fill(0);break;
   case AC3_CHMODE_3F1R:d[3]!.fill(0);d[2]!.set(d[1]!);d[1]!.fill(0);break;
   case AC3_CHMODE_3F:d[2]!.set(d[1]!);d[1]!.fill(0);break;
  }
 }
 /** decode_band_structure: band_struct is reset to the default in block 0, and E-AC-3 may keep the previous structure (flag 0). */
 private decodeBandStructure(blk:number,startSubband:number,endSubband:number,defaults:readonly number[],bandStruct:Uint8Array,sizesOut:Uint8Array):number{
  const n=endSubband-startSubband;
  if(!blk)bandStruct.set(defaults);
  const at=startSubband+1;
  if(!this.eac3||this.gbc.bit())for(let subbnd=0;subbnd<n-1;subbnd++)bandStruct[at+subbnd]=this.gbc.bit();
  let nBands=n;const sizes=[12];
  for(let bnd=0,subbnd=1;subbnd<n;subbnd++){
   if(bandStruct[at+subbnd-1]){nBands--;sizes[bnd]=sizes[bnd]!+12;}else sizes[++bnd]=12;
  }
  for(let i=0;i<nBands;i++)sizesOut[i]=sizes[i]!;
  return nBands;
 }
 private spxStrategy(blk:number):number{
  const gbc=this.gbc;
  if(this.channelMode===AC3_CHMODE_MONO)this.channelUsesSpx[1]=1;
  else{let uses=gbc.bits(this.fbwChannels);for(let ch=this.fbwChannels;ch>=1;--ch){this.channelUsesSpx[ch]=uses&1;uses>>=1;}}
  let dstStartFreq=gbc.bits(2),startSubband=gbc.bits(3)+2;
  if(startSubband>7)startSubband+=startSubband-7;
  let endSubband=gbc.bits(3)+5;
  if(endSubband>7)endSubband+=endSubband-7;
  dstStartFreq=dstStartFreq*12+25;const srcStartFreq=startSubband*12+25,dstEndFreq=endSubband*12+25;
  if(startSubband>=endSubband){this.messages.push(`invalid spectral extension range (${startSubband} >= ${endSubband})`);return -1;}
  if(dstStartFreq>=srcStartFreq){this.messages.push(`invalid spectral extension copy start bin (${dstStartFreq} >= ${srcStartFreq})`);return -1;}
  this.spxDstStartFreq=dstStartFreq;this.spxSrcStartFreq=srcStartFreq;this.spxDstEndFreq=dstEndFreq;
  this.numSpxBands=this.decodeBandStructure(blk,startSubband,endSubband,defaultSpxBandStruct,this.spxBandStruct,this.spxBandSizes);
  return 0;
 }
 /** spx_coordinates (float): the blend factors are binary32 as compiled (fdiv, fmaxnm/fminnm clip, fsqrt, fmul). */
 private spxCoordinates(){
  const gbc=this.gbc;
  for(let ch=1;ch<=this.fbwChannels;ch++){
   if(this.channelUsesSpx[ch]){
    if(this.firstSpxCoords[ch]||gbc.bit()){
     this.firstSpxCoords[ch]=0;
     const spxBlend=F(gbc.bits(5)*(1/32)),master=gbc.bits(2)*3,endFreq=F(this.spxDstEndFreq);
     let bin=this.spxSrcStartFreq;
     for(let bnd=0;bnd<this.numSpxBands;bnd++){
      const bandsize=this.spxBandSizes[bnd]!;
      let nratio=F(F(F(bin+(bandsize>>1))/endFreq)-spxBlend);
      nratio=Math.min(1,Math.max(0,nratio));
      const nblend=F(Math.sqrt(F(3*nratio))),sblend=F(Math.sqrt(F(1-nratio)));
      bin+=bandsize;
      const exp=gbc.bits(4);let mant=gbc.bits(2);
      if(exp===15)mant<<=1;else mant+=4;
      mant<<=25-exp-master;
      const coord=F(mant*(1/(1<<23)));
      this.spxNoiseBlend[ch]![bnd]=F(nblend*coord);this.spxSignalBlend[ch]![bnd]=F(sblend*coord);
     }
    }
   }else this.firstSpxCoords[ch]=1;
  }
 }
 private couplingStrategy(blk:number,stages:Uint8Array):number{
  const gbc=this.gbc;stages.fill(3);
  if(!this.eac3)this.cplInUse[blk]=gbc.bit();
  if(this.cplInUse[blk]){
   if(this.channelMode<AC3_CHMODE_STEREO){this.messages.push('coupling not allowed in mono or dual-mono');return -1;}
   if(this.eac3&&gbc.bit()){this.messages.push('Enhanced coupling is not implemented. Update your FFmpeg version to the newest one from Git. If the problem still occurs, it means that your file has a feature which has not been implemented.');return -1;}
   if(this.eac3&&this.channelMode===AC3_CHMODE_STEREO){this.channelInCpl[1]=1;this.channelInCpl[2]=1;}
   else for(let ch=1;ch<=this.fbwChannels;ch++)this.channelInCpl[ch]=gbc.bit();
   if(this.channelMode===AC3_CHMODE_STEREO)this.phaseFlagsInUse=gbc.bit();
   const cplStart=gbc.bits(4),cplEnd=this.spxInUse?Math.trunc((this.spxSrcStartFreq-37)/12):gbc.bits(4)+3;
   if(cplStart>=cplEnd){this.messages.push(`invalid coupling range (${cplStart} >= ${cplEnd})`);return -1;}
   this.startFreq[CPL_CH]=cplStart*12+37;this.endFreq[CPL_CH]=cplEnd*12+37;
   this.numCplBands=this.decodeBandStructure(blk,cplStart,cplEnd,defaultCplBandStruct,this.cplBandStruct,this.cplBandSizes);
  }else{
   for(let ch=1;ch<=this.fbwChannels;ch++){this.channelInCpl[ch]=0;this.firstCplCoords[ch]=1;}
   this.firstCplLeak=this.eac3;this.phaseFlagsInUse=0;
  }
  return 0;
 }
 private couplingCoordinates(blk:number):number{
  const gbc=this.gbc;let exist=false;
  for(let ch=1;ch<=this.fbwChannels;ch++){
   if(this.channelInCpl[ch]){
    if((this.eac3&&this.firstCplCoords[ch])||gbc.bit()){
     this.firstCplCoords[ch]=0;exist=true;const master=3*gbc.bits(2),coords=this.cplCoords[ch]!;
     for(let bnd=0;bnd<this.numCplBands;bnd++){
      const e=gbc.bits(4),mant=gbc.bits(4);
      coords[bnd]=e===15?mant<<22:(mant+16)<<21;coords[bnd]=coords[bnd]!>>(e+master);
     }
    }else if(!blk){this.messages.push('new coupling coordinates must be present in block 0');return -1;}
   }else this.firstCplCoords[ch]=1;
  }
  if(this.channelMode===AC3_CHMODE_STEREO&&exist)for(let bnd=0;bnd<this.numCplBands;bnd++)this.phaseFlags[bnd]=this.phaseFlagsInUse?gbc.bit():0;
  return 0;
 }
 private decodeAudioBlock(blk:number,outptr:readonly {buf:Float32Array;at:number}[]):number{
  const gbc=this.gbc,fbw=this.fbwChannels,stages=new Uint8Array(AC3_MAX_CHANNELS),eac3=this.eac3;
  let differentTransforms=false;
  if(this.blockSwitchSyntax)for(let ch=1;ch<=fbw;ch++){this.blockSwitch[ch]=gbc.bit();if(ch>1&&this.blockSwitch[ch]!==this.blockSwitch[1])differentTransforms=true;}
  if(this.ditherFlagSyntax)for(let ch=1;ch<=fbw;ch++)this.ditherFlag[ch]=gbc.bit();
  let i=this.channelMode?0:1;
  do{
   if(gbc.bit()){const range=dynamicRangeTab[gbc.bits(8)]!;this.dynamicRange[i]=this.dynamic(range);}
   else if(blk===0)this.dynamicRange[i]=1;
  }while(i--);
  if(eac3&&(!blk||gbc.bit())){
   this.spxInUse=gbc.bit();
   if(this.spxInUse&&this.spxStrategy(blk)<0)return -1;
  }
  if(!eac3||!this.spxInUse){
   this.spxInUse=0;
   for(let ch=1;ch<=fbw;ch++){this.channelUsesSpx[ch]=0;this.firstSpxCoords[ch]=1;}
  }
  if(this.spxInUse)this.spxCoordinates();
  if(eac3?this.cplStrategyExists[blk]:gbc.bit()){if(this.couplingStrategy(blk,stages)<0)return -1;}
  else if(!eac3){
   if(!blk){this.messages.push('new coupling strategy must be present in block 0');return -1;}
   this.cplInUse[blk]=this.cplInUse[blk-1]!;
  }
  const cplInUse=this.cplInUse[blk]!;
  if(cplInUse&&this.couplingCoordinates(blk)<0)return -1;
  if(this.channelMode===AC3_CHMODE_STEREO){
   if((eac3&&!blk)||gbc.bit()){
    this.numRematrixingBands=4;
    if(cplInUse&&this.startFreq[CPL_CH]!<=61)this.numRematrixingBands-=1+(this.startFreq[CPL_CH]===37?1:0);
    else if(this.spxInUse&&this.spxSrcStartFreq<=61)this.numRematrixingBands--;
    for(let bnd=0;bnd<this.numRematrixingBands;bnd++)this.rematrixingFlags[bnd]=gbc.bit();
   }else if(!blk){this.messages.push('Warning: new rematrixing strategy not present in block 0');this.numRematrixingBands=0;}
  }
  const es=this.expStrategy[blk]!,first=cplInUse?0:1;
  for(let ch=first;ch<=this.channels;ch++){if(!eac3)es[ch]=gbc.bits(2-(ch===this.lfeCh?1:0));if(es[ch]!==EXP_REUSE)stages[ch]=3;}
  for(let ch=1;ch<=fbw;ch++){
   this.startFreq[ch]=0;
   if(es[ch]!==EXP_REUSE){
    const prev=this.endFreq[ch]!;
    if(this.channelInCpl[ch])this.endFreq[ch]=this.startFreq[CPL_CH]!;
    else if(this.channelUsesSpx[ch])this.endFreq[ch]=this.spxSrcStartFreq;
    else{const bw=gbc.bits(6);if(bw>60){this.messages.push(`bandwidth code = ${bw} > 60`);return -1;}this.endFreq[ch]=bw*3+73;}
    const groupSize=3<<(es[ch]!-1);this.numExpGroups[ch]=Math.trunc((this.endFreq[ch]!+groupSize-4)/groupSize);
    if(blk>0&&this.endFreq[ch]!==prev)stages.fill(3);
   }
  }
  if(cplInUse&&es[CPL_CH]!==EXP_REUSE)this.numExpGroups[CPL_CH]=Math.trunc((this.endFreq[CPL_CH]!-this.startFreq[CPL_CH]!)/(3<<(es[CPL_CH]!-1)));
  for(let ch=first;ch<=this.channels;ch++){
   if(es[ch]!==EXP_REUSE){
    const dexps=this.dexps[ch]!;dexps[0]=gbc.bits(4)<<(ch?0:1);
    if(!this.decodeExponents(es[ch]!,this.numExpGroups[ch]!,dexps[0]!,dexps,this.startFreq[ch]!+(ch?1:0)))return -1;
    if(ch!==CPL_CH&&ch!==this.lfeCh)gbc.skip(2);
   }
  }
  const p=this.bap;
  if(this.bitAllocationSyntax){
   if(gbc.bit()){
    p.slowDecay=slowDecayTab[gbc.bits(2)]!>>p.srShift;p.fastDecay=fastDecayTab[gbc.bits(2)]!>>p.srShift;
    p.slowGain=slowGainTab[gbc.bits(2)]!;p.dbPerBit=dbPerBitTab[gbc.bits(2)]!;p.floor=floorTab[gbc.bits(3)]!;
    for(let ch=first;ch<=this.channels;ch++)stages[ch]=Math.max(stages[ch]!,2);
   }else if(!blk){this.messages.push('new bit allocation info must be present in block 0');return -1;}
  }
  if(!eac3||!blk){
   if(this.snrOffsetStrategy&&gbc.bit()){
    const csnr=(gbc.bits(6)-15)<<4;let snr=0;
    for(let ch=first;ch<=this.channels;ch++){
     if(ch===first||this.snrOffsetStrategy===2)snr=(csnr+gbc.bits(4))<<2;
     if(blk&&this.snrOffset[ch]!==snr)stages[ch]=Math.max(stages[ch]!,1);
     this.snrOffset[ch]=snr;
     if(!eac3){
      const prev=this.fastGain[ch]!;this.fastGain[ch]=fastGainTab[gbc.bits(3)]!;
      if(blk&&prev!==this.fastGain[ch])stages[ch]=Math.max(stages[ch]!,2);
     }
    }
   }else if(!eac3&&!blk){this.messages.push('new snr offsets must be present in block 0');return -1;}
  }
  if(this.fastGainSyntax&&gbc.bit()){
   for(let ch=first;ch<=this.channels;ch++){
    const prev=this.fastGain[ch]!;this.fastGain[ch]=fastGainTab[gbc.bits(3)]!;
    if(blk&&prev!==this.fastGain[ch])stages[ch]=Math.max(stages[ch]!,2);
   }
  }else if(eac3&&!blk)for(let ch=first;ch<=this.channels;ch++)this.fastGain[ch]=fastGainTab[4];
  if(this.frameType===EAC3_FRAME_TYPE_INDEPENDENT&&gbc.bit())gbc.skip(10);
  if(cplInUse){
   if(this.firstCplLeak||gbc.bit()){
    const fl=gbc.bits(3),sl=gbc.bits(3);
    if(blk&&(fl!==p.cplFastLeak||sl!==p.cplSlowLeak))stages[CPL_CH]=Math.max(stages[CPL_CH]!,2);
    p.cplFastLeak=fl;p.cplSlowLeak=sl;
   }else if(!eac3&&!blk){this.messages.push('new coupling leak info must be present in block 0');return -1;}
   this.firstCplLeak=0;
  }
  if(this.dbaSyntax&&gbc.bit()){
   for(let ch=first;ch<=fbw;ch++){
    this.dbaMode[ch]=gbc.bits(2);
    if(this.dbaMode[ch]===DBA_RESERVED){this.messages.push('delta bit allocation strategy reserved');return -1;}
    stages[ch]=Math.max(stages[ch]!,2);
   }
   for(let ch=first;ch<=fbw;ch++)if(this.dbaMode[ch]===DBA_NEW){
    this.dbaNsegs[ch]=gbc.bits(3)+1;
    for(let seg=0;seg<this.dbaNsegs[ch]!;seg++){this.dbaOffsets[ch]![seg]=gbc.bits(5);this.dbaLengths[ch]![seg]=gbc.bits(4);this.dbaValues[ch]![seg]=gbc.bits(3);}
    stages[ch]=Math.max(stages[ch]!,2);
   }
  }else if(blk===0)for(let ch=0;ch<=this.channels;ch++)this.dbaMode[ch]=DBA_NONE;
  for(let ch=first;ch<=this.channels;ch++){
   if(stages[ch]!>2)calcPsd(this.dexps[ch]!,this.startFreq[ch]!,this.endFreq[ch]!,this.psd[ch]!,this.bandPsd[ch]!);
   if(stages[ch]!>1&&calcMask(p,this.bandPsd[ch]!,this.startFreq[ch]!,this.endFreq[ch]!,this.fastGain[ch]!,ch===this.lfeCh,this.dbaMode[ch]!,this.dbaNsegs[ch]!,this.dbaOffsets[ch]!,this.dbaLengths[ch]!,this.dbaValues[ch]!,this.mask[ch]!)){this.messages.push('error in bit allocation');return -1;}
   if(stages[ch]!>0)calcBap(this.mask[ch]!,this.psd[ch]!,this.startFreq[ch]!,this.endFreq[ch]!,this.snrOffset[ch]!,p.floor,this.baps[ch]!,this.channelUsesAht[ch]?hebapTab:bapTab);
  }
  if(this.skipSyntax&&gbc.bit()){const skipl=gbc.bits(9);gbc.skipLong(8*skipl);}
  this.decodeTransformCoeffs(blk);
  if(this.channelMode===AC3_CHMODE_STEREO)this.doRematrixing();
  for(let ch=1;ch<=this.channels;ch++){
   const audioChannel=this.channelMode===AC3_CHMODE_DUALMONO&&ch<=2?2-ch:0;
   // gain *= 1.0 / 4194304.0f: an exact power-of-two scaling of the binary32 gain.
   const gain=F(this.dynamicRange[audioChannel]!*(1/4194304)),src=this.fixedCoeffs[ch]!,dst=this.transformCoeffs[ch]!;
   for(let k=0;k<256;k++)dst[k]=F(src[k]!)*gain;
  }
  if(this.spxInUse)applySpectralExtension({fbwChannels:fbw,dstStartFreq:this.spxDstStartFreq,srcStartFreq:this.spxSrcStartFreq,numBands:this.numSpxBands,bandSizes:this.spxBandSizes,
   channelUsesSpx:this.channelUsesSpx,attenCode:this.spxAttenCode,noiseBlend:this.spxNoiseBlend,signalBlend:this.spxSignalBlend,transformCoeffs:this.transformCoeffs,dith:this.dith});
  if(differentTransforms){
   if(this.downmixed){this.downmixed=0;this.upmixDelay();}
   this.doImdct(this.channels,outptr);
  }else this.doImdct(this.outChannels,outptr);
  return 0;
 }
 /** ac3_decode_frame for one packet. Throws only for unsupported streams. */
 decode(packet:Uint8Array):Ac3DecodeResult{
  this.messages=[];this.superframeSize=0;
  const full=packet.length;let bufSize=full;
  const at=findAc3Syncword(packet,0,full);
  if(at<0)return {frame:null,consumed:full,error:'invalid-data',messages:[]};
  if(at>10)return {frame:null,consumed:at,error:'invalid-data',messages:[]};
  bufSize-=at;
  const copy=Math.min(bufSize,AC3_FRAME_BUFFER_SIZE);
  if(bufSize>=2&&packet[at]===0x77&&packet[at+1]===0x0b){
   const count=copy>>1;for(let k=0;k<count;k++){this.input[2*k]=packet[at+2*k+1]!;this.input[2*k+1]=packet[at+2*k]!;}
  }else this.input.set(packet.subarray(at,at+copy));
  this.gbc.reset(this.input,0,bufSize);
  const hdr=this.parseFrameHeader();
  let err:string|number=0;
  if(typeof hdr==='string'){
   switch(hdr){
    case 'sync':this.messages.push('frame sync error');return {frame:null,consumed:full,error:'invalid-data',messages:this.messages};
    case 'eac3':return {frame:null,consumed:full,error:'unsupported-eac3',messages:['E-AC-3 (bsid '+this.bitstreamId+') frames under the raw ac3 demuxer are not implemented; the eac3 demuxer (-f eac3) decodes them']};
    case 'bsid':this.messages.push('invalid bitstream id');break;
    case 'sample-rate':this.messages.push('invalid sample rate');break;
    case 'frame-size':this.messages.push('invalid frame size');break;
    case 'frame-type':this.messages.push('invalid frame type');break;
    case 'channel-map':this.messages.push('invalid channel map');return {frame:null,consumed:full,error:'invalid-data',messages:this.messages};
    // AVERROR_PATCHWELCOME (reduced E-AC-3 sample rates): no frame and no concealment.
    case 'patch-welcome':return {frame:null,consumed:full,error:'patch-welcome',messages:this.messages};
   }
   err=hdr;
  }else if(this.frameSize>bufSize){this.messages.push('incomplete frame');err='frame-size';}
  // s->frame_type may be left over from the previous frame when this header failed, as in Native.
  if(this.frameType===EAC3_FRAME_TYPE_DEPENDENT){
   this.messages.push('Ignoring dependent frame without independent frame.');
   return {frame:null,consumed:Math.min(full,this.frameSize),error:'no-frame',messages:this.messages};
  }
  if(!err||(this.channels&&this.outChannels!==this.channels)){
   this.outChannels=this.channels;this.outputMode=this.channelMode|(this.lfeOn?AC3_OUTPUT_LFEON:0);
  }else if(!this.channels){this.messages.push('unable to determine channel mode');return {frame:null,consumed:full,error:'invalid-data',messages:this.messages};}
  const channelLayout=channelLayoutTab[this.outputMode&~AC3_OUTPUT_LFEON]!|(this.outputMode&AC3_OUTPUT_LFEON?AV_CH_LOW_FREQUENCY:0);
  const map=decChannelMap[this.outputMode&~AC3_OUTPUT_LFEON]![this.lfeOn]!;
  // outptr[decoder channel] -> output_buffer[layout channel]; unmapped channels use s->output scratch.
  const outptr=Array.from({length:AC3_MAX_CHANNELS},(_,ch)=>({buf:this.lastBlock[ch]!,at:0}));
  for(let ch=0;ch<this.channels;ch++)if(ch<this.outChannels)outptr[map[ch]!]={buf:this.outputBuffer[ch]!,at:0};
  let output=Array.from({length:AC3_MAX_CHANNELS},(_,ch)=>({buf:this.lastBlock[ch]!,at:0}));
  for(let blk=0;blk<this.numBlocks;blk++){
   if(!err&&this.decodeAudioBlock(blk,outptr)){this.messages.push('error decoding the audio block');err=1;}
   if(err)for(let ch=0;ch<this.outChannels;ch++){const from=output[ch]!;this.outputBuffer[ch]!.set(from.buf.slice(from.at,from.at+AC3_BLOCK_SIZE),AC3_BLOCK_SIZE*blk);}
   const next=output.slice();
   for(let ch=0;ch<this.outChannels;ch++){const o=outptr[map[ch]!]!;next[ch]={buf:o.buf,at:o.at};}
   output=next;
   for(let ch=0;ch<this.outChannels;ch++)if(!ch||map[ch])outptr[map[ch]!]={buf:outptr[map[ch]!]!.buf,at:outptr[map[ch]!]!.at+AC3_BLOCK_SIZE};
  }
  for(let ch=0;ch<this.outChannels;ch++){const from=output[ch]!;this.lastBlock[ch]!.set(from.buf.slice(from.at,from.at+AC3_BLOCK_SIZE));}
  let skip=0;
  if(bufSize>this.frameSize){
   if(bufSize-this.frameSize<=16)skip=bufSize-this.frameSize;
   else{
    const next=new BitReader(this.input,this.frameSize,bufSize-this.frameSize),h=parseAc3Header(next);
    if(typeof h==='string')return {frame:null,consumed:full,error:'invalid-data',messages:this.messages};
    if(h.frameType===EAC3_FRAME_TYPE_DEPENDENT){
     if(!this.allowEac3)return {frame:null,consumed:full,error:'unsupported-eac3',messages:['E-AC-3 dependent frames under the raw ac3 demuxer are not implemented']};
     if(h.numBlocks!==this.numBlocks||this.sampleRate!==h.sampleRate)this.messages.push('Ignoring non-compatible dependent frame.');
     else return {frame:null,consumed:full,error:'unsupported-eac3',messages:['E-AC-3 dependent substreams (channel extensions such as 7.1) are not implemented']};
    }
   }
  }
  if(!err)this.avSampleRate=this.sampleRate;
  if(!this.avSampleRate){this.messages.push('Could not determine the sample rate');return {frame:null,consumed:full,error:'invalid-data',messages:this.messages};}
  const samples=this.numBlocks*AC3_BLOCK_SIZE,planes:Float32Array[]=[];
  for(let ch=0;ch<this.outChannels;ch++)planes.push(this.outputBuffer[ch]!.slice(0,samples));
  const downmix=this.channelMode>AC3_CHMODE_STEREO&&(this.outputMode&~AC3_OUTPUT_LFEON)>AC3_CHMODE_STEREO?{centerMixLevel:this.centerMixLevel,surroundMixLevel:this.surroundMixLevel}:null;
  return {frame:{sampleRate:this.avSampleRate,channels:this.outChannels,channelLayout,bitRate:this.bitRate,planes,samples,concealed:err!==0,consumed:Math.min(full,(this.superframeSize||this.frameSize)+skip),messages:this.messages,downmix,bitstreamId:this.bitstreamId}};
 }
}
