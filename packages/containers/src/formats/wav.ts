import {openWav} from '../wav.js';
import {isWavCodedCodec,muxWav,supportsWavCodec} from '../wav-mux.js';
import type {WavPcmCodec} from '../wav-mux.js';
import {containerRefusal,defineContainer} from '../registry-descriptor.js';
const fourcc=(bytes:Uint8Array)=>String.fromCharCode(...bytes);
/** RIFF/WAVE (PCM, G.711, adpcm_ima_wav, adpcm_ms, adpcm_yamaha and mp2 output). RF64, BW64 and RIFX are detected so openWav refuses them explicitly. No pre-output validation: muxWav checks its size fields and aborts. */
export const wav=defineContainer({
  name:'wav',
  demux:{probe:{precedence:40,head:bytes=>['RIFF','RF64','BW64','RIFX'].includes(fourcc(bytes))},headerBytes:128,open:(source,{maxReadBytes,signal})=>openWav(source,{maxReadBytes,signal})},
  mux:{label:'WAV',order:1,extensions:['.wav'],defaultCodec:'pcm_s16le',supports:codec=>isWavCodedCodec(codec)||supportsWavCodec(codec),scratchBytes:128,
    // wav_write_header: adpcm_ima_qt has no RIFF tag ("Codec ... not supported in WAVE format", AVERROR(ENOSYS), exit 178);
    // adpcm_swf has the 'SF' tag, whose ff_put_wav_header output is not ported.
    refuse:codec=>codec==='adpcm_ima_qt'?containerRefusal('Codec adpcm_ima_qt not supported in WAVE format',178):codec==='adpcm_swf'?containerRefusal('WAV output of adpcm_swf is not implemented (use FLV)'):containerRefusal(`WAV muxer does not support ${codec}`),
    write:(output,{codec,coded,channels,sampleRate,layoutMask,samples,bitexact},packets,{maxWriteBytes,signal})=>muxWav(output,isWavCodedCodec(codec)&&coded?{codec,coded,channels,sampleRate,channelMask:layoutMask}:{codec:codec as WavPcmCodec,channels,sampleRate,channelMask:layoutMask},packets,{sampleCount:samples,maxWriteBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact})}
});
