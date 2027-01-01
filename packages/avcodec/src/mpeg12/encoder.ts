// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-1 and MPEG-2 video encoders for 8-bit 4:2:0 progressive pictures, adapted from the pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8) sources with their default options:
// - libavcodec/mpeg12enc.c: encode_init (profile/level, find_frame_rate_index, the MPEG-1 slice layout past row 174),
//   mpeg1_encode_sequence_header (sequence, sequence extension and GOP headers), mpeg1_encode_picture_header,
//   ff_mpeg1_encode_slice_header, mpeg1_encode_mb_internal, mpeg1_encode_block, encode_dc, mpeg1_encode_motion,
//   encode_mb_skip_run and the uni VLC/DC tables
// - libavcodec/mpegvideo_enc.c: ff_mpv_encode_init, ff_convert_matrix, update_qscale, load_input_picture,
//   set_bframe_chain_length (b_strategy 0), select_input_picture, frame_start, frame_end, ff_mpv_encode_picture,
//   encode_picture, estimate_qp, set_frame_distances, encode_thread (rtp/slice structure), encode_mb_internal,
//   mpv_reconstruct_mb, clip_coeffs, dct_quantize_c, ff_block_permute, merge_context_after_me/encode
// - libavcodec/mpegvideo.c (ff_mpv_init_context_frame slice split, ff_mpv_init_duplicate_contexts) and
//   libavcodec/mpegvideo_motion.c (mpeg_motion_internal for 16x16 frame prediction)
// The forward DCT is ff_fdct_neon (dct=auto on the darwin-arm64 reference) or ff_jpeg_fdct_islow_8 (-cpuflags 0), the
// reconstruction IDCT ff_simple_idct_{put,add}_neon with FF_IDCT_PERM_PARTTRANS or the C simple IDCT.
// Copyright (c) 2000-2004 Fabrice Bellard, Michael Niedermayer. See ../../NOTICE-MPEG12-ENCODER.
import {fdctNeon,jpegFdctIslow8} from '../mjpeg-fdct.js';
import {mjpegIdctPermutation,simpleIdctAddC,simpleIdctAddNeon,simpleIdctPutC,simpleIdctPutNeon} from '../mjpeg-idct.js';
import {zigzagDirect} from '../mjpeg-tables.js';
import {avgPixels,diffPixels,drawEdgesBottomRight,emulatedEdge,getPixels,putPixels,sad} from './dsp.js';
import {bestFcode,CANDIDATE_MB_TYPE_BACKWARD,CANDIDATE_MB_TYPE_BIDIR,CANDIDATE_MB_TYPE_FORWARD,CANDIDATE_MB_TYPE_INTER,CANDIDATE_MB_TYPE_INTRA,fixLongMvs,MotionEstimator,mvIndex} from './motion.js';
import type {MotionShared} from './motion.js';
import {RateControl} from './ratecontrol.js';
import {dcChromaBits,dcChromaCode,dcLumBits,dcLumCode,mbAddrIncrTable,mbMotionVectorTable,mbPatTable,mpeg12FrameRates,mpeg12Level,mpeg12Run,MPEG12_RL_NB_ELEMS,mpeg1Aspect,mpeg1DefaultIntraMatrix,mpeg1VlcTable,mpeg2Aspect,mpeg2VlcTable} from './tables.js';

export class Mpeg12EncoderError extends Error {
 /** exitCode: the ffmpeg exit status of the failure (AVERROR(EINVAL) is 234). */
 constructor(message:string,readonly exitCode=234){super(message);this.name='Mpeg12EncoderError';}
}
export type Mpeg12Codec='mpeg1video'|'mpeg2video';
export interface Mpeg12EncoderOptions {
 readonly codec:Mpeg12Codec;
 readonly width:number;readonly height:number;
 /** avctx->time_base (the encoder clock, one tick per frame for the CFR paths). */
 readonly timeBase:{readonly num:number;readonly den:number};
 /** avctx->framerate (get_fps of the rate control). */
 readonly frameRate:{readonly num:number;readonly den:number};
 /** avctx->sample_aspect_ratio; 0/x means unknown (written as 1:1). */
 readonly sampleAspectRatio:{readonly num:number;readonly den:number};
 /** avctx->bit_rate (default 200000). */
 readonly bitRate:number;
 /** avctx->bit_rate_tolerance (default 4000000). */
 readonly bitRateTolerance:number;
 /** AV_CODEC_FLAG_QSCALE with global_quality (the lambda), or null for the default rate control. */
 readonly globalQuality:number|null;
 readonly qmin:number;readonly qmax:number;
 /** avctx->gop_size (default 12). */
 readonly gopSize:number;
 /** avctx->max_b_frames (default 0). */
 readonly maxBFrames:number;
 /** avctx->thread_count after the slice-thread initialisation (the number of slice contexts before clamping). */
 readonly threads:number;
 /** MPEG-2 intra_vlc. */
 readonly intraVlc:boolean;
 /** AV_CODEC_FLAG_CLOSED_GOP. */
 readonly closedGop:boolean;
 /** AV_CODEC_FLAG_BITEXACT: the MPEG-2 intra dequantizer with mismatch control. */
 readonly bitexact:boolean;
 /** 'neon' on the darwin-arm64 reference (dct/idct auto), 'c' without NEON (-cpuflags 0). */
 readonly dsp:'neon'|'c';
 /** avctx->color_primaries, color_trc and colorspace (AVCOL_* values, 2 unspecified): any specified value makes MPEG-2 write a sequence_display_extension (seq_disp_ext auto). */
 readonly colorPrimaries?:number;readonly colorTrc?:number;readonly colorspace?:number;
}
export interface Mpeg12Frame {
 readonly planes:readonly [Uint8Array,Uint8Array,Uint8Array];
 readonly linesizes:readonly [number,number,number];
 /** pts in timeBase. */
 readonly pts:number;
}
export interface Mpeg12Packet {readonly data:Uint8Array;readonly pts:number;readonly dts:number;readonly key:boolean;readonly pictType:'I'|'P'|'B'}

const PICT_I=1,PICT_P=2,PICT_B=3;
const FF_LAMBDA_SHIFT=7,FF_LAMBDA_SCALE=1<<FF_LAMBDA_SHIFT;
const QMAT_SHIFT=21,QUANT_BIAS_SHIFT=8;
const MPVENC_MAX_B_FRAMES=16,MAX_THREADS=32;
const MV_DIR_FORWARD=1,MV_DIR_BACKWARD=2;
const SEQ_START_CODE=0x1b3,GOP_START_CODE=0x1b8,PICTURE_START_CODE=0x100,SLICE_MIN_START_CODE=0x101,SLICE_MAX_START_CODE=0x1af,EXT_START_CODE=0x1b5;

/** put_bits.h: a big-endian bit writer. */
class BitWriter {
 private data:Uint8Array;private length=0;private acc=0;private bits=0;
 constructor(capacity:number,private readonly limit:number){this.data=new Uint8Array(Math.max(64,Math.min(capacity,limit)));}
 private byte(value:number):void{
  if(this.length>=this.data.length){if(this.length>=this.limit)throw new Mpeg12EncoderError('encoded frame too large',1);const next=new Uint8Array(Math.min(this.limit,this.data.length*2));next.set(this.data);this.data=next;}
  this.data[this.length++]=value;
 }
 put(count:number,value:number):void{
  if(count>24){this.put(count-16,Math.floor(value/65536));this.put(16,value&0xffff);return;}
  this.acc=(this.acc*(1<<count))+(value&((1<<count)-1))>>>0;this.bits+=count;
  while(this.bits>=8){this.bits-=8;this.byte((this.acc>>>this.bits)&0xff);this.acc&=(1<<this.bits)-1;}
 }
 putSigned(count:number,value:number):void{this.put(count,value&((1<<count)-1));}
 /** align_put_bits / flush_put_bits: zero bits up to the next byte. */
 align():void{if(this.bits)this.put(8-this.bits,0);}
 get bitCount():number{return this.length*8+this.bits;}
 get byteCount():number{return this.length;}
 append(other:BitWriter):void{const bytes=other.bytes();for(const value of bytes)this.byte(value);}
 bytes():Uint8Array{if(this.bits)throw new Error('Unaligned MPEG bit writer');return this.data.subarray(0,this.length);}
 reset():void{this.length=0;this.acc=0;this.bits=0;}
}

interface Picture {
 readonly y:Uint8Array;readonly cb:Uint8Array;readonly cr:Uint8Array;
 pts:number;displayNumber:number;codedNumber:number;pictType:number;key:boolean;
 /** Reconstructed planes (frame_reconstruction_bitfield covers I and P). */
 recon:{y:Uint8Array;cb:Uint8Array;cr:Uint8Array}|null;
}
/** The per-slice MPVEncContext state of encode_thread. */
interface Slice {
 readonly me:MotionEstimator;
 startMbY:number;endMbY:number;
 readonly pb:BitWriter;
 readonly lastDc:Int32Array;
 readonly lastMv:Int32Array;
 mbSkipRun:number;lastMvDir:number;resyncMbX:number;resyncMbY:number;
}
/** ff_mpeg1_aspect[i] rounded to binary32: the float division and subtraction of mpeg1_encode_sequence_header. */
function aspectRatioInfo(codec:Mpeg12Codec,sar:{num:number;den:number},width:number,height:number):number{
 let num=sar.num,den=sar.den;
 if(num===0||den===0){num=1;den=1;}
 let best=9223372036854775807n,info=0;
 for(let i=1;i<15;i++){
  let error=(BigInt(num)*(1n<<32n))/BigInt(den);
  if(codec==='mpeg1video'||i<=1){
   // error -= (1LL << 32) / ff_mpeg1_aspect[i]: int64 converts to float on both sides of the subtraction.
   const q=Math.fround(4294967296/mpeg1Aspect[i]!),value=Math.fround(Math.fround(Number(error))-q);
   error=BigInt(Math.trunc(value));
  }else{
   const a=mpeg2Aspect[i];
   // Codes 5..14 are 0/1 ratios, which subtract nothing.
   if(a&&a[0]!==0)error-=(1n<<32n)*BigInt(a[0])*BigInt(height)/BigInt(width)/BigInt(a[1]);
  }
  if(error<0n)error=-error;
  if(error-2n<=best){best=error;info=i;}
 }
 return info;
}
const gcd=(a:number,b:number):number=>{a=Math.abs(a);b=Math.abs(b);while(b){[a,b]=[b,a%b];}return a;};
/** av_nearer_q(q, q1, q2): 1 if q1 is nearer to q, -1 if q2 is, 0 on a tie (sign(mid - q) * sign(q2 - q1)). */
function nearer(q:[number,number],q1:[number,number],q2:[number,number]):number{
 const a=BigInt(q1[0])*BigInt(q2[1])+BigInt(q2[0])*BigInt(q1[1]),b=2n*BigInt(q1[1])*BigInt(q2[1]);
 const mid=a*BigInt(q[1])-BigInt(q[0])*b,side=mid>0n?1:mid<0n?-1:0;
 const order=BigInt(q2[0])*BigInt(q1[1])-BigInt(q1[0])*BigInt(q2[1]);
 return side*(order>0n?1:order<0n?-1:0);
}
/** find_frame_rate_index: the rate code and MPEG-2 extension for avctx->time_base (strict compliance normal). */
export function mpeg12FrameRateIndex(codec:Mpeg12Codec,timeBase:{num:number;den:number}):{index:number;ext:[number,number]}|null{
 const target:[number,number]=[timeBase.den,timeBase.num];
 let best:[number,number]=[0,0],index=0,ext:[number,number]=[1,1];
 for(let i=1;i<9;i++){
  for(let en=1;en<=4;en++)for(let ed=1;ed<=32;ed++){
   const base=mpeg12FrameRates[i]!;
   if(codec!=='mpeg2video'&&(ed!==1||en!==1))continue;
   if(gcd(ed,en)!==1)continue;
   let qn=en*base[0],qd=ed*base[1];const g=gcd(qn,qd);qn/=g;qd/=g;
   const q:[number,number]=[qn,qd];
   if(best[0]===0||nearer(target,best,q)<0||en===1&&ed===1&&nearer(target,best,q)===0){best=q;index=i;ext=[en,ed];}
  }
 }
 return BigInt(target[0])*BigInt(best[1])===BigInt(best[0])*BigInt(target[1])?{index,ext}:null;
}

/** The MPEG-1/2 encoder (MPVMainEncContext with MPEG12EncContext) for one stream. */
export class Mpeg12VideoEncoder {
 readonly mbWidth:number;readonly mbHeight:number;readonly mbNum:number;
 private readonly opts:Mpeg12EncoderOptions;
 private readonly mpeg2:boolean;
 private readonly stride:number;private readonly uvStride:number;private readonly rows:number;
 private readonly shared:MotionShared;
 private readonly slices:Slice[]=[];
 private readonly rc:RateControl|null;
 private readonly frameRateIndex:number;private readonly frameRateExt:[number,number];
 private readonly aspectInfo:number;
 private readonly vbvBufferSize:number;
 private readonly level:number;
 private readonly intraOnly:boolean;private readonly gopSize:number;
 private readonly permutation:Uint8Array;private readonly scantable:Uint8Array;private readonly permutated:Uint8Array;
 private readonly intraMatrix=new Uint16Array(64);private readonly interMatrix=new Uint16Array(64);
 private readonly qIntra:Int32Array[]=[];private readonly qInter:Int32Array[]=[];
 private readonly minQcoeff:number;private readonly maxQcoeff:number;
 private readonly fdct:(block:Int16Array)=>void;
 private readonly idctPut:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 private readonly idctAdd:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 private readonly blocks:Int16Array[]=[];private readonly blockLastIndex=new Int32Array(6);
 private readonly ebuf:Uint8Array;private readonly predY:Uint8Array;private readonly predC:[Uint8Array,Uint8Array];
 private readonly inputPicture:(Picture|null)[]=new Array(MPVENC_MAX_B_FRAMES+1).fill(null);
 private readonly reordered:(Picture|null)[]=new Array(MPVENC_MAX_B_FRAMES+1).fill(null);
 private lastPic:Picture|null=null;private nextPic:Picture|null=null;private cur:Picture|null=null;
 private inputPictureNumber=0;private codedPictureNumber=0;private pictureInGopNumber=0;
 private userSpecifiedPts:number|null=null;private dtsDelta=0;private reorderedPts=0;
 private pictType=PICT_I;private qscale=1;private lambda=0;private lambda2=0;
 private readonly lastLambdaFor=new Int32Array(5);private lastNonBPictType=0;
 private time=0;private lastNonBTime=0;
 private gopPictureNumber=0;private pictureNumber=0;
 private mbVarSum=0;private mcMbVarSum=0;private quality=0;
 constructor(options:Mpeg12EncoderOptions,limits:{readonly maxPacketBytes:number}){
  this.opts=options;this.mpeg2=options.codec==='mpeg2video';
  const {width,height}=options;
  const maxSize=this.mpeg2?16383:4095;
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1)throw new Mpeg12EncoderError('Invalid MPEG video dimensions');
  if(width>maxSize||height>maxSize)throw new Mpeg12EncoderError(`${this.mpeg2?'MPEG-2 video':'MPEG-1 video'} does not support resolutions above ${maxSize}x${maxSize}`);
  if((width&0xfff)===0&&(height&0xfff)===1)throw new Mpeg12EncoderError('Width / Height is invalid for MPEG2');
  if((width&0xfff)===0||(height&0xfff)===0)throw new Mpeg12EncoderError("Width or Height are not allowed to be multiples of 4096\nadd '-strict -1' if you want to use them anyway.");
  this.level=width<=720&&height<=576?8:width<=1440?6:4;
  if(!Number.isInteger(options.maxBFrames)||options.maxBFrames<0||options.maxBFrames>MPVENC_MAX_B_FRAMES)throw new Mpeg12EncoderError('Invalid number of B-frames');
  if(options.qmin>options.qmax||options.qmin<=0)throw new Mpeg12EncoderError('qmin and or qmax are invalid, they must be 0 < min <= max');
  const g=gcd(options.timeBase.den,options.timeBase.num),timeBase={num:options.timeBase.num/g,den:options.timeBase.den/g};
  let gopSize=options.gopSize;if(gopSize>600)gopSize=600;
  this.intraOnly=gopSize<=1;this.gopSize=this.intraOnly?12:gopSize;
  this.mbWidth=(width+15)>>4;this.mbHeight=(height+15)>>4;this.mbNum=this.mbWidth*this.mbHeight;
  this.stride=16*this.mbWidth+32;this.uvStride=this.stride>>1;this.rows=16*this.mbHeight+16;
  this.minQcoeff=this.mpeg2?-2047:-255;this.maxQcoeff=this.mpeg2?2047:255;
  const rate=mpeg12FrameRateIndex(options.codec,timeBase);
  if(!rate)throw new Mpeg12EncoderError(`MPEG-1/2 does not support ${timeBase.den}/${timeBase.num} fps`);
  this.frameRateIndex=rate.index;this.frameRateExt=rate.ext;
  this.opts={...options,timeBase};
  this.aspectInfo=aspectRatioInfo(options.codec,options.sampleAspectRatio,width,height);
  // VBV: scaled so that a VCD has the 40 kilobyte buffer (av_rescale_rnd rounding to zero).
  this.vbvBufferSize=Math.floor((Number(BigInt(options.bitRate)*20n/575964n)*8*1024+16383)/16384);
  // Slices: ff_mpv_init_context_frame clamps the context count to the macroblock rows.
  let nbSlices=Math.max(1,options.threads);
  if(nbSlices>MAX_THREADS||nbSlices>this.mbHeight)nbSlices=Math.min(MAX_THREADS,this.mbHeight);
  this.shared={mbWidth:this.mbWidth,mbHeight:this.mbHeight,mbStride:this.mbWidth+1,b8Stride:this.mbWidth*2+1,stride:this.stride,isMpeg2:this.mpeg2,
   pictType:PICT_I,fCode:1,bCode:1,ppTime:0,pbTime:0,
   pMvTable:this.mvTable(),bForwMvTable:this.mvTable(),bBackMvTable:this.mvTable(),bBidirForwMvTable:this.mvTable(),bBidirBackMvTable:this.mvTable(),
   mbType:new Int32Array((this.mbWidth+1)*this.mbHeight),mbVar:new Int32Array((this.mbWidth+1)*this.mbHeight),mcMbVar:new Int32Array((this.mbWidth+1)*this.mbHeight),mbMean:new Uint8Array((this.mbWidth+1)*this.mbHeight),
   motionVal:new Int16Array(0),source:null,last:null,next:null};
  for(let i=0;i<nbSlices;i++){
   const startMbY=nbSlices>1?Math.floor((this.mbHeight*i+(nbSlices>>1))/nbSlices):0,endMbY=nbSlices>1?Math.floor((this.mbHeight*(i+1)+(nbSlices>>1))/nbSlices):this.mbHeight;
   this.slices.push({me:new MotionEstimator(this.shared),startMbY,endMbY,pb:new BitWriter(4096,limits.maxPacketBytes),lastDc:new Int32Array(3),lastMv:new Int32Array(8),mbSkipRun:0,lastMvDir:0,resyncMbX:0,resyncMbY:0});
  }
  // MPEG-1 start codes stop at row 174: the last context takes every row from there, the others share rows 0..174.
  if(!this.mpeg2&&this.slices[nbSlices-1]!.startMbY>SLICE_MAX_START_CODE-SLICE_MIN_START_CODE){
   const mbHeight=SLICE_MAX_START_CODE-SLICE_MIN_START_CODE,n=nbSlices-1;
   this.slices[n]!.startMbY=mbHeight;
   for(let i=0;i<n;i++){this.slices[i]!.startMbY=Math.floor((mbHeight*i+(n>>1))/n);this.slices[i]!.endMbY=Math.floor((mbHeight*(i+1)+(n>>1))/n);}
  }
  this.rc=options.globalQuality===null?new RateControl({bitRate:options.bitRate,bitRateTolerance:options.bitRateTolerance,fps:options.frameRate,lmin:2*118,lmax:31*118,mbNum:this.mbNum,intraOnly:this.intraOnly}):null;
  const neon=options.dsp==='neon';
  this.fdct=neon?fdctNeon:jpegFdctIslow8;
  this.idctPut=neon?simpleIdctPutNeon:simpleIdctPutC;this.idctAdd=neon?simpleIdctAddNeon:simpleIdctAddC;
  this.permutation=mjpegIdctPermutation(neon?'neon':'c');this.scantable=zigzagDirect;this.permutated=new Uint8Array(64);
  for(let i=0;i<64;i++)this.permutated[i]=this.permutation[this.scantable[i]!]!;
  for(let i=0;i<64;i++){const j=this.permutation[i]!;this.intraMatrix[j]=mpeg1DefaultIntraMatrix[i]!;this.interMatrix[j]=16;}
  // ff_convert_matrix: qmat[qscale][i] = (2 << QMAT_SHIFT) / (qscale2 * matrix[perm[i]]) for every fdct of this path.
  for(let q=0;q<=31;q++){
   const intra=new Int32Array(64),inter=new Int32Array(64);
   if(q>=options.qmin)for(let i=0;i<64;i++){const j=this.permutation[i]!;intra[i]=Math.floor(4194304/(2*q*this.intraMatrix[j]!));inter[i]=Math.floor(4194304/(2*q*this.interMatrix[j]!));}
   this.qIntra.push(intra);this.qInter.push(inter);
  }
  for(let i=0;i<6;i++)this.blocks.push(new Int16Array(64));
  this.ebuf=new Uint8Array(16*this.stride+8*this.uvStride+32);
  this.predY=new Uint8Array(this.stride*16);this.predC=[new Uint8Array(this.uvStride*8),new Uint8Array(this.uvStride*8)];
 }
 private mvTable():Int16Array{return new Int16Array(2*((this.mbHeight+2)*(this.mbWidth+1)+1));}
 /** The stream's encoding delay in frames (avctx->delay). */
 get delay():number{return this.opts.maxBFrames+1;}
 /** The number of slice contexts after clamping. */
 get sliceCount():number{return this.slices.length;}
 /** Bytes resident in the encoder's picture buffers for `pictures` queued pictures. */
 static pictureBytes(width:number,height:number):number{const mbw=(width+15)>>4,mbh=(height+15)>>4,stride=16*mbw+32,rows=16*mbh+16;return stride*rows*3/2;}

 /** load_input_picture: copies the frame into an aligned picture with the right and bottom edges replicated. */
 private loadPicture(frame:Mpeg12Frame):Picture{
  const {width,height}=this.opts,stride=this.stride,uvStride=this.uvStride,rows=this.rows;
  const y=new Uint8Array(stride*rows),cb=new Uint8Array(uvStride*(rows>>1)),cr=new Uint8Array(uvStride*(rows>>1));
  const cw=(width+1)>>1,ch=(height+1)>>1;
  const copy=(dst:Uint8Array,dstStride:number,src:Uint8Array,srcStride:number,w:number,h:number)=>{for(let r=0;r<h;r++)dst.set(src.subarray(r*srcStride,r*srcStride+w),r*dstStride);};
  copy(y,stride,frame.planes[0],frame.linesizes[0],width,height);
  copy(cb,uvStride,frame.planes[1],frame.linesizes[1],cw,ch);
  copy(cr,uvStride,frame.planes[2],frame.linesizes[2],cw,ch);
  if((width&15)||(height&15)){
   drawEdgesBottomRight({data:y,stride,offset:0},width,height,16,16);
   drawEdgesBottomRight({data:cb,stride:uvStride,offset:0},cw,ch,8,8);
   drawEdgesBottomRight({data:cr,stride:uvStride,offset:0},cw,ch,8,8);
  }
  return {y,cb,cr,pts:frame.pts,displayNumber:0,codedNumber:0,pictType:0,key:false,recon:null};
 }
 private loadInput(frame:Mpeg12Frame|null):void{
  let encodingDelay=this.opts.maxBFrames?this.opts.maxBFrames:1,flushOffset=1,pic:Picture|null=null;
  if(frame){
   const pts=frame.pts,display=this.inputPictureNumber++;
   if(this.userSpecifiedPts!==null){
    const last=this.userSpecifiedPts;
    if(pts<=last)throw new Mpeg12EncoderError(`Invalid pts (${pts}) <= last (${last})`);
    if(display===1)this.dtsDelta=pts-last;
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
 private setBframeChainLength():void{
  const input=this.inputPicture;
  if(this.reordered[0]||!input[0])return;
  if(!this.nextPic||this.intraOnly){
   this.reordered[0]=input[0];input[0]=null;this.reordered[0].pictType=PICT_I;this.reordered[0].codedNumber=this.codedPictureNumber++;
   return;
  }
  let bFrames=this.opts.maxBFrames;
  while(bFrames&&!input[bFrames])bFrames--;
  for(let i=bFrames-1;i>=0;i--){const type=input[i]!.pictType;if(type&&type!==PICT_B)bFrames=i;}
  if(this.pictureInGopNumber+bFrames>=this.gopSize){
   if(this.opts.closedGop)bFrames=0;
   input[bFrames]!.pictType=PICT_I;
  }
  if(this.opts.closedGop&&bFrames&&input[bFrames]!.pictType===PICT_I)bFrames--;
  const chosen=input[bFrames]!;
  this.reordered[0]=chosen;input[bFrames]=null;
  if(chosen.pictType!==PICT_I)chosen.pictType=PICT_P;
  chosen.codedNumber=this.codedPictureNumber++;
  for(let i=0;i<bFrames;i++){
   const b=input[i]!;this.reordered[i+1]=b;input[i]=null;b.pictType=PICT_B;b.codedNumber=this.codedPictureNumber++;
  }
 }
 private selectInput():Picture|null{
  for(let i=1;i<=MPVENC_MAX_B_FRAMES;i++)this.reordered[i-1]=this.reordered[i]!;
  this.reordered[MPVENC_MAX_B_FRAMES]=null;
  this.setBframeChainLength();
  const pic=this.reordered[0];
  if(!pic)return null;
  this.reordered[0]=null;this.pictureNumber=pic.displayNumber;
  return pic;
 }
 /** update_qscale for the linear quantizer. */
 private updateQscale():void{
  this.qscale=Math.min(Math.max((this.lambda*139+FF_LAMBDA_SCALE*64)>>(FF_LAMBDA_SHIFT+7),this.opts.qmin),this.opts.qmax);
  this.lambda2=(this.lambda*this.lambda+(FF_LAMBDA_SCALE>>1))>>FF_LAMBDA_SHIFT;
 }

 /** ff_mpv_encode_picture with one input frame (or null to drain); returns the packet it produces, if any. */
 encode(frame:Mpeg12Frame|null,signal?:AbortSignal):Mpeg12Packet|null{
  this.pictureInGopNumber++;
  this.loadInput(frame);
  const pic=this.selectInput();
  if(!pic){if(this.rc)this.rc.frameBits=0;return null;}
  this.cur=pic;this.pictType=pic.pictType;
  // frame_start
  if(this.pictType!==PICT_B){this.lastPic=this.nextPic;this.nextPic=pic;}
  const main=this.slices[0]!.pb;
  for(const slice of this.slices)slice.pb.reset();
  this.encodePicture(signal);
  // frame_end
  this.lastLambdaFor[this.pictType]=this.quality;
  if(this.pictType!==PICT_B)this.lastNonBPictType=this.pictType;
  main.align();
  const data=main.bytes().slice(),frameBits=data.length*8;
  if(this.rc){this.rc.frameBits=frameBits;this.rc.totalBits+=frameBits;this.rc.lastPictType=this.pictType;}
  let dts:number;
  if(this.pictType!==PICT_B){
   dts=pic.codedNumber?this.reorderedPts:pic.pts-this.dtsDelta;
   this.reorderedPts=pic.pts;
  }else dts=pic.pts;
  // The B-frame input is not a reference: release its planes once it is coded.
  const packet:Mpeg12Packet={data,pts:pic.pts,dts,key:pic.key,pictType:this.pictType===PICT_I?'I':this.pictType===PICT_P?'P':'B'};
  this.cur=null;
  return packet;
 }
 /** encode_picture. */
 private encodePicture(signal?:AbortSignal):void{
  const pic=this.cur!,s=this.shared,opts=this.opts;
  // set_frame_distances
  this.time=pic.pts*opts.timeBase.num;
  if(this.pictType===PICT_B)s.pbTime=s.ppTime-(this.lastNonBTime-this.time);
  else{s.ppTime=this.time-this.lastNonBTime;this.lastNonBTime=this.time;}
  if(opts.globalQuality===null){
   this.lambda=this.pictType===PICT_B?this.lastLambdaFor[PICT_B]!:this.lastLambdaFor[this.lastNonBPictType]!;
   this.updateQscale();
  }
  s.pictType=this.pictType;s.source={y:pic.y,stride:this.stride};s.last=this.lastPic?.recon?{y:this.lastPic.recon.y,stride:this.stride}:null;s.next=this.nextPic?.recon&&this.pictType===PICT_B?{y:this.nextPic.recon.y,stride:this.stride}:null;
  for(const slice of this.slices){slice.me.lambda=this.lambda;slice.me.lambda2=this.lambda2;slice.me.initPicture();slice.me.startMbY=slice.startMbY;slice.me.endMbY=slice.endMbY;}
  s.motionVal=new Int16Array(2*(s.b8Stride*2*this.mbHeight+8));
  if(this.pictType!==PICT_I){
   for(const slice of this.slices){
    const me=slice.me;me.firstSliceLine=true;
    for(let mbY=slice.startMbY;mbY<slice.endMbY;mbY++){
     signal?.throwIfAborted();
     for(let mbX=0;mbX<this.mbWidth;mbX++){if(this.pictType===PICT_B)me.estimateBFrame(mbX,mbY);else me.estimateP(mbX,mbY);}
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
   s.fCode=bestFcode(s,s.pMvTable,CANDIDATE_MB_TYPE_INTER,this.mbNum);
   fixLongMvs(s,s.pMvTable,s.fCode,CANDIDATE_MB_TYPE_INTER,false);
  }else if(this.pictType===PICT_B){
   s.fCode=Math.max(bestFcode(s,s.bForwMvTable,CANDIDATE_MB_TYPE_FORWARD,this.mbNum),bestFcode(s,s.bBidirForwMvTable,CANDIDATE_MB_TYPE_BIDIR,this.mbNum));
   s.bCode=Math.max(bestFcode(s,s.bBackMvTable,CANDIDATE_MB_TYPE_BACKWARD,this.mbNum),bestFcode(s,s.bBidirBackMvTable,CANDIDATE_MB_TYPE_BIDIR,this.mbNum));
   fixLongMvs(s,s.bForwMvTable,s.fCode,CANDIDATE_MB_TYPE_FORWARD,true);
   fixLongMvs(s,s.bBackMvTable,s.bCode,CANDIDATE_MB_TYPE_BACKWARD,true);
   fixLongMvs(s,s.bBidirForwMvTable,s.fCode,CANDIDATE_MB_TYPE_BIDIR,true);
   fixLongMvs(s,s.bBidirBackMvTable,s.bCode,CANDIDATE_MB_TYPE_BIDIR,true);
  }
  // estimate_qp
  if(this.rc){
   const dtsPic=this.pictType===PICT_B?pic:this.lastPic;
   this.quality=Math.trunc(this.rc.estimate({pictType:this.pictType,pictureNumber:this.pictureNumber,dtsPicturePts:dtsPic?dtsPic.pts:null,mbVarSum:this.mbVarSum,mcMbVarSum:this.mcMbVarSum,fCode:s.fCode,bCode:s.bCode}));
   if(this.quality<0)throw new Mpeg12EncoderError('Rate control failed');
  }else this.quality=opts.globalQuality!;
  this.lambda=this.quality;this.updateQscale();
  pic.key=this.pictType===PICT_I;pic.pictType=this.pictType;
  if(pic.key)this.pictureInGopNumber=0;
  if(this.pictType!==PICT_B)pic.recon={y:new Uint8Array(this.stride*this.rows),cb:new Uint8Array(this.uvStride*(this.rows>>1)),cr:new Uint8Array(this.uvStride*(this.rows>>1))};
  this.writePictureHeader(this.slices[0]!.pb);
  for(const slice of this.slices){signal?.throwIfAborted();this.encodeSlice(slice,signal);}
  const main=this.slices[0]!.pb;
  for(let i=1;i<this.slices.length;i++)main.append(this.slices[i]!.pb);
 }

 private putHeader(pb:BitWriter,code:number):void{pb.align();pb.put(32,code);}
 /** mpeg1_encode_sequence_header (key frames only), with the sequence extension and the GOP header. */
 private writeSequenceHeader(pb:BitWriter):void{
  const opts=this.opts,pic=this.cur!,width=opts.width,height=opts.height;
  this.putHeader(pb,SEQ_START_CODE);
  pb.putSigned(12,width&0xfff);pb.putSigned(12,height&0xfff);
  pb.put(4,this.aspectInfo);pb.put(4,this.frameRateIndex);
  const v=0x3ffff;
  pb.putSigned(18,v);pb.put(1,1);pb.putSigned(10,this.vbvBufferSize);
  pb.put(1,0);// constraint_parameter_flag needs me_range
  pb.put(1,0);pb.put(1,0);// default intra and inter matrices
  if(this.mpeg2){
   this.putHeader(pb,EXT_START_CODE);
   pb.put(4,1);pb.put(1,0);pb.put(3,4);pb.put(4,this.level);
   pb.put(1,1);pb.put(2,1);pb.put(2,width>>12);pb.put(2,height>>12);
   pb.put(12,v>>18);pb.put(1,1);pb.put(8,this.vbvBufferSize>>10);pb.put(1,0);
   pb.put(2,this.frameRateExt[0]-1);pb.put(5,this.frameRateExt[1]-1);
   const primaries=opts.colorPrimaries??2,trc=opts.colorTrc??2,matrix=opts.colorspace??2;
   if(primaries!==2||trc!==2||matrix!==2){
    // sequence_display_extension: video_format unspecified (5), colour description, display size = coded size.
    this.putHeader(pb,EXT_START_CODE);
    pb.put(4,2);pb.put(3,5);pb.put(1,1);pb.put(8,primaries);pb.put(8,trc);pb.put(8,matrix);
    pb.put(14,width);pb.put(1,1);pb.put(14,height);pb.put(3,0);
   }
  }
  this.putHeader(pb,GOP_START_CODE);
  pb.put(1,0);
  const base=mpeg12FrameRates[this.frameRateIndex]!,fps=Math.floor((base[0]+Math.floor(base[1]/2))/base[1]);
  const timeCode=pic.codedNumber;
  this.gopPictureNumber=pic.codedNumber;
  pb.put(5,Math.floor(timeCode/(fps*3600))%24);
  pb.put(6,Math.floor(timeCode/(fps*60))%60);
  pb.put(1,1);
  pb.put(6,Math.floor(timeCode/fps)%60);
  pb.put(6,timeCode%fps);
  pb.put(1,opts.closedGop||this.intraOnly||!this.gopPictureNumber?1:0);
  pb.put(1,0);
 }
 /** mpeg1_encode_picture_header. */
 private writePictureHeader(pb:BitWriter):void{
  const s=this.shared;
  if(this.cur!.key)this.writeSequenceHeader(pb);
  this.putHeader(pb,PICTURE_START_CODE);
  pb.put(10,(this.pictureNumber-this.gopPictureNumber)&0x3ff);
  pb.put(3,this.pictType);
  pb.put(16,0xffff);
  if(this.pictType===PICT_P||this.pictType===PICT_B){pb.put(1,0);pb.put(3,this.mpeg2?7:s.fCode);}
  if(this.pictType===PICT_B){pb.put(1,0);pb.put(3,this.mpeg2?7:s.bCode);}
  pb.put(1,0);
  if(this.mpeg2){
   this.putHeader(pb,EXT_START_CODE);
   pb.put(4,8);
   if(this.pictType===PICT_P||this.pictType===PICT_B){pb.put(4,s.fCode);pb.put(4,s.fCode);}else pb.put(8,255);
   if(this.pictType===PICT_B){pb.put(4,s.bCode);pb.put(4,s.bCode);}else pb.put(8,255);
   pb.put(2,0);// intra_dc_precision
   pb.put(2,3);// picture_structure: frame
   pb.put(1,0);// top_field_first (progressive sequence)
   pb.put(1,1);// frame_pred_frame_dct
   pb.put(1,0);// concealment_motion_vectors
   pb.put(1,0);// q_scale_type
   pb.put(1,this.opts.intraVlc?1:0);
   pb.put(1,0);// alternate_scan
   pb.put(1,0);// repeat_first_field
   pb.put(1,1);// chroma_420_type
   pb.put(1,1);// progressive_frame
   pb.put(1,0);// composite_display_flag
  }
  this.writeSliceHeader(pb,0);
 }
 /** ff_mpeg1_encode_slice_header. */
 private writeSliceHeader(pb:BitWriter,mbY:number):void{
  if(this.mpeg2&&this.opts.height>2800){this.putHeader(pb,SLICE_MIN_START_CODE+(mbY&127));pb.put(3,mbY>>7);}
  else this.putHeader(pb,SLICE_MIN_START_CODE+mbY);
  pb.put(5,this.qscale);
  pb.put(1,0);
 }

 /** encode_thread for one slice context. */
 private encodeSlice(slice:Slice,signal?:AbortSignal):void{
  const s=this.shared,pb=slice.pb,rtpMode=this.mpeg2||this.slices.length>1;
  slice.lastDc.fill(128);slice.mbSkipRun=0;slice.lastMv.fill(0);slice.lastMvDir=0;slice.resyncMbX=0;slice.resyncMbY=0;
  for(let mbY=slice.startMbY;mbY<slice.endMbY;mbY++){
   signal?.throwIfAborted();
   for(let mbX=0;mbX<this.mbWidth;mbX++){
    const xy=mbY*s.mbStride+mbX,mbType=s.mbType[xy]!;
    if(rtpMode){
     let gob=slice.startMbY===mbY&&mbY>0&&mbX===0;
     if(this.mpeg2&&mbX===0&&mbY!==0)gob=true;
     if(!this.mpeg2&&mbY>=175||slice.mbSkipRun)gob=false;
     if(gob){
      if(slice.startMbY!==mbY||mbX!==0)pb.align();
      this.writeSliceHeader(pb,mbY);
      slice.lastDc.fill(128);slice.lastMv.fill(0);
      slice.resyncMbX=mbX;slice.resyncMbY=mbY;
     }
    }
    let mvDir=0,intra=false;const mv=[0,0,0,0];
    let motionX=0,motionY=0;
    const ti=mvIndex(s,xy);
    switch(mbType){
     case CANDIDATE_MB_TYPE_INTRA:intra=true;break;
     case CANDIDATE_MB_TYPE_INTER:mvDir=MV_DIR_FORWARD;motionX=mv[0]=s.pMvTable[ti]!;motionY=mv[1]=s.pMvTable[ti+1]!;break;
     case CANDIDATE_MB_TYPE_BIDIR:mvDir=MV_DIR_FORWARD|MV_DIR_BACKWARD;mv[0]=s.bBidirForwMvTable[ti]!;mv[1]=s.bBidirForwMvTable[ti+1]!;mv[2]=s.bBidirBackMvTable[ti]!;mv[3]=s.bBidirBackMvTable[ti+1]!;break;
     case CANDIDATE_MB_TYPE_BACKWARD:mvDir=MV_DIR_BACKWARD;motionX=mv[2]=s.bBackMvTable[ti]!;motionY=mv[3]=s.bBackMvTable[ti+1]!;break;
     case CANDIDATE_MB_TYPE_FORWARD:mvDir=MV_DIR_FORWARD;motionX=mv[0]=s.bForwMvTable[ti]!;motionY=mv[1]=s.bForwMvTable[ti+1]!;break;
     default:throw new Error(`Unexpected MPEG macroblock type ${mbType}`);
    }
    this.encodeMacroblock(slice,mbX,mbY,intra,mvDir,mv,motionX,motionY);
    slice.lastMvDir=mvDir;
    if(intra){s.pMvTable[ti]=0;s.pMvTable[ti+1]=0;}
   }
  }
  pb.align();
 }

 /** encode_mb_internal (4:2:0) followed by mpeg12_encode_mb and mpv_reconstruct_mb. */
 private encodeMacroblock(slice:Slice,mbX:number,mbY:number,intra:boolean,mvDir:number,mv:number[],motionX:number,motionY:number):void{
  const s=this.shared,pic=this.cur!,{width,height}=this.opts,stride=this.stride,uvStride=this.uvStride,qscale=this.qscale;
  const blocks=this.blocks,skipDct=[false,false,false,false,false,false];
  let srcY=pic.y,srcCb=pic.cb,srcCr=pic.cr;const wrapY=stride,wrapC=uvStride;
  let offY=mbY*16*stride+mbX*16,offC=mbY*8*uvStride+mbX*8,offCr=offC;
  if(mbX*16+16>width||mbY*16+16>height){
   // emulated_edge_mc into the edge buffer: luma with wrap_y, then Cb and Cr (16 bytes apart) with wrap_c.
   const e=this.ebuf,cw=(width+1)>>1,ch=(height+1)>>1;
   emulatedEdge(e,0,stride,{data:pic.y,stride,offset:0},16,16,mbX*16,mbY*16,width,height);
   emulatedEdge(e,16*stride,uvStride,{data:pic.cb,stride:uvStride,offset:0},8,8,mbX*8,mbY*8,cw,ch);
   emulatedEdge(e,16*stride+16,uvStride,{data:pic.cr,stride:uvStride,offset:0},8,8,mbX*8,mbY*8,cw,ch);
   srcY=e;srcCb=e;srcCr=e;offY=0;offC=16*stride;offCr=16*stride+16;
  }
  const recon=pic.recon;
  let destY:Uint8Array,destCb:Uint8Array,destCr:Uint8Array,dOffY:number,dOffC:number;
  if(recon){destY=recon.y;destCb=recon.cb;destCr=recon.cr;dOffY=mbY*16*stride+mbX*16;dOffC=mbY*8*uvStride+mbX*8;}
  else{destY=this.predY;destCb=this.predC[0];destCr=this.predC[1];dOffY=0;dOffC=0;}
  if(intra){
   getPixels(blocks[0]!,srcY,offY,wrapY);getPixels(blocks[1]!,srcY,offY+8,wrapY);
   getPixels(blocks[2]!,srcY,offY+8*wrapY,wrapY);getPixels(blocks[3]!,srcY,offY+8*wrapY+8,wrapY);
   getPixels(blocks[4]!,srcCb,offC,wrapC);getPixels(blocks[5]!,srcCr,offCr,wrapC);
  }else{
   // ff_mpv_motion: put for the first direction, avg for the second (no_rounding is 0 for MPEG-1/2).
   let first=true;
   if(mvDir&MV_DIR_FORWARD){this.motion(destY,destCb,destCr,dOffY,dOffC,this.lastPic!.recon!,mv[0]!,mv[1]!,mbX,mbY,first);first=false;}
   if(mvDir&MV_DIR_BACKWARD)this.motion(destY,destCb,destCr,dOffY,dOffC,this.nextPic!.recon!,mv[2]!,mv[3]!,mbX,mbY,first);
   diffPixels(blocks[0]!,srcY,offY,destY,dOffY,wrapY);diffPixels(blocks[1]!,srcY,offY+8,destY,dOffY+8,wrapY);
   diffPixels(blocks[2]!,srcY,offY+8*wrapY,destY,dOffY+8*wrapY,wrapY);diffPixels(blocks[3]!,srcY,offY+8*wrapY+8,destY,dOffY+8*wrapY+8,wrapY);
   diffPixels(blocks[4]!,srcCb,offC,destCb,dOffC,wrapC);diffPixels(blocks[5]!,srcCr,offCr,destCr,dOffC,wrapC);
   // Pre-quantization: blocks close to the prediction are not coded.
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
   else this.blockLastIndex[i]=this.quantize(blocks[i]!,qscale,intra);
  }
  this.writeMacroblock(slice,mbX,mbY,intra,mvDir,mv,motionX,motionY);
  // mpv_reconstruct_mb for I and P pictures.
  if(recon){
   const dests:[Uint8Array,number,number][]=[[destY,dOffY,stride],[destY,dOffY+8,stride],[destY,dOffY+8*stride,stride],[destY,dOffY+8*stride+8,stride],[destCb,dOffC,uvStride],[destCr,dOffC,uvStride]];
   for(let i=0;i<6;i++){
    const [dest,off,ls]=dests[i]!,block=blocks[i]!;
    if(intra){this.unquantizeIntra(block,i,qscale);this.idctPut(block,dest,off,ls);}
    else if(this.blockLastIndex[i]!>=0){this.unquantizeInter(block,i,qscale);this.idctAdd(block,dest,off,ls);}
   }
  }
 }
 /** mpeg_motion_internal for 16x16 frame prediction of 4:2:0 MPEG-1/2. */
 private motion(destY:Uint8Array,destCb:Uint8Array,destCr:Uint8Array,dOffY:number,dOffC:number,ref:{y:Uint8Array;cb:Uint8Array;cr:Uint8Array},mx:number,my:number,mbX:number,mbY:number,put:boolean):void{
  const stride=this.stride,uvStride=this.uvStride;
  const dxy=((my&1)<<1)|(mx&1),srcX=mbX*16+(mx>>1),srcY=mbY*16+(my>>1);
  const cmx=Math.trunc(mx/2),cmy=Math.trunc(my/2),uvdxy=((cmy&1)<<1)|(cmx&1),uvX=mbX*8+(cmx>>1),uvY=mbY*8+(cmy>>1);
  const hEdge=this.mbWidth*16,vEdge=this.mbHeight*16;
  if((srcX>>>0)>=Math.max(hEdge-(mx&1)-15,0)||(srcY>>>0)>=Math.max(vEdge-(my&1)-16+1,0))throw new Mpeg12EncoderError(`MPEG motion vector out of boundary (${srcX} ${srcY})`,1);
  const op=put?putPixels:avgPixels;
  op(destY,dOffY,ref.y,srcY*stride+srcX,stride,16,16,dxy);
  op(destCb,dOffC,ref.cb,uvY*uvStride+uvX,uvStride,8,8,uvdxy);
  op(destCr,dOffC,ref.cr,uvY*uvStride+uvX,uvStride,8,8,uvdxy);
 }
 /** dct_quantize_c, clip_coeffs and ff_block_permute; returns block_last_index. */
 private quantize(block:Int16Array,qscale:number,intra:boolean):number{
  this.fdct(block);
  let startI:number,lastNonZero:number,qmat:Int32Array,bias:number;
  if(intra){
   // y_dc_scale and c_dc_scale are 8 at intra_dc_precision 0: q = 8 << 3.
   block[0]=Math.trunc((block[0]!+32)/64);
   startI=1;lastNonZero=0;qmat=this.qIntra[qscale]!;bias=(3<<(QUANT_BIAS_SHIFT-3))*(1<<(QMAT_SHIFT-QUANT_BIAS_SHIFT));
  }else{startI=0;lastNonZero=-1;qmat=this.qInter[qscale]!;bias=0;}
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
  const overflow=this.maxQcoeff<max;
  // ff_block_permute: only the coefficients up to last_non_zero move.
  if(this.opts.dsp==='neon'&&lastNonZero>0){
   const temp=new Int16Array(64);
   for(let i=0;i<=lastNonZero;i++){const j=scan[i]!;temp[j]=block[j]!;block[j]=0;}
   for(let i=0;i<=lastNonZero;i++){const j=scan[i]!;block[this.permutation[j]!]=temp[j]!;}
  }
  if(overflow){
   for(let i=intra?1:0;i<=lastNonZero;i++){const j=this.permutated[i]!,level=block[j]!;block[j]=level>this.maxQcoeff?this.maxQcoeff:level<this.minQcoeff?this.minQcoeff:level;}
  }
  return lastNonZero;
 }
 private unquantizeIntra(block:Int16Array,n:number,qscale:number):void{
  const last=this.blockLastIndex[n]!,matrix=this.intraMatrix,scan=this.permutated;
  block[0]=block[0]!*8;
  if(!this.mpeg2){
   for(let i=1;i<=last;i++){
    const j=scan[i]!;let level=block[j]!;
    if(level){
     if(level<0){level=-level;level=(Math.imul(Math.imul(level,qscale),matrix[j]!))>>3;level=(level-1)|1;level=-level;}
     else{level=(Math.imul(Math.imul(level,qscale),matrix[j]!))>>3;level=(level-1)|1;}
     block[j]=level;
    }
   }
   return;
  }
  const q=qscale<<1;let sum=-1+block[0]!;
  for(let i=1;i<=last;i++){
   const j=scan[i]!;let level=block[j]!;
   if(level){
    if(level<0){level=-level;level=(Math.imul(Math.imul(level,q),matrix[j]!))>>4;level=-level;}
    else level=(Math.imul(Math.imul(level,q),matrix[j]!))>>4;
    block[j]=level;sum+=level;
   }
  }
  if(this.opts.bitexact)block[63]=block[63]!^(sum&1);
 }
 private unquantizeInter(block:Int16Array,n:number,qscale:number):void{
  const last=this.blockLastIndex[n]!,matrix=this.interMatrix,scan=this.permutated;
  if(!this.mpeg2){
   for(let i=0;i<=last;i++){
    const j=scan[i]!;let level=block[j]!;
    if(level){
     if(level<0){level=-level;level=(Math.imul(Math.imul((level<<1)+1,qscale),matrix[j]!))>>4;level=(level-1)|1;level=-level;}
     else{level=(Math.imul(Math.imul((level<<1)+1,qscale),matrix[j]!))>>4;level=(level-1)|1;}
     block[j]=level;
    }
   }
   return;
  }
  const q=qscale<<1;let sum=-1;
  for(let i=0;i<=last;i++){
   const j=scan[i]!;let level=block[j]!;
   if(level){
    if(level<0){level=-level;level=(Math.imul(Math.imul((level<<1)+1,q),matrix[j]!))>>5;level=-level;}
    else level=(Math.imul(Math.imul((level<<1)+1,q),matrix[j]!))>>5;
    block[j]=level;sum+=level;
   }
  }
  block[63]=block[63]!^(sum&1);
 }

 /** mpeg1_encode_mb_internal for 4:2:0 (frame prediction, no dquant). */
 private writeMacroblock(slice:Slice,mbX:number,mbY:number,intra:boolean,mvDir:number,mv:number[],motionX:number,motionY:number):void{
  const pb=slice.pb,s=this.shared,lastMv=slice.lastMv,pictType=this.pictType;
  if(!intra){slice.lastDc[0]=128;slice.lastDc[1]=128;slice.lastDc[2]=128;}
  const firstMb=mbX===slice.resyncMbX&&mbY===slice.resyncMbY;
  let cbp=0;
  for(let i=0;i<6;i++)if(this.blockLastIndex[i]!>=0)cbp|=1<<(5-i);
  // last_mv[dir][field][component] at (dir * 2 + field) * 2 + component.
  const lm=(dir:number,field:number,c:number)=>lastMv[(dir*2+field)*2+c]!;
  const setLm=(dir:number,field:number,c:number,value:number)=>{lastMv[(dir*2+field)*2+c]=value;};
  const lastRowOfMpeg1=mbY!==slice.endMbY-1&&!this.mpeg2;
  if(cbp===0&&!firstMb&&(mbX!==this.mbWidth-1||lastRowOfMpeg1)&&(
   pictType===PICT_P&&(motionX|motionY)===0||
   pictType===PICT_B&&mvDir===slice.lastMvDir&&(((mvDir&MV_DIR_FORWARD)?((mv[0]!-lm(0,0,0))|(mv[1]!-lm(0,0,1))):0)|((mvDir&MV_DIR_BACKWARD)?((mv[2]!-lm(1,0,0))|(mv[3]!-lm(1,0,1))):0))===0)){
   slice.mbSkipRun++;
   if(pictType===PICT_P){setLm(0,0,0,0);setLm(0,0,1,0);setLm(0,1,0,0);setLm(0,1,1,0);}
   return;
  }
  this.skipRun(pb,firstMb?mbX:slice.mbSkipRun);
  if(pictType===PICT_I){pb.put(1,1);}
  else if(intra){pb.put(5,0x03);lastMv.fill(0);}
  else if(pictType===PICT_P){
   if(cbp!==0){
    if((motionX|motionY)===0)pb.put(2,1);
    else{pb.put(1,1);this.motionCode(pb,motionX-lm(0,0,0),s.fCode);this.motionCode(pb,motionY-lm(0,0,1),s.fCode);}
   }else{pb.put(3,1);this.motionCode(pb,motionX-lm(0,0,0),s.fCode);this.motionCode(pb,motionY-lm(0,0,1),s.fCode);}
   setLm(0,1,0,motionX);setLm(0,0,0,motionX);setLm(0,1,1,motionY);setLm(0,0,1,motionY);
   if(cbp)pb.put(mbPatTable[2*cbp+1]!,mbPatTable[2*cbp]!);
  }else{
   if(cbp)pb.put(5-mvDir,3);
   else pb.put(5-mvDir,2);
   if(mvDir&MV_DIR_FORWARD){
    this.motionCode(pb,mv[0]!-lm(0,0,0),s.fCode);this.motionCode(pb,mv[1]!-lm(0,0,1),s.fCode);
    setLm(0,0,0,mv[0]!);setLm(0,1,0,mv[0]!);setLm(0,0,1,mv[1]!);setLm(0,1,1,mv[1]!);
   }
   if(mvDir&MV_DIR_BACKWARD){
    this.motionCode(pb,mv[2]!-lm(1,0,0),s.bCode);this.motionCode(pb,mv[3]!-lm(1,0,1),s.bCode);
    setLm(1,0,0,mv[2]!);setLm(1,1,0,mv[2]!);setLm(1,0,1,mv[3]!);setLm(1,1,1,mv[3]!);
   }
   if(cbp)pb.put(mbPatTable[2*cbp+1]!,mbPatTable[2*cbp]!);
  }
  for(let i=0;i<6;i++)if(cbp&(1<<(5-i)))this.writeBlock(slice,this.blocks[i]!,i,intra);
  slice.mbSkipRun=0;
 }
 /** encode_mb_skip_run. */
 private skipRun(pb:BitWriter,run:number):void{
  while(run>=33){pb.put(11,0x008);run-=33;}
  pb.put(mbAddrIncrTable[2*run+1]!,mbAddrIncrTable[2*run]!);
 }
 /** mpeg1_encode_motion. */
 private motionCode(pb:BitWriter,val:number,fCode:number):void{
  if(val===0){pb.put(1,1);return;}
  const bitSize=fCode-1,range=1<<bitSize;
  // sign_extend(val, 5 + bit_size)
  const bits=5+bitSize;val=(val<<(32-bits))>>(32-bits);
  let code:number,sign:number,low:number;
  if(val>=0){val--;code=(val>>bitSize)+1;low=val&(range-1);sign=0;}
  else{val=-val;val--;code=(val>>bitSize)+1;low=val&(range-1);sign=1;}
  pb.put(mbMotionVectorTable[2*code+1]!,mbMotionVectorTable[2*code]!);
  pb.put(1,sign);
  if(bitSize>0)pb.put(bitSize,low);
 }
 /** mpeg1_encode_block. */
 private writeBlock(slice:Slice,block:Int16Array,n:number,intra:boolean):void{
  const pb=slice.pb,last=this.blockLastIndex[n]!,scan=this.permutated;
  let table=mpeg1VlcTable,i:number,lastNonZero:number;
  const code=(level:number,run:number)=>{
   let alevel=level;const sign=alevel<0?1:0;if(alevel<0)alevel=-alevel;
   if(alevel<=maxLevel[run]!){const c=indexRun[run]!+alevel-1;pb.put(table[2*c+1]!+1,(table[2*c]!<<1)+sign);}
   else{
    pb.put(12,(0x01<<6)|run);
    if(!this.mpeg2){
     if(alevel<128)pb.putSigned(8,level);
     else if(level<0)pb.put(16,0x8001+level+255);
     else pb.putSigned(16,level);
    }else pb.putSigned(12,level);
   }
  };
  if(intra){
   const component=n<=3?0:(n&1)+1,dc=block[0]!,diff=dc-slice.lastDc[component]!;
   this.dcCode(pb,diff,component);slice.lastDc[component]=dc;
   i=1;
   if(this.opts.intraVlc)table=mpeg2VlcTable;
   lastNonZero=0;
  }else{
   const level=block[0]!;
   if(Math.abs(level)===1){pb.put(2,((level>>>31)&1)|0x02);i=1;lastNonZero=0;}
   else{
    i=0;lastNonZero=-1;
    if(level!==0){code(level,i-lastNonZero-1);lastNonZero=0;}
    i=1;
   }
  }
  for(;i<=last;i++){
   const level=block[scan[i]!]!;
   if(level!==0){code(level,i-lastNonZero-1);lastNonZero=i;}
  }
  pb.put(table[2*112+1]!,table[2*112]!);
 }
 /** encode_dc (the unified tables and the large-difference branch give the same code). */
 private dcCode(pb:BitWriter,diff:number,component:number):void{
  const adiff=Math.abs(diff);let value=diff;if(value<0)value--;
  const index=adiff===0?0:31-Math.clz32(2*adiff);
  const bits=(component===0?dcLumBits:dcChromaBits)[index]!+index,code=((component===0?dcLumCode:dcChromaCode)[index]!<<index)+(value&((1<<index)-1));
  pb.put(bits,code);
 }
}
/** ff_rl_init_level_run over the MPEG-1/2 run/level table: the largest level per run and the first index per run. */
const maxLevel=new Uint8Array(65),indexRun=new Uint8Array(65).fill(MPEG12_RL_NB_ELEMS);
for(let i=0;i<MPEG12_RL_NB_ELEMS;i++){const run=mpeg12Run[i]!,level=mpeg12Level[i]!;if(indexRun[run]===MPEG12_RL_NB_ELEMS)indexRun[run]=i;if(level>maxLevel[run]!)maxLevel[run]=level;}
