import {containerRefusal,defineContainer} from '../registry-descriptor.js';
import {supportsMatroskaPcm,validateMatroskaPcm,writeMatroskaPcm} from '../matroska/pcm.js';
/** Output-only Matroska (libavformat/matroskaenc.c, -f matroska or .mkv) for the scoped PCM encodings; see NOTICE-MATROSKA. */
export const matroska=defineContainer({
  name:'matroska',
  mux:{label:'Matroska',extensions:['.mkv'],defaultCodec:'pcm_s16le',supports:supportsMatroskaPcm,scratchBytes:512,
    // Native encodes the muxer default audio codec (ac3 here, as libvorbis is not built) without -c:a: WAV input reaches the
    // AC-3 encoding route (packages/avformat/src/ac3-encode.ts) before this muxer; other inputs are refused.
    requiresCodec:'Matroska output requires an explicit PCM audio codec (-c:a pcm_s16le, pcm_s24le, pcm_s32le, pcm_f32le or copy): the native default ac3 encoder is implemented for WAV input only',
    refuse:codec=>containerRefusal(codec==='mp2'?'Matroska output of mp2 (native writes A_MPEG/L2) is not implemented':`Matroska muxer does not support ${codec}`),
    validate:validateMatroskaPcm,
    write:(output,stream,packets,options)=>writeMatroskaPcm(output,stream,packets,{...options,maxOutputBytes:Math.max(1024,Math.floor((options.maxResidentBytes??64*1024*1024)/4))})}
});
