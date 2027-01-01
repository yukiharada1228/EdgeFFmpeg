// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe -show_streams/-show_format fields of an MPEG-TS input in the default
// writer layout, adapted from FFmpeg 9.0.2 fftools/ffprobe.c show_stream and
// show_format at 946fcce07b6dcd0331c8cc609192aeff5e1924f8 (coded size is the
// opened decoder context's, i.e. the stream size), with the H.264
// decoder-derived values (libavcodec/h264_slice.c, h2645_vui.c, h264_parse.c
// ff_h264_get_profile) and libavcodec/codec_par.c ff_make_codec_str. The
// stream fields come from MpegTsInput (find_stream_info and the PTS duration
// estimate). See ../NOTICE-MPEGTS.
import type {Rational} from '@edge-ffmpeg/avutil';
import {MpegTsError} from './mpegts-input-ts.js';
import type {TsInputInfo,TsStreamInfo} from './mpegts-input-demux.js';
const DISPOSITIONS=['default','dub','original','comment','lyrics','karaoke','forced','hearing_impaired','visual_impaired','clean_effects','attached_pic','timed_thumbnails','non_diegetic','captions','descriptions','metadata','dependent','still_image','multilayer'];
const PROFILES:Readonly<Record<number,string>>={66:'Baseline',[66|0x200]:'Constrained Baseline',77:'Main',88:'Extended',100:'High',110:'High 10',[110|0x800]:'High 10 Intra',122:'High 4:2:2',[122|0x800]:'High 4:2:2 Intra',244:'High 4:4:4 Predictive',[244|0x800]:'High 4:4:4 Intra',44:'CAVLC 4:4:4'};
const CHROMA_LOCATIONS=['unspecified','left','center','topleft','top','bottomleft','bottom'];
const FIELD_ORDERS=['unknown','progressive','tt','bb','tb','bt'];
const LONG_NAMES:Readonly<Record<string,string>>={h264:'H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10',mp3:'MP3 (MPEG audio layer 3)',mp2:'MP2 (MPEG audio layer 2)',mp1:'MP1 (MPEG audio layer 1)'};
/** "%f" of a timestamp in seconds. */
function seconds(value:bigint,timeBase:Rational):string{return (Number(value)*Number(timeBase.num)/Number(timeBase.den)).toFixed(6);}
const hex2=(n:number)=>n.toString(16).padStart(2,'0');
/** The [STREAM] sections (default writer) of every stream. */
export function mpegTsStreamSections(info:TsInputInfo):string{
 let text='';
 for(const stream of info.streams){
  if(!stream.supported)throw new MpegTsError('unsupported',`ffprobe fields of MPEG-TS ${stream.codec} streams (stream type 0x${stream.streamType.toString(16)}) are not implemented`);
  const lines:string[]=[`index=${stream.index}`,`codec_name=${stream.video?'h264':stream.audio!.codec}`,`codec_long_name=${LONG_NAMES[stream.video?'h264':stream.audio!.codec]}`];
  const tag=`codec_tag_string=[${stream.streamType}][0][0][0]`,tagHex=`codec_tag=0x${stream.streamType.toString(16).padStart(4,'0')}`;
  if(stream.video){
   const v=stream.video,sps=v.sps,profile=PROFILES[v.profile];
   if(profile===undefined)throw new MpegTsError('unsupported',`ffprobe H.264 profile ${v.profile} is not implemented`);
   if(sps.colourDescription)throw new MpegTsError('unsupported','ffprobe fields of H.264 streams with a VUI colour description are not implemented');
   const sar=sps.sar.num&&sps.sar.den?`${sps.sar.num}:${sps.sar.den}`:'N/A',dar=sps.sar.num&&sps.sar.den?darOf(v.width,v.height,sps.sar):'N/A';
   lines.push(`profile=${profile}`,'codec_type=video',tag,tagHex,`mime_codec_string=avc1.${hex2(sps.profileIdc)}${hex2(sps.constraintFlags)}${hex2(sps.levelIdc)}`,`width=${v.width}`,`height=${v.height}`,`coded_width=${v.width}`,`coded_height=${v.height}`,`has_b_frames=${v.hasBFrames}`,`sample_aspect_ratio=${sar}`,`display_aspect_ratio=${dar}`,`pix_fmt=${sps.videoSignalType&&sps.fullRange?'yuvj420p':'yuv420p'}`,`level=${v.level}`,`color_range=${sps.videoSignalType?(sps.fullRange?'pc':'tv'):'unknown'}`,'color_space=unknown','color_transfer=unknown','color_primaries=unknown',`chroma_location=${CHROMA_LOCATIONS[sps.chromaLocation]}`,`field_order=${FIELD_ORDERS[v.fieldOrder]}`,'is_avc=false','nal_length_size=0',`ts_id=${info.transportStreamId}`,`ts_packetsize=${info.packetSize}`,`id=0x${stream.pid.toString(16)}`,`r_frame_rate=${v.rFrameRate.num}/${v.rFrameRate.den}`,`avg_frame_rate=${v.avgFrameRate.num}/${v.avgFrameRate.den}`);
  }else{
   const a=stream.audio!;
   lines.push('profile=unknown','codec_type=audio',tag,tagHex,`mime_codec_string=mp4a.40.${a.codec==='mp3'?34:a.codec==='mp2'?33:32}`,'sample_fmt=fltp',`sample_rate=${a.sampleRate}`,`channels=${a.channels}`,`channel_layout=${a.channels===1?'mono':'stereo'}`,'bits_per_sample=0','initial_padding=0',`ts_id=${info.transportStreamId}`,`ts_packetsize=${info.packetSize}`,`id=0x${stream.pid.toString(16)}`,'r_frame_rate=0/0','avg_frame_rate=0/0');
  }
  lines.push(`time_base=${stream.timeBase.num}/${stream.timeBase.den}`,...timing(stream),`bit_rate=${stream.audio&&stream.audio.bitRate>0?stream.audio.bitRate:'N/A'}`,'max_bit_rate=N/A',`bits_per_raw_sample=${stream.video?stream.video.sps.bitDepth:'N/A'}`,'nb_frames=N/A','nb_read_frames=N/A','nb_read_packets=N/A');
  if(stream.video?.extradata)lines.push(`extradata_size=${stream.video.extradata.length}`);
  for(const name of DISPOSITIONS)lines.push(`DISPOSITION:${name}=0`);
  if(stream.language!==null)lines.push(`TAG:language=${stream.language}`);
  text+='[STREAM]\n'+lines.join('\n')+'\n[/STREAM]\n';
 }
 return text;
}
function timing(stream:TsStreamInfo):string[]{return [`start_pts=${stream.startTime??'N/A'}`,`start_time=${stream.startTime===null?'N/A':seconds(stream.startTime,stream.timeBase)}`,`duration_ts=${stream.duration??'N/A'}`,`duration=${stream.duration===null?'N/A':seconds(stream.duration,stream.timeBase)}`];}
function darOf(width:number,height:number,sar:{num:number;den:number}):string{let n=BigInt(width)*BigInt(sar.num),d=BigInt(height)*BigInt(sar.den);let a=n,b=d;while(b){[a,b]=[b,a%b];}n/=a;d/=a;return `${n}:${d}`;}
/** The [FORMAT] section (default writer, no tags). */
export function mpegTsFormatSection(info:TsInputInfo,filename:string):string{
 if(info.streams.some(stream=>!stream.supported))throw new MpegTsError('unsupported','ffprobe format timing of MPEG-TS inputs with unanalyzed streams is not implemented (their start times and durations take part)');
 const us={num:1n,den:1000000n};
 const lines=[`filename=${filename}`,`nb_streams=${info.streams.length}`,`nb_programs=${info.programNumber===null?0:1}`,'nb_stream_groups=0','format_name=mpegts','format_long_name=MPEG-TS (MPEG-2 Transport Stream)',`start_time=${info.startTime===null?'N/A':seconds(info.startTime,us)}`,`duration=${info.duration===null?'N/A':seconds(info.duration,us)}`,`size=${info.size}`,`bit_rate=${info.bitRate??'N/A'}`,`probe_score=${info.probeScore}`];
 return '[FORMAT]\n'+lines.join('\n')+'\n[/FORMAT]\n';
}
