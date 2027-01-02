// SPDX-License-Identifier: LGPL-2.1-or-later
// The VP8 decoder, adapted from the VP8 paths (is_vp7 = 0) of FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/vp8.c (vp8_decode_frame_header, parse_segment_info, update_lf_deltas, setup_partitions, vp8_get_quants,
// ref_to_update, the probability updates, vp8_decode_mvs, decode_splitmvs, decode_intra4x4_modes, decode_mb_mode,
// decode_block_coeffs(_internal), decode_mb_coeffs, xchg_mb_border/backup_mb_border, the intra edge-mode checks,
// intra_predict, vp8_mc_luma/vp8_mc_chroma/vp8_mc_part, inter_predict, idct_mb, filter_level_for_mb, filter_mb,
// filter_mb_simple, decode_mb_row_no_filter, filter_mb_row and vp78_decode_frame) with the single-threaded macroblock
// layout (mb_layout 0, one job), which is what frame threading and -threads 1 run. Errors where Native returns
// AVERROR_INVALIDDATA (and drops the frame) raise Vp8DecodeError. See ../../NOTICE-VP8-DECODER.
import {Vp8RangeCoder,racGetNn,racGetSint} from './range-coder.js';
import {emulatedEdgeMc,idctAdd,idctAddNeon,idctDcAdd,loopFilter,loopFilterSimple,lumaDcWht,lumaDcWhtDc,lumaDcWhtNeon,mcPut,wrap16} from './dsp.js';
import {DC_127_PRED,DC_127_PRED8x8,DC_128_PRED8x8,DC_129_PRED,DC_129_PRED8x8,DC_PRED,DC_PRED8x8,DIAG_DOWN_LEFT_PRED,DIAG_DOWN_RIGHT_PRED,
  HOR_DOWN_PRED,HOR_PRED,HOR_PRED8x8,HOR_UP_PRED,HOR_VP8_PRED,LEFT_DC_PRED8x8,PLANE_PRED8x8,TM_VP8_PRED,TOP_DC_PRED8x8,VERT_LEFT_PRED,
  VERT_PRED,VERT_PRED8x8,VERT_RIGHT_PRED,VERT_VP8_PRED,pred4x4,predBlock} from './pred.js';
import {AC_QLOOKUP,COEFF_BAND,COEFF_BAND_INDEXES,DCT_CAT1_PROB,DCT_CAT2_PROB,DCT_CAT3_PROB,DCT_CAT4_PROB,DCT_CAT5_PROB,DCT_CAT6_PROB,DC_QLOOKUP,
  MBFIRSTIDX,MBSPLITS,MBSPLIT_COUNT,MBSPLIT_PROB,MODE_CONTEXTS,MV_DEFAULT_PROB,MV_UPDATE_PROB,PRED16X16_PROB_INTER,PRED16X16_PROB_INTRA,
  PRED4X4_PROB_INTER,PRED4X4_PROB_INTRA,PRED8X8C_PROB_INTER,PRED8X8C_PROB_INTRA,SUBMV_PROB,TOKEN_DEFAULT_PROBS,TOKEN_UPDATE_PROBS} from './tables.js';

/** Damaged or unsupported VP8 data where the Native decoder returns an error for the packet. */
export class Vp8DecodeError extends Error{
  /**
   * 'packet': vp8_decode_frame returns the error before any macroblock is decoded (the CLI drops the packet);
   * 'partial': a partition ran out mid-frame, where the ignored execute2 status leaves Native emitting the frame with its
   * remaining macroblock rows undecoded (uninitialised picture memory).
   */
  constructor(message:string,readonly kind:'packet'|'partial'='packet'){super(message);this.name='Vp8DecodeError';}
}

const MODE_I4x4=4,VP8_MVMODE_ZERO=5,VP8_MVMODE_MV=6,VP8_MVMODE_SPLIT=7;
const SPLIT_16x8=0,SPLIT_8x8=2,SPLIT_4x4=3,SPLIT_NONE=4;
const FRAME_NONE=-1,FRAME_CURRENT=0,FRAME_PREVIOUS=1,FRAME_GOLDEN=2,FRAME_ALTREF=3;
const MARGIN=16<<2,EDGE_EMU_LINESIZE=32,PAD=32;
const NUM_DCT_TOKENS=12,TOKEN_STRIDE_I=3*(NUM_DCT_TOKENS-1),TOKEN_STRIDE_TYPE=16*TOKEN_STRIDE_I;
const ZIGZAG=Uint8Array.from([0,1,4,8,5,2,3,6,9,12,13,10,7,11,14,15]);
const SUBPEL_IDX=[Uint8Array.from([0,1,2,1,2,1,2,1]),Uint8Array.from([0,3,5,3,5,3,5,3]),Uint8Array.from([0,2,3,2,3,2,3,2])] as const;
const MC_SIZE=[16,8,4] as const;
const DCT_CAT_PROB=[DCT_CAT3_PROB,DCT_CAT4_PROB,DCT_CAT5_PROB,DCT_CAT6_PROB];
const HEV_THRESH_LUT=[
  Uint8Array.from([0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,1,1,1,1,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3]),
  Uint8Array.from([0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2]),
] as const;
type Tree=readonly (readonly [number,number])[];
const PRED16X16_TREE_INTRA:Tree=[[-MODE_I4x4,1],[2,3],[-DC_PRED8x8,-VERT_PRED8x8],[-HOR_PRED8x8,-PLANE_PRED8x8]];
const PRED16X16_TREE_INTER:Tree=[[-DC_PRED8x8,1],[2,3],[-VERT_PRED8x8,-HOR_PRED8x8],[-PLANE_PRED8x8,-MODE_I4x4]];
const PRED4X4_TREE:Tree=[[-DC_PRED,1],[-TM_VP8_PRED,2],[-VERT_PRED,3],[4,6],[-HOR_PRED,5],[-DIAG_DOWN_RIGHT_PRED,-VERT_RIGHT_PRED],
  [-DIAG_DOWN_LEFT_PRED,7],[-VERT_LEFT_PRED,8],[-HOR_DOWN_PRED,-HOR_UP_PRED]];
const PRED8X8C_TREE:Tree=[[-DC_PRED8x8,1],[-VERT_PRED8x8,2],[-HOR_PRED8x8,-PLANE_PRED8x8]];
/** vp8_pred4x4_mode: the 4x4 context implied by a 16x16 mode. */
const PRED4X4_MODE_OF_16:Record<number,number>={[DC_PRED8x8]:DC_PRED,[VERT_PRED8x8]:VERT_PRED,[HOR_PRED8x8]:HOR_PRED,[PLANE_PRED8x8]:TM_VP8_PRED};
const clipUintp2=(v:number,p:number)=>v<0?0:v>(1<<p)-1?(1<<p)-1:v;
const clip=(v:number,lo:number,hi:number)=>v<lo?lo:v>hi?hi:v;
const packMv=(x:number,y:number)=>((x&0xffff)|((y&0xffff)<<16))>>>0;

class Probabilities{
  segmentid=new Uint8Array(3);mbskip=0;intra=0;last=0;golden=0;
  pred16x16=new Uint8Array(4);pred8x8c=new Uint8Array(3);
  token=new Uint8Array(4*TOKEN_STRIDE_TYPE);mvc=new Uint8Array(2*19);
  copyFrom(o:Probabilities):void{
    this.segmentid.set(o.segmentid);this.mbskip=o.mbskip;this.intra=o.intra;this.last=o.last;this.golden=o.golden;
    this.pred16x16.set(o.pred16x16);this.pred8x8c.set(o.pred8x8c);this.token.set(o.token);this.mvc.set(o.mvc);
  }
}

class Macroblock{
  skip=0;mode=0;refFrame=0;partitioning=0;chromaPredMode=0;segment=0;
  intra4x4=new Uint8Array(16);
  mvX=0;mvY=0;
  /** bmv[16] as x,y pairs. */
  bmv=new Int16Array(32);
  reset():void{this.skip=0;this.mode=0;this.refFrame=0;this.partitioning=0;this.chromaPredMode=0;this.segment=0;this.intra4x4.fill(0);this.mvX=0;this.mvY=0;this.bmv.fill(0);}
}

/** A decoded picture with padded planes (the coded size plus a PAD-wide margin) and its segmentation map. */
export class Vp8Picture{
  readonly y:Uint8Array;readonly u:Uint8Array;readonly v:Uint8Array;
  readonly stride:number;readonly uvStride:number;readonly yOrigin:number;readonly uvOrigin:number;
  readonly segMap:Uint8Array;
  keyFrame=false;
  constructor(mbWidth:number,mbHeight:number){
    this.stride=mbWidth*16+2*PAD;this.uvStride=mbWidth*8+2*PAD;
    this.y=new Uint8Array(this.stride*(mbHeight*16+2));this.u=new Uint8Array(this.uvStride*(mbHeight*8+2));this.v=new Uint8Array(this.uvStride*(mbHeight*8+2));
    this.yOrigin=this.stride+PAD;this.uvOrigin=this.uvStride+PAD;
    this.segMap=new Uint8Array(mbWidth*mbHeight);
  }
}

export interface Vp8Frame {
  readonly width:number;readonly height:number;readonly keyFrame:boolean;
  /** Tight yuv420p planes of the visible picture. */
  readonly planes:readonly [Uint8Array,Uint8Array,Uint8Array];
}
export interface Vp8FrameHeaderInfo {readonly keyFrame:boolean;readonly profile:number;readonly showFrame:boolean;readonly width:number|null;readonly height:number|null}
/** The fields the vp8 parser (libavcodec/vp8_parser.c) reads: frame type, profile, and the keyframe dimensions. */
export function vp8FrameHeaderInfo(data:Uint8Array):Vp8FrameHeaderInfo|null{
  if(data.length<3)return null;
  const keyFrame=!(data[0]!&1),profile=(data[0]!>>1)&7,showFrame=!!(data[0]!&0x10);
  if(!keyFrame)return {keyFrame,profile,showFrame,width:null,height:null};
  if(data.length<10||data[3]!==0x9d||data[4]!==0x01||data[5]!==0x2a)return {keyFrame,profile,showFrame,width:null,height:null};
  return {keyFrame,profile,showFrame,width:(data[6]!|(data[7]!<<8))&0x3fff,height:(data[8]!|(data[9]!<<8))&0x3fff};
}

export interface Vp8DecoderOptions {
  /** Largest accepted luma sample count (the caller's buffer budget). */
  readonly maxPixels?:number;
  /** Initial avctx->width/height (the container's codec parameters). */
  readonly width?:number;readonly height?:number;
  /**
   * The DSP the reference build runs: 'neon' (darwin-arm64: ff_vp8_idct_add_neon and ff_vp8_luma_dc_wht_neon keep their
   * second-pass sums in 16-bit lanes) or 'c' (vp8dsp.c, as a build without SIMD runs). The other NEON functions the
   * aarch64 build installs (idct_dc_add*, loop filters, motion compensation) give the C results for every input.
   */
  readonly arithmetic?:'neon'|'c';
}
export interface Vp8DecodeResult {
  /** The shown picture, or null for an invisible (show_frame 0) frame. */
  readonly frame:Vp8Frame|null;
  readonly keyFrame:boolean;readonly profile:number;
  /** Header features the frame used (for diagnostics and tests). */
  readonly features:{readonly segmentation:boolean;readonly updateMap:boolean;readonly simpleFilter:boolean;readonly filterLevel:number;readonly sharpness:number;readonly partitions:number;readonly lfDelta:boolean;readonly colorspace:number;readonly fullRange:boolean;readonly updateGolden:number;readonly updateAltref:number;readonly hscale:number;readonly vscale:number;readonly refsUsed:readonly number[]};
}

export class Vp8Decoder{
  private readonly maxPixels:number;
  width:number;height:number;
  private mbWidth=0;private mbHeight=0;
  private allocated=false;
  private keyframe=false;private profile=0;private invisible=false;
  private bilinear=false;
  private deblockFilter=false;private mbskipEnabled=0;
  private colorspace=0;private fullrange=0;
  private hscale=0;private vscale=0;
  private readonly signBias=new Int8Array(4);
  private readonly refCount=[0,0,0];
  private readonly segmentation={enabled:0,absoluteVals:0,updateMap:0,updateFeatureData:0,baseQuant:new Int8Array(4),filterLevel:new Int8Array(4)};
  private readonly filter={simple:0,level:0,sharpness:0};
  private readonly lfDelta={enabled:0,update:0,mode:new Int8Array(VP8_MVMODE_SPLIT+1),ref:new Int8Array(4)};
  private readonly qmat=Array.from({length:4},()=>({luma:new Int16Array(2),lumaDc:new Int16Array(2),chroma:new Int16Array(2)}));
  private readonly prob=[new Probabilities(),new Probabilities()] as const;
  private updateLast=0;private updateGolden=FRAME_NONE;private updateAltref=FRAME_NONE;private updateProbabilities=0;
  private numCoeffPartitions=1;
  private c:Vp8RangeCoder=new Vp8RangeCoder(new Uint8Array(0));
  private coeffPartitions:Vp8RangeCoder[]=[];
  private framep:(Vp8Picture|null)[]=[null,null,null,null];
  private macroblocks:Macroblock[]=[];
  private intra4x4PredModeTop=new Uint8Array(0);
  private readonly intra4x4PredModeLeft=new Uint8Array(4);
  private topNnz=new Uint8Array(0);
  private readonly leftNnz=new Uint8Array(9);
  private topBorder=new Uint8Array(0);
  private filterStrength={level:new Uint8Array(0),inner:new Uint8Array(0),innerFilter:new Uint8Array(0)};
  private readonly block=new Int16Array(6*4*16);
  private readonly blockDc=new Int16Array(16);
  private readonly nnzCache=new Uint8Array(24);
  private readonly edgeEmu=new Uint8Array(21*EDGE_EMU_LINESIZE);
  private readonly mvBounds={minX:0,maxX:0,minY:0,maxY:0};
  private readonly copyDst=new Uint8Array(5*8);
  private readonly trTop=new Uint8Array(4);
  private readonly trBuf=new Uint8Array(4);
  private refsUsed:number[]=[0,0,0];

  private readonly idctAdd:typeof idctAdd;
  private readonly lumaDcWht:typeof lumaDcWht;
  constructor(options:Vp8DecoderOptions={}){
    this.maxPixels=options.maxPixels??(1<<28);
    const neon=(options.arithmetic??'c')==='neon';
    this.idctAdd=neon?idctAddNeon:idctAdd;
    this.lumaDcWht=neon?lumaDcWhtNeon:lumaDcWht;
    this.width=options.width??0;this.height=options.height??0;
  }

  /** The boolean decoder over one partition of the padded packet (tests substitute recording coders to synthesize streams). */
  protected createCoder(buffer:Uint8Array):Vp8RangeCoder{return new Vp8RangeCoder(buffer);}

  /** vp8_decode_flush_impl: drops every reference (the buffers are reallocated by update_dimensions). */
  flush():void{this.framep=[null,null,null,null];}

  // ---- frame header ----

  private updateDimensions(width:number,height:number):void{
    if(width!==this.width||((width+15)>>4!==this.mbWidth||(height+15)>>4!==this.mbHeight)&&this.allocated||height!==this.height){
      this.flush();
      if(width<1||height<1||width*height>this.maxPixels)throw new Vp8DecodeError(`Invalid or unsupported VP8 dimensions ${width}x${height}`);
      this.width=width;this.height=height;
    }
    this.mbWidth=(this.width+15)>>4;this.mbHeight=(this.height+15)>>4;
    this.macroblocks=Array.from({length:this.mbWidth+this.mbHeight*2+1},()=>new Macroblock());
    this.intra4x4PredModeTop=new Uint8Array(this.mbWidth*4);
    this.topNnz=new Uint8Array(this.mbWidth*9);
    this.topBorder=new Uint8Array((this.mbWidth+1)*32);
    this.filterStrength={level:new Uint8Array(this.mbWidth),inner:new Uint8Array(this.mbWidth),innerFilter:new Uint8Array(this.mbWidth)};
    this.allocated=true;
  }

  private parseSegmentInfo():void{
    const c=this.c,seg=this.segmentation;
    seg.updateMap=c.get();
    seg.updateFeatureData=c.get();
    if(seg.updateFeatureData){
      seg.absoluteVals=c.get();
      for(let i=0;i<4;i++)seg.baseQuant[i]=racGetSint(c,7);
      for(let i=0;i<4;i++)seg.filterLevel[i]=racGetSint(c,6);
    }
    if(seg.updateMap)for(let i=0;i<3;i++)this.prob[0].segmentid[i]=c.get()?c.getUint(8):255;
  }

  private updateLfDeltas():void{
    const c=this.c,d=this.lfDelta;
    for(let i=0;i<4;i++)if(c.get()){d.ref[i]=c.getUint(6);if(c.get())d.ref[i]=-d.ref[i]!;}
    for(let i=MODE_I4x4;i<=VP8_MVMODE_SPLIT;i++)if(c.get()){d.mode[i]=c.getUint(6);if(c.get())d.mode[i]=-d.mode[i]!;}
  }

  private setupPartitions(buffer:Uint8Array,start:number,size:number):boolean{
    this.numCoeffPartitions=1<<this.c.getUint(2);
    const sizes=start,n=this.numCoeffPartitions;
    let buf=start+3*(n-1),bufSize=size-3*(n-1);
    if(bufSize<0)return false;
    this.coeffPartitions=[];
    let i=0;
    for(;i<n-1;i++){
      const partSize=buffer[sizes+3*i]!|(buffer[sizes+3*i+1]!<<8)|(buffer[sizes+3*i+2]!<<16);
      if(bufSize-partSize<0)return false;
      const coder=this.createCoder(buffer);
      if(!coder.init(buf,partSize))return false;
      this.coeffPartitions.push(coder);
      buf+=partSize;bufSize-=partSize;
    }
    const last=this.createCoder(buffer);
    if(!last.init(buf,bufSize))return false;
    this.coeffPartitions.push(last);
    return true;
  }

  private getQuants():void{
    const c=this.c;
    const yacQi=c.getUint(7),ydc=racGetSint(c,4),y2dc=racGetSint(c,4),y2ac=racGetSint(c,4),uvdc=racGetSint(c,4),uvac=racGetSint(c,4);
    for(let i=0;i<4;i++){
      let base:number;
      if(this.segmentation.enabled){base=this.segmentation.baseQuant[i]!;if(!this.segmentation.absoluteVals)base+=yacQi;}
      else base=yacQi;
      const q=this.qmat[i]!;
      q.luma[0]=DC_QLOOKUP[clipUintp2(base+ydc,7)]!;
      q.luma[1]=AC_QLOOKUP[clipUintp2(base,7)]!;
      q.lumaDc[0]=DC_QLOOKUP[clipUintp2(base+y2dc,7)]!*2;
      // 101581>>16 is equivalent to 155/100
      q.lumaDc[1]=(AC_QLOOKUP[clipUintp2(base+y2ac,7)]!*101581)>>16;
      q.chroma[0]=DC_QLOOKUP[clipUintp2(base+uvdc,7)]!;
      q.chroma[1]=AC_QLOOKUP[clipUintp2(base+uvac,7)]!;
      q.lumaDc[1]=Math.max(q.lumaDc[1]!,8);
      q.chroma[0]=Math.min(q.chroma[0]!,132);
    }
  }

  private refToUpdate(update:number,ref:number):number{
    if(update)return FRAME_CURRENT;
    switch(this.c.getUint(2)){
      case 1:return FRAME_PREVIOUS;
      case 2:return ref===FRAME_GOLDEN?FRAME_ALTREF:FRAME_GOLDEN;
    }
    return FRAME_NONE;
  }

  private resetProbabilityTables():void{
    const token=this.prob[0].token;
    for(let i=0;i<4;i++)for(let j=0;j<16;j++){
      const src=(i*8+COEFF_BAND[j]!)*TOKEN_STRIDE_I,dst=i*TOKEN_STRIDE_TYPE+j*TOKEN_STRIDE_I;
      token.set(TOKEN_DEFAULT_PROBS.subarray(src,src+TOKEN_STRIDE_I),dst);
    }
  }

  private updateProbabilityTables():void{
    const c=this.c,token=this.prob[0].token;
    for(let i=0;i<4;i++)for(let j=0;j<8;j++)for(let k=0;k<3;k++)for(let l=0;l<NUM_DCT_TOKENS-1;l++)
      if(c.getProb(TOKEN_UPDATE_PROBS[((i*8+j)*3+k)*11+l]!)){
        const prob=c.getUint(8);
        for(const m of COEFF_BAND_INDEXES[j]!)token[i*TOKEN_STRIDE_TYPE+m*TOKEN_STRIDE_I+k*11+l]=prob;
      }
  }

  private updatePredMvcProbabilities():void{
    const c=this.c,p=this.prob[0];
    if(c.get())for(let i=0;i<4;i++)p.pred16x16[i]=c.getUint(8);
    if(c.get())for(let i=0;i<3;i++)p.pred8x8c[i]=c.getUint(8);
    for(let i=0;i<2;i++)for(let j=0;j<19;j++)if(c.getProb(MV_UPDATE_PROB[i*19+j]!))p.mvc[i*19+j]=racGetNn(c);
  }

  private decodeFrameHeader(buffer:Uint8Array,size:number):void{
    let width=this.width,height=this.height;
    if(size<3)throw new Vp8DecodeError(`Insufficient data (${size}) for header`);
    this.keyframe=!(buffer[0]!&1);
    this.profile=(buffer[0]!>>1)&7;
    this.invisible=!(buffer[0]!&0x10);
    const headerSize=(buffer[0]!|(buffer[1]!<<8)|(buffer[2]!<<16))>>>5;
    let buf=3,bufSize=size-3;
    // profile 1-3 use bilinear, 4+ aren't defined so whatever
    this.bilinear=this.profile!==0;
    if(headerSize>bufSize-7*(this.keyframe?1:0))throw new Vp8DecodeError('Header size larger than data provided');
    this.hscale=0;this.vscale=0;
    if(this.keyframe){
      const code=buffer[buf]!|(buffer[buf+1]!<<8)|(buffer[buf+2]!<<16);
      if(code!==0x2a019d)throw new Vp8DecodeError(`Invalid start code 0x${code.toString(16)}`);
      width=(buffer[buf+3]!|(buffer[buf+4]!<<8))&0x3fff;
      height=(buffer[buf+5]!|(buffer[buf+6]!<<8))&0x3fff;
      this.hscale=buffer[buf+4]!>>6;this.vscale=buffer[buf+6]!>>6;
      buf+=7;bufSize-=7;
      this.updateGolden=this.updateAltref=FRAME_CURRENT;
      this.resetProbabilityTables();
      this.prob[0].pred16x16.set(PRED16X16_PROB_INTER);
      this.prob[0].pred8x8c.set(PRED8X8C_PROB_INTER);
      this.prob[0].mvc.set(MV_DEFAULT_PROB);
      const seg=this.segmentation;seg.enabled=0;seg.absoluteVals=0;seg.updateMap=0;seg.updateFeatureData=0;seg.baseQuant.fill(0);seg.filterLevel.fill(0);
      this.lfDelta.enabled=0;this.lfDelta.update=0;this.lfDelta.mode.fill(0);this.lfDelta.ref.fill(0);
    }
    this.c=this.createCoder(buffer);
    if(!this.c.init(buf,headerSize))throw new Vp8DecodeError('Empty VP8 first partition');
    const c=this.c;
    buf+=headerSize;bufSize-=headerSize;
    if(this.keyframe){this.colorspace=c.get();this.fullrange=c.get();}
    if((this.segmentation.enabled=c.get()))this.parseSegmentInfo();
    else this.segmentation.updateMap=0;
    this.filter.simple=c.get();
    this.filter.level=c.getUint(6);
    this.filter.sharpness=c.getUint(3);
    if((this.lfDelta.enabled=c.get())){
      this.lfDelta.update=c.get();
      if(this.lfDelta.update)this.updateLfDeltas();
    }
    if(!this.setupPartitions(buffer,buf,bufSize))throw new Vp8DecodeError('Invalid partitions');
    if(!this.allocated||width!==this.width||height!==this.height||(width+15)>>4!==this.mbWidth||(height+15)>>4!==this.mbHeight)this.updateDimensions(width,height);
    this.getQuants();
    if(!this.keyframe){
      // update_refs reads both flags before either two-bit field.
      const updateGolden=c.get(),updateAltref=c.get();
      this.updateGolden=this.refToUpdate(updateGolden,FRAME_GOLDEN);
      this.updateAltref=this.refToUpdate(updateAltref,FRAME_ALTREF);
      this.signBias[FRAME_GOLDEN]=c.get();
      this.signBias[FRAME_ALTREF]=c.get();
    }
    if(!(this.updateProbabilities=c.get()))this.prob[1].copyFrom(this.prob[0]);
    this.updateLast=this.keyframe?1:c.get();
    this.updateProbabilityTables();
    if((this.mbskipEnabled=c.get()))this.prob[0].mbskip=c.getUint(8);
    if(!this.keyframe){
      this.prob[0].intra=c.getUint(8);
      this.prob[0].last=c.getUint(8);
      this.prob[0].golden=c.getUint(8);
      this.updatePredMvcProbabilities();
    }
    // Record the entropy coder state here so that hwaccels can use it.
    c.codeWord=c.renorm();
  }

  // ---- macroblock modes and motion vectors ----

  /** read_mv_component (17.1) over mvc[offset .. offset+18]. */
  private readMvComponent(c:Vp8RangeCoder,offset:number):number{
    const p=this.prob[0].mvc;let x=0;
    if(c.getProb(p[offset]!)){
      for(let i=0;i<3;i++)x+=c.getProb(p[offset+9+i]!)<<i;
      for(let i=9;i>3;i--)x+=c.getProb(p[offset+9+i]!)<<i;
      if(!(x&0xfff0)||c.getProb(p[offset+12]!))x+=8;
    }else{
      // small_mvtree
      let ps=offset+2;
      let bit=c.getProb(p[ps]!);ps+=1+3*bit;x+=4*bit;
      bit=c.getProb(p[ps]!);ps+=1+bit;x+=2*bit;
      x+=c.getProb(p[ps]!);
    }
    return x&&c.getProb(p[offset+1]!)?-x:x;
  }

  /** clamp_mv against the current macroblock's bounds (each bound first clipped to int16). */
  private clampMv(packed:number,mb:Macroblock):void{
    const b=this.mvBounds,x=(packed<<16)>>16,y=packed>>16;
    mb.mvX=clip(x,clip(b.minX,-32768,32767),clip(b.maxX,-32768,32767));
    mb.mvY=clip(y,clip(b.minY,-32768,32767),clip(b.maxY,-32768,32767));
  }

  /** decode_splitmvs (16.4); returns the number of motion vectors parsed. */
  private decodeSplitMvs(c:Vp8RangeCoder,index:number):number{
    const mb=this.macroblocks[index]!,leftMb=this.macroblocks[index-1]!,topMb=this.macroblocks[index+2]!;
    const splitsLeft=leftMb.partitioning*16,splitsTop=topMb.partitioning*16;
    const leftMv=leftMb.bmv,topMv=topMb.bmv,curMv=mb.bmv;
    let partIdx:number;
    if(c.getProb(MBSPLIT_PROB[0]!)){
      if(c.getProb(MBSPLIT_PROB[1]!))partIdx=SPLIT_16x8+c.getProb(MBSPLIT_PROB[2]!);
      else partIdx=SPLIT_8x8;
    }else partIdx=SPLIT_4x4;
    const num=MBSPLIT_COUNT[partIdx]!,splitsCur=partIdx*16,firstIdx=MBFIRSTIDX[partIdx]!;
    mb.partitioning=partIdx;
    for(let n=0;n<num;n++){
      const k=firstIdx[n]!;
      let left:number,above:number;
      if(!(k&3)){const j=MBSPLITS[splitsLeft+k+3]!;left=packMv(leftMv[2*j]!,leftMv[2*j+1]!);}
      else{const j=MBSPLITS[splitsCur+k-1]!;left=packMv(curMv[2*j]!,curMv[2*j+1]!);}
      if(k<=3){const j=MBSPLITS[splitsTop+k+12]!;above=packMv(topMv[2*j]!,topMv[2*j+1]!);}
      else{const j=MBSPLITS[splitsCur+k-4]!;above=packMv(curMv[2*j]!,curMv[2*j+1]!);}
      // get_submv_prob
      const row=left===above?4-(left?1:0):!above?2:1-(left?1:0),sp=row*3;
      if(c.getProb(SUBMV_PROB[sp]!)){
        if(c.getProb(SUBMV_PROB[sp+1]!)){
          if(c.getProb(SUBMV_PROB[sp+2]!)){
            mb.bmv[2*n+1]=mb.mvY+this.readMvComponent(c,0);
            mb.bmv[2*n]=mb.mvX+this.readMvComponent(c,19);
          }else{mb.bmv[2*n]=0;mb.bmv[2*n+1]=0;}
        }else{mb.bmv[2*n]=(above<<16)>>16;mb.bmv[2*n+1]=above>>16;}
      }else{mb.bmv[2*n]=(left<<16)>>16;mb.bmv[2*n+1]=left>>16;}
    }
    return num;
  }

  /** vp8_decode_mvs (16.3) with the mb_layout 0 neighbours (top mb+2, left mb-1, top-left mb+1). */
  private decodeMvs(index:number):void{
    const c=this.c,mbs=this.macroblocks,mb=mbs[index]!;
    const edges=[mbs[index+2]!,mbs[index-1]!,mbs[index+1]!] as const;
    const curSignBias=this.signBias[mb.refFrame]!;
    const nearMv=[0,0,0,0],cnt=[0,0,0,0];
    let idx=0;
    for(let n=0;n<3;n++){
      const edge=edges[n]!;
      if(edge.refFrame!==FRAME_CURRENT){
        let mv=packMv(edge.mvX,edge.mvY);
        if(mv){
          if(curSignBias!==this.signBias[edge.refFrame]){
            // SWAR negate of the values in mv.
            mv=(~mv)>>>0;
            mv=(((mv&0x7fff7fff)+0x00010001)^(mv&0x80008000))>>>0;
          }
          if(!n||mv!==nearMv[idx])nearMv[++idx]=mv;
          cnt[idx]!+=1+(n!==2?1:0);
        }else cnt[0]!+=1+(n!==2?1:0);
      }
    }
    const CNT_ZERO=0,CNT_NEAREST=1,CNT_NEAR=2,CNT_SPLITMV=3;
    mb.partitioning=SPLIT_NONE;
    if(c.getProb(MODE_CONTEXTS[cnt[CNT_ZERO]!*4]!)){
      mb.mode=VP8_MVMODE_MV;
      // If we have three distinct MVs, merge first and last if they're the same
      if(cnt[CNT_SPLITMV]&&nearMv[1]===nearMv[3])cnt[CNT_NEAREST]!++;
      // Swap near and nearest if necessary
      if(cnt[CNT_NEAR]!>cnt[CNT_NEAREST]!){
        const t=cnt[CNT_NEAREST]!;cnt[CNT_NEAREST]=cnt[CNT_NEAR]!;cnt[CNT_NEAR]=t;
        const m=nearMv[CNT_NEAREST]!;nearMv[CNT_NEAREST]=nearMv[CNT_NEAR]!;nearMv[CNT_NEAR]=m;
      }
      if(c.getProb(MODE_CONTEXTS[cnt[CNT_NEAREST]!*4+1]!)){
        if(c.getProb(MODE_CONTEXTS[cnt[CNT_NEAR]!*4+2]!)){
          // Choose the best mv out of 0,0 and the nearest mv
          this.clampMv(nearMv[CNT_ZERO+(cnt[CNT_NEAREST]!>=cnt[CNT_ZERO]!?1:0)]!,mb);
          cnt[CNT_SPLITMV]=((edges[1].mode===VP8_MVMODE_SPLIT?1:0)+(edges[0].mode===VP8_MVMODE_SPLIT?1:0))*2+(edges[2].mode===VP8_MVMODE_SPLIT?1:0);
          if(c.getProb(MODE_CONTEXTS[cnt[CNT_SPLITMV]!*4+3]!)){
            mb.mode=VP8_MVMODE_SPLIT;
            const last=this.decodeSplitMvs(c,index)-1;
            mb.mvX=mb.bmv[2*last]!;mb.mvY=mb.bmv[2*last+1]!;
          }else{
            mb.mvY=wrap16(mb.mvY+this.readMvComponent(c,0));
            mb.mvX=wrap16(mb.mvX+this.readMvComponent(c,19));
            mb.bmv[0]=mb.mvX;mb.bmv[1]=mb.mvY;
          }
        }else{this.clampMv(nearMv[CNT_NEAR]!,mb);mb.bmv[0]=mb.mvX;mb.bmv[1]=mb.mvY;}
      }else{this.clampMv(nearMv[CNT_NEAREST]!,mb);mb.bmv[0]=mb.mvX;mb.bmv[1]=mb.mvY;}
    }else{
      mb.mode=VP8_MVMODE_ZERO;
      mb.mvX=0;mb.mvY=0;mb.bmv[0]=0;mb.bmv[1]=0;
    }
  }

  private decodeIntra4x4Modes(c:Vp8RangeCoder,mb:Macroblock,mbX:number,keyframe:boolean):void{
    const modes=mb.intra4x4;
    if(keyframe){
      const top=this.intra4x4PredModeTop,left=this.intra4x4PredModeLeft,t=4*mbX;
      for(let y=0;y<4;y++)for(let x=0;x<4;x++){
        const mode=c.getTree(PRED4X4_TREE,PRED4X4_PROB_INTRA,(top[t+x]!*10+left[y]!)*9);
        modes[y*4+x]=mode;left[y]=mode;top[t+x]=mode;
      }
    }else for(let i=0;i<16;i++)modes[i]=c.getTree(PRED4X4_TREE,PRED4X4_PROB_INTER);
  }

  /** decode_mb_mode for VP8: segment id, skip flag, intra modes or the reference and motion vectors. */
  private decodeMbMode(index:number,mbX:number,segMap:Uint8Array,mbXY:number,refMap:Uint8Array|null):void{
    const c=this.c,mb=this.macroblocks[index]!,p=this.prob[0];
    if(this.segmentation.updateMap){
      const bit=c.getProb(p.segmentid[0]!);
      segMap[mbXY]=c.getProb(p.segmentid[1+bit]!)+2*bit;
    }else if(this.segmentation.enabled)segMap[mbXY]=refMap?refMap[mbXY]!:segMap[mbXY]!;
    mb.segment=segMap[mbXY]!;
    mb.skip=this.mbskipEnabled?c.getProb(p.mbskip):0;
    if(this.keyframe){
      mb.mode=c.getTree(PRED16X16_TREE_INTRA,PRED16X16_PROB_INTRA);
      if(mb.mode===MODE_I4x4)this.decodeIntra4x4Modes(c,mb,mbX,true);
      else{
        const mode=PRED4X4_MODE_OF_16[mb.mode]!;
        this.intra4x4PredModeTop.fill(mode,4*mbX,4*mbX+4);
        this.intra4x4PredModeLeft.fill(mode);
      }
      mb.chromaPredMode=c.getTree(PRED8X8C_TREE,PRED8X8C_PROB_INTRA);
      mb.refFrame=FRAME_CURRENT;
    }else if(c.getProb(p.intra)){
      // inter MB, 16.2
      if(c.getProb(p.last))mb.refFrame=c.getProb(p.golden)?FRAME_ALTREF:FRAME_GOLDEN;
      else mb.refFrame=FRAME_PREVIOUS;
      this.refCount[mb.refFrame-1]!++;
      this.decodeMvs(index);
    }else{
      // intra MB, 16.1
      mb.mode=c.getTree(PRED16X16_TREE_INTER,p.pred16x16);
      if(mb.mode===MODE_I4x4)this.decodeIntra4x4Modes(c,mb,mbX,false);
      mb.chromaPredMode=c.getTree(PRED8X8C_TREE,p.pred8x8c);
      mb.refFrame=FRAME_CURRENT;
      mb.partitioning=SPLIT_NONE;
      mb.bmv[0]=0;mb.bmv[1]=0;
    }
  }

  // ---- coefficients ----

  /** decode_block_coeffs_internal (VP8, zigzag scan); returns the index after the last decoded coefficient. */
  private decodeBlockCoeffsInternal(c:Vp8RangeCoder,block:Int16Array,b:number,type:number,i:number,tp:number,qmul:Int16Array):number{
    const probs=this.prob[0].token,base=type*TOKEN_STRIDE_TYPE;
    let skipEob=true;
    do{
      if(!skipEob&&!c.getProb(probs[tp]!))break; // DCT_EOB
      skipEob=false;
      if(!c.getProb(probs[tp+1]!)){ // DCT_0
        if(++i===16)break; // invalid input; blocks should end with EOB
        tp=base+i*TOKEN_STRIDE_I;
        skipEob=true;
        continue;
      }
      let coeff:number;
      if(!c.getProb(probs[tp+2]!)){ // DCT_1
        coeff=1;
        tp=base+(i+1)*TOKEN_STRIDE_I+11;
      }else{
        if(!c.getProb(probs[tp+3]!)){ // DCT 2,3,4
          coeff=c.getProb(probs[tp+4]!);
          if(coeff)coeff+=c.getProb(probs[tp+5]!);
          coeff+=2;
        }else if(!c.getProb(probs[tp+6]!)){
          if(!c.getProb(probs[tp+7]!))coeff=5+c.getProb(DCT_CAT1_PROB[0]!); // DCT_CAT1
          else{coeff=7;coeff+=c.getProb(DCT_CAT2_PROB[0]!)<<1;coeff+=c.getProb(DCT_CAT2_PROB[1]!);} // DCT_CAT2
        }else{ // DCT_CAT3 and up
          const a=c.getProb(probs[tp+8]!),bb=c.getProb(probs[tp+9+a]!),cat=(a<<1)+bb;
          coeff=3+(8<<cat);
          // vp8_rac_get_coeff (DCTextra)
          const prob=DCT_CAT_PROB[cat]!;let v=0,k=0;
          do{v=(v<<1)+c.getProb(prob[k++]!);}while(prob[k]);
          coeff+=v;
        }
        tp=base+(i+1)*TOKEN_STRIDE_I+22;
      }
      block[b+ZIGZAG[i]!]=(c.get()?-coeff:coeff)*qmul[i?1:0]!;
      i++;
    }while(skipEob||i<16);
    return i;
  }

  private decodeBlockCoeffs(c:Vp8RangeCoder,block:Int16Array,b:number,type:number,i:number,zeroNhood:number,qmul:Int16Array):number{
    const tp=type*TOKEN_STRIDE_TYPE+i*TOKEN_STRIDE_I+zeroNhood*11;
    if(!c.getProb(this.prob[0].token[tp]!))return 0; // DCT_EOB
    return this.decodeBlockCoeffsInternal(c,block,b,type,i,tp,qmul);
  }

  private decodeMbCoeffs(c:Vp8RangeCoder,mb:Macroblock,t:number,tNnz:Uint8Array,lNnz:Uint8Array):void{
    let lumaStart=0,lumaCtx=3,nnzTotal=0,blockDc=0;
    const q=this.qmat[mb.segment]!,block=this.block,cache=this.nnzCache;
    if(mb.mode!==MODE_I4x4&&mb.mode!==VP8_MVMODE_SPLIT){
      const nnzPred=tNnz[t+8]!+lNnz[8]!;
      // decode DC values and do hadamard
      const nnz=this.decodeBlockCoeffs(c,this.blockDc,0,1,0,nnzPred,q.lumaDc);
      lNnz[8]=tNnz[t+8]=nnz?1:0;
      if(nnz){
        nnzTotal+=nnz;blockDc=1;
        if(nnz===1)lumaDcWhtDc(block,this.blockDc);
        else this.lumaDcWht(block,this.blockDc);
      }
      lumaStart=1;lumaCtx=0;
    }
    // luma blocks
    for(let y=0;y<4;y++)for(let x=0;x<4;x++){
      const nnzPred=lNnz[y]!+tNnz[t+x]!;
      const nnz=this.decodeBlockCoeffs(c,block,(y*4+x)*16,lumaCtx,lumaStart,nnzPred,q.luma);
      // nnz+block_dc may be one more than the actual last index, but we don't care
      cache[y*4+x]=nnz+blockDc;
      tNnz[t+x]=lNnz[y]=nnz?1:0;
      nnzTotal+=nnz;
    }
    // chroma blocks
    for(let i=4;i<6;i++)for(let y=0;y<2;y++)for(let x=0;x<2;x++){
      const nnzPred=lNnz[i+2*y]!+tNnz[t+i+2*x]!;
      const nnz=this.decodeBlockCoeffs(c,block,(i*4+(y<<1)+x)*16,2,0,nnzPred,q.chroma);
      cache[i*4+(y<<1)+x]=nnz;
      tNnz[t+i+2*x]=lNnz[i+2*y]=nnz?1:0;
      nnzTotal+=nnz;
    }
    // if there were no coded coeffs despite the macroblock not being marked skip,
    // we MUST not do the inner loop filter and should not do IDCT
    if(!nnzTotal)mb.skip=1;
  }

  // ---- reconstruction ----

  /** xchg_mb_border: swaps (xchg) or restores the unfiltered top border around intra prediction. */
  private xchgMbBorder(cur:Vp8Picture,dy:number,du:number,dv:number,mbX:number,mbY:number,xchg:boolean):void{
    const tb=this.topBorder,t=(mbX+1)*32,tm1=t-32,Y=cur.y,U=cur.u,V=cur.v;
    const sy=dy-cur.stride,su=du-cur.uvStride,sv=dv-cur.uvStride;
    const x8=(a:number,plane:Uint8Array,b:number,swap:boolean)=>{
      for(let i=0;i<8;i++){const frame=plane[b+i]!;plane[b+i]=tb[a+i]!;if(swap)tb[a+i]=frame;}
    };
    x8(tm1+8,Y,sy-8,xchg);
    x8(t,Y,sy,xchg);
    x8(t+8,Y,sy+8,true);
    if(mbX<this.mbWidth-1)x8(t+32,Y,sy+16,true);
    // only copy chroma for normal loop filter or to initialize the top row to 127
    if(!this.filter.simple||!mbY){
      x8(tm1+16,U,su-8,xchg);
      x8(tm1+24,V,sv-8,xchg);
      x8(t+16,U,su,true);
      x8(t+24,V,sv,true);
    }
  }

  /** backup_mb_border: the unfiltered bottom rows kept for the next row's intra prediction. */
  private backupMbBorder(cur:Vp8Picture,dy:number,du:number,dv:number,mbX:number):void{
    const tb=this.topBorder,t=(mbX+1)*32;
    tb.set(cur.y.subarray(dy+15*cur.stride,dy+15*cur.stride+16),t);
    if(!this.filter.simple){
      tb.set(cur.u.subarray(du+7*cur.uvStride,du+7*cur.uvStride+8),t+16);
      tb.set(cur.v.subarray(dv+7*cur.uvStride,dv+7*cur.uvStride+8),t+24);
    }
  }

  private static checkIntraPred8x8Mode(mode:number,mbX:number,mbY:number):number{
    switch(mode){
      case DC_PRED8x8:return !mbX?(mbY?TOP_DC_PRED8x8:DC_128_PRED8x8):(mbY?mode:LEFT_DC_PRED8x8);
      case VERT_PRED8x8:return !mbY?DC_127_PRED8x8:mode;
      case HOR_PRED8x8:return !mbX?DC_129_PRED8x8:mode;
      case PLANE_PRED8x8:return !mbX?(mbY?VERT_PRED8x8:DC_129_PRED8x8):(mbY?mode:HOR_PRED8x8);
    }
    return mode;
  }

  /** check_intra_pred4x4_mode_emuedge; `copy` selects the edge-emulating copy buffer. */
  private static checkIntraPred4x4Mode(mode:number,mbX:number,mbY:number):[number,boolean]{
    switch(mode){
      case VERT_PRED:
        if(!mbX&&mbY)return [mode,true];
        return [!mbY?DC_127_PRED:mode,false];
      case DIAG_DOWN_LEFT_PRED:case VERT_LEFT_PRED:
        return [!mbY?DC_127_PRED:mode,false];
      case HOR_PRED:
        if(!mbY)return [mode,true];
        return [!mbX?DC_129_PRED:mode,false];
      case HOR_UP_PRED:
        return [!mbX?DC_129_PRED:mode,false];
      case TM_VP8_PRED:
        return [!mbX?(mbY?VERT_VP8_PRED:DC_129_PRED):(mbY?mode:HOR_VP8_PRED),false];
      case DC_PRED:case DIAG_DOWN_RIGHT_PRED:case VERT_RIGHT_PRED:case HOR_DOWN_PRED:
        return [mode,!mbY||!mbX];
    }
    return [mode,false];
  }

  private intraPredict(cur:Vp8Picture,dy:number,du:number,dv:number,mb:Macroblock,mbX:number,mbY:number):void{
    const ls=cur.stride,Y=cur.y;
    if(mbY&&this.deblockFilter)this.xchgMbBorder(cur,dy,du,dv,mbX,mbY,true);
    if(mb.mode<MODE_I4x4){
      predBlock(Vp8Decoder.checkIntraPred8x8Mode(mb.mode,mbX,mbY),16,Y,dy,ls);
    }else{
      const lo=127,hi=129,copyDst=this.copyDst,cache=this.nnzCache,block=this.block;
      this.trTop.fill(lo);
      // all blocks on the right edge of the macroblock use bottom edge the top macroblock for their topright edge
      let trRightArr:Uint8Array=Y,trRight=dy-ls+16;
      // if we're on the right edge of the frame, said edge is extended from the top macroblock
      if(mbY&&mbX===this.mbWidth-1){this.trBuf.fill(Y[trRight-1]!);trRightArr=this.trBuf;trRight=0;}
      if(mb.skip)cache.fill(0,0,16);
      let ptr=dy;
      for(let y=0;y<4;y++){
        for(let x=0;x<4;x++){
          let trArr:Uint8Array,tr:number;
          if((y===0||x===3)&&mbY===0){trArr=this.trTop;tr=0;}
          else if(x===3){trArr=trRightArr;tr=trRight;}
          else{trArr=Y;tr=ptr+4*x+4-ls;}
          const [mode,copy]=Vp8Decoder.checkIntraPred4x4Mode(mb.intra4x4[y*4+x]!,mbX+x,mbY+y);
          let dst:Uint8Array=Y,d=ptr+4*x,linesize=ls;
          if(copy){
            dst=copyDst;d=12;linesize=8;
            if(!(mbY+y)){copyDst[3]=lo;copyDst.fill(lo,4,8);}
            else{
              for(let i=0;i<4;i++)copyDst[4+i]=Y[ptr+4*x-ls+i]!;
              copyDst[3]=!(mbX+x)?hi:Y[ptr+4*x-ls-1]!;
            }
            if(!(mbX+x)){copyDst[11]=copyDst[19]=copyDst[27]=copyDst[35]=hi;}
            else{
              copyDst[11]=Y[ptr+4*x-1]!;copyDst[19]=Y[ptr+4*x+ls-1]!;copyDst[27]=Y[ptr+4*x+2*ls-1]!;copyDst[35]=Y[ptr+4*x+3*ls-1]!;
            }
          }
          pred4x4(mode,dst,d,trArr,tr,linesize);
          if(copy)for(let r=0;r<4;r++)for(let i=0;i<4;i++)Y[ptr+4*x+r*ls+i]=copyDst[12+8*r+i]!;
          const nnz=cache[y*4+x]!;
          if(nnz){
            if(nnz===1)idctDcAdd(Y,ptr+4*x,block,(y*4+x)*16,ls);
            else this.idctAdd(Y,ptr+4*x,block,(y*4+x)*16,ls);
          }
        }
        ptr+=4*ls;
      }
    }
    const mode=Vp8Decoder.checkIntraPred8x8Mode(mb.chromaPredMode,mbX,mbY);
    predBlock(mode,8,cur.u,du,cur.uvStride);
    predBlock(mode,8,cur.v,dv,cur.uvStride);
    if(mbY&&this.deblockFilter)this.xchgMbBorder(cur,dy,du,dv,mbX,mbY,false);
  }

  /** vp8_mc_luma: one luma block (tab 0/1/2 = 16/8/4 wide) from the reference with edge emulation. */
  private mcLuma(cur:Vp8Picture,dst:number,ref:Vp8Picture,mvX:number,mvY:number,xOff:number,yOff:number,blockW:number,blockH:number,width:number,height:number,tab:number):void{
    const ls=cur.stride,size=MC_SIZE[tab]!;
    if(mvX||mvY){
      const mx=(mvX*2)&7,mxIdx=SUBPEL_IDX[0][mx]!,my=(mvY*2)&7,myIdx=SUBPEL_IDX[0][my]!;
      xOff+=mvX>>2;yOff+=mvY>>2;
      let src:Uint8Array=ref.y,s=ref.yOrigin+yOff*ls+xOff,srcStride=ls;
      if(xOff<mxIdx||xOff>=width-blockW-SUBPEL_IDX[2][mx]!||yOff<myIdx||yOff>=height-blockH-SUBPEL_IDX[2][my]!){
        emulatedEdgeMc(this.edgeEmu,EDGE_EMU_LINESIZE,ref.y,ref.yOrigin,ls,blockW+SUBPEL_IDX[1][mx]!,blockH+SUBPEL_IDX[1][my]!,xOff-mxIdx,yOff-myIdx,width,height);
        src=this.edgeEmu;s=mxIdx+EDGE_EMU_LINESIZE*myIdx;srcStride=EDGE_EMU_LINESIZE;
      }
      mcPut(this.bilinear,size,myIdx,mxIdx,cur.y,dst,ls,src,s,srcStride,blockH,mx,my);
    }else mcPut(this.bilinear,size,0,0,cur.y,dst,ls,ref.y,ref.yOrigin+yOff*ls+xOff,ls,blockH,0,0);
  }

  /** vp8_mc_chroma: the U and V blocks for one (chroma) motion vector. */
  private mcChroma(cur:Vp8Picture,dst:number,ref:Vp8Picture,mvX:number,mvY:number,xOff:number,yOff:number,blockW:number,blockH:number,width:number,height:number,tab:number):void{
    const ls=cur.uvStride,size=MC_SIZE[tab]!;
    if(mvX||mvY){
      const mx=mvX&7,mxIdx=SUBPEL_IDX[0][mx]!,my=mvY&7,myIdx=SUBPEL_IDX[0][my]!;
      xOff+=mvX>>3;yOff+=mvY>>3;
      const s=ref.uvOrigin+yOff*ls+xOff;
      if(xOff<mxIdx||xOff>=width-blockW-SUBPEL_IDX[2][mx]!||yOff<myIdx||yOff>=height-blockH-SUBPEL_IDX[2][my]!){
        for(const [plane,out] of [[ref.u,cur.u],[ref.v,cur.v]] as const){
          emulatedEdgeMc(this.edgeEmu,EDGE_EMU_LINESIZE,plane,ref.uvOrigin,ls,blockW+SUBPEL_IDX[1][mx]!,blockH+SUBPEL_IDX[1][my]!,xOff-mxIdx,yOff-myIdx,width,height);
          mcPut(this.bilinear,size,myIdx,mxIdx,out,dst,ls,this.edgeEmu,mxIdx+EDGE_EMU_LINESIZE*myIdx,EDGE_EMU_LINESIZE,blockH,mx,my);
        }
      }else{
        mcPut(this.bilinear,size,myIdx,mxIdx,cur.u,dst,ls,ref.u,s,ls,blockH,mx,my);
        mcPut(this.bilinear,size,myIdx,mxIdx,cur.v,dst,ls,ref.v,s,ls,blockH,mx,my);
      }
    }else{
      const s=ref.uvOrigin+yOff*ls+xOff;
      mcPut(this.bilinear,size,0,0,cur.u,dst,ls,ref.u,s,ls,blockH,0,0);
      mcPut(this.bilinear,size,0,0,cur.v,dst,ls,ref.v,s,ls,blockH,0,0);
    }
  }

  /** vp8_mc_part: a luma partition and its chroma (full-pixel chroma vectors in profile 3). */
  private mcPart(cur:Vp8Picture,dy:number,duv:number,ref:Vp8Picture,xOff:number,yOff:number,bxOff:number,byOff:number,blockW:number,blockH:number,width:number,height:number,mvX:number,mvY:number):void{
    this.mcLuma(cur,dy+byOff*cur.stride+bxOff,ref,mvX,mvY,xOff+bxOff,yOff+byOff,blockW,blockH,width,height,blockW===8?1:0);
    let uvX=mvX,uvY=mvY;
    if(this.profile===3){uvX&=~7;uvY&=~7;}
    xOff>>=1;yOff>>=1;bxOff>>=1;byOff>>=1;width>>=1;height>>=1;blockW>>=1;blockH>>=1;
    this.mcChroma(cur,duv+byOff*cur.uvStride+bxOff,ref,uvX,uvY,xOff+bxOff,yOff+byOff,blockW,blockH,width,height,1+(blockW===4?1:0));
  }

  /** inter_predict (chapter 18). */
  private interPredict(cur:Vp8Picture,dy:number,duv:number,mb:Macroblock,mbX:number,mbY:number):void{
    let xOff=mbX<<4,yOff=mbY<<4,width=16*this.mbWidth,height=16*this.mbHeight;
    const ref=this.framep[mb.refFrame]!,bmv=mb.bmv;
    switch(mb.partitioning){
      case SPLIT_NONE:
        this.mcPart(cur,dy,duv,ref,xOff,yOff,0,0,16,16,width,height,mb.mvX,mb.mvY);
        break;
      case SPLIT_4x4:{
        for(let y=0;y<4;y++)for(let x=0;x<4;x++)
          this.mcLuma(cur,dy+4*y*cur.stride+x*4,ref,bmv[2*(4*y+x)]!,bmv[2*(4*y+x)+1]!,4*x+xOff,4*y+yOff,4,4,width,height,2);
        xOff>>=1;yOff>>=1;width>>=1;height>>=1;
        for(let y=0;y<2;y++)for(let x=0;x<2;x++){
          const a=2*(2*y*4+2*x),b=2*(2*y*4+2*x+1),c=2*((2*y+1)*4+2*x),d=2*((2*y+1)*4+2*x+1);
          let uvX=wrap16(bmv[a]!+bmv[b]!+bmv[c]!+bmv[d]!),uvY=wrap16(bmv[a+1]!+bmv[b+1]!+bmv[c+1]!+bmv[d+1]!);
          uvX=wrap16((uvX+2+(uvX<0?-1:0))>>2);
          uvY=wrap16((uvY+2+(uvY<0?-1:0))>>2);
          if(this.profile===3){uvX&=~7;uvY&=~7;}
          this.mcChroma(cur,duv+4*y*cur.uvStride+x*4,ref,uvX,uvY,4*x+xOff,4*y+yOff,4,4,width,height,2);
        }
        break;
      }
      case SPLIT_16x8:
        this.mcPart(cur,dy,duv,ref,xOff,yOff,0,0,16,8,width,height,bmv[0]!,bmv[1]!);
        this.mcPart(cur,dy,duv,ref,xOff,yOff,0,8,16,8,width,height,bmv[2]!,bmv[3]!);
        break;
      case 1: // VP8_SPLITMVMODE_8x16
        this.mcPart(cur,dy,duv,ref,xOff,yOff,0,0,8,16,width,height,bmv[0]!,bmv[1]!);
        this.mcPart(cur,dy,duv,ref,xOff,yOff,8,0,8,16,width,height,bmv[2]!,bmv[3]!);
        break;
      case SPLIT_8x8:
        this.mcPart(cur,dy,duv,ref,xOff,yOff,0,0,8,8,width,height,bmv[0]!,bmv[1]!);
        this.mcPart(cur,dy,duv,ref,xOff,yOff,8,0,8,8,width,height,bmv[2]!,bmv[3]!);
        this.mcPart(cur,dy,duv,ref,xOff,yOff,0,8,8,8,width,height,bmv[4]!,bmv[5]!);
        this.mcPart(cur,dy,duv,ref,xOff,yOff,8,8,8,8,width,height,bmv[6]!,bmv[7]!);
        break;
    }
  }

  /** idct_mb for macroblocks without 4x4 intra prediction (dc_add4y/dc_add4uv are four dc_add calls). */
  private idctMb(cur:Vp8Picture,dy:number,du:number,dv:number,mb:Macroblock):void{
    const cache=this.nnzCache,block=this.block;
    if(mb.mode!==MODE_I4x4){
      for(let y=0;y<4;y++)for(let x=0;x<4;x++){
        const nnz=cache[y*4+x]!,at=dy+4*y*cur.stride+4*x;
        if(nnz===1)idctDcAdd(cur.y,at,block,(y*4+x)*16,cur.stride);
        else if(nnz>1)this.idctAdd(cur.y,at,block,(y*4+x)*16,cur.stride);
      }
    }
    for(let ch=0;ch<2;ch++){
      const plane=ch?cur.v:cur.u,base=ch?dv:du;
      for(let y=0;y<2;y++)for(let x=0;x<2;x++){
        const k=(4+ch)*4+(y<<1)+x,nnz=cache[k]!,at=base+4*y*cur.uvStride+4*x;
        if(nnz===1)idctDcAdd(plane,at,block,k*16,cur.uvStride);
        else if(nnz>1)this.idctAdd(plane,at,block,k*16,cur.uvStride);
      }
    }
  }

  private filterLevelForMb(mb:Macroblock,mbX:number):void{
    let filterLevel:number;
    if(this.segmentation.enabled){
      filterLevel=this.segmentation.filterLevel[mb.segment]!;
      if(!this.segmentation.absoluteVals)filterLevel+=this.filter.level;
    }else filterLevel=this.filter.level;
    if(this.lfDelta.enabled){
      filterLevel+=this.lfDelta.ref[mb.refFrame]!;
      filterLevel+=this.lfDelta.mode[mb.mode]!;
    }
    filterLevel=clipUintp2(filterLevel,6);
    let interiorLimit=filterLevel;
    if(this.filter.sharpness){
      interiorLimit>>=(this.filter.sharpness+3)>>2;
      interiorLimit=Math.min(interiorLimit,9-this.filter.sharpness);
    }
    interiorLimit=Math.max(interiorLimit,1);
    const fs=this.filterStrength;
    fs.level[mbX]=filterLevel;fs.inner[mbX]=interiorLimit;
    fs.innerFilter[mbX]=!mb.skip||mb.mode===MODE_I4x4||mb.mode===VP8_MVMODE_SPLIT?1:0;
  }

  private filterMb(cur:Vp8Picture,dy:number,du:number,dv:number,mbX:number,mbY:number):void{
    const fs=this.filterStrength,filterLevel=fs.level[mbX]!,innerLimit=fs.inner[mbX]!,innerFilter=fs.innerFilter[mbX]!;
    if(!filterLevel)return;
    const ls=cur.stride,uvls=cur.uvStride,Y=cur.y,U=cur.u,V=cur.v;
    const bedgeLim=filterLevel*2+innerLimit,mbedgeLim=bedgeLim+4;
    const hevThresh=HEV_THRESH_LUT[this.keyframe?1:0][filterLevel]!;
    if(mbX){
      loopFilter(Y,dy,16,ls,1,mbedgeLim,innerLimit,hevThresh,false);
      loopFilter(U,du,8,uvls,1,mbedgeLim,innerLimit,hevThresh,false);
      loopFilter(V,dv,8,uvls,1,mbedgeLim,innerLimit,hevThresh,false);
    }
    if(innerFilter){
      loopFilter(Y,dy+4,16,ls,1,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(Y,dy+8,16,ls,1,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(Y,dy+12,16,ls,1,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(U,du+4,8,uvls,1,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(V,dv+4,8,uvls,1,bedgeLim,innerLimit,hevThresh,true);
    }
    if(mbY){
      loopFilter(Y,dy,16,1,ls,mbedgeLim,innerLimit,hevThresh,false);
      loopFilter(U,du,8,1,uvls,mbedgeLim,innerLimit,hevThresh,false);
      loopFilter(V,dv,8,1,uvls,mbedgeLim,innerLimit,hevThresh,false);
    }
    if(innerFilter){
      loopFilter(Y,dy+4*ls,16,1,ls,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(Y,dy+8*ls,16,1,ls,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(Y,dy+12*ls,16,1,ls,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(U,du+4*uvls,8,1,uvls,bedgeLim,innerLimit,hevThresh,true);
      loopFilter(V,dv+4*uvls,8,1,uvls,bedgeLim,innerLimit,hevThresh,true);
    }
  }

  private filterMbSimple(cur:Vp8Picture,dy:number,mbX:number,mbY:number):void{
    const fs=this.filterStrength,filterLevel=fs.level[mbX]!,innerLimit=fs.inner[mbX]!,innerFilter=fs.innerFilter[mbX]!;
    if(!filterLevel)return;
    const ls=cur.stride,Y=cur.y,bedgeLim=2*filterLevel+innerLimit,mbedgeLim=bedgeLim+4;
    if(mbX)loopFilterSimple(Y,dy,ls,1,mbedgeLim);
    if(innerFilter){loopFilterSimple(Y,dy+4,ls,1,bedgeLim);loopFilterSimple(Y,dy+8,ls,1,bedgeLim);loopFilterSimple(Y,dy+12,ls,1,bedgeLim);}
    if(mbY)loopFilterSimple(Y,dy,1,ls,mbedgeLim);
    if(innerFilter){loopFilterSimple(Y,dy+4*ls,1,ls,bedgeLim);loopFilterSimple(Y,dy+8*ls,1,ls,bedgeLim);loopFilterSimple(Y,dy+12*ls,1,ls,bedgeLim);}
  }

  // ---- rows and frames ----

  private decodeMbRowNoFilter(cur:Vp8Picture,prev:Vp8Picture|null,mbY:number):void{
    const coeffC=this.coeffPartitions[mbY&(this.numCoeffPartitions-1)]!;
    let dy=cur.yOrigin+16*mbY*cur.stride,du=cur.uvOrigin+8*mbY*cur.uvStride,dv=du;
    if(this.c.isEnd())throw new Vp8DecodeError('VP8 first partition ended before the macroblock data','partial');
    let index=1+(this.mbHeight-mbY-1)*2;
    this.macroblocks[index-1]!.reset(); // zero left macroblock
    this.intra4x4PredModeLeft.fill(DC_PRED);
    this.leftNnz.fill(0);
    this.mvBounds.minX=-MARGIN;
    this.mvBounds.maxX=((this.mbWidth-1)<<6)+MARGIN;
    let mbXY=mbY*this.mbWidth;
    for(let mbX=0;mbX<this.mbWidth;mbX++,mbXY++,index++){
      if(this.c.isEnd())throw new Vp8DecodeError('VP8 first partition ended before the macroblock data','partial');
      const mb=this.macroblocks[index]!;
      this.decodeMbMode(index,mbX,cur.segMap,mbXY,prev?prev.segMap:null);
      if(!mb.skip){
        if(coeffC.isEnd())throw new Vp8DecodeError('VP8 coefficient partition ended before the macroblock data','partial');
        this.decodeMbCoeffs(coeffC,mb,mbX*9,this.topNnz,this.leftNnz);
      }
      if(mb.mode<=MODE_I4x4)this.intraPredict(cur,dy,du,dv,mb,mbX,mbY);
      else this.interPredict(cur,dy,du,mb,mbX,mbY);
      if(!mb.skip)this.idctMb(cur,dy,du,dv,mb);
      else{
        this.leftNnz.fill(0,0,8);
        this.topNnz.fill(0,mbX*9,mbX*9+8);
        // Reset DC block predictors if they would exist if the mb had coefficients
        if(mb.mode!==MODE_I4x4&&mb.mode!==VP8_MVMODE_SPLIT){this.leftNnz[8]=0;this.topNnz[mbX*9+8]=0;}
      }
      if(this.deblockFilter)this.filterLevelForMb(mb,mbX);
      dy+=16;du+=8;dv+=8;
      this.mvBounds.minX-=64;
      this.mvBounds.maxX-=64;
    }
  }

  private filterMbRow(cur:Vp8Picture,mbY:number):void{
    let dy=cur.yOrigin+16*mbY*cur.stride,du=cur.uvOrigin+8*mbY*cur.uvStride;
    for(let mbX=0;mbX<this.mbWidth;mbX++){
      this.backupMbBorder(cur,dy,du,du,mbX);
      if(this.filter.simple)this.filterMbSimple(cur,dy,mbX,mbY);
      else this.filterMb(cur,dy,du,du,mbX,mbY);
      dy+=16;du+=8;
    }
  }

  /**
   * vp78_decode_frame for one VP8 packet. `following` holds the bytes that follow the packet in memory when it is a view
   * into a larger buffer (the WebP decoder passes the VP8 chunk of its packet, then the later chunks and the packet
   * padding); only its first 64 bytes are used, and zeros stand in for the rest.
   */
  decode(packet:Uint8Array,following?:Uint8Array):Vp8DecodeResult{
    // AV_INPUT_BUFFER_PADDING_SIZE zero bytes follow the packet like avcodec's padded packets.
    const buffer=new Uint8Array(packet.length+64);buffer.set(packet);
    if(following)buffer.set(following.subarray(0,64),packet.length);
    this.decodeFrameHeader(buffer,packet.length);
    const prevFrame=this.framep[FRAME_CURRENT]??null;
    // skip_frame and skip_loop_filter keep their AVDISCARD_DEFAULT: every frame is decoded and filtered when its level is set.
    this.deblockFilter=this.filter.level!==0;
    // Given that arithmetic probabilities are updated every frame, it's quite likely that the values we have on a
    // random interframe are complete junk if we didn't start decode on a keyframe.
    if(!this.keyframe&&(!this.framep[FRAME_PREVIOUS]||!this.framep[FRAME_GOLDEN]||!this.framep[FRAME_ALTREF]))
      throw new Vp8DecodeError('Discarding interframe without a prior keyframe!');
    const curframe=new Vp8Picture(this.mbWidth,this.mbHeight);
    curframe.keyFrame=this.keyframe;
    this.framep[FRAME_CURRENT]=curframe;
    const next:(Vp8Picture|null)[]=[curframe,null,null,null];
    // check if golden and altref are swapped
    next[FRAME_ALTREF]=this.updateAltref!==FRAME_NONE?this.framep[this.updateAltref]!:this.framep[FRAME_ALTREF]!;
    next[FRAME_GOLDEN]=this.updateGolden!==FRAME_NONE?this.framep[this.updateGolden]!:this.framep[FRAME_GOLDEN]!;
    next[FRAME_PREVIOUS]=this.updateLast?curframe:this.framep[FRAME_PREVIOUS]!;
    this.topNnz.fill(0);
    // Zero macroblock structures for top/top-left prediction from outside the frame.
    for(let i=0;i<=this.mbWidth;i++)this.macroblocks[1+this.mbHeight*2-1+i]!.reset();
    if(this.keyframe)this.intra4x4PredModeTop.fill(DC_PRED);
    this.refCount.fill(0);
    this.refsUsed=[0,0,0];
    this.mvBounds.minY=-MARGIN;
    this.mvBounds.maxY=((this.mbHeight-1)<<6)+MARGIN;
    for(let mbY=0;mbY<this.mbHeight;mbY++){
      this.decodeMbRowNoFilter(curframe,prevFrame,mbY);
      if(this.deblockFilter)this.filterMbRow(curframe,mbY);
      this.mvBounds.minY-=64;
      this.mvBounds.maxY-=64;
    }
    this.refsUsed=[...this.refCount];
    this.framep=next;
    // if future frames don't use the updated probabilities, reset them to the values we saved
    if(!this.updateProbabilities)this.prob[0].copyFrom(this.prob[1]);
    const features={segmentation:!!this.segmentation.enabled,updateMap:!!this.segmentation.updateMap,simpleFilter:!!this.filter.simple,filterLevel:this.filter.level,
      sharpness:this.filter.sharpness,partitions:this.numCoeffPartitions,lfDelta:!!this.lfDelta.enabled,colorspace:this.colorspace,fullRange:!!this.fullrange,
      updateGolden:this.updateGolden,updateAltref:this.updateAltref,hscale:this.hscale,vscale:this.vscale,refsUsed:this.refsUsed};
    return {frame:this.invisible?null:this.output(curframe),keyFrame:this.keyframe,profile:this.profile,features};
  }

  /** The visible width x height picture as tight yuv420p planes. */
  private output(pic:Vp8Picture):Vp8Frame{
    const w=this.width,h=this.height,cw=(w+1)>>1,ch=(h+1)>>1;
    const y=new Uint8Array(w*h),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
    for(let r=0;r<h;r++)y.set(pic.y.subarray(pic.yOrigin+r*pic.stride,pic.yOrigin+r*pic.stride+w),r*w);
    for(let r=0;r<ch;r++){
      u.set(pic.u.subarray(pic.uvOrigin+r*pic.uvStride,pic.uvOrigin+r*pic.uvStride+cw),r*cw);
      v.set(pic.v.subarray(pic.uvOrigin+r*pic.uvStride,pic.uvOrigin+r*pic.uvStride+cw),r*cw);
    }
    return {width:w,height:h,keyFrame:pic.keyFrame,planes:[y,u,v]};
  }
}
