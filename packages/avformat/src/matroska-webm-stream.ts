// SPDX-License-Identifier: LGPL-2.1-or-later
// The VP8, VP9 and Opus tracks of Matroska/WebM input as the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8)
// CLI hands them to the webm muxer for stream copy: matroska_parse_tracks (VP9 CodecPrivate dropped, Opus CodecDelay to
// initial_padding), mkv_parse_video (field order, sample aspect ratio, avg_frame_rate from DefaultDuration), the parsers
// demux.c runs with AVSTREAM_PARSE_HEADERS (libavcodec/vp8_parser.c, vp9_parser.c key_frame/pict_type and
// opus/parser.c complete-frame durations) and the stream parameters find_stream_info's decoders set (libavcodec/vp9.c
// read_colorspace_details, the fltp sample format of the Opus decoder). See ../NOTICE-WEBM and ../NOTICE-MATROSKA-INPUT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {Rational} from '@edge-ffmpeg/avutil';
import {AV_ROUND_NEAR_INF,reduceBoundedRational,rescaleQRounding} from '@edge-ffmpeg/avutil';
import {opusPacketSamples} from '@edge-ffmpeg/containers';
import type {MatroskaTrackInfo} from '@edge-ffmpeg/containers';
import type {MatroskaStreamPlan} from './matroska-input.js';
import type {MatroskaParsedFrame} from './matroska-input-timing.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Colour children the VP9 decoder overwrites (MatrixCoefficients, Range) when find_stream_info decodes the first frame. */
const VP9_DECODER_COLOUR=[0x55B1,0x55B9];

/** The stream plan of a VP8, VP9 or Opus track for WebM stream copy; unported parameters are refused by name. */
export function planWebmStream(track:MatroskaTrackInfo,timeBase:Rational):MatroskaStreamPlan{
  const base={index:track.index,track,timeBase,codec:track.codec,extradata:null as Uint8Array|null,channels:0,layoutName:'',layoutMask:0n,width:0,height:0,
    sampleAspectRatio:{num:0n,den:1n} as Rational,pixelFormat:null,videoDelay:0,nalLengthSize:0,sampleRate:0,pcmFrameBytes:0,prefixBytes:track.stripPrefix?.length??0,avgFrameRate:null as Rational|null};
  if(track.stripPrefix)unsupported('Header-stripped (ContentCompression) VP8/VP9/Opus Matroska tracks are not implemented for WebM stream copy');
  if(track.codec==='opus'){
    if(track.type!=='audio')unsupported('Matroska A_OPUS tracks must be audio tracks');
    const audio=track.audio!,priv=track.codecPrivate;
    // The Opus decoder reports 48 kHz; the parser's durations use the track rate until then.
    if(audio.samplingFrequency!==48000||audio.outputSamplingFrequency!==48000)unsupported('Matroska Opus tracks whose SamplingFrequency is not 48000 are not implemented');
    if(priv.length<19||String.fromCharCode(...priv.subarray(0,8))!=='OpusHead')unsupported('Matroska Opus tracks without an OpusHead CodecPrivate are not implemented');
    if(priv[18]!==0)unsupported('Matroska Opus channel mapping families other than 0 (multistream packets) are not implemented');
    const channels=priv[9]!;
    if(channels<1||channels>2||BigInt(channels)!==audio.channels)unsupported('Matroska Opus tracks whose OpusHead channel count differs from Channels (or exceeds two) are not implemented');
    const mask=channels===1?0x4n:0x3n;
    // matroskadec: initial_padding = skip_samples = av_rescale_q(CodecDelay, 1/1000000000, 1/48000).
    const padding=rescaleQRounding(track.codecDelay,{num:1n,den:1000000000n},{num:1n,den:48000n},AV_ROUND_NEAR_INF);
    if(padding>0x7fffffffn)unsupported('Matroska Opus CodecDelay beyond INT_MAX samples is not implemented');
    return {...base,kind:'audio',extradata:priv,channels,sampleRate:48000,layoutMask:mask,layoutName:channels===1?'mono':'stereo',...(padding?{skipSamples:Number(padding)}:{})};
  }
  if(track.type!=='video')unsupported(`Matroska ${track.codecId} tracks must be video tracks`);
  const video=track.video!;
  if(video.crop)unsupported('Matroska video pixel cropping (frame cropping side data) is not implemented');
  if(video.stereoMode!==15n)unsupported('Matroska StereoMode (stereo3d side data) is not implemented');
  if(video.projection)unsupported('Matroska video Projection (spherical side data) is not implemented');
  if(video.interlaced===1n)unsupported('Interlaced Matroska video (FlagInterlaced 1) is not implemented');
  if(video.alphaMode)unsupported('Matroska AlphaMode is not implemented');
  if(video.pixelWidth<1||video.pixelHeight<1||video.pixelWidth>0xffff||video.pixelHeight>0xffff)unsupported('Matroska video without PixelWidth/PixelHeight (or beyond 65535) is not implemented');
  if(track.codec==='vp8'&&video.colour)unsupported('Matroska VP8 tracks with a Colour element are not implemented (find_stream_info does not decode VP8, so the container values would pass through)');
  if(track.codec==='vp9'&&video.colourIds.some(id=>!VP9_DECODER_COLOUR.includes(id)))unsupported('Matroska VP9 Colour elements beyond MatrixCoefficients and Range are not implemented');
  let sar:Rational={num:0n,den:1n};
  if(video.displayUnit<4n&&video.displayWidth&&video.displayHeight&&video.displayWidth!==-1n&&video.displayHeight!==-1n){
    const reduced=reduceBoundedRational(BigInt(video.pixelHeight)*video.displayWidth,BigInt(video.pixelWidth)*video.displayHeight);sar={num:reduced.num,den:reduced.den};
  }
  if(!track.defaultDuration)unsupported('Matroska VP8/VP9 tracks without DefaultDuration are not implemented (find_stream_info would estimate the frame rate)');
  const rate=reduceBoundedRational(1000000000n,track.defaultDuration,30000n);
  // matroska_parse_tracks keeps a VP8 CodecPrivate as extradata and drops VP9's.
  const extradata=track.codec==='vp8'&&track.codecPrivate.length?track.codecPrivate:null;
  return {...base,kind:'video',extradata,width:video.pixelWidth,height:video.pixelHeight,sampleAspectRatio:sar,avgFrameRate:{num:rate.num,den:rate.den}};
}

/** vp8_parser: key_frame = !(buf[0] & 1) on frames of at least three bytes with a profile up to 3. */
export function vp8ParserFrame(head:Uint8Array):MatroskaParsedFrame{
  if(head.length<3||((head[0]!>>1)&7)>3)unsupported('VP8 frames the parser leaves unparsed (shorter than three bytes or with an invalid profile) are not implemented');
  const key=(head[0]!&1)===0;
  return {key,pictType:key?1:2,blockSize:0};
}
/** vp9_parser: profile, then show_existing_frame (not a key frame) or !frame_type. */
export function vp9ParserFrame(head:Uint8Array):MatroskaParsedFrame{
  if(!head.length)unsupported('Empty VP9 frames are not implemented');
  let at=0;const bit=()=>{const byte=head[at>>3];if(byte===undefined)return unsupported('Truncated VP9 frame header');const value=(byte>>(7-(at&7)))&1;at++;return value;};
  bit();bit();let profile=bit();profile|=bit()<<1;if(profile===3)profile+=bit();
  if(profile>3)unsupported('VP9 frames with an invalid profile (left unparsed by the parser) are not implemented');
  const key=bit()?false:!bit();
  return {key,pictType:key?1:2,blockSize:0};
}
/** The Opus parser's complete-frame duration in 48 kHz samples; malformed TOCs are refused (the parser drops them). */
export function opusParserSamples(head:Uint8Array):number{
  const samples=opusPacketSamples(head);
  if(samples===null||samples<=0||samples>5760)unsupported('Opus packets whose TOC the parser rejects are not implemented');
  return samples!;
}

/** The VP9 uncompressed header colour of the first frame find_stream_info decodes: AVColorSpace and AVColorRange. */
export function vp9DecoderColour(frame:Uint8Array):{readonly matrix:number;readonly range:number}{
  // A superframe's frames are decoded in order; the first one sets the colour when it is a key frame.
  let at=0;const bit=()=>{const byte=frame[at>>3];if(byte===undefined)return unsupported('Truncated VP9 frame header');const value=(byte>>(7-(at&7)))&1;at++;return value;};
  const bits=(count:number)=>{let value=0;for(let i=0;i<count;i++)value=value*2+bit();return value;};
  if(bits(2)!==2)unsupported('VP9 frames with an invalid frame marker are not implemented');
  let profile=bit();profile|=bit()<<1;if(profile===3)profile+=bit();
  if(profile>3)unsupported('VP9 profiles above 3 are not implemented');
  if(bit())unsupported('A VP9 stream starting with show_existing_frame is not implemented');
  const keyframe=!bit();bit();bit();
  if(!keyframe)unsupported('VP9 streams whose first frame is not a key frame are not implemented (the decoder skips to the first key frame)');
  if(bits(24)!==0x498342)unsupported('VP9 key frames with an invalid sync code are not implemented');
  if(profile>1)bit();
  const COLORSPACES=[2,5,1,6,7,9,3,0];
  const matrix=COLORSPACES[bits(3)]!;
  if(matrix===0){
    if(!(profile&1))unsupported('VP9 RGB in profile 0 or 2 (a decoder error) is not implemented');
    return {matrix,range:2};
  }
  const range=bit()?2:1;
  return {matrix,range};
}

/**
 * vp9_superframe: packets with a superframe index pass through; so do single visible frames. A lone invisible frame would
 * be held and merged with the next packet, which is not implemented.
 */
export function assertVp9SuperframePassthrough(data:Uint8Array):void{
  const last=data[data.length-1];
  if(last!==undefined&&(last&0xe0)===0xc0){
    const frames=(last&7)+1,magnitude=((last>>3)&3)+1,index=frames*magnitude+2;
    if(data.length>=index&&data[data.length-index]===last)return;
  }
  let at=0;const bit=()=>{const byte=data[at>>3];if(byte===undefined)return unsupported('Truncated VP9 frame header');const value=(byte>>(7-(at&7)))&1;at++;return value;};
  bit();bit();const profile=bit()|(bit()<<1);if(profile===3)bit();
  if(bit())return; // show_existing_frame is shown
  bit();if(!bit())unsupported('VP9 packets holding one invisible frame (merged into superframes by vp9_superframe) are not implemented');
}
