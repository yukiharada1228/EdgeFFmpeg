// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-1 and MPEG-2 video decoder for 4:2:0 frame pictures, adapted from the pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8) C paths:
// - libavcodec/mpeg12dec.c: mpeg_decode_motion, mpeg1_decode_block_inter, mpeg2_decode_block_non_intra,
//   mpeg2_decode_block_intra, mpeg_decode_mb, mpeg_decode_postinit (sample aspect ratio, frame rate, has_b_frames),
//   mpeg1_decode_picture, the sequence/sequence display/quant matrix/picture display/picture coding extensions,
//   load_matrix, mpeg_field_start (repeat_pict, top_field_first), mpeg_decode_slice, slice_end (the one-picture
//   reorder delay), mpeg1_decode_sequence, mpeg_decode_gop, decode_chunks and mpeg_decode_frame, and the TMPGEXS
//   signature detection of mpeg_decode_user_data (its DTG AFD, JP3D stereo3d and closed caption parsing only produce
//   frame side data, which this decoder does not export)
// - libavcodec/mpeg12.c: ff_mpeg1_decode_block_intra (and the VLCs in ./vlc.ts)
// - libavcodec/mpegvideo_dec.c: ff_mpv_frame_start, ff_mpv_alloc_dummy_frames (the 0x80 grey reference),
//   mpv_reconstruct_mb_internal for FMT_MPEG1 (idct_put for intra blocks, idct_add for coded inter blocks,
//   interlaced DCT line sizes)
// - libavcodec/mpegvideo_motion.c: mpeg_motion_internal with is_mpeg12 (out-of-boundary vectors), mpeg_motion,
//   mpeg_motion_field and the MV_TYPE_16X16/MV_TYPE_FIELD cases of mpv_motion_internal for frame pictures
// - libavcodec/mpegvideo.c: ff_mpv_init_context_frame (mb_height of interlaced MPEG-2 sequences), ff_init_scantable
// - the hpeldsp put/avg pixel kernels (./dsp.ts) and the simple IDCT of idctdsp (../mjpeg-idct.ts): ff_simple_idct_neon
//   with FF_IDCT_PERM_PARTTRANS as ff_idctdsp_init_aarch64 installs it for idct=auto on darwin-arm64, or the C
//   ff_simple_idct_int16_8bit pair (-idct simple, -cpuflags 0, linux-x64).
// Field pictures, dual-prime prediction, 4:2:2/4:4:4 chroma, the scalable extensions, D-pictures and error concealment are
// refused with Mpeg12UnsupportedError; damaged data raises Mpeg12DecodeError where Native would conceal it.
// Copyright (c) 2000, 2001 Fabrice Bellard, (c) 2002-2013 Michael Niedermayer. See ../../NOTICE-MPEG12-DECODER.
import {numberToBoundedRational,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {mjpegIdctPermutation,simpleIdctAddC,simpleIdctAddNeon,simpleIdctPutC,simpleIdctPutNeon} from '../mjpeg-idct.js';
import {zigzagDirect} from '../mjpeg-tables.js';
import {avgPixels,putPixels} from './dsp.js';
import {alternateVerticalScan,mpeg12FrameRates,mpeg1Aspect,mpeg1DefaultIntraMatrix,mpeg1DefaultNonIntraMatrix,mpeg2Aspect,mpeg2NonLinearQscale} from './tables.js';
import {BitReader,dcChromaVlc,dcLumVlc,mbBtypeVlc,mbIncrVlc,mbPatVlc,mbPtypeVlc,mpeg1RlVlc,mpeg2RlVlc,mvVlc,rlLevel,rlRun,MB_TYPE_16x16,MB_TYPE_16x8,MB_TYPE_CBP,MB_TYPE_FORWARD_MV,MB_TYPE_INTERLACED,MB_TYPE_QUANT,MB_TYPE_SKIP,MB_TYPE_ZERO_MV} from './vlc.js';
import type {RlVlc} from './vlc.js';

/** Damaged or inconsistent data: Native would log the error and conceal or drop the picture. */
export class Mpeg12DecodeError extends Error {constructor(message:string){super(message);this.name='Mpeg12DecodeError';}}
/** A valid stream feature outside the ported subset. */
export class Mpeg12UnsupportedError extends Error {constructor(message:string){super(message);this.name='Mpeg12UnsupportedError';}}

export type Mpeg12Idct='neon'|'c';
export type Mpeg12DecoderCodec='mpeg1video'|'mpeg2video';
export interface Mpeg12DecoderOptions {
 /** idctdsp selection: 'neon' (idct=auto on darwin-arm64, the default) or 'c' (simple IDCT in C). */
 readonly idct?:Mpeg12Idct;
 /** Upper bound on coded width * height (the resource budget). */
 readonly maxPixels?:number;
 /** AV_CODEC_FLAG_LOW_DELAY. */
 readonly lowDelay?:boolean;
}
export interface Mpeg12Rational {readonly num:number;readonly den:number}
/** The stream parameters mpeg_decode_postinit exports to the codec context. */
export interface Mpeg12StreamInfo {
 readonly codec:Mpeg12DecoderCodec;
 readonly width:number;readonly height:number;
 /** avctx->sample_aspect_ratio (0/1 when invalid or unknown). */
 readonly sampleAspectRatio:Mpeg12Rational;
 /** avctx->framerate. */
 readonly frameRate:Mpeg12Rational;
 readonly hasBFrames:boolean;
 readonly progressiveSequence:boolean;
 readonly profile:number;readonly level:number;
 /** avctx->bit_rate / rc_max_rate as mpeg_decode_postinit sets them (0 when unset). */
 readonly bitRate:number;readonly maxRate:number;
 /** AVCHROMA_LOC_CENTER (2) for MPEG-1, AVCHROMA_LOC_LEFT (1) for MPEG-2 4:2:0. */
 readonly chromaLocation:number;
 /** sequence display extension colour description (2 = unspecified when absent). */
 readonly colorPrimaries:number;readonly colorTransfer:number;readonly colorSpace:number;
}
export interface Mpeg12DecodedFrame {
 readonly width:number;readonly height:number;readonly pixelFormat:'yuv420p';
 /** Cropped planes: Y width x height, U/V ceil(width/2) x ceil(height/2). */
 readonly planes:readonly [Uint8Array,Uint8Array,Uint8Array];
 readonly linesizes:readonly [number,number,number];
 readonly pictType:'I'|'P'|'B';
 readonly key:boolean;
 /** AV_FRAME_FLAG_TOP_FIELD_FIRST, AV_FRAME_FLAG_INTERLACED and AVFrame.repeat_pict as mpeg_field_start sets them. */
 readonly topFieldFirst:boolean;readonly interlaced:boolean;readonly repeatPict:number;
 /** The GOP time code (25 bits) of the packet that output this frame, or -1. */
 readonly gopTimecode:number;
 /** Coded (decode order) picture number. */
 readonly codedNumber:number;
 readonly info:Mpeg12StreamInfo;
}

const I_TYPE=1,P_TYPE=2,B_TYPE=3;
const PICT_FRAME=3;
const MV_TYPE_16X16=0,MV_TYPE_16X8=2,MV_TYPE_FIELD=3,MV_TYPE_DMV=4;
const MT_FIELD=1,MT_FRAME=2,MT_DMV=3;
const SEQ_END_CODE=0x1b7,SEQ_START_CODE=0x1b3,GOP_START_CODE=0x1b8,PICTURE_START_CODE=0x100,SLICE_MIN_START_CODE=0x101,SLICE_MAX_START_CODE=0x1af,EXT_START_CODE=0x1b5,USER_START_CODE=0x1b2;
const MAX_INDEX=63;

interface Picture {
 readonly y:Uint8Array;readonly u:Uint8Array;readonly v:Uint8Array;
 readonly mbType:Int32Array;readonly decoded:Uint8Array;
 pictType:number;key:boolean;topFieldFirst:boolean;interlaced:boolean;repeatPict:number;
 readonly dummy:boolean;readonly codedNumber:number;readonly info:Mpeg12StreamInfo|null;
}

/** avpriv_find_start_code: returns the position after the start code (or end) and the 32-bit state. */
export function findStartCode(buf:Uint8Array,from:number,end:number,state:number):[number,number]{
 let p=from;
 while(p<end){state=((state<<8)|buf[p++]!)>>>0;if((state&0xffffff00)===0x100)return [p,state];}
 return [end,state];
}
const sar=(num:number,den:number):Mpeg12Rational=>({num,den});
const reduce=(num:bigint,den:bigint,max=2147483647n):Mpeg12Rational=>{const r=reduceBoundedRational(num,den,max);return {num:Number(r.num),den:Number(r.den)};};
/** av_image_check_sar */
function checkSar(width:number,height:number,ratio:Mpeg12Rational):boolean{
 if(ratio.den<=0||ratio.num<0)return false;
 if(!ratio.num||ratio.num===ratio.den)return true;
 const scaled=ratio.num<ratio.den?Math.trunc(width*ratio.num/ratio.den):Math.trunc(height*ratio.den/ratio.num);
 return scaled>0;
}

export class Mpeg12VideoDecoder {
 private readonly idctPut:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 private readonly idctAdd:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 private readonly permutation:Uint8Array;
 private readonly maxPixels:number;
 private readonly forceLowDelay:boolean;
 // Sequence state.
 private codec:Mpeg12DecoderCodec='mpeg1video';
 private width=0;private height=0;private aspectRatioInfo=0;private frameRateIndex=0;private frameRateExt={num:1,den:1};
 private bitRate=0;private vbvDelay=0;private progressiveSequence=1;private progressiveFrame=1;private pictureStructure=PICT_FRAME;
 private firstField=0;private framePredFrameDct=1;private chromaFormat=1;private lowDelay=0;private profile=-99;private level=-99;
 private panScanWidth=0;private panScanHeight=0;private colorPrimaries=2;private colorTransfer=2;private colorSpace=2;
 private readonly intraMatrix=new Uint16Array(64);private readonly interMatrix=new Uint16Array(64);
 private readonly chromaIntraMatrix=new Uint16Array(64);private readonly chromaInterMatrix=new Uint16Array(64);
 private readonly scantable=new Uint8Array(64);
 private contextInitialized=false;private mbWidth=0;private mbHeight=0;private savedProgressiveSeq=0;private savedChromaFormat=0;
 private codedWidth=0;private codedHeight=0;private info:Mpeg12StreamInfo|null=null;
 // Picture state.
 private pictType=0;private fullPel=[0,0];private readonly fCode=[[1,1],[1,1]];private intraDcPrecision=0;private topFieldFirst=0;
 private concealmentMotionVectors=0;private qScaleType=0;private intraVlcFormat=0;private alternateScan=0;private repeatFirstField=0;
 private sync=0;private closedGop=0;private firstSlice=0;private timecodeFrameStart=-1;private hEdgePos=0;private vEdgePos=0;
 private last:Picture|null=null;private next:Picture|null=null;private cur:Picture|null=null;private codedCount=0;
 /** Pictures whose slices were skipped (open-GOP B-frames without a forward reference, P-frames before sync). */
 skippedPictures=0;
 /** A sequence header carried frame_rate_index 0, 14 or 15 (mpeg1_decode_sequence substitutes index 1). */
 invalidFrameRateIndex=false;
 /** Mpeg1Context.tmpgexs: sticky once a user data chunk carries the TMPGEnc signature. */
 private tmpgexs=false;
 // Macroblock state.
 private qscale=0;private mbX=0;private mbY=0;private mbSkipped=0;private mbIntra=0;private mvDir=0;private mvType=0;private interlacedDct=0;
 private readonly mv=[[[0,0],[0,0],[0,0],[0,0]],[[0,0],[0,0],[0,0],[0,0]]];
 private readonly lastMv=[[[0,0],[0,0]],[[0,0],[0,0]]];
 private readonly fieldSelect=[[0,0],[0,0]];
 private readonly lastDc=[0,0,0];
 private readonly blockLastIndex=new Int32Array(12);
 private readonly blocks:Int16Array[]=Array.from({length:6},()=>new Int16Array(64));

 constructor(options:Mpeg12DecoderOptions={}){
  const idct=options.idct??'neon';
  if(idct!=='neon'&&idct!=='c')throw new TypeError('Invalid MPEG-1/2 IDCT selection');
  this.idctPut=idct==='neon'?simpleIdctPutNeon:simpleIdctPutC;
  this.idctAdd=idct==='neon'?simpleIdctAddNeon:simpleIdctAddC;
  this.permutation=mjpegIdctPermutation(idct);
  this.maxPixels=options.maxPixels??16384*16384;
  this.forceLowDelay=options.lowDelay===true;
  this.permuteScantable(zigzagDirect);
 }
 /** The stream parameters of the last initialised sequence. */
 get streamInfo():Mpeg12StreamInfo|null{return this.info;}

 private permuteScantable(scan:Uint8Array):void{for(let i=0;i<64;i++)this.scantable[i]=this.permutation[scan[i]!]!;}

 /** mpeg_decode_frame on one packet (a parser frame): the picture it completes, if any. */
 decode(packet:Uint8Array):Mpeg12DecodedFrame[]{
  if(!(packet instanceof Uint8Array))throw new TypeError('MPEG-1/2 packet must be a Uint8Array');
  if(packet.length===0||packet.length===4&&packet[0]===0&&packet[1]===0&&packet[2]===1&&packet[3]===0xb7)return this.flush();
  const out=this.decodeChunks(packet);
  if(out){
   const frame=this.output(out,this.timecodeFrameStart);
   this.timecodeFrameStart=-1;
   return [frame];
  }
  return [];
 }
 /** The end-of-stream packet: the delayed reference picture. */
 flush():Mpeg12DecodedFrame[]{
  if(this.lowDelay===0&&this.next){const pic=this.next;this.next=null;if(!pic.dummy)return [this.output(pic,-1)];}
  return [];
 }

 private output(pic:Picture,timecode:number):Mpeg12DecodedFrame{
  const info=pic.info!,w=info.width,h=info.height,cw=(w+1)>>1,ch=(h+1)>>1,ls=this.mbWidth*16,cls=ls>>1;
  const y=new Uint8Array(w*h),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
  for(let r=0;r<h;r++)y.set(pic.y.subarray(r*ls,r*ls+w),r*w);
  for(let r=0;r<ch;r++){u.set(pic.u.subarray(r*cls,r*cls+cw),r*cw);v.set(pic.v.subarray(r*cls,r*cls+cw),r*cw);}
  const types=['I','P','B'] as const;
  return Object.freeze({width:w,height:h,pixelFormat:'yuv420p',planes:[y,u,v] as const,linesizes:[w,cw,cw] as const,pictType:types[pic.pictType-1]!,key:pic.key,topFieldFirst:pic.topFieldFirst,interlaced:pic.interlaced,repeatPict:pic.repeatPict,gopTimecode:timecode,codedNumber:pic.codedNumber,info});
 }

 private decodeChunks(buf:Uint8Array):Picture|null{
  const end=buf.length;let ptr=0,lastCode=0,skipFrame=false,pictureStartCodeSeen=false;
  for(;;){
   let code:number;[ptr,code]=findStartCode(buf,ptr,end,0xffffffff);
   if(code>0x1ff){
    let out:Picture|null=null;
    if(!skipFrame)out=this.sliceEnd();
    this.pictType=0;
    return out;
   }
   const inputSize=end-ptr;
   switch(code){
    case SEQ_START_CODE:
     if(lastCode===0){this.decodeSequence(new BitReader(buf,ptr,end));this.sync=1;}
     break;
    case PICTURE_START_CODE:{
     if(pictureStartCodeSeen&&this.pictureStructure===PICT_FRAME)break;
     pictureStartCodeSeen=true;
     if(this.width<=0||this.height<=0)throw new Mpeg12DecodeError(`Invalid frame dimensions ${this.width}x${this.height}.`);
     if(this.tmpgexs){this.intraDcPrecision=3;this.intraMatrix[0]=1;}
     if(lastCode===0||lastCode===SLICE_MIN_START_CODE){
      this.postinit();
      if(!this.decodePictureHeader(new BitReader(buf,ptr,end)))this.pictType=0;
      this.firstSlice=1;lastCode=PICTURE_START_CODE;
     }
     break;
    }
    case EXT_START_CODE:{
     const gb=new BitReader(buf,ptr,end);
     switch(gb.read(4)){
      case 0x1:if(lastCode===0)this.decodeSequenceExtension(gb);break;
      case 0x2:this.decodeSequenceDisplayExtension(gb);break;
      case 0x3:this.decodeQuantMatrixExtension(gb);break;
      case 0x5:throw new Mpeg12UnsupportedError('MPEG-2 sequence scalable extension (scalable/SNR/spatial/temporal profiles) is not supported');
      case 0x7:this.decodePictureDisplayExtension(gb);break;
      case 0x8:if(lastCode===PICTURE_START_CODE)this.decodePictureCodingExtension(gb);break;
      case 0x9:case 0xa:throw new Mpeg12UnsupportedError('MPEG-2 picture spatial/temporal scalable extensions are not supported');
     }
     break;
    }
    case USER_START_CODE:this.decodeUserData(buf,ptr,inputSize);break;
    case GOP_START_CODE:
     if(lastCode===0){this.firstField=0;this.decodeGop(new BitReader(buf,ptr,end));this.sync=1;}
     break;
    default:
     if(code>=SLICE_MIN_START_CODE&&code<=SLICE_MAX_START_CODE&&lastCode===PICTURE_START_CODE){
      if(this.progressiveSequence&&!this.progressiveFrame)this.progressiveFrame=1;
      if(this.pictureStructure===0||this.progressiveFrame&&this.pictureStructure!==PICT_FRAME)this.pictureStructure=PICT_FRAME;
      if(this.pictureStructure!==PICT_FRAME)throw new Mpeg12UnsupportedError('MPEG-2 field pictures (picture_structure != frame) are not supported');
      this.firstField=0;this.vEdgePos=16*this.mbHeight;
     }
     if(code>=SLICE_MIN_START_CODE&&code<=SLICE_MAX_START_CODE&&lastCode!==0){
      let mbY=code-SLICE_MIN_START_CODE;lastCode=SLICE_MIN_START_CODE;
      if(this.codec!=='mpeg1video'&&this.mbHeight>2800/16)mbY+=(buf[ptr]!&0xe0)<<2;
      if(end-ptr<2)throw new Mpeg12DecodeError('slice too small');
      if(mbY>=this.mbHeight)throw new Mpeg12DecodeError(`slice below image (${mbY} >= ${this.mbHeight})`);
      if(!this.last&&this.pictType===B_TYPE&&!this.closedGop){if(!skipFrame&&this.firstSlice)this.skippedPictures++;skipFrame=true;break;}
      if(this.pictType===I_TYPE)this.sync=1;
      if(!this.next&&this.pictType===P_TYPE&&!this.sync){if(!skipFrame&&this.firstSlice)this.skippedPictures++;skipFrame=true;break;}
      if(!this.contextInitialized)break;
      if(!this.pictType)break;
      if(this.firstSlice){skipFrame=false;this.firstSlice=0;this.fieldStart(buf.length);}
      if(!this.cur)throw new Mpeg12DecodeError('current_picture not initialized');
      ptr=this.decodeSlice(mbY,buf,ptr,inputSize);
     }
     break;
   }
  }
 }

 private decodeSequence(gb:BitReader):void{
  const width=gb.read(12),height=gb.read(12);
  this.aspectRatioInfo=gb.read(4);
  this.frameRateIndex=gb.read(4);
  if(this.frameRateIndex===0||this.frameRateIndex>13){this.frameRateIndex=1;this.invalidFrameRateIndex=true;}
  this.bitRate=gb.read(18)*400;
  if(!gb.read1())throw new Mpeg12DecodeError('Marker bit missing in sequence header');
  gb.skip(10);gb.skip(1);
  if(gb.read1())this.loadMatrix(gb,this.chromaIntraMatrix,this.intraMatrix,true);
  else for(let i=0;i<64;i++){const j=this.permutation[i]!;this.intraMatrix[j]=this.chromaIntraMatrix[j]=mpeg1DefaultIntraMatrix[i]!;}
  if(gb.read1())this.loadMatrix(gb,this.chromaInterMatrix,this.interMatrix,false);
  else for(let i=0;i<64;i++){const j=this.permutation[i]!;this.interMatrix[j]=this.chromaInterMatrix[j]=mpeg1DefaultNonIntraMatrix[i]!;}
  if(gb.peek(23)!==0)throw new Mpeg12DecodeError('sequence header damaged');
  this.width=width;this.height=height;
  this.progressiveSequence=1;this.progressiveFrame=1;this.pictureStructure=PICT_FRAME;this.firstField=0;this.framePredFrameDct=1;this.chromaFormat=1;
  this.codec='mpeg1video';
  if(this.forceLowDelay)this.lowDelay=1;
 }
 /** mpeg_decode_user_data: the TMPGEXS test over the remaining buffer (input_size, not just this chunk). */
 private decodeUserData(buf:Uint8Array,ptr:number,size:number):void{
  if(size<=29)return;
  const signature=[0,0x54,0x4d,0x50,0x47,0x45,0x58,0x53,0];
  for(let i=0;i<20;i++)if(signature.every((byte,k)=>buf[ptr+i+k]===byte))this.tmpgexs=true;
 }
 private loadMatrix(gb:BitReader,matrix0:Uint16Array,matrix1:Uint16Array|null,intra:boolean):void{
  for(let i=0;i<64;i++){
   const j=this.permutation[zigzagDirect[i]!]!;let v=gb.read(8);
   if(v===0)throw new Mpeg12DecodeError('matrix damaged');
   if(intra&&i===0&&v!==8)v=8;
   matrix0[j]=v;if(matrix1)matrix1[j]=v;
  }
 }
 private decodeSequenceExtension(gb:BitReader):void{
  gb.skip(1);
  this.profile=gb.read(3);this.level=gb.read(4);
  this.progressiveSequence=gb.read1();
  this.chromaFormat=gb.read(2);
  if(!this.chromaFormat)this.chromaFormat=1;
  const hExt=gb.read(2),vExt=gb.read(2);
  this.width|=hExt<<12;this.height|=vExt<<12;
  const bitRateExt=gb.read(12);
  this.bitRate+=(bitRateExt<<18)*400;
  gb.skip(1);gb.skip(8);
  this.lowDelay=gb.read1();
  if(this.forceLowDelay)this.lowDelay=1;
  this.frameRateExt={num:gb.read(2)+1,den:gb.read(5)+1};
  this.codec='mpeg2video';
 }
 private decodeSequenceDisplayExtension(gb:BitReader):void{
  gb.skip(3);
  if(gb.read1()){this.colorPrimaries=gb.read(8);this.colorTransfer=gb.read(8);this.colorSpace=gb.read(8);}
  const w=gb.read(14);gb.skip(1);const h=gb.read(14);
  this.panScanWidth=16*w;this.panScanHeight=16*h;
 }
 private decodePictureDisplayExtension(gb:BitReader):void{
  let nofco=1;
  if(this.progressiveSequence){if(this.repeatFirstField){nofco++;if(this.topFieldFirst)nofco++;}}
  else if(this.pictureStructure===PICT_FRAME){nofco++;if(this.repeatFirstField)nofco++;}
  for(let i=0;i<nofco;i++){gb.readSigned(16);gb.skip(1);gb.readSigned(16);gb.skip(1);}
 }
 private decodeQuantMatrixExtension(gb:BitReader):void{
  if(gb.read1())this.loadMatrix(gb,this.chromaIntraMatrix,this.intraMatrix,true);
  if(gb.read1())this.loadMatrix(gb,this.chromaInterMatrix,this.interMatrix,false);
  if(gb.read1())this.loadMatrix(gb,this.chromaIntraMatrix,null,true);
  if(gb.read1())this.loadMatrix(gb,this.chromaInterMatrix,null,false);
 }
 private decodePictureCodingExtension(gb:BitReader):void{
  this.fullPel[0]=this.fullPel[1]=0;
  for(let i=0;i<2;i++)for(let k=0;k<2;k++){const f=gb.read(4);this.fCode[i]![k]=f+(f?0:1);}
  if(!this.pictType&&this.contextInitialized)throw new Mpeg12DecodeError('Missing picture start code');
  this.intraDcPrecision=gb.read(2);
  this.pictureStructure=gb.read(2);
  this.topFieldFirst=gb.read1();
  this.framePredFrameDct=gb.read1();
  this.concealmentMotionVectors=gb.read1();
  this.qScaleType=gb.read1();
  this.intraVlcFormat=gb.read1();
  this.alternateScan=gb.read1();
  this.repeatFirstField=gb.read1();
  gb.read1();
  this.progressiveFrame=gb.read1();
  this.permuteScantable(this.alternateScan?alternateVerticalScan:zigzagDirect);
 }
 private decodeGop(gb:BitReader):void{
  this.timecodeFrameStart=gb.read(25);
  this.closedGop=gb.read1();
  gb.read1();
 }
 /** mpeg1_decode_picture: false where Native returns AVERROR_INVALIDDATA (the picture type is then cleared). */
 private decodePictureHeader(gb:BitReader):boolean{
  gb.skip(10);
  this.pictType=gb.read(3);
  if(this.pictType===4)throw new Mpeg12UnsupportedError('MPEG-1 D-pictures are not supported');
  if(this.pictType===0||this.pictType>3)return false;
  this.vbvDelay=gb.read(16);
  if(this.pictType===P_TYPE||this.pictType===B_TYPE){
   this.fullPel[0]=gb.read1();let f=gb.read(3);f+=f?0:1;this.fCode[0]![0]=this.fCode[0]![1]=f;
  }
  if(this.pictType===B_TYPE){
   this.fullPel[1]=gb.read1();let f=gb.read(3);f+=f?0:1;this.fCode[1]![0]=this.fCode[1]![1]=f;
  }
  return true;
 }

 /** mpeg_decode_postinit. */
 private postinit():void{
  let ratio:Mpeg12Rational;
  if(this.codec==='mpeg1video'){
   const inv=numberToBoundedRational(mpeg1Aspect[this.aspectRatioInfo]??0,255);
   ratio=sar(Number(inv.den),Number(inv.num));
  }else{
   const a=mpeg2Aspect[this.aspectRatioInfo];
   if(this.aspectRatioInfo>1&&a){
    // dar = aspect / pan_scan * (width, height), all av_reduce'd to INT_MAX.
    const q1=this.panScanWidth&&this.panScanHeight?reduce(BigInt(a[0])*BigInt(this.panScanHeight),BigInt(a[1])*BigInt(this.panScanWidth)):{num:0,den:0};
    const dar=q1.den?reduce(BigInt(q1.num)*BigInt(this.width),BigInt(q1.den)*BigInt(this.height)):{num:0,den:0};
    const is=(n:number,d:number)=>BigInt(dar.num)*BigInt(d)===BigInt(n)*BigInt(dar.den)&&dar.den!==0;
    if(this.panScanWidth===0||this.panScanHeight===0||!is(4,3)&&!is(16,9))ratio=reduce(BigInt(a[0])*BigInt(this.height),BigInt(a[1])*BigInt(this.width));
    else ratio=reduce(BigInt(a[0])*BigInt(this.panScanHeight),BigInt(a[1])*BigInt(this.panScanWidth));
   }else if(a)ratio=sar(a[0],a[1]);
   else ratio=sar(0,1);
  }
  if(!checkSar(this.width,this.height,ratio))ratio=sar(0,1);
  const reinit=!this.contextInitialized||this.codedWidth!==this.width||this.codedHeight!==this.height||this.savedChromaFormat!==this.chromaFormat||this.savedProgressiveSeq!==this.progressiveSequence&&((this.height+15)&~15)!==((this.height+31)&~31);
  if(reinit){
   if(this.contextInitialized)throw new Mpeg12UnsupportedError('MPEG-1/2 sequence parameter changes within a stream are not supported');
   if(this.chromaFormat!==1)throw new Mpeg12UnsupportedError(`MPEG-2 ${this.chromaFormat===2?'4:2:2':'4:4:4'} chroma is not supported (only 4:2:0)`);
   if(this.width<=0||this.height<=0||this.width*this.height>this.maxPixels)throw new Mpeg12UnsupportedError(`MPEG-1/2 picture size ${this.width}x${this.height} exceeds the configured budget`);
   this.codedWidth=this.width;this.codedHeight=this.height;
   this.savedProgressiveSeq=this.progressiveSequence;this.savedChromaFormat=this.chromaFormat;
   this.mbWidth=(this.width+15)>>4;
   this.mbHeight=this.codec==='mpeg2video'&&!this.progressiveSequence?((this.height+31)>>5)*2:(this.height+15)>>4;
   this.hEdgePos=this.mbWidth*16;this.vEdgePos=this.mbHeight*16;
   this.contextInitialized=true;
  }
  let frameRate:Mpeg12Rational;
  const base=mpeg12FrameRates[this.frameRateIndex]!;
  if(this.codec==='mpeg1video')frameRate=sar(base[0],base[1]);
  else frameRate=reduce(BigInt(base[0]*this.frameRateExt.num),BigInt(base[1]*this.frameRateExt.den),1n<<30n);
  const bitRate=this.codec==='mpeg1video'&&this.bitRate&&(this.bitRate!==0x3ffff*400||this.vbvDelay!==0xffff)?this.bitRate:0;
  const maxRate=this.codec==='mpeg2video'&&this.bitRate&&this.bitRate!==0x3ffff*400?this.bitRate:0;
  const previous=this.info;
  // ff_set_dimensions and the rate/aspect exports happen once per context (re)initialisation; the aspect ratio is
  // recomputed for every picture.
  this.info=Object.freeze({codec:this.codec,width:this.width,height:this.height,sampleAspectRatio:ratio,frameRate:previous&&!reinit?previous.frameRate:frameRate,hasBFrames:previous&&!reinit?previous.hasBFrames:!this.lowDelay,progressiveSequence:!!this.progressiveSequence,profile:this.profile,level:this.level,bitRate:previous&&!reinit?previous.bitRate:bitRate,maxRate:previous&&!reinit?previous.maxRate:maxRate,chromaLocation:previous&&!reinit?previous.chromaLocation:this.codec==='mpeg1video'?2:1,colorPrimaries:this.colorPrimaries,colorTransfer:this.colorTransfer,colorSpace:this.colorSpace});
 }

 private allocPicture(dummy:boolean,reference:boolean):Picture{
  void reference;
  const size=this.mbWidth*16*this.mbHeight*16;
  return {y:new Uint8Array(size),u:new Uint8Array(size>>2),v:new Uint8Array(size>>2),mbType:new Int32Array(this.mbWidth*this.mbHeight),decoded:new Uint8Array(this.mbWidth*this.mbHeight),pictType:this.pictType,key:false,topFieldFirst:false,interlaced:false,repeatPict:0,dummy,codedNumber:dummy?-1:this.codedCount++,info:this.info};
 }
 /** mpeg_field_start for frame pictures: ff_mpv_frame_start, the dummy references and repeat_pict. */
 private fieldStart(bufSize:number):void{
  if(Math.floor(this.mbWidth*this.mbHeight*11/(33*2*8))>bufSize)throw new Mpeg12DecodeError('MPEG-1/2 packet too small for the picture size');
  this.mbSkipped=0;
  const cur=this.allocPicture(false,this.pictType!==B_TYPE);
  cur.topFieldFirst=!!this.topFieldFirst;
  cur.interlaced=!this.progressiveFrame&&!this.progressiveSequence;
  cur.pictType=this.pictType;cur.key=this.pictType===I_TYPE;
  this.cur=cur;
  if(this.pictType!==B_TYPE){this.last=this.next;this.next=cur;}
  if(!this.last&&this.pictType!==I_TYPE){
   const dummy=this.allocPicture(true,true);
   dummy.y.fill(0x80);dummy.u.fill(0x80);dummy.v.fill(0x80);
   this.last=dummy;
  }
  if(!this.next&&this.pictType===B_TYPE)this.next=this.allocPicture(true,true);
  cur.repeatPict=0;
  if(this.repeatFirstField){
   if(this.progressiveSequence)cur.repeatPict=this.topFieldFirst?4:2;
   else if(this.progressiveFrame)cur.repeatPict=1;
  }
 }
 /** slice_end: the output picture of a completed frame picture. */
 private sliceEnd():Picture|null{
  if(!this.contextInitialized||!this.cur)return null;
  if(!this.firstField&&!this.firstSlice){
   const cur=this.cur;
   for(let i=0;i<cur.decoded.length;i++)if(!cur.decoded[i])throw new Mpeg12DecodeError(`MPEG-1/2 picture ${cur.codedNumber} is missing macroblocks; error concealment is not implemented`);
   this.cur=null;
   if(this.pictType===B_TYPE||this.lowDelay)return cur;
   if(this.last&&!this.last.dummy)return this.last;
   return null;
  }
  return null;
 }

 private getQscale(gb:BitReader):number{const q=gb.read(5);return this.qScaleType?mpeg2NonLinearQscale[q]!:q<<1;}
 private decodeDc(gb:BitReader,component:number):number{
  const code=(component===0?dcLumVlc:dcChromaVlc).decode(gb);
  if(code<0)throw new Mpeg12DecodeError(`invalid dc code at ${this.mbX} ${this.mbY}`);
  return code===0?0:gb.readXbits(code);
 }
 private decodeMotion(gb:BitReader,fcode:number,pred:number):number{
  const code=mvVlc.decode(gb);
  if(code===0)return pred;
  if(code<0)throw new Mpeg12DecodeError(`invalid motion vector code at ${this.mbX} ${this.mbY}`);
  const sign=gb.read1(),shift=fcode-1;
  let val=code;
  if(shift){val=(val-1)<<shift;val|=gb.read(shift);val++;}
  if(sign)val=-val;
  val+=pred;
  const bits=5+shift;
  return (val<<(32-bits))>>(32-bits);
 }
 private damaged():never{throw new Mpeg12DecodeError(`ac-tex damaged at ${this.mbX} ${this.mbY}`);}

 /** ff_mpeg1_decode_block_intra. */
 private mpeg1BlockIntra(gb:BitReader,block:Int16Array,index:number):void{
  const component=index<=3?0:index-4+1,matrix=this.intraMatrix,qscale=this.qscale,scan=this.scantable;
  const dc=this.lastDc[component]!+this.decodeDc(gb,component);
  this.lastDc[component]=dc;
  block[0]=dc*matrix[0]!;
  let i=0;
  if((gb.cache()|0)>(0xbfffffff|0)){
   for(;;){
    const e=mpeg1RlVlc.decode(gb);let level=rlLevel(e),run=rlRun(e),j:number;
    if(level!==0){
     i+=run;if(i>MAX_INDEX)break;
     j=scan[i]!;
     level=(level*qscale*matrix[j]!)>>4;level=(level-1)|1;
     const s=gb.read1();if(s)level=-level;
    }else{
     run=gb.read(6)+1;level=gb.readSigned(8);
     if(level===-128)level=gb.read(8)-256;else if(level===0)level=gb.read(8);
     i+=run;if(i>MAX_INDEX)break;
     j=scan[i]!;
     if(level<0){level=-level;level=(level*qscale*matrix[j]!)>>4;level=(level-1)|1;level=-level;}
     else{level=(level*qscale*matrix[j]!)>>4;level=(level-1)|1;}
    }
    block[j]=level;
    if((gb.cache()|0)<=(0xbfffffff|0))break;
   }
  }
  gb.skip(2);
  if(i>MAX_INDEX)this.damaged();
 }
 private mpeg1BlockInter(gb:BitReader,block:Int16Array,n:number):void{
  const scan=this.scantable,matrix=this.interMatrix,qscale=this.qscale;
  let i=-1;
  let done=false;
  if((gb.cache()|0)<0){
   let level=(3*qscale*matrix[0]!)>>5;level=(level-1)|1;
   if(gb.cache()&0x40000000)level=-level;
   block[0]=level;i++;gb.skip(2);
   if((gb.cache()|0)<=(0xbfffffff|0))done=true;
  }
  if(!done)for(;;){
   const e=mpeg1RlVlc.decode(gb);let level=rlLevel(e),run=rlRun(e),j:number;
   if(level!==0){
    i+=run;if(i>MAX_INDEX)break;
    j=scan[i]!;
    level=((level*2+1)*qscale*matrix[j]!)>>5;level=(level-1)|1;
    if(gb.read1())level=-level;
   }else{
    run=gb.read(6)+1;level=gb.readSigned(8);
    if(level===-128)level=gb.read(8)-256;else if(level===0)level=gb.read(8);
    i+=run;if(i>MAX_INDEX)break;
    j=scan[i]!;
    if(level<0){level=-level;level=((level*2+1)*qscale*matrix[j]!)>>5;level=(level-1)|1;level=-level;}
    else{level=((level*2+1)*qscale*matrix[j]!)>>5;level=(level-1)|1;}
   }
   block[j]=level;
   if((gb.cache()|0)<=(0xbfffffff|0))break;
  }
  gb.skip(2);
  if(i>MAX_INDEX)this.damaged();
  this.blockLastIndex[n]=i;
 }
 private mpeg2BlockNonIntra(gb:BitReader,block:Int16Array,n:number):void{
  const scan=this.scantable,qscale=this.qscale,matrix=n<4?this.interMatrix:this.chromaInterMatrix;
  let mismatch=1,i=-1,done=false;
  if((gb.cache()|0)<0){
   let level=(3*qscale*matrix[0]!)>>5;
   if(gb.cache()&0x40000000)level=-level;
   block[0]=level;mismatch^=level;i++;gb.skip(2);
   if((gb.cache()|0)<=(0xbfffffff|0))done=true;
  }
  if(!done)for(;;){
   const e=mpeg1RlVlc.decode(gb);let level=rlLevel(e),run=rlRun(e),j:number;
   if(level!==0){
    i+=run;if(i>MAX_INDEX)break;
    j=scan[i]!;
    level=((level*2+1)*qscale*matrix[j]!)>>5;
    if(gb.read1())level=-level;
   }else{
    run=gb.read(6)+1;level=gb.readSigned(12);
    i+=run;if(i>MAX_INDEX)break;
    j=scan[i]!;
    if(level<0){level=((-level*2+1)*qscale*matrix[j]!)>>5;level=-level;}
    else level=((level*2+1)*qscale*matrix[j]!)>>5;
   }
   mismatch^=level;block[j]=level;
   if((gb.cache()|0)<=(0xbfffffff|0))break;
  }
  gb.skip(2);
  block[63]=block[63]!^(mismatch&1);
  if(i>MAX_INDEX)this.damaged();
  this.blockLastIndex[n]=i;
 }
 private mpeg2BlockIntra(gb:BitReader,block:Int16Array,n:number):void{
  const scan=this.scantable,qscale=this.qscale;
  let matrix:Uint16Array,component:number;
  if(n<4){matrix=this.intraMatrix;component=0;}else{matrix=this.chromaIntraMatrix;component=(n&1)+1;}
  const dc=this.lastDc[component]!+this.decodeDc(gb,component);
  this.lastDc[component]=dc;
  block[0]=dc*(1<<(3-this.intraDcPrecision));
  let mismatch=block[0]!^1,i=0;
  const rl:RlVlc=this.intraVlcFormat?mpeg2RlVlc:mpeg1RlVlc;
  for(;;){
   const e=rl.decode(gb);let level=rlLevel(e),run=rlRun(e),j:number;
   if(level===127)break;
   if(level!==0){
    i+=run;if(i>MAX_INDEX)break;
    j=scan[i]!;
    level=(level*qscale*matrix[j]!)>>4;
    if(gb.read1())level=-level;
   }else{
    run=gb.read(6)+1;level=gb.readSigned(12);
    i+=run;if(i>MAX_INDEX)break;
    j=scan[i]!;
    if(level<0){level=(-level*qscale*matrix[j]!)>>4;level=-level;}
    else level=(level*qscale*matrix[j]!)>>4;
   }
   mismatch^=level;block[j]=level;
  }
  block[63]=block[63]!^(mismatch&1);
  if(i>MAX_INDEX)this.damaged();
 }

 /** mpeg_decode_mb; returns the updated skip run. */
 private decodeMb(gb:BitReader,skipRun:number):number{
  const cur=this.cur!,mbXY=this.mbX+this.mbY*this.mbWidth;
  if(skipRun--!==0){
   if(this.pictType===P_TYPE){
    this.mbSkipped=1;
    cur.mbType[mbXY]=MB_TYPE_SKIP|MB_TYPE_FORWARD_MV|MB_TYPE_16x16;
   }else{
    const prev=this.mbX?cur.mbType[mbXY-1]!:cur.mbType[this.mbWidth+(this.mbY-1)*this.mbWidth-1]??0;
    if(prev&7)throw new Mpeg12DecodeError('skip with previntra');
    cur.mbType[mbXY]=prev|MB_TYPE_SKIP;
    if((this.mv[0]![0]![0]!|this.mv[0]![0]![1]!|this.mv[1]![0]![0]!|this.mv[1]![0]![1]!)===0)this.mbSkipped=1;
   }
   return skipRun;
  }
  let mbType:number;
  if(this.pictType===P_TYPE){mbType=mbPtypeVlc.decode(gb);if(mbType<0)throw new Mpeg12DecodeError(`Invalid mb type in P-frame at ${this.mbX} ${this.mbY}`);}
  else if(this.pictType===B_TYPE){mbType=mbBtypeVlc.decode(gb);if(mbType<0)throw new Mpeg12DecodeError(`Invalid mb type in B-frame at ${this.mbX} ${this.mbY}`);}
  else{
   if(gb.read1()===0){if(gb.read1()===0)throw new Mpeg12DecodeError(`Invalid mb type in I-frame at ${this.mbX} ${this.mbY}`);mbType=MB_TYPE_QUANT|1;}
   else mbType=1;
  }
  const blocks=this.blocks;
  if(mbType&7){
   for(const b of blocks)b.fill(0);
   if(this.pictureStructure===PICT_FRAME&&!this.framePredFrameDct)this.interlacedDct=gb.read1();
   if(mbType&MB_TYPE_QUANT)this.qscale=this.getQscale(gb);
   if(this.concealmentMotionVectors){
    const lm=this.lastMv[0]!;
    const x=this.decodeMotion(gb,this.fCode[0]![0]!,lm[0]![0]!);
    this.mv[0]![0]![0]=lm[0]![0]=lm[1]![0]=x;
    const y=this.decodeMotion(gb,this.fCode[0]![1]!,lm[0]![1]!);
    this.mv[0]![0]![1]=lm[0]![1]=lm[1]![1]=y;
    gb.skip(1);
   }else for(const d of this.lastMv)for(const f of d){f[0]=0;f[1]=0;}
   this.mbIntra=1;
   if(this.codec==='mpeg2video')for(let i=0;i<6;i++)this.mpeg2BlockIntra(gb,blocks[i]!,i);
   else for(let i=0;i<6;i++)this.mpeg1BlockIntra(gb,blocks[i]!,i);
  }else{
   if(mbType&MB_TYPE_ZERO_MV){
    this.mvDir=1;
    if(this.pictureStructure===PICT_FRAME&&!this.framePredFrameDct)this.interlacedDct=gb.read1();
    this.mvType=MV_TYPE_16X16;
    if(mbType&MB_TYPE_QUANT)this.qscale=this.getQscale(gb);
    const lm=this.lastMv[0]!;lm[0]![0]=lm[0]![1]=lm[1]![0]=lm[1]![1]=0;
    this.mv[0]![0]![0]=this.mv[0]![0]![1]=0;
   }else{
    let motionType:number;
    if(this.pictureStructure===PICT_FRAME&&this.framePredFrameDct)motionType=MT_FRAME;
    else{motionType=gb.read(2);if(this.pictureStructure===PICT_FRAME&&mbType&MB_TYPE_CBP)this.interlacedDct=gb.read1();}
    if(mbType&MB_TYPE_QUANT)this.qscale=this.getQscale(gb);
    this.mvDir=(mbType>>12)&3;
    switch(motionType){
     case MT_FRAME:
      mbType|=MB_TYPE_16x16;this.mvType=MV_TYPE_16X16;
      for(let i=0;i<2;i++)if(mbType&(MB_TYPE_FORWARD_MV<<i)){
       const lm=this.lastMv[i]!,m=this.mv[i]![0]!;
       m[0]=lm[0]![0]=lm[1]![0]=this.decodeMotion(gb,this.fCode[i]![0]!,lm[0]![0]!);
       m[1]=lm[0]![1]=lm[1]![1]=this.decodeMotion(gb,this.fCode[i]![1]!,lm[0]![1]!);
       if(this.fullPel[i]){m[0]*=2;m[1]*=2;}
      }
      break;
     case MT_FIELD:
      this.mvType=MV_TYPE_FIELD;
      mbType|=MB_TYPE_16x8|MB_TYPE_INTERLACED;
      for(let i=0;i<2;i++)if(mbType&(MB_TYPE_FORWARD_MV<<i))for(let j=0;j<2;j++){
       this.fieldSelect[i]![j]=gb.read1();
       const lm=this.lastMv[i]![j]!,m=this.mv[i]![j]!;
       let val=this.decodeMotion(gb,this.fCode[i]![0]!,lm[0]!);lm[0]=val;m[0]=val;
       val=this.decodeMotion(gb,this.fCode[i]![1]!,lm[1]!>>1);lm[1]=2*val;m[1]=val;
      }
      break;
     case MT_DMV:
      if(this.progressiveSequence)throw new Mpeg12DecodeError('MT_DMV in progressive_sequence');
      throw new Mpeg12UnsupportedError('MPEG-2 dual-prime motion compensation is not supported');
     default:throw new Mpeg12DecodeError(`00 motion_type at ${this.mbX} ${this.mbY}`);
    }
   }
   this.mbIntra=0;
   this.lastDc[0]=this.lastDc[1]=this.lastDc[2]=128<<this.intraDcPrecision;
   if(mbType&MB_TYPE_CBP){
    for(const b of blocks)b.fill(0);
    let cbp=mbPatVlc.decode(gb);
    if(cbp<=0)throw new Mpeg12DecodeError(`invalid cbp ${cbp} at ${this.mbX} ${this.mbY}`);
    if(this.codec==='mpeg2video'){
     cbp<<=6;
     for(let i=0;i<6;i++){if(cbp&(1<<11))this.mpeg2BlockNonIntra(gb,blocks[i]!,i);else this.blockLastIndex[i]=-1;cbp+=cbp;}
    }else{
     for(let i=0;i<6;i++){if(cbp&32)this.mpeg1BlockInter(gb,blocks[i]!,i);else this.blockLastIndex[i]=-1;cbp+=cbp;}
    }
   }else this.blockLastIndex.fill(-1);
  }
  cur.mbType[mbXY]=mbType;
  return skipRun;
 }

 /** mpeg_decode_slice; returns the buffer position after the slice. */
 private decodeSlice(mbY:number,buf:Uint8Array,ptr:number,size:number):number{
  const gb=new BitReader(buf,ptr,ptr+size);
  if(this.codec!=='mpeg1video'&&this.mbHeight>2800/16)gb.skip(3);
  this.interlacedDct=0;
  this.qscale=this.getQscale(gb);
  if(this.qscale===0)throw new Mpeg12DecodeError('qscale == 0');
  if(!gb.skip1Stop8Data())throw new Mpeg12DecodeError('slice header damaged');
  this.mbX=0;
  while(gb.left()>0){
   const code=mbIncrVlc.decode(gb);
   if(code<0)throw new Mpeg12DecodeError('first mb_incr damaged');
   if(code>=33){if(code===33)this.mbX+=33;}
   else{this.mbX+=code;break;}
  }
  if(this.mbX>=this.mbWidth)throw new Mpeg12DecodeError('initial skip overflow');
  this.mbY=mbY;
  this.lastDc[0]=this.lastDc[1]=this.lastDc[2]=128<<this.intraDcPrecision;
  for(const d of this.lastMv)for(const f of d){f[0]=0;f[1]=0;}
  let skipRun=0;
  for(;;){
   skipRun=this.decodeMb(gb,skipRun);
   this.reconstructMb();
   if(++this.mbX>=this.mbWidth){
    this.mbX=0;this.mbY++;
    if(this.mbY>=this.mbHeight){
     const left=gb.left();
     let d10=false;
     if(left>=32){
      const copy=new BitReader(buf,ptr,ptr+size);copy.pos=gb.pos;copy.align();
      if(copy.peek(24)===0x060e2b)d10=true;
      if(left>32&&copy.peek(32)===0x201)throw new Mpeg12UnsupportedError('MPEG-2 m704 alpha data is not supported');
     }
     if(left<0||left&&gb.peek(Math.min(left,23))&&!d10)throw new Mpeg12DecodeError(`end mismatch left=${left}`);
     break;
    }
    const left=gb.left();
    if(this.mbY>=((this.height+15)>>4)&&!this.progressiveSequence&&left<=25&&left>=0&&skipRun===-1&&(!left||gb.peek(left)===0))break;
   }
   if(skipRun===-1){
    skipRun=0;let endOfSlice=false;
    for(;;){
     const code=mbIncrVlc.decode(gb);
     if(code<0)throw new Mpeg12DecodeError('mb incr damaged');
     if(code>=33){
      if(code===33)skipRun+=33;
      else if(code===35){
       if(skipRun!==0||gb.peek(15)!==0)throw new Mpeg12DecodeError('slice mismatch');
       endOfSlice=true;break;
      }
     }else{skipRun+=code;break;}
    }
    if(endOfSlice)break;
    if(skipRun){
     if(this.pictType===I_TYPE)throw new Mpeg12DecodeError(`skipped MB in I-frame at ${this.mbX} ${this.mbY}`);
     this.mbIntra=0;this.blockLastIndex.fill(-1);
     this.lastDc[0]=this.lastDc[1]=this.lastDc[2]=128<<this.intraDcPrecision;
     this.mvType=MV_TYPE_16X16;
     if(this.pictType===P_TYPE){
      this.mvDir=1;
      this.mv[0]![0]![0]=this.mv[0]![0]![1]=0;
      const lm=this.lastMv[0]!;lm[0]![0]=lm[0]![1]=lm[1]![0]=lm[1]![1]=0;
      this.fieldSelect[0]![0]=(PICT_FRAME-1)&1;
     }else{
      this.mv[0]![0]![0]=this.lastMv[0]![0]![0]!;this.mv[0]![0]![1]=this.lastMv[0]![0]![1]!;
      this.mv[1]![0]![0]=this.lastMv[1]![0]![0]!;this.mv[1]![0]![1]=this.lastMv[1]![0]![1]!;
      this.fieldSelect[0]![0]=this.fieldSelect[1]![0]=(PICT_FRAME-1)&1;
     }
    }
   }
  }
  if(gb.left()<0)throw new Mpeg12DecodeError(`overread ${-gb.left()}`);
  return ptr+((gb.pos-1)>>3);
 }

 /** ff_mpv_reconstruct_mb for FMT_MPEG1 frame pictures. */
 private reconstructMb():void{
  const cur=this.cur!,ls=this.mbWidth*16,uls=ls>>1,mbXY=this.mbX+this.mbY*this.mbWidth;
  if(this.mbY>=this.mbHeight||this.mbX>=this.mbWidth)throw new Mpeg12DecodeError('macroblock outside the picture');
  cur.decoded[mbXY]=1;
  this.mbSkipped=0;
  const destY=this.mbY*16*ls+this.mbX*16,destC=this.mbY*8*uls+this.mbX*8;
  const dctLinesize=ls<<this.interlacedDct,dctOffset=this.interlacedDct?ls:ls*8;
  const blocks=this.blocks;
  if(!this.mbIntra){
   let avg=false;
   if(this.mvDir&1){this.motion(cur,destY,destC,0,this.last!,avg);avg=true;}
   if(this.mvDir&2)this.motion(cur,destY,destC,1,this.next!,avg);
   const add=(i:number,dest:Uint8Array,offset:number,stride:number)=>{if(this.blockLastIndex[i]!>=0)this.idctAdd(blocks[i]!,dest,offset,stride);};
   add(0,cur.y,destY,dctLinesize);add(1,cur.y,destY+8,dctLinesize);
   add(2,cur.y,destY+dctOffset,dctLinesize);add(3,cur.y,destY+dctOffset+8,dctLinesize);
   add(4,cur.u,destC,uls);add(5,cur.v,destC,uls);
  }else{
   this.idctPut(blocks[0]!,cur.y,destY,dctLinesize);this.idctPut(blocks[1]!,cur.y,destY+8,dctLinesize);
   this.idctPut(blocks[2]!,cur.y,destY+dctOffset,dctLinesize);this.idctPut(blocks[3]!,cur.y,destY+dctOffset+8,dctLinesize);
   this.idctPut(blocks[4]!,cur.u,destC,uls);this.idctPut(blocks[5]!,cur.v,destC,uls);
  }
 }
 /** mpv_motion_internal (is_mpeg12) for frame pictures: 16x16 and field prediction. */
 private motion(cur:Picture,destY:number,destC:number,dir:number,ref:Picture,avg:boolean):void{
  if(this.mvType===MV_TYPE_16X16){
   const m=this.mv[dir]![0]!;
   this.mpegMotion(cur,destY,destC,ref,avg,false,false,0,m[0]!,m[1]!,16);
  }else if(this.mvType===MV_TYPE_FIELD){
   for(let f=0;f<2;f++){const m=this.mv[dir]![f]!;this.mpegMotion(cur,destY,destC,ref,avg,true,f===1,this.fieldSelect[dir]![f]!,m[0]!,m[1]!,8);}
  }else if(this.mvType===MV_TYPE_16X8||this.mvType===MV_TYPE_DMV)throw new Mpeg12UnsupportedError('MPEG-2 16x8 and dual-prime prediction are not supported');
 }
 /** mpeg_motion_internal with is_mpeg12 = 1 and 4:2:0 chroma. */
 private mpegMotion(cur:Picture,destY:number,destC:number,ref:Picture,avg:boolean,fieldBased:boolean,bottomField:boolean,fieldSelect:number,motionX:number,motionY:number,h:number):void{
  const fb=fieldBased?1:0,ls=this.mbWidth*16,uls=ls>>1;
  const vEdgePos=this.vEdgePos>>fb,linesize=ls<<fb,uvlinesize=uls<<fb;
  const dxy=((motionY&1)<<1)|(motionX&1);
  const srcX=this.mbX*16+(motionX>>1),srcY=(this.mbY<<(4-fb))+(motionY>>1);
  const mx=Math.trunc(motionX/2),my=Math.trunc(motionY/2);
  const uvdxy=((my&1)<<1)|(mx&1),uvsrcX=this.mbX*8+(mx>>1),uvsrcY=(this.mbY<<(3-fb))+(my>>1);
  if((srcX>>>0)>=Math.max(this.hEdgePos-(motionX&1)-15,0)||(srcY>>>0)>=Math.max(vEdgePos-(motionY&1)-h+1,0)){
   // Native logs "MPEG motion vector out of boundary" and leaves the block as the frame buffer held it.
   throw new Mpeg12DecodeError(`MPEG motion vector out of boundary (${srcX} ${srcY})`);
  }
  let pY=srcY*linesize+srcX,pC=uvsrcY*uvlinesize+uvsrcX,dY=destY,dC=destC;
  if(bottomField){dY+=ls;dC+=uls;}
  if(fieldSelect){pY+=ls;pC+=uls;}
  const op=avg?avgPixels:putPixels;
  const ch=h>>1,uvw=8+(uvdxy&1),uvh=ch+(uvdxy>>1);
  // The kernels read (uvdxy & 1) extra columns and (uvdxy >> 1) extra rows; a vector the luma check admits can still
  // point the chroma block past the reference plane only in damaged streams.
  if(pC<0||pC+(uvh-1)*uvlinesize+uvw>ref.u.length)throw new Mpeg12DecodeError('MPEG chroma motion vector out of the reference picture');
  op(cur.y,dY,ref.y,pY,linesize,16,h,dxy);
  op(cur.u,dC,ref.u,pC,uvlinesize,8,ch,uvdxy);
  op(cur.v,dC,ref.v,pC,uvlinesize,8,ch,uvdxy);
 }
}

/**
 * The packets the mpegvideo parser (libavcodec/mpegvideo_parser.c mpeg1_find_frame_end with ff_combine_frame) cuts from
 * an elementary stream: [start, end) byte ranges in order. A frame ends before the first picture, sequence or GOP start
 * code that follows its slices, or after a sequence end code; the bytes left at EOF are the last packet. The boundaries
 * do not depend on how the demuxer chunks its reads.
 */
export function splitMpeg12Frames(buf:Uint8Array):Array<[number,number]>{
 const frames:Array<[number,number]>=[];
 let start=0,scan=0,state=0xffffffff,found=0;
 for(;;){
  let end=-1,i=scan;
  for(;i<buf.length;i++){
   if(found&1){
    if(state===EXT_START_CODE&&(buf[i]!&0xf0)!==0x80)found--;
    else if(state===EXT_START_CODE+2){
     if((buf[i]!&3)===3)found=0;
     else found=(found+1)&3;
    }
    state=(state+1)>>>0;
   }else{
    let p:number;[p,state]=findStartCode(buf,i,buf.length,state);i=p-1;
    if(found===0&&state>=SLICE_MIN_START_CODE&&state<=SLICE_MAX_START_CODE){i++;found=4;}
    if(state===SEQ_END_CODE){found=0;end=i+1;break;}
    if(found===2&&state===SEQ_START_CODE)found=0;
    if(found<4&&state===EXT_START_CODE)found++;
    if(found===4&&(state&0xffffff00)===0x100&&(state<SLICE_MIN_START_CODE||state>SLICE_MAX_START_CODE)){found=0;end=i-3;break;}
   }
  }
  if(end<0){if(start<buf.length)frames.push([start,buf.length]);return frames;}
  // ff_combine_frame: an end before the buffered start (i - 3 across the previous packet) still yields the buffered bytes.
  if(end>start)frames.push([start,end]);
  start=Math.max(end,start);scan=start;state=0xffffffff;
 }
}
