// SPDX-License-Identifier: LGPL-2.1-or-later
// DV video encoder (dvvideo) for the SD 4:2:0 and 4:2:2 profiles, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/dvenc.c (dvvideo_encode_init's profile choice, dv_guess_dct_mode,
// dv_set_class_number_sd with the quant_deadzone test, dv_init_enc_block, dv_guess_qnos, dv_encode_ac with the three
// spill passes, dv_encode_video_segment, dv_write_pack/dv_write_dif_id/dv_write_ssyb_id/dv_format_frame), the
// non-CONFIG_SMALL dv_vlc_map of libavcodec/dv_tablegen.h, ff_fdct248_islow_8 of libavcodec/jfdctint_template.c, the
// vsad_intra8 interlaced-DCT compare of libavcodec/me_cmp.c and the 8-bit get_pixels of libavcodec/pixblockdsp.c, over the
// profiles and work chunks of ./profile.ts. Each video segment is encoded independently, so the slice and frame threads of
// the reference do not change the packets. The 4:1:1 profiles and DVCPRO HD are refused by the caller. See ../../NOTICE-DV.
import {zigzagDirect} from '../mjpeg-tables.js';
import {fdctNeon,jpegFdctIslow8} from '../mjpeg-fdct.js';
import {DV_QUANT_OFFSET,DV_QUANT_SHIFTS,DV_VLC_LEN,DV_VLC_LEVEL,DV_VLC_RUN,DV_ZIGZAG248_DIRECT,NB_DV_VLC} from './tables.js';
import {DV_PROFILES,dvMbXY,dvProfileIsHd,dvWorkChunks,dvWorkPoolSize} from './profile.js';
import type {DvPixelFormat,DvProfile,DvRational,DvWorkChunk} from './profile.js';

/** A request the encoder refuses (dvvideo_encode_init failures and the profiles this port does not implement). */
export class DvEncodeError extends Error {
 constructor(readonly code:'invalid-arguments'|'unsupported',message:string){super(message);this.name='DvEncodeError';}
}

/** The forward DCT fdctdsp installs for fdct[0]: ff_fdct_neon (-dct auto/neon on darwin-arm64) or ff_jpeg_fdct_islow_8. */
export type DvFdct='neon'|'islow';
export interface DvEncoderOptions {
 readonly width:number;
 readonly height:number;
 readonly pixelFormat:string;
 /** avctx->time_base (1/frame rate for a constant-rate input). */
 readonly timeBase:DvRational;
 readonly fdct:DvFdct;
 /** AV_CODEC_FLAG_INTERLACED_DCT (-flags +ildct), with the default FF_CMP_VSAD ildct_cmp. */
 readonly interlacedDct?:boolean;
 /** The quant_deadzone AVOption (0..1024, default 7). */
 readonly quantDeadzone?:number;
 /** avctx->sample_aspect_ratio (0/1 when unknown). */
 readonly sampleAspectRatio?:DvRational;
}
export interface DvEncoderFrame {
 /** Y, U, V planes. */
 readonly planes:readonly [Uint8Array,Uint8Array,Uint8Array];
 readonly linesizes:readonly [number,number,number];
 /** AV_FRAME_FLAG_TOP_FIELD_FIRST. */
 readonly topFieldFirst?:boolean;
}

/** av_dv_codec_profile2: the first profile of this size and format whose time base divides into a unit ratio, else the first of this size and format. */
export function dvCodecProfile(width:number,height:number,pixelFormat:string,frameRate:DvRational):DvProfile|null{
 let found:DvProfile|null=null;
 const invalidRate=frameRate.num===0||frameRate.den===0;
 for(const profile of DV_PROFILES){
  if(height!==profile.height||pixelFormat!==profile.pixelFormat||width!==profile.width)continue;
  if(invalidRate||divNum(profile.timeBase,frameRate)===1)return profile;
  found??=profile;
 }
 return found;
}
const gcd=(a:number,b:number):number=>{a=Math.abs(a);b=Math.abs(b);while(b){[a,b]=[b,a%b];}return a;};
/** av_div_q(a, b).num after av_reduce. */
function divNum(a:DvRational,b:DvRational):number{
 const num=a.num*b.den,den=a.den*b.num,g=gcd(num,den)||1;
 return (den<0?-num:num)/g;
}

// dv_tablegen.h without CONFIG_SMALL: DV_VLC_MAP_RUN_SIZE 64, DV_VLC_MAP_LEV_SIZE 512.
const MAP_RUNS=64,MAP_LEVELS=512;
let vlcMap:{readonly vlc:Uint32Array;readonly size:Uint8Array}|null=null;
/** dv_vlc_map_tableinit: [run * 512 + level] -> code and size (levels 257..511 are the sign-mirrored codes). */
export function dvVlcMap():{readonly vlc:Uint32Array;readonly size:Uint8Array}{
 if(vlcMap)return vlcMap;
 const vlc=new Uint32Array(MAP_RUNS*MAP_LEVELS),size=new Uint8Array(MAP_RUNS*MAP_LEVELS);
 let code=0;
 for(let i=0;i<NB_DV_VLC;i++){
  const len=DV_VLC_LEN[i]!,run=DV_VLC_RUN[i]!,level=DV_VLC_LEVEL[i]!;
  const curCode=Math.floor(code/2**(32-len));
  code=(code+2**(32-len))%2**32;
  if(run>=MAP_RUNS)continue;
  const at=run*MAP_LEVELS+level;
  if(size[at]!==0)continue;
  vlc[at]=curCode*(level?2:1);
  size[at]=len+(level?1:0);
 }
 for(let i=0;i<MAP_RUNS;i++){
  for(let j=1;j<MAP_LEVELS/2;j++){
   const at=i*MAP_LEVELS+j;
   if(size[at]===0){
    const zero=j,prefix=(i-1)*MAP_LEVELS;
    vlc[at]=(vlc[zero]!+vlc[prefix]!*2**size[zero]!)>>>0;
    size[at]=size[prefix]!+size[zero]!;
   }
   const mirrored=i*MAP_LEVELS+((-j)&0x1ff);
   vlc[mirrored]=(vlc[at]!|1)>>>0;
   size[mirrored]=size[at]!;
  }
 }
 vlcMap={vlc,size};
 return vlcMap;
}

// dvenc.c constants.
const VS_TOTAL_AC_BITS=(100*4+68*2)*5;
const MB_AREA_START=[1,6,21,43,64] as const;
const DV_WEIGHT_BITS=18;
export const DV_WEIGHT_88:readonly number[]=Object.freeze([
 131072,257107,257107,242189,252167,242189,235923,237536,237536,235923,229376,231390,223754,231390,229376,222935,
 224969,217965,217965,224969,222935,200636,218652,211916,212325,211916,218652,200636,188995,196781,205965,206433,
 206433,205965,196781,188995,185364,185364,200636,200704,200636,185364,185364,174609,180568,195068,195068,180568,
 174609,170091,175557,189591,175557,170091,165371,170627,170627,165371,160727,153560,160727,144651,144651,136258,
]);
export const DV_WEIGHT_248:readonly number[]=Object.freeze([
 131072,262144,257107,257107,242189,242189,242189,242189,237536,237536,229376,229376,200636,200636,224973,224973,
 223754,223754,235923,235923,229376,229376,217965,217965,211916,211916,196781,196781,185364,185364,206433,206433,
 211916,211916,222935,222935,200636,200636,205964,205964,200704,200704,180568,180568,175557,175557,195068,195068,
 185364,185364,188995,188995,174606,174606,175557,175557,170627,170627,153560,153560,165371,165371,144651,144651,
]);
/** The improved FFmpeg class thresholds of dv_set_class_number_sd. */
const CLASSES=[-1,-1,255,0xffff] as const;

const s16=(value:number)=>(value<<16)>>16;
const descale=(value:number,shift:number)=>((value|0)+(1<<(shift-1)))>>shift;
/** ff_fdct248_islow_8 in place: the jpeg islow row pass, then two 4-point even parts on the field sums and differences. */
export function fdct248Islow8(block:Int16Array):void{
 // row_fdct: the row pass shared with ff_jpeg_fdct_islow_8 (CONST_BITS 13, PASS1_BITS 4, int16 stores).
 for(let row=0;row<64;row+=8){
  const d=(i:number)=>block[row+i]!;
  const tmp0=d(0)+d(7),tmp7=d(0)-d(7),tmp1=d(1)+d(6),tmp6=d(1)-d(6),tmp2=d(2)+d(5),tmp5=d(2)-d(5),tmp3=d(3)+d(4),tmp4=d(3)-d(4);
  const tmp10=tmp0+tmp3,tmp13=tmp0-tmp3,tmp11=tmp1+tmp2,tmp12=tmp1-tmp2;
  block[row]=s16((tmp10+tmp11)*16);block[row+4]=s16((tmp10-tmp11)*16);
  const z1=Math.imul(tmp12+tmp13,4433);
  block[row+2]=s16(descale(z1+Math.imul(tmp13,6270),9));block[row+6]=s16(descale(z1+Math.imul(tmp12,-15137),9));
  let o1=tmp4+tmp7,o2=tmp5+tmp6,o3=tmp4+tmp6,o4=tmp5+tmp7;
  const z5=Math.imul(o3+o4,9633);
  const t4=Math.imul(tmp4,2446),t5=Math.imul(tmp5,16819),t6=Math.imul(tmp6,25172),t7=Math.imul(tmp7,12299);
  o1=Math.imul(o1,-7373);o2=Math.imul(o2,-20995);o3=Math.imul(o3,-16069);o4=Math.imul(o4,-3196);
  o3=(o3+z5)|0;o4=(o4+z5)|0;
  block[row+7]=s16(descale(t4+o1+o3,9));block[row+5]=s16(descale(t5+o2+o4,9));
  block[row+3]=s16(descale(t6+o2+o3,9));block[row+1]=s16(descale(t7+o1+o4,9));
 }
 for(let column=0;column<8;column++){
  const d=(i:number)=>block[column+8*i]!;
  const tmp0=d(0)+d(1),tmp1=d(2)+d(3),tmp2=d(4)+d(5),tmp3=d(6)+d(7);
  const tmp4=d(0)-d(1),tmp5=d(2)-d(3),tmp6=d(4)-d(5),tmp7=d(6)-d(7);
  let tmp10=tmp0+tmp3,tmp11=tmp1+tmp2,tmp12=tmp1-tmp2,tmp13=tmp0-tmp3;
  block[column]=s16(descale(tmp10+tmp11,4));block[column+32]=s16(descale(tmp10-tmp11,4));
  let z1=Math.imul(tmp12+tmp13,4433);
  block[column+16]=s16(descale(z1+Math.imul(tmp13,6270),17));block[column+48]=s16(descale(z1+Math.imul(tmp12,-15137),17));
  tmp10=tmp4+tmp7;tmp11=tmp5+tmp6;tmp12=tmp5-tmp6;tmp13=tmp4-tmp7;
  block[column+8]=s16(descale(tmp10+tmp11,4));block[column+40]=s16(descale(tmp10-tmp11,4));
  z1=Math.imul(tmp12+tmp13,4433);
  block[column+24]=s16(descale(z1+Math.imul(tmp13,6270),17));block[column+56]=s16(descale(z1+Math.imul(tmp12,-15137),17));
 }
}
/** vsad_intra8 (C and NEON agree): the summed absolute vertical differences of an 8-wide block over h rows. */
export function vsadIntra8(data:Uint8Array,offset:number,stride:number,h:number):number{
 let score=0;
 for(let y=1;y<h;y++){
  for(let x=0;x<8;x++)score+=Math.abs(data[offset+x]!-data[offset+x+stride]!);
  offset+=stride;
 }
 return score;
}

/** EncBlockInfo (the SD fields). */
class EncBlock {
 readonly areaQ=new Int32Array(4);
 readonly bitSize=new Int32Array(4);
 readonly prev=new Int32Array(5);
 curAc=0;cno=0;dctMode=0;
 readonly mb=new Int16Array(64);
 readonly next=new Uint8Array(64);
 readonly sign=new Uint8Array(64);
 partialBitCount=0;
 partialBitBuffer=0;
}
/** PutBitContext over one block's area of the packet: MSB first, the written bits counted from `start`. */
class BlockWriter {
 out:Uint8Array=new Uint8Array(0);start=0;bytes=0;bits=0;
 init(out:Uint8Array,start:number,bytes:number):void{this.out=out;this.start=start;this.bytes=bytes;this.bits=0;}
 left():number{return this.bytes*8-this.bits;}
 put(count:number,value:number):void{
  for(let i=count-1;i>=0;i--){
   const bit=Math.floor(value/2**i)&1,at=this.start+(this.bits>>3);
   if(bit)this.out[at]=this.out[at]!|(0x80>>(this.bits&7));else this.out[at]=this.out[at]!&~(0x80>>(this.bits&7));
   this.bits++;
  }
 }
 /** flush_put_bits (zero padding), then the rest of the area filled with 0xff. */
 finish():void{
  const used=(this.bits+7)>>3;
  if(this.bits&7)this.out[this.start+(this.bits>>3)]=this.out[this.start+(this.bits>>3)]!&(0xff<<(8-(this.bits&7)))&0xff;
  this.out.fill(0xff,this.start+used,this.start+this.bytes);
 }
}

const DV_SECT_HEADER=0x1f,DV_SECT_SUBCODE=0x3f,DV_SECT_VAUX=0x56,DV_SECT_AUDIO=0x76,DV_SECT_VIDEO=0x96;
const DV_HEADER525=0x3f,DV_HEADER625=0xbf,DV_VIDEO_SOURCE=0x60,DV_VIDEO_CONTROL=0x61;

/** The dvvideo encoder for the SD 4:2:0 and 4:2:2 profiles: one packet of the profile's frame size per picture. */
export class DvVideoEncoder {
 readonly profile:DvProfile;
 private readonly chunks:readonly DvWorkChunk[];
 private readonly fdct:(block:Int16Array)=>void;
 private readonly interlacedDct:boolean;
 private readonly deadzone:number;
 private readonly aspect:number;
 private readonly blocks=Array.from({length:5*8},()=>new EncBlock());
 private readonly block=new Int16Array(64);
 constructor(options:DvEncoderOptions){
  const profile=dvCodecProfile(options.width,options.height,options.pixelFormat,options.timeBase);
  if(!profile)throw new DvEncodeError('invalid-arguments',`Found no DV profile for ${options.width}x${options.height} ${options.pixelFormat} video`);
  if(dvProfileIsHd(profile))throw new DvEncodeError('unsupported','DVCPRO HD (1080i/720p) DV encoding is not implemented');
  if(profile.pixelFormat==='yuv411p')throw new DvEncodeError('unsupported','DV encoding of the 4:1:1 profiles (yuv411p) is not implemented');
  this.profile=profile;
  this.chunks=dvWorkChunks(profile);
  this.fdct=options.fdct==='neon'?fdctNeon:jpegFdctIslow8;
  this.interlacedDct=options.interlacedDct??false;
  const deadzone=options.quantDeadzone??7;
  if(!Number.isInteger(deadzone)||deadzone<0||deadzone>1024)throw new DvEncodeError('invalid-arguments','quant_deadzone out of range');
  this.deadzone=deadzone;
  const sar=options.sampleAspectRatio??{num:0,den:1};
  // (int)(av_q2d(sar) * width / height * 10) >= 17 selects the 16:9 flag.
  this.aspect=Math.trunc((sar.den?sar.num/sar.den:Number.NaN)*options.width/options.height*10)>=17?0x02:0;
  dvVlcMap();
 }
 /** dvvideo_encode_frame: dv_format_frame, then every video segment. */
 encode(frame:DvEncoderFrame):Uint8Array{
  const sys=this.profile,out=new Uint8Array(sys.frameSize);
  this.formatFrame(out,frame.topFieldFirst??false);
  const count=dvWorkPoolSize(sys);
  for(let i=0;i<count;i++)this.encodeSegment(out,frame,this.chunks[i]!);
  return out;
 }
 private guessDctMode(data:Uint8Array,offset:number,linesize:number):number{
  if(this.interlacedDct){
   const ps=vsadIntra8(data,offset,linesize,8)-400;
   if(ps>0){
    const is=vsadIntra8(data,offset,linesize*2,4)+vsadIntra8(data,offset+linesize,linesize*2,4);
    return ps>is?1:0;
   }
  }
  return 0;
 }
 /** dv_init_enc_block for SD; data null is a dummy (all-zero) block. */
 private initBlock(bi:EncBlock,data:Uint8Array|null,offset:number,linesize:number,chroma:number):number{
  bi.areaQ.fill(0);bi.partialBitCount=0;bi.partialBitBuffer=0;bi.curAc=0;
  const blk=this.block;
  if(data){
   bi.dctMode=this.guessDctMode(data,offset,linesize);
   for(let y=0;y<8;y++)for(let x=0;x<8;x++)blk[y*8+x]=data[offset+y*linesize+x]!;
   (bi.dctMode?fdct248Islow8:this.fdct)(blk);
  }else{
   blk.fill(0);bi.dctMode=0;
  }
  return this.setClassNumber(bi,blk,bi.dctMode?DV_ZIGZAG248_DIRECT:zigzagDirect,bi.dctMode?DV_WEIGHT_248:DV_WEIGHT_88,chroma);
 }
 /** dv_set_class_number_sd. */
 private setClassNumber(bi:EncBlock,blk:Int16Array,scan:ArrayLike<number>,weight:readonly number[],bias:number):number{
  const {size}=dvVlcMap(),deadzone=this.deadzone,threshold=2*deadzone;
  let max:number=CLASSES[0],prev=0,i=0;
  bi.mb[0]=blk[0]!;
  for(let area=0;area<4;area++){
   bi.prev[area]=prev;
   bi.bitSize[area]=1;
   for(i=MB_AREA_START[area]!;i<MB_AREA_START[area+1]!;i++){
    let level=blk[scan[i]!]!;
    // level + deadzone > threshold in unsigned arithmetic.
    if(((level+deadzone)>>>0)>threshold){
     bi.sign[i]=(level>>31)&1;
     level=(Math.imul(Math.abs(level),weight[i]!)+(1<<(DV_WEIGHT_BITS+3)))>>(DV_WEIGHT_BITS+4);
     if(!level)continue;
     bi.mb[i]=level;
     if(level>max)max=level;
     bi.bitSize[area]=bi.bitSize[area]!+size[(i-prev-1)*MAP_LEVELS+(level&0x1ff)]!;
     bi.next[prev]=i;
     prev=i;
    }
   }
  }
  bi.next[prev]=i;
  for(bi.cno=0;max>CLASSES[bi.cno]!;bi.cno++);
  bi.cno+=bias;
  if(bi.cno>=3){
   bi.cno=3;prev=0;i=bi.next[prev]!;
   for(let area=0;area<4;area++){
    bi.prev[area]=prev;
    bi.bitSize[area]=1;
    for(;i<MB_AREA_START[area+1]!;i=bi.next[i]!){
     bi.mb[i]=bi.mb[i]!>>1;
     if(bi.mb[i]){
      bi.bitSize[area]=bi.bitSize[area]!+size[(i-prev-1)*MAP_LEVELS+(bi.mb[i]!&0x1ff)]!;
      bi.next[prev]=i;
      prev=i;
     }
    }
   }
   bi.next[prev]=i;
  }
  return bi.bitSize[0]!+bi.bitSize[1]!+bi.bitSize[2]!+bi.bitSize[3]!;
 }
 /** dv_guess_qnos. */
 private guessQnos(qnos:Int32Array):void{
  const {size}=dvVlcMap(),rl=(run:number,level:number)=>size[run*MAP_LEVELS+(level&0x1ff)]!;
  const blocks=this.blocks,sizes=[1<<24,1<<24,1<<24,1<<24,1<<24];
  do{
   let b=0;
   for(let i=0;i<5;i++){
    if(!qnos[i])continue;
    qnos[i]=qnos[i]!-1;
    sizes[i]=0;
    for(let j=0;j<6;j++,b++){
     const blk=blocks[b]!;
     for(let a=0;a<4;a++){
      if(blk.areaQ[a]!==DV_QUANT_SHIFTS[qnos[i]!+DV_QUANT_OFFSET[blk.cno]!]![a]){
       blk.bitSize[a]=1;
       blk.areaQ[a]=blk.areaQ[a]!+1;
       let prev=blk.prev[a]!;
       for(let k=blk.next[prev]!;k<MB_AREA_START[a+1]!;k=blk.next[k]!){
        blk.mb[k]=blk.mb[k]!>>1;
        if(blk.mb[k]){
         blk.bitSize[a]=blk.bitSize[a]!+rl(k-prev-1,blk.mb[k]!);
         prev=k;
        }else{
         const next=blk.next[k]!;
         if(next>=MB_AREA_START[a+1]!&&next<64){
          let a2=a+1;
          for(;next>=MB_AREA_START[a2+1]!;a2++)blk.prev[a2]=prev;
          blk.bitSize[a2]=blk.bitSize[a2]!+rl(next-prev-1,blk.mb[next]!)-rl(next-k-1,blk.mb[next]!);
          blk.prev[a2]=prev;
         }
         blk.next[prev]=next;
        }
       }
       blk.prev[a+1]=prev;
      }
      sizes[i]=sizes[i]!+blk.bitSize[a]!;
     }
    }
    if(VS_TOTAL_AC_BITS>=sizes[0]!+sizes[1]!+sizes[2]!+sizes[3]!+sizes[4]!)return;
   }
  }while(qnos[0]!|qnos[1]!|qnos[2]!|qnos[3]!|qnos[4]!);
  for(let a=2;a===2||VS_TOTAL_AC_BITS<sizes[0]!;a+=a){
   sizes[0]=5*6*4;
   for(let j=0;j<6*5;j++){
    const blk=blocks[j]!;
    let prev=blk.prev[0]!;
    for(let k=blk.next[prev]!;k<64;k=blk.next[k]!){
     if(blk.mb[k]!<a&&blk.mb[k]!>-a)blk.next[prev]=blk.next[k]!;
     else{sizes[0]+=rl(k-prev-1,blk.mb[k]!);prev=k;}
    }
   }
  }
 }
 /** dv_encode_ac: returns the index of the writer the block stopped in. */
 private encodeAc(bi:EncBlock,writers:readonly BlockWriter[],pool:number,end:number):number{
  const {vlc:codes,size:sizes}=dvVlcMap();
  let pb=pool,size=bi.partialBitCount,vlc=bi.partialBitBuffer;
  bi.partialBitCount=0;bi.partialBitBuffer=0;
  for(;;){
   let bitsLeft:number;
   for(;size>(bitsLeft=writers[pb]!.left());pb++){
    if(bitsLeft){
     size-=bitsLeft;
     writers[pb]!.put(bitsLeft,Math.floor(vlc/2**size));
     vlc%=2**size;
    }
    if(pb+1>=end){
     bi.partialBitCount=size;
     bi.partialBitBuffer=vlc;
     return pb;
    }
   }
   writers[pb]!.put(size,vlc);
   if(bi.curAc>=64)break;
   const prev=bi.curAc;
   bi.curAc=bi.next[prev]!;
   if(bi.curAc<64){
    const at=(bi.curAc-prev-1)*MAP_LEVELS+(bi.mb[bi.curAc]!&0x1ff);
    vlc=(codes[at]!|bi.sign[bi.curAc]!)>>>0;
    size=sizes[at]!;
   }else{
    size=4;vlc=6;
   }
  }
  return pb;
 }
 private readonly writers:readonly BlockWriter[]=Array.from({length:5*8},()=>new BlockWriter());
 /** dv_encode_video_segment for SD profiles. */
 private encodeSegment(out:Uint8Array,frame:DvEncoderFrame,chunk:DvWorkChunk):void{
  const sys=this.profile,blocks=this.blocks,writers=this.writers,qnos=new Int32Array(5);
  let vsBitSize=0,e=0;
  const [yPlane,uPlane,vPlane]=frame.planes,[l0,l1,l2]=frame.linesizes;
  for(let mbIndex=0;mbIndex<5;mbIndex++){
   const [mbX,mbY]=dvMbXY(sys,out,chunk,mbIndex);
   qnos[mbIndex]=15;
   // SD luma strides: the macroblock's mode is 0 here (dv_init_enc_block guesses each block's own mode).
   const yStride=sys.pixelFormat==='yuv420p'?l0*8:16;
   const yOffset=(mbY*l0+mbX)*8;
   if(sys.videoStype===4){
    vsBitSize+=this.initBlock(blocks[e]!,yPlane,yOffset,l0,0)+this.initBlock(blocks[e+1]!,null,0,l0,0)
     +this.initBlock(blocks[e+2]!,yPlane,yOffset+8,l0,0)+this.initBlock(blocks[e+3]!,null,0,l0,0);
   }else{
    vsBitSize+=this.initBlock(blocks[e]!,yPlane,yOffset,l0,0)+this.initBlock(blocks[e+1]!,yPlane,yOffset+8,l0,0)
     +this.initBlock(blocks[e+2]!,yPlane,yOffset+yStride,l0,0)+this.initBlock(blocks[e+3]!,yPlane,yOffset+8+yStride,l0,0);
   }
   e+=4;
   for(const [plane,linesize] of [[vPlane,l2],[uPlane,l1]] as const){
    const cOffset=((mbY>>(sys.pixelFormat==='yuv420p'?1:0))*linesize+(mbX>>1))*8;
    vsBitSize+=this.initBlock(blocks[e++]!,plane,cOffset,linesize,1);
   }
  }
  if(VS_TOTAL_AC_BITS<vsBitSize)this.guessQnos(qnos);
  let p=chunk.bufOffset*80,q=0;
  for(let j=0;j<5*sys.bpm;){
   const startMb=j;
   out[p+3]=qnos[q++]!;
   p+=4;
   for(let i=0;i<sys.bpm;i++,j++){
    const sz=sys.blockSizes[i]!>>3,writer=writers[j]!,blk=blocks[j]!;
    writer.init(out,p,sz);
    writer.put(9,(((blk.mb[0]!>>3)-1024+2)>>2)&0x1ff);
    writer.put(1,blk.dctMode);
    writer.put(2,blk.cno);
    this.encodeAc(blk,writers,j,j+1);
    p+=sz;
   }
   let pb=startMb;
   for(let i=0;i<sys.bpm;i++)if(blocks[startMb+i]!.partialBitCount)pb=this.encodeAc(blocks[startMb+i]!,writers,pb,startMb+sys.bpm);
  }
  let pb=0;
  for(let j=0;j<5*sys.bpm;j++)if(blocks[j]!.partialBitCount)pb=this.encodeAc(blocks[j]!,writers,pb,sys.bpm*5);
  for(let j=0;j<5*sys.bpm;j++)writers[j]!.finish();
 }
 /** dv_write_pack (the encoder's packs). */
 private writePack(packId:number,out:Uint8Array,at:number,topFieldFirst:boolean):number{
  const sys=this.profile,apt=sys.pixelFormat==='yuv420p'?0:1,fs=topFieldFirst?0x00:0x40;
  out[at]=packId;
  switch(packId){
  case DV_HEADER525:case DV_HEADER625:
   out[at+1]=0xf8|(apt&7);
   out[at+2]=(0x0f<<3)|(apt&7);
   out[at+3]=(0x0f<<3)|(apt&7);
   out[at+4]=(0x0f<<3)|(apt&7);
   break;
  case DV_VIDEO_SOURCE:
   out[at+1]=0xff;
   out[at+2]=(1<<7)|(1<<6)|(3<<4)|0xf;
   out[at+3]=(3<<6)|(sys.dsf<<5)|sys.videoStype;
   out[at+4]=0xff;
   break;
  case DV_VIDEO_CONTROL:
   out[at+1]=0x3f;
   out[at+2]=0xc8|this.aspect;
   out[at+3]=(1<<7)|fs|(1<<5)|(1<<4)|0xc;
   out[at+4]=0xff;
   break;
  default:
   out[at+1]=out[at+2]=out[at+3]=out[at+4]=0xff;
  }
  return 5;
 }
 /** dv_format_frame (SD: no 720p half-frame offset). */
 private formatFrame(out:Uint8Array,topFieldFirst:boolean):void{
  const sys=this.profile;
  let at=0;
  const difId=(type:number,chan:number,seq:number,dif:number)=>{
   out[at]=type;out[at+1]=(seq<<4)|((chan&1)<<3)|((1-(chan>>1))<<2)|3;out[at+2]=dif;at+=3;
  };
  for(let chan=0;chan<sys.nDifchan;chan++){
   for(let i=0;i<sys.difsegSize;i++){
    out.fill(0xff,at,at+80*6);
    difId(DV_SECT_HEADER,chan,i,0);
    at+=this.writePack(sys.dsf?DV_HEADER625:DV_HEADER525,out,at,topFieldFirst);
    at+=72;
    for(let j=0;j<2;j++){
     difId(DV_SECT_SUBCODE,chan,i,j);
     for(let k=0;k<6;k++){
      const fr=i<sys.difsegSize/2?1:0;
      out[at]=k===0||k===6?(fr<<7)|0x0f:k===11?(fr<<7)|0x7f:(fr<<7)|0x0f;
      out[at+1]=0xf0|(k&0x0f);out[at+2]=0xff;
      at+=3+5;
     }
     at+=29;
    }
    for(let j=0;j<3;j++){
     difId(DV_SECT_VAUX,chan,i,j);
     at+=this.writePack(DV_VIDEO_SOURCE,out,at,topFieldFirst);
     at+=this.writePack(DV_VIDEO_CONTROL,out,at,topFieldFirst);
     at+=7*5;
     at+=this.writePack(DV_VIDEO_SOURCE,out,at,topFieldFirst);
     at+=this.writePack(DV_VIDEO_CONTROL,out,at,topFieldFirst);
     at+=4*5+2;
    }
    for(let j=0;j<135;j++){
     if(j%15===0){
      out.fill(0xff,at,at+80);
      difId(DV_SECT_AUDIO,chan,i,Math.trunc(j/15));
      at+=77;
     }
     difId(DV_SECT_VIDEO,chan,i,j);
     at+=77;
    }
   }
  }
 }
}

/** The pixel formats the SD profiles of this port encode. */
export const DV_ENCODER_PIXEL_FORMATS:readonly DvPixelFormat[]=Object.freeze(['yuv420p','yuv422p']);
