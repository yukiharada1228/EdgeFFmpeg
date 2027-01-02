// SPDX-License-Identifier: LGPL-2.1-or-later
// The container-derived fields of fftools/ffprobe.c show_stream/show_format (JSON writer) for an ASF input
// (pinned FFmpeg 946fcce0). See NOTICE-ASF.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {asfCodecLongNames,asfBitsPerSample} from '@edge-ffmpeg/containers';
import {channelLayoutName,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {openAsfDemux} from './demux.js';
import type {AsfDemuxOptions} from './demux.js';
/** Tags keep AVDictionary order and the duplicated keys ff_metadata_conv can produce, as the JSON writer prints them. */
export type AsfProbeValue=string|number|Readonly<Record<string,number>>|readonly (readonly [string,string])[];
export interface AsfProbeResult {readonly streams:readonly Readonly<Record<string,AsfProbeValue>>[];readonly format:Readonly<Record<string,AsfProbeValue>>}
/**
 * ffprobe fields this port does not produce because native fills them from the opened decoder (or not at all for
 * these inputs); a differential comparison checks every other native field.
 */
export const asfProbeDecoderFields:readonly string[]=Object.freeze(['profile','coded_width','coded_height','closed_captions','film_grain','pix_fmt','level','color_range','color_space','color_transfer','color_primaries','chroma_location','field_order','refs','sample_fmt','bits_per_raw_sample','nb_frames','nb_read_frames','nb_read_packets']);
const dispositionKeys=['default','dub','original','comment','lyrics','karaoke','forced','hearing_impaired','visual_impaired','clean_effects','attached_pic','timed_thumbnails','non_diegetic','captions','descriptions','metadata','dependent','still_image','multilayer'];
/** av_fourcc_make_string */
function fourcc(tag:number):string{let out='';for(let i=0;i<4;i++){const c=tag>>>(8*i)&0xff;out+=/[A-Za-z0-9 ._-]/.test(String.fromCharCode(c))&&c<0x80?String.fromCharCode(c):`[${c}]`;}return out;}
/** print_time: ts * av_q2d(tb) with "%f". */
const seconds=(ts:bigint,den:number)=>(Number(ts)*(1/den)).toFixed(6);
function tags(entries:readonly (readonly [string,string])[]):readonly (readonly [string,string])[]|null{return entries.length?Object.freeze(entries.map(entry=>Object.freeze([entry[0],entry[1]] as const))):null;}
/** `ffprobe -show_format -show_streams -of json` for the fields the demuxer and avformat_find_stream_info determine. */
export async function probeAsfInput(source:ReadHandle,filename:string,options:AsfDemuxOptions):Promise<AsfProbeResult>{
  const demux=await openAsfDemux(source,options);
  const streams=demux.streams.map(st=>{
    const h=st.header,out:Record<string,AsfProbeValue>={index:st.index,codec_name:h.codec,codec_long_name:asfCodecLongNames[h.codec],codec_type:h.type,codec_tag_string:fourcc(h.codecTag),codec_tag:'0x'+h.codecTag.toString(16).padStart(4,'0')};
    if(h.type==='video'){
      out.width=h.width;out.height=h.height;out.has_b_frames=0;
      const sar=h.sampleAspectRatio;
      if(sar.num){const dar=reduceBoundedRational(BigInt(h.width)*BigInt(sar.num),BigInt(h.height)*BigInt(sar.den),1024n*1024n);out.sample_aspect_ratio=`${sar.num}:${sar.den}`;out.display_aspect_ratio=`${dar.num}:${dar.den}`;}
    }else{
      out.sample_rate=String(h.sampleRate);out.channels=h.channels;
      if(h.channelMask!==null)out.channel_layout=channelLayoutName(h.channelMask);
      out.bits_per_sample=asfBitsPerSample(h.codec);out.initial_padding=0;
    }
    out.r_frame_rate=`${st.rFrameRate.num}/${st.rFrameRate.den}`;out.avg_frame_rate=`${st.avgFrameRate.num}/${st.avgFrameRate.den}`;out.time_base='1/1000';
    if(st.startTime!==null){out.start_pts=Number(st.startTime);out.start_time=seconds(st.startTime,1000);}
    if(st.duration!==null){out.duration_ts=Number(st.duration);out.duration=seconds(st.duration,1000);}
    if(st.bitRate>0n)out.bit_rate=String(st.bitRate);
    if(h.extradata?.length)out.extradata_size=h.extradata.length;
    out.disposition=Object.fromEntries(dispositionKeys.map(key=>[key,0]));
    const streamTags=tags(h.metadata);if(streamTags)out.tags=streamTags;
    return Object.freeze(out);
  });
  const format:Record<string,AsfProbeValue>={filename,nb_streams:streams.length,nb_programs:0,nb_stream_groups:0,format_name:'asf',format_long_name:'ASF (Advanced / Active Streaming Format)'};
  if(demux.startTime!==null)format.start_time=seconds(demux.startTime,1000000);
  if(demux.duration!==null)format.duration=seconds(demux.duration,1000000);
  format.size=String(demux.input.size);
  if(demux.bitRate>0n)format.bit_rate=String(demux.bitRate);
  format.probe_score=100;
  const formatTags=tags(demux.input.header.metadata);if(formatTags)format.tags=formatTags;
  return Object.freeze({streams:Object.freeze(streams),format:Object.freeze(format)});
}
