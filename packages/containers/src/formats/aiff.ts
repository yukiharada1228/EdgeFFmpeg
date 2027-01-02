import {openAiff,muxAiff,muxAiffImaQt,supportsAiffCodec,validateAiffImaQtOutput,validateAiffOutput} from '../aiff.js';
import type {AiffCodec} from '../aiff.js';
import {containerRefusal,defineContainer,isAdpcmEncoderCodec} from '../registry-descriptor.js';
/** AIFF and AIFC under the native aiff name (PCM/G.711, and adpcm_ima_qt output as AIFF-C 'ima4'). Packets follow native aiff_read_packet: 4096 bytes rounded down to whole frames. */
export const aiff=defineContainer({
  name:'aiff',
  demux:{probe:{precedence:30,head:bytes=>String.fromCharCode(...bytes)==='FORM'},headerBytes:128,open:(source,{maxReadBytes,signal})=>openAiff(source,{maxReadBytes,signal}),
    packetSpan:info=>BigInt(Math.floor(4096/info.blockAlign)),seekBeyondEnd:true},
  mux:{label:'AIFF',order:2,extensions:['.aif','.aiff','.aifc'],defaultCodec:'pcm_s16be',supports:codec=>supportsAiffCodec(codec)||codec==='adpcm_ima_qt',
    // aiff_write_header has no tag for the other ADPCM encoders or mp2: AVERROR(EINVAL) when writing the header.
    refuse:codec=>containerRefusal(`AIFF muxer does not support ${codec}`,isAdpcmEncoderCodec(codec)||codec==='mp2'?234:undefined),scratchBytes:128,
    // adpcm_ima_qt: AIFF-C 'ima4' with one 34 * channels block per packet.
    validate:({codec,channels,sampleRate,channelMask,samples,coded})=>codec==='adpcm_ima_qt'?validateAiffImaQtOutput({channels,sampleRate,blockAlign:coded?.blockAlign??0,frameSize:coded?.frameSize??0},samples):validateAiffOutput({codec:codec as AiffCodec,channels,sampleRate,channelMask},samples),
    write:(output,{codec,channels,sampleRate,channelMask,samples,coded},packets,{maxWriteBytes,signal})=>codec==='adpcm_ima_qt'?muxAiffImaQt(output,{channels,sampleRate,blockAlign:coded?.blockAlign??0,frameSize:coded?.frameSize??0},packets,{sampleCount:samples,maxWriteBytes,signal}):muxAiff(output,{codec:codec as AiffCodec,channels,sampleRate,channelMask},packets,{sampleCount:samples,maxWriteBytes,signal})}
});
