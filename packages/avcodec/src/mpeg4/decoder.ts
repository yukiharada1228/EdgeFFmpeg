// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-4 Part 2 video decoder for rectangular, progressive, half-pel 8-bit 4:2:0 streams (Simple Profile I/P-VOPs and the
// Advanced Simple Profile B-VOPs, 4MV, MPEG quantisation and packed B-frames), adapted from the pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8) C paths:
// - libavcodec/mpeg4videodec.c: ff_mpeg4_pred_ac, mpeg4_is_resync, ff_mpeg4_decode_video_packet_header, mpeg4_pred_dc,
//   mpeg4_get_level_dc, mpeg4_decode_dc, mpeg4_decode_block, mpeg4_decode_mb, mpeg4_decode_gop_header,
//   mpeg4_decode_profile_level, mpeg4_decode_visual_object, mpeg4_load_default_matrices, decode_vol_header,
//   decode_user_data, decode_vop_header, ff_mpeg4_parse_picture_header, ff_mpeg4_workaround_bugs (with
//   switch_to_xvid_idct), mpeg4_decode_picture_header and ff_mpeg4_frame_end (the packed B-frame reorder buffer)
// - libavcodec/h263dec.c: decode_slice and ff_h263_decode_frame; libavcodec/ituh263dec.c: ff_h263_resync and
//   ff_h263_decode_motion; libavcodec/h263.c: ff_h263_pred_motion and ff_h263_update_motion_val; libavcodec/h263.h:
//   ff_h263_round_chroma and ff_h263_clean_intra_table_entries
// - libavcodec/mpeg4video.c: ff_mpeg4_get_video_packet_prefix_length, ff_mpeg4_clean_buffers, ff_mpeg4_init_direct_mv and
//   ff_mpeg4_set_direct_mv; libavcodec/mpeg4video_parser.c: mpeg4_find_frame_end (splitMpeg4Frames)
// - libavcodec/mpegvideo.c: ff_mpv_init_context_frame (the dc_val/ac_val/motion_val layouts), ff_clean_intra_table_entries,
//   ff_init_block_index and ff_set_qscale; libavcodec/mpegvideo_dec.c: ff_mpv_frame_start, ff_mpv_alloc_dummy_frames,
//   color_frame, ff_mpv_reconstruct_mb and mpv_reconstruct_mb_internal for FMT_H263; libavcodec/mpegvideo_motion.c:
//   hpel_motion, mpeg_motion_internal (H.263 chroma vectors, emulated edges), chroma_4mv_motion and apply_8x8
// - libavcodec/mpegvideo_unquantize.c: dct_unquantize_h263_intra (the NEON version gives the same int16 results) and the
//   dct_unquantize_mpeg2_intra/_bitexact/inter pair MPEG quantisation uses
// - the hpeldsp put/avg/put_no_rnd kernels, ff_simple_idct_neon with FF_IDCT_PERM_PARTTRANS (idct=auto on darwin-arm64),
//   the C simple IDCT (-idct simple, -cpuflags 0) and the Xvid IDCT (./xvid-idct.ts) for Xvid streams.
// Quarter-pel, GMC/static sprites, interlaced field prediction and DCT, data partitioning/RVLC, shapes, scalability,
// NEWPRED, reduced resolution, the studio profile and H.263 short headers raise Mpeg4UnsupportedError; damaged data
// raises Mpeg4DecodeError where Native would conceal it (error resilience is not ported).
// Copyright (c) 2000-2010 Fabrice Bellard, Michael Niedermayer and contributors. See ../../NOTICE-MPEG4-DECODER.
import {mjpegIdctPermutation,simpleIdctAddC,simpleIdctAddNeon,simpleIdctPutC,simpleIdctPutNeon} from '../mjpeg-idct.js';
import {zigzagDirect} from '../mjpeg-tables.js';
import {BitReader} from '../mpeg12/vlc.js';
import {alternateHorizontalScan,alternateVerticalScan,cDcScaleTable,yDcScaleTable} from './tables.js';
import {cbpyVlc,dcChromVlc,dcLumVlc,h263RlInter,interMcbpcVlc,intraMcbpcVlc,mbTypeBVlc,mpeg4RlIntra,mvVlc,RL_ESCAPE,RL_ILLEGAL,MB_TYPE_16x16,MB_TYPE_8x8,MB_TYPE_ACPRED,MB_TYPE_BIDIR_MV,MB_TYPE_DIRECT2,MB_TYPE_FORWARD_MV,MB_TYPE_BACKWARD_MV,MB_TYPE_INTERLACED,MB_TYPE_INTRA,MB_TYPE_SKIP} from './vlc.js';
import type {Mpeg4RlTable} from './vlc.js';
import {xvidIdctAdd,xvidIdctPut} from './xvid-idct.js';

/** Damaged or inconsistent data: Native would log the error and conceal or drop the picture. */
/** Damaged or unusable data Native's decoder rejects; reason 'no-vol' marks a VOP met before any VOL header. */
export class Mpeg4DecodeError extends Error {constructor(message:string,readonly reason:'no-vol'|null=null){super(message);this.name='Mpeg4DecodeError';}}
/** A valid stream feature outside the ported subset. */
export class Mpeg4UnsupportedError extends Error {constructor(message:string){super(message);this.name='Mpeg4UnsupportedError';}}

/** idctdsp selection for idct=auto: 'neon' (darwin-arm64) or 'c' (-idct simple, -cpuflags 0); Xvid streams switch to the Xvid IDCT. */
export type Mpeg4Idct='neon'|'c';
export interface Mpeg4DecoderOptions {
 readonly idct?:Mpeg4Idct;
 /** avctx->idct_algo is FF_IDCT_AUTO (the default): Xvid streams then switch to the Xvid IDCT. */
 readonly autoIdct?:boolean;
 /** AVCodecContext.codec_tag (the container FourCC as a little-endian number, 0 for raw streams). */
 readonly codecTag?:number;
 /** AVCodecContext.extradata: parsed by decode_init before the first packet. */
 readonly extradata?:Uint8Array;
 /** AV_CODEC_FLAG_BITEXACT (the bit-exact MPEG-2 intra dequantiser). */
 readonly bitexact?:boolean;
 /** Upper bound on width * height (the resource budget). */
 readonly maxPixels?:number;
}
export interface Mpeg4Rational {readonly num:number;readonly den:number}
export interface Mpeg4StreamInfo {
 readonly width:number;readonly height:number;
 /** avctx->sample_aspect_ratio after ff_set_sar (0/1 when unknown or invalid). */
 readonly sampleAspectRatio:Mpeg4Rational;
 /** avctx->framerate: vop_time_increment_resolution over fixed_vop_time_increment (1 without a fixed rate). */
 readonly frameRate:Mpeg4Rational;
 readonly lowDelay:boolean;
 readonly profile:number;readonly level:number;
 /** The visual object's colour description (2 = unspecified) and video_range (null when absent). */
 readonly colorPrimaries:number;readonly colorTransfer:number;readonly colorSpace:number;readonly fullRange:boolean|null;
 /** The IDCT in use ('xvid' once ff_mpeg4_workaround_bugs switched to it). */
 readonly idct:'neon'|'c'|'xvid';
}
export interface Mpeg4DecodedFrame {
 readonly width:number;readonly height:number;readonly pixelFormat:'yuv420p';
 readonly planes:readonly [Uint8Array,Uint8Array,Uint8Array];
 readonly linesizes:readonly [number,number,number];
 readonly pictType:'I'|'P'|'B';readonly key:boolean;
 /** The VOP time (in 1/vop_time_increment_resolution units). */
 readonly time:number;
 /** Coded (decode order) picture number. */
 readonly codedNumber:number;
 /** The duplicate of the last reference that the end-of-stream flush outputs after a trailing not-coded VOP. */
 readonly repeated:boolean;
 /**
  * The tag of the decode() call that allocated the picture (ff_decode_frame_props copies that packet's pts and duration);
  * for the repeated picture, the tag of the last decode() call (the props of the last input packet).
  */
 readonly tag:number;
 readonly info:Mpeg4StreamInfo;
}

const I_TYPE=1,P_TYPE=2,B_TYPE=3,S_TYPE=4;
const MV_DIR_FORWARD=1,MV_DIR_BACKWARD=2,MV_TYPE_16X16=0,MV_TYPE_8X8=1;
const FF_BUG_UMP4=8,FF_BUG_NO_PADDING=16,FF_BUG_DC_CLIP=4096,FF_BUG_EDGE=1<<10,FF_BUG_AUTODETECT=1;
const VOS_STARTCODE=0x1b0,USER_DATA_STARTCODE=0x1b2,GOP_STARTCODE=0x1b3,VISUAL_OBJ_STARTCODE=0x1b5,VOP_STARTCODE=0x1b6;
const SLICE_OK=0,SLICE_END=-2;
const MAX_NVOP_SIZE=19;
const mpeg4DcThreshold=[99,13,15,17,19,21,23,0];
const h263PixelAspect:ReadonlyArray<readonly [number,number]>=[[0,1],[1,1],[12,11],[10,11],[16,11],[40,33],[0,1],[0,1],[0,1],[0,1],[0,1],[0,1],[0,1],[0,1],[0,1],[0,1]];
const defaultIntraMatrix=Uint8Array.of(8,17,18,19,21,23,25,27,17,18,19,21,23,25,27,28,20,21,22,23,24,26,28,30,21,22,23,24,26,28,30,32,22,23,24,26,28,30,32,35,23,24,26,28,30,32,35,38,25,26,28,30,32,35,38,41,27,28,30,32,35,38,41,45);
const defaultNonIntraMatrix=Uint8Array.of(16,17,18,19,20,21,22,23,17,18,19,20,21,22,23,24,18,19,20,21,22,23,24,25,19,20,21,22,23,24,26,27,20,21,22,23,25,26,27,28,21,22,23,24,26,27,28,30,22,23,24,26,27,28,30,31,23,24,25,27,28,30,31,33);
const chromaRoundTab=Uint8Array.of(0,0,0,1,1,1,1,1,0,0,0,0,0,0,1,1);
const h263RoundChroma=(x:number)=>chromaRoundTab[x&15]!+(x>>3);
const midPred=(a:number,b:number,c:number)=>Math.max(Math.min(a,b),Math.min(Math.max(a,b),c));
const roundedDiv=(a:number,b:number)=>Math.trunc((a>=0?a+(b>>1):a-(b>>1))/b);
const signExtend=(v:number,bits:number)=>(v<<(32-bits))>>(32-bits);
const av_log2=(v:number)=>31-Math.clz32(v|1);
const rl32=(s:string)=>s.charCodeAt(0)|s.charCodeAt(1)<<8|s.charCodeAt(2)<<16|s.charCodeAt(3)<<24;
const unsignedLess=(value:number,bound:number)=>(value>>>0)<bound;

/** A decoded picture with the per-macroblock tables the prediction of later pictures reads (also ../h263/decoder.ts). */
export interface Mpeg4Picture {
 readonly y:Uint8Array;readonly u:Uint8Array;readonly v:Uint8Array;
 readonly mbType:Int32Array;readonly mbskip:Uint8Array;readonly qscale:Int8Array;
 /** motion_val[0] as (x, y) int16 pairs with 4 pairs of leading padding. */
 readonly motion:Int16Array;
 pictType:number;readonly dummy:boolean;readonly codedNumber:number;readonly time:number;readonly info:Mpeg4StreamInfo|null;readonly tag:number;
}

/** A small C-style sscanf for the decode_user_data patterns: %d, %c, %*[^x] and literal characters (a space matches any whitespace). */
function scan(input:string,format:string):{count:number;values:Array<number|string>}{
 let i=0,f=0,count=0;const values:Array<number|string>=[];
 const isSpace=(c:string|undefined)=>c!==undefined&&/\s/.test(c);
 while(f<format.length){
  const fc=format[f]!;
  if(fc==='%'){
   const spec=format.slice(f+1);
   if(spec.startsWith('d')){
    while(isSpace(input[i]))i++;
    const m=/^[+-]?\d+/.exec(input.slice(i));
    if(!m)return {count,values};
    values.push(parseInt(m[0],10));i+=m[0].length;count++;f+=2;continue;
   }
   if(spec.startsWith('c')){
    if(i>=input.length)return {count,values};
    values.push(input[i]!);i++;count++;f+=2;continue;
   }
   const set=/^\*\[\^(.)\]/.exec(spec);
   if(set){
    const start=i;while(i<input.length&&input[i]!==set[1])i++;
    if(i===start)return {count,values};
    f+=1+set[0].length;continue;
   }
   throw new Error('unsupported scan format');
  }
  if(isSpace(fc)){while(isSpace(input[i]))i++;f++;continue;}
  if(input[i]!==fc)return {count,values};
  i++;f++;
 }
 return {count,values};
}

export class Mpeg4VideoDecoder {
 protected idctPut:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 protected idctAdd:(block:Int16Array,dest:Uint8Array,offset:number,stride:number)=>void;
 protected permutation:Uint8Array;
 protected idctName:'neon'|'c'|'xvid';
 protected readonly autoIdct:boolean;
 protected readonly codecTag:number;
 protected readonly bitexact:boolean;
 protected readonly maxPixels:number;
 // VOL and user data state.
 protected voType=0;protected volControlParameters=0;protected lowDelay=0;protected shape=0;protected timeIncrementBits=4;
 protected frameRateNum=0;protected frameRateDen=1;protected width=0;protected height=0;protected progressiveSequence=1;
 protected spriteUsage=0;protected quantPrecision=5;protected mpegQuant=0;protected quarterSample=0;protected resyncMarker=0;
 protected dataPartitioning=0;protected newPred=0;protected scalability=0;protected tFrame=0;
 protected cplxI=0;protected cplxP=0;protected cplxB=0;protected sar:Mpeg4Rational={num:0,den:1};
 protected divxVersion=-1;protected divxBuild=-1;protected xvidBuild=-1;protected lavcBuild=-1;protected divxPacked=false;
 protected profile=-99;protected level=-99;protected colorPrimaries=2;protected colorTransfer=2;protected colorSpace=2;protected fullRange:boolean|null=null;
 protected workaroundBugs=FF_BUG_AUTODETECT;protected pictureNumber=0;protected sawVol=false;
 protected readonly intraMatrix=new Uint16Array(64);protected readonly interMatrix=new Uint16Array(64);
 // Picture header state.
 protected pictType=0;protected timeBase=0;protected lastTimeBase=0;protected time=0;protected ppTime=0;protected pbTime=0;protected lastNonBTime=0;
 protected noRounding=0;protected intraDcThreshold=99;protected alternateScan=0;protected qscale=1;protected chromaQscale=1;protected yDcScale=8;protected cDcScale=8;
 protected fCode=1;protected bCode=1;protected skippedLastFrame=false;
 protected readonly directScaleMv=[new Int16Array(64),new Int16Array(64)];
 protected readonly intraScantable=new Uint8Array(64);protected readonly rasterEnd=new Uint8Array(64);
 protected readonly intraHScantable=new Uint8Array(64);protected readonly intraVScantable=new Uint8Array(64);
 // Context.
 protected contextInitialized=false;protected mbWidth=0;protected mbHeight=0;protected mbStride=0;protected b8Stride=0;protected mbNum=0;
 protected hEdgePos=0;protected vEdgePos=0;protected info:Mpeg4StreamInfo|null=null;
 protected dcVal=new Int16Array(0);protected acVal=new Int16Array(0);protected acOffset=0;protected mbintra=new Uint8Array(0);
 protected last:Mpeg4Picture|null=null;protected next:Mpeg4Picture|null=null;protected cur:Mpeg4Picture|null=null;protected codedCount=0;
 protected bitstreamBuffer:Uint8Array|null=null;
 /** B-VOPs dropped for lack of a reference, or whose timing decode_vop_header rejects, and not-coded VOPs. */
 skippedBFrames=0;notCodedVops=0;
 /** The time of every VOP header read (coded, not coded or skipped), in decode order. */
 readonly vopTimes:number[]=[];
 // Macroblock state.
 protected gb=new BitReader(new Uint8Array(0));protected mbX=0;protected mbY=0;protected resyncMbX=0;protected resyncMbY=0;protected firstSliceLine=0;
 protected mbIntra=0;protected acPred=0;protected mvDir=0;protected mvType=0;protected mbSkipped=0;
 protected readonly mv=[[[0,0],[0,0],[0,0],[0,0]],[[0,0],[0,0],[0,0],[0,0]]];
 protected readonly lastMv=[[[0,0],[0,0]],[[0,0],[0,0]]];
 protected readonly blockIndex=new Int32Array(6);protected readonly blockWrap=new Int32Array(6);
 protected readonly blockLastIndex=new Int32Array(6);
 protected readonly blocks:Int16Array[]=Array.from({length:6},()=>new Int16Array(64));
 protected readonly emu=new Uint8Array(24*40);

 constructor(options:Mpeg4DecoderOptions={}){
  const idct=options.idct??'neon';
  if(idct!=='neon'&&idct!=='c')throw new TypeError('Invalid MPEG-4 IDCT selection');
  this.autoIdct=options.autoIdct??true;
  this.idctName=idct;
  this.idctPut=idct==='neon'?simpleIdctPutNeon:simpleIdctPutC;
  this.idctAdd=idct==='neon'?simpleIdctAddNeon:simpleIdctAddC;
  this.permutation=mjpegIdctPermutation(idct);
  this.codecTag=options.codecTag??0;
  this.bitexact=options.bitexact===true;
  this.maxPixels=options.maxPixels??16384*16384;
  this.initScantables();
  if(options.extradata?.length){
   // decode_init: ff_mpeg4_parse_picture_header(ctx, &gb, 1, 0) on the extradata.
   const gb=new BitReader(options.extradata);
   this.parsePictureHeader(gb,true);
  }
 }
 get streamInfo():Mpeg4StreamInfo|null{return this.info;}

 protected initScantables():void{
  const perm=this.permutation,scan=this.alternateScan?alternateVerticalScan:zigzagDirect;
  for(let i=0,end=-1;i<64;i++){const j=perm[scan[i]!]!;this.intraScantable[i]=j;if(j>end)end=j;this.rasterEnd[i]=end;}
  const h=this.alternateScan?alternateVerticalScan:alternateHorizontalScan;
  for(let i=0;i<64;i++){this.intraHScantable[i]=perm[h[i]!]!;this.intraVScantable[i]=perm[alternateVerticalScan[i]!]!;}
 }

 /** ff_h263_decode_frame on one packet: the pictures it outputs (none, or one). An empty packet is the end-of-stream flush. */
 decode(packet:Uint8Array,tag=0):Mpeg4DecodedFrame[]{
  if(!(packet instanceof Uint8Array))throw new TypeError('MPEG-4 packet must be a Uint8Array');
  if(packet.length===0)return this.flush();
  this.tag=tag;
  this.gb=new BitReader(packet);
  const header=this.decodePictureHeader();
  if(header==='skipped')return [];
  if(!this.contextInitialized)this.initContext();
  if(this.pictType!==B_TYPE&&(this.mbNum>>1)>this.gb.left())throw new Mpeg4DecodeError('MPEG-4 VOP is shorter than half a bit per macroblock');
  this.workaroundBugsInit();
  if(this.width!==this.info!.width||this.height!==this.info!.height)throw new Mpeg4UnsupportedError('MPEG-4 streams that change the picture size are not supported');
  if(!this.last&&this.pictType===B_TYPE){this.skippedBFrames++;return [];}
  this.frameStart();
  this.decodeSlices();
  this.frameEnd(packet);
  const cur=this.cur!;
  if(this.pictType===B_TYPE||this.lowDelay)return [this.output(cur,false)];
  if(this.last)return [this.output(this.last,false)];
  return [];
 }
 /** The end-of-stream packet: the delayed reference picture (and the repeat after a trailing not-coded VOP). */
 flush():Mpeg4DecodedFrame[]{
  if((!this.lowDelay||this.skippedLastFrame)&&this.next){
   const pic=this.next;this.next=null;
   const repeated=this.skippedLastFrame&&!!this.lowDelay;
   return [this.output(pic,repeated,repeated?this.tag:pic.tag)];
  }
  return [];
 }

 protected tag=0;
 protected output(pic:Mpeg4Picture,repeated:boolean,tag=pic.tag):Mpeg4DecodedFrame{
  const info=pic.info??this.info!,w=info.width,h=info.height,cw=(w+1)>>1,ch=(h+1)>>1,ls=this.mbWidth*16,cls=ls>>1;
  const y=new Uint8Array(w*h),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
  for(let r=0;r<h;r++)y.set(pic.y.subarray(r*ls,r*ls+w),r*w);
  for(let r=0;r<ch;r++){u.set(pic.u.subarray(r*cls,r*cls+cw),r*cw);v.set(pic.v.subarray(r*cls,r*cls+cw),r*cw);}
  const types=['I','P','B'] as const;
  return Object.freeze({width:w,height:h,pixelFormat:'yuv420p',planes:[y,u,v] as const,linesizes:[w,cw,cw] as const,pictType:types[pic.pictType-1]!,key:pic.pictType===I_TYPE,time:pic.time,codedNumber:pic.codedNumber,repeated,tag,info});
 }

 // ---------------------------------------------------------------------------------------------------- headers

 /** mpeg4_decode_picture_header: the packed B-frame buffer, then ff_mpeg4_parse_picture_header. */
 protected decodePictureHeader():'ok'|'skipped'{
  this.skippedLastFrame=false;
  if(this.bitstreamBuffer){
   const bufSize=Math.max(0,this.gb.left())>>3,buf=this.gb.data;
   let bufferSize=this.bitstreamBuffer.length;
   if(this.divxPacked){
    for(let i=0;i<bufSize-3;i++){
     if(buf[i]===0&&buf[i+1]===0&&buf[i+2]===1){if(buf[i+3]===0xb0)bufferSize=0;break;}
    }
   }
   if(bufferSize&&(this.divxPacked||bufSize<=MAX_NVOP_SIZE))this.gb=new BitReader(this.bitstreamBuffer.subarray(0,bufferSize));
   this.bitstreamBuffer=null;
  }
  return this.parsePictureHeader(this.gb,false);
 }

 /** ff_mpeg4_parse_picture_header: the start code loop over VOS/VO/VOL/user data/GOP headers, then the VOP header. */
 protected parsePictureHeader(gb:BitReader,header:boolean):'ok'|'skipped'{
  gb.align();
  let startcode=0xff,vol=0;
  for(;;){
   if(gb.pos>=gb.sizeBits){
    if(gb.sizeBits===8&&(this.divxVersion>=0||this.xvidBuild>=0)||this.codecTag===rl32('QMP4'))return 'skipped';
    if(header&&gb.pos===gb.sizeBits)return 'ok';
    throw new Mpeg4DecodeError('MPEG-4 packet ends before a VOP start code');
   }
   const v=gb.read(8);
   startcode=((startcode<<8)|v)>>>0;
   if((startcode&0xffffff00)>>>0!==0x100)continue;
   if(startcode>=0x120&&startcode<=0x12f){
    if(!vol){vol++;this.decodeVolHeader(gb);}
   }else if(startcode===USER_DATA_STARTCODE)this.decodeUserData(gb);
   else if(startcode===GOP_STARTCODE)this.decodeGopHeader(gb);
   else if(startcode===VOS_STARTCODE){
    const profile=gb.read(4);let level=gb.read(4);
    if(profile===0&&level===8)level=0;
    if(profile===14&&level>0&&level<9)throw new Mpeg4UnsupportedError('MPEG-4 Simple Studio Profile is not supported');
    this.profile=profile;this.level=level;
   }else if(startcode===VISUAL_OBJ_STARTCODE)this.decodeVisualObject(gb);
   else if(startcode===VOP_STARTCODE)break;
   gb.align();startcode=0xff;
  }
  return this.decodeVopHeader(gb);
 }

 protected decodeGopHeader(gb:BitReader):void{
  if(!gb.peek(23))return;
  const hours=gb.read(5),minutes=gb.read(6);gb.skip(1);const seconds=gb.read(6);
  this.timeBase=seconds+60*(minutes+60*hours);
  gb.skip(2);
 }
 protected decodeVisualObject(gb:BitReader):void{
  if(gb.read1())gb.skip(7);
  const type=gb.read(4);
  if(type===1||type===2){
   if(gb.read1()){
    gb.skip(3);
    this.fullRange=gb.read1()===1;
    if(gb.read1()){this.colorPrimaries=gb.read(8);this.colorTransfer=gb.read(8);this.colorSpace=gb.read(8);}
   }
  }
 }

 /** decode_vol_header for rectangular, non-studio layers; the unported tools are refused. */
 protected decodeVolHeader(gb:BitReader):void{
  gb.skip(1);
  this.voType=gb.read(8);
  if(this.voType===0x0e||this.voType===0x0f)throw new Mpeg4UnsupportedError('MPEG-4 studio profile video object layers are not supported');
  let voVerId=1;
  if(gb.read1()){voVerId=gb.read(4);gb.skip(3);}
  const aspect=gb.read(4);
  if(aspect===15)this.sar={num:gb.read(8),den:gb.read(8)};
  else{const a=h263PixelAspect[aspect]!;this.sar={num:a[0],den:a[1]};}
  this.volControlParameters=gb.read1();
  if(this.volControlParameters){
   // A chroma_format other than 4:2:0 is only logged ("illegal chroma format"); the layer still decodes as 4:2:0.
   gb.skip(2);
   this.lowDelay=gb.read1();
   if(gb.read1()){gb.skip(15);gb.skip(1);gb.skip(15);gb.skip(1);gb.skip(15);gb.skip(1);gb.skip(3);gb.skip(11);gb.skip(1);gb.skip(15);gb.skip(1);}
  }else if(this.pictureNumber===0){
   this.lowDelay=this.voType===1||this.voType===17?1:0;
  }
  this.shape=gb.read(2);
  if(this.shape!==0)throw new Mpeg4UnsupportedError('MPEG-4 video object layers with a shape (non-rectangular) are not supported');
  gb.skip(1);
  const rate=gb.read(16);
  if(!rate)throw new Mpeg4DecodeError('MPEG-4 VOL vop_time_increment_resolution is 0');
  this.frameRateNum=rate;
  this.timeIncrementBits=Math.max(1,av_log2(rate-1)+1);
  gb.skip(1);
  this.frameRateDen=gb.read1()?gb.read(this.timeIncrementBits):1;
  this.tFrame=0;
  gb.skip(1);const width=gb.read(13);gb.skip(1);const height=gb.read(13);gb.skip(1);
  if(width&&height&&!(this.width&&this.codecTag===rl32('MP4S'))){this.width=width;this.height=height;}
  this.progressiveSequence=gb.read1()^1;
  if(!this.progressiveSequence)throw new Mpeg4UnsupportedError('Interlaced MPEG-4 video (field prediction and field DCT) is not supported');
  gb.skip(1);
  this.spriteUsage=voVerId===1?gb.read1():gb.read(2);
  if(this.spriteUsage===1)throw new Mpeg4UnsupportedError('MPEG-4 static sprites are not supported');
  if(this.spriteUsage===2)throw new Mpeg4UnsupportedError('MPEG-4 global motion compensation (GMC sprites) is not supported');
  if(this.spriteUsage)throw new Mpeg4UnsupportedError(`MPEG-4 sprite usage ${this.spriteUsage} is not supported`);
  if(gb.read1()){
   this.quantPrecision=gb.read(4);
   const bits=gb.read(4);
   if(bits!==8)throw new Mpeg4UnsupportedError(`MPEG-4 ${bits}-bit video is not supported`);
   if(this.quantPrecision!==5)throw new Mpeg4UnsupportedError(`MPEG-4 quant_precision ${this.quantPrecision} is not supported`);
  }else this.quantPrecision=5;
  this.mpegQuant=gb.read1();
  if(this.mpegQuant){
   for(let i=0;i<64;i++){const j=this.permutation[i]!;this.intraMatrix[j]=defaultIntraMatrix[i]!;this.interMatrix[j]=defaultNonIntraMatrix[i]!;}
   for(const matrix of [this.intraMatrix,this.interMatrix]){
    if(!gb.read1())continue;
    let last=0,i=0;
    for(;i<64;i++){
     if(gb.left()<8)throw new Mpeg4DecodeError('insufficient data for custom matrix');
     const v=gb.read(8);if(v===0)break;
     last=v;matrix[this.permutation[zigzagDirect[i]!]!]=v;
    }
    for(;i<64;i++)matrix[this.permutation[zigzagDirect[i]!]!]=last;
   }
  }
  this.quarterSample=voVerId!==1?gb.read1():0;
  if(this.quarterSample)throw new Mpeg4UnsupportedError('MPEG-4 quarter-pel motion compensation is not supported');
  if(gb.left()<4)throw new Mpeg4DecodeError('VOL Header truncated');
  // The complexity estimation header: the trash bit counts accumulate like the C context fields and reset only on the
  // no_cplx_est paths.
  if(!gb.read1()){
   const pos=gb.pos,method=gb.read(2);
   const trash=(field:'i'|'p'|'b',weight:number)=>{const add=weight*gb.read1();if(field==='i')this.cplxI+=add;else if(field==='p')this.cplxP+=add;else this.cplxB+=add;};
   if(method<2){
    let ok=true;
    if(!gb.read1())for(let k=0;k<6;k++)trash('i',8);
    if(!gb.read1()){trash('i',8);trash('p',8);trash('p',8);trash('i',8);}
    if(!gb.read1()){gb.pos=pos;ok=false;}
    if(ok){
     if(!gb.read1()){trash('i',8);trash('i',8);trash('i',8);trash('i',4);}
     if(!gb.read1()){trash('p',8);trash('p',8);trash('b',8);trash('p',8);trash('p',8);trash('p',8);}
     if(!gb.read1()){gb.pos=pos;ok=false;}
     if(ok&&method===1){trash('i',8);trash('p',8);}
    }
    if(!ok)this.cplxI=this.cplxP=this.cplxB=0;
   }
  }else this.cplxI=this.cplxP=this.cplxB=0;
  this.resyncMarker=gb.read1()^1;
  this.dataPartitioning=gb.read1();
  if(this.dataPartitioning)throw new Mpeg4UnsupportedError('MPEG-4 data partitioning (and RVLC) is not supported');
  if(voVerId!==1){
   this.newPred=gb.read1();
   if(this.newPred)throw new Mpeg4UnsupportedError('MPEG-4 NEWPRED is not supported');
   if(gb.read1())throw new Mpeg4UnsupportedError('MPEG-4 reduced resolution VOPs are not supported');
  }else this.newPred=0;
  this.scalability=gb.read1();
  if(this.scalability){
   const bak=gb.pos;
   gb.skip(1);gb.skip(4);gb.skip(1);
   const hn=gb.read(5),hm=gb.read(5),vn=gb.read(5),vm=gb.read(5);gb.skip(1);
   if(hn===0||hm===0||vn===0||vm===0){this.scalability=0;gb.pos=bak;}
   else throw new Mpeg4UnsupportedError('MPEG-4 scalability is not supported');
  }
  this.sawVol=true;
 }

 /** decode_user_data: the DivX, FFmpeg/Lavc and Xvid version strings. */
 protected decodeUserData(gb:BitReader):void{
  let text='';
  for(let i=0;i<255&&gb.pos<gb.sizeBits;i++){
   if(gb.peek(23)===0)break;
   text+=String.fromCharCode(gb.read(8));
  }
  // The C buffer is a NUL-terminated string.
  const nul=text.indexOf('\0');if(nul>=0)text=text.slice(0,nul);
  let r=scan(text,'DivX%dBuild%d%c');
  if(r.count<2)r=scan(text,'DivX%db%d%c');
  if(r.count>=2){this.divxVersion=r.values[0] as number;this.divxBuild=r.values[1] as number;this.divxPacked=r.count===3&&r.values[2]==='p';}
  let e=scan(text,'FFmpe%*[^b]b%d').count+3,build=0;
  if(e===4)build=scan(text,'FFmpe%*[^b]b%d').values[0] as number;
  if(e!==4){const s=scan(text,'FFmpeg v%d.%d.%d / libavcodec build: %d');e=s.count;if(e===4)build=s.values[3] as number;}
  if(e!==4){
   const s=scan(text,'Lavc%d.%d.%d');e=s.count+1;
   if(e>1){const [a=0,b=0,c=0]=s.values as number[];build=((a&0xff)<<16)+((b&0xff)<<8)+(c&0xff);}
  }
  if(e!==4&&text==='ffmpeg')this.lavcBuild=4600;
  if(e===4)this.lavcBuild=build;
  const x=scan(text,'XviD%d');
  if(x.count===1)this.xvidBuild=x.values[0] as number;
 }

 /** decode_vop_header for rectangular, progressive, non-sprite layers. */
 protected decodeVopHeader(gb:BitReader):'ok'|'skipped'{
  if(!this.sawVol)throw new Mpeg4DecodeError('MPEG-4 VOP without a preceding VOL header','no-vol');
  this.pictType=gb.read(2)+I_TYPE;
  if(this.pictType===S_TYPE)throw new Mpeg4UnsupportedError('MPEG-4 S-VOPs (sprites/GMC) are not supported');
  if(this.pictType===B_TYPE&&this.lowDelay&&this.volControlParameters===0)this.lowDelay=0;
  let timeIncr=0;
  while(gb.read1()!==0)timeIncr++;
  gb.skip(1);
  if(!(gb.peek(this.timeIncrementBits+1)&1))throw new Mpeg4DecodeError(`time_increment_bits ${this.timeIncrementBits} is invalid in relation to the current bitstream (missing VOL header)`);
  const timeIncrement=gb.read(this.timeIncrementBits);
  if(this.pictType!==B_TYPE){
   this.lastTimeBase=this.timeBase;this.timeBase+=timeIncr;
   this.time=this.timeBase*this.frameRateNum+timeIncrement;
   if(this.workaroundBugs&FF_BUG_UMP4&&this.time<this.lastNonBTime){this.timeBase++;this.time+=this.frameRateNum;}
   this.ppTime=this.time-this.lastNonBTime;
   this.lastNonBTime=this.time;
  }else{
   this.time=(this.lastTimeBase+timeIncr)*this.frameRateNum+timeIncrement;
   this.pbTime=this.ppTime-(this.lastNonBTime-this.time);
   if(this.ppTime<=this.pbTime||this.ppTime<=this.ppTime-this.pbTime||this.ppTime<=0){this.vopTimes.push(this.time);this.skippedBFrames++;return 'skipped';}
   this.initDirectMv();
   if(this.tFrame===0)this.tFrame=this.pbTime;
   if(this.tFrame===0)this.tFrame=1;
   // pp_field_time/pb_field_time only matter for interlaced direct prediction; progressive streams never skip on them.
  }
  gb.skip(1);
  if(gb.read1()!==1){this.vopTimes.push(this.time);this.skippedLastFrame=true;this.notCodedVops++;return 'skipped';}
  this.vopTimes.push(this.time);
  this.noRounding=this.pictType===P_TYPE?gb.read1():0;
  gb.skip(this.cplxI);
  if(this.pictType!==I_TYPE)gb.skip(this.cplxP);
  if(this.pictType===B_TYPE)gb.skip(this.cplxB);
  if(gb.left()<3)throw new Mpeg4DecodeError('Header truncated');
  this.intraDcThreshold=mpeg4DcThreshold[gb.read(3)]!;
  this.alternateScan=0;
  this.initScantables();
  this.fCode=1;this.bCode=1;
  this.qscale=this.chromaQscale=gb.read(this.quantPrecision);
  if(this.qscale===0)throw new Mpeg4DecodeError('Error, header damaged or not MPEG-4 header (qscale=0)');
  if(this.pictType!==I_TYPE){this.fCode=gb.read(3);if(this.fCode===0)throw new Mpeg4DecodeError('Error, header damaged or not MPEG-4 header (f_code=0)');}
  if(this.pictType===B_TYPE){this.bCode=gb.read(3);if(this.bCode===0)throw new Mpeg4DecodeError('Error, header damaged or not MPEG4 header (b_code=0)');}
  if(this.voType===0&&this.volControlParameters===0&&this.divxVersion===-1&&this.pictureNumber===0)this.lowDelay=1;
  this.pictureNumber++;
  if(this.workaroundBugs&FF_BUG_EDGE){this.hEdgePos=this.width;this.vEdgePos=this.height;}
  return 'ok';
 }

 protected initDirectMv():void{
  for(let i=0;i<64;i++){
   this.directScaleMv[0]![i]=Math.trunc((i-32)*this.pbTime/this.ppTime);
   this.directScaleMv[1]![i]=Math.trunc((i-32)*(this.pbTime-this.ppTime)/this.ppTime);
  }
 }

 /** ff_mpeg4_workaround_bugs (with FF_BUG_AUTODETECT) and switch_to_xvid_idct. */
 protected workaroundBugsInit():void{
  const tag=this.codecTag;
  if(this.xvidBuild===-1&&this.divxVersion===-1&&this.lavcBuild===-1){
   if(['XVID','XVIX','RMP4','ZMP4','SIPP'].some(name=>tag===rl32(name)))this.xvidBuild=0;
  }
  if(this.xvidBuild===-1&&this.divxVersion===-1&&this.lavcBuild===-1)
   if(tag===rl32('DIVX')&&this.voType===0&&this.volControlParameters===0)this.divxVersion=400;
  if(this.xvidBuild>=0&&this.divxVersion>=0){this.divxVersion=this.divxBuild=-1;}
  if(this.workaroundBugs&FF_BUG_AUTODETECT){
   const u=(v:number)=>v>>>0;
   if(tag===rl32('XVIX'))throw new Mpeg4UnsupportedError('MPEG-4 XVIX streams (the interlaced Xvid workaround) are not supported');
   if(tag===rl32('UMP4'))this.workaroundBugs|=FF_BUG_UMP4;
   if(u(this.xvidBuild)<=12)this.workaroundBugs|=FF_BUG_EDGE;
   if(u(this.xvidBuild)<=32)this.workaroundBugs|=FF_BUG_DC_CLIP;
   if(u(this.lavcBuild)<4670)this.workaroundBugs|=FF_BUG_EDGE;
   if(u(this.lavcBuild)<=4712)this.workaroundBugs|=FF_BUG_DC_CLIP;
   if(u(this.divxVersion)<500)this.workaroundBugs|=FF_BUG_EDGE;
  }
  if(tag===rl32('GEOV')||tag===rl32('GEOX'))throw new Mpeg4UnsupportedError('MPEG-4 GEOV/GEOX streams (stored upside down) are not supported');
  if(this.xvidBuild>=0&&this.autoIdct&&this.idctName!=='xvid'){
   const old=this.permutation;
   this.idctName='xvid';this.idctPut=xvidIdctPut;this.idctAdd=xvidIdctAdd;
   this.permutation=mjpegIdctPermutation('c');
   this.initScantables();
   for(const matrix of [this.interMatrix,this.intraMatrix]){
    const tmp=matrix.slice();
    for(let i=0;i<64;i++)matrix[this.permutation[i]!]=tmp[old[i]!]!;
   }
  }
  if(this.info&&this.info.idct!==this.idctName)this.info=Object.freeze({...this.info,idct:this.idctName});
 }

 // ---------------------------------------------------------------------------------------------------- context and pictures

 /** ff_mpv_common_init / ff_mpv_init_context_frame for the first VOP. */
 protected initContext():void{
  if(this.width<=0||this.height<=0)throw new Mpeg4DecodeError(`Invalid MPEG-4 picture size ${this.width}x${this.height}`);
  if(this.width*this.height>this.maxPixels)throw new Mpeg4UnsupportedError(`MPEG-4 picture size ${this.width}x${this.height} exceeds the configured budget`);
  this.mbWidth=(this.width+15)>>4;this.mbHeight=(this.height+15)>>4;
  this.mbStride=this.mbWidth+1;this.b8Stride=this.mbWidth*2+1;this.mbNum=this.mbWidth*this.mbHeight;
  this.hEdgePos=this.mbWidth*16;this.vEdgePos=this.mbHeight*16;
  this.blockWrap.set([this.b8Stride,this.b8Stride,this.b8Stride,this.b8Stride,this.mbStride,this.mbStride]);
  const ySize=this.b8Stride*(2*this.mbHeight+1),cSize=this.mbStride*(this.mbHeight+1),ycSize=ySize+2*cSize;
  this.acOffset=this.b8Stride+1;
  this.acVal=new Int16Array(ycSize*16);
  this.dcVal=new Int16Array(ycSize).fill(1024);
  this.mbintra=new Uint8Array(this.mbHeight*this.mbStride);
  let sar=this.sar;
  // ff_set_sar: av_image_check_sar.
  if(sar.den<=0||sar.num<0)sar={num:0,den:1};
  else if(sar.num&&sar.num!==sar.den){
   const scaled=sar.num<sar.den?Math.trunc(this.width*sar.num/sar.den):Math.trunc(this.height*sar.den/sar.num);
   if(scaled<=0)sar={num:0,den:1};
  }
  this.info=Object.freeze({width:this.width,height:this.height,sampleAspectRatio:sar,frameRate:{num:this.frameRateNum,den:this.frameRateDen},lowDelay:!!this.lowDelay,profile:this.profile,level:this.level,colorPrimaries:this.colorPrimaries,colorTransfer:this.colorTransfer,colorSpace:this.colorSpace,fullRange:this.fullRange,idct:this.idctName});
  this.contextInitialized=true;
 }
 protected allocPicture(dummy:boolean):Mpeg4Picture{
  const size=this.mbWidth*16*this.mbHeight*16,mbArray=this.mbHeight*this.mbStride;
  return {y:new Uint8Array(size),u:new Uint8Array(size>>2),v:new Uint8Array(size>>2),mbType:new Int32Array(mbArray+this.mbStride*2+1),mbskip:new Uint8Array(mbArray+2),qscale:new Int8Array(mbArray+this.mbStride*2+1),motion:new Int16Array(2*(this.b8Stride*this.mbHeight*2+4)),pictType:this.pictType,dummy,codedNumber:dummy?-1:this.codedCount++,time:this.time,info:this.info,tag:this.tag};
 }
 /** ff_mpv_frame_start and ff_mpv_alloc_dummy_frames. */
 protected frameStart():void{
  this.mbSkipped=0;
  const cur=this.allocPicture(false);
  this.cur=cur;
  if(this.pictType!==B_TYPE){this.last=this.next;this.next=cur;}
  if(!this.last&&this.pictType!==I_TYPE){
   // The grey (luma and chroma 0x80) dummy reference of color_frame for MPEG-4.
   const dummy=this.allocPicture(true);dummy.y.fill(0x80);dummy.u.fill(0x80);dummy.v.fill(0x80);this.last=dummy;
  }
  if(!this.next&&this.pictType===B_TYPE)this.next=this.allocPicture(true);
  if(this.last?.dummy)throw new Mpeg4UnsupportedError('MPEG-4 streams that do not start with an I-VOP are not supported (Native outputs a grey dummy reference)');
 }
 /** ff_mpeg4_frame_end: buffer the packed B-VOP that follows a DivX 5 packed P-VOP. */
 protected frameEnd(packet:Uint8Array):void{
  if(!this.divxPacked)return;
  const currentPos=this.gb.data!==packet?0:this.gb.pos>>3;
  let found=false;
  if(packet.length-currentPos>7){
   for(let i=currentPos;i<packet.length-4;i++){
    if(packet[i]===0&&packet[i+1]===0&&packet[i+2]===1&&packet[i+3]===0xb6){found=!(packet[i+4]!&0x40);break;}
   }
  }
  if(found)this.bitstreamBuffer=packet.slice(currentPos);
 }

 // ---------------------------------------------------------------------------------------------------- slices

 protected setQscale(qscale:number):void{
  qscale=qscale<1?1:qscale>31?31:qscale;
  this.qscale=qscale;this.chromaQscale=qscale;
  this.yDcScale=yDcScaleTable[qscale]!;this.cDcScale=cDcScaleTable[qscale]!;
 }
 protected initBlockIndex():void{
  const b8=this.b8Stride,ms=this.mbStride,y=this.mbY,x=this.mbX,mh=this.mbHeight;
  this.blockIndex[0]=b8*(y*2)-2+x*2;this.blockIndex[1]=b8*(y*2)-1+x*2;
  this.blockIndex[2]=b8*(y*2+1)-2+x*2;this.blockIndex[3]=b8*(y*2+1)-1+x*2;
  this.blockIndex[4]=ms*(y+1)+b8*mh*2+x-1;this.blockIndex[5]=ms*(y+mh+2)+b8*mh*2+x-1;
 }
 protected updateBlockIndex():void{const b=this.blockIndex;b[0]=b[0]!+2;b[1]=b[1]!+2;b[2]=b[2]!+2;b[3]=b[3]!+2;b[4]=b[4]!+1;b[5]=b[5]!+1;}

 /** The slice loop of ff_h263_decode_frame: decode_slice, then ff_h263_resync and ff_mpeg4_clean_buffers per video packet. */
 protected decodeSlices():void{
  this.mbX=0;this.mbY=0;
  this.decodeSlice();
  while(this.mbY<this.mbHeight){
   const prevX=this.mbX,prevY=this.mbY;
   if(this.resync()<0)throw new Mpeg4DecodeError(`MPEG-4 VOP ${this.cur!.codedNumber} ends before its last macroblock; error concealment is not implemented`);
   if(prevY*this.mbWidth+prevX<this.mbY*this.mbWidth+this.mbX)throw new Mpeg4DecodeError('MPEG-4 video packet skips macroblocks; error concealment is not implemented');
   this.cleanBuffers();
   this.decodeSlice();
  }
 }
 /** ff_h263_resync for MPEG-4: the video packet header at the aligned position, or a search from the last resync point. */
 protected resync():number{
  const gb=this.gb;
  gb.skip(1);gb.align();
  if(gb.peek(16)===0){const pos=gb.pos;if(this.videoPacketHeader())return pos;}
  gb.pos=this.lastResyncPos;gb.align();
  for(let left=gb.left();left>16+1+5+5;left-=8){
   if(gb.peek(16)===0){const bak=gb.pos;if(this.videoPacketHeader())return bak;gb.pos=bak;}
   gb.skip(8);
  }
  return -1;
 }
 protected lastResyncPos=0;
 protected prefixLength():number{
  switch(this.pictType){
   case I_TYPE:return 16;
   case P_TYPE:return this.fCode+15;
   default:return Math.max(this.fCode,this.bCode,2)+15;
  }
 }
 /** ff_mpeg4_decode_video_packet_header; false where Native returns an error. */
 protected videoPacketHeader():boolean{
  const gb=this.gb,mbNumBits=av_log2(this.mbNum-1)+1;
  if(gb.pos>gb.sizeBits-20)return false;
  let len=0;
  for(;len<32;len++)if(gb.read1())break;
  if(len!==this.prefixLength())return false;
  const mbNum=gb.read(mbNumBits);
  if(mbNum>=this.mbNum||!mbNum)return false;
  this.mbX=mbNum%this.mbWidth;this.mbY=Math.floor(mbNum/this.mbWidth);
  const qscale=gb.read(this.quantPrecision);
  if(qscale)this.qscale=this.chromaQscale=qscale;
  if(gb.read1()){
   while(gb.read1()!==0);
   gb.skip(1);gb.skip(this.timeIncrementBits);gb.skip(1);gb.skip(2);gb.skip(3);
   if(this.pictType!==I_TYPE)gb.skip(3);
   if(this.pictType===B_TYPE)gb.skip(3);
  }
  return true;
 }
 /** ff_mpeg4_clean_buffers. */
 protected cleanBuffers():void{
  const lWrap=this.b8Stride,cWrap=this.mbStride,mh=this.mbHeight,o=this.acOffset;
  const lXy=(2*this.mbY-1)*lWrap+this.mbX*2-1,uXy=2*mh*lWrap+this.mbY*cWrap+this.mbX-1,vXy=uXy+cWrap*(mh+1);
  this.acVal.fill(0,(o+lXy)*16,(o+lXy+lWrap*2+1)*16);
  this.acVal.fill(0,(o+uXy)*16,(o+uXy+cWrap+1)*16);
  this.acVal.fill(0,(o+vXy)*16,(o+vXy+cWrap+1)*16);
  this.lastMv[0]![0]![0]=this.lastMv[0]![0]![1]=this.lastMv[1]![0]![0]=this.lastMv[1]![0]![1]=0;
 }

 /** decode_slice for non-partitioned MPEG-4 frames. */
 protected decodeSlice():void{
  const gb=this.gb;
  this.lastResyncPos=gb.pos;
  this.firstSliceLine=1;this.resyncMbX=this.mbX;this.resyncMbY=this.mbY;
  this.setQscale(this.qscale);
  for(;this.mbY<this.mbHeight;this.mbY++){
   this.initBlockIndex();
   for(;this.mbX<this.mbWidth;this.mbX++){
    this.updateBlockIndex();
    if(this.resyncMbX===this.mbX&&this.resyncMbY+1===this.mbY)this.firstSliceLine=0;
    this.mvDir=MV_DIR_FORWARD;this.mvType=MV_TYPE_16X16;
    const ret=this.decodeMb();
    const mbXy=this.mbY*this.mbStride+this.mbX;
    if(!this.mbIntra)this.cleanIntraTableEntries(mbXy);
    else this.mbintra[mbXy]=1;
    if(this.pictType!==B_TYPE)this.updateMotionVal();
    if(ret===SLICE_END){
     this.reconstructMb();
     if(++this.mbX>=this.mbWidth){this.mbX=0;this.mbY++;}
     return;
    }
    this.reconstructMb();
   }
   this.mbX=0;
  }
  // The screen end without a slice end: Native's padding-bug heuristics and "slice end not reached" paths.
  throw new Mpeg4DecodeError(`MPEG-4 VOP ${this.cur!.codedNumber} slice end not reached at the screen end (${gb.left()} bits left); the padding-bug workarounds are not implemented`);
 }

 /** ff_h263_clean_intra_table_entries / ff_clean_intra_table_entries. */
 protected cleanIntraTableEntries(mbXy:number):void{
  if(!this.mbintra[mbXy])return;
  this.mbintra[mbXy]=0;
  const wrap=this.b8Stride,o=this.acOffset,xy=this.blockIndex[0]!,uxy=this.blockIndex[4]!,vxy=this.blockIndex[5]!;
  const dc=this.dcVal;
  dc[o+xy]=dc[o+xy+1]=dc[o+xy+wrap]=dc[o+xy+wrap+1]=1024;dc[o+uxy]=dc[o+vxy]=1024;
  const ac=this.acVal;
  ac.fill(0,(o+xy+1)*16,(o+xy+2)*16);
  ac.fill(0,(o+xy+wrap)*16,(o+xy+wrap+2)*16);
  ac.fill(0,(o+uxy)*16,(o+uxy+1)*16);
  ac.fill(0,(o+vxy)*16,(o+vxy+1)*16);
 }
 /** ff_h263_update_motion_val (frame MVs only). */
 protected updateMotionVal():void{
  if(this.mvType===MV_TYPE_8X8)return;
  const mx=this.mbIntra?0:this.mv[0]![0]![0]!,my=this.mbIntra?0:this.mv[0]![0]![1]!;
  const m=this.cur!.motion,wrap=this.b8Stride,xy=this.blockIndex[0]!;
  for(const at of [xy,xy+1,xy+wrap,xy+1+wrap]){m[2*(at+4)]=mx;m[2*(at+4)+1]=my;}
 }

 // ---------------------------------------------------------------------------------------------------- macroblocks

 /** ff_h263_pred_motion. */
 protected predMotion(block:number):[number,number]{
  const m=this.cur!.motion,wrap=this.b8Stride,base=this.blockIndex[block]!+4;
  const off=[2,1,1,-1][block]!;
  const ax=()=>m[2*(base-1)]!,ay=()=>m[2*(base-1)+1]!;
  const at=(d:number):[number,number]=>[m[2*(base+d)]!,m[2*(base+d)+1]!];
  if(this.firstSliceLine&&block<3){
   if(block===0){
    if(this.mbX===this.resyncMbX)return [0,0];
    if(this.mbX+1===this.resyncMbX){
     const c=at(off-wrap);
     if(this.mbX===0)return c;
     return [midPred(ax(),0,c[0]),midPred(ay(),0,c[1])];
    }
    return [ax(),ay()];
   }
   if(block===1){
    if(this.mbX+1===this.resyncMbX){const c=at(off-wrap);return [midPred(ax(),0,c[0]),midPred(ay(),0,c[1])];}
    return [ax(),ay()];
   }
   const b=at(-wrap),c=at(off-wrap);
   if(this.mbX===this.resyncMbX){m[2*(base-1)]=0;m[2*(base-1)+1]=0;}
   return [midPred(ax(),b[0],c[0]),midPred(ay(),b[1],c[1])];
  }
  const b=at(-wrap),c=at(off-wrap);
  return [midPred(ax(),b[0],c[0]),midPred(ay(),b[1],c[1])];
 }
 /** ff_h263_decode_motion without the H.263 long vectors; 0xffff for an invalid code. */
 protected decodeMotion(pred:number,fCode:number):number{
  const gb=this.gb,code=mvVlc.decode(gb);
  if(code===0)return pred;
  if(code<0)return 0xffff;
  const sign=gb.read1(),shift=fCode-1;
  let val=code;
  if(shift){val=(val-1)<<shift;val|=gb.read(shift);val++;}
  if(sign)val=-val;
  val+=pred;
  return signExtend(val,5+fCode);
 }
 protected motionOrFail(pred:number,fCode:number):number{
  const v=this.decodeMotion(pred,fCode);
  if(v>=0xffff)throw new Mpeg4DecodeError(`invalid motion vector code at ${this.mbX} ${this.mbY}`);
  return v;
 }

 /** mpeg4_decode_mb; returns SLICE_OK or SLICE_END. */
 protected decodeMb():number{
  const gb=this.gb,cur=this.cur!,xy=this.mbX+this.mbY*this.mbStride,blocks=this.blocks;
  const quantTab=[-1,-2,1,2];
  let cbp=0,dquant=0,cbpc=0;
  let intraPath=false;
  if(this.pictType===P_TYPE){
   let skipped=false;
   do{
    if(gb.read1()){
     this.mbIntra=0;this.blockLastIndex.fill(-1);
     this.mvDir=MV_DIR_FORWARD;this.mvType=MV_TYPE_16X16;
     cur.mbType[xy]=MB_TYPE_SKIP|MB_TYPE_16x16|MB_TYPE_FORWARD_MV;
     this.mv[0]![0]![0]=0;this.mv[0]![0]![1]=0;
     cur.mbskip[xy]=1;this.mbSkipped=1;
     skipped=true;break;
    }
    cbpc=interMcbpcVlc.decode(gb);
    if(cbpc<0)throw new Mpeg4DecodeError(`mcbpc damaged at ${this.mbX} ${this.mbY}`);
   }while(cbpc===20);
   if(skipped)return this.endOfMb(xy);
   dquant=cbpc&8;
   this.mbIntra=(cbpc&4)!==0?1:0;
   if(this.mbIntra)intraPath=true;
   else{
    for(const b of blocks)b.fill(0);
    const cbpyCode=cbpyVlc.decode(gb);
    if(cbpyCode<0)throw new Mpeg4DecodeError(`P cbpy damaged at ${this.mbX} ${this.mbY}`);
    const cbpy=cbpyCode^0x0f;
    cbp=(cbpc&3)|(cbpy<<2);
    if(dquant)this.setQscale(this.qscale+quantTab[gb.read(2)]!);
    this.mvDir=MV_DIR_FORWARD;
    if((cbpc&16)===0){
     cur.mbType[xy]=MB_TYPE_16x16|MB_TYPE_FORWARD_MV;
     this.mvType=MV_TYPE_16X16;
     const [px,py]=this.predMotion(0);
     const mx=this.motionOrFail(px,this.fCode),my=this.motionOrFail(py,this.fCode);
     this.mv[0]![0]![0]=mx;this.mv[0]![0]![1]=my;
    }else{
     cur.mbType[xy]=MB_TYPE_8x8|MB_TYPE_FORWARD_MV;
     this.mvType=MV_TYPE_8X8;
     const m=cur.motion;
     for(let i=0;i<4;i++){
      const [px,py]=this.predMotion(i);
      const mx=this.motionOrFail(px,this.fCode),my=this.motionOrFail(py,this.fCode);
      this.mv[0]![i]![0]=mx;this.mv[0]![i]![1]=my;
      const at=2*(this.blockIndex[i]!+4);m[at]=mx;m[at+1]=my;
     }
    }
   }
  }else if(this.pictType===B_TYPE){
   this.mbIntra=0;
   if(this.mbX===0)for(const d of this.lastMv)for(const f of d){f[0]=0;f[1]=0;}
   this.mbSkipped=this.next!.mbskip[this.mbY*this.mbStride+this.mbX]!;
   if(this.mbSkipped){
    this.blockLastIndex.fill(-1);
    this.mvDir=MV_DIR_FORWARD;this.mvType=MV_TYPE_16X16;
    this.mv[0]![0]![0]=this.mv[0]![0]![1]=this.mv[1]![0]![0]=this.mv[1]![0]![1]=0;
    cur.mbType[xy]=MB_TYPE_SKIP|MB_TYPE_16x16|MB_TYPE_FORWARD_MV;
    return this.endOfMb(xy);
   }
   let mbType:number;
   if(gb.read1()){mbType=MB_TYPE_DIRECT2|MB_TYPE_SKIP|MB_TYPE_BIDIR_MV;cbp=0;}
   else{
    const modb2=gb.read1();
    mbType=mbTypeBVlc.decode(gb);
    if(mbType<0)throw new Mpeg4DecodeError('illegal MB_type');
    if(modb2)cbp=0;
    else{for(const b of blocks)b.fill(0);cbp=gb.read(6);}
    if(!(mbType&MB_TYPE_DIRECT2)&&cbp){if(gb.read1())this.setQscale(this.qscale+gb.read1()*4-2);}
    this.mvDir=0;
    if((mbType&(MB_TYPE_DIRECT2|MB_TYPE_INTERLACED))===0){
     this.mvType=MV_TYPE_16X16;
     if(mbType&MB_TYPE_FORWARD_MV){
      this.mvDir=MV_DIR_FORWARD;
      const lm=this.lastMv[0]!;
      const mx=this.decodeMotion(lm[0]![0]!,this.fCode),my=this.decodeMotion(lm[0]![1]!,this.fCode);
      lm[1]![0]=lm[0]![0]=this.mv[0]![0]![0]=mx;lm[1]![1]=lm[0]![1]=this.mv[0]![0]![1]=my;
     }
     if(mbType&MB_TYPE_BACKWARD_MV){
      this.mvDir|=MV_DIR_BACKWARD;
      const lm=this.lastMv[1]!;
      const mx=this.decodeMotion(lm[0]![0]!,this.bCode),my=this.decodeMotion(lm[0]![1]!,this.bCode);
      lm[1]![0]=lm[0]![0]=this.mv[1]![0]![0]=mx;lm[1]![1]=lm[0]![1]=this.mv[1]![0]![1]=my;
     }
    }
   }
   if(mbType&MB_TYPE_DIRECT2){
    let mx=0,my=0;
    if(!(mbType&MB_TYPE_SKIP)){mx=this.decodeMotion(0,1);my=this.decodeMotion(0,1);}
    this.mvDir=MV_DIR_FORWARD|MV_DIR_BACKWARD|4;
    mbType|=this.setDirectMv(mx,my);
   }
   cur.mbType[xy]=mbType;
  }else{
   do{
    cbpc=intraMcbpcVlc.decode(gb);
    if(cbpc<0)throw new Mpeg4DecodeError(`I cbpc damaged at ${this.mbX} ${this.mbY}`);
   }while(cbpc===8);
   dquant=cbpc&4;
   this.mbIntra=1;
   intraPath=true;
  }
  if(intraPath){
   this.acPred=gb.read1();
   cur.mbType[xy]=this.acPred?MB_TYPE_INTRA|MB_TYPE_ACPRED:MB_TYPE_INTRA;
   const cbpy=cbpyVlc.decode(gb);
   if(cbpy<0)throw new Mpeg4DecodeError(`I cbpy damaged at ${this.mbX} ${this.mbY}`);
   cbp=(cbpc&3)|(cbpy<<2);
   const useIntraDcVlc=this.qscale<this.intraDcThreshold;
   if(dquant)this.setQscale(this.qscale+quantTab[gb.read(2)]!);
   for(const b of blocks)b.fill(0);
   for(let i=0;i<6;i++){this.decodeBlock(blocks[i]!,i,(cbp&32)!==0,true,useIntraDcVlc);cbp+=cbp;}
   return this.endOfMb(xy);
  }
  for(let i=0;i<6;i++){this.decodeBlock(blocks[i]!,i,(cbp&32)!==0,false,false);cbp+=cbp;}
  return this.endOfMb(xy);
 }
 /** The per-MB end of slice check of mpeg4_decode_mb. */
 protected endOfMb(xy:number):number{
  const next=this.isResync();
  if(next){
   if(this.mbX+this.mbY*this.mbWidth+1>=next)return SLICE_END;
   if(this.pictType===B_TYPE){
    const delta=this.mbX+1===this.mbWidth?2:1;
    if(this.next!.mbskip[xy+delta])return SLICE_OK;
   }
   return SLICE_END;
  }
  return SLICE_OK;
 }
 /** mpeg4_is_resync: 0, or the macroblock number of the next video packet (mb_num at the end of the VOP). */
 protected isResync():number{
  const gb=this.gb;
  if(this.workaroundBugs&FF_BUG_NO_PADDING&&!this.resyncMarker)return 0;
  let bitsCount=gb.pos,v=gb.peek(16);
  while(v<=0xff){
   if(this.pictType===B_TYPE||(v>>(8-this.pictType))!==1)break;
   gb.skip(8+this.pictType);bitsCount+=8+this.pictType;v=gb.peek(16);
  }
  if(bitsCount+8>=gb.sizeBits){
   v>>=8;v|=0x7f>>(7-(bitsCount&7));
   if(v===0x7f)return this.mbNum;
  }else{
   const prefix=[0x7f00,0x7e00,0x7c00,0x7800,0x7000,0x6000,0x4000,0x0000];
   if(v===prefix[bitsCount&7]){
    const mbNumBits=av_log2(this.mbNum-1)+1,save=gb.pos;
    gb.skip(1);gb.align();
    let len=0;
    for(;len<32;len++)if(gb.read1())break;
    let mbNum=gb.read(mbNumBits);
    if(!mbNum||mbNum>this.mbNum||gb.pos+6>gb.sizeBits)mbNum=-1;
    gb.pos=save;
    if(len>=this.prefixLength())return mbNum;
   }
  }
  return 0;
 }

 /** ff_mpeg4_set_direct_mv for progressive colocated macroblocks; returns the mb_type bits. */
 protected setDirectMv(mx:number,my:number):number{
  const next=this.next!,colocated=next.mbType[this.mbX+this.mbY*this.mbStride]!;
  if(colocated&MB_TYPE_8x8){
   this.mvType=MV_TYPE_8X8;
   for(let i=0;i<4;i++)this.setOneDirectMv(mx,my,i);
   return MB_TYPE_DIRECT2|MB_TYPE_8x8|MB_TYPE_BIDIR_MV;
  }
  if(colocated&MB_TYPE_INTERLACED)throw new Mpeg4UnsupportedError('MPEG-4 interlaced direct prediction is not supported');
  this.setOneDirectMv(mx,my,0);
  for(let d=0;d<2;d++)for(let i=1;i<4;i++){this.mv[d]![i]![0]=this.mv[d]![0]![0]!;this.mv[d]![i]![1]=this.mv[d]![0]![1]!;}
  this.mvType=MV_TYPE_16X16;
  return MB_TYPE_DIRECT2|MB_TYPE_16x16|MB_TYPE_BIDIR_MV;
 }
 protected setOneDirectMv(mx:number,my:number,i:number):void{
  const xy=this.blockIndex[i]!+4,m=this.next!.motion,pp=this.ppTime&0xffff,pb=this.pbTime&0xffff;
  const axis=(p:number,d:number,k:number)=>{
   if(unsignedLess(p+32,64)){
    this.mv[0]![i]![k]=this.directScaleMv[0]![p+32]!+d;
    this.mv[1]![i]![k]=d?this.mv[0]![i]![k]!-p:this.directScaleMv[1]![p+32]!;
   }else{
    this.mv[0]![i]![k]=Math.trunc(p*pb/pp)+d;
    this.mv[1]![i]![k]=d?this.mv[0]![i]![k]!-p:Math.trunc(p*(pb-pp)/pp);
   }
  };
  axis(m[2*xy]!,mx,0);axis(m[2*xy+1]!,my,1);
 }

 /** mpeg4_pred_dc. */
 protected predDc(n:number):{pred:number;dir:number}{
  const dc=this.dcVal,at=this.acOffset+this.blockIndex[n]!,wrap=this.blockWrap[n]!;
  let a=dc[at-1]!,b=dc[at-1-wrap]!,c=dc[at-wrap]!;
  if(this.firstSliceLine&&n!==3){
   if(n!==2)b=c=1024;
   if(n!==1&&this.mbX===this.resyncMbX)b=a=1024;
  }
  if(this.mbX===this.resyncMbX&&this.mbY===this.resyncMbY+1){if(n===0||n===4||n===5)b=1024;}
  return Math.abs(a-b)<Math.abs(b-c)?{pred:c,dir:1}:{pred:a,dir:0};
 }
 /** mpeg4_get_level_dc (default err_recognition: clip without failing). */
 protected levelDc(n:number,pred:number,level:number):number{
  const scale=n<4?this.yDcScale:this.cDcScale;
  pred=Math.trunc((pred+(scale>>1))/scale);
  level+=pred;
  const ret=level;
  level*=scale;
  if(level&~2047){
   if(level<0)level=0;
   else if(!(this.workaroundBugs&FF_BUG_DC_CLIP))level=2047;
  }
  this.dcVal[this.acOffset+this.blockIndex[n]!]=level;
  return ret;
 }
 /** ff_mpeg4_pred_ac. */
 protected predAc(block:Int16Array,n:number,dir:number):void{
  const ac=this.acVal,perm=this.permutation,cur=this.cur!;
  const own=(this.acOffset+this.blockIndex[n]!)*16;
  if(this.acPred){
   if(dir===0){
    const xy=this.mbX-1+this.mbY*this.mbStride,src=own-16;
    if(this.mbX===0||this.qscale===cur.qscale[xy]||n===1||n===3){for(let i=1;i<8;i++)block[perm[i<<3]!]=block[perm[i<<3]!]!+ac[src+i]!;}
    else{const q=cur.qscale[xy]!;for(let i=1;i<8;i++)block[perm[i<<3]!]=block[perm[i<<3]!]!+roundedDiv(ac[src+i]!*q,this.qscale);}
   }else{
    const xy=this.mbX+this.mbY*this.mbStride-this.mbStride,src=own-16*this.blockWrap[n]!;
    if(this.mbY===0||this.qscale===cur.qscale[xy]||n===2||n===3){for(let i=1;i<8;i++)block[perm[i]!]=block[perm[i]!]!+ac[src+i+8]!;}
    else{const q=cur.qscale[xy]!;for(let i=1;i<8;i++)block[perm[i]!]=block[perm[i]!]!+roundedDiv(ac[src+i+8]!*q,this.qscale);}
   }
  }
  for(let i=1;i<8;i++)ac[own+i]=block[perm[i<<3]!]!;
  for(let i=1;i<8;i++)ac[own+8+i]=block[perm[i]!]!;
 }

 /** mpeg4_decode_block without data partitioning or RVLC. */
 protected decodeBlock(block:Int16Array,n:number,coded:boolean,intra:boolean,useIntraDcVlc:boolean):void{
  const gb=this.gb;
  let i:number,dcPredDir=0,pred=0,rl:Mpeg4RlTable,scan:Uint8Array,qmul:number,qadd:number;
  if(intra){
   if(useIntraDcVlc){
    const code=(n<4?dcLumVlc:dcChromVlc).decode(gb);
    if(code<0)throw new Mpeg4DecodeError('illegal dc vlc');
    let level=0;
    if(code){
     level=gb.readXbits(code);
     if(code>8)gb.skip(1);
    }
    const p=this.predDc(n);dcPredDir=p.dir;
    block[0]=this.levelDc(n,p.pred,level);
    i=0;
   }else{
    i=-1;
    const p=this.predDc(n);dcPredDir=p.dir;pred=p.pred;
   }
   rl=mpeg4RlIntra;
   scan=this.acPred?(dcPredDir===0?this.intraVScantable:this.intraHScantable):this.intraScantable;
   qmul=1;qadd=0;
  }else{
   i=-1;
   if(!coded){this.blockLastIndex[n]=i;return;}
   rl=h263RlInter;scan=this.intraScantable;
   if(this.mpegQuant){qmul=1;qadd=0;}else{qmul=this.qscale<<1;qadd=(this.qscale-1)|1;}
  }
  if(coded){
   for(;;){
    rl.decode(gb);
    let run=rl.run,level=rl.level;
    if(level===RL_ILLEGAL)throw new Mpeg4DecodeError(`ac-tex damaged at ${this.mbX} ${this.mbY}`);
    if(level===RL_ESCAPE){
     const cache=gb.cache();
     if(cache&0x80000000){
      if(cache&0x40000000){
       // Third escape: last, run, marker, 12-bit level, marker.
       gb.skip(2);
       const last=gb.read1();run=gb.read(6);
       if(!gb.read1())throw new Mpeg4DecodeError('1. marker bit missing in 3. esc');
       level=gb.readSigned(12);
       if(!gb.read1())throw new Mpeg4DecodeError('2. marker bit missing in 3. esc');
       level=level>0?level*qmul+qadd:level*qmul-qadd;
       if(!unsignedLess(level+2048,4096))level=level<0?-2048:2047;
       i+=run+1;
       if(last)i+=192;
      }else{
       // Second escape: the run is extended by max_run.
       gb.skip(2);
       rl.decode(gb);
       run=rl.run;const raw=rl.level;
       if(raw===RL_ILLEGAL||raw===RL_ESCAPE)throw new Mpeg4DecodeError(`ac-tex damaged at ${this.mbX} ${this.mbY}`);
       i+=run+rl.maxRun[run>>7]![raw]!+1;
       level=raw*qmul+qadd;
       if(gb.read1())level=-level;
      }
     }else{
      // First escape: the level is extended by max_level.
      gb.skip(1);
      rl.decode(gb);
      run=rl.run;const raw=rl.level;
      if(raw===RL_ILLEGAL||raw===RL_ESCAPE)throw new Mpeg4DecodeError(`ac-tex damaged at ${this.mbX} ${this.mbY}`);
      i+=run;
      level=raw*qmul+qadd+rl.maxLevel[run>>7]![(run-1)&63]!*qmul;
      if(gb.read1())level=-level;
     }
    }else{
     i+=run;
     level=level*qmul+qadd;
     if(gb.read1())level=-level;
    }
    if(i>62){
     i-=192;
     if(i&~63)throw new Mpeg4DecodeError(`ac-tex damaged at ${this.mbX} ${this.mbY}`);
     block[scan[i]!]=level;
     break;
    }
    block[scan[i]!]=level;
   }
  }
  if(intra){
   if(!useIntraDcVlc){
    block[0]=this.levelDc(n,pred,block[0]!);
    i-=i>>31;
   }
   this.predAc(block,n,dcPredDir);
   if(this.acPred)i=63;
  }
  this.blockLastIndex[n]=i;
 }

 // ---------------------------------------------------------------------------------------------------- reconstruction

 /** ff_mpv_reconstruct_mb / mpv_reconstruct_mb_internal for FMT_H263 progressive frames. */
 protected reconstructMb():void{
  const cur=this.cur!,mbXy=this.mbY*this.mbStride+this.mbX;
  cur.qscale[mbXy]=this.qscale;
  if(this.mbSkipped)this.mbSkipped=0;
  const ls=this.mbWidth*16,uls=ls>>1,destY=this.mbY*16*ls+this.mbX*16,destC=this.mbY*8*uls+this.mbX*8,blocks=this.blocks;
  if(!this.mbIntra){
   let mode:0|1|2=this.noRounding&&this.pictType!==B_TYPE?2:0;
   if(this.mvDir&MV_DIR_FORWARD){this.motion(cur,destY,destC,0,this.last!,mode);mode=1;}
   if(this.mvDir&MV_DIR_BACKWARD)this.motion(cur,destY,destC,1,this.next!,mode);
   const targets:Array<[Uint8Array,number,number]>=[[cur.y,destY,ls],[cur.y,destY+8,ls],[cur.y,destY+8*ls,ls],[cur.y,destY+8*ls+8,ls],[cur.u,destC,uls],[cur.v,destC,uls]];
   for(let i=0;i<6;i++){
    if(this.blockLastIndex[i]!<0)continue;
    this.dequantizeInter(blocks[i]!,i);
    const [dest,off,stride]=targets[i]!;
    this.idctAdd(blocks[i]!,dest,off,stride);
   }
  }else{
   const targets:Array<[Uint8Array,number,number]>=[[cur.y,destY,ls],[cur.y,destY+8,ls],[cur.y,destY+8*ls,ls],[cur.y,destY+8*ls+8,ls],[cur.u,destC,uls],[cur.v,destC,uls]];
   for(let i=0;i<6;i++){
    const block=blocks[i]!;
    if(this.mpegQuant)this.unquantizeMpeg2Intra(block,i);else this.unquantizeH263Intra(block,i);
    const [dest,off,stride]=targets[i]!;
    this.idctPut(block,dest,off,stride);
   }
  }
 }
 /**
  * The dct_unquantize_inter of add_dequant_dct: MPEG quantisation only (mpeg4_decode_block scales H.263-quantised levels
  * while parsing); ../h263/decoder.ts applies dct_unquantize_h263_inter here.
  */
 protected dequantizeInter(block:Int16Array,n:number):void{if(this.mpegQuant)this.unquantizeMpeg2Inter(block,n);}
 /** dct_unquantize_h263_intra_c (the NEON version stores the same int16 values). */
 protected unquantizeH263Intra(block:Int16Array,n:number):void{
  const qscale=n<4?this.qscale:this.chromaQscale,qmul=qscale<<1,qadd=(qscale-1)|1;
  block[0]=block[0]!*(n<4?this.yDcScale:this.cDcScale);
  const nCoeffs=this.acPred?63:this.rasterEnd[this.blockLastIndex[n]!]!;
  for(let i=1;i<=nCoeffs;i++){const level=block[i]!;if(level)block[i]=level<0?level*qmul-qadd:level*qmul+qadd;}
 }
 /** dct_unquantize_mpeg2_intra_c, or the _bitexact variant with the mismatch parity under AV_CODEC_FLAG_BITEXACT. */
 protected unquantizeMpeg2Intra(block:Int16Array,n:number):void{
  const qscale=(n<4?this.qscale:this.chromaQscale)<<1,nCoeffs=this.blockLastIndex[n]!,scan=this.intraScantable,matrix=this.intraMatrix;
  block[0]=block[0]!*(n<4?this.yDcScale:this.cDcScale);
  let sum=-1+block[0]!;
  for(let i=1;i<=nCoeffs;i++){
   const j=scan[i]!;let level=block[j]!;
   if(level){
    level=level<0?-((-level*qscale*matrix[j]!)>>4):(level*qscale*matrix[j]!)>>4;
    block[j]=level;sum+=level;
   }
  }
  if(this.bitexact)block[63]=block[63]!^(sum&1);
 }
 /** dct_unquantize_mpeg2_inter_c. */
 protected unquantizeMpeg2Inter(block:Int16Array,n:number):void{
  const qscale=(n<4?this.qscale:this.chromaQscale)<<1,nCoeffs=this.blockLastIndex[n]!,scan=this.intraScantable,matrix=this.interMatrix;
  let sum=-1;
  for(let i=0;i<=nCoeffs;i++){
   const j=scan[i]!;let level=block[j]!;
   if(level){
    level=level<0?-((((-level<<1)+1)*qscale*matrix[j]!)>>5):(((level<<1)+1)*qscale*matrix[j]!)>>5;
    block[j]=level;sum+=level;
   }
  }
  block[63]=block[63]!^(sum&1);
 }

 /** mpv_motion_internal for FMT_H263: 16x16 (mpeg_motion) and 8x8 (apply_8x8) half-pel prediction. mode: 0 put, 1 avg, 2 put_no_rnd. */
 protected motion(cur:Mpeg4Picture,destY:number,destC:number,dir:number,ref:Mpeg4Picture,mode:0|1|2):void{
  const ls=this.mbWidth*16;
  if(this.mvType===MV_TYPE_16X16){
   const m=this.mv[dir]![0]!;
   this.mpegMotion(cur,destY,destC,ref,mode,m[0]!,m[1]!);
   return;
  }
  let mx=0,my=0;
  for(let i=0;i<4;i++){
   const m=this.mv[dir]![i]!;
   this.hpelMotion(cur.y,destY+(i&1)*8+(i>>1)*8*ls,ref.y,this.mbX*16+(i&1)*8,this.mbY*16+(i>>1)*8,mode,m[0]!,m[1]!);
   mx+=m[0]!;my+=m[1]!;
  }
  this.chroma4mvMotion(cur,destC,ref,mode,mx,my);
 }
 /** mpeg_motion_internal for a 16x16 H.263 vector. */
 protected mpegMotion(cur:Mpeg4Picture,destY:number,destC:number,ref:Mpeg4Picture,mode:0|1|2,motionX:number,motionY:number):void{
  const ls=this.mbWidth*16,uls=ls>>1;
  const dxy=((motionY&1)<<1)|(motionX&1);
  const srcX=this.mbX*16+(motionX>>1),srcY=this.mbY*16+(motionY>>1);
  const uvdxy=dxy|(motionY&2)|((motionX&2)>>1),uvsrcX=srcX>>1,uvsrcY=srcY>>1;
  let yData=ref.y,yOff=srcY*ls+srcX,yStride=ls,uData=ref.u,uOff=uvsrcY*uls+uvsrcX,vData=ref.v,vOff=uOff,cStride=uls;
  if(!unsignedLess(srcX,Math.max(this.hEdgePos-(motionX&1)-15,0))||!unsignedLess(srcY,Math.max(this.vEdgePos-(motionY&1)-15,0))){
   const e=this.emu;
   emulatedEdge(e,0,24,ref.y,ls,17,17,srcX,srcY,this.hEdgePos,this.vEdgePos);
   emulatedEdge(e,24*18,24,ref.u,uls,9,9,uvsrcX,uvsrcY,this.hEdgePos>>1,this.vEdgePos>>1);
   emulatedEdge(e,24*28,24,ref.v,uls,9,9,uvsrcX,uvsrcY,this.hEdgePos>>1,this.vEdgePos>>1);
   yData=e;yOff=0;yStride=24;uData=e;uOff=24*18;vData=e;vOff=24*28;cStride=24;
  }
  pixelOp(cur.y,destY,ls,yData,yOff,yStride,16,16,dxy,mode);
  pixelOp(cur.u,destC,uls,uData,uOff,cStride,8,8,uvdxy,mode);
  pixelOp(cur.v,destC,uls,vData,vOff,cStride,8,8,uvdxy,mode);
 }
 /** hpel_motion for one 8x8 luma block. */
 protected hpelMotion(dest:Uint8Array,dOff:number,src:Uint8Array,srcX:number,srcY:number,mode:0|1|2,motionX:number,motionY:number):void{
  const ls=this.mbWidth*16;let dxy=0;
  srcX+=motionX>>1;srcY+=motionY>>1;
  srcX=Math.min(Math.max(srcX,-16),this.width);
  if(srcX!==this.width)dxy|=motionX&1;
  srcY=Math.min(Math.max(srcY,-16),this.height);
  if(srcY!==this.height)dxy|=(motionY&1)<<1;
  let data=src,off=srcY*ls+srcX,stride=ls;
  if(!unsignedLess(srcX,Math.max(this.hEdgePos-(motionX&1)-7,0))||!unsignedLess(srcY,Math.max(this.vEdgePos-(motionY&1)-7,0))){
   emulatedEdge(this.emu,0,24,src,ls,9,9,srcX,srcY,this.hEdgePos,this.vEdgePos);
   data=this.emu;off=0;stride=24;
  }
  pixelOp(dest,dOff,ls,data,off,stride,8,8,dxy,mode);
 }
 /** chroma_4mv_motion with ff_h263_round_chroma. */
 protected chroma4mvMotion(cur:Mpeg4Picture,destC:number,ref:Mpeg4Picture,mode:0|1|2,mx:number,my:number):void{
  const uls=this.mbWidth*8;
  mx=h263RoundChroma(mx);my=h263RoundChroma(my);
  let dxy=((my&1)<<1)|(mx&1);
  mx>>=1;my>>=1;
  let srcX=this.mbX*8+mx,srcY=this.mbY*8+my;
  srcX=Math.min(Math.max(srcX,-8),this.width>>1);
  if(srcX===(this.width>>1))dxy&=~1;
  srcY=Math.min(Math.max(srcY,-8),this.height>>1);
  if(srcY===(this.height>>1))dxy&=~2;
  const emu=!unsignedLess(srcX,Math.max((this.hEdgePos>>1)-(dxy&1)-7,0))||!unsignedLess(srcY,Math.max((this.vEdgePos>>1)-(dxy>>1)-7,0));
  for(const [plane,dest] of [[ref.u,cur.u],[ref.v,cur.v]] as const){
   if(emu){
    emulatedEdge(this.emu,0,24,plane,uls,9,9,srcX,srcY,this.hEdgePos>>1,this.vEdgePos>>1);
    pixelOp(dest,destC,uls,this.emu,0,24,8,8,dxy,mode);
   }else pixelOp(dest,destC,uls,plane,srcY*uls+srcX,uls,8,8,dxy,mode);
  }
 }
}

/** emulated_edge_mc: a bw x bh block at (x, y) of a w x h picture, each sample from the nearest position inside it. */
function emulatedEdge(dst:Uint8Array,dOff:number,dStride:number,src:Uint8Array,sStride:number,bw:number,bh:number,x:number,y:number,w:number,h:number):void{
 for(let j=0;j<bh;j++){
  const sy=Math.min(Math.max(y+j,0),h-1),row=sy*sStride;
  for(let i=0;i<bw;i++){const sx=Math.min(Math.max(x+i,0),w-1);dst[dOff+j*dStride+i]=src[row+sx]!;}
 }
}
/**
 * The hpeldsp kernels (hpel_template.c): put_pixels (mode 0, rounding averages), avg_pixels (mode 1, the rounding
 * interpolation averaged into dst with rnd_avg) and put_no_rnd_pixels (mode 2) for dxy 0..3.
 */
function pixelOp(dst:Uint8Array,dOff:number,dStride:number,src:Uint8Array,sOff:number,sStride:number,w:number,h:number,dxy:number,mode:0|1|2):void{
 const r=mode===2?0:1;
 for(let y=0;y<h;y++){
  const d=dOff+y*dStride,s=sOff+y*sStride;
  for(let x=0;x<w;x++){
   let v:number;
   switch(dxy){
    case 0:v=src[s+x]!;break;
    case 1:v=(src[s+x]!+src[s+x+1]!+r)>>1;break;
    case 2:v=(src[s+x]!+src[s+x+sStride]!+r)>>1;break;
    default:v=(src[s+x]!+src[s+x+1]!+src[s+x+sStride]!+src[s+x+sStride+1]!+1+r)>>2;
   }
   dst[d+x]=mode===1?(dst[d+x]!+v+1)>>1:v;
  }
 }
}

/**
 * The packets the mpeg4video parser (libavcodec/mpeg4video_parser.c mpeg4_find_frame_end with ff_combine_frame) cuts from
 * an elementary stream: [start, end) byte ranges in order. A frame ends before the first start code (other than the
 * slice and extension codes) after a VOP start code; the bytes left at EOF are the last packet.
 */
export function splitMpeg4Frames(buf:Uint8Array):Array<[number,number]>{
 const frames:Array<[number,number]>=[];
 let start=0,i=0,state=0xffffffff,vopFound=false;
 while(i<buf.length){
  if(!vopFound){
   for(;i<buf.length;i++){state=((state<<8)|buf[i]!)>>>0;if(state===VOP_STARTCODE){i++;vopFound=true;break;}}
   if(!vopFound)break;
  }
  let end=-1;
  for(;i<buf.length;i++){
   state=((state<<8)|buf[i]!)>>>0;
   if((state&0xffffff00)>>>0===0x100){
    if(state===0x1b7||state===0x1b8)continue;
    end=i-3;break;
   }
  }
  if(end<0)break;
  if(end>start)frames.push([start,end]);
  start=Math.max(end,start);i=start;state=0xffffffff;vopFound=false;
 }
 if(start<buf.length)frames.push([start,buf.length]);
 return frames;
}
