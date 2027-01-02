// SPDX-License-Identifier: LGPL-2.1-or-later
// Baseline H.263 (H.263-1996, no annexes) video encoder for the five standard picture sizes, adapted from the pinned FFmpeg
// 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) sources with the default options of the h263 encoder:
// - libavcodec/ituh263enc.c: h263_encode_picture_header (the H.263v1 branch), h263_encode_mb (I and P macroblocks without
//   dquant, 4MV, AIC or UMV), h263_encode_block (the FLC intra DC and ff_h263_rl_inter with its 7+1+6+8 escape),
//   ff_h263_encode_motion_vector and ff_h263_encode_init (min/max_qcoeff -127/127)
// - libavcodec/rl.h (get_rl_index) and libavcodec/rl.c (ff_rl_init: index_run and max_level)
// - libavcodec/mpegvideo_enc.c: the AV_CODEC_ID_H263 branches of ff_mpv_encode_init (the picture size, 2048x1152 and
//   multiple-of-4 checks, restricted vectors, no flip-flop rounding, the MPEG-1 DC scale) and encode_picture (qscale 3
//   for rate-controlled I pictures), and write_slice_end (flush_put_bits only)
// The Sorenson Spark (FLV1) encoder of the same files is FlvVideoEncoder: libavcodec/flvenc.c
// (ff_flv_encode_picture_header), the flv2_encode_ac_esc escape of h263_encode_block, the AV_CODEC_ID_FLV1 cases of
// ff_h263_encode_init (min/max_qcoeff -1023/1023) and ff_mpv_encode_init (the 65535 size limit, unrestricted vectors
// with padded references, no GOBs). The mpegvideo_enc core (input queue, motion estimation, rate control, DCT, quantizer
// and reconstruction) is the one of ../mpeg4/encoder.ts, selected by its MpegVideoEncoderVariant. Copyright (c) 2000,
// 2001 Fabrice Bellard; (c) 2001 Juan J. Sierralta P; (c) 2002-2004 Michael Niedermayer. See ../../NOTICE-H263-ENCODER
// and ../../NOTICE-FLV-ENCODER.
import {Mpeg4EncoderError,Mpeg4VideoEncoder} from '../mpeg4/encoder.js';
import type {BitWriter,Mpeg4EncoderOptions,Mpeg4Frame,Mpeg4Packet,MpegVideoEncoderVariant,Slice} from '../mpeg4/encoder.js';
import {MAX_MV} from '../mpeg12/motion.js';
import {h263CbpyTab,h263InterMcbpcBits,h263InterMcbpcCode,h263IntraMcbpcBits,h263IntraMcbpcCode,interLevel,interRun,interVlc} from '../mpeg4/tables.js';

export class H263EncoderError extends Error {
 /** exitCode: the ffmpeg exit status of the failure (AVERROR(EINVAL) is 234). */
 constructor(message:string,readonly exitCode=234){super(message);this.name='H263EncoderError';}
}
/** The h263 encoder options: the mpeg4 ones without the MPEG-4 syntax switches (AC prediction, global header, slices). */
export type H263EncoderOptions=Omit<Mpeg4EncoderOptions,'threads'|'acPred'|'globalHeader'|'bitexact'>;
export type H263Frame=Mpeg4Frame;
export type H263Packet=Mpeg4Packet;

const PICT_I=1,PICT_P=2;
/** ff_h263_format[1..5]: the source formats of PTYPE bits 6-8. */
export const H263_FORMATS:readonly (readonly [number,number])[]=[[128,96],[176,144],[352,288],[704,576],[1408,1152]];
/** ff_match_2uint16(ff_h263_format, ...): the PTYPE source format, or 8 when the size is not one of the five. */
export function h263SourceFormat(width:number,height:number):number{
 const index=H263_FORMATS.findIndex(([w,h])=>w===width&&h===height);
 return index<0?8:index+1;
}
/**
 * The ff_mpv_encode_init refusals of the h263 encoder in their order, as the messages avcodec_open2 logs (all EINVAL); null
 * when the size is encodable.
 */
export function h263SizeError(width:number,height:number):string|null{
 if(width>2048||height>1152)return 'H.263 does not support resolutions above 2048x1152';
 if((width&3)||(height&3))return 'width and height must be a multiple of 4';
 if(h263SourceFormat(width,height)===8)return `The specified picture size of ${width}x${height} is not valid for the H.263 codec.\nValid sizes are 128x96, 176x144, 352x288, 704x576, and 1408x1152. Try H.263+.`;
 return null;
}
/** The default fcode_tab of mpegvideo_enc.c (every entry 1): H.263 without UMV always codes f_code 1. */
const defaultFcodeTable=new Uint8Array(2*MAX_MV+1).fill(1);
/** ff_mpeg1_dc_scale_table (ff_mpeg12_dc_scale_table[0]): the intra DC step is 8 at every qscale. */
const mpeg1DcScale=new Uint8Array(32).fill(8);
const h263Variant:MpegVideoEncoderVariant=Object.freeze({codec:'h263',unrestrictedMv:false,flipflopRounding:false,h263Pred:false,fcodeTable:defaultFcodeTable,minQcoeff:-127,maxQcoeff:127,yDcScaleTable:mpeg1DcScale,cDcScaleTable:mpeg1DcScale});
/** AV_CODEC_ID_FLV1: me.unrestricted_mv 1 (frame_end pads the references), the 11-bit escape range -1023..1023. */
const flvVariant:MpegVideoEncoderVariant=Object.freeze({codec:'flv',unrestrictedMv:true,flipflopRounding:false,h263Pred:false,fcodeTable:defaultFcodeTable,minQcoeff:-1023,maxQcoeff:1023,yDcScaleTable:mpeg1DcScale,cDcScaleTable:mpeg1DcScale});
/** The ff_mpv_encode_init size refusal of the flv encoder (EINVAL), or null. */
export function flvSizeError(width:number,height:number):string|null{
 return width>65535||height>65535?'FLV does not support resolutions above 16bit':null;
}

/** ff_h263_rl_inter after ff_rl_init: 102 codes (the last ones from 58); index 102 is the escape (0000011). */
const RL_N=102,RL_LAST=58;
const rlIndexRun=[new Uint8Array(64).fill(RL_N),new Uint8Array(64).fill(RL_N)],rlMaxLevel=[new Uint8Array(64),new Uint8Array(64)];
for(let last=0;last<2;last++){
 for(let i=last?RL_LAST:0;i<(last?RL_N:RL_LAST);i++){
  const run=interRun[i]!,level=interLevel[i]!;
  if(rlIndexRun[last]![run]===RL_N)rlIndexRun[last]![run]=i;
  if(level>rlMaxLevel[last]![run]!)rlMaxLevel[last]![run]=level;
 }
}
/** get_rl_index: the table index of (last, run, |level|), or RL_N (the escape). */
export function h263RlIndex(last:number,run:number,level:number):number{
 if(level>rlMaxLevel[last]![run]!)return RL_N;
 return rlIndexRun[last]![run]!+level-1;
}

/** The baseline H.263 encoder (MPVMainEncContext for AV_CODEC_ID_H263) for one stream; FlvVideoEncoder for AV_CODEC_ID_FLV1. */
export class H263VideoEncoder extends Mpeg4VideoEncoder {
 private readonly sourceFormat:number;
 /** 'flv' selects ff_flv_encode_picture_header and the flv2 escapes. */
 readonly codec:'h263'|'flv';
 constructor(options:H263EncoderOptions,limits:{readonly maxPacketBytes:number},codec:'h263'|'flv'='h263'){
  const {width,height}=options,flv=codec==='flv';
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1)throw new H263EncoderError(`Invalid ${flv?'FLV':'H.263'} video dimensions`);
  if(flv){
   // ff_mpv_encode_init: the 16-bit size limit precedes the qmin/qmax check; FLV1 has no picture size codes to check.
   const sizeError=flvSizeError(width,height);
   if(sizeError)throw new H263EncoderError(sizeError);
   if(options.qmin>options.qmax||options.qmin<=0)throw new H263EncoderError('qmin and or qmax are invalid, they must be 0 < min <= max');
  }else{
   // ff_mpv_encode_init: the size limits precede the qmin/qmax check, the picture size check (the codec switch) follows it.
   const sizeError=h263SizeError(width,height),formatError=h263SourceFormat(width,height)===8&&!(width>2048||height>1152||(width&3)||(height&3));
   if(sizeError&&!formatError)throw new H263EncoderError(sizeError);
   if(options.qmin>options.qmax||options.qmin<=0)throw new H263EncoderError('qmin and or qmax are invalid, they must be 0 < min <= max');
   if(sizeError)throw new H263EncoderError(sizeError);
  }
  // Neither encoder has AV_CODEC_CAP_SLICE_THREADS: one slice context, no GOB headers (rtp_mode stays 0).
  super({...options,threads:1,acPred:false,globalHeader:false,bitexact:true},limits,flv?flvVariant:h263Variant);
  this.codec=codec;
  this.sourceFormat=flv?0:h263SourceFormat(width,height);
 }
 /** Bytes resident in the encoder's picture buffers for one picture. */
 static override pictureBytes(width:number,height:number):number{return Mpeg4VideoEncoder.pictureBytes(width,height);}
 override get extradata():Uint8Array|null{return null;}
 override encode(frame:H263Frame|null,signal?:AbortSignal):H263Packet|null{
  try{return super.encode(frame,signal);}
  catch(error){if(error instanceof Mpeg4EncoderError)throw new H263EncoderError(error.message,error.exitCode);throw error;}
 }
 /** h263_encode_picture_header for H.263v1 (no PLUSPTYPE, UMV, SAC, advanced prediction, PB-frames or CPM). */
 protected override writePictureHeader(pb:BitWriter):void{
  if(this.codec==='flv'){this.writeFlvPictureHeader(pb);return;}
  const timeBase=this.opts.timeBase;
  pb.put(22,0x20);// PSC
  // coded_frame_rate 1800000 over coded_frame_rate_base (1000 + 1) * 60 for H.263v1.
  const tempRef=Number(BigInt(this.pictureNumber)*1800000n*BigInt(timeBase.num)/(60060n*BigInt(timeBase.den)));
  pb.put(8,tempRef&0xff);// TemporalReference (put_sbits)
  pb.put(1,1);// marker
  pb.put(1,0);// H.263 id
  pb.put(1,0);// split screen off
  pb.put(1,0);// camera off
  pb.put(1,0);// freeze picture release off
  pb.put(3,this.sourceFormat);
  pb.put(1,this.pictType===PICT_P?1:0);
  pb.put(1,0);// unrestricted motion vector: off
  pb.put(1,0);// SAC: off
  pb.put(1,0);// advanced prediction (obmc): off
  pb.put(1,0);// only I/P-frames, no PB-frame
  pb.put(5,this.qscale);
  pb.put(1,0);// continuous presence multipoint mode: off
  pb.put(1,0);// no PEI
 }
 /** ff_flv_encode_picture_header: escape format 1 (the 11-bit escapes), the 8-bit temporal reference, the size code. */
 private writeFlvPictureHeader(pb:BitWriter):void{
  const timeBase=this.opts.timeBase,width=this.opts.width,height=this.opts.height;
  pb.put(17,1);
  pb.put(5,1);
  // (int64_t)picture_number * 30 * time_base.num / time_base.den.
  pb.put(8,Number(BigInt(this.pictureNumber)*30n*BigInt(timeBase.num)/BigInt(timeBase.den)&0xffn));
  let format:number;
  if(width===352&&height===288)format=2;
  else if(width===176&&height===144)format=3;
  else if(width===128&&height===96)format=4;
  else if(width===320&&height===240)format=5;
  else if(width===160&&height===120)format=6;
  else if(width<=255&&height<=255)format=0;
  else format=1;
  pb.put(3,format);
  if(format===0){pb.put(8,width);pb.put(8,height);}
  else if(format===1){pb.put(16,width);pb.put(16,height);}
  pb.put(2,this.pictType===PICT_P?1:0);
  pb.put(1,1);// deblocking flag: on
  pb.put(5,this.qscale);
  pb.put(1,0);// no extra information
 }
 /** write_slice_end for H.263: flush_put_bits only. */
 protected override writeSliceEnd(pb:BitWriter):void{pb.align();}
 /** h263_encode_block without AIC or the alternative inter VLC. */
 private writeBlock(pb:BitWriter,n:number,intra:boolean):void{
  const block=this.blocks[n]!,scan=this.permutated;
  let i=0;
  if(intra){
   // 255 and 0 cannot be represented: the DC is clamped (the reconstruction sees the clamped value).
   let level=block[0]!;
   if(level>254){level=254;block[0]=254;}
   else if(level<1){level=1;block[0]=1;}
   pb.put(8,level===128?0xff:level);
   i=1;
  }
  const lastIndex=this.blockLastIndex[n]!;
  let lastNonZero=i-1;
  for(;i<=lastIndex;i++){
   const slevel=block[scan[i]!]!;
   if(!slevel)continue;
   const run=i-lastNonZero-1,last=i===lastIndex?1:0,level=slevel<0?-slevel:slevel;
   const code=h263RlIndex(last,run,level);
   pb.put(interVlc[2*code+1]!,interVlc[2*code]!);
   if(code===RL_N){
    if(this.codec==='flv'){
     // flv2_encode_ac_esc: 0, last, run and a 7-bit level below 64; 1, last, run and an 11-bit level otherwise.
     if(level<64)pb.put(1+1+6+7,(last<<13)|(run<<7)|(slevel&0x7f));
     else pb.put(1+1+6+11,(1<<18)|(last<<17)|(run<<11)|(slevel&0x7ff));
    }else{
     pb.put(1,last);pb.put(6,run);
     if(level<128)pb.put(8,slevel&0xff);
     else{pb.put(8,128);pb.put(5,slevel&0x1f);pb.put(6,(slevel>>5)&0x3f);}
    }
   }else pb.put(1,slevel<0?1:0);
   lastNonZero=i;
  }
 }
 /** h263_encode_mb for an intra macroblock of an I or P picture (no AIC, no dquant). */
 protected override writeIntraMacroblock(slice:Slice,mbX:number,mbY:number):void{
  void mbX;void mbY;
  const pb=slice.pb;
  let cbp=0;
  for(let i=0;i<6;i++)if(this.blockLastIndex[i]!>=1)cbp|=1<<(5-i);
  const cbpc=cbp&3;
  if(this.pictType===PICT_I)pb.put(h263IntraMcbpcBits[cbpc]!,h263IntraMcbpcCode[cbpc]!);
  else{pb.put(1,0);pb.put(h263InterMcbpcBits[cbpc+4]!,h263InterMcbpcCode[cbpc+4]!);}
  const cbpy=cbp>>2;
  pb.put(h263CbpyTab[2*cbpy+1]!,h263CbpyTab[2*cbpy]!);
  for(let n=0;n<6;n++)this.writeBlock(pb,n,true);
 }
 /** h263_encode_mb for an inter macroblock of a P picture (16x16, get_p_cbp without CBP RD). */
 protected override writeInterMacroblock(slice:Slice,mbX:number,motionX:number,motionY:number):void{
  const pb=slice.pb;
  let cbp=0;
  for(let i=0;i<6;i++)if(this.blockLastIndex[i]!>=0)cbp|=1<<(5-i);
  if((cbp|motionX|motionY)===0){pb.put(1,1);return;}// skipped macroblock
  pb.put(1,0);
  const cbpc=cbp&3,cbpy=(cbp>>2)^0xf;
  pb.put(h263InterMcbpcBits[cbpc]!,h263InterMcbpcCode[cbpc]!);
  pb.put(h263CbpyTab[2*cbpy+1]!,h263CbpyTab[2*cbpy]!);
  const [predX,predY]=this.predMotion(slice,mbX);
  this.motionCode(pb,motionX-predX,1);
  this.motionCode(pb,motionY-predY,1);
  for(let n=0;n<6;n++)this.writeBlock(pb,n,false);
 }
}

/** The Sorenson Spark encoder (MPVMainEncContext for AV_CODEC_ID_FLV1, ff_flv_encoder) for one stream. */
export class FlvVideoEncoder extends H263VideoEncoder {
 constructor(options:H263EncoderOptions,limits:{readonly maxPacketBytes:number}){super(options,limits,'flv');}
}
