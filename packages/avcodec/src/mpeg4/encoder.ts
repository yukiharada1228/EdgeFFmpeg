// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-4 Part 2 (Simple Profile) video encoder for 8-bit 4:2:0 progressive pictures, adapted from the pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8) sources with the default options of the mpeg4 encoder (no B-frames, H.263
// quantizer, no qpel, GMC, 4MV, interlacing or data partitioning):
// - libavcodec/mpeg4videoenc.c: encode_init, mpeg4_encode_visual_object_header, mpeg4_encode_vol_header,
//   mpeg4_encode_gop_header, mpeg4_encode_picture_header, ff_set_mpeg4_time, mpeg4_encode_mb (I and P macroblocks),
//   mpeg4_pred_dc, decide_ac_pred, restore_ac_coeffs, mpeg4_encode_dc, mpeg4_encode_ac_coeffs, ff_mpeg4_stuffing,
//   ff_mpeg4_encode_video_packet_header, init_uni_dc_tab and init_uni_mpeg4_rl_tab
// - libavcodec/ituh263enc.c (init_mv_penalty, ff_h263_encode_motion, ff_h263_mpeg4_reset_dc, ff_h263_aspect_to_info),
//   libavcodec/h263.c (ff_h263_pred_motion, ff_h263_update_motion_val), libavcodec/mpeg4video.c
//   (ff_mpeg4_clean_buffers, ff_mpeg4_get_video_packet_prefix_length) and libavcodec/mpegvideo.c
//   (ff_clean_intra_table_entries, ff_init_block_index)
// - libavcodec/mpegvideo_enc.c: ff_mpv_encode_init (H.263 quant bias, low delay), load_input_picture,
//   set_bframe_chain_length, select_input_picture, frame_start, frame_end (draw_edges of the references for the
//   unrestricted vectors), ff_mpv_encode_picture, encode_picture (flip-flop rounding), estimate_qp, encode_thread
//   (video packets of the slice contexts), encode_mb_internal, mpv_reconstruct_mb, dct_quantize_c and clip_coeffs
// - libavcodec/mpegvideo_motion.c (mpeg_motion_internal for FMT_H263) and the H.263 dequantizers of
//   libavcodec/mpegvideo_unquantize.c (whose AArch64 NEON versions give the same int16 results)
// Copyright (c) 2000-2010 Fabrice Bellard, Michael Niedermayer. See ../../NOTICE-MPEG4-ENCODER.
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {fdctNeon,jpegFdctIslow8} from '../mjpeg-fdct.js';
import {mjpegIdctPermutation,simpleIdctAddC,simpleIdctAddNeon,simpleIdctPutC,simpleIdctPutNeon} from '../mjpeg-idct.js';
import {zigzagDirect} from '../mjpeg-tables.js';
import {diffPixels,drawEdgesBottomRight,emulatedEdge,getPixels,putPixels,putPixelsNoRnd,sad} from '../mpeg12/dsp.js';
import {bestFcode,CANDIDATE_MB_TYPE_INTER,CANDIDATE_MB_TYPE_INTRA,fixLongMvs,MAX_DMV,MAX_FCODE,MAX_MV,MotionEstimator,mvIndex} from '../mpeg12/motion.js';
import type {MotionShared} from '../mpeg12/motion.js';
import {RateControl} from '../mpeg12/ratecontrol.js';
import {alternateHorizontalScan,alternateVerticalScan,cDcScaleTable,dcTabChrom,dcTabLum,h263CbpyTab,h263InterMcbpcBits,h263InterMcbpcCode,h263IntraMcbpcBits,h263IntraMcbpcCode,interLevel,interRun,interVlc,intraLevel,intraRun,intraVlc,mvTab,yDcScaleTable} from './tables.js';

export class Mpeg4EncoderError extends Error {
 /** exitCode: the ffmpeg exit status of the failure (AVERROR(EINVAL) is 234). */
 constructor(message:string,readonly exitCode=234){super(message);this.name='Mpeg4EncoderError';}
}
export interface Mpeg4EncoderOptions {
 readonly width:number;readonly height:number;
 /** avctx->time_base (the encoder clock, one tick per frame for the CFR paths). */
 readonly timeBase:{readonly num:number;readonly den:number};
 /** avctx->framerate (get_fps of the rate control). */
 readonly frameRate:{readonly num:number;readonly den:number};
 /** avctx->sample_aspect_ratio; 0/x means unknown (written as 1:1). */
 readonly sampleAspectRatio:{readonly num:number;readonly den:number};
 /** avctx->bit_rate (default 200000). */
 readonly bitRate:number;
 /** avctx->bit_rate_tolerance after ff_mpv_encode_init's override. */
 readonly bitRateTolerance:number;
 /** AV_CODEC_FLAG_QSCALE with global_quality (the lambda), or null for the default rate control. */
 readonly globalQuality:number|null;
 readonly qmin:number;readonly qmax:number;
 /** avctx->gop_size (default 12). */
 readonly gopSize:number;
 /** avctx->thread_count after the slice-thread initialisation (the number of slice contexts before clamping). */
 readonly threads:number;
 /** AV_CODEC_FLAG_BITEXACT: no "Lavc" user data after the VOL header. */
 readonly bitexact:boolean;
 /** AV_CODEC_FLAG_AC_PRED (-flags +aic): decide_ac_pred for every intra macroblock. */
 readonly acPred:boolean;
 /** AV_CODEC_FLAG_GLOBAL_HEADER (set by ffmpeg for muxers with AVFMT_GLOBALHEADER): the VOS/VO/VOL headers go to extradata. */
 readonly globalHeader:boolean;
 /** 'neon' on the darwin-arm64 reference (dct/idct auto), 'c' without NEON (-cpuflags 0). */
 readonly dsp:'neon'|'c';
}
export interface Mpeg4Frame {
 readonly planes:readonly [Uint8Array,Uint8Array,Uint8Array];
 readonly linesizes:readonly [number,number,number];
 /** pts in timeBase. */
 readonly pts:number;
}
export interface Mpeg4Packet {readonly data:Uint8Array;readonly pts:number;readonly dts:number;readonly key:boolean;readonly pictType:'I'|'P'}

const PICT_I=1,PICT_P=2;
const FF_LAMBDA_SHIFT=7,FF_LAMBDA_SCALE=1<<FF_LAMBDA_SHIFT;
const QMAT_SHIFT=21,QUANT_BIAS_SHIFT=8;
const MPVENC_MAX_B_FRAMES=16,MAX_THREADS=32,EDGE_WIDTH=16;
const VOS_STARTCODE=0x1b0,VISUAL_OBJ_STARTCODE=0x1b5,USER_DATA_STARTCODE=0x1b2,GOP_STARTCODE=0x1b3,VOP_STARTCODE=0x1b6;
/** LIBAVCODEC_IDENT of the pinned libavcodec 63.1.102. */
export const MPEG4_LIBAVCODEC_IDENT='Lavc63.1.102';
const FF_ASPECT_EXTENDED=15;
/** ff_h263_pixel_aspect[1..5]. */
const h263PixelAspect:readonly (readonly [number,number])[]=[[0,1],[1,1],[12,11],[10,11],[16,11],[40,33]];

/** put_bits.h: a big-endian bit writer. */
export class BitWriter {
 private data:Uint8Array;private length=0;private acc=0;private bits=0;
 constructor(capacity:number,private readonly limit:number){this.data=new Uint8Array(Math.max(64,Math.min(capacity,limit)));}
 private byte(value:number):void{
  if(this.length>=this.data.length){if(this.length>=this.limit)throw new Mpeg4EncoderError('encoded frame too large',1);const next=new Uint8Array(Math.min(this.limit,this.data.length*2));next.set(this.data);this.data=next;}
  this.data[this.length++]=value;
 }
 put(count:number,value:number):void{
  if(count===0)return;
  if(count>24){this.put(count-16,Math.floor(value/65536));this.put(16,value&0xffff);return;}
  this.acc=(this.acc*(1<<count))+(value&((1<<count)-1))>>>0;this.bits+=count;
  while(this.bits>=8){this.bits-=8;this.byte((this.acc>>>this.bits)&0xff);this.acc&=(1<<this.bits)-1;}
 }
 /** put_bits32. */
 put32(value:number):void{this.put(16,(value>>>16)&0xffff);this.put(16,value&0xffff);}
 /** ff_mpeg4_stuffing: a zero bit then ones up to the next byte (a full 0x7f byte when aligned). */
 stuffing():void{const length=8-(this.bits&7);this.put(length,(1<<(length-1))-1);}
 /** flush_put_bits: zero bits up to the next byte. */
 align():void{if(this.bits)this.put(8-this.bits,0);}
 get bitCount():number{return this.length*8+this.bits;}
 append(other:BitWriter):void{const bytes=other.bytes();for(const value of bytes)this.byte(value);}
 bytes():Uint8Array{if(this.bits)throw new Error('Unaligned MPEG-4 bit writer');return this.data.subarray(0,this.length);}
 reset():void{this.length=0;this.acc=0;this.bits=0;}
}

// ---- Static tables built like the encoder's av_cold initialisers ----
/** init_mv_penalty of ituh263enc.c: the bits of one H.263/MPEG-4 vector component per f_code. */
export const h263MvPenalty:readonly Uint8Array[]=(()=>{
 const tables:Uint8Array[]=[new Uint8Array(2*MAX_DMV+1)];
 for(let fCode=1;fCode<=MAX_FCODE;fCode++){
  const table=new Uint8Array(2*MAX_DMV+1),bitSize=fCode-1;
  for(let mv=-MAX_DMV;mv<=MAX_DMV;mv++){
   let len:number;
   if(mv===0)len=1;
   else{const val=Math.abs(mv)-1,code=(val>>bitSize)+1;len=code<33?mvTab[2*code+1]!+1+bitSize:12+(31-Math.clz32(code>>5))+2+bitSize;}
   table[mv+MAX_DMV]=len;
  }
  tables.push(table);
 }
 return tables;
})();
/** fcode_tab of mpeg4videoenc.c: the smallest f_code whose range (16 << f_code) holds a half-pel component. */
export const mpeg4FcodeTable:Uint8Array=(()=>{
 const table=new Uint8Array(2*MAX_MV+1);
 for(let fCode=MAX_FCODE;fCode>0;fCode--)for(let mv=-(16<<fCode);mv<(16<<fCode);mv++)table[mv+MAX_MV]=fCode;
 return table;
})();
/** init_uni_dc_tab: the DC size code followed by the differential and the marker bit above size 8, indexed by level + 256. */
const uniDc=(()=>{
 const lumBits=new Uint32Array(512),lumLen=new Uint8Array(512),chromBits=new Uint32Array(512),chromLen=new Uint8Array(512);
 for(let level=-256;level<256;level++){
  let size=0,v=Math.abs(level);while(v){v>>=1;size++;}
  const l=level<0?(-level)^((1<<size)-1):level;
  const code=(tab:Uint8Array):[number,number]=>{
   let c=tab[2*size]!,len=tab[2*size+1]!;
   if(size>0){c=(c*(1<<size))|l;len+=size;if(size>8){c=c*2+1;len++;}}
   return [c,len];
  };
  [lumBits[level+256],lumLen[level+256]]=code(dcTabLum);
  [chromBits[level+256],chromLen[level+256]]=code(dcTabChrom);
 }
 return {lumBits,lumLen,chromBits,chromLen};
})();
/** UNI_MPEG4_ENC_INDEX(last, run, level) with the tables' +64 level offset folded in. */
const uniIndex=(last:number,run:number,level:number)=>last*128*64+run*128+level+64;
/** init_uni_mpeg4_rl_tab: the shortest code (VLC, escape 1, escape 2 or escape 3) per last/run/level. */
function uniRlTable(vlc:Uint16Array,runs:Int8Array,levels:Int8Array,lastStart:number):{bits:Uint32Array;len:Uint8Array}{
 const bits=new Uint32Array(64*64*2*2+64),len=new Uint8Array(64*64*2*2+64).fill(30);
 for(let run=0;run<64;run++){
  for(let level=1;;level++){
   const code=((3<<23)|(3<<21)|(0<<20)|(run<<14)|(1<<13)|1)>>>0;
   bits[uniIndex(0,run,-level)]=(code|((-level&0xfff)<<1))>>>0;
   bits[uniIndex(1,run,-level)]=(bits[uniIndex(0,run,-level)]!|(1<<20))>>>0;
   if(level===64)break;
   bits[uniIndex(0,run,level)]=(code|(level<<1))>>>0;
   bits[uniIndex(1,run,level)]=(bits[uniIndex(0,run,level)]!|(1<<20))>>>0;
  }
  len[uniIndex(0,run,0)]=0;len[uniIndex(1,run,0)]=0;
 }
 const maxRun=[new Uint8Array(32),new Uint8Array(32)];
 let maxLevel=0,curRun=0;
 for(let i=101;i>=0;i--){
  const run=runs[i]!;let level=levels[i]!;const last=i>=lastStart?1:0;
  let code=(vlc[2*i]!<<1)>>>0,length=vlc[2*i+1]!+1;
  bits[uniIndex(last,run,level)]=code;len[uniIndex(last,run,level)]=length;
  bits[uniIndex(last,run,-level)]=(code|1)>>>0;len[uniIndex(last,run,-level)]=length;
  if(!maxRun[last]![level])maxRun[last]![level]=run+1;
  const run3=run+maxRun[last]![level]!,len3=length+7+2;
  if(run3<64&&len3<len[uniIndex(last,run3,level)]!){
   const code3=(code|(((0x3<<2)|0x2)<<length))>>>0;
   bits[uniIndex(last,run3,level)]=code3;len[uniIndex(last,run3,level)]=len3;
   bits[uniIndex(last,run3,-level)]=(code3|1)>>>0;len[uniIndex(last,run3,-level)]=len3;
  }
  if(run!==curRun){maxLevel=level;curRun=run;}
  code=(code|(0x3<<(length+1)))>>>0;length+=7+1;level+=maxLevel;
  bits[uniIndex(last,run,level)]=code;len[uniIndex(last,run,level)]=length;
  bits[uniIndex(last,run,-level)]=(code|1)>>>0;len[uniIndex(last,run,-level)]=length;
 }
 return {bits,len};
}
const uniIntra=uniRlTable(intraVlc,intraRun,intraLevel,67),uniInter=uniRlTable(interVlc,interRun,interLevel,58);
/** The ESC3 code of mpeg4_encode_ac_coeffs for a level outside -64..63. */
const esc3=(last:number,run:number,level:number)=>(3<<23)+(3<<21)+(last<<20)+(run<<14)+(1<<13)+((level&0xfff)<<1)+1;

const gcd=(a:number,b:number):number=>{a=Math.abs(a);b=Math.abs(b);while(b){[a,b]=[b,a%b];}return a;};
const midPred=(a:number,b:number,c:number)=>{
 if(a>b){if(c>b){if(c>a)b=a;else b=c;}}
 else{if(b>c){if(c>a)b=c;else b=a;}}
 return b;
};
/** av_reduce(&num, &den, num, den, max). */
const reduce=(num:number,den:number,max:number):[number,number]=>{const r=reduceBoundedRational(BigInt(num),BigInt(den),BigInt(max));return [Number(r.num),Number(r.den)];};
/** ff_h263_aspect_to_info: the aspect ratio code, or FF_ASPECT_EXTENDED. */
function aspectToInfo(sar:{num:number;den:number}):number{
 let num=sar.num,den=sar.den;if(num===0||den===0){num=1;den=1;}
 for(let i=1;i<6;i++){const [n,d]=h263PixelAspect[i]!;if(BigInt(n)*BigInt(den)===BigInt(num)*BigInt(d))return i;}
 return FF_ASPECT_EXTENDED;
}
/** av_log2 for positive 32-bit values (0 for 0). */
const log2=(v:number)=>v<=0?0:31-Math.clz32(v);

export interface Planes {readonly y:Uint8Array;readonly cb:Uint8Array;readonly cr:Uint8Array}
export interface Picture extends Planes {
 pts:number;displayNumber:number;codedNumber:number;pictType:number;key:boolean;
 /** Reconstructed planes with the EDGE_WIDTH borders (frame_reconstruction_bitfield covers I and P). */
 recon:Planes|null;
}
/** The per-slice MPVEncContext state of encode_thread, with its own dc_val and ac_val buffers. */
export interface Slice {
 readonly me:MotionEstimator;
 startMbY:number;endMbY:number;
 readonly pb:BitWriter;
 readonly dcVal:Int16Array;readonly acVal:Int16Array;
 resyncMbX:number;resyncMbY:number;firstSliceLine:boolean;
}

/**
 * The codec switches of ff_mpv_encode_init and ff_h263_encode_init the shared mpegvideo_enc core reads. The MPEG-4 values
 * are the default; ../h263/encoder.ts subclasses the encoder with the H.263 ones and its own picture header and
 * macroblock syntax.
 */
export interface MpegVideoEncoderVariant {
 readonly codec:'mpeg4'|'h263'|'flv';
 /** me.unrestricted_mv: vectors may point 16 samples past the edges, and frame_end pads the references with draw_edges. */
 readonly unrestrictedMv:boolean;
 /** flipflop_rounding: no_rounding toggles on every P picture. */
 readonly flipflopRounding:boolean;
 /** h263_pred: MPEG-4 DC/AC prediction, whose buffers ff_h263_clean_intra_table_entries resets for non-intra macroblocks. */
 readonly h263Pred:boolean;
 /** m->fcode_tab[mv + MAX_MV]. */
 readonly fcodeTable:Uint8Array;
 /** s->min_qcoeff and s->max_qcoeff: the clip_coeffs range. */
 readonly minQcoeff:number;readonly maxQcoeff:number;
 /** y_dc_scale_table and c_dc_scale_table. */
 readonly yDcScaleTable:Uint8Array;readonly cDcScaleTable:Uint8Array;
}
const mpeg4Variant:MpegVideoEncoderVariant=Object.freeze({codec:'mpeg4',unrestrictedMv:true,flipflopRounding:true,h263Pred:true,fcodeTable:mpeg4FcodeTable,minQcoeff:-2048,maxQcoeff:2047,yDcScaleTable,cDcScaleTable});

/** The MPEG-4 Part 2 encoder (MPVMainEncContext with Mpeg4EncContext) for one stream. */
export class Mpeg4VideoEncoder {
 readonly mbWidth:number;readonly mbHeight:number;readonly mbNum:number;
 protected readonly opts:Mpeg4EncoderOptions;
 protected readonly stride:number;protected readonly uvStride:number;protected readonly rows:number;protected readonly uvRows:number;
 protected readonly origin:number;protected readonly uvOrigin:number;
 protected readonly mbStride:number;protected readonly b8Stride:number;
 protected readonly shared:MotionShared;
 protected readonly slices:Slice[]=[];
 protected readonly rtpMode:boolean;
 protected readonly rc:RateControl|null;
 protected readonly aspectInfo:number;protected readonly aspect:[number,number];protected readonly sar:{readonly num:number;readonly den:number};
 protected readonly timeIncrementBits:number;
 protected readonly intraOnly:boolean;protected readonly gopSize:number;
 protected readonly permutation:Uint8Array;protected readonly scantable:Uint8Array;protected readonly permutated:Uint8Array;
 protected readonly rasterEnd=new Uint8Array(64);
 protected readonly permutatedH=new Uint8Array(64);protected readonly permutatedV=new Uint8Array(64);
 protected readonly qmat:Int32Array[]=[];
 protected readonly fdct:(block:Int16Array)=>void;
 protected readonly idctPut:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 protected readonly idctAdd:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 protected readonly blocks:Int16Array[]=[];protected readonly blockLastIndex=new Int32Array(6);
 protected readonly blockIndex=new Int32Array(6);
 protected readonly ebuf:Uint8Array;protected readonly mcbuf:Uint8Array;
 protected readonly inputPicture:(Picture|null)[]=new Array(MPVENC_MAX_B_FRAMES+1).fill(null);
 protected readonly reordered:(Picture|null)[]=new Array(MPVENC_MAX_B_FRAMES+1).fill(null);
 protected lastPic:Picture|null=null;protected nextPic:Picture|null=null;protected cur:Picture|null=null;
 protected inputPictureNumber=0;protected codedPictureNumber=0;protected pictureInGopNumber=0;
 protected userSpecifiedPts:number|null=null;
 protected pictType=PICT_I;protected qscale=1;protected lambda=0;protected lambda2=0;
 protected yDcScale=8;protected cDcScale=8;
 protected readonly lastLambdaFor=new Int32Array(5);protected lastNonBPictType=0;
 protected time=0;protected lastNonBTime=0;protected timeBase=0;protected lastTimeBase=0;
 protected noRounding=false;protected acPredFlag=false;
 protected pictureNumber=0;
 protected mbVarSum=0;protected mcMbVarSum=0;protected quality=0;
 protected readonly mbIntraTable:Uint8Array;
 protected readonly extradataBytes:Uint8Array|null;
 protected readonly variant:MpegVideoEncoderVariant;
 constructor(options:Mpeg4EncoderOptions,limits:{readonly maxPacketBytes:number},variant:MpegVideoEncoderVariant=mpeg4Variant){
  const {width,height}=options,mpeg4=variant.codec==='mpeg4';
  this.variant=variant;
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1)throw new Mpeg4EncoderError('Invalid MPEG-4 video dimensions');
  if(options.qmin>options.qmax||options.qmin<=0)throw new Mpeg4EncoderError('qmin and or qmax are invalid, they must be 0 < min <= max');
  // mpeg4videoenc.c encode_init runs after ff_mpv_encode_init.
  if(mpeg4&&(width>=1<<13||height>=1<<13))throw new Mpeg4EncoderError('dimensions too large for MPEG-4');
  const g=gcd(options.timeBase.den,options.timeBase.num),timeBase={num:options.timeBase.num/g,den:options.timeBase.den/g};
  if(mpeg4&&timeBase.den>(1<<16)-1)throw new Mpeg4EncoderError(`timebase ${timeBase.num}/${timeBase.den} not supported by MPEG 4 standard, the maximum admitted value for the timebase denominator is ${(1<<16)-1}`);
  this.opts={...options,timeBase};
  let gopSize=options.gopSize;if(gopSize>600)gopSize=600;
  this.intraOnly=gopSize<=1;this.gopSize=this.intraOnly?12:gopSize;
  this.mbWidth=(width+15)>>4;this.mbHeight=(height+15)>>4;this.mbNum=this.mbWidth*this.mbHeight;
  this.mbStride=this.mbWidth+1;this.b8Stride=this.mbWidth*2+1;
  this.stride=16*this.mbWidth+2*EDGE_WIDTH;this.uvStride=this.stride>>1;
  this.rows=16*this.mbHeight+2*EDGE_WIDTH;this.uvRows=this.rows>>1;
  this.origin=EDGE_WIDTH*this.stride+EDGE_WIDTH;this.uvOrigin=(EDGE_WIDTH>>1)*this.uvStride+(EDGE_WIDTH>>1);
  this.timeIncrementBits=Math.max(1,log2(timeBase.den-1)+1);
  // ff_mpv_encode_init reduces the pixel aspect ratio to 255/255 (with a warning), and the VOL header writes it.
  let sarNum=options.sampleAspectRatio.num,sarDen=options.sampleAspectRatio.den;
  if(sarNum>255||sarDen>255)[sarNum,sarDen]=reduce(sarNum,sarDen,255);
  this.sar=Object.freeze({num:sarNum,den:sarDen});
  this.aspectInfo=aspectToInfo({num:sarNum,den:sarDen});
  this.aspect=this.aspectInfo===FF_ASPECT_EXTENDED?reduce(sarNum,sarDen,255):[0,0];
  // Slices: ff_mpv_init_context_frame clamps the context count to the macroblock rows; more than one enables the video packets.
  let nbSlices=Math.max(1,options.threads);
  if(nbSlices>MAX_THREADS||nbSlices>this.mbHeight)nbSlices=Math.min(MAX_THREADS,this.mbHeight);
  this.rtpMode=nbSlices>1;
  const mvTable=()=>new Int16Array(2*((this.mbHeight+2)*this.mbStride+1)),mbArray=this.mbStride*this.mbHeight;
  this.shared={mbWidth:this.mbWidth,mbHeight:this.mbHeight,mbStride:this.mbStride,b8Stride:this.b8Stride,stride:this.stride,isMpeg2:false,
   pictType:PICT_I,fCode:1,bCode:1,ppTime:0,pbTime:0,
   pMvTable:mvTable(),bForwMvTable:mvTable(),bBackMvTable:mvTable(),bBidirForwMvTable:mvTable(),bBidirBackMvTable:mvTable(),
   mbType:new Int32Array(mbArray),mbVar:new Int32Array(mbArray),mcMbVar:new Int32Array(mbArray),mbMean:new Uint8Array(mbArray),
   motionVal:new Int16Array(0),source:null,last:null,next:null,
   origin:this.origin,...(variant.unrestrictedMv?{unrestricted:{width,height}}:{}),h263Pred:true,mvPenalty:h263MvPenalty};
  // y_size + 2 * c_size entries per slice (ac_val 16 per entry), addressed from b8_stride + 1.
  const ycSize=this.b8Stride*(2*this.mbHeight+1)+2*this.mbStride*(this.mbHeight+1)+2;
  for(let i=0;i<nbSlices;i++){
   const startMbY=nbSlices>1?Math.floor((this.mbHeight*i+(nbSlices>>1))/nbSlices):0,endMbY=nbSlices>1?Math.floor((this.mbHeight*(i+1)+(nbSlices>>1))/nbSlices):this.mbHeight;
   this.slices.push({me:new MotionEstimator(this.shared),startMbY,endMbY,pb:new BitWriter(4096,limits.maxPacketBytes),dcVal:new Int16Array(ycSize).fill(1024),acVal:new Int16Array(16*ycSize),resyncMbX:0,resyncMbY:0,firstSliceLine:true});
  }
  this.mbIntraTable=new Uint8Array(mbArray).fill(1);
  this.rc=options.globalQuality===null?new RateControl({bitRate:options.bitRate,bitRateTolerance:options.bitRateTolerance,fps:options.frameRate,lmin:2*118,lmax:31*118,mbNum:this.mbNum,intraOnly:this.intraOnly}):null;
  const neon=options.dsp==='neon';
  this.fdct=neon?fdctNeon:jpegFdctIslow8;
  this.idctPut=neon?simpleIdctPutNeon:simpleIdctPutC;this.idctAdd=neon?simpleIdctAddNeon:simpleIdctAddC;
  this.permutation=mjpegIdctPermutation(neon?'neon':'c');this.scantable=zigzagDirect;this.permutated=new Uint8Array(64);
  let end=0;
  for(let i=0;i<64;i++){const j=this.permutation[this.scantable[i]!]!;this.permutated[i]=j;if(j>end)end=j;this.rasterEnd[i]=end;}
  for(let i=0;i<64;i++){this.permutatedH[i]=this.permutation[alternateHorizontalScan[i]!]!;this.permutatedV[i]=this.permutation[alternateVerticalScan[i]!]!;}
  // ff_convert_matrix over ff_mpeg1_default_non_intra_matrix (16 everywhere) for the intra and inter matrices of the H.263 quantizer.
  for(let q=0;q<=31;q++){
   const m=new Int32Array(64);
   if(q>=options.qmin)for(let i=0;i<64;i++)m[i]=Math.floor(4194304/(2*q*16));
   this.qmat.push(m);
  }
  for(let i=0;i<6;i++)this.blocks.push(new Int16Array(64));
  this.ebuf=new Uint8Array(16*this.stride+8*this.uvStride+32);
  this.mcbuf=new Uint8Array(18*this.stride+20*this.uvStride);
  if(mpeg4&&options.globalHeader){
   const pb=new BitWriter(1024,1024);
   this.writeVisualObjectHeader(pb);this.writeVolHeader(pb);pb.align();
   this.extradataBytes=pb.bytes().slice();
  }else this.extradataBytes=null;
 }
 /** avctx->extradata: the VOS, VO and VOL headers (and the user data) with AV_CODEC_FLAG_GLOBAL_HEADER, else null. */
 get extradata():Uint8Array|null{return this.extradataBytes?this.extradataBytes.slice():null;}
 /** avctx->sample_aspect_ratio after ff_mpv_encode_init (reduced to 255/255 when a term exceeds 255): what the muxers receive. */
 get sampleAspectRatio():{readonly num:number;readonly den:number}{return this.sar;}
 /** The stream's encoding delay in frames (avctx->delay: 0 with low_delay). */
 get delay():number{return 0;}
 /** The number of slice contexts after clamping. */
 get sliceCount():number{return this.slices.length;}
 /** Bytes resident in the encoder's picture buffers for one picture (with its EDGE_WIDTH borders). */
 static pictureBytes(width:number,height:number):number{const mbw=(width+15)>>4,mbh=(height+15)>>4,stride=16*mbw+2*EDGE_WIDTH,rows=16*mbh+2*EDGE_WIDTH;return stride*rows*3/2;}

 protected allocPlanes():Planes{
  return {y:new Uint8Array(this.stride*this.rows),cb:new Uint8Array(this.uvStride*this.uvRows),cr:new Uint8Array(this.uvStride*this.uvRows)};
 }
 /** load_input_picture: copies the frame into an aligned picture with the right and bottom edges replicated. */
 protected loadPicture(frame:Mpeg4Frame):Picture{
  const {width,height}=this.opts,stride=this.stride,uvStride=this.uvStride,planes=this.allocPlanes();
  const cw=(width+1)>>1,ch=(height+1)>>1;
  const copy=(dst:Uint8Array,dstOff:number,dstStride:number,src:Uint8Array,srcStride:number,w:number,h:number)=>{for(let r=0;r<h;r++)dst.set(src.subarray(r*srcStride,r*srcStride+w),dstOff+r*dstStride);};
  copy(planes.y,this.origin,stride,frame.planes[0],frame.linesizes[0],width,height);
  copy(planes.cb,this.uvOrigin,uvStride,frame.planes[1],frame.linesizes[1],cw,ch);
  copy(planes.cr,this.uvOrigin,uvStride,frame.planes[2],frame.linesizes[2],cw,ch);
  if((width&15)||(height&15)){
   drawEdgesBottomRight({data:planes.y,stride,offset:this.origin},width,height,16,16);
   drawEdgesBottomRight({data:planes.cb,stride:uvStride,offset:this.uvOrigin},cw,ch,8,8);
   drawEdgesBottomRight({data:planes.cr,stride:uvStride,offset:this.uvOrigin},cw,ch,8,8);
  }
  return {...planes,pts:frame.pts,displayNumber:0,codedNumber:0,pictType:0,key:false,recon:null};
 }
 protected loadInput(frame:Mpeg4Frame|null):void{
  // low_delay (no B-frames): encoding_delay 0.
  let encodingDelay=0,flushOffset=1,pic:Picture|null=null;
  if(frame){
   const pts=frame.pts,display=this.inputPictureNumber++;
   if(this.userSpecifiedPts!==null){
    const last=this.userSpecifiedPts;
    if(pts<=last)throw new Mpeg4EncoderError(`Invalid pts (${pts}) <= last (${last})`);
   }
   this.userSpecifiedPts=pts;
   pic=this.loadPicture(frame);pic.displayNumber=display;
  }else if(!this.reordered[1]){
   for(flushOffset=0;flushOffset<encodingDelay+1;flushOffset++)if(this.inputPicture[flushOffset])break;
   encodingDelay-=flushOffset-1;
  }
  for(let i=flushOffset;i<=MPVENC_MAX_B_FRAMES;i++)this.inputPicture[i-flushOffset]=this.inputPicture[i]!;
  for(let i=MPVENC_MAX_B_FRAMES+1-flushOffset;i<=MPVENC_MAX_B_FRAMES;i++)this.inputPicture[i]=null;
  this.inputPicture[encodingDelay]=pic;
 }
 /** set_bframe_chain_length with max_b_frames 0 (b_strategy 0). */
 protected setBframeChainLength():void{
  const input=this.inputPicture;
  if(this.reordered[0]||!input[0])return;
  const chosen=input[0];
  if(!this.nextPic||this.intraOnly){chosen.pictType=PICT_I;}
  else{
   if(this.pictureInGopNumber>=this.gopSize)chosen.pictType=PICT_I;
   if(chosen.pictType!==PICT_I)chosen.pictType=PICT_P;
  }
  this.reordered[0]=chosen;input[0]=null;chosen.codedNumber=this.codedPictureNumber++;
 }
 protected selectInput():Picture|null{
  for(let i=1;i<=MPVENC_MAX_B_FRAMES;i++)this.reordered[i-1]=this.reordered[i]!;
  this.reordered[MPVENC_MAX_B_FRAMES]=null;
  this.setBframeChainLength();
  const pic=this.reordered[0];
  if(!pic)return null;
  this.reordered[0]=null;this.pictureNumber=pic.displayNumber;
  return pic;
 }
 /** update_qscale for the linear quantizer. */
 protected updateQscale():void{
  this.qscale=Math.min(Math.max((this.lambda*139+FF_LAMBDA_SCALE*64)>>(FF_LAMBDA_SHIFT+7),this.opts.qmin),this.opts.qmax);
  this.lambda2=(this.lambda*this.lambda+(FF_LAMBDA_SCALE>>1))>>FF_LAMBDA_SHIFT;
 }
 /** ff_set_qscale: the DC scales follow the (identity) chroma qscale table. */
 protected setQscale(qscale:number):void{
  this.qscale=Math.min(Math.max(qscale,1),31);
  this.yDcScale=this.variant.yDcScaleTable[this.qscale]!;this.cDcScale=this.variant.cDcScaleTable[this.qscale]!;
 }

 /** ff_mpv_encode_picture with one input frame (or null to drain); returns the packet it produces, if any. */
 encode(frame:Mpeg4Frame|null,signal?:AbortSignal):Mpeg4Packet|null{
  this.pictureInGopNumber++;
  this.loadInput(frame);
  const pic=this.selectInput();
  if(!pic){if(this.rc)this.rc.frameBits=0;return null;}
  this.cur=pic;this.pictType=pic.pictType;
  // frame_start
  this.lastPic=this.nextPic;this.nextPic=pic;
  const main=this.slices[0]!.pb;
  for(const slice of this.slices)slice.pb.reset();
  this.encodePicture(signal);
  // frame_end: the reference gets its EDGE_WIDTH borders for the unrestricted vectors of the next picture.
  if(this.variant.unrestrictedMv&&!this.intraOnly&&pic.recon)this.drawEdges(pic.recon);
  this.lastLambdaFor[this.pictType]=this.quality;
  this.lastNonBPictType=this.pictType;
  main.align();
  const data=main.bytes().slice(),frameBits=data.length*8;
  if(this.rc){this.rc.frameBits=frameBits;this.rc.totalBits+=frameBits;this.rc.lastPictType=this.pictType;}
  const packet:Mpeg4Packet={data,pts:pic.pts,dts:pic.pts,key:pic.key,pictType:this.pictType===PICT_I?'I':'P'};
  // Only the newest reference is kept: release the one before it.
  if(this.lastPic&&this.lastPic!==this.nextPic)this.lastPic.recon=null;
  this.cur=null;
  return packet;
 }
 /** draw_edges_8_c with EDGE_TOP | EDGE_BOTTOM over the 16-aligned picture (h_edge_pos = 16 * mb_width). */
 protected drawEdges(planes:Planes):void{
  const draw=(data:Uint8Array,stride:number,origin:number,w:number,h:number,edge:number)=>{
   for(let y=0;y<h;y++){const row=origin+y*stride,left=data[row]!,right=data[row+w-1]!;data.fill(left,row-edge,row);data.fill(right,row+w,row+w+edge);}
   const first=origin-edge,last=origin+(h-1)*stride-edge;
   for(let i=1;i<=edge;i++){data.copyWithin(first-i*stride,first,first+w+2*edge);data.copyWithin(last+i*stride,last,last+w+2*edge);}
  };
  const w=16*this.mbWidth,h=16*this.mbHeight;
  draw(planes.y,this.stride,this.origin,w,h,EDGE_WIDTH);
  draw(planes.cb,this.uvStride,this.uvOrigin,w>>1,h>>1,EDGE_WIDTH>>1);
  draw(planes.cr,this.uvStride,this.uvOrigin,w>>1,h>>1,EDGE_WIDTH>>1);
 }
 /** encode_picture. */
 protected encodePicture(signal?:AbortSignal):void{
  const pic=this.cur!,s=this.shared,opts=this.opts;
  // set_frame_distances and ff_set_mpeg4_time
  this.time=pic.pts*opts.timeBase.num;
  s.ppTime=this.time-this.lastNonBTime;this.lastNonBTime=this.time;
  this.lastTimeBase=this.timeBase;this.timeBase=Math.floor(this.time/opts.timeBase.den);
  if(this.pictType===PICT_I)this.noRounding=false;
  else if(this.variant.flipflopRounding)this.noRounding=!this.noRounding;
  if(opts.globalQuality===null){
   this.lambda=this.lastLambdaFor[this.lastNonBPictType]!;
   this.updateQscale();
  }
  s.pictType=this.pictType;
  s.source={y:pic.y,stride:this.stride};
  s.last=this.lastPic?.recon?{y:this.lastPic.recon.y,stride:this.stride}:null;s.next=null;
  for(const slice of this.slices){slice.me.lambda=this.lambda;slice.me.lambda2=this.lambda2;slice.me.initPicture();slice.me.startMbY=slice.startMbY;slice.me.endMbY=slice.endMbY;}
  s.motionVal=new Int16Array(2*(s.b8Stride*2*this.mbHeight+8));
  if(this.pictType!==PICT_I){
   for(const slice of this.slices){
    const me=slice.me;me.firstSliceLine=true;
    for(let mbY=slice.startMbY;mbY<slice.endMbY;mbY++){
     signal?.throwIfAborted();
     for(let mbX=0;mbX<this.mbWidth;mbX++)me.estimateP(mbX,mbY);
     me.firstSliceLine=false;
    }
   }
  }else{
   s.mbType.fill(CANDIDATE_MB_TYPE_INTRA);
   if(opts.globalQuality===null)for(const slice of this.slices)for(let mbY=slice.startMbY;mbY<slice.endMbY;mbY++)for(let mbX=0;mbX<this.mbWidth;mbX++)slice.me.intraVariance(mbX,mbY);
  }
  let sceneChange=0;this.mcMbVarSum=0;this.mbVarSum=0;
  for(const slice of this.slices){sceneChange+=slice.me.sceneChangeScore;this.mcMbVarSum+=slice.me.mcMbVarSumTemp;this.mbVarSum+=slice.me.mbVarSumTemp;}
  // sc_threshold 0: any positive score turns a P-frame into an I-frame.
  if(sceneChange>0&&this.pictType===PICT_P){this.pictType=PICT_I;s.pictType=PICT_I;pic.pictType=PICT_I;s.mbType.fill(CANDIDATE_MB_TYPE_INTRA);}
  if(this.pictType===PICT_P){
   s.fCode=bestFcode(s,s.pMvTable,CANDIDATE_MB_TYPE_INTER,this.mbNum,this.variant.fcodeTable);
   fixLongMvs(s,s.pMvTable,s.fCode,CANDIDATE_MB_TYPE_INTER,false,16);
  }
  // estimate_qp
  if(this.rc){
   this.quality=Math.trunc(this.rc.estimate({pictType:this.pictType,pictureNumber:this.pictureNumber,dtsPicturePts:pic.pts,mbVarSum:this.mbVarSum,mcMbVarSum:this.mcMbVarSum,fCode:s.fCode,bCode:s.bCode}));
   if(this.quality<0)throw new Mpeg4EncoderError('Rate control failed');
  }else this.quality=opts.globalQuality!;
  this.lambda=this.quality;this.updateQscale();
  // Reduce clipping problems of the +-127 coefficient range (H.263) in rate-controlled I pictures.
  if(this.qscale<3&&this.variant.maxQcoeff<=128&&this.pictType===PICT_I&&opts.globalQuality===null)this.qscale=3;
  pic.key=this.pictType===PICT_I;pic.pictType=this.pictType;
  if(pic.key)this.pictureInGopNumber=0;
  // Intra-only streams reconstruct nothing; the packet does not depend on it.
  pic.recon=this.intraOnly?null:this.allocPlanes();
  this.writePictureHeader(this.slices[0]!.pb);
  for(const slice of this.slices){signal?.throwIfAborted();this.encodeSlice(slice,signal);}
  const main=this.slices[0]!.pb;
  for(let i=1;i<this.slices.length;i++)main.append(this.slices[i]!.pb);
 }

 /** mpeg4_encode_visual_object_header: simple profile, level 1 (profile and level are unset). */
 protected writeVisualObjectHeader(pb:BitWriter):void{
  pb.put32(VOS_STARTCODE);pb.put(8,0x01);
  pb.put32(VISUAL_OBJ_STARTCODE);
  pb.put(1,1);pb.put(4,1);pb.put(3,1);// is_visual_object_identifier, vo_ver_id 1, priority
  pb.put(4,1);// visual object type: video
  pb.put(1,0);// video signal type
  pb.stuffing();
 }
 /** mpeg4_encode_vol_header(0, 0) for the simple object type, with the "Lavc" user data unless bitexact. */
 protected writeVolHeader(pb:BitWriter):void{
  const opts=this.opts;
  pb.put32(0x100);pb.put32(0x120);
  pb.put(1,0);pb.put(8,1);// random access vol, SIMPLE_VO_TYPE
  pb.put(1,1);pb.put(4,1);pb.put(3,1);// is_object_layer_identifier, ver id 1, priority 1
  pb.put(4,this.aspectInfo);
  if(this.aspectInfo===FF_ASPECT_EXTENDED){pb.put(8,this.aspect[0]);pb.put(8,this.aspect[1]);}
  pb.put(1,1);pb.put(2,1);pb.put(1,1);pb.put(1,0);// vol control parameters, chroma 4:2:0, low_delay, no vbv parameters
  pb.put(2,0);pb.put(1,1);// rectangular shape, marker
  pb.put(16,opts.timeBase.den);
  pb.put(1,1);pb.put(1,0);pb.put(1,1);// marker, fixed vop rate no, marker
  pb.put(13,opts.width);pb.put(1,1);pb.put(13,opts.height);pb.put(1,1);
  pb.put(1,0);// progressive
  pb.put(1,1);// obmc disable
  pb.put(1,0);// sprite enable (vo_ver_id 1)
  pb.put(1,0);pb.put(1,0);// not 8 bit, H.263 quant type
  pb.put(1,1);// complexity estimation disable
  pb.put(1,this.rtpMode?0:1);// resync marker disable
  pb.put(1,0);// data partitioning
  pb.put(1,0);// scalability
  pb.stuffing();
  if(!opts.bitexact){pb.put32(USER_DATA_STARTCODE);for(let i=0;i<MPEG4_LIBAVCODEC_IDENT.length;i++)pb.put(8,MPEG4_LIBAVCODEC_IDENT.charCodeAt(i));}
 }
 /** mpeg4_encode_gop_header. */
 protected writeGopHeader(pb:BitWriter):void{
  const den=this.opts.timeBase.den;
  pb.put32(GOP_STARTCODE);
  const time=this.cur!.pts*this.opts.timeBase.num;
  this.lastTimeBase=Math.floor(time/den);
  let seconds=Math.floor(time/den),minutes=Math.floor(seconds/60);seconds%=60;
  let hours=Math.floor(minutes/60);minutes%=60;hours%=24;
  pb.put(5,hours);pb.put(6,minutes);pb.put(1,1);pb.put(6,seconds);
  pb.put(1,0);// closed gop
  pb.put(1,0);// broken link
  pb.stuffing();
 }
 /** mpeg4_encode_picture_header. */
 protected writePictureHeader(pb:BitWriter):void{
  const opts=this.opts,den=opts.timeBase.den;
  if(this.pictType===PICT_I){
   if(!opts.globalHeader){this.writeVisualObjectHeader(pb);this.writeVolHeader(pb);}
   this.writeGopHeader(pb);
  }
  pb.put32(VOP_STARTCODE);
  pb.put(2,this.pictType-1);
  const timeDiv=Math.floor(this.time/den),timeMod=this.time-timeDiv*den;
  let timeIncr=timeDiv-this.lastTimeBase;
  if(timeIncr>3600*24)throw new Mpeg4EncoderError(`time_incr ${timeIncr} too large`);
  while(timeIncr-->0)pb.put(1,1);
  pb.put(1,0);
  pb.put(1,1);pb.put(this.timeIncrementBits,timeMod);pb.put(1,1);
  pb.put(1,1);// vop coded
  if(this.pictType===PICT_P)pb.put(1,this.noRounding?1:0);
  pb.put(3,0);// intra dc VLC threshold
  pb.put(5,this.qscale);
  if(this.pictType!==PICT_I)pb.put(3,this.shared.fCode);
 }
 /** ff_mpeg4_encode_video_packet_header. */
 protected writeVideoPacketHeader(pb:BitWriter,mbX:number,mbY:number):void{
  const mbNumBits=log2(this.mbNum-1)+1;
  pb.put(this.pictType===PICT_I?16:this.shared.fCode+15,0);
  pb.put(1,1);
  pb.put(mbNumBits,mbX+mbY*this.mbWidth);
  pb.put(5,this.qscale);
  pb.put(1,0);
 }
 /** ff_init_block_index followed by ff_update_block_index for macroblock (mbX, mbY). */
 protected setBlockIndex(mbX:number,mbY:number):void{
  const b8=this.b8Stride,mbs=this.mbStride,bi=this.blockIndex;
  bi[0]=b8*(mbY*2)+mbX*2;bi[1]=bi[0]+1;bi[2]=b8*(mbY*2+1)+mbX*2;bi[3]=bi[2]+1;
  bi[4]=mbs*(mbY+1)+b8*this.mbHeight*2+mbX;bi[5]=mbs*(mbY+this.mbHeight+2)+b8*this.mbHeight*2+mbX;
 }
 /** ff_mpeg4_clean_buffers (AC of the row above) and ff_h263_mpeg4_reset_dc at a video packet start. */
 protected resetPredictors(slice:Slice,mbX:number,mbY:number):void{
  const b8=this.b8Stride,mbs=this.mbStride,base=b8+1,dc=slice.dcVal,ac=slice.acVal;
  const lXy=(2*mbY-1)*b8+mbX*2-1,uXy=2*this.mbHeight*b8+mbY*mbs+mbX-1,vXy=uXy+mbs*(this.mbHeight+1);
  ac.fill(0,16*(base+lXy),16*(base+lXy+b8*2+1));
  ac.fill(0,16*(base+uXy),16*(base+uXy+mbs+1));
  ac.fill(0,16*(base+vXy),16*(base+vXy+mbs+1));
  const l=this.blockIndex[2]!;
  for(let i=l-2*b8-1;i<l;i++)dc[base+i]=1024;
  const u=this.blockIndex[4]!,v=this.blockIndex[5]!;
  for(let i=u-mbs-1;i<u;i++){dc[base+i]=1024;dc[base+i+v-u]=1024;}
 }
 /** ff_clean_intra_table_entries for a non-intra macroblock that was intra before. */
 protected cleanIntraTableEntries(slice:Slice,xy:number):void{
  if(!this.mbIntraTable[xy])return;
  this.mbIntraTable[xy]=0;
  const b8=this.b8Stride,base=b8+1,bi=this.blockIndex,dc=slice.dcVal,ac=slice.acVal,x=bi[0]!;
  dc[base+x]=1024;dc[base+x+1]=1024;dc[base+x+b8]=1024;dc[base+x+b8+1]=1024;
  dc[base+bi[4]!]=1024;dc[base+bi[5]!]=1024;
  ac.fill(0,16*(base+x+1),16*(base+x+2));
  ac.fill(0,16*(base+x+b8),16*(base+x+b8+2));
  ac.fill(0,16*(base+bi[4]!),16*(base+bi[4]!+1));
  ac.fill(0,16*(base+bi[5]!),16*(base+bi[5]!+1));
 }

 /** encode_thread for one slice context. */
 protected encodeSlice(slice:Slice,signal?:AbortSignal):void{
  const s=this.shared,pb=slice.pb;
  slice.resyncMbX=0;slice.resyncMbY=0;slice.firstSliceLine=true;
  for(let mbY=slice.startMbY;mbY<slice.endMbY;mbY++){
   signal?.throwIfAborted();
   this.setQscale(this.qscale);
   for(let mbX=0;mbX<this.mbWidth;mbX++){
    this.setBlockIndex(mbX,mbY);
    const xy=mbY*s.mbStride+mbX,mbType=s.mbType[xy]!;
    if(this.rtpMode&&slice.startMbY===mbY&&mbY>0&&mbX===0){
     this.writeVideoPacketHeader(pb,mbX,mbY);
     this.resetPredictors(slice,mbX,mbY);
     slice.firstSliceLine=true;slice.resyncMbX=mbX;slice.resyncMbY=mbY;
    }
    if(slice.resyncMbX===mbX&&slice.resyncMbY+1===mbY)slice.firstSliceLine=false;
    let intra=false,motionX=0,motionY=0;
    const ti=mvIndex(s,xy);
    if(mbType===CANDIDATE_MB_TYPE_INTRA){intra=true;this.mbIntraTable[xy]=1;}
    else if(mbType===CANDIDATE_MB_TYPE_INTER){motionX=s.pMvTable[ti]!;motionY=s.pMvTable[ti+1]!;}
    else throw new Error(`Unexpected MPEG-4 macroblock type ${mbType}`);
    this.encodeMacroblock(slice,mbX,mbY,intra,motionX,motionY);
    // ff_h263_update_mb: the coded vector (zero for intra) feeds the prediction of the next macroblocks.
    const mv=s.motionVal,b8=this.b8Stride,at=(index:number)=>2*(index+4),bx=this.blockIndex[0]!;
    for(const index of [bx,bx+1,bx+b8,bx+b8+1]){mv[at(index)]=motionX;mv[at(index)+1]=motionY;}
    if(intra){s.pMvTable[ti]=0;s.pMvTable[ti+1]=0;}
    else if(this.variant.h263Pred)this.cleanIntraTableEntries(slice,xy);
   }
  }
  this.writeSliceEnd(pb);
 }
 /** write_slice_end: ff_mpeg4_stuffing, then flush_put_bits. */
 protected writeSliceEnd(pb:BitWriter):void{pb.stuffing();pb.align();}

 /** encode_mb_internal (4:2:0), mpeg4_encode_mb and mpv_reconstruct_mb. */
 protected encodeMacroblock(slice:Slice,mbX:number,mbY:number,intra:boolean,motionX:number,motionY:number):void{
  const s=this.shared,pic=this.cur!,{width,height}=this.opts,stride=this.stride,uvStride=this.uvStride,qscale=this.qscale;
  const blocks=this.blocks,skipDct=[false,false,false,false,false,false];
  let srcY=pic.y,srcCb=pic.cb,srcCr=pic.cr;const wrapY=stride,wrapC=uvStride;
  let offY=this.origin+mbY*16*stride+mbX*16,offC=this.uvOrigin+mbY*8*uvStride+mbX*8,offCr=offC;
  if(mbX*16+16>width||mbY*16+16>height){
   const e=this.ebuf,cw=(width+1)>>1,ch=(height+1)>>1;
   emulatedEdge(e,0,stride,{data:pic.y,stride,offset:this.origin},16,16,mbX*16,mbY*16,width,height);
   emulatedEdge(e,16*stride,uvStride,{data:pic.cb,stride:uvStride,offset:this.uvOrigin},8,8,mbX*8,mbY*8,cw,ch);
   emulatedEdge(e,16*stride+16,uvStride,{data:pic.cr,stride:uvStride,offset:this.uvOrigin},8,8,mbX*8,mbY*8,cw,ch);
   srcY=e;srcCb=e;srcCr=e;offY=0;offC=16*stride;offCr=16*stride+16;
  }
  const recon=pic.recon??pic,destY=recon.y,destCb=recon.cb,destCr=recon.cr;
  const dOffY=this.origin+mbY*16*stride+mbX*16,dOffC=this.uvOrigin+mbY*8*uvStride+mbX*8;
  if(intra){
   getPixels(blocks[0]!,srcY,offY,wrapY);getPixels(blocks[1]!,srcY,offY+8,wrapY);
   getPixels(blocks[2]!,srcY,offY+8*wrapY,wrapY);getPixels(blocks[3]!,srcY,offY+8*wrapY+8,wrapY);
   getPixels(blocks[4]!,srcCb,offC,wrapC);getPixels(blocks[5]!,srcCr,offCr,wrapC);
  }else{
   this.motion(destY,destCb,destCr,dOffY,dOffC,this.lastPic!.recon!,motionX,motionY,mbX,mbY);
   diffPixels(blocks[0]!,srcY,offY,destY,dOffY,wrapY);diffPixels(blocks[1]!,srcY,offY+8,destY,dOffY+8,wrapY);
   diffPixels(blocks[2]!,srcY,offY+8*wrapY,destY,dOffY+8*wrapY,wrapY);diffPixels(blocks[3]!,srcY,offY+8*wrapY+8,destY,dOffY+8*wrapY+8,wrapY);
   diffPixels(blocks[4]!,srcCb,offC,destCb,dOffC,wrapC);diffPixels(blocks[5]!,srcCr,offCr,destCr,dOffC,wrapC);
   if(s.mcMbVar[mbY*s.mbStride+mbX]!<2*qscale*qscale){
    const t=20*qscale;
    if(sad(srcY,offY,destY,dOffY,wrapY,8,8)<t)skipDct[0]=true;
    if(sad(srcY,offY+8,destY,dOffY+8,wrapY,8,8)<t)skipDct[1]=true;
    if(sad(srcY,offY+8*wrapY,destY,dOffY+8*wrapY,wrapY,8,8)<t)skipDct[2]=true;
    if(sad(srcY,offY+8*wrapY+8,destY,dOffY+8*wrapY+8,wrapY,8,8)<t)skipDct[3]=true;
    if(sad(srcCb,offC,destCb,dOffC,wrapC,8,8)<t)skipDct[4]=true;
    if(sad(srcCr,offCr,destCr,dOffC,wrapC,8,8)<t)skipDct[5]=true;
   }
  }
  for(let i=0;i<6;i++){
   if(skipDct[i])this.blockLastIndex[i]=-1;
   else this.blockLastIndex[i]=this.quantize(blocks[i]!,i,qscale,intra);
  }
  if(intra)this.writeIntraMacroblock(slice,mbX,mbY);
  else this.writeInterMacroblock(slice,mbX,motionX,motionY);
  // mpv_reconstruct_mb for I and P pictures (frame_reconstruction_bitfield is 0 for intra-only streams).
  if(this.intraOnly)return;
  const dests:[Uint8Array,number,number][]=[[destY,dOffY,stride],[destY,dOffY+8,stride],[destY,dOffY+8*stride,stride],[destY,dOffY+8*stride+8,stride],[destCb,dOffC,uvStride],[destCr,dOffC,uvStride]];
  for(let i=0;i<6;i++){
   const [dest,off,ls]=dests[i]!,block=blocks[i]!;
   if(intra){this.unquantizeIntra(block,i,qscale);this.idctPut(block,dest,off,ls);}
   else if(this.blockLastIndex[i]!>=0){this.unquantizeInter(block,i,qscale);this.idctAdd(block,dest,off,ls);}
  }
 }
 /** mpeg_motion_internal for 16x16 frame prediction with the H.263 chroma vector (put, or put_no_rnd when no_rounding). */
 protected motion(destY:Uint8Array,destCb:Uint8Array,destCr:Uint8Array,dOffY:number,dOffC:number,ref:Planes,mx:number,my:number,mbX:number,mbY:number):void{
  const stride=this.stride,uvStride=this.uvStride,op=this.noRounding?putPixelsNoRnd:putPixels;
  const dxy=((my&1)<<1)|(mx&1),srcX=mbX*16+(mx>>1),srcY=mbY*16+(my>>1);
  const uvdxy=dxy|(my&2)|((mx&2)>>1),uvX=srcX>>1,uvY=srcY>>1;
  const hEdge=this.mbWidth*16,vEdge=this.mbHeight*16;
  let yData=ref.y,yOff=this.origin+srcY*stride+srcX,cbData=ref.cb,crData=ref.cr,cOff=this.uvOrigin+uvY*uvStride+uvX,crOff=cOff;
  if((srcX>>>0)>=Math.max(hEdge-(mx&1)-15,0)||(srcY>>>0)>=Math.max(vEdge-(my&1)-16+1,0)){
   const e=this.mcbuf;
   emulatedEdge(e,0,stride,{data:ref.y,stride,offset:this.origin},17,17,srcX,srcY,hEdge,vEdge);
   const ubuf=18*stride,vbuf=ubuf+10*uvStride;
   emulatedEdge(e,ubuf,uvStride,{data:ref.cb,stride:uvStride,offset:this.uvOrigin},9,9,uvX,uvY,hEdge>>1,vEdge>>1);
   emulatedEdge(e,vbuf,uvStride,{data:ref.cr,stride:uvStride,offset:this.uvOrigin},9,9,uvX,uvY,hEdge>>1,vEdge>>1);
   yData=e;yOff=0;cbData=e;cOff=ubuf;crData=e;crOff=vbuf;
  }
  op(destY,dOffY,yData,yOff,stride,16,16,dxy);
  op(destCb,dOffC,cbData,cOff,uvStride,8,8,uvdxy);
  op(destCr,dOffC,crData,crOff,uvStride,8,8,uvdxy);
 }
 /** dct_quantize_c with the H.263 biases (intra 0, inter -1/4), clip_coeffs and ff_block_permute; returns block_last_index. */
 protected quantize(block:Int16Array,n:number,qscale:number,intra:boolean):number{
  this.fdct(block);
  let startI:number,lastNonZero:number,bias:number;
  const qmat=this.qmat[qscale]!;
  if(intra){
   const q=(n<4?this.yDcScale:this.cDcScale)<<3;
   block[0]=Math.trunc((block[0]!+(q>>1))/q);
   startI=1;lastNonZero=0;bias=0;
  }else{startI=0;lastNonZero=-1;bias=-(1<<(QUANT_BIAS_SHIFT-2))*(1<<(QMAT_SHIFT-QUANT_BIAS_SHIFT));}
  const scan=this.scantable,threshold1=(1<<QMAT_SHIFT)-bias-1;
  for(let i=63;i>=startI;i--){
   const j=scan[i]!,level=block[j]!*qmat[j]!;
   if(level>threshold1||level< -threshold1){lastNonZero=i;break;}
   block[j]=0;
  }
  let max=0;
  for(let i=startI;i<=lastNonZero;i++){
   const j=scan[i]!;let level=block[j]!*qmat[j]!;
   if(level>threshold1||level< -threshold1){
    if(level>0){level=Math.floor((bias+level)/2097152);block[j]=level;}
    else{level=Math.floor((bias-level)/2097152);block[j]=-level;}
    max|=level;
   }else block[j]=0;
  }
  const overflow=this.variant.maxQcoeff<max;
  if(this.opts.dsp==='neon'&&lastNonZero>0){
   const temp=new Int16Array(64);
   for(let i=0;i<=lastNonZero;i++){const j=scan[i]!;temp[j]=block[j]!;block[j]=0;}
   for(let i=0;i<=lastNonZero;i++){const j=scan[i]!;block[this.permutation[j]!]=temp[j]!;}
  }
  if(overflow){
   const maxLevel=this.variant.maxQcoeff,minLevel=this.variant.minQcoeff;
   for(let i=intra?1:0;i<=lastNonZero;i++){const j=this.permutated[i]!,level=block[j]!;block[j]=level>maxLevel?maxLevel:level<minLevel?minLevel:level;}
  }
  return lastNonZero;
 }
 /** dct_unquantize_h263_intra (int16 stores). */
 protected unquantizeIntra(block:Int16Array,n:number,qscale:number):void{
  const qmul=qscale<<1,qadd=(qscale-1)|1;
  block[0]=block[0]!*(n<4?this.yDcScale:this.cDcScale);
  const count=this.acPredFlag?63:this.rasterEnd[this.blockLastIndex[n]!]!;
  for(let i=1;i<=count;i++){const level=block[i]!;if(level)block[i]=level<0?level*qmul-qadd:level*qmul+qadd;}
 }
 /** dct_unquantize_h263_inter (int16 stores). */
 protected unquantizeInter(block:Int16Array,n:number,qscale:number):void{
  const qmul=qscale<<1,qadd=(qscale-1)|1,count=this.rasterEnd[this.blockLastIndex[n]!]!;
  for(let i=0;i<=count;i++){const level=block[i]!;if(level)block[i]=level<0?level*qmul-qadd:level*qmul+qadd;}
 }

 /** mpeg4_encode_ac_coeffs from scan position i to last_index. */
 protected writeAc(pb:BitWriter,block:Int16Array,lastIndex:number,start:number,scan:Uint8Array,table:{bits:Uint32Array;len:Uint8Array}):void{
  let lastNonZero=start-1,i=start;
  for(;i<lastIndex;i++){
   const level=block[scan[i]!]!;
   if(level){
    const run=i-lastNonZero-1;
    if(level>=-64&&level<64){const index=uniIndex(0,run,level);pb.put(table.len[index]!,table.bits[index]!);}
    else pb.put(30,esc3(0,run,level));
    lastNonZero=i;
   }
  }
  const level=block[scan[i]!]!,run=i-lastNonZero-1;
  if(level>=-64&&level<64){const index=uniIndex(1,run,level);pb.put(table.len[index]!,table.bits[index]!);}
  else pb.put(30,esc3(1,run,level));
 }
 /** ff_h263_pred_motion for block 0. */
 protected predMotion(slice:Slice,mbX:number):[number,number]{
  const mv=this.shared.motionVal,b8=this.b8Stride,xy=this.blockIndex[0]!,at=(index:number)=>2*(index+4);
  const ax=mv[at(xy-1)]!,ay=mv[at(xy-1)+1]!;
  if(slice.firstSliceLine){
   if(mbX===slice.resyncMbX)return [0,0];
   if(mbX+1===slice.resyncMbX){
    const cx=mv[at(xy+2-b8)]!,cy=mv[at(xy+2-b8)+1]!;
    return mbX===0?[cx,cy]:[midPred(ax,0,cx),midPred(ay,0,cy)];
   }
   return [ax,ay];
  }
  const bx=mv[at(xy-b8)]!,by=mv[at(xy-b8)+1]!,cx=mv[at(xy+2-b8)]!,cy=mv[at(xy+2-b8)+1]!;
  return [midPred(ax,bx,cx),midPred(ay,by,cy)];
 }
 /** ff_h263_encode_motion. */
 protected motionCode(pb:BitWriter,val:number,fCode:number):void{
  if(val===0){pb.put(1,1);return;}
  const bitSize=fCode-1,range=1<<bitSize,bits=6+bitSize;
  val=(val<<(32-bits))>>(32-bits);
  const sign=val<0?1:0;if(val<0)val=-val;
  val--;
  const code=(val>>bitSize)+1,low=val&(range-1);
  pb.put(mvTab[2*code+1]!+1,(mvTab[2*code]!<<1)|sign);
  if(bitSize>0)pb.put(bitSize,low);
 }
 /** mpeg4_encode_mb for an inter macroblock of a P-frame (16x16, no dquant, no B-frames to check for the skip). */
 protected writeInterMacroblock(slice:Slice,mbX:number,motionX:number,motionY:number):void{
  const pb=slice.pb;
  let cbp=0;
  for(let i=0;i<6;i++)if(this.blockLastIndex[i]!>=0)cbp|=1<<(5-i);
  if((cbp|motionX|motionY)===0){pb.put(1,1);return;}
  pb.put(1,0);
  const cbpc=cbp&3,cbpy=(cbp>>2)^0xf;
  pb.put(h263InterMcbpcBits[cbpc]!,h263InterMcbpcCode[cbpc]!);
  pb.put(h263CbpyTab[2*cbpy+1]!,h263CbpyTab[2*cbpy]!);
  const [predX,predY]=this.predMotion(slice,mbX);
  this.motionCode(pb,motionX-predX,this.shared.fCode);
  this.motionCode(pb,motionY-predY,this.shared.fCode);
  for(let n=0;n<6;n++){
   const last=this.blockLastIndex[n]!;
   if(last>=0)this.writeAc(pb,this.blocks[n]!,last,0,this.permutated,uniInter);
  }
 }
 /** mpeg4_pred_dc. */
 protected predDc(slice:Slice,n:number):{pred:number;dir:number}{
  const base=this.b8Stride+1,dc=slice.dcVal,at=base+this.blockIndex[n]!,wrap=n<4?this.b8Stride:this.mbStride;
  const a=dc[at-1]!,b=dc[at-1-wrap]!,c=dc[at-wrap]!;
  return Math.abs(a-b)<Math.abs(b-c)?{pred:c,dir:1}:{pred:a,dir:0};
 }
 /** get_block_rate over the intra AC coefficients. */
 protected blockRate(block:Int16Array,lastIndex:number,scan:Uint8Array):number{
  let last=0,rate=0;
  for(let j=1;j<=lastIndex;j++){
   const level=block[scan[j]!]!;
   if(level){
    if(level>=-64&&level<64)rate+=uniIntra.len[uniIndex(j<lastIndex?0:1,j-last-1,level)]!;
    else rate+=30;
    last=j;
   }
  }
  return rate;
 }
 /** decide_ac_pred (every macroblock of a picture has the same qscale: no rescaling); returns ac_pred. */
 protected decideAcPred(slice:Slice,dir:number[],scans:Uint8Array[],zigzagLastIndex:Int32Array):boolean{
  const blocks=this.blocks,perm=this.permutation,ac=slice.acVal,base=this.b8Stride+1;
  let score=0;
  zigzagLastIndex.set(this.blockLastIndex);
  for(let n=0;n<6;n++){
   const block=blocks[n]!;
   score-=this.blockRate(block,this.blockLastIndex[n]!,this.permutated);
   const own=16*(base+this.blockIndex[n]!);
   if(dir[n]){
    const top=own-16*(n<4?this.b8Stride:this.mbStride);
    for(let i=1;i<8;i++){const level=block[perm[i]!]!;block[perm[i]!]=level-ac[top+i+8]!;ac[own+i]=block[perm[i<<3]!]!;ac[own+i+8]=level;}
    scans[n]=this.permutatedH;
   }else{
    const left=own-16;
    for(let i=1;i<8;i++){const level=block[perm[i<<3]!]!;block[perm[i<<3]!]=level-ac[left+i]!;ac[own+i]=level;ac[own+i+8]=block[perm[i]!]!;}
    scans[n]=this.permutatedV;
   }
   let i=63;for(;i>0;i--)if(block[scans[n]![i]!])break;
   this.blockLastIndex[n]=i;
   score+=this.blockRate(block,i,scans[n]!);
  }
  if(score<0)return true;
  this.restoreAcCoeffs(slice,dir,scans,zigzagLastIndex);
  return false;
 }
 /** restore_ac_coeffs. */
 protected restoreAcCoeffs(slice:Slice,dir:number[],scans:Uint8Array[],zigzagLastIndex:Int32Array):void{
  const perm=this.permutation,ac=slice.acVal,base=this.b8Stride+1;
  this.blockLastIndex.set(zigzagLastIndex);
  for(let n=0;n<6;n++){
   const block=this.blocks[n]!,own=16*(base+this.blockIndex[n]!);
   scans[n]=this.permutated;
   if(dir[n])for(let i=1;i<8;i++)block[perm[i]!]=ac[own+i+8]!;
   else for(let i=1;i<8;i++)block[perm[i<<3]!]=ac[own+i]!;
  }
 }
 /** mpeg4_encode_mb for an intra macroblock (I or P picture). */
 protected writeIntraMacroblock(slice:Slice,mbX:number,mbY:number):void{
  void mbX;void mbY;
  const pb=slice.pb,blocks=this.blocks,dc=slice.dcVal,base=this.b8Stride+1;
  const dcDiff=[0,0,0,0,0,0],dir=[0,0,0,0,0,0];
  for(let i=0;i<6;i++){
   const p=this.predDc(slice,i),scale=i<4?this.yDcScale:this.cDcScale;
   dir[i]=p.dir;
   const pred=Math.floor((p.pred+(scale>>1))/scale);
   dcDiff[i]=blocks[i]![0]!-pred;
   dc[base+this.blockIndex[i]!]=Math.min(Math.max(blocks[i]![0]!*scale,0),2047);
  }
  const scans:Uint8Array[]=[this.permutated,this.permutated,this.permutated,this.permutated,this.permutated,this.permutated];
  const zigzagLastIndex=new Int32Array(6);
  this.acPredFlag=this.opts.acPred?this.decideAcPred(slice,dir,scans,zigzagLastIndex):false;
  let cbp=0;
  for(let i=0;i<6;i++)if(this.blockLastIndex[i]!>=1)cbp|=1<<(5-i);
  const cbpc=cbp&3;
  if(this.pictType===PICT_I)pb.put(h263IntraMcbpcBits[cbpc]!,h263IntraMcbpcCode[cbpc]!);
  else{pb.put(1,0);pb.put(h263InterMcbpcBits[cbpc+4]!,h263InterMcbpcCode[cbpc+4]!);}
  pb.put(1,this.acPredFlag?1:0);
  const cbpy=cbp>>2;
  pb.put(h263CbpyTab[2*cbpy+1]!,h263CbpyTab[2*cbpy]!);
  for(let n=0;n<6;n++){
   const level=dcDiff[n]!+256;
   if(n<4)pb.put(uniDc.lumLen[level]!,uniDc.lumBits[level]!);
   else pb.put(uniDc.chromLen[level]!,uniDc.chromBits[level]!);
   const last=this.blockLastIndex[n]!;
   if(last>0)this.writeAc(pb,blocks[n]!,last,1,scans[n]!,uniIntra);
  }
  if(this.acPredFlag)this.restoreAcCoeffs(slice,dir,scans,zigzagLastIndex);
 }
}
