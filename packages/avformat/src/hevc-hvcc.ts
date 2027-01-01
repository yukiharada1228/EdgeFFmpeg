// SPDX-License-Identifier: LGPL-2.1-or-later
// HEVCDecoderConfigurationRecord (hvcC) writing for HEVC stream copy, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/hevc.c (ff_isom_write_hvcc / write_configuration_record,
// hvcc_add_nal_unit, hvcc_parse_vps, hvcc_parse_sps, hvcc_parse_pps, hvcc_parse_ptl, hvcc_update_ptl, hvcc_parse_vui,
// skip_hrd_parameters, parse_rps, skip_scaling_list_data, hvcc_write) and libavformat/nal.c ff_nal_unit_extract_rbsp.
// movenc.c writes the record with ps_array_completeness for hvc1 sample entries only; matroskaenc.c never sets it.
// Copyright (c) 2014 Tim Walker. See ../NOTICE-HEVC-RAW-MUXER.
import {H2645BitReader as BitReader} from '@edge-ffmpeg/avcodec';
import {annexBUnits} from './avc-annexb.js';

export class HvccConfigurationError extends Error {}
const MAX_SPATIAL_SEGMENTATION=4096,VPS=0,SPS=1,PPS=2;
const ARRAY_TYPES=[32,33,34,39,40];

interface Nal {readonly data:Uint8Array;layerId:number;parameterSetId:number;vpsMaxSubLayersMinus1:number}
interface Hvcc {
  profileSpace:number;tierFlag:number;profileIdc:number;compatibility:number;constraint:bigint;levelIdc:number;minSpatialSegmentation:number;parallelismType:number;
  chromaFormat:number;bitDepthLumaMinus8:number;bitDepthChromaMinus8:number;numTemporalLayers:number;temporalIdNested:number;lengthSizeMinusOne:number;
  arrays:{completeness:number;type:number;nals:Nal[]}[];
}
function hvccInit():Hvcc{
  return {profileSpace:0,tierFlag:0,profileIdc:0,compatibility:0xffffffff,constraint:0xffffffffffffn,levelIdc:0,minSpatialSegmentation:MAX_SPATIAL_SEGMENTATION+1,parallelismType:0,
    chromaFormat:0,bitDepthLumaMinus8:0,bitDepthChromaMinus8:0,numTemporalLayers:0,temporalIdNested:0,lengthSizeMinusOne:3,arrays:ARRAY_TYPES.map(()=>({completeness:0,type:0,nals:[]}))};
}
/** ff_nal_unit_extract_rbsp with a 2-byte header. */
function extractRbsp(src:Uint8Array):Uint8Array{
  const out=new Uint8Array(src.length);let i=0,len=0;
  while(i<2&&i<src.length)out[len++]=src[i++]!;
  while(i+2<src.length){if(!src[i]&&!src[i+1]&&src[i+2]===3){out[len++]=src[i++]!;out[len++]=src[i++]!;i++;}else out[len++]=src[i++]!;}
  while(i<src.length)out[len++]=src[i++]!;
  return out.subarray(0,len);
}
const bits64=(gb:BitReader,count:number):bigint=>{let value=0n;for(let i=0;i<count;i+=16){const n=Math.min(16,count-i);value=(value<<BigInt(n))|BigInt(gb.bits(n));}return value;};
function updatePtl(h:Hvcc,ptl:{space:number;tier:number;idc:number;compatibility:number;constraint:bigint;level:number}){
  h.profileSpace=ptl.space;
  if(h.tierFlag<ptl.tier)h.levelIdc=ptl.level;else h.levelIdc=Math.max(h.levelIdc,ptl.level);
  h.tierFlag=Math.max(h.tierFlag,ptl.tier);
  h.profileIdc=Math.max(h.profileIdc,ptl.idc);
  h.compatibility=(h.compatibility&ptl.compatibility)>>>0;
  h.constraint&=ptl.constraint;
}
function parsePtl(gb:BitReader,h:Hvcc,maxSubLayersMinus1:number){
  updatePtl(h,{space:gb.bits(2),tier:gb.bit(),idc:gb.bits(5),compatibility:gb.long(32),constraint:bits64(gb,48),level:gb.bits(8)});
  const profile:number[]=[],level:number[]=[];
  for(let i=0;i<maxSubLayersMinus1;i++){profile.push(gb.bit());level.push(gb.bit());}
  if(maxSubLayersMinus1>0)for(let i=maxSubLayersMinus1;i<8;i++)gb.skip(2);
  for(let i=0;i<maxSubLayersMinus1;i++){if(profile[i]){gb.skip(32);gb.skip(32);gb.skip(24);}if(level[i])gb.skip(8);}
}
function skipSubLayerHrd(gb:BitReader,cpbCntMinus1:number,subpic:number){for(let i=0;i<=cpbCntMinus1;i++){gb.ueLong();gb.ueLong();if(subpic){gb.ueLong();gb.ueLong();}gb.skip(1);}}
/** skip_hrd_parameters, including its reading of elemental_duration only when fixed_pic_rate_within_cvs_flag is read as 1. */
function skipHrd(gb:BitReader,common:boolean,maxSubLayersMinus1:number):boolean{
  let subpic=0,nal=0,vcl=0;
  if(common){nal=gb.bit();vcl=gb.bit();if(nal||vcl){subpic=gb.bit();if(subpic)gb.skip(19);gb.skip(8);if(subpic)gb.skip(4);gb.skip(15);}}
  for(let i=0;i<=maxSubLayersMinus1;i++){
    let cpb=0,lowDelay=0,within=0;const general=gb.bit();
    if(!general)within=gb.bit();
    if(within)gb.ueLong();else lowDelay=gb.bit();
    if(!lowDelay){cpb=gb.ueLong();if(cpb>31)return false;}
    if(nal)skipSubLayerHrd(gb,cpb,subpic);
    if(vcl)skipSubLayerHrd(gb,cpb,subpic);
  }
  return true;
}
function parseVui(gb:BitReader,h:Hvcc,maxSubLayersMinus1:number){
  if(gb.bit()&&gb.bits(8)===255)gb.skip(32);
  if(gb.bit())gb.skip(1);
  if(gb.bit()){gb.skip(4);if(gb.bit())gb.skip(24);}
  if(gb.bit()){gb.ueLong();gb.ueLong();}
  gb.skip(3);
  if(gb.bit()){gb.ueLong();gb.ueLong();gb.ueLong();gb.ueLong();}
  if(gb.bit()){gb.skip(32);gb.skip(32);if(gb.bit())gb.ueLong();if(gb.bit())skipHrd(gb,true,maxSubLayersMinus1);}
  if(gb.bit()){gb.skip(3);const idc=gb.ueLong();h.minSpatialSegmentation=Math.min(h.minSpatialSegmentation,idc);gb.ueLong();gb.ueLong();gb.ueLong();gb.ueLong();}
}
function parseVps(gb:BitReader,nal:Nal,h:Hvcc){
  nal.parameterSetId=gb.bits(4);
  gb.bit();gb.skip(1);gb.bits(6);
  nal.vpsMaxSubLayersMinus1=gb.bits(3);
  h.numTemporalLayers=Math.max(h.numTemporalLayers,nal.vpsMaxSubLayersMinus1+1);
  gb.skip(17);
  parsePtl(gb,h,nal.vpsMaxSubLayersMinus1);
  for(let i=gb.bit()?0:nal.vpsMaxSubLayersMinus1;i<=nal.vpsMaxSubLayersMinus1;i++){gb.ue();gb.ue();gb.ue();}
  const maxLayerId=gb.bits(6),numLayerSetsMinus1=gb.ue();
  if(numLayerSetsMinus1<0)throw new HvccConfigurationError('HEVC VPS layer set count outside the get_ue_golomb range is not supported');
  gb.skip((maxLayerId+1)*numLayerSetsMinus1);
  if(gb.bit()){
    gb.skip(64);if(gb.bit())gb.ue();
    const hrd=gb.ue();
    for(let i=0;i<hrd;i++){gb.ue();const common=i>0?gb.bit()===1:true;skipHrd(gb,common,nal.vpsMaxSubLayersMinus1);}
  }
  // hvcc_parse_vps_extension (multi-layer and alpha streams) is not ported.
  if(gb.bit())throw new HvccConfigurationError('HEVC VPS extensions (hvcC multi-layer parsing) are not supported');
}
function skipScalingListData(gb:BitReader){
  for(let i=0;i<4;i++)for(let j=0;j<(i===3?2:6);j++){
    if(!gb.bit())gb.ueLong();
    else{const n=Math.min(64,1<<(4+(i<<1)));if(i>1)gb.seLong();for(let k=0;k<n;k++)gb.seLong();}
  }
}
function parseRps(gb:BitReader,idx:number,numRps:number,deltas:number[]):boolean{
  if(idx&&gb.bit()){
    if(idx>=numRps)return false;
    gb.skip(1);gb.ueLong();deltas[idx]=0;
    for(let i=0;i<=deltas[idx-1]!;i++){let use=0;const used=gb.bit();if(!used)use=gb.bit();if(used||use)deltas[idx]=(deltas[idx]!+1)>>>0;}
  }else{
    const negative=gb.ueLong(),positive=gb.ueLong();
    if((positive+negative)*2>gb.left())return false;
    deltas[idx]=(negative+positive)>>>0;
    for(let i=0;i<negative;i++){gb.ueLong();gb.skip(1);}
    for(let i=0;i<positive;i++){gb.ueLong();gb.skip(1);}
  }
  return true;
}
function parseSps(gb:BitReader,nal:Nal,h:Hvcc):boolean{
  gb.bits(4);
  const maxSubLayersMinus1=gb.bits(3);
  h.numTemporalLayers=Math.max(h.numTemporalLayers,maxSubLayersMinus1+1);
  h.temporalIdNested=gb.bit();
  parsePtl(gb,h,maxSubLayersMinus1);
  nal.parameterSetId=gb.ueLong();
  h.chromaFormat=gb.ueLong()&0xff;
  if(h.chromaFormat===3)gb.skip(1);
  gb.ueLong();gb.ueLong();
  if(gb.bit()){gb.ueLong();gb.ueLong();gb.ueLong();gb.ueLong();}
  h.bitDepthLumaMinus8=gb.ueLong()&0xff;h.bitDepthChromaMinus8=gb.ueLong()&0xff;
  const log2MaxPocLsbMinus4=gb.ueLong();
  for(let i=gb.bit()?0:maxSubLayersMinus1;i<=maxSubLayersMinus1;i++){gb.ueLong();gb.ueLong();gb.ueLong();}
  for(let i=0;i<6;i++)gb.ueLong();
  if(gb.bit()&&gb.bit())skipScalingListData(gb);
  gb.skip(1);gb.skip(1);
  if(gb.bit()){gb.skip(4);gb.skip(4);gb.ueLong();gb.ueLong();gb.skip(1);}
  const numRps=gb.ueLong();
  if(numRps>64)return false;
  const deltas=new Array<number>(64).fill(0);
  for(let i=0;i<numRps;i++)if(!parseRps(gb,i,numRps,deltas))return false;
  if(gb.bit()){const count=gb.ueLong();if(count>31)return false;for(let i=0;i<count;i++){gb.skip(Math.min(log2MaxPocLsbMinus4+4,16));gb.skip(1);}}
  gb.skip(1);gb.skip(1);
  if(gb.bit())parseVui(gb,h,maxSubLayersMinus1);
  return true;
}
function parsePps(gb:BitReader,nal:Nal,h:Hvcc){
  nal.parameterSetId=gb.ueLong();gb.ueLong();gb.skip(7);gb.ueLong();gb.ueLong();gb.seLong();gb.skip(2);
  if(gb.bit())gb.ueLong();
  gb.seLong();gb.seLong();gb.skip(4);
  const tiles=gb.bit(),entropy=gb.bit();
  h.parallelismType=entropy&&tiles?0:entropy?3:tiles?2:1;
}
/** hvcc_add_nal_unit for an Annex B unit (the parameter sets are parsed); false where it returns an error. */
function addNal(data:Uint8Array,h:Hvcc,arrayIndex:number,completeness:boolean,parse:boolean):boolean{
  const rbsp=extractRbsp(data),gb=new BitReader(rbsp,0,rbsp.length*8);
  gb.skip(1);const type=gb.bits(6),layerId=gb.bits(6);gb.skip(3);
  if(layerId>0)return true;
  const array=h.arrays[arrayIndex]!;
  if(array.nals.length>=65535)return false;
  const nal:Nal={data,layerId,parameterSetId:0,vpsMaxSubLayersMinus1:0};array.nals.push(nal);
  if(array.nals.length===1){array.type=type;if(type===32||type===33||type===34)array.completeness=completeness?1:0;}
  if(!parse)return true;
  if(type===32)parseVps(gb,nal,h);
  else if(type===33)return parseSps(gb,nal,h);
  else if(type===34)parsePps(gb,nal,h);
  return true;
}
function write(h:Hvcc,completeness:boolean):Uint8Array{
  if(h.minSpatialSegmentation>MAX_SPATIAL_SEGMENTATION)h.minSpatialSegmentation=0;
  if(!h.minSpatialSegmentation)h.parallelismType=0;
  const counts=h.arrays.map(array=>array.nals.length);
  if(completeness&&(!counts[VPS]||counts[VPS]!>16))throw new HvccConfigurationError('hvcC requires one to 16 VPS units');
  if(completeness&&(!counts[SPS]||counts[SPS]!>16||!counts[PPS]||counts[PPS]!>64))throw new HvccConfigurationError('hvcC requires SPS and PPS units');
  const bytes:number[]=[1,(h.profileSpace<<6)|(h.tierFlag<<5)|h.profileIdc];
  const c=h.compatibility;bytes.push((c>>>24)&255,(c>>>16)&255,(c>>>8)&255,c&255);
  for(let shift=40n;shift>=0n;shift-=8n)bytes.push(Number((h.constraint>>shift)&255n));
  bytes.push(h.levelIdc&255);
  const seg=(h.minSpatialSegmentation|0xf000)&0xffff;bytes.push(seg>>8,seg&255);
  bytes.push((h.parallelismType|0xfc)&255,(h.chromaFormat|0xfc)&255,(h.bitDepthLumaMinus8|0xf8)&255,(h.bitDepthChromaMinus8|0xf8)&255,0,0);
  bytes.push(((h.numTemporalLayers<<3)|(h.temporalIdNested<<2)|h.lengthSizeMinusOne)&255);
  bytes.push(counts.filter(n=>n>0).length&255);
  for(const array of h.arrays){
    if(!array.nals.length)continue;
    bytes.push(((array.completeness<<7)|(array.type&0x3f))&255,array.nals.length>>8,array.nals.length&255);
    for(const nal of array.nals){const length=nal.data.length&0xffff;bytes.push(length>>8,length&255);for(let i=0;i<length;i++)bytes.push(nal.data[i]!);}
  }
  return new Uint8Array(bytes);
}

/** ff_isom_write_hvcc on Annex B extradata (the raw hevc demuxer's VPS/SPS/PPS). */
export function isomHvcConfiguration(data:Uint8Array,psArrayCompleteness:boolean):Uint8Array{
  if(data.length<6)throw new HvccConfigurationError('Extradata too short for an hvcC record');
  if(data[0]===1)throw new HvccConfigurationError('hvcC-formatted extradata is not supported by this route');
  const rb24=(data[0]!<<16)|(data[1]!<<8)|data[2]!;
  if(!(rb24===1||rb24===0&&data[3]===1))throw new HvccConfigurationError('Extradata without an Annex B start code');
  const h=hvccInit();
  for(const [offset,size] of annexBUnits(data)){
    if(size<1)continue;
    const unit=data.subarray(offset,offset+size),type=(unit[0]!>>1)&0x3f,index=ARRAY_TYPES.indexOf(type);
    if(index<0)continue;
    if(!addNal(unit,h,index,psArrayCompleteness,true))throw new HvccConfigurationError('Invalid HEVC parameter set in extradata');
  }
  return write(h,psArrayCompleteness);
}
