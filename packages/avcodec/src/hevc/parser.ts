// SPDX-License-Identifier: LGPL-2.1-or-later
// The NAL walk and picture analysis of the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) hevc parser:
// libavcodec/hevc/parser.c (parse_nal_units, hevc_parse_slice_header) over libavcodec/h2645_parse.c
// (ff_h2645_packet_split with H2645_FLAG_SMALL_PADDING, find_next_start_code, get_nalsize, get_bit_length,
// hevc_parse_nal_header) and libavcodec/bsf/extract_extradata.c (extract_extradata_h2645 for HEVC). SEI messages are only
// scanned: every payload type whose decoding could change what the parser or the decoder exports is refused. The frame
// splitting (hevc_find_frame_end) is in the caller, which owns the ParseContext. See ../../NOTICE-HEVC-PARSER.
import {BitReader,extractRbsp,av_log2} from '../h2645/bits.js';
import {HevcParamSets,HevcParserRefusal,hevcComputePoc,HEVC_MAX_PPS_COUNT} from './ps.js';
import type {HevcSps} from './ps.js';

/** HEVC NAL unit types. */
export const HEVC_NAL={TRAIL_N:0,TRAIL_R:1,TSA_N:2,TSA_R:3,STSA_N:4,STSA_R:5,RADL_N:6,RADL_R:7,RASL_N:8,RASL_R:9,BLA_W_LP:16,BLA_W_RADL:17,BLA_N_LP:18,IDR_W_RADL:19,IDR_N_LP:20,CRA_NUT:21,VPS:32,SPS:33,PPS:34,AUD:35,EOS:36,EOB:37,FD:38,SEI_PREFIX:39,SEI_SUFFIX:40} as const;

/** One H2645NAL of ff_h2645_packet_split: the raw bytes (escapes included) and the escape-free reader after the 16-bit header. */
export interface HevcNal {
  readonly type:number;readonly layerId:number;readonly temporalId:number;
  /** raw_data/raw_size in the packet. */
  readonly rawStart:number;readonly rawSize:number;
  readonly bytes:Uint8Array;readonly base:number;readonly sizeBits:number;
}
/** get_nalsize; null where it returns AVERROR_INVALIDDATA. */
function nalLength(lengthSize:number,buf:Uint8Array,index:number):number|null{
  if(index>=buf.length-lengthSize)return null;
  let size=0;for(let i=0;i<lengthSize;i++)size=((size<<8)|buf[index+i]!)|0;
  if(size<=0||size>buf.length-index-lengthSize)return null;
  return size;
}
/** find_next_start_code: the offset just past the next 00 00 01 before next_avc, or to next_avc. */
function nextStartCode(buf:Uint8Array,at:number,nextAvc:number):number{
  if(at+3>=nextAvc)return nextAvc-at;
  let i=0;while(at+i+3<nextAvc){if(buf[at+i]===0&&buf[at+i+1]===0&&buf[at+i+2]===1)break;i++;}
  return i+3;
}
/** get_bit_length(nal, 2, skip_trailing_zeros): the NAL bit count without the stop bit; negative for AVERROR_INVALIDDATA. */
function bitLength(bytes:Uint8Array,base:number,size:number,skipTrailingZeros:boolean):number{
  let n=size;let padding=0;
  while(skipTrailingZeros&&n>0&&bytes[base+n-1]===0)n--;
  if(!n)return 0;
  if(n<=2){if(size<2)return -1;n=2;}
  else{const v=bytes[base+n-1]!;if(v)padding=31-Math.clz32(v&-v)+1;}
  return n*8-padding;
}

/**
 * ff_h2645_packet_split for HEVC with H2645_FLAG_SMALL_PADDING (and H2645_FLAG_IS_NALFF when lengthSize > 0). Returns
 * null where the split fails (the caller's parse then does nothing). NAL units whose header fails are skipped.
 */
export function hevcPacketSplit(buf:Uint8Array,lengthSize=0):HevcNal[]|null{
  const length=buf.length,nals:HevcNal[]=[];
  let pos=0,nextAvc=lengthSize?0:length;
  while(length-pos>=4){
    let extract=0;
    if(pos===nextAvc){
      const size=nalLength(lengthSize,buf,pos);if(size===null)return null;
      pos+=lengthSize;nextAvc=pos+size;extract=size;
    }else{
      pos+=nextStartCode(buf,pos,nextAvc);
      if(pos>=length){if(nals.length)return nals;return null;}
      extract=Math.min(length-pos,nextAvc-pos);
      if(pos>=nextAvc){pos=nextAvc;continue;}
    }
    const rbsp=extractRbsp(buf,pos,extract),rawStart=pos;
    pos+=rbsp.consumed;
    // see commit 3566042a0: a following 00 00 01 E0 keeps trailing zeros.
    const skip=!(length-pos>=4&&buf[pos]===0&&buf[pos+1]===0&&buf[pos+2]===1&&buf[pos+3]===0xe0);
    const sizeBits=bitLength(rbsp.bytes,rbsp.base,rbsp.size,skip);
    if(rbsp.size<=0||sizeBits<=0)continue;
    const gb=new BitReader(rbsp.bytes,rbsp.base,sizeBits);
    if(gb.bit()!==0)continue;
    const type=gb.bits(6),layerId=gb.bits(6),temporalId=gb.bits(3)-1;
    if(layerId===63)continue;
    if(temporalId<0)continue;
    nals.push({type,layerId,temporalId,rawStart,rawSize:rbsp.consumed,bytes:rbsp.bytes,base:rbsp.base,sizeBits});
  }
  return nals;
}
/** A reader over a NAL with the 16-bit header consumed. */
export function hevcNalReader(nal:HevcNal):BitReader{const gb=new BitReader(nal.bytes,nal.base,nal.sizeBits);gb.skip(16);return gb;}

/**
 * extract_extradata_h2645 for HEVC: every VPS/SPS/PPS NAL (raw bytes) behind a 4-byte start code, when the packet carries
 * both an SPS and a VPS; null otherwise (or when the split fails).
 */
export function extractHevcExtradata(packet:Uint8Array):Uint8Array|null{
  const nals=hevcPacketSplit(packet);if(!nals)return null;
  let size=0,sps=false,vps=false;
  for(const nal of nals)if(nal.type>=32&&nal.type<=34){size+=nal.rawSize+4;if(nal.type===33)sps=true;if(nal.type===32)vps=true;}
  if(!size||!sps||!vps)return null;
  const out=new Uint8Array(size);let at=0;
  for(const nal of nals)if(nal.type>=32&&nal.type<=34){out.set([0,0,0,1],at);out.set(packet.subarray(nal.rawStart,nal.rawStart+nal.rawSize),at+4);at+=nal.rawSize+4;}
  return out;
}

/**
 * SEI payload types the port accepts without decoding: buffering period, picture timing (no picture structure without
 * frame_field_info_present_flag, which the SPS parser refuses), user data unregistered, recovery point, active parameter
 * sets and the decoded picture hash. Every other type may change exported stream parameters or side data.
 */
const ACCEPTED_SEI=new Set([0,1,5,6,129,132]);
/** The payload types of an SEI NAL (sei_message loop over the escape-free payload). */
export function hevcSeiPayloadTypes(nal:HevcNal):number[]{
  const bytes=nal.bytes,start=nal.base+2,end=nal.base+((nal.sizeBits+7)>>3),types:number[]=[];
  let p=start;
  while(end-p>0){
    if(end-p===1&&bytes[p]===0x80)break;
    let type=0,size=0,byte=0;
    do{if(p>=end)return types;byte=bytes[p++]!;type+=byte;}while(byte===0xff);
    do{if(p>=end)return types;byte=bytes[p++]!;size+=byte;}while(byte===0xff);
    types.push(type);
    if(size>end-p)return types;
    p+=size;
  }
  return types;
}
function checkSei(nal:HevcNal){
  for(const type of hevcSeiPayloadTypes(nal))if(!ACCEPTED_SEI.has(type))throw new HevcParserRefusal(`HEVC SEI payload type ${type} is not supported`);
}

export type HevcPictType='I'|'P'|'B';
/** What parse_nal_units leaves on the AVCodecParserContext and AVCodecContext for one access unit. */
export interface HevcParsedPicture {
  readonly keyFrame:boolean;readonly pictType:HevcPictType;
  /** Set once a slice header passed its PPS check (the s->width..format and avctx profile/level writes). */
  readonly sps:HevcSps|null;
  readonly codedWidth:number;readonly codedHeight:number;readonly width:number;readonly height:number;
  readonly outputPictureNumber:number;
}

/** HEVCParserContext without the ParseContext: the parameter sets and the POC state. */
export class HevcParserCore {
  readonly ps=new HevcParamSets();
  private poc=0;private pocTid0=0;
  /** avctx->framerate as the parser writes it (num/den), 0/1 until a slice with timing info. */
  framerate={num:0,den:1};
  /** avctx->profile and level (AV_PROFILE_UNKNOWN / AV_LEVEL_UNKNOWN until a slice). */
  profile=-99;level=-99;

  /** parse_nal_units over one access unit. */
  parse(buf:Uint8Array,lengthSize=0):HevcParsedPicture{
    const result={keyFrame:false,pictType:'I' as HevcPictType,sps:null as HevcSps|null,codedWidth:0,codedHeight:0,width:0,height:0,outputPictureNumber:0};
    const nals=hevcPacketSplit(buf,lengthSize);
    if(!nals)return result;
    for(const nal of nals){
      if(nal.layerId>0)continue;
      const type=nal.type;
      if(type===HEVC_NAL.VPS)this.ps.decodeVps(hevcNalReader(nal),nal.bytes,nal.base);
      else if(type===HEVC_NAL.SPS)this.ps.decodeSps(hevcNalReader(nal),nal.bytes,nal.base);
      else if(type===HEVC_NAL.PPS)this.ps.decodePps(hevcNalReader(nal),nal.bytes,nal.base);
      else if(type===HEVC_NAL.SEI_PREFIX||type===HEVC_NAL.SEI_SUFFIX)checkSei(nal);
      else if(type<=9||type>=16&&type<=21){this.sliceHeader(nal,result);return result;}
    }
    return result;
  }
  /** hevc_parse_slice_header. */
  private sliceHeader(nal:HevcNal,out:{keyFrame:boolean;pictType:HevcPictType;sps:HevcSps|null;codedWidth:number;codedHeight:number;width:number;height:number;outputPictureNumber:number}):void{
    const gb=hevcNalReader(nal),type=nal.type,first=gb.bit();
    if(type>=16&&type<=23){out.keyFrame=true;gb.bit();}
    const ppsId=gb.ue()>>>0;
    if(ppsId>=HEVC_MAX_PPS_COUNT)return;
    const pps=this.ps.pps.get(ppsId);if(!pps)return;
    const sps=pps.sps,ow=sps.outputWindow;
    out.sps=sps;out.codedWidth=sps.width;out.codedHeight=sps.height;out.width=sps.width-ow.left-ow.right;out.height=sps.height-ow.top-ow.bottom;
    this.profile=sps.ptl.profileIdc;this.level=sps.ptl.levelIdc;
    let num=0,den=0;
    if(sps.vps.timingInfo){num=sps.vps.numUnitsInTick;den=sps.vps.timeScale;}
    else if(sps.vui.timingInfo){num=sps.vui.numUnitsInTick;den=sps.vui.timeScale;}
    if(num>0&&den>0){const r=reduce(den,num,1<<30);this.framerate={num:r.num,den:r.den};}
    let dependent=0;
    if(!first){
      if(pps.dependentSliceSegments)dependent=gb.bit();
      const total=sps.ctbWidth*sps.ctbHeight,length=av_log2(((total-1)>>>0)*2);
      const address=length?gb.bits(length):0;
      if(address>=total)return;
    }
    if(dependent)return;
    gb.skip(pps.numExtraSliceHeaderBits);
    const sliceType=gb.ue31();
    if(sliceType!==0&&sliceType!==1&&sliceType!==2)return;
    out.pictType=sliceType===0?'B':sliceType===1?'P':'I';
    if(pps.outputFlagPresent)gb.bit();
    if(sps.separateColourPlane)gb.skip(2);
    if(type!==HEVC_NAL.IDR_W_RADL&&type!==HEVC_NAL.IDR_N_LP){const lsb=gb.bits(sps.log2MaxPocLsb);this.poc=hevcComputePoc(sps.log2MaxPocLsb,this.pocTid0,lsb,type);}
    else this.poc=0;
    out.outputPictureNumber=this.poc;
    if(nal.temporalId===0&&![0,2,4,6,8,7,9].includes(type))this.pocTid0=this.poc;
  }
}
/** av_reduce (continued fractions, nearest within max). */
export function reduce(num:number,den:number,max:number):{num:number;den:number}{
  let a0n=0n,a0d=1n,a1n=1n,a1d=0n,n=BigInt(num),d=BigInt(den);const M=BigInt(max),sign=(n<0n)!==(d<0n);if(n<0n)n=-n;if(d<0n)d=-d;
  let x=n,y=d;while(y){[x,y]=[y,x%y];}const g=x;if(g){n/=g;d/=g;}
  if(n<=M&&d<=M){a1n=n;a1d=d;d=0n;}
  while(d){const q=n/d,nextDen=n-d*q,a2n=q*a1n+a0n,a2d=q*a1d+a0d;if(a2n>M||a2d>M){let k=q;if(a1n)k=(M-a0n)/a1n;if(a1d)k=k<(M-a0d)/a1d?k:(M-a0d)/a1d;if(d*(2n*k*a1d+a0d)>n*a1d)[a1n,a1d]=[k*a1n+a0n,k*a1d+a0d];break;}a0n=a1n;a0d=a1d;a1n=a2n;a1d=a2d;n=d;d=nextDen;}
  return {num:Number(sign?-a1n:a1n),den:Number(a1d)};
}
