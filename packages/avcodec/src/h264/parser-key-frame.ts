// SPDX-License-Identifier: LGPL-2.1-or-later
// The key_frame decision of the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) h264 parser for demuxers
// that set AVSTREAM_PARSE_HEADERS (PARSER_FLAG_COMPLETE_FRAMES): libavcodec/h264_parser.c (h264_parse's first-call
// ff_h264_decode_extradata, parse_nal_units up to the first slice, find_start_code), libavcodec/h264_parse.c
// (ff_h264_decode_extradata, decode_extradata_ps), libavcodec/h264_ps.c (ff_h264_decode_seq_parameter_set,
// decode_vui_parameters, decode_hrd_parameters, decode_scaling_matrices, ff_h264_decode_picture_parameter_set),
// libavcodec/h2645_vui.c, libavcodec/h264_sei.c (ff_h264_sei_decode, decode_recovery_point), libavcodec/h2645_parse.c
// (ff_h2645_extract_rbsp, ff_h2645_packet_split, get_nalsize, get_bit_length), libavcodec/golomb.h and get_bits.h (the
// checked bit reader and its overreads), libavcodec/utils.c avpriv_find_start_code. libavformat/demux.c parse_packet turns
// key_frame into AV_PKT_FLAG_KEY. See ../../NOTICE-H264-PARSER-KEY-FRAME.

import {BitReader,extractRbsp,nalSize,findStartCode} from '../h2645/bits.js';
import type {Rbsp} from '../h2645/bits.js';

/** A shape whose outcome depends on code this port does not model; the caller refuses the input. */
export class H264ParserRefusal extends Error {
  constructor(message:string){super(message);this.name='H264ParserRefusal';}
}

const INT_MAX=2147483647,INT32_MIN=-2147483648;
const MAX_SPS_COUNT=32,MAX_PPS_COUNT=256,H264_MAX_DPB_FRAMES=16;
/** ff_h264_golomb_to_pict_type: AV_PICTURE_TYPE_P, B, I, SP, SI. */
const PICT_I=1,GOLOMB_TO_PICT=[2,3,PICT_I,6,5];
/** SEI payload types with decoders that can return an error (T.35, film grain, frame packing, display orientation, green
 * metadata, mastering display, content light, alternative transfer, ambient viewing environment). */
const FALLIBLE_SEI=[4,19,45,47,56,137,144,147,148];

interface Sps {readonly id:number;readonly profileIdc:number;readonly constraintFlags:number;readonly chromaFormatIdc:number;readonly bitDepthLuma:number;readonly refFrameCount:number}
interface Pps {readonly refCount0:number;readonly sps:Sps}

/** decode_scaling_list over one matrix; false for a delta outside [-128, 127]. */
function scalingList(gb:BitReader,size:number):boolean{
  if(!gb.bit())return true;
  let last=8,next=8;
  for(let i=0;i<size;i++){
    if(next){const delta=gb.se();if(delta< -128||delta>127)return false;next=(last+delta)&0xff;}
    if(!i&&!next)break;
    last=next?next:last;
  }
  return true;
}
/** decode_scaling_matrices: every list is read; any invalid delta fails the parameter set. */
function scalingMatrices(gb:BitReader,isSps:boolean,chromaFormatIdc:number,transform8x8:boolean,present:boolean):boolean{
  if(!present)return true;
  let ok=true;
  for(let i=0;i<6;i++)ok=scalingList(gb,16)&&ok;
  if(isSps||transform8x8){
    for(let i=0;i<2;i++)ok=scalingList(gb,64)&&ok;
    if(chromaFormatIdc===3)for(let i=0;i<4;i++)ok=scalingList(gb,64)&&ok;
  }
  return ok;
}
function hrd(gb:BitReader):boolean{
  const count=gb.ue31()+1;if(count>32)return false;
  gb.bits(4);gb.bits(4);
  for(let i=0;i<count;i++){gb.ueLong();gb.ueLong();gb.bit();}
  gb.bits(5);gb.bits(5);gb.bits(5);gb.bits(5);return true;
}
/** ff_h2645_decode_common_vui_params and decode_vui_parameters; false where Native returns AVERROR_INVALIDDATA. */
function vui(gb:BitReader):boolean{
  if(gb.bit()&&gb.bits(8)===255){gb.bits(16);gb.bits(16);}
  if(gb.bit())gb.bit();
  if(gb.bit()){gb.bits(3);gb.bit();if(gb.bit()){gb.bits(8);gb.bits(8);gb.bits(8);}}
  if(gb.bit()){gb.ue31();gb.ue31();}
  if(gb.showBit()&&gb.left()<10)return true;
  if(gb.bit()){gb.long(32);gb.long(32);gb.bit();}
  const nal=gb.bit();if(nal&&!hrd(gb))return false;
  const vcl=gb.bit();if(vcl&&!hrd(gb))return false;
  if(nal||vcl)gb.bit();
  gb.bit();
  if(!gb.left())return true;
  if(gb.bit()){
    gb.bit();gb.ue31();gb.ue31();gb.ue31();gb.ue31();
    let reorder=gb.ue31();gb.ue31();
    if(gb.left()<0)reorder=0;
    if(reorder>16)return false;
  }
  return true;
}
/** ff_h264_decode_seq_parameter_set (codec tag not SMV2): the stored SPS, or null where it fails. */
function decodeSps(gb:BitReader,ignoreTruncation=false):Sps|null{
  const profileIdc=gb.bits(8);let constraintFlags=0;for(let i=0;i<6;i++)constraintFlags|=gb.bit()<<i;
  gb.skip(2);gb.bits(8);
  const id=gb.ue31();if(id>=MAX_SPS_COUNT)return null;
  let chromaFormatIdc=1,bitDepthLuma=8;
  if([100,110,122,244,44,83,86,118,128,138,144].includes(profileIdc)){
    chromaFormatIdc=gb.ue31();
    if(chromaFormatIdc>3)return null;
    if(chromaFormatIdc===3&&gb.bit())return null;
    bitDepthLuma=gb.ue31()+8;const bitDepthChroma=gb.ue31()+8;
    if(bitDepthChroma!==bitDepthLuma||bitDepthLuma<8||bitDepthLuma>14)return null;
    gb.bit();
    if(!scalingMatrices(gb,true,chromaFormatIdc,false,!!gb.bit()))return null;
  }
  const log2MaxFrameNumMinus4=gb.ue31();if(log2MaxFrameNumMinus4>12)return null;
  const pocType=gb.ue31();
  if(pocType===0){if(gb.ue31()>12)return null;}
  else if(pocType===1){
    gb.bit();const nonRef=gb.seLong(),topToBottom=gb.seLong();
    if(nonRef===INT32_MIN||topToBottom===INT32_MIN)return null;
    const cycle=gb.ue();if((cycle>>>0)>=256)return null;
    for(let i=0;i<cycle;i++)if(gb.seLong()===INT32_MIN)return null;
  }else if(pocType!==2)return null;
  const refFrameCount=gb.ue31();if(refFrameCount>H264_MAX_DPB_FRAMES)return null;
  gb.bit();
  const mbWidth=(gb.ue()+1)|0;let mbHeight=(gb.ue()+1)|0;const frameMbsOnly=gb.bit();
  if((mbHeight>>>0)>=Math.floor(INT_MAX/2))return null;
  mbHeight=(mbHeight*(2-frameMbsOnly))|0;
  if(!frameMbsOnly)gb.bit();
  if((mbWidth>>>0)>=Math.floor(INT_MAX/16)||(mbHeight>>>0)>=Math.floor(INT_MAX/16))return null;
  // av_image_check_size(16 * mb_width, 16 * mb_height) with AV_PIX_FMT_NONE: stride 8 * w + 1024.
  const width=16*mbWidth,height=16*mbHeight,stride=8*width+1024;
  if(!width||!height||stride>=INT_MAX||stride*(height+128)>=INT_MAX)return null;
  gb.bit();
  if(gb.bit()){
    const left=gb.ue()>>>0,right=gb.ue()>>>0,top=gb.ue()>>>0,bottom=gb.ue()>>>0;
    const vsub=chromaFormatIdc===1?1:0,hsub=chromaFormatIdc===1||chromaFormatIdc===2?1:0,stepX=1<<hsub,stepY=(2-frameMbsOnly)<<vsub;
    const limitX=Math.floor(Math.floor(INT_MAX/4)/stepX),limitY=Math.floor(Math.floor(INT_MAX/4)/stepY);
    if(left>limitX||right>limitX||top>limitY||bottom>limitY||(left+right)*stepX>=width||(top+bottom)*stepY>=height)return null;
  }
  if(gb.bit()&&!vui(gb))return null;
  if(gb.left()<0&&!ignoreTruncation)return null;
  return {id,profileIdc,constraintFlags,chromaFormatIdc,bitDepthLuma,refFrameCount};
}

/** The parser's H264ParamSets: the SPS list, and PPSs holding the SPS they were decoded against (remove_sps keeps PPSs). */
class ParamSets {
  readonly sps=new Map<number,Sps>();readonly pps=new Map<number,Pps>();
  /** ff_h264_decode_picture_parameter_set; `bitLength` is nal->size_bits (0 inside parse_nal_units). False where it fails. */
  decodePps(gb:BitReader,bitLength:number):boolean{
    const id=gb.ue()>>>0;if(id>=MAX_PPS_COUNT)return false;
    const spsId=gb.ue31(),sps=spsId<MAX_SPS_COUNT?this.sps.get(spsId):undefined;
    if(!sps)return false;
    if(sps.bitDepthLuma>14||sps.bitDepthLuma===11||sps.bitDepthLuma===13)return false;
    gb.bit();gb.bit();
    const sliceGroups=(gb.ue()+1)|0;if(sliceGroups>1){gb.ue();return false;}
    const refCount0=(gb.ue()+1)>>>0,refCount1=(gb.ue()+1)>>>0;
    if(((refCount0-1)>>>0)>31||((refCount1-1)>>>0)>31)return false;
    gb.bit();gb.bits(2);gb.se();gb.se();
    const chromaQp0=gb.se();if(chromaQp0< -12||chromaQp0>12)return false;
    gb.bit();gb.bit();gb.bit();
    const more=!([66,77,88].includes(sps.profileIdc)&&(sps.constraintFlags&7));
    if(bitLength-gb.index>0&&more){
      const transform8x8=!!gb.bit();
      if(!scalingMatrices(gb,false,sps.chromaFormatIdc,transform8x8,!!gb.bit()))return false;
      const chromaQp1=gb.se();if(chromaQp1< -12||chromaQp1>12)return false;
    }
    this.pps.set(id,{refCount0,sps});return true;
  }
}

/**
 * One h264 parser instance (H264ParseContext) as far as AV_PKT_FLAG_KEY goes. Construction is the first h264_parse call's
 * ff_h264_decode_extradata on the stream extradata; keyFrame() is parse_nal_units on one complete packet.
 */
export class H264ParserKeyFrames {
  readonly #sets=new ParamSets();
  #isAvc=false;
  #lengthSize=0;

  constructor(extradata:Uint8Array|null){
    if(extradata&&extradata.length)this.#decodeExtradata(extradata);
  }
  /** nal_length_size after ff_h264_decode_extradata: 0 when the avcC walk failed (every packet then parses to no NAL). */
  get lengthSize():number{return this.#lengthSize;}
  /** is_avc: the extradata starts with configurationVersion 1. */
  get isAvc():boolean{return this.#isAvc;}

  /** ff_h264_decode_extradata; its return value is ignored by h264_parse. */
  #decodeExtradata(data:Uint8Array):void{
    const size=data.length,at=(i:number)=>data[i]??0;
    if(at(0)!==1){
      // decode_extradata_ps over Annex B extradata: only parameter sets would change the parser state.
      for(let i=0;i+3<size;i++)if(at(i)===0&&at(i+1)===0&&at(i+2)===1&&[7,8].includes(at(i+3)&0x1f))throw new H264ParserRefusal('H.264 parameter sets in Annex B extradata of an MP4 avcC are not supported for stream copy keyframe detection');
      return;
    }
    this.#isAvc=true;
    if(size<7)return;
    let p=6;
    for(let list=0;list<2;list++){
      const count=list===0?at(5)&0x1f:at(p++);
      for(let i=0;i<count;i++){
        const chunk=((at(p)<<8)|at(p+1))+2;
        if(chunk>size-p)return;
        if(!this.#decodeExtradataChunk(data,p,chunk))return;
        p+=chunk;
      }
    }
    this.#lengthSize=(at(4)&3)+1;
  }
  /**
   * decode_extradata_ps_mp4 on one [16-bit size][NAL] entry (ff_h2645_packet_split with a 2-byte NAL size); false where it
   * returns an error, which ends ff_h264_decode_extradata before nal_length_size is set.
   */
  #decodeExtradataChunk(data:Uint8Array,start:number,length:number):boolean{
    if(this.#decodeExtradataPs(data,start,length))return true;
    // A failing parameter set: the entry is retried with emulation prevention bytes inserted, and that result is ignored.
    if(Math.trunc(length/2)>=Math.trunc((32767-64)/3))return false;
    const escaped=new Uint8Array(Math.trunc(length*3/2)+64);let read=start,written=0;const end=start+length;
    while(read<end){
      if(end-read>=3&&((data[read]!<<16)|(data[read+1]!<<8)|data[read+2]!)<=3){escaped[written++]=0;escaped[written++]=0;escaped[written++]=3;read+=2;}
      else escaped[written++]=data[read++]!;
    }
    escaped[0]=((written-2)>>8)&0xff;escaped[1]=(written-2)&0xff;
    this.#decodeExtradataPs(escaped,0,written);
    return true;
  }
  /** decode_extradata_ps(is_avc 1) on one entry: false where a parameter set fails to decode. */
  #decodeExtradataPs(data:Uint8Array,start:number,length:number):boolean{
    if(length<4)return true;
    const size=nalSize(2,data.subarray(start,start+length),length,0);
    // A split error makes decode_extradata_ps return 0 with nothing decoded.
    if(!size)return true;
    const rbsp=extractRbsp(data,start+2,size.size);
    if(rbsp.consumed!==size.size)throw new H264ParserRefusal('H.264 avcC parameter sets containing start codes are not supported for stream copy keyframe detection');
    // get_bit_length(nal, 1, 1): trailing zero bytes, then the stop bit.
    let bytes=rbsp.size;while(bytes>0&&(rbsp.bytes[rbsp.base+bytes-1]??0)===0)bytes--;
    if(!bytes||rbsp.size<=0)return true;
    let sizeBits:number;
    if(bytes<=1)sizeBits=8;
    else{const last=rbsp.bytes[rbsp.base+bytes-1]!;sizeBits=bytes*8-(31-Math.clz32(last&-last))-1;}
    if(sizeBits<=0)return true;
    const gb=new BitReader(rbsp.bytes,rbsp.base,sizeBits);
    if(gb.bit())return true;
    gb.bits(2);const type=gb.bits(5);
    if(type===7){
      // The escape-free NAL, then the complete NAL as stored (emulation prevention bytes included), then with
      // ignore_truncation; a failure of all three fails decode_extradata_ps.
      const sps=decodeSps(gb.copy())??decodeSps(new BitReader(data,start+3,(rbsp.consumed-1)*8))??decodeSps(gb,true);
      if(!sps)return false;
      this.#sets.sps.set(sps.id,sps);
    }else if(type===8)return this.#sets.decodePps(gb,sizeBits);
    return true;
  }

  /** parse_nal_units' key_frame for one packet (set before the first slice returns; later failures keep it). */
  keyFrame(buf:Uint8Array):boolean{
    const size=buf.length;if(!size)return false;
    let recovery=-1,index=0,nextAvc=this.#isAvc?0:size;
    for(;;){
      if(index>=nextAvc){
        const found=nalSize(this.#lengthSize,buf,size,index);if(!found)break;
        index=found.index;nextAvc=index+found.size;
      }else{
        index=findStartCode(buf,size,index,nextAvc);
        if(index>=size)break;
        if(index>=nextAvc)continue;
      }
      let srcLength=nextAvc-index;
      const state=buf[index]!,stateType=state&0x1f;
      if(stateType===1||stateType===5)srcLength=Math.min(srcLength,stateType===5||((state>>5)&3)===0?60:1000);
      const rbsp=extractRbsp(buf,index,srcLength);
      index+=rbsp.consumed;
      const gb=new BitReader(rbsp.bytes,rbsp.base,rbsp.size*8);
      gb.bit();gb.bits(2);const type=gb.bits(5);
      if(type===7){const sps=decodeSps(gb);if(sps)this.#sets.sps.set(sps.id,sps);}
      else if(type===8)this.#sets.decodePps(gb,0);
      else if(type===6)recovery=this.#sei(rbsp,recovery);
      else if(type===5)return true;
      else if(type===1){
        gb.ueLong();const sliceType=gb.ue31(),pict=GOLOMB_TO_PICT[sliceType%5]!;
        if(recovery>=0)return true;
        const ppsId=gb.ue()>>>0;if(ppsId>=MAX_PPS_COUNT)return false;
        const pps=this.#sets.pps.get(ppsId);if(!pps)return false;
        // Heuristic to detect non-marked keyframes.
        return pps.sps.refFrameCount<=1&&pps.refCount0<=1&&pict===PICT_I;
      }
    }
    return false;
  }

  /** ff_h264_sei_decode: recovery_frame_cnt after this SEI NAL (the packet's value so far when it is not replaced). */
  #sei(rbsp:Rbsp,recovery:number):number{
    const length=rbsp.size-1,at=(i:number)=>rbsp.bytes[rbsp.base+1+i]??0;
    let p=0,unmodelled=false;
    while(length-p>2&&(at(p)|at(p+1))){
      let type=0,size=0;
      do{if(length-p<=0)return recovery;type+=at(p);}while(at(p++)===255);
      do{if(length-p<=0)return recovery;size+=at(p);}while(at(p++)===255);
      if(size>length-p)return recovery;
      if(type===6){
        // A failure of an earlier message would have ended the walk before this recovery point.
        if(unmodelled)throw new H264ParserRefusal('H.264 recovery point SEI after other SEI message types in the same NAL is not supported for stream copy keyframe detection');
        const gb=new BitReader(rbsp.bytes,rbsp.base+1+p,size*8),count=gb.ueLong();
        if(count>=1<<16)return recovery;
        recovery=count;
      }else if(type===1){if(size>40)return recovery;}
      else if(type===5){if(size<16)return recovery;}
      else if(type===0){const gb=new BitReader(rbsp.bytes,rbsp.base+1+p,size*8);if(gb.ue31()>31)return recovery;}
      // Message types whose decoders can fail; every other type is FF_H2645_SEI_MESSAGE_UNHANDLED and never ends the walk.
      else if(FALLIBLE_SEI.includes(type))unmodelled=true;
      p+=size;
    }
    return recovery;
  }
}
