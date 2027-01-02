// SPDX-License-Identifier: LGPL-2.1-or-later
// Baseline H.263 (H.263-1996 without annexes) and Sorenson Spark (FLV1) video decoders, adapted from the pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8) C paths:
// - libavcodec/ituh263dec.c: ff_h263_decode_picture_header (the H.263v1 branch), h263_decode_gob_header, ff_h263_resync,
//   h263_decode_dquant, h263_decode_block (the H.263 7+1+6+8 escape with the 8+5+6 level extension, and the FLV escapes)
//   and ff_h263_decode_mb for I and P pictures (COD, MCBPC with the stuffing codes, CBPY, DQUANT, 16x16 and 8x8 vectors)
// - libavcodec/flvdec.c: ff_flv_decode_picture_header (the 17-bit start code, the escape format, the picture size codes,
//   the disposable inter pictures and the PEI bits)
// - libavcodec/h263dec.c: ff_h263_decode_init for AV_CODEC_ID_H263 and AV_CODEC_ID_FLV1 (low delay, the MPEG-1 DC scale,
//   the H.263 dequantisers), decode_slice and ff_h263_decode_frame (the GOB resync loop, the droppable pictures skipped
//   before a reference exists)
// - libavcodec/mpegvideo_dec.c: ff_mpv_frame_start (droppable pictures do not replace the reference),
//   ff_mpv_alloc_dummy_frames (the luma 16 / chroma 128 dummy reference of H.263 and FLV) and add_dequant_dct with
//   libavcodec/mpegvideo_unquantize.c dct_unquantize_h263_inter_c
// The MPV state, motion prediction (ff_h263_pred_motion, ff_h263_decode_motion), motion compensation, intra dequantiser and
// IDCTs are the ones of ../mpeg4/decoder.ts, which this decoder extends. H.263+ (PLUSPTYPE) pictures and the Annex D/F/G
// modes of the H.263v1 header raise Mpeg4UnsupportedError; damaged data raises Mpeg4DecodeError where Native would
// conceal it (error resilience is not ported). Copyright (c) 2000, 2001 Fabrice Bellard; (c) 2002-2004 Michael
// Niedermayer. See ../../NOTICE-H263-DECODER.
import {Mpeg4DecodeError,Mpeg4UnsupportedError,Mpeg4VideoDecoder} from '../mpeg4/decoder.js';
import type {Mpeg4DecodedFrame,Mpeg4Idct} from '../mpeg4/decoder.js';
import {BitReader} from '../mpeg12/vlc.js';
import {cbpyVlc,h263RlInter,interMcbpcVlc,intraMcbpcVlc,RL_ESCAPE,RL_ILLEGAL,MB_TYPE_16x16,MB_TYPE_8x8,MB_TYPE_FORWARD_MV,MB_TYPE_INTRA,MB_TYPE_SKIP} from '../mpeg4/vlc.js';
import {H263_FORMATS} from './encoder.js';

/** The two FFCodecs this class implements: 'h263' (AV_CODEC_ID_H263) and 'flv' (AV_CODEC_ID_FLV1, Sorenson Spark). */
export type H263DecoderCodec='h263'|'flv';
export interface H263DecoderOptions {
 readonly codec:H263DecoderCodec;
 /** idctdsp selection: 'neon' for idct=auto on darwin-arm64, 'c' for -idct simple or -cpuflags 0. */
 readonly idct?:Mpeg4Idct;
 /** Upper bound on width * height (the resource budget). */
 readonly maxPixels?:number;
}

const I_TYPE=1,P_TYPE=2;
const MV_DIR_FORWARD=1,MV_TYPE_16X16=0,MV_TYPE_8X8=1;
const SLICE_OK=0,SLICE_END=-2;
const quantTab=[-1,-2,1,2];
/** av_image_check_size(w, h, 0, ctx) with AV_PIX_FMT_NONE (8 bytes per pixel and 128 lines of slack). */
function imageSizeValid(w:number,h:number):boolean{
 if(w<=0||h<=0)return false;
 const stride=8*w+128*8;
 return stride<2147483647&&stride*(h+128)<2147483647;
}

/** The H.263 or FLV1 decoder (H263DecContext with ff_h263_decode_mb) for one stream. */
export class H263VideoDecoder extends Mpeg4VideoDecoder {
 readonly codec:H263DecoderCodec;
 /** h->flv: 0 for the H.263 escape codes, 1 for the FLV 7/11-bit escapes (FLV pictures only). */
 protected flvEscape=0;
 /** s->droppable: an FLV disposable inter picture, decoded but never a reference. */
 protected droppable=false;
 /** h->gob_index: macroblock rows per GOB (H263_GOB_HEIGHT; never set for FLV). */
 protected gobIndex=0;
 protected h263PictureNumber=0;
 protected lastResync=0;
 /** Droppable pictures ff_h263_decode_frame returned without decoding because no reference picture existed yet. */
 skippedDroppable=0;
 /** Inter pictures decoded from the dummy reference ("first frame is no keyframe"). */
 dummyReferences=0;

 constructor(options:H263DecoderOptions){
  if(options.codec!=='h263'&&options.codec!=='flv')throw new TypeError('Invalid H.263 decoder codec');
  super({idct:options.idct??'neon',autoIdct:false,...(options.maxPixels!==undefined?{maxPixels:options.maxPixels}:{})});
  this.codec=options.codec;
  // ff_h263_decode_init: low_delay 1; no B-pictures are in scope, so it stays set.
  this.lowDelay=1;
 }

 /** ff_h263_decode_frame on one packet: the picture it outputs (low delay), or none. An empty packet is the flush. */
 override decode(packet:Uint8Array,tag=0):Mpeg4DecodedFrame[]{
  if(!(packet instanceof Uint8Array))throw new TypeError('H.263 packet must be a Uint8Array');
  if(packet.length===0)return this.flush();
  this.tag=tag;
  this.gb=new BitReader(packet);
  const bakWidth=this.width,bakHeight=this.height;
  try{
   if(this.codec==='flv')this.decodeFlvHeader();else this.decodeH263Header();
  }catch(error){
   // "Reverting picture dimensions change due to header decoding failure".
   this.width=bakWidth;this.height=bakHeight;
   throw error;
  }
  if(!this.contextInitialized)this.initContext();
  if(this.width!==this.info!.width||this.height!==this.info!.height)throw new Mpeg4UnsupportedError(`${this.label} streams that change the picture size are not supported`);
  // Skip droppable pictures while no reference picture exists (s->last_pic of the previous ff_mpv_frame_start).
  if(!this.last&&this.droppable){this.skippedDroppable++;return [];}
  this.frameStart();
  this.decodeSlices();
  return [this.output(this.cur!,false)];
 }
 private get label():string{return this.codec==='flv'?'FLV1':'H.263';}

 // ---------------------------------------------------------------------------------------------------- headers

 /** ff_h263_decode_picture_header for H.263v1 pictures; PLUSPTYPE and the optional modes are refused. */
 protected decodeH263Header():void{
  const gb=this.gb;
  gb.align();
  let startcode=gb.read(22-8);
  for(let i=gb.left();i>24;i-=8){
   startcode=((startcode<<8)|gb.read(8))&0x3fffff;
   if(startcode===0x20)break;
  }
  if(startcode!==0x20)throw new Mpeg4DecodeError('Bad picture start code');
  let i=gb.read(8);
  i-=(i-(this.h263PictureNumber&0xff)+128)&~0xff;
  this.h263PictureNumber=(this.h263PictureNumber&~0xff)+i;
  if(gb.read1()!==1)throw new Mpeg4DecodeError('Marker bit missing in PTYPE');
  if(gb.read1()!==0)throw new Mpeg4DecodeError('Bad H.263 id');
  gb.skip(3);// split screen, document camera, freeze picture release
  const format=gb.read(3);
  if(format===7||format===6)throw new Mpeg4UnsupportedError('H.263+ (H.263-1998 PLUSPTYPE) pictures are not supported; only baseline H.263 is');
  const [width,height]=format===0?[0,0]:H263_FORMATS[format-1]!;
  if(!width)throw new Mpeg4DecodeError('Forbidden H.263 source format 0');
  this.pictType=I_TYPE+gb.read1();
  const longVectors=gb.read1();
  if(gb.read1()!==0)throw new Mpeg4DecodeError('H.263 SAC not supported');
  const obmc=gb.read1(),pbFrame=gb.read1();
  this.qscale=this.chromaQscale=gb.read(5);
  gb.skip(1);// continuous presence multipoint
  if(longVectors)throw new Mpeg4UnsupportedError('H.263 unrestricted motion vectors (Annex D long vectors) are not supported');
  if(obmc)throw new Mpeg4UnsupportedError('H.263 advanced prediction (Annex F, overlapped block motion compensation) is not supported');
  if(pbFrame)throw new Mpeg4UnsupportedError('H.263 PB-frames (Annex G) are not supported');
  this.width=width;this.height=height;
  this.sar={num:12,den:11};
  this.frameRateNum=30000;this.frameRateDen=1001;
  this.droppable=false;
  if(!imageSizeValid(this.width,this.height))throw new Mpeg4DecodeError(`Picture size ${this.width}x${this.height} is invalid`);
  // Without AV_CODEC_FLAG2_CHUNKS: at least one bit per 8 macroblocks must follow.
  if(Math.floor(Math.floor(this.width*this.height/256)/8)>gb.left())throw new Mpeg4DecodeError('H.263 picture is shorter than one bit per 8 macroblocks');
  this.gobIndex=this.height<=400?1:this.height<=800?2:4;
  if(!gb.skip1Stop8Data())throw new Mpeg4DecodeError('H.263 PEI bits run past the end of the packet');
 }
 /** ff_flv_decode_picture_header. */
 protected decodeFlvHeader():void{
  const gb=this.gb;
  if(gb.read(17)!==1)throw new Mpeg4DecodeError('Bad picture start code');
  const format=gb.read(5);
  if(format!==0&&format!==1)throw new Mpeg4DecodeError('Bad picture format');
  this.flvEscape=format;
  this.h263PictureNumber=gb.read(8);
  let width:number,height:number;
  switch(gb.read(3)){
   case 0:width=gb.read(8);height=gb.read(8);break;
   case 1:width=gb.read(16);height=gb.read(16);break;
   case 2:width=352;height=288;break;
   case 3:width=176;height=144;break;
   case 4:width=128;height=96;break;
   case 5:width=320;height=240;break;
   case 6:width=160;height=120;break;
   default:width=height=0;
  }
  if(!imageSizeValid(width,height))throw new Mpeg4DecodeError(`Picture size ${width}x${height} is invalid`);
  this.width=width;this.height=height;
  this.pictType=I_TYPE+gb.read(2);
  this.droppable=this.pictType>P_TYPE;
  if(this.droppable)this.pictType=P_TYPE;
  gb.skip(1);// deblocking flag (no loop filter is applied)
  this.qscale=this.chromaQscale=gb.read(5);
  if(!gb.skip1Stop8Data())throw new Mpeg4DecodeError('FLV PEI bits run past the end of the packet');
 }

 // ---------------------------------------------------------------------------------------------------- pictures

 /** ff_mpv_frame_start with the droppable rule and ff_mpv_alloc_dummy_frames for H.263 and FLV1. */
 protected override frameStart():void{
  this.mbSkipped=0;
  const cur=this.allocPicture(false);
  this.cur=cur;
  this.last=this.next;
  if(!this.droppable)this.next=cur;
  if(!this.last&&this.pictType!==I_TYPE){
   // "warning: first frame is no keyframe": color_frame paints only the visible width x height with luma 16 (and the
   // ceil-halved chroma with 0x80); the macroblock padding keeps the zeroed (av_buffer_allocz) pool memory.
   const dummy=this.allocPicture(true);
   const yStride=this.mbWidth*16,cStride=this.mbWidth*8,cw=(this.width+1)>>1,ch=(this.height+1)>>1;
   for(let i=0;i<this.height;i++)dummy.y.fill(16,i*yStride,i*yStride+this.width);
   for(let i=0;i<ch;i++){dummy.u.fill(0x80,i*cStride,i*cStride+cw);dummy.v.fill(0x80,i*cStride,i*cStride+cw);}
   this.last=dummy;this.dummyReferences++;
  }
 }
 /** ff_set_qscale with ff_mpeg1_dc_scale_table (the DC step is 8 at every qscale) and the identity chroma table. */
 protected override setQscale(qscale:number):void{
  qscale=qscale<1?1:qscale>31?31:qscale;
  this.qscale=qscale;this.chromaQscale=qscale;
  this.yDcScale=8;this.cDcScale=8;
 }
 /** dct_unquantize_h263_inter_c over the coded coefficients (inter_scantable.raster_end). */
 protected override dequantizeInter(block:Int16Array,n:number):void{
  const qscale=n<4?this.qscale:this.chromaQscale,qmul=qscale<<1,qadd=(qscale-1)|1;
  const nCoeffs=this.rasterEnd[this.blockLastIndex[n]!]!;
  for(let i=0;i<=nCoeffs;i++){const level=block[i]!;if(level)block[i]=level<0?level*qmul-qadd:level*qmul+qadd;}
 }

 // ---------------------------------------------------------------------------------------------------- slices

 /** The slice loop of ff_h263_decode_frame: decode_slice, then ff_h263_resync (GOB headers) for the next one. */
 protected override decodeSlices():void{
  this.mbX=0;this.mbY=0;
  this.decodeSlice();
  while(this.mbY<this.mbHeight){
   const prev=this.mbY*this.mbWidth+this.mbX;
   if(this.codec==='flv')throw new Mpeg4UnsupportedError(`FLV1 picture ${this.cur!.codedNumber} ends its slice before the last macroblock; FLV has no GOB headers and error concealment is not implemented`);
   if(this.gobResync()<0)throw new Mpeg4DecodeError(`H.263 picture ${this.cur!.codedNumber} ends before its last macroblock; error concealment is not implemented`);
   if(this.mbY*this.mbWidth+this.mbX!==prev)throw new Mpeg4DecodeError('H.263 GOB header does not continue at the next macroblock; error concealment is not implemented');
   this.decodeSlice();
  }
 }
 /** ff_h263_resync for H.263: the GOB header at the current position, or a byte-aligned search from the slice start. */
 protected gobResync():number{
  const gb=this.gb;
  if(gb.peek(16)===0){const pos=gb.pos;if(this.gobHeader())return pos;}
  gb.pos=this.lastResync;gb.align();
  for(let left=gb.left();left>16+1+5+5;left-=8){
   if(gb.peek(16)===0){const bak=gb.pos;if(this.gobHeader())return bak;gb.pos=bak;}
   gb.skip(8);
  }
  return -1;
 }
 /** h263_decode_gob_header (not slice structured); false where Native returns an error. */
 protected gobHeader():boolean{
  const gb=this.gb;
  if(gb.peek(16))return false;
  gb.skip(16);
  let left=Math.min(gb.left(),32);
  for(;left>13;left--)if(gb.read1())break;
  if(left<=13)return false;
  const gobNumber=gb.read(5);
  this.mbX=0;this.mbY=this.gobIndex*gobNumber;
  gb.skip(2);// GFID
  this.qscale=gb.read(5);
  if(this.mbY>=this.mbHeight)return false;
  if(this.qscale===0)return false;
  return true;
 }
 /** decode_slice without h263_pred, loop filter or partitions. */
 protected override decodeSlice():void{
  this.lastResync=this.gb.pos;
  this.firstSliceLine=1;this.resyncMbX=this.mbX;this.resyncMbY=this.mbY;
  this.setQscale(this.qscale);
  for(;this.mbY<this.mbHeight;this.mbY++){
   this.initBlockIndex();
   for(;this.mbX<this.mbWidth;this.mbX++){
    this.updateBlockIndex();
    if(this.resyncMbX===this.mbX&&this.resyncMbY+1===this.mbY)this.firstSliceLine=0;
    this.mvDir=MV_DIR_FORWARD;this.mvType=MV_TYPE_16X16;
    const ret=this.decodeMb();
    this.updateMotionVal();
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
  throw new Mpeg4UnsupportedError(`${this.label} picture ${this.cur!.codedNumber} has ${this.gb.left()} bits of data after its last macroblock; the padding-bug workarounds are not implemented`);
 }

 // ---------------------------------------------------------------------------------------------------- macroblocks

 /** ff_h263_decode_mb for I and P pictures without PB-frames, AIC, UMV, OBMC, alternative inter VLC or modified quant. */
 protected override decodeMb():number{
  const gb=this.gb,cur=this.cur!,xy=this.mbX+this.mbY*this.mbStride,blocks=this.blocks;
  let cbpc=0,cbp=0,dquant=0,intra=false;
  if(this.pictType===P_TYPE){
   do{
    if(gb.read1()){
     // Skipped macroblock: a zero vector from the reference.
     this.mbIntra=0;this.blockLastIndex.fill(-1);
     this.mvDir=MV_DIR_FORWARD;this.mvType=MV_TYPE_16X16;
     cur.mbType[xy]=MB_TYPE_SKIP|MB_TYPE_16x16|MB_TYPE_FORWARD_MV;
     this.mv[0]![0]![0]=0;this.mv[0]![0]![1]=0;
     this.mbSkipped=1;
     return this.h263EndOfMb();
    }
    cbpc=interMcbpcVlc.decode(gb);
    if(cbpc<0)throw new Mpeg4DecodeError(`cbpc damaged at ${this.mbX} ${this.mbY}`);
   }while(cbpc===20);
   for(const b of blocks)b.fill(0);
   dquant=cbpc&8;
   this.mbIntra=(cbpc&4)!==0?1:0;
   if(this.mbIntra)intra=true;
   else{
    const cbpyCode=cbpyVlc.decode(gb);
    if(cbpyCode<0)throw new Mpeg4DecodeError(`cbpy damaged at ${this.mbX} ${this.mbY}`);
    const cbpy=cbpyCode^0xf;
    cbp=(cbpc&3)|(cbpy<<2);
    if(dquant)this.setQscale(this.qscale+quantTab[gb.read(2)]!);
    this.mvDir=MV_DIR_FORWARD;
    if((cbpc&16)===0){
     cur.mbType[xy]=MB_TYPE_16x16|MB_TYPE_FORWARD_MV;
     this.mvType=MV_TYPE_16X16;
     const [px,py]=this.predMotion(0);
     const mx=this.motion1(px),my=this.motion1(py);
     this.mv[0]![0]![0]=mx;this.mv[0]![0]![1]=my;
    }else{
     cur.mbType[xy]=MB_TYPE_8x8|MB_TYPE_FORWARD_MV;
     this.mvType=MV_TYPE_8X8;
     const m=cur.motion;
     for(let i=0;i<4;i++){
      const [px,py]=this.predMotion(i);
      const mx=this.motion1(px),my=this.motion1(py);
      this.mv[0]![i]![0]=mx;this.mv[0]![i]![1]=my;
      const at=2*(this.blockIndex[i]!+4);m[at]=mx;m[at+1]=my;
     }
    }
   }
  }else{
   do{
    cbpc=intraMcbpcVlc.decode(gb);
    if(cbpc<0)throw new Mpeg4DecodeError(`I cbpc damaged at ${this.mbX} ${this.mbY}`);
   }while(cbpc===8);
   for(const b of blocks)b.fill(0);
   dquant=cbpc&4;
   this.mbIntra=1;
   intra=true;
  }
  if(intra){
   cur.mbType[xy]=MB_TYPE_INTRA;
   this.acPred=0;
   const cbpy=cbpyVlc.decode(gb);
   if(cbpy<0)throw new Mpeg4DecodeError(`I cbpy damaged at ${this.mbX} ${this.mbY}`);
   cbp=(cbpc&3)|(cbpy<<2);
   if(dquant)this.setQscale(this.qscale+quantTab[gb.read(2)]!);
  }
  for(let i=0;i<6;i++){this.decodeH263Block(blocks[i]!,i,(cbp&32)!==0);cbp+=cbp;}
  return this.h263EndOfMb();
 }
 /** ff_h263_decode_motion with f_code 1 and no long vectors. */
 private motion1(pred:number):number{
  const v=this.decodeMotion(pred,1);
  if(v>=0xffff)throw new Mpeg4DecodeError(`invalid motion vector code at ${this.mbX} ${this.mbY}`);
  return v;
 }
 /** The overread check and the per-MB end of slice check of ff_h263_decode_mb. */
 private h263EndOfMb():number{
  const gb=this.gb,left=gb.left();
  if(left<0)throw new Mpeg4DecodeError(`${this.label} macroblock ${this.mbX} ${this.mbY} reads past the end of the packet`);
  let v=gb.peek(16);
  if(left<16)v>>>=16-left;
  return v===0?SLICE_END:SLICE_OK;
 }
 /** h263_decode_block without AIC, RV10 or the alternative inter VLC: the 8-bit intra DC, then ff_h263_rl_inter. */
 protected decodeH263Block(block:Int16Array,n:number,coded:boolean):void{
  const gb=this.gb,rl=h263RlInter,scan=this.intraScantable;
  let i:number;
  if(this.mbIntra){
   let level=gb.read(8);
   // (level & 0x7f) == 0 is logged as "illegal dc" and kept (err_recognition has no AV_EF_BITSTREAM by default).
   if(level===255)level=128;
   block[0]=level;
   i=1;
  }else i=0;
  if(!coded){this.blockLastIndex[n]=i-1;return;}
  i--;
  for(;;){
   rl.decode(gb);
   let run=rl.run,level=rl.level;
   if(level===RL_ILLEGAL)throw new Mpeg4DecodeError(`illegal ac vlc code at ${this.mbX}x${this.mbY}`);
   if(level===RL_ESCAPE){
    if(this.codec==='flv'&&this.flvEscape){
     const is11=gb.read1();
     run=gb.read(7)+1;
     level=is11?gb.readSigned(11):gb.readSigned(7);
    }else{
     run=gb.read(7)+1;
     level=(gb.read(8)<<24)>>24;
     if(level===-128){
      const low=gb.read(5);
      level=low|(gb.readSigned(6)*32);
     }
    }
   }else if(gb.read1())level=-level;
   i+=run;
   if(i>=64){
    // The last coefficient: redo the position without the last flag.
    i=i-run+((run-1)&63)+1;
    if(i<64){block[scan[i]!]=level;break;}
    throw new Mpeg4DecodeError(`run overflow at ${this.mbX}x${this.mbY} i:${this.mbIntra}`);
   }
   block[scan[i]!]=level;
  }
  this.blockLastIndex[n]=i;
 }
}

/**
 * The packets the h263 parser (libavcodec/h263_parser.c h263_find_frame_end with ff_combine_frame) cuts from a raw
 * stream: [start, end) byte ranges in order. A frame ends where the next byte-aligned 22-bit picture start code begins
 * (found once the byte after it is read); the bytes left at EOF are the last packet.
 */
export function splitH263Frames(buf:Uint8Array):Array<[number,number]>{
 const frames:Array<[number,number]>=[];
 let start=0,i=0,state=0xffffffff,found=false;
 while(i<buf.length){
  if(!found){
   for(;i<buf.length;i++){state=((state<<8)|buf[i]!)>>>0;if(state>>>10===0x20){i++;found=true;break;}}
   if(!found)break;
  }
  let end=-1;
  for(;i<buf.length;i++){
   state=((state<<8)|buf[i]!)>>>0;
   if(state>>>10===0x20){end=i-3;break;}
  }
  if(end<0)break;
  frames.push([start,end]);
  start=end;i=end;state=0xffffffff;found=false;
 }
 if(start<buf.length)frames.push([start,buf.length]);
 return frames;
}
