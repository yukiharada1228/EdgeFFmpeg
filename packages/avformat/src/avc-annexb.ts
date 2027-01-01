// SPDX-License-Identifier: LGPL-2.1-or-later
// Annex B to ISO BMFF conversion for H.264 stream copy, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/nal.c (ff_nal_find_startcode,
// nal_parse_units: 4-byte NAL lengths with leading and trailing zero bytes
// dropped) and libavformat/avc.c (ff_isom_write_avcc, the high-profile tail from
// ff_avc_decode_sps). Copyright (c) 2006 Baptiste Coudurier. See
// ../NOTICE-H264-RAW-DEMUXER.
import {parseH264Sps} from './mpegts-input-parse.js';

export class AvcConfigurationError extends Error {}

/** ff_nal_find_startcode: the first 00 00 01 at or after `from` (backed up over one preceding zero), or `end`. */
function findStartCode(buf:Uint8Array,from:number,end:number):number{
 let at=end;
 for(let i=from;i+2<end;i++)if(buf[i]===0&&buf[i+1]===0&&buf[i+2]===1){at=i;break;}
 if(from<at&&at<end&&!buf[at-1])at--;
 return at;
}
/** nal_parse_units: each NAL unit of an Annex B buffer as [offset, size] (zero bytes around units removed). */
export function annexBUnits(buf:Uint8Array):[number,number][]{
 const end=buf.length,units:[number,number][]=[];
 let start=findStartCode(buf,0,end);
 for(;;){
  while(start<end&&!buf[start++]);
  if(start===end)break;
  const next=findStartCode(buf,start,end);let size=next-start;
  while(size>0&&buf[start+size-1]===0)size--;
  units.push([start,size]);
  start=next;
 }
 return units;
}
/** ff_nal_parse_units_buf: the Annex B buffer with every unit prefixed by its 32-bit big-endian size. */
export function annexBToLengthPrefixed(buf:Uint8Array):Uint8Array{
 const units=annexBUnits(buf),out=new Uint8Array(units.reduce((n,[,size])=>n+4+size,0)),view=new DataView(out.buffer);let at=0;
 for(const [offset,size] of units){view.setUint32(at,size);out.set(buf.subarray(offset,offset+size),at+4);at+=4+size;}
 return out;
}
/**
 * ff_isom_write_avcc: an AVCDecoderConfigurationRecord from Annex B extradata (SPS, PPS and SPS extension units in
 * order; lengthSizeMinusOne 3), or the input itself when it does not start with a start code. Failures are
 * AVERROR_INVALIDDATA.
 */
export function isomAvcConfiguration(data:Uint8Array):Uint8Array{
 if(data.length<=6)throw new AvcConfigurationError('Invalid H.264 extradata');
 const startCode=data[0]===0&&data[1]===0&&(data[2]===1||data[2]===0&&data[3]===1);
 if(!startCode)return data.slice();
 const units=annexBToLengthPrefixed(data),view=new DataView(units.buffer,units.byteOffset,units.byteLength);
 const sps:number[]=[],pps:number[]=[],ext:number[]=[];let nbSps=0,nbPps=0,nbExt=0,firstSps:Uint8Array|null=null;
 for(let at=0;units.length-at>4;){
  const size=Math.min(view.getUint32(at),units.length-at-4);at+=4;
  const unit=units.subarray(at,at+size),type=unit[0]!&0x1f,entry=[size>>8&255,size&255,...unit];
  if(type===7){if(size>65535||++nbSps>=32)throw new AvcConfigurationError('Invalid H.264 SPS in extradata');firstSps??=unit;sps.push(...entry);}
  else if(type===8){if(size>65535||++nbPps>=256)throw new AvcConfigurationError('Invalid H.264 PPS in extradata');pps.push(...entry);}
  else if(type===13){if(size>65535||++nbExt>=256)throw new AvcConfigurationError('Invalid H.264 SPS extension in extradata');ext.push(...entry);}
  at+=size;
 }
 if(sps.length<6||!pps.length)throw new AvcConfigurationError('H.264 extradata without an SPS and a PPS');
 const out=[1,sps[3]!,sps[4]!,sps[5]!,0xff,0xe0|nbSps,...sps,nbPps,...pps];
 if(sps[3]!==66&&sps[3]!==77&&sps[3]!==88){
  // ff_avc_decode_sps from the profile byte of the first SPS: chroma_format_idc and the luma/chroma bit depths.
  let parsed;try{parsed=parseH264Sps(firstSps!);}catch(error){throw new AvcConfigurationError(error instanceof Error?error.message:'Invalid H.264 SPS');}
  out.push(0xfc|parsed.chromaFormatIdc,0xf8|(parsed.bitDepth-8),0xf8|(parsed.bitDepth-8),nbExt,...ext);
 }
 return Uint8Array.from(out);
}
