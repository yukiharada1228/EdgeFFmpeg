// SPDX-License-Identifier: LGPL-2.1-or-later
// The scoped rows of libavformat/riff.c ff_codec_bmp_tags/ff_codec_wav_tags, libavformat/riffdec.c ff_wav_codec_get_id,
// libavformat/utils.c ff_get_pcm_codec_id, libavcodec/codec_desc.c and libavcodec/utils.c (pinned FFmpeg 946fcce0). See NOTICE-ASF.
export type AsfVideoCodec='wmv1'|'wmv2'|'msmpeg4v2'|'msmpeg4v3';
export type AsfAudioCodec='pcm_u8'|'pcm_s16le'|'pcm_s24le'|'pcm_s32le'|'pcm_s64le'|'pcm_f32le'|'pcm_f64le'|'pcm_alaw'|'pcm_mulaw'|'adpcm_ms'|'wmav1'|'wmav2';
export type AsfCodec=AsfVideoCodec|AsfAudioCodec;
const tag=(text:string)=>text.charCodeAt(0)|text.charCodeAt(1)<<8|text.charCodeAt(2)<<16|(text.charCodeAt(3)<<24>>>0);
/**
 * Exact-case video tags whose first ff_codec_bmp_tags match is a scoped codec. ff_codec_get_id's case-insensitive second
 * pass and every other tag are refused instead of resolved, since resolving them needs the whole table.
 */
const videoTags=new Map<number,AsfVideoCodec>([
  ...['MP43','DIV3','MPG3','DIV5','DIV6','DIV4','DVX3','AP41','COL1','COL0'].map(t=>[tag(t),'msmpeg4v3'] as const),
  ...['MP42','DIV2'].map(t=>[tag(t),'msmpeg4v2'] as const),
  [tag('WMV1'),'wmv1'],[tag('WMV2'),'wmv2'],[tag('GXVE'),'wmv2'],
]);
export function asfVideoCodec(codecTag:number):AsfVideoCodec|null{return videoTags.get(codecTag>>>0)??null;}
/** ff_get_pcm_codec_id(bps, flt, 0, flt ? 0 : ~1) restricted to the scoped little-endian results. */
function pcmCodec(bps:number,float:boolean):AsfAudioCodec|null{
  if(bps<=0||bps>64)return null;
  if(float)return bps===32?'pcm_f32le':bps===64?'pcm_f64le':null;
  const bytes=(bps+7)>>3;
  return bytes===1?'pcm_u8':bytes===2?'pcm_s16le':bytes===3?'pcm_s24le':bytes===4?'pcm_s32le':bytes===8?'pcm_s64le':null;
}
/** ff_wav_codec_get_id for the scoped tags; null for every other tag or a PCM width outside the scope. */
export function asfWavCodec(codecTag:number,bps:number):AsfAudioCodec|null{
  switch(codecTag){
  case 0x0001:return pcmCodec(bps,false);
  case 0x0002:return 'adpcm_ms';
  case 0x0003:return pcmCodec(bps,true);
  case 0x0006:return 'pcm_alaw';
  case 0x0007:return 'pcm_mulaw';
  case 0x0160:return 'wmav1';
  case 0x0161:return 'wmav2';
  default:return null;
  }
}
export const asfCodecLongNames:Readonly<Record<AsfCodec,string>>={
  wmv1:'Windows Media Video 7',wmv2:'Windows Media Video 8',msmpeg4v2:'MPEG-4 part 2 Microsoft variant version 2',msmpeg4v3:'MPEG-4 part 2 Microsoft variant version 3',
  pcm_u8:'PCM unsigned 8-bit',pcm_s16le:'PCM signed 16-bit little-endian',pcm_s24le:'PCM signed 24-bit little-endian',pcm_s32le:'PCM signed 32-bit little-endian',pcm_s64le:'PCM signed 64-bit little-endian',
  pcm_f32le:'PCM 32-bit floating point little-endian',pcm_f64le:'PCM 64-bit floating point little-endian',pcm_alaw:'PCM A-law / G.711 A-law',pcm_mulaw:'PCM mu-law / G.711 mu-law',
  adpcm_ms:'ADPCM Microsoft',wmav1:'Windows Media Audio 1',wmav2:'Windows Media Audio 2',
};
/** av_get_exact_bits_per_sample */
export function exactBitsPerSample(codec:AsfCodec):number{
  switch(codec){
  case 'pcm_u8':case 'pcm_alaw':case 'pcm_mulaw':return 8;
  case 'pcm_s16le':return 16;
  case 'pcm_s24le':return 24;
  case 'pcm_s32le':case 'pcm_f32le':return 32;
  case 'pcm_s64le':case 'pcm_f64le':return 64;
  default:return 0;
  }
}
/** av_get_bits_per_sample */
export function bitsPerSample(codec:AsfCodec):number{return codec==='adpcm_ms'?4:exactBitsPerSample(codec);}
export interface AsfAudioDurationParameters {readonly codec:AsfAudioCodec;readonly sampleRate:number;readonly channels:number;readonly blockAlign:number;readonly bitRate:bigint;readonly frameSize:number}
/** av_get_audio_frame_duration2: FFMAX(0, get_audio_frame_duration) on the paths the scoped codecs reach. */
export function audioFrameDuration(p:AsfAudioDurationParameters,frameBytes:number):number{return Math.max(0,frameDuration(p,frameBytes));}
function frameDuration(p:AsfAudioDurationParameters,frameBytes:number):number{
  const {codec,sampleRate:sr,channels:ch,blockAlign:ba}=p,bps=exactBitsPerSample(codec);
  if(bps>0&&ch>0&&frameBytes>0&&ch<32768)return Number(BigInt(frameBytes)*8n/BigInt(bps*ch));
  if(frameBytes>0&&ch>0&&ch<0x7fffffff/16&&ba>0&&codec==='adpcm_ms'){
    const blocks=Math.trunc(frameBytes/ba),tmp=BigInt(blocks)*(2n+(BigInt(ba)-7n*BigInt(ch))*2n/BigInt(ch));
    if(tmp)return tmp!==BigInt.asIntN(32,tmp)?0:Math.max(0,Number(tmp));
  }
  if(p.frameSize>1&&frameBytes)return p.frameSize;
  if(p.bitRate>0n&&frameBytes>0&&sr>0&&ba>1&&(codec==='wmav1'||codec==='wmav2'))return Number(BigInt.asIntN(32,BigInt(frameBytes)*8n*BigInt(sr)/p.bitRate));
  return 0;
}
