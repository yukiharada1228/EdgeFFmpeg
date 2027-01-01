// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of scoped Matroska audio inputs: libavformat/matroskadec.c (matroska_read_header's duration,
// metadata and stream parameters), demux.c (find_stream_info's start times and decoder bit rate, estimate_timings)
// and the PCM/FLAC decoders' sample formats and layouts; see NOTICE-FFPROBE and ../../NOTICE-MATROSKA-INPUT.
import {channelLayoutName,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {MatroskaDemuxError,openMatroskaFile} from '@edge-ffmpeg/containers';
import type {MatroskaFile} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';
import {audioCodecs,FLAC_CODEC} from './codecs.js';
import {Dict} from './dict.js';
import {ProbeInvalidData,utf8ByteString} from './io.js';
import type {ProbeReader} from './io.js';
import {FFprobeRefusal} from './options.js';
import {AV_NOPTS_VALUE} from './show.js';
import type {ProbeStream} from './show.js';
import {estimateTimings} from './timing.js';
import type {FormatTiming,StreamTiming} from './timing.js';
import type {ProbedFile} from './wav.js';
import {MatroskaTimingRefusal,matroskaDemuxClock,matroskaStreamStartTimes} from '../matroska-input-timing.js';
import type {MatroskaParsedFrame,MatroskaTimingStream} from '../matroska-input-timing.js';
import {flacChannelMask} from '../matroska-input.js';
import {OpusDecoder,OpusHeaderError,VorbisDecoder,VorbisError} from '@edge-ffmpeg/avcodec';
import {opusChannelMask} from '../opus-frames.js';
import {AV_ROUND_NEAR_INF,rescaleQRounding} from '@edge-ffmpeg/avutil';

/** AVStream disposition bits matroska_parse_tracks sets. */
const DEFAULT=1,DUB=2,ORIGINAL=4,COMMENT=8,FORCED=0x40,HEARING_IMPAIRED=0x80,VISUAL_IMPAIRED=0x100;
const FLAC_LAYOUTS=[0x4n,0x3n,0x7n,0x33n,0x37n,0x3fn,0x70fn,0x63fn];
const dict=(entries:readonly (readonly [string,string])[])=>{const out=new Dict();for(const [key,value] of entries)out.entries.push({key:utf8ByteString(key),value:utf8ByteString(value)});return out.count?out:null;};

export async function probeMatroska(reader:ProbeReader,probeScore:number):Promise<ProbedFile>{
  const handle:ReadHandle={size:reader.size,readAt:(offset,length)=>reader.read(offset,length)};
  let file:MatroskaFile;
  try{file=await openMatroskaFile(handle,{maxReadBytes:reader.maxReadBytes,...(reader.signal?{signal:reader.signal}:{})});}
  catch(error){
    if(error instanceof MatroskaDemuxError){if(error.code==='invalid-data')throw new ProbeInvalidData(error.message==='EBML header parsing failed'?'EBML header parsing failed':null,'matroska,webm');throw new FFprobeRefusal(`Matroska input is not supported by the ffprobe port: ${error.message}`);}
    throw error;
  }
  // A single A_VORBIS track: the vorbis decoder's parameters, CodecDelay as initial_padding (DiscardPadding only trims).
  if(file.tracks.length===1&&file.tracks[0]!.type==='audio'&&file.tracks[0]!.codecId==='A_VORBIS'&&!file.blockAdditions&&!file.unknownTrackBlocks&&!file.attachments)return probeMatroskaVorbis(file,reader,probeScore);
  // A single A_OPUS track likewise: the opus decoder's layout, 48 kHz, CodecDelay as initial_padding at 48 kHz.
  if(file.tracks.length===1&&file.tracks[0]!.type==='audio'&&file.tracks[0]!.codecId==='A_OPUS'&&!file.blockAdditions&&!file.unknownTrackBlocks&&!file.attachments)return probeMatroskaVorbis(file,reader,probeScore,'opus');
  if(file.webm)throw new FFprobeRefusal('WebM input is not supported by the ffprobe port');
  if(file.attachments)throw new FFprobeRefusal('Matroska attachments are not supported by the ffprobe port');
  if(file.discardPadding||file.blockAdditions||file.unknownTrackBlocks)throw new FFprobeRefusal('Matroska DiscardPadding, BlockAdditions and unknown track numbers are not supported by the ffprobe port');
  const streams:ProbeStream[]=[],timings:StreamTiming[]=[],timingStreams:MatroskaTimingStream[]=[];
  for(const track of file.tracks){
    if(track.type!=='audio')throw new FFprobeRefusal(`Matroska ${track.type} streams are not supported by the ffprobe port (its video stream fields are not ported)`);
    if(track.unsupportedEncoding||track.timeScale!==1||track.codecDelay||track.seekPreRoll||track.maxBlockAdditionId||track.blockAdditionMappings)throw new FFprobeRefusal('Matroska content encodings, TrackTimecodeScale, CodecDelay, SeekPreRoll and block additions are not supported by the ffprobe port');
    const audio=track.audio!,sampleRate=Math.trunc(audio.outputSamplingFrequency),channels=Number(audio.channels);
    if(!(sampleRate>0)||channels<1||channels>8||audio.outputSamplingFrequency!==audio.samplingFrequency)throw new FFprobeRefusal('Matroska audio without a plain sampling frequency or with more than eight channels is not supported by the ffprobe port');
    const reduced=reduceBoundedRational(file.timecodeScale,1000000000n),tb={num:Number(reduced.num),den:Number(reduced.den)},timeBase={num:reduced.num,den:reduced.den},prefixBytes=track.stripPrefix?.length??0;
    let disposition=(track.flagDefault?DEFAULT:0)|(track.flagForced?FORCED:0)|(track.flagComment?COMMENT:0)|(track.flagHearingImpaired?HEARING_IMPAIRED:0)|(track.flagVisualImpaired?VISUAL_IMPAIRED:0);
    if(track.flagOriginal!==null)disposition|=track.flagOriginal?ORIGINAL:DUB;
    const common={index:track.index,profile:null,codecType:'audio' as const,codecTag:0,rFrameRate:{num:0,den:0},avgFrameRate:{num:0,den:0},timeBase:tb,startTime:AV_NOPTS_VALUE,duration:AV_NOPTS_VALUE,nbFrames:0n,disposition,tags:dict(track.metadata)};
    if(track.codec==='flac'){
      const priv=track.codecPrivate;
      if(priv.length<42||(priv[4]!&0x7f)!==0)throw new FFprobeRefusal('Matroska A_FLAC without STREAMINFO CodecPrivate is not supported by the ffprobe port');
      const info=priv.subarray(8,42),bps=(((info[12]!&1)<<4)|(info[13]!>>4))+1,streamChannels=((info[12]!>>1)&7)+1,streamRate=(info[10]!<<12)|(info[11]!<<4)|(info[12]!>>4);
      if(streamChannels!==channels||streamRate!==sampleRate)throw new FFprobeRefusal('Matroska FLAC whose STREAMINFO disagrees with the track is not supported by the ffprobe port');
      const mask=flacChannelMask(priv.subarray(42)),layout=mask!==null&&mask.toString(2).replaceAll('0','').length===channels?mask:FLAC_LAYOUTS[channels-1]!;
      streams.push({...common,codecName:FLAC_CODEC.name,codecLongName:FLAC_CODEC.longName,mimeCodecString:'flac',audio:{sampleFormat:bps>16?'s32':'s16',sampleRate,channels,channelLayout:channelLayoutName(layout),bitsPerSample:0,initialPadding:0},bitRate:0n,bitsPerRawSample:bps,extradataSize:34});
      timingStreams.push({kind:'audio',codec:'flac',timeBase,sampleRate,pcmFrameBytes:0,prefixBytes,avgFrameRate:null});
    }else{
      const codec=audioCodecs.get(track.codec);
      if(!codec||!['pcm_s16le','pcm_s24le','pcm_s32le','pcm_u8','pcm_s16be','pcm_s24be','pcm_s32be','pcm_f32le','pcm_f64le'].includes(track.codec))throw new FFprobeRefusal(`Matroska codec ${JSON.stringify(track.codecId)} is not supported by the ffprobe port`);
      // The PCM decoder leaves the Matroska layout unspecified; find_stream_info copies get_bit_rate() back.
      streams.push({...common,codecName:codec!.name,codecLongName:codec!.longName,mimeCodecString:null,audio:{sampleFormat:codec!.sampleFormat,sampleRate,channels,channelLayout:null,bitsPerSample:codec!.bitsPerSample,initialPadding:0},
        bitRate:BigInt(sampleRate)*BigInt(channels)*BigInt(codec!.bitsPerSample),bitsPerRawSample:codec!.bitsPerRawSample,extradataSize:track.codecPrivate.length});
      timingStreams.push({kind:'audio',codec:track.codec,timeBase,sampleRate,pcmFrameBytes:channels*codec!.bitsPerSample/8,prefixBytes,avgFrameRate:null});
    }
    timings.push({timeBase:tb,startTime:AV_NOPTS_VALUE,duration:AV_NOPTS_VALUE,bitRate:streams.at(-1)!.bitRate});
  }
  // Stream start times: the first packet's PTS once compute_pkt_fields knows a DTS.
  let starts:(bigint|null)[];
  try{
    const parsed:(MatroskaParsedFrame|null)[]=file.frames.map(frame=>timingStreams[frame.stream]!.codec==='flac'?{key:true,pictType:0,blockSize:1}:null);
    if(file.frames.some(frame=>timingStreams[frame.stream]!.codec==='flac'&&frame.pts===null))throw new FFprobeRefusal('Laced Matroska FLAC without durations is not supported by the ffprobe port');
    starts=matroskaStreamStartTimes(matroskaDemuxClock(file.frames,parsed,timingStreams),timingStreams);
  }catch(error){if(error instanceof MatroskaTimingRefusal||error instanceof ExecutionError)throw new FFprobeRefusal(error.message);throw error;}
  starts.forEach((start,index)=>{if(start!==null){timings[index]!.startTime=start;}});
  // matroska_read_header: ctx->duration = duration * time_scale * 1000 / AV_TIME_BASE (double, truncated).
  const durationUs=file.duration?Math.trunc(file.duration*Number(file.timecodeScale)*1000/1000000):0;
  const timing:FormatTiming={startTime:AV_NOPTS_VALUE,duration:durationUs?BigInt(durationUs):AV_NOPTS_VALUE,bitRate:0n};
  estimateTimings(timings,timing,reader.size,BigInt(file.dataOffset));
  streams.forEach((stream,index)=>{const value=timings[index]!;Object.assign(stream,{startTime:value.startTime,duration:value.duration,bitRate:value.bitRate});});
  return {streams,format:{nbStreams:streams.length,formatName:'matroska,webm',formatLongName:'Matroska / WebM',startTime:timing.startTime,duration:timing.duration,size:reader.size,bitRate:timing.bitRate,probeScore,tags:dict(file.metadata)}};
}

/**
 * One A_VORBIS track: vorbis_decode_init's channel layout and rate (find_stream_info opens the decoder), initial_padding
 * from CodecDelay and the start time update_initial_timestamps gives (first pts, which the demuxer already shifted by the codec delay, plus the skip).
 */
function probeMatroskaVorbis(file:MatroskaFile,reader:ProbeReader,probeScore:number,codec:'vorbis'|'opus'='vorbis'):ProbedFile{
  const track=file.tracks[0]!,audio=track.audio!,label=codec==='opus'?'Opus':'Vorbis';
  if(track.unsupportedEncoding||track.timeScale!==1||track.maxBlockAdditionId||track.blockAdditionMappings)throw new FFprobeRefusal('Matroska content encodings, TrackTimecodeScale and block additions are not supported by the ffprobe port');
  if(audio.outputSamplingFrequency!==audio.samplingFrequency||!track.codecPrivate.length)throw new FFprobeRefusal(`Matroska ${track.codecId} without a plain sampling frequency or CodecPrivate is not supported by the ffprobe port`);
  let decoder:{readonly sampleRate:number;readonly channels:number;readonly channelMask:bigint};
  if(codec==='opus'){
   if(Math.trunc(audio.outputSamplingFrequency)!==48000)throw new FFprobeRefusal('Matroska A_OPUS whose SamplingFrequency is not 48000 is not supported by the ffprobe port');
   try{const opus=new OpusDecoder(track.codecPrivate);decoder={sampleRate:opus.sampleRate,channels:opus.channels,channelMask:opusChannelMask(opus.header.mappingFamily,opus.header.channels)};}
   catch(error){if(error instanceof OpusHeaderError)throw new FFprobeRefusal(`Matroska Opus whose OpusHead the decoder ${error.code==='invalid-data'?'rejects':'port refuses'} is not supported by the ffprobe port: ${error.message}`);throw error;}
  }else{
   try{decoder=new VorbisDecoder(track.codecPrivate);}
   catch(error){if(error instanceof VorbisError)throw new FFprobeRefusal(`Matroska Vorbis whose headers the decoder ${error.code==='unsupported'?'port refuses':'rejects'} is not supported by the ffprobe port: ${error.message.trim()}`);throw error;}
  }
  const sampleRate=decoder.sampleRate,reduced=reduceBoundedRational(file.timecodeScale,1000000000n),tb={num:Number(reduced.num),den:Number(reduced.den)},timeBase={num:reduced.num,den:reduced.den};
  const ns={num:1n,den:1000000000n},rate={num:1n,den:BigInt(sampleRate)};
  const padding=track.codecDelay>0n?rescaleQRounding(track.codecDelay,ns,rate,AV_ROUND_NEAR_INF):0n;
  const frames=file.frames.filter(frame=>frame.stream===track.index);
  if(frames.some(frame=>frame.pts===null))throw new FFprobeRefusal(`Laced Matroska ${label} without durations is not supported by the ffprobe port`);
  let disposition=(track.flagDefault?DEFAULT:0)|(track.flagForced?FORCED:0)|(track.flagComment?COMMENT:0)|(track.flagHearingImpaired?HEARING_IMPAIRED:0)|(track.flagVisualImpaired?VISUAL_IMPAIRED:0);
  if(track.flagOriginal!==null)disposition|=track.flagOriginal?ORIGINAL:DUB;
  const startTime=frames.length?frames[0]!.pts!+rescaleQRounding(padding,rate,timeBase,AV_ROUND_NEAR_INF):AV_NOPTS_VALUE;
  const stream:ProbeStream={index:track.index,profile:null,codecType:'audio',codecTag:0,rFrameRate:{num:0,den:0},avgFrameRate:{num:0,den:0},timeBase:tb,startTime:AV_NOPTS_VALUE,duration:AV_NOPTS_VALUE,nbFrames:0n,disposition,tags:dict(track.metadata),
    codecName:codec,codecLongName:codec==='opus'?'Opus (Opus Interactive Audio Codec)':'Vorbis',mimeCodecString:codec,audio:{sampleFormat:'fltp',sampleRate,channels:decoder.channels,channelLayout:channelLayoutName(decoder.channelMask),bitsPerSample:0,initialPadding:Number(padding)},bitRate:0n,bitsPerRawSample:0,extradataSize:track.codecPrivate.length};
  const timings:StreamTiming[]=[{timeBase:tb,startTime,duration:AV_NOPTS_VALUE,bitRate:0n}];
  const durationUs=file.duration?Math.trunc(file.duration*Number(file.timecodeScale)*1000/1000000):0;
  const timing:FormatTiming={startTime:AV_NOPTS_VALUE,duration:durationUs?BigInt(durationUs):AV_NOPTS_VALUE,bitRate:0n};
  estimateTimings(timings,timing,reader.size,BigInt(file.dataOffset));
  Object.assign(stream,{startTime:timings[0]!.startTime,duration:timings[0]!.duration,bitRate:timings[0]!.bitRate});
  return {streams:[stream],format:{nbStreams:1,formatName:'matroska,webm',formatLongName:'Matroska / WebM',startTime:timing.startTime,duration:timing.duration,size:reader.size,bitRate:timing.bitRate,probeScore,tags:dict(file.metadata)}};
}
