import {openW64,probeW64,muxW64,supportsW64Codec,validateW64Output} from '../w64.js';
import type {W64PcmCodec} from '../w64.js';
import {containerRefusal,defineContainer,isAdpcmEncoderCodec} from '../registry-descriptor.js';
/** Sony Wave64: only a lowercase riff head reads the 40-byte GUID header. */
export const w64=defineContainer({
  name:'w64',
  demux:{probe:{precedence:10,head:bytes=>String.fromCharCode(...bytes)==='riff',confirm:probeW64},headerBytes:128,open:(source,{maxReadBytes,signal})=>openW64(source,{maxReadBytes,signal})},
  mux:{label:'W64',order:4,extensions:['.w64'],defaultCodec:'pcm_s16le',supports:supportsW64Codec,
    // Native w64 writes adpcm_ima_wav, adpcm_ms and mp2 through ff_put_wav_header; that output is not ported, so it is refused before any output.
    // adpcm_ima_qt has no RIFF tag: ff_put_wav_header fails and w64_write_header returns AVERROR(ENOSYS)... as EPERM (exit 255).
    refuse:codec=>codec==='adpcm_ima_qt'?containerRefusal('Codec adpcm_ima_qt not supported',255):containerRefusal(isAdpcmEncoderCodec(codec)||codec==='mp2'?`W64 output of ${codec} is not implemented (use WAV)`:`W64 muxer does not support ${codec}`),scratchBytes:168,dropsMetadata:true,
    validate:({codec,channels,sampleRate,layoutMask,samples})=>validateW64Output({codec:codec as W64PcmCodec,channels,sampleRate,channelMask:layoutMask},samples),
    write:(output,{codec,channels,sampleRate,layoutMask,samples},packets,{maxWriteBytes,signal})=>muxW64(output,{codec:codec as W64PcmCodec,channels,sampleRate,channelMask:layoutMask},packets,{sampleCount:samples,maxWriteBytes,signal})}
});
