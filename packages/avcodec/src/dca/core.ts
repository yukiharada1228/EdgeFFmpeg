/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/dca_core.c adaptation: the backward-compatible core substream (primary
 * channels up to 5.0 plus LFE, 32 subbands, Huffman/block/VQ/ADPCM/joint-intensity coding) and its fixed-point
 * (S32P, -flags bitexact) and float (FLTP) filter banks. The core extensions (XCH, XXCH, X96, XBR) and the EXSS are
 * not decoded here: dca_core.c's sync word search is reproduced so callers can refuse streams Native would extend.
 * See ../../NOTICE-DCA and ../../COPYING.LGPLv2.1.
 */
import {DcaBits,dcaVlcs} from './bits.js';
import {adpcmPredict,clip23,lfeFirFixed,lfeFirFloat,mul23,norm,subQmf32Fixed,subQmf32Float,SynthState} from './dsp.js';
import {bitRates,channels as channelCounts,fir32bandsNonperfect,fir32bandsNonperfectFixed,fir32bandsPerfect,fir32bandsPerfectFixed,highFreqVq,jointScaleFactors,lfeFir128,lfeFir64,lfeFir64Fixed,losslessQuant,lossyQuant,quantIndexGroupSize,quantIndexSelNbits,quantLevels,sampleRates,scaleFactorAdj,scaleFactorQuant6,scaleFactorQuant7} from './tables.js';

export const DCA_SYNCWORD_CORE_BE=0x7ffe8001,DCA_SYNCWORD_CORE_LE=0xfe7f0180,DCA_SYNCWORD_CORE_14B_BE=0x1fffe800,DCA_SYNCWORD_CORE_14B_LE=0xff1f00e8;
export const DCA_SYNCWORD_SUBSTREAM=0x64582025,DCA_SYNCWORD_XCH=0x5a5a5a5a,DCA_SYNCWORD_XXCH=0x47004a03,DCA_SYNCWORD_X96=0x1d95f262,DCA_SYNCWORD_REV1AUX=0x9a1105a0;
/** Native error class of a failed call: AVERROR_INVALIDDATA, AVERROR_PATCHWELCOME or AVERROR(EINVAL). */
export type DcaErrorKind='invalid'|'patch-welcome'|'einval';
export class DcaCoreError extends Error {
 constructor(readonly kind:DcaErrorKind,message:string){super(message);}
}
const fail=(kind:DcaErrorKind,message:string):never=>{throw new DcaCoreError(kind,message);};
const SPEAKER_C=0,SPEAKER_L=1,SPEAKER_R=2,SPEAKER_LS=3,SPEAKER_RS=4,SPEAKER_LFE1=5,SPEAKER_CS=6;
const MASK_C=1,MASK_L=2,MASK_R=4,MASK_LS=8,MASK_RS=16,MASK_LFE1=32,MASK_CS=64;
const AMODE_MONO=0,AMODE_STEREO_SUMDIFF=3,AMODE_2F2R=8;
const PRM_CH_TO_SPKR:readonly (readonly number[])[]=[
 [SPEAKER_C],[SPEAKER_L,SPEAKER_R],[SPEAKER_L,SPEAKER_R],[SPEAKER_L,SPEAKER_R],[SPEAKER_L,SPEAKER_R],
 [SPEAKER_C,SPEAKER_L,SPEAKER_R],[SPEAKER_L,SPEAKER_R,SPEAKER_CS],[SPEAKER_C,SPEAKER_L,SPEAKER_R,SPEAKER_CS],
 [SPEAKER_L,SPEAKER_R,SPEAKER_LS,SPEAKER_RS],[SPEAKER_C,SPEAKER_L,SPEAKER_R,SPEAKER_LS,SPEAKER_RS],
];
const AUDIO_MODE_CH_MASK=[MASK_C,MASK_L|MASK_R,MASK_L|MASK_R,MASK_L|MASK_R,MASK_L|MASK_R,MASK_C|MASK_L|MASK_R,MASK_L|MASK_R|MASK_CS,MASK_C|MASK_L|MASK_R|MASK_CS,MASK_L|MASK_R|MASK_LS|MASK_RS,MASK_C|MASK_L|MASK_R|MASK_LS|MASK_RS];
const BLOCK_CODE_NBITS=[7,10,12,13,15,17,19];
/** ff_dca_bits_per_sample */
const BITS_PER_SAMPLE=[16,16,20,20,0,24,24,0];
const DCA_CHANNELS=7,DCA_SUBBANDS=32,DCA_ABITS_MAX=26,DCA_LFE_HISTORY=8,FILTER_MODE_FIXED=2;
/** DCACoreFrameHeader as ff_dca_parse_core_frame_header reads it. */
export interface DcaCoreHeader {
 normalFrame:number;deficitSamples:number;crcPresent:number;npcmblocks:number;frameSize:number;audioMode:number;srCode:number;brCode:number;
 drcPresent:number;tsPresent:number;auxPresent:number;hdcdMaster:number;extAudioType:number;extAudioPresent:number;syncSsf:number;lfePresent:number;
 predictorHistory:number;filterPerfect:number;encoderRev:number;copyHist:number;pcmrCode:number;sumdiffFront:number;sumdiffSurround:number;dnCode:number;
}
/** DCAParseError codes. */
export type DcaHeaderError='sync-word'|'deficit-samples'|'pcm-blocks'|'frame-size'|'amode'|'sample-rate'|'reserved-bit'|'lfe-flag'|'pcm-res';
/** ff_dca_parse_core_frame_header: the header fields read so far and the first error, if any. */
export function parseDcaCoreHeader(gb:DcaBits):{header:DcaCoreHeader;error:DcaHeaderError|null}{
 const h={} as DcaCoreHeader;
 const done=(error:DcaHeaderError|null)=>({header:h,error});
 if(gb.read(32)!==DCA_SYNCWORD_CORE_BE)return done('sync-word');
 h.normalFrame=gb.read1();h.deficitSamples=gb.read(5)+1;
 if(h.deficitSamples!==32)return done('deficit-samples');
 h.crcPresent=gb.read1();h.npcmblocks=gb.read(7)+1;
 if(h.npcmblocks&7)return done('pcm-blocks');
 h.frameSize=gb.read(14)+1;
 if(h.frameSize<96)return done('frame-size');
 h.audioMode=gb.read(6);
 if(h.audioMode>=10)return done('amode');
 h.srCode=gb.read(4);
 if(!sampleRates[h.srCode])return done('sample-rate');
 h.brCode=gb.read(5);
 if(gb.read1())return done('reserved-bit');
 h.drcPresent=gb.read1();h.tsPresent=gb.read1();h.auxPresent=gb.read1();h.hdcdMaster=gb.read1();
 h.extAudioType=gb.read(3);h.extAudioPresent=gb.read1();h.syncSsf=gb.read1();h.lfePresent=gb.read(2);
 if(h.lfePresent===3)return done('lfe-flag');
 h.predictorHistory=gb.read1();
 if(h.crcPresent)gb.skip(16);
 h.filterPerfect=gb.read1();h.encoderRev=gb.read(4);h.copyHist=gb.read(2);h.pcmrCode=gb.read(3);
 if(!BITS_PER_SAMPLE[h.pcmrCode])return done('pcm-res');
 h.sumdiffFront=gb.read1();h.sumdiffSurround=gb.read1();h.dnCode=gb.read(4);
 return done(null);
}
/** avpriv_dca_convert_bitstream: src in one of the four core representations (or EXSS) to big-endian 16-bit words.
 * Returns the output size, or -1 (AVERROR_INVALIDDATA) for any other marker. */
export function dcaConvertBitstream(src:Uint8Array,srcAt:number,srcSize:number,dst:Uint8Array,maxSize:number):number{
 if(srcSize>>>0>maxSize>>>0)srcSize=maxSize;
 const at=(i:number)=>{const p=srcAt+i;return p<src.length?src[p]!:0;};
 const mrk=((at(0)<<24)|(at(1)<<16)|(at(2)<<8)|at(3))>>>0;
 switch(mrk){
  case DCA_SYNCWORD_CORE_BE:case DCA_SYNCWORD_SUBSTREAM:
   for(let i=0;i<srcSize;i++)dst[i]=at(i);
   return srcSize;
  case DCA_SYNCWORD_CORE_LE:
   for(let i=0;i<(srcSize+1)>>1;i++){dst[2*i]=at(2*i+1);dst[2*i+1]=at(2*i);}
   return srcSize;
  case DCA_SYNCWORD_CORE_14B_BE:case DCA_SYNCWORD_CORE_14B_LE:{
   // init_put_bits(dst, max_size) + put_bits(14) per word + flush_put_bits.
   let acc=0,nbits=0,out=0;const le=mrk===DCA_SYNCWORD_CORE_14B_LE;
   for(let i=0;i<(srcSize+1)>>1;i++){
    const word=(le?at(2*i)|(at(2*i+1)<<8):(at(2*i)<<8)|at(2*i+1))&0x3fff;
    acc=(acc*16384+word)%2**32;nbits+=14;
    while(nbits>=8){if(out<maxSize)dst[out]=Math.floor(acc/2**(nbits-8))&255;out++;nbits-=8;acc%=2**nbits;}
   }
   if(nbits){if(out<maxSize)dst[out]=(acc<<(8-nbits))&255;out++;}
   return Math.min(out,maxSize);
  }
  default:return -1;
 }
}
/** The output of one filtered core frame: planar samples in Native channel order. */
export interface DcaCoreFrame {
 readonly sampleRate:number;readonly samples:number;readonly channelMask:number;
 /** FLTP planes (float path) or null. */readonly float:Float32Array[]|null;
 /** S32P planes (-flags bitexact) or null. */readonly fixed:Int32Array[]|null;
 readonly bitRate:number;
}
/** Index of the core extension Native would decode (parse_optional_info found its sync word), or null. */
export type DcaCoreExtension='xch'|'x96'|'xxch';
/** DCACoreDecoder: parse a core frame, then filter it. */
export class DcaCore {
 readonly coreOnly:boolean;
 crcPresent=0;npcmblocks=0;frameSize=0;audioMode=0;sampleRate=0;bitRate=0;drcPresent=0;tsPresent=0;auxPresent=0;extAudioType=0;extAudioPresent=0;
 syncSsf=0;lfePresent=0;predictorHistory=0;filterPerfect=0;sourcePcmRes=0;esFormat=0;sumdiffFront=0;sumdiffSurround=0;
 nsubframes=0;nchannels=0;chMask=0;
 readonly nsubbands=new Int8Array(DCA_CHANNELS);readonly subbandVqStart=new Int8Array(DCA_CHANNELS);readonly jointIntensityIndex=new Int8Array(DCA_CHANNELS);
 readonly transitionModeSel=new Int8Array(DCA_CHANNELS);readonly scaleFactorSel=new Int8Array(DCA_CHANNELS);readonly bitAllocationSel=new Int8Array(DCA_CHANNELS);
 readonly quantIndexSel=new Int8Array(DCA_CHANNELS*10);readonly scaleFactorAdjust=new Int32Array(DCA_CHANNELS*10);
 readonly nsubsubframes=new Int8Array(16);readonly predictionMode=new Int8Array(DCA_CHANNELS*64);readonly predictionVqIndex=new Int16Array(DCA_CHANNELS*64);
 readonly bitAllocation=new Int8Array(DCA_CHANNELS*64);readonly transitionMode=new Int8Array(16*DCA_CHANNELS*DCA_SUBBANDS);
 readonly scaleFactors=new Int32Array(DCA_CHANNELS*DCA_SUBBANDS*2);readonly jointScaleSel=new Int8Array(DCA_CHANNELS);readonly jointScaleFactors=new Int32Array(DCA_CHANNELS*64);
 primDmixEmbedded=0;
 xchPos=0;xxchPos=0;x96Pos=0;
 /** subband_size (bytes, as av_fast_mallocz grows it), the buffer and its layout. */
 private subbandSize=0;private buffer=new Int32Array(0);private stride=0;private lfeAt=0;
 private readonly dsp=Array.from({length:DCA_CHANNELS},()=>new SynthState());
 private filterMode=0;
 private gb=new DcaBits(new Uint8Array(0));
 constructor(options:{coreOnly:boolean}){this.coreOnly=options.coreOnly;}
 private get vlc(){return dcaVlcs();}
 private base(ch:number,band:number){return (ch*DCA_SUBBANDS+band)*this.stride+4;}
 private parseFrameHeader(){
  const {header:h,error}=parseDcaCoreHeader(this.gb);
  switch(error){
   case null:break;
   case 'deficit-samples':fail(h.normalFrame?'invalid':'patch-welcome','Deficit samples are not supported');break;
   case 'pcm-blocks':fail(h.npcmblocks<6||h.normalFrame?'invalid':'patch-welcome',`Unsupported number of PCM sample blocks (${h.npcmblocks})`);break;
   case 'frame-size':fail('invalid',`Invalid core frame size (${h.frameSize} bytes)`);break;
   case 'amode':fail('patch-welcome',`Unsupported audio channel arrangement (${h.audioMode})`);break;
   case 'sample-rate':fail('invalid','Invalid core audio sampling frequency');break;
   case 'reserved-bit':fail('invalid','Reserved bit set');break;
   case 'lfe-flag':fail('invalid','Invalid low frequency effects flag');break;
   case 'pcm-res':fail('invalid','Invalid source PCM resolution');break;
   default:fail('invalid','Unknown core frame header error');
  }
  this.crcPresent=h.crcPresent;this.npcmblocks=h.npcmblocks;this.frameSize=h.frameSize;this.audioMode=h.audioMode;
  this.sampleRate=sampleRates[h.srCode]!;this.bitRate=bitRates[h.brCode]!;this.drcPresent=h.drcPresent;this.tsPresent=h.tsPresent;
  this.auxPresent=h.auxPresent;this.extAudioType=h.extAudioType;this.extAudioPresent=h.extAudioPresent;this.syncSsf=h.syncSsf;
  this.lfePresent=h.lfePresent;this.predictorHistory=h.predictorHistory;this.filterPerfect=h.filterPerfect;
  this.sourcePcmRes=BITS_PER_SAMPLE[h.pcmrCode]!;this.esFormat=h.pcmrCode&1;this.sumdiffFront=h.sumdiffFront;this.sumdiffSurround=h.sumdiffSurround;
 }
 /** parse_coding_header(HEADER_CORE, 0). */
 private parseCodingHeader(){
  const gb=this.gb;
  if(gb.left()<0)fail('invalid','Invalid data found when processing input');
  this.nsubframes=gb.read(4)+1;
  this.nchannels=gb.read(3)+1;
  if(this.nchannels!==channelCounts[this.audioMode])fail('invalid',`Invalid number of primary audio channels (${this.nchannels}) for audio channel arrangement (${this.audioMode})`);
  this.chMask=AUDIO_MODE_CH_MASK[this.audioMode]!;
  if(this.lfePresent)this.chMask|=MASK_LFE1;
  const n=this.nchannels;
  for(let ch=0;ch<n;ch++){this.nsubbands[ch]=gb.read(5)+2;if(this.nsubbands[ch]!>DCA_SUBBANDS)fail('invalid','Invalid subband activity count');}
  for(let ch=0;ch<n;ch++)this.subbandVqStart[ch]=gb.read(5)+1;
  for(let ch=0;ch<n;ch++){const v=gb.read(3);if(v>n)fail('invalid','Invalid joint intensity coding index');this.jointIntensityIndex[ch]=v;}
  for(let ch=0;ch<n;ch++)this.transitionModeSel[ch]=gb.read(2);
  for(let ch=0;ch<n;ch++){this.scaleFactorSel[ch]=gb.read(3);if(this.scaleFactorSel[ch]===7)fail('invalid','Invalid scale factor code book');}
  for(let ch=0;ch<n;ch++){this.bitAllocationSel[ch]=gb.read(3);if(this.bitAllocationSel[ch]===7)fail('invalid','Invalid bit allocation quantizer select');}
  for(let k=0;k<10;k++)for(let ch=0;ch<n;ch++)this.quantIndexSel[ch*10+k]=gb.read(quantIndexSelNbits[k]!);
  for(let k=0;k<10;k++)for(let ch=0;ch<n;ch++)if(this.quantIndexSel[ch*10+k]!<quantIndexGroupSize[k]!)this.scaleFactorAdjust[ch*10+k]=scaleFactorAdj[gb.read(2)]!;
  if(this.crcPresent)gb.skip(16);
 }
 private parseScale(index:{v:number},sel:number):number{
  const table=sel>5?scaleFactorQuant7:scaleFactorQuant6;
  if(sel<5)index.v+=this.vlc.scaleFactor[sel]!.decode(this.gb,2);else index.v=this.gb.read(sel+1);
  if(index.v>>>0>=table.length)fail('invalid','Invalid scale factor index');
  return table[index.v]!;
 }
 private parseJointScale(sel:number):number{
  let index=sel<5?this.vlc.scaleFactor[sel]!.decode(this.gb,2):this.gb.read(sel+1);
  index+=64;
  if(index>>>0>=jointScaleFactors.length)fail('invalid','Invalid joint scale factor index');
  return jointScaleFactors[index]!;
 }
 private parseSubframeHeader(sf:number){
  const gb=this.gb,n=this.nchannels;
  if(gb.left()<0)fail('invalid','Invalid data found when processing input');
  this.nsubsubframes[sf]=gb.read(2)+1;gb.skip(3);
  for(let ch=0;ch<n;ch++)for(let band=0;band<this.nsubbands[ch]!;band++)this.predictionMode[ch*64+band]=gb.read1();
  for(let ch=0;ch<n;ch++)for(let band=0;band<this.nsubbands[ch]!;band++)if(this.predictionMode[ch*64+band])this.predictionVqIndex[ch*64+band]=gb.read(12);
  for(let ch=0;ch<n;ch++){
   const sel=this.bitAllocationSel[ch]!;
   for(let band=0;band<this.subbandVqStart[ch]!;band++){
    const abits=sel<5?this.vlc.bitAllocation[sel]!.decode(gb,2):gb.read(sel-1);
    if(abits>DCA_ABITS_MAX)fail('invalid','Invalid bit allocation index');
    // A VLC miss (-1) would index Native's tables out of bounds; refuse it as invalid data.
    if(abits<0)fail('invalid','Invalid bit allocation code');
    this.bitAllocation[ch*64+band]=abits;
   }
  }
  for(let ch=0;ch<n;ch++){
   const tm=(sf*DCA_CHANNELS+ch)*DCA_SUBBANDS;this.transitionMode.fill(0,tm,tm+DCA_SUBBANDS);
   if(this.nsubsubframes[sf]!>1){
    const sel=this.transitionModeSel[ch]!;
    for(let band=0;band<this.subbandVqStart[ch]!;band++)if(this.bitAllocation[ch*64+band])this.transitionMode[tm+band]=this.vlc.transitionMode[sel]!.decode(gb,1);
   }
  }
  for(let ch=0;ch<n;ch++){
   const sel=this.scaleFactorSel[ch]!,index={v:0},tm=(sf*DCA_CHANNELS+ch)*DCA_SUBBANDS;
   for(let band=0;band<this.subbandVqStart[ch]!;band++){
    const sfAt=(ch*DCA_SUBBANDS+band)*2;
    if(this.bitAllocation[ch*64+band]){
     this.scaleFactors[sfAt]=this.parseScale(index,sel);
     if(this.transitionMode[tm+band])this.scaleFactors[sfAt+1]=this.parseScale(index,sel);
    }else this.scaleFactors[sfAt]=0;
   }
   for(let band=this.subbandVqStart[ch]!;band<this.nsubbands[ch]!;band++)this.scaleFactors[(ch*DCA_SUBBANDS+band)*2]=this.parseScale(index,sel);
  }
  for(let ch=0;ch<n;ch++)if(this.jointIntensityIndex[ch]){this.jointScaleSel[ch]=gb.read(3);if(this.jointScaleSel[ch]===7)fail('invalid','Invalid joint scale factor code book');}
  for(let ch=0;ch<n;ch++){
   const src=this.jointIntensityIndex[ch]!-1;
   if(src>=0){const sel=this.jointScaleSel[ch]!;for(let band=this.nsubbands[ch]!;band<this.nsubbands[src]!;band++)this.jointScaleFactors[ch*64+band]=this.parseJointScale(sel);}
  }
  if(this.drcPresent)gb.skip(8);
  if(this.crcPresent)gb.skip(16);
 }
 /** extract_audio: returns 1 for Huffman codes (scale adjusted), else 0. */
 private extractAudio(audio:Int32Array,abits:number,ch:number):number{
  const gb=this.gb;
  if(abits===0){audio.fill(0);return 0;}
  if(abits<=10){
   const sel=this.quantIndexSel[ch*10+abits-1]!;
   if(sel<quantIndexGroupSize[abits-1]!){
    const vlc=this.vlc.quantIndex[abits-1]![sel]!;
    for(let i=0;i<8;i++)audio[i]=vlc.decode(gb,2);
    return 1;
   }
   if(abits<=7){
    const nbits=BLOCK_CODE_NBITS[abits-1]!;
    let code1=gb.read(nbits),code2=gb.read(nbits);const levels=quantLevels[abits]!,offset=(levels-1)>>1;
    for(let i=0;i<4;i++){const div=Math.floor(code1/levels);audio[i]=code1-div*levels-offset;code1=div;}
    for(let i=4;i<8;i++){const div=Math.floor(code2/levels);audio[i]=code2-div*levels-offset;code2=div;}
    if(code1|code2)fail('invalid','Failed to decode block code(s)');
    return 0;
   }
  }
  for(let i=0;i<8;i++)audio[i]=gb.readSigned(abits-3);
  return 0;
 }
 private parseSubframeAudio(sf:number,pos:{sub:number;lfe:number}){
  const gb=this.gb,n=this.nchannels,nsamples=this.nsubsubframes[sf]!*8,audio=new Int32Array(16),buf=this.buffer;
  if(pos.sub+nsamples>this.npcmblocks)fail('invalid','Subband sample buffer overflow');
  if(gb.left()<0)fail('invalid','Invalid data found when processing input');
  for(let ch=0;ch<n;ch++){
   const start=this.subbandVqStart[ch]!,end=this.nsubbands[ch]!,vq:number[]=[];
   for(let band=start;band<end;band++)vq[band]=gb.read(10);
   // decode_hf_c
   for(let band=start;band<end;band++){
    const coeff=vq[band]!*32,scale=this.scaleFactors[(ch*DCA_SUBBANDS+band)*2]!,at=this.base(ch,band)+pos.sub;
    for(let j=0;j<nsamples;j++)buf[at+j]=clip23((highFreqVq[coeff+j]!*scale+8)>>4);
   }
  }
  if(this.lfePresent){
   const nlfe=2*this.lfePresent*this.nsubsubframes[sf]!;
   for(let i=0;i<nlfe;i++)audio[i]=gb.readSigned(8);
   const index=gb.read(8);
   if(index>=scaleFactorQuant7.length)fail('invalid','Invalid LFE scale factor index');
   const scale=mul23(4697620,scaleFactorQuant7[index]!);
   for(let i=0;i<nlfe;i++)buf[this.lfeAt+pos.lfe+i]=clip23((audio[i]!*scale)>>4);
   pos.lfe+=nlfe;
  }
  const sub=audio.subarray(0,8);
  let ofs=pos.sub;
  for(let ssf=0;ssf<this.nsubsubframes[sf]!;ssf++){
   for(let ch=0;ch<n;ch++){
    if(gb.left()<0)fail('invalid','Invalid data found when processing input');
    for(let band=0;band<this.subbandVqStart[ch]!;band++){
     const abits=this.bitAllocation[ch*64+band]!,huffman=this.extractAudio(sub,abits,ch);
     const stepSize=this.bitRate===3?losslessQuant[abits]!:lossyQuant[abits]!;
     const trans=this.transitionMode[(sf*DCA_CHANNELS+ch)*DCA_SUBBANDS+band]!,sfAt=(ch*DCA_SUBBANDS+band)*2;
     let scale=trans===0||ssf<trans?this.scaleFactors[sfAt]!:this.scaleFactors[sfAt+1]!;
     if(huffman>0)scale=clip23(Math.floor(this.scaleFactorAdjust[ch*10+abits-1]!*scale/4194304));
     // ff_dca_core_dequantize(residual 0)
     let stepScale=stepSize*scale,shift=0;
     if(stepScale>8388608){shift=31-Math.clz32(Math.floor(stepScale/8388608))+1;stepScale=Math.floor(stepScale/2**shift);}
     const at=this.base(ch,band)+ofs;
     for(let i=0;i<8;i++)buf[at+i]=clip23(norm(sub[i]!*stepScale,22-shift));
    }
   }
   if((ssf===this.nsubsubframes[sf]!-1||this.syncSsf)&&gb.read(16)!==0xffff)fail('invalid','DSYNC check failed');
   ofs+=8;
  }
  // inverse_adpcm
  for(let ch=0;ch<n;ch++)for(let band=0;band<this.nsubbands[ch]!;band++){
   if(!this.predictionMode[ch*64+band])continue;
   const id=this.predictionVqIndex[ch*64+band]!,at=this.base(ch,band)+pos.sub;
   for(let j=0;j<nsamples;j++)buf[at+j]=clip23(buf[at+j]!+adpcmPredict(id,buf,at+j));
  }
  // decode_joint_c
  for(let ch=0;ch<n;ch++){
   const src=this.jointIntensityIndex[ch]!-1;if(src<0)continue;
   for(let band=this.nsubbands[ch]!;band<this.nsubbands[src]!;band++){
    const scale=this.jointScaleFactors[ch*64+band]!,dst=this.base(ch,band)+pos.sub,from=this.base(src,band)+pos.sub;
    for(let j=0;j<nsamples;j++)buf[dst+j]=clip23(norm(buf[from+j]!*scale,17));
   }
  }
  pos.sub=ofs;
 }
 /** alloc_sample_buffer with av_fast_mallocz growth; the layout is recomputed only when the buffer is reallocated. */
 private allocSampleBuffer(){
  const nchsamples=4+this.npcmblocks,nframesamples=nchsamples*DCA_CHANNELS*DCA_SUBBANDS,nlfesamples=DCA_LFE_HISTORY+this.npcmblocks/2;
  let minSize=(nframesamples+nlfesamples)*4;
  if(minSize>this.subbandSize){
   minSize=Math.max(minSize+Math.floor(minSize/16)+32,minSize);
   this.buffer=new Int32Array(Math.ceil(minSize/4));this.subbandSize=minSize;
   this.stride=nchsamples;this.lfeAt=nframesamples;
  }
  if(!this.predictorHistory)this.eraseAdpcmHistory();
 }
 private eraseAdpcmHistory(){for(let ch=0;ch<DCA_CHANNELS;ch++)for(let band=0;band<DCA_SUBBANDS;band++){const at=this.base(ch,band)-4;this.buffer.fill(0,at,at+4);}}
 private parseFrameData(){
  this.parseCodingHeader();
  const pos={sub:0,lfe:DCA_LFE_HISTORY};
  for(let sf=0;sf<this.nsubframes;sf++){this.parseSubframeHeader(sf);this.parseSubframeAudio(sf,pos);}
  for(let ch=0;ch<this.nchannels;ch++){
   let nsub=this.nsubbands[ch]!;
   if(this.jointIntensityIndex[ch])nsub=Math.max(nsub,this.nsubbands[this.jointIntensityIndex[ch]!-1]!);
   let band=0;
   for(;band<nsub;band++){const at=this.base(ch,band)-4;this.buffer.copyWithin(at,at+this.npcmblocks,at+this.npcmblocks+4);}
   for(;band<DCA_SUBBANDS;band++){const at=this.base(ch,band)-4;this.buffer.fill(0,at,at+4+this.npcmblocks);}
  }
 }
 private parseAuxData(){
  const gb=this.gb;
  if(gb.left()<0)return false;
  gb.skip(6);
  gb.skipLong(-gb.count()&31);
  if(gb.read(32)!==DCA_SYNCWORD_REV1AUX)return false;
  if(gb.read1())gb.skipLong(47);
  this.primDmixEmbedded=gb.read1();
  if(this.primDmixEmbedded){
   const type=gb.read(3);
   if(type>=7)return false;
   const m=[1,2,2,3,3,4,4][type]!,nn=channelCounts[this.audioMode]!+(this.lfePresent?1:0);
   for(let i=0;i<m*nn;i++){const code=gb.read(9);if((code&0xff)>=242)return false;}
  }
  gb.skip(-gb.count()&7);
  gb.skip(16);
  // ff_dca_check_crc is a no-op without -err_detect crccheck/careful.
  return true;
 }
 private parseOptionalInfo(){
  const gb=this.gb;
  if(this.tsPresent)gb.skipLong(32);
  const ok=this.auxPresent?this.parseAuxData():false;
  if(!ok)this.primDmixEmbedded=0;
  if(this.extAudioPresent&&!this.coreOnly){
   const data=gb.data,start=gb.start,rb32=(word:number)=>{const p=start+word*4;return (((data[p]??0)<<24)|((data[p+1]??0)<<16)|((data[p+2]??0)<<8)|(data[p+3]??0))>>>0;};
   let syncPos=Math.min(Math.floor(this.frameSize/4),Math.floor(gb.sizeBits/32))-1;
   const lastPos=Math.floor(gb.count()/32);
   let w1=0,w2=0;
   switch(this.extAudioType){
    case 0:
     for(;syncPos>=lastPos;syncPos--,w2=w1){
      w1=rb32(syncPos);
      if(w1===DCA_SYNCWORD_XCH){const size=(w2>>>22)+1,dist=this.frameSize-syncPos*4;if(size>=96&&(size===dist||size-1===dist)&&((w2>>>15)&0x7f)===0x08){this.xchPos=syncPos*32+49;break;}}
     }
     break;
    case 2:
     for(;syncPos>=lastPos;syncPos--,w2=w1){
      w1=rb32(syncPos);
      if(w1===DCA_SYNCWORD_X96){const size=(w2>>>20)+1,dist=this.frameSize-syncPos*4;if(size>=96&&size===dist){this.x96Pos=syncPos*32+44;break;}}
     }
     break;
    case 6:
     for(;syncPos>=lastPos;syncPos--,w2=w1){
      w1=rb32(syncPos);
      if(w1===DCA_SYNCWORD_XXCH){
       const size=(w2>>>26)+1,dist=gb.sizeBits/8-syncPos*4;
       if(size>=11&&size<=dist&&crc16Ccitt(data,start+(syncPos+1)*4,size-4)===0){this.xxchPos=syncPos*32;break;}
      }
     }
     break;
   }
  }
 }
 /** ff_dca_core_parse over data[start, start+size). */
 parse(data:Uint8Array,start:number,size:number){
  this.xchPos=this.xxchPos=this.x96Pos=0;
  this.gb=new DcaBits(data,start,start+size);
  this.parseFrameHeader();
  this.allocSampleBuffer();
  this.parseFrameData();
  this.parseOptionalInfo();
  if(this.frameSize>size)this.frameSize=size;
  // "Read past end of core frame" is only logged without -err_detect explode.
  this.gb.seek(this.frameSize*8);
 }
 /** The core extension parse_optional_info located (Native would decode it), or null. */
 extension():DcaCoreExtension|null{return this.xxchPos?'xxch':this.xchPos?'xch':this.x96Pos?'x96':null;}
 private setFilterMode(mode:number){if(this.filterMode!==mode){for(const state of this.dsp)state.erase();this.filterMode=mode;}}
 private bases(ch:number):number[]{return Array.from({length:DCA_SUBBANDS},(_,band)=>this.base(ch,band));}
 /** ff_dca_core_filter_frame for the primary channel set (no downmix request): fixed (S32P) or float (FLTP). */
 filter(fixed:boolean):DcaCoreFrame{
  const chMask=this.chMask,remap=channelRemap(chMask),nsamples=this.npcmblocks*32,npcm=this.npcmblocks;
  if(fixed){
   const out:Int32Array[]=[];const bySpkr=new Map<number,Int32Array>();
   for(let spkr=0;spkr<32;spkr++)if(chMask&(1<<spkr))bySpkr.set(spkr,new Int32Array(nsamples));
   this.setFilterMode(FILTER_MODE_FIXED);
   const window=this.filterPerfect?fir32bandsPerfectFixed:fir32bandsNonperfectFixed;
   for(let ch=0;ch<this.nchannels;ch++){
    const spkr=PRM_CH_TO_SPKR[this.audioMode]![ch]!;
    subQmf32Fixed(bySpkr.get(spkr)!,0,this.buffer,this.bases(ch),this.dsp[ch]!,window,npcm);
   }
   if(this.lfePresent){
    if(this.lfePresent===1)fail('einval',"Fixed point mode doesn't support LFF=1");
    lfeFirFixed(bySpkr.get(SPEAKER_LFE1)!,0,this.buffer,this.lfeAt+DCA_LFE_HISTORY,lfeFir64Fixed,npcm);
    this.updateLfeHistory(npcm>>1);
   }
   if((this.sumdiffFront&&this.audioMode>AMODE_MONO)||this.audioMode===AMODE_STEREO_SUMDIFF)butterfliesFixed(bySpkr.get(SPEAKER_L)!,bySpkr.get(SPEAKER_R)!);
   if(this.sumdiffSurround&&this.audioMode>=AMODE_2F2R)butterfliesFixed(bySpkr.get(SPEAKER_LS)!,bySpkr.get(SPEAKER_RS)!);
   for(const spkr of remap){const samples=bySpkr.get(spkr)!,plane=new Int32Array(nsamples);for(let n=0;n<nsamples;n++)plane[n]=clip23(samples[n]!)*256;out.push(plane);}
   return {sampleRate:this.sampleRate,samples:nsamples,channelMask:wavMask(chMask),float:null,fixed:out,bitRate:this.bitRate>3?this.bitRate:0};
  }
  const bySpkr=new Map<number,Float32Array>(),out:Float32Array[]=[];
  for(const spkr of remap){const plane=new Float32Array(nsamples);bySpkr.set(spkr,plane);out.push(plane);}
  this.setFilterMode(0);
  const window=this.filterPerfect?fir32bandsPerfect:fir32bandsNonperfect;
  for(let ch=0;ch<this.nchannels;ch++){
   const spkr=PRM_CH_TO_SPKR[this.audioMode]![ch]!;
   subQmf32Float(bySpkr.get(spkr)!,0,this.buffer,this.bases(ch),this.dsp[ch]!,window,npcm,1/131072);
  }
  if(this.lfePresent){
   const dec=this.lfePresent===1?1:0;
   lfeFirFloat(bySpkr.get(SPEAKER_LFE1)!,0,this.buffer,this.lfeAt+DCA_LFE_HISTORY,dec?lfeFir128:lfeFir64,npcm,dec);
   this.updateLfeHistory(npcm>>(dec+1));
  }
  if((this.sumdiffFront&&this.audioMode>AMODE_MONO)||this.audioMode===AMODE_STEREO_SUMDIFF)butterfliesFloat(bySpkr.get(SPEAKER_L)!,bySpkr.get(SPEAKER_R)!);
  if(this.sumdiffSurround&&this.audioMode>=AMODE_2F2R)butterfliesFloat(bySpkr.get(SPEAKER_LS)!,bySpkr.get(SPEAKER_RS)!);
  return {sampleRate:this.sampleRate,samples:nsamples,channelMask:wavMask(chMask),float:out,fixed:null,bitRate:this.bitRate>3?this.bitRate:0};
 }
 private updateLfeHistory(nlfesamples:number){const buf=this.buffer,at=this.lfeAt;for(let n=DCA_LFE_HISTORY-1;n>=0;n--)buf[at+n]=buf[at+nlfesamples+n]!;}
}
function butterfliesFixed(v1:Int32Array,v2:Int32Array){for(let i=0;i<v1.length;i++){const t=(v1[i]!-v2[i]!)|0;v1[i]=(v1[i]!+v2[i]!)|0;v2[i]=t;}}
function butterfliesFloat(v1:Float32Array,v2:Float32Array){for(let i=0;i<v1.length;i++){const t=v1[i]!-v2[i]!;v1[i]=v1[i]!+v2[i]!;v2[i]=t;}}
/** dca2wav_norm for the core speakers (C L R Ls Rs LFE1 Cs). */
const DCA2WAV=[2,0,1,9,10,3,8];
/** The WAV channel mask of a core speaker mask. */
export function wavMask(dcaMask:number):number{let mask=0;for(let ch=0;ch<7;ch++)if(dcaMask&(1<<ch))mask|=1<<DCA2WAV[ch]!;return mask;}
/** ff_dca_set_channel_layout (CHANNEL_ORDER_DEFAULT): the speaker of each output channel, in WAV order. */
export function channelRemap(dcaMask:number):number[]{
 const map:number[]=[];
 for(let wav=0;wav<18;wav++)for(let ch=0;ch<7;ch++)if(dcaMask&(1<<ch)&&DCA2WAV[ch]===wav){map.push(ch);break;}
 return map;
}
let crcTable:Uint16Array|null=null;
/** av_crc(AV_CRC_16_CCITT, 0xffff, data[at, at+length)). */
export function crc16Ccitt(data:Uint8Array,at:number,length:number):number{
 if(!crcTable){
  crcTable=new Uint16Array(256);
  // av_crc_init(le=0, bits=16, poly=0x1021): the table is indexed by the top byte of the CRC.
  for(let i=0;i<256;i++){let c=i<<8;for(let j=0;j<8;j++)c=(c&0x8000?(c<<1)^0x1021:c<<1)&0xffff;crcTable[i]=c;}
 }
 let crc=0xffff;
 for(let i=0;i<length;i++)crc=((crc<<8)&0xffff)^crcTable[((crc>>8)^(data[at+i]??0))&255]!;
 return crc;
}
