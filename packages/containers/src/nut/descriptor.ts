// SPDX-License-Identifier: LGPL-2.1-or-later
// Registry descriptor of the scoped NUT port (libavformat/nut.c, nutdec.c, nutenc.c, pinned FFmpeg 946fcce0). See ../../NOTICE-NUT.
import type {PcmCodec} from '@edge-ffmpeg/avutil';
import {containerRefusal,defineContainer} from '../registry-descriptor.js';
import {NUT_PCM_TAGS,NutError} from './common.js';
import {openNut,probeNut} from './demux.js';
import type {NutInfo} from './demux.js';
import {muxNut,validateNutOutput} from './mux.js';
import {NUT_OPTION_NAMES,parseNutOptions} from './options.js';
function supportsNutCodec(codec:string):codec is PcmCodec{return Object.hasOwn(NUT_PCM_TAGS,codec);}
const refusal=(error:unknown):never=>{if(error instanceof NutError)throw containerRefusal(error.message);throw error;};
/** Registered by `export {nut} from './nut/descriptor.js';` in registry.ts. The ID string plus main startcode is exact, so precedence 110.
 * Native muxers read no input tags except the stream encoder carried in streamEncoder, and the demuxer flags every other tag. */
export const nut=defineContainer({
  name:'nut',
  demux:{probe:{precedence:110,head:bytes=>bytes[0]===0x6e&&bytes[1]===0x75&&bytes[2]===0x74&&bytes[3]===0x2f,confirm:probeNut},headerBytes:2048,packetSeek:true,
    open:(source,{maxReadBytes,signal,seek})=>openNut(source,{maxReadBytes,signal,seek}).catch(refusal),
    packetSpan:info=>(info as NutInfo).packetSamples},
  mux:{label:'NUT',extensions:['.nut'],defaultCodec:'pcm_s16le',nativeDefaultCodec:'mp2',supports:supportsNutCodec,options:NUT_OPTION_NAMES,scratchBytes:4096,
    validate:stream=>{const {flags,writeIndex}=parseNutOptions(stream.options);try{validateNutOutput({codec:stream.codec,channels:stream.channels,sampleRate:stream.sampleRate,bitexact:stream.bitexact,streamEncoder:stream.streamEncoder??null,flags,writeIndex});}catch(error){refusal(error);}},
    write:(output,stream,packets,{maxWriteBytes,signal,framing})=>{const {flags,writeIndex}=parseNutOptions(stream.options);
      return muxNut(output,{codec:stream.codec,channels:stream.channels,sampleRate:stream.sampleRate,bitexact:stream.bitexact,streamEncoder:stream.streamEncoder??null,flags,writeIndex},packets,{maxWriteBytes,signal,sampleCount:stream.samples,...(framing?{framing}:{})});}}
});
