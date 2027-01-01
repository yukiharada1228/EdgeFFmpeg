// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of scoped Ogg inputs: libavformat/oggdec.c (ogg_read_header, ogg_get_length and the flac, vorbis and
// opus stream parameters), demux.c (find_stream_info's start times, estimate_timings), the decoders' sample formats
// and layouts, and fftools/ffprobe.c show_packet with print_pkt_side_data for -show_packets. See NOTICE-FFPROBE and
// ../../NOTICE-OGG.
import {OggDemuxError,demuxOgg} from '@edge-ffmpeg/containers';
import type {OggFile} from '@edge-ffmpeg/containers';
import {FLAC_CODEC} from './codecs.js';
import {Dict} from './dict.js';
import {ProbeInvalidData} from './io.js';
import type {ProbeReader} from './io.js';
import {FFprobeRefusal} from './options.js';
import {AV_NOPTS_VALUE} from './show.js';
import type {ProbeStream} from './show.js';
import {estimateTimings} from './timing.js';
import type {FormatTiming,StreamTiming} from './timing.js';
import type {ProbedFile} from './wav.js';
import {OggTimingRefusal,oggDemuxClock} from '../ogg-input-timing.js';
import type {OggDemuxedPacket} from '../ogg-input-timing.js';
import {planOggStream} from '../ogg-input.js';

/** One packet row of -show_packets. */
export interface ProbePacket {
  readonly streamIndex:number;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly size:number;readonly pos:bigint;readonly flags:number;
  /** Tags unpacked from AV_PKT_DATA_STRINGS_METADATA (byte strings), when present. */
  readonly tags:Dict|null;
  readonly sideData:readonly ({readonly type:'Skip Samples';readonly skip:number;readonly discard:number;readonly skipReason:number;readonly discardReason:number}|{readonly type:'Strings Metadata'|'New Extradata'})[];
}
export interface ProbedOggFile extends ProbedFile {readonly packets:readonly ProbePacket[]}

const CODECS={flac:{name:FLAC_CODEC.name,longName:FLAC_CODEC.longName},vorbis:{name:'vorbis',longName:'Vorbis'},opus:{name:'opus',longName:'Opus (Opus Interactive Audio Codec)'}} as const;
const dict=(entries:readonly {readonly key:string;readonly value:string}[])=>{const out=new Dict();for(const entry of entries)out.entries.push({key:entry.key,value:entry.value});return out.count?out:null;};
/** av_packet_unpack_dictionary: NUL-separated key/value pairs. */
function unpack(data:Uint8Array):Dict|null{
  const out=new Dict();let at=0;
  const next=()=>{const end=data.indexOf(0,at);if(end<0)return null;let text='';for(let i=at;i<end;i++)text+=String.fromCharCode(data[i]!);at=end+1;return text;};
  while(at<data.length){const key=next(),value=next();if(key===null||value===null)break;out.set(key,value);}
  return out.count?out:null;
}

export async function probeOgg(reader:ProbeReader,probeScore:number):Promise<ProbedOggFile>{
  const bytes=await reader.read(0n,Number(reader.size));
  let file:OggFile;
  try{file=demuxOgg(bytes,reader.signal?{signal:reader.signal}:{});}
  catch(error){
    if(error instanceof OggDemuxError){if(error.eof)throw new ProbeInvalidData(null,'ogg','End of file');if(error.code==='invalid-data')throw new ProbeInvalidData(null,'ogg');throw new FFprobeRefusal(`Ogg input is not supported by the ffprobe port: ${error.message}`);}
    throw error;
  }
  if(file.streams.length!==1)throw new FFprobeRefusal('Ogg inputs with a skeleton or several logical streams are not supported by the ffprobe port');
  let plan:ReturnType<typeof planOggStream>,clock:ReturnType<typeof oggDemuxClock>;
  try{
    plan=planOggStream(file);
    clock=oggDemuxClock(file.packets.filter(packet=>packet.stream===plan.index),{codec:plan.codec,timeBase:plan.timeBase,decoderSampleRate:plan.sampleRate},file.streams[plan.index]!.startTime);
  }catch(error){
    if(error instanceof OggTimingRefusal)throw new FFprobeRefusal(error.message);
    if(error instanceof Error&&'code' in error&&(error as {code:string}).code==='unsupported-command')throw new FFprobeRefusal(error.message);
    throw error;
  }
  const oggStream=file.streams[plan.index]!,codec=CODECS[plan.codec];
  const tb={num:Number(plan.timeBase.num),den:Number(plan.timeBase.den)};
  const bitRate=plan.codec==='vorbis'?oggStream.bitRate:0n;
  const stream:ProbeStream={index:plan.index,codecName:codec.name,codecLongName:codec.longName,profile:null,codecType:'audio',codecTag:0,mimeCodecString:plan.codec,
    audio:{sampleFormat:plan.codec==='flac'?(plan.bitsPerRawSample>16?'s32':'s16'):'fltp',sampleRate:plan.sampleRate,channels:plan.channels,channelLayout:plan.layoutName,bitsPerSample:0,initialPadding:plan.initialPadding},
    rFrameRate:{num:0,den:0},avgFrameRate:{num:0,den:0},timeBase:tb,startTime:AV_NOPTS_VALUE,duration:AV_NOPTS_VALUE,bitRate,bitsPerRawSample:plan.bitsPerRawSample,nbFrames:0n,
    extradataSize:plan.extradata.length,disposition:0,tags:dict(plan.metadata)};
  const timings:StreamTiming[]=[{timeBase:tb,startTime:clock.startTime??AV_NOPTS_VALUE,duration:oggStream.duration??AV_NOPTS_VALUE,bitRate}];
  const timing:FormatTiming={startTime:AV_NOPTS_VALUE,duration:AV_NOPTS_VALUE,bitRate:0n};
  estimateTimings(timings,timing,reader.size,file.dataOffset);
  Object.assign(stream,{startTime:timings[0]!.startTime,duration:timings[0]!.duration,bitRate:timings[0]!.bitRate});
  const packets=clock.packets.map((packet:OggDemuxedPacket):ProbePacket=>({streamIndex:plan.index,pts:packet.pts,dts:packet.dts,duration:packet.duration,size:packet.data.length,pos:packet.pos,flags:packet.flags,
    tags:(()=>{const side=packet.sideData.find(entry=>entry.type==='strings-metadata');return side&&side.data.length?unpack(side.data):null;})(),
    sideData:packet.sideData.map(side=>{
      if(side.type==='skip-samples'){const view=new DataView(side.data.buffer,side.data.byteOffset,side.data.byteLength);return {type:'Skip Samples' as const,skip:view.getUint32(0,true),discard:view.getUint32(4,true),skipReason:side.data[8]!,discardReason:side.data[9]!};}
      return {type:side.type==='strings-metadata'?'Strings Metadata' as const:'New Extradata' as const};
    })}));
  return {streams:[stream],format:{nbStreams:1,formatName:'ogg',formatLongName:'Ogg',startTime:timing.startTime,duration:timing.duration,size:reader.size,bitRate:timing.bitRate,probeScore,tags:null},packets};
}
