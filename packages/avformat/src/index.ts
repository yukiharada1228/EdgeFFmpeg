import {withFilterInputFiles} from './filter-files.js';
import {withUrlProtocols} from './url-protocols.js';
import {routeTta} from './tta-dispatch.js';
import {probeImaWav,waitImaWavIo} from './ima-wav-probe.js';
import {executeImaWavDecode} from './ima-wav-decode.js';import {executeMp3Decode,acceptMp3Input} from './mp3-decode.js';import {executeMpegAudioCopy,wantsMpegAudioCopy} from './mp3-copy.js';
import {executeAc3,planAc3Command} from './ac3-decode.js';
import {executeDts,planDtsCommand} from './dts-decode.js';
import {executeWavpack,planWavpackCommand,wavpackInputDeclared} from './wavpack-decode.js';
import {apeInputDeclared,detectApeInput,executeApeDecode,planApeCommand} from './ape-decode.js';
import {routeCafInput} from './caf-input.js';
import {bmpProbeScore,probeBmpInput} from './bmp-probe.js';
import {executeWma,planWmaCommand} from './wma-decode.js';
import {probePngInput} from './png-probe.js';
import {probeGifInput} from './gif-probe.js';
import {createGifBackend} from './gif-stream.js';
import type {QoiBackendConfiguration} from './qoi-stream.js';
export type {QoiBackendConfiguration} from './qoi-stream.js';
import {createQoiBackend} from './qoi-stream.js';
import {parseNativeFloatOption} from './native-float-option.js';
import {probeQoiInput} from './qoi-probe.js';
import {executeProresOutput,wantsProresOutput} from './prores-output.js';
import {probePbmInput} from './pbm-probe.js';
import {createPbmBackend} from './pbm-stream.js';
import {createPnmBackend,declaredPnmCodec} from './pnm-backend.js';
import {probePnmInput} from './pnm-probe.js';
import {createJpegBackend,declaredJpegInput,refuseRawMjpegInput} from './jpeg-backend.js';
import {createImage2InputBackend,wantsImage2Input} from './image2-input.js';
import {image2PipeJpeg,mp4HasJpegVideo,probeJpegInput} from './jpeg-probe.js';
import type {PngBackendConfiguration} from './png-options.js';
export type {PngBackendConfiguration} from './png-options.js';
import {createPngBackend,pngCodecOption} from './png-stream.js';
import {executeFlacDecode} from './flac-decode.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import {probeFlacInput,executeFlacCopy} from './flac-copy.js';
import {executeFlacRemux} from './flac-wave-remux.js';
import {channelLayoutName,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import {executeSimpleMultiVideo} from './simple-multi-video.js';
import {refuseColorPropertyOutputs,refuseMediaFrameSelection} from './frame-selection-refusal.js';
import {probeRawRead} from './raw-read-probe.js';
import {assertOutputPolicy} from './output-policy.js';
import {createMp4H264Backend,wantsMp4H264Decode} from './mp4-h264.js';
import {executeMpegTsInput,probeMpegTsInput} from './mpegts-input-cli.js';
import {executeMpegVideoContainer,executeMpegVideoInput,mpegVideoDecodeOutput,mpegVideoInputCandidate} from './mpeg-video-input.js';
import {executeH264RawInput,h264RawInputDeclared,h264RawInputNamed,probeH264RawInput} from './h264-raw-input-cli.js';
import {executeHevcRawInput,hevcRawInputDeclared,hevcRawInputNamed,probeHevcRawInput} from './hevc-raw-input-cli.js';
import {routeVp8Ivf} from './vp8-ivf.js';
import {routeProresMov} from './prores-mov.js';
import {routeMpeg4Video} from './mpeg4-video-input.js';
import {routeDvInput} from './dv-input.js';
import {executeDvEncode,wantsDvEncode} from './dv-output.js';
import {routeH263Video} from './h263-video-input.js';
import {routeWebpInput} from './webp-input.js';
import {routeTiffInput} from './tiff-input.js';
import {probeImageCodecPipe,routeImageCodecInput} from './image-codec-input.js';
import {tiffProbeScore,webpAnimProbeScore,webpProbeScore} from '@edge-ffmpeg/avcodec';
import {executeYuv4mpegInput,probeYuv4mpegInput,yuv4mpegInputDeclared,yuv4mpegInputNamed} from './yuv4mpeg-input.js';
import type {H264BackendConfiguration} from './mp4-h264.js';
import {createBmpBackend} from './bmp-stream.js';
import type {BmpOptions} from '@edge-ffmpeg/avcodec';
import {wantsMp4Copy,wantsMp4TextMux,executeMp4Copy,preflightMp4Copy,mp4CopyOutputMode} from './mp4-copy.js';
import {wantsHlsMux,executeHlsCopy,preflightHlsCopy} from './hls-copy.js';
import {wantsDashMux,executeDashCopy,preflightDashCopy} from './dash-copy.js';
import {executeComplexVideo} from './complex-video.js';
import {executeAudioSourceGraph,wantsAudioSourceGraph} from './audio-source-output.js';
import {executeVideoSourceGraph,wantsVideoSourceGraph} from './video-source-output.js';
import {executeShowWavesGraph,wantsShowWavesGraph} from './showwaves-output.js';
import {executeShowSpectrumGraph,wantsShowSpectrumGraph} from './showspectrum-output.js';
import {executeComplexAudio,wantsComplexAudio} from './complex-audio.js';
import {executeConcat,wantsConcat} from './complex-concat.js';
import {executeConcatDemuxer,wantsConcatDemuxer} from './concat-demuxer.js';
import {executeFfmetadataOutput,ffmetadataOutputRequested,routeFfmetadataInput} from './ffmetadata-output.js';
import {executeComplexChannelSplit,wantsComplexChannelSplit} from './complex-channelsplit.js';
import {executeAacEncode,wantsAacEncode} from './aac-encode.js';
import {executeAsfCopy,wantsAsfInput} from './asf/copy.js';
import {probeAsf} from '@edge-ffmpeg/containers';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {rejectNativeNumericOptions} from './native-numeric.js';
import {lavfiNoiseSource} from './lavfi-noise-source.js';
import {executeRawVideo} from './raw-video.js';
import {attachAviVideoOutput,prepareAviVideoOutput} from './avi-output.js';
import {attachImage2Output,prepareImage2Output} from './image2-output.js';
import {attachGifOutput,gifInputCandidate,prepareGifOutput,refuseUnportedGif} from './gif-output.js';
import {executeAviInput,probeAviInput} from './avi-input.js';
import {executeMatroskaInput,probeMatroskaInput,wantsMatroskaInput} from './matroska-input.js';
import {attachYuv4mpegOutput,prepareYuv4mpegOutput,yuv4mpegNoStreamError} from './video-output/yuv4mpeg-output.js';
import {matroskaOutputRequested,preflightMatroskaOutput} from './matroska-output.js';
import {executeMatroskaMp4Copy,probeMp4Ftyp} from './matroska-mp4.js';
import {adtsDeclaredMp4Input,adtsOutputRequested,executeAdtsMp4Copy,preflightAdtsCopy} from './adts-output.js';
import {executeH264RawMp4} from './h264-raw-mp4.js';
import {executeHevcRawMp4,MOV_DEMUXER_NAMES} from './hevc-raw-mp4.js';
import {executeMatroskaHevcRaw} from './hevc-raw-matroska.js';
import {hevcRawOutputRequested,preflightHevcRawOutput} from './hevc-raw-output.js';
import {executeOggInput,probeOggInput,wantsOggInput} from './ogg-input.js';
import {executeOggFlacCopy,oggOutputRequested,preflightOggOutput} from './ogg-output.js';
import {executeMpegTsMp3,executeMpegTsMp4,executeMpegTsRemux,mpegTsOutputRequested,preflightMpegTsOutput} from './mpegts-output.js';
import {mpegPsCopyRoute,mpegPsOutputRequested,preflightMpegPsCopy} from './mpegps-copy.js';
import {executeMpegPsAudioEncode,mpegPsAudioEncodeRequested} from './mpegps-audio.js';
import {preflightSegmentOutput,segmentOutputRequested,segmentRoute} from './segment-output.js';
import {executeFlvMp3,executeFlvMp4,flvOutputRequested,preflightFlvOutput} from './flv-output.js';
import {executeFlvInput,wantsFlvInput} from './flv-input.js';
import {executeMp3OutputFromMp3,executeMp3OutputFromMpegTs,mp3OutputRequested,preflightMp3Output} from './mp3-output.js';
import {aacDecodeOutputRequested,acceptAdtsInput,executeAacAdtsDecode,executeAacMp4Decode} from './aac-decode.js';
import {executeAlacMp4Decode} from './alac-decode.js';
import {alacEncodeRequested,executeAlacEncode} from './alac-encode.js';
import {ac3EncodeRequested,executeAc3Encode} from './ac3-encode.js';
import {executeWmaEncode,wmaEncodeRequested} from './wma-encode.js';
import {adpcmImaQtMovRequested,executeAdpcmImaQtMov} from './adpcm-ima-qt-mov.js';
import {parseAvOptionInt} from './video-codec-options.js';
import {executeAdpcmAiffDecode,executeAdpcmMp4Decode,executeAdpcmWavDecode} from './adpcm-decode.js';
import {executePcmBlurayEncode,pcmBlurayEncodeRequested} from './pcm-bluray-encode.js';
import {executeMpegPsPcmDvd,mpegPsPcmDvdCandidate} from './mpegps-pcm-dvd.js';
import {attachMpegVideoOutput,prepareMpegVideoOutput} from './mpeg-video-output.js';
import {h264RawOutputRequested,preflightH264RawOutput} from './h264-raw-output.js';
import {executeSubtitle,subtitleRouteCandidate} from './subtitle-output.js';
import {MATROSKA_MUXER_OPTIONS,refuseWebmOutput,webmOutputFormat,webmOutputRequested} from './webm-output.js';
import {executeMatroskaWebm} from './matroska-webm.js';
import {executeMatroskaFlacCopy,matroskaFlacCopyRequested} from './matroska-flac.js';
import {executeFfv1RawVideo,wantsFfv1RawVideo} from './ffv1-output.js';
import {aviInputIsHuffyuv,executeHuffyuv,wantsHuffyuv} from './huffyuv-stream.js';
import {executePackedTenBitVideo,wantsPackedTenBitVideo} from './packed-ten-bit-video.js';
import {filteredPacketSchedule,slicePacketSchedule} from './packet-schedule.js';
import {clipPacketSections,packetSectionSamplesForFrames} from './packet-sections.js';
import {remixAudioFrame,remixInternalFormat,convertAudioFrame,resampleAudio,resampleInternalFormat,resampledSampleCount,planAudioResample} from '@edge-ffmpeg/swresample';
import type {RemixArithmetic} from '@edge-ffmpeg/swresample';
import { planPcmMemory } from './memory-plan.js';
import {pcmFilterMemory} from './pcm-filter-memory.js';
import type { AudioFrameData, AudioPacketSection, PcmCodec } from '@edge-ffmpeg/avutil';
import {planClockedOutput,selectClockedOutput} from './clocked-output.js';
import {checkRetimedFrames,limitAudioFrames,refuseConvertedTimestampOverflow,retimedOutputMode,retimedPackets} from './retimed-output.js';
import { parseFrameLimit } from '@edge-ffmpeg/cli';
import { compileAudioFilterChain,filterTopologyNames,isAudioGraphFilter } from '@edge-ffmpeg/avfilter';
import type { AudioFilterChain } from '@edge-ffmpeg/avfilter';
import { timeOptions, setTimeOption, resolveDuration, pcmTimeRange, pcmPacketSpan } from './time-range.js';
import type { MediaPacket } from '@edge-ffmpeg/core';
import { decodePcm, encodePcm, isIntegerPcm, getPcmFormat, isPcmCodec as isPcm } from '@edge-ffmpeg/avcodec';
import { ExecutionError, ResourceContext } from '@edge-ffmpeg/core';
import { negotiateFilterRate } from './filter-rate-refusal.js';
import {encodeImaWavPackets,planAdpcmEncoder} from './ima-wav-encode-packets.js';
import {isLpcmEncoderCodec,lpcmBlockAlign,lpcmFrameSize,lpcmIntermediate,lpcmPackets,lpcmSampleFormat,planLpcmEncoder} from './lpcm-encode-packets.js';
import type {LpcmEncoderPlan} from './lpcm-encode-packets.js';
import {interleavePlanarPcm,isPlanarPcmCodec,PcmPlanarError,PLANAR_PCM_PACKED,PLANAR_PCM_SAMPLE_BYTES} from '@edge-ffmpeg/avcodec';
import type {PlanarPcmCodec} from '@edge-ffmpeg/avutil';
import {parseImaWavBlockSize} from './ima-wav-encode-options.js';
import {ADPCM_SWF_SAMPLE_RATES,IMA_WAV_BLOCK_SIZE_DEFAULT,MP2_ENCODER_SAMPLE_RATES,MP2_FRAME_SIZE} from '@edge-ffmpeg/avcodec';
import {encodeMp2Packets,mp2EncoderArithmetic,mp2ScratchBytes,mp2StreamTotals,parseMp2BitRate,planMp2Output} from './mp2-encode-packets.js';
import type { ReadHandle, WriteHandle, ExecutionBackend } from '@edge-ffmpeg/core';
import {containerFormat,containerOutputListing,containerOutputOptions,detectAudioContainer,detectRawAc3,ffmpegReferenceEncoderSoftware,detectRawDts,detectWv,outputContainerFor,image2CodecForPath,image2NumberTest,image2OpenedProbeScore,probeWavFormatTag,WMA_FAMILY_TAGS} from '@edge-ffmpeg/containers';
import type {ContainerOption,ContainerOutputStream} from '@edge-ffmpeg/containers';
function requirePcm(codec: string | null): PcmCodec {
  if (codec === null || !isPcm(codec)) throw new ExecutionError('unsupported-command', `Unsupported PCM codec: ${codec}`);
  return codec;
}
/** The last -f names a registered AVFMT_NOFILE muxer. */
function isNoFileOutput(options: readonly {readonly name:string;readonly value:string|null}[]): boolean {
  const format = options.filter(option => option.name === '-f').at(-1)?.value;
  return format !== undefined && format !== null && containerFormat(format)?.mux?.noFile === true;
}
/** Handle given to AVFMT_NOFILE muxers: nothing exists to write, commit or abort. */
function discardedOutput(): WriteHandle {
  return Object.freeze({
    async write(): Promise<void> { throw new ExecutionError('execution-failed', 'AVFMT_NOFILE muxer attempted to write output bytes'); },
    async commit(): Promise<void> {},
    async abort(): Promise<void> {}
  });
}
function positiveInteger(value: string | null, name: string): number {
  if (value === null || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 2147483647) throw new ExecutionError('invalid-arguments', `Invalid ${name}`);
  return Number(value);
}
/**
 * Finite audio and declared rawvideo backend. No native execution fallback. numericProfile names the reference whose
 * CPU and C library native option values follow (frame counts rounding to 2^63, hexadecimal -enc_time_base literals);
 * it defaults to linux-x64 with the x86_64 pixel profile and to darwin-arm64 otherwise.
 */
export interface MediaBackendOptions {readonly remixArithmetic?:RemixArithmetic;readonly pixelArithmetic?:PixelArithmetic;readonly numericProfile?:ExpressionNumericProfile;readonly bmpRleLineAlignment?:BmpOptions['rleLineAlignment'];readonly h264?:H264BackendConfiguration;readonly flac?:FlacBackendConfiguration;readonly png?:PngBackendConfiguration;readonly qoi?:QoiBackendConfiguration}
export function createMediaBackend(options:MediaBackendOptions={}): ExecutionBackend {
  const remixArithmetic=options.remixArithmetic??'separate',pixelArithmetic=options.pixelArithmetic??'aarch64';
  if(!['aarch64','scalar','x86_64'].includes(pixelArithmetic))throw new ExecutionError('unsupported-command','Invalid pixel arithmetic profile');
  const numericProfile=options.numericProfile??(pixelArithmetic==='x86_64'?'linux-x64':'darwin-arm64');
  if(numericProfile!=='darwin-arm64'&&numericProfile!=='linux-x64')throw new ExecutionError('unsupported-command','Invalid native numeric profile');
  const bmpRleLineAlignment=options.bmpRleLineAlignment??(numericProfile==='linux-x64'?64:16);
  if(![8,16,32,64].includes(bmpRleLineAlignment))throw new ExecutionError('unsupported-command','Invalid BMP RLE alignment profile');
  const qoiConfiguration=options.qoi?Object.freeze({...options.qoi}):undefined;
  const pngConfiguration=options.png?Object.freeze({...options.png}):undefined;
  const flac=options.flac?Object.freeze({...options.flac,remixArithmetic:options.flac.remixArithmetic??remixArithmetic}):null;
  const h264=options.h264?createMp4H264Backend(options.h264,pixelArithmetic,numericProfile):null;
  if(remixArithmetic!=='separate'&&remixArithmetic!=='fused')throw new ExecutionError('unsupported-command','Invalid remix arithmetic profile');
  const backend:ExecutionBackend = {
    async execute(command, context) {
      // Provider callbacks must not change the request or VFS capabilities after probing.
      command={global:command.global.map(option=>({...option})),inputs:command.inputs.map(file=>({url:file.url,options:file.options.map(option=>({...option}))})),outputs:command.outputs.map(file=>({url:file.url,options:file.options.map(option=>({...option}))}))};
      // `-f lavfi -i anoisesrc=...` becomes a virtual raw f64le mono input read in the source's frames.
      const noise=lavfiNoiseSource(command);let noiseSpan:bigint|null=null;
      if(noise){command=noise.command;noiseSpan=noise.packetSpan;const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===noise.url?Promise.resolve(noise.handle):fs.openRead(url)}};}
      rejectNativeNumericOptions(command,numericProfile);
      refuseMediaFrameSelection(command);
      refuseColorPropertyOutputs(command);
      // The matroska/webm muxer options are implemented for WebM outputs only.
      for(const file of [...command.inputs,...command.outputs])for(const option of file.options)if(MATROSKA_MUXER_OPTIONS.includes(option.name)&&(command.inputs.includes(file)||!webmOutputFormat(file.options.filter(entry=>entry.name==='-f').at(-1)?.value??null,file.url)))throw new ExecutionError('unsupported-command',`${option.name} is implemented only for WebM outputs`);
      // The microdvd demuxer's subfps, the text decoder's keep_ass_markup and the lrc muxer's precision belong to the text subtitle route.
      if(!subtitleRouteCandidate(command))for(const file of [...command.inputs,...command.outputs])for(const option of file.options)if(['-subfps','-keep_ass_markup','-precision'].includes(option.name))throw new ExecutionError('unsupported-command',`${option.name} is implemented only for text subtitle (MicroDVD/AQTitle/LRC and raw text) inputs and outputs`);
      // -f ffmetadata outputs (ffmetaenc.c) own their whole pipeline; an ffmetadata input (ffmetadec.c) as the second
      // input of an MP4 stream copy feeds -map_metadata/-map_chapters, and is refused everywhere else.
      if(ffmetadataOutputRequested(command))return executeFfmetadataOutput(command,context);
      {const routed=await routeFfmetadataInput(command,context);if(routed.outputs)return routed.outputs;context=routed.context;}
      // -f concat inputs (concatdec.c) own their whole pipeline.
      if(wantsConcatDemuxer(command))return executeConcatDemuxer(command,context);
      // image2 sequences (-f image2, or an unopened numbered/glob image name) own their whole pipeline.
      if(wantsImage2Input(command))return createImage2InputBackend({arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment}).execute(command,context);
      // showwaves/showwavespic graphs (audio in, video out) own their whole pipeline.
      if(wantsShowWavesGraph(command))return executeShowWavesGraph(command,context,{pixelArithmetic,numericProfile,png:pngConfiguration,flac});
      // showspectrum/showspectrumpic graphs (audio in, video out) own their whole pipeline.
      if(wantsShowSpectrumGraph(command))return executeShowSpectrumGraph(command,context,{pixelArithmetic,numericProfile,png:pngConfiguration,flac});
      // Graphs naming channelsplit (multi-output per channel) own their whole pipeline.
      if(wantsComplexChannelSplit(command))return executeComplexChannelSplit(command,context);
      if(wantsConcat(command))return executeConcat(command,context,flac,numericProfile);
      if(wantsComplexAudio(command,description=>{try{return filterTopologyNames(description).some(isAudioGraphFilter);}catch{return false;}}))return executeComplexAudio(command,context,flac);
      for(const option of command.global)if(option.name==='-max_error_rate')parseNativeFloatOption(option.value??'',option.name,numericProfile);
      const filesystem=context.filesystem;
      context={...context,budget:Object.freeze({...context.budget}),filesystem:Object.freeze({openRead:filesystem.openRead.bind(filesystem),openWrite:filesystem.openWrite.bind(filesystem),...(filesystem.outputExists?{outputExists:filesystem.outputExists.bind(filesystem)}:{})}),...(context.reportDiagnostic?{reportDiagnostic:context.reportDiagnostic.bind(context)}:{})};
      const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };
      if(wantsHuffyuv(command))return executeHuffyuv(command,context,numericProfile);
      // dvvideo encoding (-c:v dvvideo, or the dv muxer) of declared rawvideo input, with an optional declared s16le input
      // interleaved by the dv muxer, owns its whole pipeline.
      if(wantsDvEncode(command))return executeDvEncode(command,context,numericProfile,pixelArithmetic);
      if(command.inputs.some(file=>['gif','gif_pipe'].includes(file.options.filter(option=>option.name==='-f').at(-1)?.value??'')))return createGifBackend(pixelArithmetic,numericProfile).execute(command,context);
      // DASH output (or any dash-only muxer option) is refused or accepted before any input is opened; it precedes HLS,
      // which shares the -method/-http_user_agent/-http_persistent option names.
      if(wantsDashMux(command)){preflightDashCopy(command,context,numericProfile);return executeDashCopy(command,context,numericProfile);}
      // HLS output (or any HLS muxer option) is refused or accepted before any input is opened.
      if(wantsHlsMux(command)){preflightHlsCopy(command,context,numericProfile);return executeHlsCopy(command,context,numericProfile);}
      // Text subtitles (SRT/ASS inputs, srt/ass/framecrc/framemd5 outputs) own their whole pipeline; an undeclared input
      // that does not probe as SRT/ASS falls through to the other routes when no subtitle output is requested.
      // An MP4/MOV stream copy with a second, text subtitle input encoded to mov_text (MOV family outputs).
      if(wantsMp4TextMux(command))return executeMp4Copy(command,context);
      if(subtitleRouteCandidate(command)){const outputs=await executeSubtitle(command,context);if(outputs)return outputs;}
      // The subtitle-only options are refused everywhere else.
      for(const file of [...command.inputs,...command.outputs])for(const option of file.options)if(['-itsoffset','-scodec','-sub_charenc','-subfps','-keep_ass_markup','-precision'].includes(option.name.split(':')[0]!))unsupported(`${option.name} is implemented only for text subtitle (SRT/ASS/WebVTT/MicroDVD/MPL2/LRC and legacy) inputs`);
      // ALAC encoding (-c:a alac) of WAV input into the MOV family, Matroska and frame hash outputs owns its whole pipeline.
      if(alacEncodeRequested(command))return executeAlacEncode(command,context,numericProfile);
      // AC-3 encoding (-c:a ac3/ac3_fixed, or the ac3 default codec of the ac3 and matroska muxers) of WAV input owns its pipeline.
      if(ac3EncodeRequested(command))return executeAc3Encode(command,context,numericProfile);
      // WMA v1/v2 encoding (-c:a wmav1/wmav2, or the wmav2 default of the asf muxer) of PCM WAV input owns its pipeline; a WAV
      // carrying WMA is handed to the WMA decoder route.
      if(wmaEncodeRequested(command))return executeWmaEncode(command,context,numericProfile);
      // adpcm_ima_qt encoding (-c:a adpcm_ima_qt) of WAV input into the mov muxer owns its pipeline.
      if(adpcmImaQtMovRequested(command))return executeAdpcmImaQtMov(command,context,numericProfile);
      // pcm_bluray encoding (-c:a pcm_bluray) of WAV input into the mpegts muxer (m2ts mode for .m2ts) owns its pipeline.
      if(pcmBlurayEncodeRequested(command))return executePcmBlurayEncode(command,context);
      // pcm_dvd decoding of an MPEG program stream input (-f mpeg, or a probed .vob/.mpg/.dvd input) into a decoded-PCM output.
      if(mpegPsPcmDvdCandidate(command)){const outputs=await executeMpegPsPcmDvd(command,context);if(outputs)return outputs;}
      // MPEG-1/2 video encoding (-c:v mpeg1video/mpeg2video, or the default video codec of the m1v, m2v and mpegts muxers) of a
      // lavfi video source or declared rawvideo input: the output is rewritten to rawvideo and the backend hands its frames to
      // the attached encoder session.
      {
        const mpegVideo=prepareMpegVideoOutput(command,numericProfile);
        if(mpegVideo){
          const rewritten=mpegVideo.command,attached=attachMpegVideoOutput(context,mpegVideo.request);
          if(wantsVideoSourceGraph(rewritten))return executeVideoSourceGraph(rewritten,attached,pixelArithmetic,numericProfile);
          if(rewritten.inputs.length===1&&rewritten.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo')return executeRawVideo(rewritten,attached,pixelArithmetic,numericProfile);
          unsupported('MPEG-1/2 video encoding is implemented for -f lavfi video sources and declared rawvideo input only');
        }
      }
      // GIF input with the signature but no -f (a .gif name or input -c:v gif) decodes through the gif demuxer before any
      // output adapter rewrites the command; the rest of such requests (extension-only detection) is refused.
      if(command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&gifInputCandidate(command.inputs[0]!)&&command.inputs[0]!.url.startsWith('/')&&command.inputs[0]!.url!=='/'){
        context.signal.throwIfAborted();
        const input=command.inputs[0]!,opened=await context.filesystem.openRead(input.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
        if(await probeGifInput(source,context.signal)){const fs=context.filesystem;return createGifBackend(pixelArithmetic,numericProfile,true).execute(command,{...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}});}
      }
      refuseUnportedGif(command);
      // YUV4MPEG2 (yuv4mpegdec.c): -f yuv4mpegpipe, or one undeclared .y4m input whose head yuv4_probe claims (score 100).
      if(yuv4mpegInputDeclared(command))return executeYuv4mpegInput(command,context,{pixelArithmetic,numericProfile});
      if(yuv4mpegInputNamed(command)){
        context.signal.throwIfAborted();
        const input=command.inputs[0]!;let opened:ReadHandle|null=null;
        try{opened=await context.filesystem.openRead(input.url);}catch{opened=null;}
        if(opened){
          const probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
          const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}};
          if(await probeYuv4mpegInput(source,context.signal))return executeYuv4mpegInput(command,context,{accepted:source,pixelArithmetic,numericProfile});
        }
      }
      // Raw DV (dv.c demuxer, dvdec.c decoder): -f dv, or one undeclared input whose head dv_probe scores 75, decoded to
      // rawvideo/framecrc/framemd5 with the embedded pcm_s16le audio. Other files and commands fall through.
      {const routed=await routeDvInput(command,context,{pixelArithmetic});if(routed)return routed;}
      // IVF (ivfdec.c/ivfenc.c) and VP8 (vp8.c): -f ivf, or one undeclared input the ivf probe claims (DKIF, score 98),
      // decoded to rawvideo/framecrc/framemd5 or stream-copied into the ivf muxer; WebM/Matroska VP8 tracks decoded to the
      // same outputs and VP8/VP9 tracks copied into -f ivf/.ivf outputs. Other commands fall through.
      {const routed=await routeVp8Ivf(command,context,{pixelArithmetic});if(routed)return routed;}
      // ProRes (proresdec.c) in MOV/MP4: a declared mov-family input, or an undeclared input whose first box is ftyp, whose
      // video track carries an apch/apcn/apcs/apco/ap4h/ap4x sample entry, decoded to rawvideo/framecrc/framemd5. Other
      // files and commands fall through.
      {const routed=await routeProresMov(command,context);if(routed)return routed;}
      // MPEG-4 Part 2 (mpeg4videodec.c): -f m4v, or one undeclared input whose head mpeg4video_probe claims, and AVI,
      // MOV/MP4 and Matroska inputs whose video track is MPEG-4 Part 2, decoded to rawvideo/framecrc/framemd5. Other files
      // and commands fall through.
      {const routed=await routeMpeg4Video(command,context,{pixelArithmetic});if(routed)return routed;}
      // WebP (webp.c and img2dec.c webp_pipe): -f webp_pipe, or one undeclared input whose head webp_probe claims (RIFF/WEBP,
      // score 99), decoded to rawvideo/framecrc/framemd5 or stream-copied; animated files (webp_anim, score 100) are refused.
      {const routed=await routeWebpInput(command,context,{arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment});if(routed)return routed;}
      // TIFF (tiff.c and img2dec.c tiff_pipe): -f tiff_pipe, or one undeclared .tif/.tiff input whose head tiff_probe
      // claims (score 51, above image2's 50 for the extension), decoded to rawvideo/framecrc/framemd5 or stream-copied.
      {const routed=await routeTiffInput(command,context,{arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment});if(routed)return routed;}
      // Targa, SGI, Sun Raster and PCX (targa.c, sgidec.c, sunrast.c, pcx.c and img2dec.c's sgi_pipe, sunrast_pipe and
      // pcx_pipe): a declared pipe, or one undeclared image-named input (.tga, .sgi, .ras/.sun/..., .pcx) whose head a pipe
      // probe claims (score 51) or which the image2 demuxer reads, decoded to rawvideo/framecrc/framemd5 or stream-copied.
      {const routed=await routeImageCodecInput(command,context,{arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment});if(routed)return routed;}
      // Raw H.264 (h264dec.c): -f h264, or one undeclared input named .h264/.264/.h26l/.avc that the h264 probe claims (and
      // the MP4 and MPEG-TS probes, which score higher, do not). Other undeclared names are not content-probed here.
      if(h264RawInputDeclared(command))return executeH264RawInput(command,context,{h264:options.h264,probeScore:0});
      if(h264RawInputNamed(command)){
        context.signal.throwIfAborted();
        const input=command.inputs[0]!;let opened:ReadHandle|null=null;
        try{opened=await context.filesystem.openRead(input.url);}catch{opened=null;}
        if(opened){
          const probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})}),maxRead=Math.min(65536,context.budget.maxBufferBytes);
          const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}};
          const score=await probeH264RawInput(source,context.signal,maxRead);
          if(score>0&&!await probeMp4Ftyp(source,context.signal)&&await probeMpegTsInput(source,context.signal,maxRead)<=score)return executeH264RawInput(command,context,{accepted:source,h264:options.h264,probeScore:score});
        }
      }
      // Raw HEVC (hevcdec.c): -f hevc, or one undeclared input named .hevc/.h265/.265 that the hevc probe claims (and the
      // MP4 and MPEG-TS probes, which score higher, and the h264 probe, registered first with the same score, do not).
      if(hevcRawInputDeclared(command))return executeHevcRawInput(command,context,{probeScore:0});
      if(hevcRawInputNamed(command)){
        context.signal.throwIfAborted();
        const input=command.inputs[0]!;let opened:ReadHandle|null=null;
        try{opened=await context.filesystem.openRead(input.url);}catch{opened=null;}
        if(opened){
          const probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})}),maxRead=Math.min(65536,context.budget.maxBufferBytes);
          const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}};
          const score=await probeHevcRawInput(source,context.signal,maxRead);
          if(score>0&&!await probeMp4Ftyp(source,context.signal)&&await probeMpegTsInput(source,context.signal,maxRead)<=score&&await probeH264RawInput(source,context.signal,maxRead)<score)return executeHevcRawInput(command,context,{accepted:source,probeScore:score});
        }
      }
      // MPEG-1/2 video (mpegvideodec.c): -f mpegvideo, or one undeclared .m1v/.m2v/.mpv input that mpegvideo_probe claims;
      // MPEG-TS and Matroska inputs carrying MPEG video decoded to rawvideo/framecrc/framemd5.
      {
        const candidate=mpegVideoInputCandidate(command);
        if(candidate==='declared')return (await executeMpegVideoInput(command,context,{pixelArithmetic,numericProfile}))!;
        const input=command.inputs[0];
        const containerFormat=input?input.options.filter(option=>option.name==='-f').at(-1)?.value:undefined;
        if(input&&(candidate==='named'||mpegVideoDecodeOutput(command)&&(containerFormat===undefined||containerFormat==='mpegts'||containerFormat==='matroska'))&&input.url.startsWith('/')&&input.url!=='/'){
          context.signal.throwIfAborted();
          let opened:ReadHandle|null=null;
          try{opened=await context.filesystem.openRead(input.url);}catch{opened=null;}
          if(opened){
            const probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
            const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}};
            const routeOptions={accepted:source,pixelArithmetic,numericProfile};
            if(candidate==='named'){const outputs=await executeMpegVideoInput(command,context,routeOptions);if(outputs)return outputs;}
            else{
              const maxRead=Math.min(65536,context.budget.maxBufferBytes);
              const kind=containerFormat==='mpegts'||containerFormat===undefined&&await probeMpegTsInput(source,context.signal,maxRead)>0?'mpegts':containerFormat==='matroska'||containerFormat===undefined&&await probeMatroskaInput(source,context.signal,maxRead)>0?'matroska':null;
              if(kind){const outputs=await executeMpegVideoContainer(command,context,source,kind,routeOptions);if(outputs)return outputs;}
            }
          }
        }
      }
      // H.263 (h263dec.c) and FLV1 (flvdec.c): -f h263, or one undeclared input h263_probe claims once the container and raw
      // video probes above declined, and FLV inputs (declared or probed) whose video stream is FLV1, decoded to
      // rawvideo/framecrc/framemd5. Other files and commands fall through (FLV H.264/audio to the FLV routes below).
      {const routed=await routeH263Video(command,context,{pixelArithmetic});if(routed)return routed;}
      // ADTS output (-f adts, .aac/.adts) is AAC stream copy from MP4/MOV inputs; other requests are refused before any I/O.
      if(adtsOutputRequested(command)){
        // The adts muxer's default (or an explicit -c:a aac) encoder is the native aac encoder: PCM inputs are encoded; a
        // declared or ftyp-probed MP4/MOV input stays on the stream copy route below, which refuses AAC re-encoding.
        const adtsInputFormat=command.inputs.length===1?command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value??undefined:undefined;
        if(wantsAacEncode(command)&&!(adtsInputFormat!==undefined&&['mp4','mov','m4a'].includes(adtsInputFormat))){
          if(adtsInputFormat!==undefined||!command.inputs[0]!.url.startsWith('/')||command.inputs[0]!.url==='/')return executeAacEncode(command,context,numericProfile);
          context.signal.throwIfAborted();
          const opened=await context.filesystem.openRead(command.inputs[0]!.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
          if(!await probeMp4Ftyp(source,context.signal))return executeAacEncode(command,context,numericProfile);
          preflightAdtsCopy(command);
          return executeAdtsMp4Copy(command,context,source);
        }
        preflightAdtsCopy(command);
        if(adtsDeclaredMp4Input(command))return executeAdtsMp4Copy(command,context);
        context.signal.throwIfAborted();
        const opened=await context.filesystem.openRead(command.inputs[0]!.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
        if(!await probeMp4Ftyp(source,context.signal))unsupported('ADTS output is implemented for AAC stream copy from MP4/MOV inputs (ftyp first) only');
        return executeAdtsMp4Copy(command,context,source);
      }
      // Segment output (-f segment/stream_segment/ssegment, or any segment muxer option) is stream copy from MP4/MOV into
      // mpegts segments; other requests are refused before any output.
      if(segmentOutputRequested(command)){
        const plan=preflightSegmentOutput(command,numericProfile),route=segmentRoute(plan);
        // opt_map: a non-optional map that matches nothing fails option parsing with EINVAL.
        const mapFailure=(error:unknown)=>{throw error instanceof ExecutionError&&error.message==='MP4 map matches no streams'?new ExecutionError('invalid-arguments',"Stream map '' matches no streams.",{exitCode:234}):error;};
        if(plan.mpegts.declared==='mp4')return executeMpegTsMp4(command,context,undefined,route).catch(mapFailure);
        if(plan.mpegts.declared==='mpegts')return executeMpegTsRemux(command,context,{probeScore:0,route});
        context.signal.throwIfAborted();
        const opened=await context.filesystem.openRead(plan.mpegts.input.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
        if(plan.mpegts.declared===null){
          if(await probeMp4Ftyp(source,context.signal))return executeMpegTsMp4(command,context,source,route).catch(mapFailure);
          if(await wantsMatroskaInput(command,source,context))unsupported('Segment output from Matroska input is not implemented');
          const tsScore=await probeMpegTsInput(source,context.signal,Math.min(65536,context.budget.maxBufferBytes));
          if(tsScore>0)return executeMpegTsRemux(command,context,{accepted:source,probeScore:tsScore,route});
        }
        const mp3=await acceptMp3Input(command,context,source);
        if(mp3)return executeMpegTsMp3(command,context,mp3.reader,mp3.info,route);
        unsupported('Segment output is implemented for stream copy from MP4/MOV (ftyp first), MPEG-TS and MP3 inputs only');
      }
      // MPEG program stream output (-f mpeg/vob/dvd/svcd/vcd, .mpg/.mpeg/.vob/.dvd) past the encoding routes is stream copy
      // from MPEG-TS and MP3/MP2 inputs; other requests are refused before any output.
      if(mpegPsOutputRequested(command)){
        if(mpegPsAudioEncodeRequested(command))return executeMpegPsAudioEncode(command,context,numericProfile);
        const plan=preflightMpegPsCopy(command),route=mpegPsCopyRoute(plan);
        if(plan.declared==='mpegts')return executeMpegTsRemux(command,context,{probeScore:0,route});
        if(plan.declared==='mpegps')unsupported('MPEG program stream input is not implemented');
        context.signal.throwIfAborted();
        const opened=await context.filesystem.openRead(plan.mpegts.input.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
        if(plan.declared===null){
          if(await probeMp4Ftyp(source,context.signal))unsupported('MPEG program stream output from MP4/MOV input is not implemented (the mux rate depends on the bit rate mov.c derives from the sample table)');
          if(await wantsMatroskaInput(command,source,context))unsupported('MPEG program stream output from Matroska input is not implemented');
          const tsScore=await probeMpegTsInput(source,context.signal,Math.min(65536,context.budget.maxBufferBytes));
          if(tsScore>0)return executeMpegTsRemux(command,context,{accepted:source,probeScore:tsScore,route});
        }
        const mp3=await acceptMp3Input(command,context,source);
        if(mp3)return executeMpegTsMp3(command,context,mp3.reader,mp3.info,route);
        unsupported('MPEG program stream output is implemented for stream copy from MPEG-TS and MP3/MP2 inputs and for the MPEG-1/2 video and AC-3 encoders only');
      }
      // MPEG-TS output (-f mpegts, .ts/.m2t/.mts) is stream copy from MP4/MOV, MPEG-TS and MP3 inputs; other requests are
      // refused before any output.
      if(mpegTsOutputRequested(command)){
        const plan=preflightMpegTsOutput(command);
        if(plan.declared==='mp4')return executeMpegTsMp4(command,context);
        if(plan.declared==='mpegts')return executeMpegTsRemux(command,context,{probeScore:0});
        context.signal.throwIfAborted();
        const opened=await context.filesystem.openRead(plan.input.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
        if(plan.declared===null){
          if(await probeMp4Ftyp(source,context.signal))return executeMpegTsMp4(command,context,source);
          if(await wantsMatroskaInput(command,source,context))unsupported('MPEG-TS output from Matroska input is not implemented (Native muxes FLAC tracks as unrecognizable private data streams)');
          const tsScore=await probeMpegTsInput(source,context.signal,Math.min(65536,context.budget.maxBufferBytes));
          if(tsScore>0)return executeMpegTsRemux(command,context,{accepted:source,probeScore:tsScore});
        }
        const mp3=await acceptMp3Input(command,context,source);
        if(mp3)return executeMpegTsMp3(command,context,mp3.reader,mp3.info);
        unsupported('MPEG-TS output is implemented for stream copy from MP4/MOV (ftyp first), MPEG-TS and MP3 inputs only');
      }
      // FLV output (-f flv, .flv) is stream copy from MP4/MOV and MP3 inputs here; WAV and raw PCM inputs continue to the
      // registry's flv muxer (pcm_s16le/pcm_u8). Other inputs are refused before any output.
      if(flvOutputRequested(command)&&command.inputs.length===1&&command.outputs.length===1&&command.inputs[0]!.url.startsWith('/')&&command.inputs[0]!.url!=='/'){
        const input=command.inputs[0]!,declared=input.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(declared!==undefined&&declared!==null&&['mp4','mov','m4a','mp3','flv','live_flv'].includes(declared)){
          const plan=preflightFlvOutput(command);
          if(plan.declared==='mp4')return executeFlvMp4(command,context);
          if(plan.declared==='flv')return executeFlvInput(command,context,{});
        }
        if(declared===undefined||declared==='mp3'){
          context.signal.throwIfAborted();
          const opened=await context.filesystem.openRead(input.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
          if(declared===undefined){
            if(await probeMp4Ftyp(source,context.signal)){preflightFlvOutput(command);return executeFlvMp4(command,context,source);}
            if(await wantsFlvInput(command,source,context))return executeFlvInput(command,context,{accepted:source});
            if(await wantsMatroskaInput(command,source,context))unsupported('FLV output from Matroska input is not implemented');
            if(await probeOggInput(source,context.signal)===100)unsupported('FLV output from Ogg input is not implemented (FLAC and Opus need enhanced FLV)');
            if(await probeMpegTsInput(source,context.signal,Math.min(65536,context.budget.maxBufferBytes))>0)unsupported('FLV output from MPEG-TS input is not implemented');
          }
          const head=source.size>=12n?await source.readAt(0n,12,context.signal):new Uint8Array(0),tag=String.fromCharCode(...head.subarray(0,4));
          const riff=tag==='RIFF'&&String.fromCharCode(...head.subarray(8,12))==='WAVE';
          const mp3=riff||tag==='fLaC'?null:await acceptMp3Input(command,context,source);
          if(mp3){preflightFlvOutput(command);return executeFlvMp3(command,context,mp3.reader,mp3.info);}
          if(declared==='mp3')unsupported('FLV output from this -f mp3 input is not implemented');
          if(tag==='fLaC')unsupported('FLV output from FLAC input is not implemented (FLAC needs enhanced FLV)');
          const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}};
        }
      }
      // MP3 output (-f mp3, .mp3) is MPEG audio layer III stream copy from MP3 and MPEG-TS inputs (the build has no MP3
      // encoder); other requests are refused before any output.
      if(mp3OutputRequested(command)){
        const plan=preflightMp3Output(command);
        if(plan.declared==='mpegts')return executeMp3OutputFromMpegTs(command,context,{probeScore:0});
        context.signal.throwIfAborted();
        const opened=await context.filesystem.openRead(plan.input.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
        if(plan.declared===null){
          if(await probeMp4Ftyp(source,context.signal))unsupported('MP3 output from MP4/MOV input is not implemented (the MP4 demuxer does not read MPEG audio tracks)');
          if(await wantsMatroskaInput(command,source,context))unsupported('MP3 output from Matroska input is not implemented (the Matroska demuxer does not read A_MPEG/L3 tracks)');
          const tsScore=await probeMpegTsInput(source,context.signal,Math.min(65536,context.budget.maxBufferBytes));
          if(tsScore>0)return executeMp3OutputFromMpegTs(command,context,{accepted:source,probeScore:tsScore});
        }
        const mp3=await acceptMp3Input(command,context,source);
        if(mp3)return executeMp3OutputFromMp3(command,context,mp3.reader,mp3.info);
        unsupported('MP3 output is implemented for MPEG audio stream copy from MP3 and MPEG-TS inputs only (the reference build has no MP3 encoder)');
      }
      // Ogg output (-f ogg/oga/opus, .ogg/.oga/.opus): stream copy from Ogg and FLAC inputs here and in the FLAC branch,
      // FLAC encoding from WAV or raw PCM through the registry's ogg/oga muxers; other inputs are refused before any output.
      if(oggOutputRequested(command)){
        const oggPlan=preflightOggOutput(command);
        if(command.inputs.length!==1)unsupported('Ogg output requires exactly one input');
        const input=command.inputs[0]!,declared=input.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(declared==='ogg')return executeOggInput(command,context,{flac});
        if(declared===undefined){
          context.signal.throwIfAborted();
          if(!input.url.startsWith('/')||input.url==='/')unsupported('Ogg output requires an absolute virtual input path');
          const opened=await context.filesystem.openRead(input.url),probeRead=opened.probeRead?.bind(opened),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
          if(await probeOggInput(source,context.signal)===100)return executeOggInput(command,context,{accepted:source,flac});
          const head=source.size>=12n?await source.readAt(0n,12,context.signal):new Uint8Array(0);
          const tag=String.fromCharCode(...head.subarray(0,4)),riff=tag==='RIFF'&&String.fromCharCode(...head.subarray(8,12))==='WAVE';
          if(riff&&oggPlan.muxer==='opus')unsupported('The opus muxer takes Opus (its default codec) or stream copy; Opus encoding is not implemented');
          if(tag!=='fLaC'&&!riff)unsupported('Ogg output is implemented for stream copy from Ogg and FLAC inputs and for FLAC encoding from WAV or raw PCM inputs');
          const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}};
        }else if(oggPlan.muxer==='opus'&&declared!=='flac')unsupported('The opus muxer takes Opus (its default codec) or stream copy; Opus encoding is not implemented');
        else if(declared!=='flac'&&declared!=='wav'&&!containerFormat(declared??'')?.headerless)unsupported(`Ogg output from -f ${declared} input is not implemented (only Ogg and FLAC stream copy, and FLAC encoding from WAV or raw PCM)`);
      }
      // JPEG input (jpeg_pipe, image2pipe/image2 with mjpeg) decodes here, before any output adapter rewrites the command.
      const requestedOutputFormat=command.outputs.length===1?command.outputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value??null:null;
      const jpegOutputFormat=requestedOutputFormat;
      if(command.inputs.length===1)refuseRawMjpegInput(command.inputs[0]!.options);
      if(command.inputs.length===1&&declaredJpegInput(command.inputs[0]!.options))return createJpegBackend({arithmetic:pixelArithmetic,numericProfile,mode:command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='image2'?'image2':'pipe',requestedOutputFormat:jpegOutputFormat}).execute(command,context);
      if(command.inputs.length===1&&command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='image2'&&!command.inputs[0]!.options.some(option=>pngCodecOption(option.name))&&image2CodecForPath(command.inputs[0]!.url)==='mjpeg'){
        const url=command.inputs[0]!.url;
        if(image2NumberTest(url)||/[*?{]/.test(url))unsupported('image2 sequences and glob patterns of JPEG files are not implemented');
        return createJpegBackend({arithmetic:pixelArithmetic,numericProfile,mode:'image2',requestedOutputFormat:jpegOutputFormat}).execute(command,context);
      }
      // image2 sequences ride the image2pipe encoders of the declared rawvideo paths; the attached session writes one file per image.
      // An undeclared input named like a JPEG may decode through the JPEG route, which prepares image2 itself; its refusal waits for the probe.
      let deferredImage2:unknown=null,image2:ReturnType<typeof prepareImage2Output>=null;
      try{image2=prepareImage2Output(command,numericProfile);}catch(error){
        const input=command.inputs.length===1?command.inputs[0]!:null;
        const declared=input?.options.filter(option=>option.name==='-f').at(-1)?.value;
        // Also image2pipe input without a decoder, whose packets may probe as JPEG.
        if(!(error instanceof ExecutionError)||!input||!input.url.startsWith('/')||!(declared===undefined&&image2CodecForPath(input.url)==='mjpeg'||declared==='image2pipe'&&!input.options.some(option=>pngCodecOption(option.name))))throw error;
        deferredImage2=error;
      }
      if(image2){command=image2.command;context=attachImage2Output(context,image2.request);}
      // GIF rides the linear video backends as rawvideo; the attached session encodes and muxes the claimed output.
      const gif=prepareGifOutput(command,numericProfile);
      if(gif){command=gif.command;context=attachGifOutput(context,gif.request);}
      // Video source filters run through -f lavfi or a zero-input -filter_complex graph; the lavfi device takes no other graph.
      if(wantsVideoSourceGraph(command))return executeVideoSourceGraph(command,context,pixelArithmetic,numericProfile);
      // The lavfi input device (libavdevice) is ported for the video sources only; zero-input -filter_complex graphs carry the audio sources instead.
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='lavfi'))unsupported('The lavfi input device (-f lavfi) is not implemented; use -filter_complex with the sine or anullsrc source and no input file');
      if(wantsAudioSourceGraph(command))return executeAudioSourceGraph(command,context,numericProfile);
      // yuv4mpegpipe rides the rawvideo muxer paths; the attached filesystem frames its output.
      const yuv4mpeg=prepareYuv4mpegOutput(command,numericProfile);
      if(yuv4mpeg){command=yuv4mpeg.command;context=attachYuv4mpegOutput(context,yuv4mpeg.request);}
      // AVI video rides the declared rawvideo path; audio-only AVI output stays on the PCM path (the registry's avi muxer).
      const rawVideoInput=command.inputs.length===1&&command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo';
      const aviVideo=rawVideoInput?prepareAviVideoOutput(command):null;
      if(aviVideo){command=aviVideo.command;context=attachAviVideoOutput(context,aviVideo.request);}
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='png_pipe'))return createPngBackend(pixelArithmetic,numericProfile,pngConfiguration).execute(command,context);
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='qoi_pipe'))return createQoiBackend(pixelArithmetic,numericProfile,false,qoiConfiguration).execute(command,context);
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='pbm_pipe'))return createPbmBackend(pixelArithmetic,numericProfile).execute(command,context);
      if(wantsAsfInput(command))return executeAsfCopy(command,context,undefined,numericProfile==='darwin-arm64');
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='bmp_pipe'))return createBmpBackend(bmpRleLineAlignment,pixelArithmetic,numericProfile).execute(command,context);
      if(command.inputs.some(file=>declaredPnmCodec(file.options)!==null))return createPnmBackend(pixelArithmetic,numericProfile).execute(command,context);
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='image2pipe')){
        // image2pipe with the gif decoder is the gif_pipe demuxer under another name.
        const asGifPipe=(file:typeof command.inputs[number])=>({...file,options:file.options.map(option=>option.name==='-f'?{...option,value:'gif_pipe'}:option)});
        if(command.inputs.length===1&&command.inputs[0]!.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value==='gif')return createGifBackend(pixelArithmetic,numericProfile).execute({...command,inputs:[asGifPipe(command.inputs[0]!)]},context);
        let qoi=command.inputs.some(file=>file.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value==='qoi'),png=command.inputs.some(file=>file.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value==='png'),pbm=command.inputs.some(file=>file.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value==='pbm');
        const input=command.inputs[0];
        if(command.inputs.length===1&&command.outputs.length===1&&input&&input.url.startsWith('/')&&input.url!=='/'&&command.outputs[0]!.url.startsWith('/')&&command.outputs[0]!.url!=='/'&&input.url.replace(/\/{2,}/g,'/')!==command.outputs[0]!.url.replace(/\/{2,}/g,'/')&&!input.options.some(option=>pngCodecOption(option.name))){
          // image2pipe selects a decoder from packet bytes. Retain the exact
          // accepted source rather than reopening it after asynchronous probing.
          context.signal.throwIfAborted();const source=await context.filesystem.openRead(input.url),probeRead=source.probeRead?.bind(source),accepted=Object.freeze({size:source.size,readAt:source.readAt.bind(source),...(probeRead?{probeRead}:{})});
          if(await probeGifInput(accepted,context.signal)){const fs=context.filesystem;return createGifBackend(pixelArithmetic,numericProfile).execute({...command,inputs:[asGifPipe(input)]},{...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(accepted):fs.openRead(url)}});}
          // img2dec.c: the first 2048 bytes select the codec of the first image pipe demuxer whose probe is positive.
          const jpegCodec=await image2PipeJpeg(accepted,context.signal);
          // With no probe match img_read_header falls back to ff_guess_image2_codec(url) (LJPEG folded into MJPEG).
          const guessed=image2CodecForPath(input.url);
          const decodeJpeg=()=>{const fs=context.filesystem;return createJpegBackend({arithmetic:pixelArithmetic,numericProfile,mode:'pipe',requestedOutputFormat:jpegOutputFormat}).execute({...command,inputs:[{...input,options:[...input.options,{name:'-c:v',value:'mjpeg'}]}]},{...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(accepted):fs.openRead(url)}});};
          if(jpegCodec)return decodeJpeg();
          // FFD8 data no image pipe probe accepts: the file name's codec, or no codec at all.
          if(jpegCodec===null){
            if(guessed==='mjpeg')return decodeJpeg();
            if(guessed===null)throw new ExecutionError('invalid-arguments','Decoding requested, but no decoder found for: none',{exitCode:234});
            unsupported(`image2pipe input starting with a JPEG SOI that jpeg_probe rejects, named for the ${guessed} codec, is not implemented`);
          }
          if(deferredImage2!==null&&guessed!=='mjpeg')throw deferredImage2;
          png=await probePngInput(accepted,context.signal);
          if(!png)qoi=await probeQoiInput(accepted,context.signal);
          if(!png&&!qoi)pbm=await probePbmInput(accepted,context.signal);
          const pnm=!png&&!qoi&&!pbm?await probePnmInput(accepted,input.url,context.signal):null;
          const bmp=!png&&!qoi&&!pbm&&!pnm&&await probeBmpInput(accepted,context.signal);
          if(!png&&!qoi&&!pbm&&!pnm&&!bmp&&guessed==='mjpeg')return decodeJpeg();
          if(deferredImage2!==null)throw deferredImage2;
          if(png||qoi||pbm||pnm||bmp)command={...command,inputs:[{...input,options:[...input.options,{name:'-c:v',value:png?'png':qoi?'qoi':pbm?'pbm':pnm??'bmp'}]}]};
          const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(accepted):fs.openRead(url)}};
          if(pnm)return createPnmBackend(pixelArithmetic,numericProfile).execute(command,context);
        }
        if(deferredImage2!==null)throw deferredImage2;
        return (qoi?createQoiBackend(pixelArithmetic,numericProfile,false,qoiConfiguration):pbm?createPbmBackend(pixelArithmetic,numericProfile):png?createPngBackend(pixelArithmetic,numericProfile,pngConfiguration):createBmpBackend(bmpRleLineAlignment,pixelArithmetic,numericProfile)).execute(command,context);
      }
      if(wantsProresOutput(command))return executeProresOutput(command,context,numericProfile);
      // Raw v210/v210x input, forced packed decoders, packed encoders and 16-bit-container rawvideo layouts.
      if(wantsPackedTenBitVideo(command))return executePackedTenBitVideo(command,context,pixelArithmetic,numericProfile);
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo')&&command.outputs.some(file=>file.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value==='qoi'))return createQoiBackend(pixelArithmetic,numericProfile,false,qoiConfiguration).execute(command,context);
      if(command.inputs.length===1&&command.outputs.length===1&&command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo'&&['pgm','ppm','pgmyuv','pam'].includes(command.outputs[0]!.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value??''))return executeRawVideo(command,context,pixelArithmetic,numericProfile);
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo')&&command.outputs.some(file=>file.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value==='pbm'))return createPbmBackend(pixelArithmetic,numericProfile).execute(command,context);
      if(command.inputs.some(file=>file.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo')&&command.outputs.some(file=>file.options.filter(option=>pngCodecOption(option.name)).at(-1)?.value==='png'))return createPngBackend(pixelArithmetic,numericProfile,pngConfiguration).execute(command,context);
      // Matroska output of a declared MP4/MOV input is a stream copy route of its own (no PCM/mp4 muxer).
      if(command.inputs.length===1&&['mp4','mov','m4a'].includes(command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value??'')&&matroskaOutputRequested(command))return executeMatroskaMp4Copy(command,context);
      if(command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&matroskaOutputRequested(command)&&command.inputs[0]!.url.startsWith('/'))preflightMatroskaOutput(command);
      // Raw H.264 output (-f h264, .h264/.264) of a declared MP4/MOV input: stream copy with the auto-inserted h264_mp4toannexb.
      const rawH264Input=command.inputs.length===1?command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value??undefined:undefined;
      if(rawH264Input!==undefined&&['mp4','mov','m4a'].includes(rawH264Input)&&h264RawOutputRequested(command))return executeH264RawMp4(command,context);
      if(command.inputs.length===1&&rawH264Input===undefined&&h264RawOutputRequested(command)&&command.inputs[0]!.url.startsWith('/'))preflightH264RawOutput(command,'this');
      // Raw HEVC output (-f hevc, .hevc/.h265/.265) of a declared MOV-family or Matroska input: stream copy with the
      // auto-inserted hevc_mp4toannexb.
      if(rawH264Input!==undefined&&MOV_DEMUXER_NAMES.includes(rawH264Input)&&hevcRawOutputRequested(command))return executeHevcRawMp4(command,context);
      if(command.inputs.length===1&&rawH264Input===undefined&&hevcRawOutputRequested(command)&&command.inputs[0]!.url.startsWith('/'))preflightHevcRawOutput(command,'this');
      if(wantsAacEncode(command))return executeAacEncode(command,context,numericProfile);
      // An undeclared input is magic probed (opened) below. A request already routed to MP4 copy is checked first, so its refusals open nothing.
      if(command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&!wantsMp4H264Decode(command)&&wantsMp4Copy(command))preflightMp4Copy(command,context);
      const probeFilesystem=context.filesystem,probeUrl=command.inputs[0]?.url;
      let probedReader:ReadHandle|undefined;
      const flacInput=await probeFlacInput(command,{...context,filesystem:{...probeFilesystem,openRead:url=>probeFilesystem.openRead(url).then(handle=>{
        const retained=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
        if(url===probeUrl)probedReader=retained;
        return retained;
      })}});
      // Non-FLAC dispatch also consumes the same source accepted by the probe.
      const acceptedReader=probedReader;
      if(acceptedReader)context={...context,filesystem:{...probeFilesystem,openRead:url=>url===probeUrl?Promise.resolve(acceptedReader):probeFilesystem.openRead(url)}};
      if(deferredImage2!==null&&(flacInput||!acceptedReader||!await probeJpegInput(acceptedReader,command.inputs[0]!.url,context.signal)))throw deferredImage2;
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&matroskaOutputRequested(command)&&await probeMp4Ftyp(acceptedReader,context.signal))return executeMatroskaMp4Copy(command,context,acceptedReader);
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&h264RawOutputRequested(command)&&await probeMp4Ftyp(acceptedReader,context.signal))return executeH264RawMp4(command,context,acceptedReader);
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&hevcRawOutputRequested(command)&&await probeMp4Ftyp(acceptedReader,context.signal))return executeHevcRawMp4(command,context,acceptedReader);
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&await probeGifInput(acceptedReader,context.signal)){
        // The output adapters above rewrite the command to rawvideo; the GIF route is verified for its own outputs only.
        if(image2||gif||yuv4mpeg||aviVideo)unsupported('GIF input is implemented for rawvideo, framecrc, framemd5 and image2pipe (bmp/qoi) outputs only');
        return createGifBackend(pixelArithmetic,numericProfile,true).execute(command,context);
      }
      // WebP content under another name: webp_probe claims it here, from the already accepted reader.
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')){
        const head=acceptedReader.size>=12n?await acceptedReader.readAt(0n,Number(acceptedReader.size<32n?acceptedReader.size:32n),context.signal):new Uint8Array(0);
        if(webpAnimProbeScore(head)||webpProbeScore(head)){
          if(image2||gif||yuv4mpeg||aviVideo)unsupported('WebP input is implemented for rawvideo, framecrc, framemd5 and image2pipe (stream copy) outputs only');
          const routed=await routeWebpInput(command,context,{arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment,accepted:acceptedReader});
          if(routed)return routed;
        }
        // TIFF content under another name: tiff_probe (51) outranks image2's extension score and the other image probes here.
        if(tiffProbeScore(head.subarray(0,4))){
          if(image2||gif||yuv4mpeg||aviVideo)unsupported('TIFF input is implemented for rawvideo, framecrc, framemd5 and image2pipe (stream copy) outputs only');
          const routed=await routeTiffInput(command,context,{arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment,accepted:acceptedReader});
          if(routed)return routed;
        }
        // DPX, SGI, Sun Raster and PCX content under another name: their pipe probes (51) outrank image2's extension score.
        if(await probeImageCodecPipe(acceptedReader,context.signal,context.budget.maxBufferBytes)){
          if(image2||gif||yuv4mpeg||aviVideo)unsupported('DPX, SGI, Sun Raster and PCX input is implemented for rawvideo, framecrc, framemd5 and image2pipe (stream copy) outputs only');
          const routed=await routeImageCodecInput(command,context,{arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment,accepted:acceptedReader});
          if(routed)return routed;
        }
      }
      if(!flacInput){const routed=await routeTta(command,context,acceptedReader,numericProfile==='linux-x64'?64:32);if(routed)return routed;}
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&await probePngInput(acceptedReader,context.signal)){const input=command.inputs[0]!;return createPngBackend(pixelArithmetic,numericProfile,pngConfiguration,true).execute({...command,inputs:[{...input,options:[{name:'-f',value:'png_pipe'},...input.options]}]},context);}
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&await probeQoiInput(acceptedReader,context.signal)){const input=command.inputs[0]!;return createQoiBackend(pixelArithmetic,numericProfile,true,qoiConfiguration).execute({...command,inputs:[{...input,options:[{name:'-f',value:'qoi_pipe'},...input.options]}]},context);}
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&await probePbmInput(acceptedReader,context.signal)){const input=command.inputs[0]!;return createPbmBackend(pixelArithmetic,numericProfile,true).execute({...command,inputs:[{...input,options:[{name:'-f',value:'pbm_pipe'},...input.options]}]},context);}
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')){const input=command.inputs[0]!,pnm=await probePnmInput(acceptedReader,input.url,context.signal);if(pnm)return createPnmBackend(pixelArithmetic,numericProfile).execute({...command,inputs:[{...input,options:[{name:'-f',value:pnm+'_pipe'},...input.options]}]},context);}
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&await probeBmpInput(acceptedReader,context.signal)){const input=command.inputs[0]!;
        // A nonzero reserved field drops bmp_probe to 12, under img_read_probe's AVPROBE_SCORE_EXTENSION (50) for an opened file
        // with an image tag extension other than raw/gif: the image2 demuxer reads the whole file as one packet (pb open, PT_NONE),
        // its codec from the first 2048 bytes (bmp_probe is the first image pipe probe).
        if(image2OpenedProbeScore(input.url)>await bmpProbeScore(acceptedReader,context.signal))return createImage2InputBackend({arithmetic:pixelArithmetic,numericProfile,bmpRleLineAlignment}).execute({...command,inputs:[{...input,options:[{name:'-f',value:'image2'},{name:'-pattern_type',value:'none'},...(input.options.some(option=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(option.name))?[]:[{name:'-c:v',value:'bmp'}]),...input.options]}]},context);
        return createBmpBackend(bmpRleLineAlignment,pixelArithmetic,numericProfile,true).execute({...command,inputs:[{...input,options:[{name:'-f',value:'bmp_pipe'},...input.options]}]},context);}
      // An undeclared WAV carrying a WMA-family format tag: wmav1/wmav2 are decoded, wmapro/wmavoice/wmalossless refused.
      // (A declared -f wav input keeps its I/O-free refusals and is dispatched with the IMA WAV probe below.)
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')){
        const tag=await probeWavFormatTag(acceptedReader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal});
        const family=tag===null?undefined:WMA_FAMILY_TAGS[tag];
        if(family==='wmav1'||family==='wmav2'){planWmaCommand(command);context.signal.throwIfAborted();return executeWma(command,context,acceptedReader);}
        if(family)unsupported(`The ${family} decoder is not implemented; only wmav1 and wmav2 are`);
      }
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')&&await probeAsf(acceptedReader,Math.max(1,Math.min(16,context.budget.maxBufferBytes)),context.signal))return executeAsfCopy(command,context,acceptedReader,numericProfile==='darwin-arm64');
      // Raw WavPack (wvdec.c): -f wv, or an undeclared input wv_probe claims (score 100 on the first block header).
      if(!flacInput&&command.inputs.length===1){
        const input=command.inputs[0]!;
        if(wavpackInputDeclared(command)){planWavpackCommand(command);context.signal.throwIfAborted();return executeWavpack(command,context,acceptedReader??await waitImaWavIo(context.filesystem.openRead(input.url),context.signal));}
        if(!input.options.some(option=>option.name==='-f')&&acceptedReader&&await detectWv(acceptedReader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal}))return executeWavpack(command,context,acceptedReader);
      }
      // Monkey's Audio (ape.c): -f ape, or an undeclared input ape_probe claims ('MAC ' at offset 0, whatever its name).
      if(!flacInput&&command.inputs.length===1){
        const input=command.inputs[0]!;
        if(apeInputDeclared(command)){planApeCommand(command);context.signal.throwIfAborted();return executeApeDecode(command,context,acceptedReader??await waitImaWavIo(context.filesystem.openRead(input.url),context.signal),{numericProfile});}
        if(!input.options.some(option=>option.name==='-f')&&acceptedReader&&await detectApeInput(acceptedReader,context.signal))return executeApeDecode(command,context,acceptedReader,{numericProfile});
      }
      // Apple CAF (cafdec.c): -f caf, or an undeclared input read_probe claims ('caff', version 1, a 32-byte desc). PCM streams
      // continue to the PCM backend's caf descriptor with -f caf declared; ALAC and AAC are decoded, ALAC and adpcm_ima_qt
      // copied into caf and every codec listed by framecrc/framemd5 stream copy on the CAF route.
      if(!flacInput&&command.inputs.length===1){
        const routed=await routeCafInput(command,context,acceptedReader);
        if(routed&&'outputs' in routed)return routed.outputs;
        if(routed)command=routed.command;
      }
      // Raw AC-3/E-AC-3: -f ac3/eac3, or an undeclared input the ac3_eac3_probe claims (it must begin with a syncword);
      // the probe picks the eac3 demuxer when any frame it counts has bsid > 10.
      if(!flacInput&&command.inputs.length===1){
        const input=command.inputs[0]!,declared=input.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(declared==='ac3'||declared==='eac3'){planAc3Command(command,declared);context.signal.throwIfAborted();return executeAc3(command,context,await waitImaWavIo(context.filesystem.openRead(input.url),context.signal),declared);}
        if(declared===undefined&&acceptedReader){
          const found=await detectRawAc3(acceptedReader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal});
          if(found)return executeAc3(command,context,acceptedReader,found.codec);
        }
      }
      // Raw DTS (dtsdec.c): -f dts, or an undeclared input that dts_probe (or, for an input beginning with a core sync word
      // once the probe buffer is exhausted, the .dts extension) claims; leading data is accepted when no other format does.
      if(!flacInput&&command.inputs.length===1){
        const input=command.inputs[0]!,declared=input.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(declared==='dts'){planDtsCommand(command);context.signal.throwIfAborted();return executeDts(command,context,await waitImaWavIo(context.filesystem.openRead(input.url),context.signal));}
        if(declared===undefined&&acceptedReader){
          const reader=acceptedReader,maxRead=Math.min(65536,context.budget.maxBufferBytes);
          // Leading data before the first frame: formats whose Native probes score above dts_probe's 51 keep the input.
          const otherFormat=async()=>await probeMpegTsInput(reader,context.signal,maxRead)>0||await probeMatroskaInput(reader,context.signal,maxRead)>0||await probeMp4Ftyp(reader,context.signal)
            ||await detectAudioContainer(reader,context.budget.maxBufferBytes,context.signal).then(()=>true,()=>false);
          if(await detectRawDts(reader,{maxReadBytes:maxRead,signal:context.signal,url:input.url,otherFormat}))return executeDts(command,context,reader);
        }
      }
      // Undeclared JPEG: av_probe_input_buffer2 chooses jpeg_pipe or the image2 file demuxer (or the raw mjpeg demuxer, refused).
      if(!flacInput&&acceptedReader&&command.inputs.length===1&&!command.inputs[0]!.options.some(option=>option.name==='-f')){
        const input=command.inputs[0]!,jpeg=await probeJpegInput(acceptedReader,input.url,context.signal);
        if(jpeg?.demuxer==='mjpeg')unsupported('Raw MJPEG streams (the mjpeg demuxer selected for several concatenated JPEG images) are not implemented');
        if(jpeg?.demuxer==='image2'&&(image2NumberTest(input.url)||/[*?{]/.test(input.url)))unsupported('image2 sequences and glob patterns of JPEG files are not implemented');
        // The probed image2 demuxer has an opened pb, so img_read_header probes the first 2048 bytes for the codec
        // (jpeg_probe for FFD8 data) before falling back to the file name's codec.
        if(jpeg?.demuxer==='image2'&&image2CodecForPath(input.url)!=='mjpeg'&&!await image2PipeJpeg(acceptedReader,context.signal))unsupported(`image2 input starting with a JPEG SOI that jpeg_probe rejects, named for the ${image2CodecForPath(input.url)} codec, is not implemented`);
        if(jpeg)return createJpegBackend({arithmetic:pixelArithmetic,numericProfile,mode:jpeg.demuxer==='image2'?'image2':'pipe',requestedOutputFormat:jpegOutputFormat}).execute({...command,inputs:[{...input,options:[{name:'-f',value:jpeg.demuxer},...input.options]}]},context);
      }
      // MP4/MOV with an AAC audio track decoded to a PCM output (declared mp4/mov/m4a, or an ftyp-first file).
      if(!flacInput&&aacDecodeOutputRequested(command)){
        const declared=command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(declared==='mp4'||declared==='mov'||declared==='m4a'||declared===undefined&&acceptedReader&&await probeMp4Ftyp(acceptedReader,context.signal)){
          // An ALAC track decodes through the ALAC route (null leaves the file to the AAC and other MP4 routes).
          const alac=await executeAlacMp4Decode(command,context,acceptedReader);
          if(alac)return alac;
          // An ima4 track decodes through the adpcm_ima_qt route (null leaves the file to the other MP4 routes).
          const ima4=await executeAdpcmMp4Decode(command,context,acceptedReader);
          if(ima4)return ima4;
          const routed=await executeAacMp4Decode(command,context,acceptedReader);
          if(routed)return routed;
        }
      }
      // AIFF-C 'ima4' (adpcm_ima_qt) decoded to a PCM output (declared aiff, or an undeclared FORM/AIFC input); other AIFF
      // files continue to the PCM backend.
      if(!flacInput&&aacDecodeOutputRequested(command)){
        const declared=command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(declared==='aiff'||declared===undefined&&acceptedReader){const routed=await executeAdpcmAiffDecode(command,context,acceptedReader);if(routed)return routed;}
      }
      // Multi-frame MJPEG in MOV/MP4 (jpeg/mjpa/mjpb sample entries) is not this route: say so before the MP4 paths guess.
      // A MOV-family (mov/ipod/3gp/3g2/psp) copy output is the exception: mov-variant-plan copies or refuses MJPEG like movenc.c.
      const movVariantCopy=command.outputs.length===1&&wantsMp4Copy(command)&&!['mp4',null].includes(mp4CopyOutputMode(command.outputs[0]!));
      if(!flacInput&&command.inputs.length===1&&!movVariantCopy){
        const declared=command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(acceptedReader&&(declared==='mov'||declared==='mp4'||declared===undefined&&await probeMp4Ftyp(acceptedReader,context.signal))){
          if(await mp4HasJpegVideo(acceptedReader,context.signal,Math.min(16777216,context.budget.maxResidentBytes)))unsupported('MJPEG video in MOV/MP4 is not implemented (single JPEG images decode through jpeg_pipe)');
        }
      }
      // FLV input (declared or flv_probe score 100) is copied (framecrc/framemd5, flv) or its AAC decoded by its own route.
      if(!flacInput&&await wantsFlvInput(command,acceptedReader,context))return executeFlvInput(command,context,acceptedReader?{accepted:acceptedReader}:{});
      // Ogg input (declared or ogg_probe score 100) is demuxed, copied or decoded by its own route.
      if(!flacInput&&await wantsOggInput(command,acceptedReader,context))return executeOggInput(command,context,{...(acceptedReader?{accepted:acceptedReader}:{}),flac});
      // Matroska/WebM input (declared or matroska_probe score 100) is demuxed, copied or decoded by its own route; WebM
      // output of it is the VP8/VP9/Opus stream copy route.
      if(!flacInput&&hevcRawOutputRequested(command)&&await wantsMatroskaInput(command,acceptedReader,context))return executeMatroskaHevcRaw(command,context,acceptedReader);
      if(!flacInput&&webmOutputRequested(command)&&await wantsMatroskaInput(command,acceptedReader,context))return executeMatroskaWebm(command,context,acceptedReader);
      if(!flacInput&&await wantsMatroskaInput(command,acceptedReader,context))return executeMatroskaInput(command,context,{...(acceptedReader?{accepted:acceptedReader}:{}),pixelArithmetic,numericProfile,flac,h264:options.h264?Object.freeze({...options.h264}):null,reenter:(rewritten,routed)=>backend.execute(rewritten,routed)});
      // WebM output of any other input: Native's mkv_write_track failure for the codecs it would copy or encode, else a refusal.
      if(webmOutputRequested(command)){
        const declared=command.inputs.length===1?command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value:undefined;
        let kind:'flac'|'mp4'|'pcm'|'other'='other';
        if(command.inputs.length!==1)kind='other';
        else if(flacInput)kind='flac';
        else if(declared==='mp4'||declared==='mov'||declared==='m4a'||declared===undefined&&acceptedReader&&await probeMp4Ftyp(acceptedReader,context.signal))kind='mp4';
        else if(declared===undefined&&acceptedReader){try{kind=['wav','aiff','au'].includes(await detectAudioContainer(acceptedReader,context.budget.maxBufferBytes,context.signal))?'pcm':'other';}catch{kind='other';}}
        else if(declared==='wav'||declared==='aiff'||declared==='au')kind='pcm';
        return refuseWebmOutput(command,context,{kind});
      }
      // MPEG-TS: -f mpegts, or an undeclared input the mpegts probe accepts; copied or decoded here.
      if(!flacInput&&command.inputs.length===1){
        const declared=command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value;
        const tsScore=declared===undefined&&acceptedReader?await probeMpegTsInput(acceptedReader,context.signal,Math.min(65536,context.budget.maxBufferBytes)):0;
        if(declared==='mpegts'||tsScore>0)return executeMpegTsInput(command,context,{...(acceptedReader?{accepted:acceptedReader}:{}),h264:options.h264,probeScore:tsScore});
      }
      // AVI: a video stream is copied or decoded here; an audio-only AVI continues to the PCM backend's avi demuxer.
      if(!flacInput&&command.inputs.length===1){
        const declared=command.inputs[0]!.options.filter(option=>option.name==='-f').at(-1)?.value;
        if(declared==='avi'||declared===undefined&&acceptedReader&&await probeAviInput(acceptedReader,context.signal)){
          // HFYU/FFVH video streams go to the HuffYUV/FFVHuff decoder route; every other AVI stays on the rawvideo/PCM routes.
          if(await aviInputIsHuffyuv(command,context)){const input=command.inputs[0]!;return executeHuffyuv(declared==='avi'?command:{...command,inputs:[{...input,options:[{name:'-f',value:'avi'},...input.options]}]},context,numericProfile);}
          const routed=await executeAviInput(command,context,{...(acceptedReader?{accepted:acceptedReader}:{}),pixelArithmetic,numericProfile});
          if(routed)return routed;
          if(declared===undefined){const input=command.inputs[0]!;command={...command,inputs:[{...input,options:[{name:'-f',value:'avi'},...input.options]}]};}
        }
      }
      // Audio-only inputs: yuv4mpegpipe selects no stream once the input is accepted.
      if(flacInput&&yuv4mpeg)throw yuv4mpegNoStreamError();
      // Raw ADTS (-f aac, or three leading ADTS frames) decoded to a PCM output.
      if(!flacInput&&command.inputs.length===1&&aacDecodeOutputRequested(command)){
        const adts=await acceptAdtsInput(command,context,acceptedReader);
        if(adts)return executeAacAdtsDecode(command,context,adts);
      }
      if(!flacInput&&command.inputs.length===1){
        const mp3Input=await acceptMp3Input(command,context,acceptedReader);
        if(mp3Input){const input=command.inputs[0]!,fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(mp3Input.reader):fs.openRead(url)}};return wantsMpegAudioCopy(command)?executeMpegAudioCopy(command,context,mp3Input.reader,mp3Input.info):executeMp3Decode(command,context,mp3Input.reader,mp3Input.info);}
      }
      if(flacInput){
        if(oggOutputRequested(command))return executeOggFlacCopy(command,context,flacInput.handle);
        if(matroskaOutputRequested(command)){if(!matroskaFlacCopyRequested(command))unsupported('Matroska output of FLAC input requires stream copy (-c copy): decoding or FLAC encoding for Matroska is not implemented');return executeMatroskaFlacCopy(command,context,flacInput.handle);}
        const codecs=command.outputs[0]?.options.filter(option=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec')??[];
        if(codecs.at(-1)?.value==='copy'){
          const output=command.outputs[0]!,format=output.options.filter(option=>option.name==='-f').at(-1)?.value;
          if(format==='flac'||format===undefined&&/\.flac$/i.test(output.url))return executeFlacRemux(command,context,flacInput.handle);
          return executeFlacCopy(command,context,flacInput.handle);
        }
        if(!flac)unsupported('FLAC codec module is not configured; provide a trusted precompiled module');
        return executeFlacDecode(command,context,flac!,flacInput.handle);
      }
      if(command.inputs.length===1&&command.outputs.length===1){
        const input=command.inputs[0]!,declared=input.options.filter(option=>option.name==='-f').at(-1)?.value;
        if((declared===undefined||declared==='wav')&&input.url.startsWith('/')&&input.url!=='/'){
          // Declared WAV historically validates impossible syntax before any I/O.
          // Keep those codec-independent refusals ahead of compressed dispatch.
          if(declared==='wav'){
            const output=command.outputs[0]!,codec=output.options.filter(option=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(option.name)||option.name==='-acodec').at(-1)?.value;
            if(!isNoFileOutput(output.options)&&input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('Input and output paths must differ');
            for(const option of command.global)if(!['-y','-n','-hide_banner','-cpuflags','-xerror','-noxerror','-copyts','-nocopyts','-start_at_zero','-nostart_at_zero','-bitexact'].includes(option.name))unsupported(`Unsupported global option: ${option.name}`);
            for(const option of input.options)if(option.name.startsWith('-frames')||option.name==='-aframes')unsupported(`Unsupported input option: ${option.name}`);
            for(const option of output.options){
              if(['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)){
                try{parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}
              }else if(option.name.startsWith('-frames'))unsupported(`Unsupported output option: ${option.name}`);
              if(option.name==='-vf'||option.name.startsWith('-filter:v'))unsupported(`Unsupported output option: ${option.name}`);
              if(option.name==='-map'&&!['0','0:0','0:a','0:a:0','0:a?','0:a:0?'].includes(option.value??''))unsupported('Only one mapping of the audio stream is supported');
              if(['-af','-filter','-filter:a','-filter:a:0','-filter:0'].includes(option.name)){
                try{compileAudioFilterChain(option.value??'',{outputSampleFormat:getPcmFormat(codec&&codec!=='copy'&&isPcm(codec)?codec:'pcm_s16le').sampleFormat});}catch(error){throw new ExecutionError('unsupported-filter',error instanceof Error?error.message:String(error));}
                if(codec==='copy')unsupported('Filtering and stream copy cannot be combined');
              }
            }
            if(codec==='copy'){const time=timeOptions();for(const option of input.options)setTimeOption(time,option.name,option.value);}
          }
          context.signal.throwIfAborted();const handle=acceptedReader??await waitImaWavIo(context.filesystem.openRead(input.url),context.signal),reader=Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle)});
          const fs=context.filesystem;context={...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(reader):fs.openRead(url)}};
          const tag=await probeWavFormatTag(reader,{maxReadBytes:Math.min(65536,context.budget.maxBufferBytes),signal:context.signal}),family=tag===null?undefined:WMA_FAMILY_TAGS[tag];
          if(family==='wmav1'||family==='wmav2'){planWmaCommand(command);context.signal.throwIfAborted();return executeWma(command,context,reader);}
          if(family)unsupported(`The ${family} decoder is not implemented; only wmav1 and wmav2 are`);
          const info=await probeImaWav(reader,context.signal,Math.min(65536,context.budget.maxBufferBytes));
          if(info){if(yuv4mpeg)throw yuv4mpegNoStreamError();if(info.adpcmYamaha)return executeAdpcmWavDecode(command,context,reader,info);return executeImaWavDecode(command,context,reader,info);}
        }
      }
      if(wantsMp4H264Decode(command)){if(!h264)unsupported('H264 codec module is not configured');return h264!.execute(command,context);}
      if(wantsMp4Copy(command))return executeMp4Copy(command,context);
      if(command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name)))return executeComplexVideo(command,context,pixelArithmetic,numericProfile);
      if((command.inputs.length>1||command.outputs.length>1)&&command.inputs.every(input=>input.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo'))return executeSimpleMultiVideo(command,context,pixelArithmetic,numericProfile);
      if (command.inputs.length !== 1 || command.outputs.length !== 1) unsupported('PCM backend currently requires one input and one output');
      const input = command.inputs[0]!, output = command.outputs[0]!;
      // AVFMT_NOFILE muxers (null) never open, check or publish their URL (ffmpeg_mux_init.c skips assert_file_overwrite and avio_open2).
      const noFile = isNoFileOutput(output.options);
      for (const file of noFile ? [input] : [input, output]) if (!file.url.startsWith('/') || file.url === '/') unsupported('PCM backend requires absolute virtual file paths');
      if (!noFile && input.url.replace(/\/{2,}/g, '/') === output.url.replace(/\/{2,}/g, '/')) unsupported('Input and output paths must differ');
      if(wantsFfv1RawVideo(command))return executeFfv1RawVideo(command,context,numericProfile);
      // framemd5 (hashenc.c) shares framecrc's VFR listing; verified for declared rawvideo in tests/differential/high-depth-formats.test.ts.
      if(input.options.filter(option=>option.name==='-f').at(-1)?.value==='rawvideo')return executeRawVideo(command,context,pixelArithmetic,numericProfile,{frameMd5:true});
      let overwrite = false, noOverwrite = false, scalarConversion = false, bitexact = false, exitOnError = false;
      for (const option of command.global) {
        if (option.name === '-xerror' || option.name === '-noxerror') exitOnError = option.name === '-xerror';
        else if (option.name === '-y') overwrite = true;
        else if (option.name === '-n') noOverwrite = true;
        else if (option.name === '-cpuflags' && option.value === '0') scalarConversion = true;
        else if (option.name !== '-hide_banner') unsupported(`Unsupported global option: ${option.name}`);
      }
      const inputTime = timeOptions(), outputTime = timeOptions();
      let inputFormat: string | null = null, inputRate: number | null = null, inputChannels: number | null = null, guessLayoutMax = 2147483647;
      // -c:a pcm_*_planar as an input option (choose_decoder): the demuxed packed packets are decoded as planar ones.
      let forcedPlanarDecoder: PlanarPcmCodec | null = null;
      for (const option of input.options) {
        if (setTimeOption(inputTime,option.name,option.value)) continue;
        if (option.name === '-bitexact') continue;
        if (option.name === '-fflags' && ['bitexact','+bitexact'].includes(option.value ?? '')) continue;
        if (option.name === '-f') inputFormat = option.value;
        else if (option.name === '-ar') inputRate = positiveInteger(option.value,'input sample rate');
        else if (option.name === '-guess_layout_max') {
          if (!/^\d+$/.test(option.value ?? '') || !Number.isSafeInteger(Number(option.value)) || Number(option.value) > 2147483647) throw new ExecutionError('invalid-arguments','Invalid layout guessing threshold');
          guessLayoutMax = Number(option.value);
        }
        else if (option.name === '-ac') inputChannels = positiveInteger(option.value,'input channel count');
        else if (/^-(?:(?:c|codec)(?::(?:a(?::0)?|0))?|acodec)$/.test(option.name) && isPlanarPcmCodec(option.value ?? '')) forcedPlanarDecoder = option.value as PlanarPcmCodec;
        else unsupported(`Unsupported input option: ${option.name}`);
      }
      // Container routing reads the registry (@edge-ffmpeg/containers registry.ts); no branch here names a format.
      const declaredInput = inputFormat === null ? undefined : containerFormat(inputFormat);
      if (inputFormat !== null && !declaredInput?.demux) unsupported(`Unsupported input format: ${inputFormat}`);
      if (!declaredInput?.headerless && (inputRate !== null || inputChannels !== null)) unsupported('Input rate/channel declarations currently require a raw PCM format');
      if(yuv4mpeg){
        // The PCM routes carry no video stream: open the input like open_input_file, then fail stream selection.
        context.signal.throwIfAborted();
        const probe=declaredInput?.headerless?await probeRawRead(await context.filesystem.openRead(input.url),context.signal):{input:await context.filesystem.openRead(input.url),failure:null};
        const demuxer=declaredInput?.demux??containerFormat(await detectAudioContainer(probe.input,context.budget.maxBufferBytes,context.signal,input.url))!.demux!;
        await demuxer.open(probe.input,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,declared:{channels:inputChannels??1,sampleRate:inputRate??44100,guessLayout:(inputChannels??1)<=guessLayoutMax},seek:inputTime.seek});
        throw yuv4mpegNoStreamError();
      }
      let maxFrames: bigint | null = null;
      let codec: string | null = null, outputFormat: string | null = null, maps = 0, filterSpec: string | null = null, outputRate: number | null = null, outputChannels: number | null = null, outputSeek = false;
      const formatOptions: ContainerOption[] = [];
      // -block_size (adpcmenc.c AVOption) as applied to the single audio stream; other stream specifiers are refused.
      let blockSizeValue: string | null = null;
      // -b:a / -ab (the bit_rate AVOption of the audio stream, fftools opt_bitrate); applied only to the mp2 encoders here.
      let bitRateValue: string | null = null;
      // -trellis (the global AVCodecContext trellis option), applied here to the adpcm_ima_qt/adpcm_swf/adpcm_yamaha encoders only.
      let trellisValue: string | null = null;
      for (const option of output.options) {
        if (setTimeOption(outputTime, option.name, option.value)) { if (option.name === '-ss') outputSeek = true; continue; }
        if (['-c', '-codec', '-c:a', '-codec:a', '-c:a:0', '-codec:a:0', '-c:0', '-codec:0'].includes(option.name)) codec = option.value;
        else if (['-af','-filter','-filter:a','-filter:a:0','-filter:0'].includes(option.name)) filterSpec = option.value;
        else if (['-frames','-frames:a','-frames:a:0','-frames:0','-aframes'].includes(option.name)) {
          try { maxFrames = parseFrameLimit(option.value ?? ''); }
          catch (error) { throw new ExecutionError('invalid-arguments',error instanceof Error ? error.message : String(error)); }
        }
        else if (option.name === '-bitexact') bitexact = true;
        else if (option.name === '-fflags' && ['bitexact','+bitexact'].includes(option.value ?? '')) bitexact = true;
        else if (option.name === '-f') outputFormat = option.value;
        else if (option.name === '-ar') outputRate = positiveInteger(option.value,'output sample rate');
        else if (option.name === '-ac') outputChannels = positiveInteger(option.value,'output channel count');
        else if (option.name === '-map') {
          if (++maps > 1 || !['0', '0:0', '0:a', '0:a:0'].includes(option.value ?? '')) unsupported('Only one mapping of the PCM audio stream is supported');
        } else if (/^-block_size(?::(?:a(?::0)?|0))?$/.test(option.name)) blockSizeValue = option.value ?? '';
        else if (/^-(?:b:(?:a(?::0)?|0)|ab)$/.test(option.name)) bitRateValue = option.value ?? '';
        else if (/^-trellis(?::(?:a(?::0)?|0))?$/.test(option.name)) trellisValue = option.value ?? '';
        else if (option.name.startsWith('-block_size')) unsupported(`Unsupported output option: ${option.name}`);
        else if (containerOutputOptions.has(option.name)) formatOptions.push({name:option.name,value:option.value});
        else if (!['-vn', '-sn', '-dn'].includes(option.name)) unsupported(`Unsupported output option: ${option.name}`);
      }
      if (outputFormat === null) outputFormat = outputContainerFor(output.url)?.name ?? null;
      const muxer = outputFormat === null ? undefined : containerFormat(outputFormat)?.mux;
      if (!muxer) return unsupported(`Output requires ${containerOutputListing} or an explicit raw PCM format`);
      const foreignOption = formatOptions.find(option => !muxer.options?.includes(option.name));
      if (foreignOption) unsupported(`Unsupported output option: ${foreignOption.name}`);
      // flvenc.c's default audio codec without libmp3lame is adpcm_swf, which this PCM path encodes.
      if (codec === null && muxer.nativeDefaultCodec === 'adpcm_swf') codec = 'adpcm_swf';
      if (codec === null && muxer.nativeDefaultCodec !== undefined) unsupported(`${muxer.label} default audio codec ${muxer.nativeDefaultCodec} is not implemented; select an implemented codec with -c:a`);
      // An encoding muxer (FLAC) takes the decoded samples unchanged: only its own codec, no filters, conversions, seeks or frame limits.
      const muxEncoder = muxer.encoder;
      if (muxEncoder) {
        if (codec !== null && codec !== muxEncoder.codec) throw muxEncoder.refuseCodec(codec);
        const seek = [...input.options, ...output.options].some(option => option.name === '-ss');
        for (const [name, present] of [['-af', filterSpec !== null], ['-ar', outputRate !== null], ['-ac', outputChannels !== null], ['-frames', maxFrames !== null], ['-ss', seek]] as const)
          if (present) unsupported(`${muxer.label} encoding with ${name} is not implemented`);
        codec = muxer.defaultCodec;
      }
      if (codec === null) { if (muxer.requiresCodec) unsupported(muxer.requiresCodec); codec = muxer.defaultCodec; }
      // Planar PCM encoders (pcm.c ENCODE_PLANAR) take the packed encoder's sample format in planar layout: the chain runs as
      // for the packed codec of the same name and each Native packet is regrouped by channel in the muxer. pcm_dvd and
      // pcm_bluray regroup the s16/s32 chain into frame_size frames (lpcmPackets). Filters and conversions, whose Native
      // format negotiation differs for these sample format lists, are refused.
      const planarOutput = codec !== 'copy' && isPlanarPcmCodec(codec) ? codec : null;
      const lpcmCodec = isLpcmEncoderCodec(codec) ? codec : null;
      const constrained = planarOutput ?? lpcmCodec ?? (forcedPlanarDecoder ? `the ${forcedPlanarDecoder} decoder` : null);
      if (constrained !== null) {
        const seek = [...input.options, ...output.options].some(option => option.name === '-ss');
        for (const [name, present] of [['-af', filterSpec !== null], ['-ar', outputRate !== null], ['-ac', outputChannels !== null], ['-frames', maxFrames !== null && (lpcmCodec !== null || forcedPlanarDecoder !== null)], ['-ss', seek && forcedPlanarDecoder !== null]] as const)
          if (present) unsupported(`${constrained} with ${name} is not implemented`);
        if (bitRateValue !== null || blockSizeValue !== null) unsupported(`${constrained} with -b:a or -block_size is not implemented`);
        if (forcedPlanarDecoder && codec === 'copy') unsupported(`Stream copy with the ${forcedPlanarDecoder} decoder is not implemented (copy ignores the decoder)`);
      }
      if (planarOutput) codec = PLANAR_PCM_PACKED[planarOutput];
      if (lpcmCodec) codec = 'pcm_s16le';
      // adpcm_ima_wav / adpcm_ms: the PCM chain converts to s16 exactly as for pcm_s16le (native's s16p / s16 encoder input is the
      // same samples); encodeImaWavPackets then regroups them into frame_size blocks. Paths whose native framing differs are refused below.
      // mp2 / mp2fixed (AV_CODEC_ID_MP2, AV_SAMPLE_FMT_S16): the same s16 chain; encodeMp2Packets regroups it into 1152-sample frames.
      const mp2Arithmetic = codec === null ? null : mp2EncoderArithmetic(codec), mp2Encoder = mp2Arithmetic ? codec as 'mp2'|'mp2fixed' : null;
      const encoderCodec = codec === 'adpcm_ima_wav' || codec === 'adpcm_ms' || codec === 'adpcm_ima_qt' || codec === 'adpcm_swf' || codec === 'adpcm_yamaha' ? codec : mp2Arithmetic ? 'mp2' as const : null;
      // adpcm_ima_qt and adpcm_swf have no AVClass: their block_size AVOption never applies (avcodec_open2 leaves it unused).
      const blockSizeCodec = encoderCodec !== null && encoderCodec !== 'mp2' && encoderCodec !== 'adpcm_ima_qt' && encoderCodec !== 'adpcm_swf';
      if (bitRateValue !== null && !mp2Arithmetic) unsupported(`The bit_rate option (-b:a) is implemented only for the mp2 and mp2fixed encoders`);
      if (trellisValue !== null && encoderCodec !== 'adpcm_ima_qt' && encoderCodec !== 'adpcm_swf' && encoderCodec !== 'adpcm_yamaha') unsupported('Unsupported output option: -trellis');
      if (encoderCodec) codec = 'pcm_s16le';
      if (blockSizeValue !== null && !blockSizeCodec) context.reportDiagnostic?.({code:'unused-option',message:'Codec AVOption block_size (set the block size) has not been used for any stream'});
      let filters: AudioFilterChain | undefined;
      if (filterSpec !== null) {
        try { filters = compileAudioFilterChain(filterSpec,{outputSampleFormat:getPcmFormat(requirePcm(codec === 'copy' ? 'pcm_s16le' : codec)).sampleFormat}); }
        catch (error) { throw new ExecutionError('unsupported-filter', error instanceof Error ? error.message : String(error)); }
        if (codec === 'copy') unsupported('Filtering and stream copy cannot be combined');
        if (filters.logging) {
          // Native's filter keeps receiving frames until the output trim's EOF reaches it, so its statistics cover more than the output.
          if (maxFrames !== null || outputTime.duration !== null || outputTime.stop !== null) unsupported(`${filters.logging} with an output -t, -to or -frames limit is not implemented`);
        }
      }
      resolveDuration(inputTime); resolveDuration(outputTime);
      // An endless step (aloop loop=-1) finishes only through an output bound; without one the job never ends.
      if (filters?.unbounded && maxFrames === null && resolveDuration(outputTime) === null) throw new ExecutionError('unsupported-filter',`${filters.unbounded} without end (loop=-1) is implemented only with an output -frames:a, -t or -to bound`);
      if (codec !== 'copy' && !isPcm(codec)) unsupported('Unsupported PCM codec');
      context.signal.throwIfAborted();
      const acceptedSource = await context.filesystem.openRead(input.url);
      const rawProbe = declaredInput?.headerless ? await probeRawRead(acceptedSource,context.signal) : {input:acceptedSource,failure:null};
      const source = rawProbe.input;
      const inputContainer = declaredInput ?? containerFormat(await detectAudioContainer(source,context.budget.maxBufferBytes,context.signal,input.url))!;
      const demuxer = inputContainer.demux!;
      const audio = await demuxer.open(source,{maxReadBytes:context.budget.maxBufferBytes,signal:context.signal,declared:{channels:inputChannels??1,sampleRate:inputRate??44100,guessLayout:(inputChannels??1)<=guessLayoutMax},seek:inputTime.seek});
      // fg_create parses the simple graph once and frees it before the real graph exists: its uninit lines come first. Native opens
      // (and validates the time options of) every input before fg_create, so an input that fails first prints none of them.
      if (filters?.logging) for (const {instance,message} of filters.parsedLog()) context.reportDiagnostic?.({code:'filter-log',message:`[${instance}] ${message}`});
      // Native's automatic resampler in front of the first filter sits ahead of the input trim, so the trim would run on resampled samples.
      if(filters?.automaticInputRate&&filters.automaticInputRate.rate!==audio.info.sampleRate&&(inputTime.seek>0n||inputTime.duration!==null||inputTime.stop!==null))unsupported(`${filters.automaticInputRate.step} with an input -ss, -t or -to is not implemented (Native resamples to ${filters.automaticInputRate.rate} Hz before its input trim)`);
      const filteredRate = filters?.outputSampleRate(audio.info.sampleRate) ?? audio.info.sampleRate;
      const resultRate=outputRate??filteredRate,resampling=resultRate!==filteredRate;
      // A channel-changing filter (pan) fixes the filtered layout; -ac may only restate it when it is the default layout for its count.
      const filteredLayout=filters?.outputLayout??null,filteredChannels=filteredLayout?.channels??audio.info.channels;
      const channels=outputChannels??filteredChannels,remixing=channels!==filteredChannels;
      if(filteredLayout&&outputChannels!==null&&(remixing||filteredLayout.mask!==(defaultChannelLayout(channels)?.mask??null)))unsupported('Channel conversion after a channel-changing filter is not implemented');
      // Native negotiates -ac into a converter's output link (aresample rematrixes inside swr); a separate remix would round differently.
      if(remixing&&filters?.converter)unsupported(`Channel conversion after ${filters.converter} is not implemented (native negotiates it into ${filters.converter}; use its ochl option)`);
      if(remixing){
        if(codec==='copy')unsupported('Channel conversion and stream copy cannot be combined');
        if(![1,2].includes(channels)||![1,2].includes(audio.info.channels))unsupported('Only mono/stereo channel conversion is implemented');
        const mask=audio.info.channelMask??0,canonical=audio.info.channels===1?4:3;
        if(mask?mask!==canonical:audio.info.channels>guessLayoutMax)unsupported('Channel conversion requires a canonical mono/stereo input layout');
      }
      if(remixing&&filterSpec!==null)filters=compileAudioFilterChain(filterSpec,{outputSampleFormat:'flt',outputConversion:true});
      if (!rawProbe.failure && !demuxer.seekBeyondEnd && inputTime.seek > 0n && inputTime.seek * BigInt(audio.info.sampleRate) >= audio.info.durationSamples * 1000000n) throw new ExecutionError('unsupported-seek', 'Input seek at or beyond EOF requires unimplemented native I/O fallback semantics');
      // A forced planar decoder reads the packets as its own codec (choose_decoder replaces codecpar->codec_id).
      const pcmCodec = forcedPlanarDecoder ? PLANAR_PCM_PACKED[forcedPlanarDecoder] : requirePcm(audio.info.codec);
      const encoderInput = muxEncoder ? muxEncoder.input(pcmCodec) : null;
      if (muxEncoder && encoderInput === null) throw muxEncoder.refuseInput(pcmCodec);
      const sourceRefusal = muxEncoder?.refuseSource?.(inputContainer, audio.info) ?? null;
      if (sourceRefusal) throw sourceRefusal;
      const lpcmFormat = lpcmCodec ? lpcmSampleFormat(getPcmFormat(pcmCodec).sampleFormat) : null;
      const outputCodec = encoderInput ?? (lpcmFormat ? lpcmIntermediate(lpcmFormat) : requirePcm(codec === 'copy' ? pcmCodec : codec));
      if (forcedPlanarDecoder) {
        // choose_decoder sets codecpar->codec_id to the decoder's: the planar decoder reads the packed input's packets.
        // The demuxer's packet sizes follow its own codec; only one whose sample size matches keeps whole sample frames.
        if (getPcmFormat(requirePcm(audio.info.codec)).bytesPerSample !== PLANAR_PCM_SAMPLE_BYTES[forcedPlanarDecoder]) unsupported(`The ${forcedPlanarDecoder} decoder is implemented for input packets of ${PLANAR_PCM_SAMPLE_BYTES[forcedPlanarDecoder]}-byte samples, not ${audio.info.codec}`);
        if (audio.info.blockAlign !== audio.info.channels * PLANAR_PCM_SAMPLE_BYTES[forcedPlanarDecoder]) unsupported(`The ${forcedPlanarDecoder} decoder is implemented for inputs whose block alignment is one sample frame`);
        // Time selection cuts demuxed packets before they are decoded here, which would misplace planar samples.
        if (inputTime.duration !== null || inputTime.stop !== null || outputTime.duration !== null || outputTime.stop !== null || outputTime.seek !== 0n) unsupported(`The ${forcedPlanarDecoder} decoder with -ss, -t or -to is not implemented`);
      }
      let encoder: {readonly blockSize:number;readonly blockAlign:number;readonly frameSize:number;readonly extradata?:Uint8Array} | null = null;
      let mp2Plan: ReturnType<typeof planMp2Output> | null = null, mp2BitRate: bigint | null = null, lpcmPlan: LpcmEncoderPlan | null = null;
      if (lpcmCodec) {
        if (filters?.retimes || filters?.clocked) unsupported(`${lpcmCodec} output after timestamp-changing filters is not implemented`);
        const mask = audio.info.channelMask ? audio.info.channelMask : audio.info.channels <= guessLayoutMax ? Number(defaultChannelLayout(audio.info.channels)?.mask ?? -1) : null;
        lpcmPlan = planLpcmEncoder(lpcmCodec, lpcmFormat!, channels, mask === -1 ? null : mask, resultRate, {source:pcmCodec});
        encoder = {blockSize:0, blockAlign:lpcmBlockAlign(lpcmPlan), frameSize:lpcmFrameSize(lpcmPlan)};
      }
      if (encoderCodec) {
        // Encoder options apply when the output opens (EINVAL/ERANGE), then adpcm_encode_init / mpa_encode_init check the geometry
        // or bit rate (EINVAL): both precede the muxer's codec checks, so they are refused first, and before any output exists.
        if (mp2Arithmetic && bitRateValue !== null) mp2BitRate = parseMp2BitRate(bitRateValue, numericProfile);
        const blockSize = !blockSizeCodec || blockSizeValue === null ? IMA_WAV_BLOCK_SIZE_DEFAULT : parseImaWavBlockSize(blockSizeValue, numericProfile);
        // adpcm_encode_init: (unsigned)trellis > 16 is "invalid trellis size" (AVERROR(EINVAL)); 1..16 runs the trellis search.
        if (trellisValue !== null) {
          const trellis = parseAvOptionInt(trellisValue, {default:0,max:2147483647,min:-2147483648,none:0,all:-1}, -2147483648, 2147483647, numericProfile, 'trellis');
          if (trellis < 0 || trellis > 16) throw new ExecutionError('invalid-arguments', 'invalid trellis size', {exitCode:234});
          if (trellis > 0) unsupported(`The ${encoderCodec} trellis search (-trellis 1 to 16) is not implemented`);
        }
        if (filteredLayout) unsupported(`${encoderCodec} output after a channel-changing filter is not implemented`);
        if (channels > 2) unsupported(`${encoderCodec} encodes mono or stereo; native's automatic ${channels}-channel downmix is not implemented`);
        const mask = remixing ? null : audio.info.channelMask;
        if ((mask !== null && mask !== 0 && mask !== (channels === 1 ? 4 : 3)) || (!remixing && !mask && audio.info.channels > guessLayoutMax)) unsupported(`${encoderCodec} output requires a canonical mono or stereo channel layout`);
        if (filters?.retimes || filters?.clocked) unsupported(`${encoderCodec} output after timestamp-changing filters is not implemented`);
        if (maxFrames !== null) unsupported(`-frames with ${encoderCodec} (native counts frame_size encoder frames) is not implemented`);
        // CODEC_SAMPLERATES of adpcm_swf: native negotiates any other rate to the closest supported one through an implicit resampler.
        if (encoderCodec === 'adpcm_swf' && !ADPCM_SWF_SAMPLE_RATES.includes(resultRate)) unsupported(`adpcm_swf encodes ${ADPCM_SWF_SAMPLE_RATES.join(', ')} Hz; native's automatic conversion from ${resultRate} Hz is not implemented (use -ar)`);
        if (mp2Encoder) {
          // CODEC_SAMPLERATES: native negotiates any other rate to a supported one through an implicit resampler.
          if (!MP2_ENCODER_SAMPLE_RATES.includes(resultRate)) unsupported(`${mp2Encoder} encodes ${MP2_ENCODER_SAMPLE_RATES.join(', ')} Hz; native's automatic conversion from ${resultRate} Hz is not implemented (use -ar)`);
          mp2Plan = planMp2Output(mp2Encoder, channels, resultRate, mp2BitRate);
          // ff_put_wav_header's MP2 block_align, (144 * bit_rate - 1) / sample_rate + 1 stored in an int and written as le16; frame_size is MPA_FRAME_SIZE.
          encoder = {blockSize, blockAlign:Number(BigInt.asIntN(32,(144n * mp2Plan.bitRate - 1n) / BigInt(resultRate) + 1n)) & 0xffff, frameSize:MP2_FRAME_SIZE};
        } else {
          const geometry = planAdpcmEncoder(encoderCodec, blockSize, channels, resultRate);
          encoder = {blockSize, blockAlign:geometry.blockAlign, frameSize:geometry.frameSize, ...(geometry.extradata?{extradata:geometry.extradata}:{})};
        }
      }
      const muxedCodec = encoderCodec ?? lpcmCodec ?? planarOutput ?? outputCodec;
      if (!muxer.supports(muxedCodec)) throw muxer.refuse?.(muxedCodec,{channels,sampleRate:resultRate}) ?? new ExecutionError('unsupported-command',`${muxer.label} muxer does not support ${muxedCodec}`);
      if (audio.info.metadata && !muxer.dropsMetadata) unsupported(`Input metadata for the ${muxer.label} muxer is not implemented`);
      if (!muxer.noFile) await assertOutputPolicy(context,output.url,overwrite,noOverwrite);
      if(rawProbe.failure){if(exitOnError)throw rawProbe.failure;context.reportDiagnostic?.({code:rawProbe.failure.code,message:rawProbe.failure.message});}
      const sourceSampleFormat=getPcmFormat(pcmCodec).sampleFormat,targetSampleFormat=getPcmFormat(outputCodec).sampleFormat;
      const mixSource=filters?.resolvedSampleFormat(sourceSampleFormat)??sourceSampleFormat,mixInternal=remixInternalFormat(mixSource,targetSampleFormat);
      const rateBoundary=resampling&&filters?negotiateFilterRate(()=>filters!.rateBoundary(sourceSampleFormat,audio.info.sampleRate,resultRate)):null;
      const resampleFormat=resampleInternalFormat(rateBoundary?.inputFormat??mixSource,rateBoundary?.outputFormat??targetSampleFormat),resampleWidth=resampleFormat==='dbl'?8:resampleFormat==='flt'?4:2;
      if(resampling){
        if(codec==='copy'||remixing)unsupported('Rate conversion currently requires unchanged channels and encoding');
      }
      const padding=filters?.has('generatesOutput')??false;
      if(demuxer.packetSeek&&inputTime.seek>0n){
        if(codec==='copy')unsupported('Input seeking with stream copy from this input format is not implemented');
        if(resampling||filters&&(filters.reframes||filters.clocked||filters.retimes||padding))unsupported('Input seeking from this input format with a reframing, clocked, retiming, padding or resampling chain is not implemented');
      }
      const packetDuration=resolveDuration(outputTime);
      const packetSubsample=(padding||resampling)&&packetDuration!==null&&packetDuration>0n&&(packetDuration*BigInt(resultRate)+500000n)/1000000n===0n;
      const packetTime=packetSubsample?{...outputTime,duration:null,stop:null}:outputTime;
      const widestChannels=Math.max(channels,filters?.maxChannels(audio.info.channels)??audio.info.channels);
      const scalarRequired = resampling || (remixing&&mixInternal!=='s16') || (filters ? filters.requiresScalarRounding(getPcmFormat(pcmCodec).sampleFormat) : !isIntegerPcm(pcmCodec) && isIntegerPcm(outputCodec));
      if (codec !== 'copy' && scalarRequired && !scalarConversion) unsupported('This conversion currently requires -cpuflags 0 to pin scalar rounding/rematrix arithmetic');
      const sampleBytes = Math.max(resampling?resampleWidth:0,getPcmFormat(pcmCodec).frameBytesPerSample, getPcmFormat(outputCodec).frameBytesPerSample, filters?.maxBytesPerSample ?? 0,remixing?(mixInternal==='dbl'?8:mixInternal==='flt'?4:2):0);
      const inputSpan=noiseSpan??demuxer.packetSpan?.(audio.info)??pcmPacketSpan(audio.info.sampleRate);
      const inputRange = pcmTimeRange(audio.info.durationSamples,audio.info.sampleRate,inputTime,timeOptions(),false,null,audio.info.sampleRate,inputSpan);
      // Decoded PCM timestamps start at zero after input selection (no -copyts on this path).
      const clocked=filters?.clocked??false;
      // A retiming step (asetpts) evaluates per Native frame: this path then feeds input packets at the Native span and selects output time,
      // frame limits and mux timestamps on the actual filtered frames after a planning pass over the same frames.
      const retimed=filters?.retimes??false,retimedMode=retimed?retimedOutputMode(outputFormat!,outputCodec):null;
      // The retimed path runs the chain twice (planning pass, then output): only the output pass forwards a logging step's lines. That is
      // verified for loggers that retime themselves; a retiming chain with any other logger is refused.
      if(retimed&&filters?.untimedLogging)unsupported(`${filters.untimedLogging} with the ${filters.retimingStep} filter is not implemented`);
      // A step that depends on Native frame boundaries (speechnorm) also reads input packets at the Native span.
      const nativeFramed=filters?.nativeFrames??false;
      const filterCount={...(rateBoundary?{rateBoundary}:{}),configuredInput:true,channels:audio.info.channels,...(clocked?{origin:0n}:{})},filterSamplePlan=filters?.planSamples(inputRange.samples,audio.info.sampleRate,filterCount);
      const filterBuffers=filterSamplePlan?.buffers??[],filterBufferSamples=Math.max(0,...filterBuffers);
      if(filterBufferSamples*widestChannels*sampleBytes>context.budget.maxBufferBytes)throw new ExecutionError('resource-budget','Reframed audio exceeds the configured buffer budget');
      const transformedSamples=resampling
        ? filterSamplePlan?.samples??resampledSampleCount(inputRange.samples,filteredRate,resultRate)
        : inputRange.samples;
      let clockedSections:readonly AudioPacketSection[]|undefined;
      let range = retimed
        ? {start:0n,samples:inputRange.samples,span:inputSpan,firstPacketSamples:inputSpan,pts:0n}
        : clocked && !resampling
        ? (()=>{const plan=planClockedOutput(filters!.packetSections(inputRange.samples,inputSpan,audio.info.sampleRate,true,audio.info.channels,0n),filterSamplePlan!.samples,filterSamplePlan!.origin??null,filteredRate,{seek:outputSeek?outputTime.seek:null,duration:resolveDuration(outputTime)},maxFrames);clockedSections=plan.sections;return {start:plan.start,samples:plan.samples,span:filters!.outputPacketSamples(inputRange.span,audio.info.sampleRate),firstPacketSamples:plan.sections[0]?.firstPacketSamples??filters!.outputPacketSamples(inputRange.span,audio.info.sampleRate),pts:plan.pts};})()
        : resampling
        ? pcmTimeRange(transformedSamples,resultRate,timeOptions(),packetTime,false,null,resultRate)
        : filters?.reframes
        ? pcmTimeRange(filters.outputSamples(inputRange.samples,audio.info.sampleRate,{configuredInput:true,channels:audio.info.channels}),filteredRate,timeOptions(),padding?packetTime:outputTime,false,padding?null:maxFrames,filteredRate,filters.outputPacketSamples(inputRange.span,audio.info.sampleRate))
        : pcmTimeRange(audio.info.durationSamples, audio.info.sampleRate, inputTime, outputTime, codec === 'copy', maxFrames, filteredRate, inputSpan, demuxer.packetSeek ?? false);
      let resampledSchedule=resampling?filteredPacketSchedule(inputRange.samples,inputSpan,audio.info.sampleRate,resultRate,filterSamplePlan):undefined;
      if(resampledSchedule){
        resampledSchedule=slicePacketSchedule(resampledSchedule,range.start,range.samples);
        const limit=packetSubsample?(maxFrames===null||maxFrames>1n?1n:maxFrames):maxFrames;
        if(limit!==null){range={...range,samples:resampledSchedule.samplesForPackets(limit)};resampledSchedule=slicePacketSchedule(resampledSchedule,0n,range.samples);}
      }
      let paddingSections:ReturnType<typeof clipPacketSections>|undefined;
      if(padding&&!resampling){
        paddingSections=clipPacketSections(filters!.packetSections(inputRange.samples,inputSpan,audio.info.sampleRate,true,audio.info.channels),range.start,range.samples);
        const limit=packetSubsample?(maxFrames===null||maxFrames>1n?1n:maxFrames):maxFrames;
        if(limit!==null){range={...range,samples:packetSectionSamplesForFrames(paddingSections,limit)};paddingSections=clipPacketSections(paddingSections,0n,range.samples);}
      }
      const readRange = resampling||filters?.reframes ? inputRange : range;
      let resamplePlan:ReturnType<typeof planAudioResample>|undefined;
      if(resampling){
        try{resamplePlan=planAudioResample(rateBoundary?.inputRate??filteredRate,resultRate,channels,{maxFrameBytes:context.budget.maxBufferBytes,maxStateBytes:context.budget.maxResidentBytes,sampleFormat:resampleFormat});}
        catch(error){throw new ExecutionError('resource-budget',error instanceof Error?error.message:String(error));}
        if(resamplePlan.stateBytes+context.budget.maxBufferBytes>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Resampler state and one payload buffer exceed the resident-byte budget');
      }
      const filterMemory=filters?pcmFilterMemory(filters,{sampleRate:audio.info.sampleRate,channels:audio.info.channels,sampleFormat:sourceSampleFormat},{...filterCount,samples:inputRange.samples},{width:widestChannels*sampleBytes,maxBufferBytes:context.budget.maxBufferBytes,maxResidentBytes:context.budget.maxResidentBytes-(resamplePlan?.stateBytes??0)}):undefined;
      const payloadBudget=resamplePlan||filterMemory?.stateBytes?{...context.budget,maxResidentBytes:context.budget.maxResidentBytes-(resamplePlan?.stateBytes??0)-(filterMemory?.stateBytes??0)}:context.budget;
      // ffmpeg opens an encoder without AV_CODEC_CAP_VARIABLE_FRAME_SIZE with the first frame reaching it. An output -t 0 drops
      // frames only after that encoder open (the first decoded frame, at most one input span), and a source with no samples
      // sends close_output's dummy frame (nb_samples 0), so the encoder picks its own size (flac: select_blocksize).
      const firstFrame=(samples:bigint,span:bigint)=>Number(samples<span?samples:span);
      const encoderFrameSize=range.samples>0n?firstFrame(range.samples,range.span):firstFrame(inputRange.samples,inputSpan);
      const outputScratchBytes=muxEncoder?muxEncoder.scratchBytes({codec:outputCodec,channels,sampleRate:resultRate,options:formatOptions},encoderFrameSize):muxer.scratchBytes+(mp2Plan?mp2ScratchBytes(channels):lpcmPlan?encoder!.frameSize*channels*8+8:encoder?encoder.frameSize*channels*2+encoder.blockAlign:0)+(planarOutput?Number(range.span<range.firstPacketSamples?range.firstPacketSamples:range.span)*channels*getPcmFormat(outputCodec).bytesPerSample*2:0);
      const memoryPlan=planPcmMemory({budget:payloadBudget,resample:resampling,channels:widestChannels,remix:remixing,inputBytesPerSample:getPcmFormat(pcmCodec).bytesPerSample,widestBytesPerSample:sampleBytes,copy:codec==='copy',volumeNodes:filterMemory?.volumeNodes??0,reframeSamples:filterBuffers,sourceSamples:range.samples===0n&&!filters?.logging?0n:readRange.samples,generatedOutput:padding&&range.samples>0n&&readRange.samples===0n,inputHeaderBytes:demuxer.headerBytes,outputScratchBytes});
      if((nativeFramed||forcedPlanarDecoder)&&(BigInt(memoryPlan.packetSamples)<(inputSpan<readRange.samples?inputSpan:readRange.samples)||inputSpan*BigInt(audio.info.blockAlign)>BigInt(context.budget.maxBufferBytes)))throw new ExecutionError('resource-budget','Native-frame audio filters require Native input frames within the PCM memory plan');
      const guessLayout = audio.info.channels <= guessLayoutMax;
      // A container mask other than the channel count's default reaches the filters under its native name, so layout constraints see it.
      const inputMask=audio.info.channelMask?BigInt(audio.info.channelMask):null,maskLayout=inputMask!==null&&inputMask!==defaultChannelLayout(audio.info.channels)?.mask?channelLayoutName(inputMask):null;
      async function* selectedPackets(): AsyncIterable<MediaPacket> {
        if (readRange.samples === 0n) return;
        const packets = audio.packets(readRange.start, (retimed||nativeFramed||forcedPlanarDecoder ? Number(inputSpan) : Math.max(1,memoryPlan.packetSamples)) * audio.info.blockAlign);
        let emitted = 0n;
        for await (const packet of packets) {
          const remaining = readRange.samples - emitted;
          const duration = packet.duration! < remaining ? packet.duration! : remaining;
          yield { ...packet, data: packet.data.subarray(0, Number(duration) * audio.info.blockAlign), pts: emitted, dts: emitted, duration };
          emitted += duration;
          if (emitted === readRange.samples) break;
        }
      }
      const planarDecode = (data:Uint8Array):Uint8Array => {
        try { return interleavePlanarPcm(data,audio.info.channels,PLANAR_PCM_SAMPLE_BYTES[forcedPlanarDecoder!]); }
        catch (error) { if (error instanceof PcmPlanarError) throw new ExecutionError('invalid-data',error.message); throw error; }
      };
      const sourcePackets = selectedPackets();
      async function* decoded(packets:AsyncIterable<MediaPacket>=sourcePackets):AsyncIterable<AudioFrameData> {
        for await (const packet of packets) yield decodePcm(forcedPlanarDecoder?{...packet,data:planarDecode(packet.data)}:packet,{codec:pcmCodec,channels:audio.info.channels,sampleRate:audio.info.sampleRate,...(maskLayout ? {channelLayout:maskLayout} : !guessLayout && !audio.info.channelMask ? {channelLayout:`${audio.info.channels} channels`} : {})},{maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal});
      }
      async function* selectedFrames(frames:AsyncIterable<AudioFrameData>):AsyncIterable<AudioFrameData> {
        if(range.samples===0n)return;
        let consumed=0n,emitted=0n;
        for await(const frame of frames){
          context.signal.throwIfAborted();
          const end=consumed+BigInt(frame.samples),start=consumed;consumed=end;
          if(end<=range.start)continue;
          const skip=range.start>start?range.start-start:0n;
          const available=BigInt(frame.samples)-skip,remaining=range.samples-emitted,count=available<remaining?available:remaining;
          const align=frame.planes[0]!.length/frame.samples;
          yield {...frame,samples:Number(count),planes:frame.planes.map(plane=>plane.subarray(Number(skip)*align,Number(skip+count)*align)),pts:{value:emitted,timeBase:{num:1n,den:BigInt(resultRate)}}};
          emitted+=count;
          if(emitted===range.samples)break;
        }
      }
      const filterInputFormat={sampleRate:audio.info.sampleRate,channels:audio.info.channels,channelLayout:maskLayout??(!guessLayout&&!audio.info.channelMask?`${audio.info.channels} channels`:audio.info.channels===1?'mono':audio.info.channels===2?'stereo':'unspecified'),sampleFormat:sourceSampleFormat,pts:{value:0n,timeBase:{num:1n,den:BigInt(audio.info.sampleRate)}}};
      // Validate even when an empty output never pulls the encoded generator.
      filters?.validateInputFormat(filterInputFormat,...(resampling?[{beforeStep:rateBoundary!.beforeStep,transform:(frames:AsyncIterable<AudioFrameData>)=>frames,outputFormat:{...filterInputFormat,sampleRate:resultRate,sampleFormat:rateBoundary!.outputFormat}}]:[]));
      // Native frames through the whole retimed chain, output -ss/-t/-to on their timestamps (output atrim, encoder recording time, -ss shift), then -frames.
      const retimedFrames=(frames:AsyncIterable<AudioFrameData>,log?:(instance:string,message:string)=>void):AsyncIterable<AudioFrameData>=>{
        const options={maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal,arithmetic:remixArithmetic};
        const filtered=refuseConvertedTimestampOverflow(filters!.process(frames,{...options,inputFormat:filterInputFormat,maxStateBytes:context.budget.maxResidentBytes,scalar:scalarConversion,cpuProfile:scalarConversion?'scalar':'aarch64',...(log?{log}:{})}),remixing||resampling||mixSource!==targetSampleFormat,filters!.retimingStep!);
        const selected=selectClockedOutput(filtered,{seek:outputSeek?outputTime.seek:null,duration:resolveDuration(outputTime)},{...options,resources:new ResourceContext(context.budget,context.signal)});
        return checkRetimedFrames(limitAudioFrames(selected,maxFrames),retimedMode!,outputFormat!,filters!.retimingStep!);
      };
      let retimedPlan:{readonly samples:bigint;readonly frames:bigint}|undefined;
      if(retimed){
        if(BigInt(memoryPlan.packetSamples)<(inputSpan<readRange.samples?inputSpan:readRange.samples)||inputSpan*BigInt(audio.info.blockAlign)>BigInt(context.budget.maxBufferBytes))throw new ExecutionError('resource-budget',`${filters!.retimingStep} requires Native input frames within the PCM memory plan`);
        // Planning pass: the same frame boundaries and timestamps with silent payloads, so refusals and the output count precede the output.
        const silence=new Uint8Array(Number(inputSpan)*audio.info.channels*Math.max(1,getPcmFormat(pcmCodec).frameBytesPerSample));
        const layout=filterInputFormat.channelLayout;
        async function* silent():AsyncIterable<AudioFrameData>{
          for(let emitted=0n;emitted<readRange.samples;){
            context.signal.throwIfAborted();
            const count=readRange.samples-emitted<inputSpan?readRange.samples-emitted:inputSpan,bytes=Number(count)*audio.info.channels*getPcmFormat(pcmCodec).frameBytesPerSample;
            yield {sampleRate:audio.info.sampleRate,channels:audio.info.channels,channelLayout:layout,sampleFormat:sourceSampleFormat,samples:Number(count),planes:[silence.subarray(0,bytes)],pts:{value:emitted,timeBase:{num:1n,den:BigInt(audio.info.sampleRate)}}};
            emitted+=count;
          }
        }
        let samples=0n,frames=0n;
        // A step whose frame boundaries follow the sample values (atempo) plans on the decoded input itself: the planning pass then reads it twice.
        for await(const frame of retimedFrames(filters!.contentTiming?decoded(selectedPackets()):silent())){samples+=BigInt(frame.samples);frames++;}
        retimedPlan={samples,frames};range={...range,samples};
      }
      let filtered=false;
      async function* encoded() {
        const options={maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal,arithmetic:remixArithmetic};
        if(retimed){
          let samples=0n,frames=0n;
          filtered=true;
          for await(const frame of retimedFrames(decoded(),(instance,message)=>context.reportDiagnostic?.({code:'filter-log',message:`[${instance}] ${message}`}))){const output=remixing?remixAudioFrame(frame,channels as 1|2,targetSampleFormat,{...options,arithmetic:remixArithmetic}):frame;samples+=BigInt(frame.samples);frames++;yield encodePcm(output,outputCodec,options);}
          if(samples!==retimedPlan!.samples||frames!==retimedPlan!.frames)throw new ExecutionError('execution-failed','Retimed audio output differs from its planning pass');
          return;
        }
        const transform=(upstream:AsyncIterable<AudioFrameData>):AsyncIterable<AudioFrameData>=>{
          async function* internalFrames(){for await(const frame of upstream)yield frame.sampleFormat===resampleFormat?frame:convertAudioFrame(frame,resampleFormat,options);}
          const sampled=resampleAudio(internalFrames(),resultRate,{...options,sampleFormat:resampleFormat,maxFrameBytes:Math.max(1,memoryPlan.packetSamples,filterBufferSamples)*channels*resampleWidth,maxStateBytes:resamplePlan!.stateBytes});
          async function* negotiatedFrames(){for await(const frame of sampled)yield rateBoundary&&frame.sampleFormat!==rateBoundary.outputFormat?convertAudioFrame(frame,rateBoundary.outputFormat,options):frame;}
          return negotiatedFrames();
        };
        const log=(instance:string,message:string)=>context.reportDiagnostic?.({code:'filter-log',message:`[${instance}] ${message}`});
        async function* started(chain:AsyncIterable<AudioFrameData>){filtered=true;yield* chain;}
        const frames=filters?(filters.logging||filters.endReport?started:(chain:AsyncIterable<AudioFrameData>)=>chain)(filters.process(decoded(),{...options,inputFormat:filterInputFormat,log},...(resampling?[{beforeStep:rateBoundary!.beforeStep,transform,outputFormat:{...filterInputFormat,sampleRate:resultRate,sampleFormat:rateBoundary!.outputFormat,pts:{value:0n,timeBase:{num:1n,den:BigInt(resultRate)}}}}]:[]))):resampling?transform(decoded()):decoded();
        for await(const frame of resampling||filters?.reframes?selectedFrames(frames):frames){const output=remixing?remixAudioFrame(frame,channels as 1|2,targetSampleFormat,{...options,arithmetic:remixArithmetic}):frame;yield encodePcm(output,outputCodec,options);}
      }
      const layouts: Record<number,string> = {4:'mono',3:'stereo',11:'2.1',7:'3.0',263:'4.0',51:'quad',55:'5.0',63:'5.1',1543:'5.0(side)',1551:'5.1(side)',1807:'6.1',1599:'7.1'};
      const inferred=defaultChannelLayout(audio.info.channels),filteredMask=filteredLayout?.mask??null,channelMask=filteredLayout?(filteredMask===null?null:Number(filteredMask)):remixing?null:audio.info.channelMask;
      const channelLayout = lpcmPlan ? channelLayoutName(BigInt(lpcmPlan.layoutMask)) : filteredLayout?(filteredMask===null?`${channels} channels`:channelLayoutName(filteredMask)):remixing?(channels===1?'mono':'stereo'):audio.info.channelMask ? layouts[audio.info.channelMask] ?? (inferred?.mask===BigInt(audio.info.channelMask)?inferred.name:'') : (guessLayout ? inferred?.name : undefined) ?? `${audio.info.channels} channels`;
      if (encoder && range.pts !== 0n) unsupported(`${encoderCodec ?? lpcmCodec} output with a nonzero first timestamp is not implemented`);
      const mp2Totals = mp2Plan ? mp2StreamTotals(mp2Plan, range.samples) : null;
      const stream: ContainerOutputStream = {codec:muxedCodec,...(encoder?{coded:{blockAlign:encoder.blockAlign,frameSize:encoder.frameSize,...(encoder.extradata?{extradata:encoder.extradata}:{}),...(mp2Plan&&mp2Totals?{variable:{bitRate:mp2Plan.bitRate,packets:mp2Totals.packets,dataBytes:mp2Totals.bytes,durationSamples:mp2Totals.durationSamples}}:{})}}:{}),channels,sampleRate:resultRate,channelMask,layoutMask:filteredLayout?filteredMask:channelMask??((remixing||guessLayout)?defaultChannelLayout(channels)?.mask??null:null),channelLayout,samples:range.samples,bitexact,options:formatOptions,...(codec==='copy'?{streamCopy:true}:{}),...(retimed?{retimed:true}:{}),streamEncoder:codec==='copy'?audio.info.streamEncoder??null:`${bitexact?'Lavc':ffmpegReferenceEncoderSoftware} ${muxedCodec}`};
      const framing = retimed||encoder ? undefined : {blockAlign:getPcmFormat(outputCodec).bytesPerSample * channels,samplesPerPacket:range.span,firstPacketSamples:range.firstPacketSamples,sampleCount:range.samples,startPts:range.pts,...(resampledSchedule?{packetSchedule:resampledSchedule}:clockedSections?{sections:clockedSections}:padding?{sections:paddingSections!}:{})};
      muxer.validate?.(stream,framing);
      muxEncoder?.validate?.(stream,encoderFrameSize,numericProfile);
      context.signal.throwIfAborted();
      const destination = muxer.noFile ? discardedOutput() : await context.filesystem.openWrite(output.url, { overwrite });
      const packets = codec === 'copy' ? sourcePackets : retimed ? retimedPackets(encoded(),retimedMode!) : lpcmPlan ? lpcmPackets(encoded(),{plan:lpcmPlan,channels,sampleRate:resultRate,startPts:range.pts,samples:range.samples,signal:context.signal}) : mp2Arithmetic ? encodeMp2Packets(encoded(),{arithmetic:mp2Arithmetic,channels,sampleRate:resultRate,bitRate:mp2BitRate,startPts:range.pts,samples:range.samples,signal:context.signal}) : encoder ? encodeImaWavPackets(encoded(),{codec:encoderCodec as Exclude<typeof encoderCodec,'mp2'|null>,channels,sampleRate:resultRate,blockSize:encoder.blockSize,startPts:range.pts,samples:range.samples,signal:context.signal}) : encoded();
      // The encoder path has no filters, conversions or retiming: a replay decodes and re-packs the same selected samples.
      const encoding = muxEncoder ? {frameSize:encoderFrameSize,async *replay(){const options={maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal};for await(const frame of decoded(selectedPackets()))yield encodePcm(frame,outputCodec,options);}} : undefined;
      await muxer.write(destination,stream,packets,{maxWriteBytes:context.budget.maxBufferBytes,signal:context.signal,maxResidentBytes:context.budget.maxResidentBytes,...(encoding?{encoding}:{}),...(framing?{framing}:{})});
      // Native sends every decoded input frame through the chain before the output trim (an output -ss at or past the end selects
      // nothing), and configures the real graph at EOF even without samples: a logging chain the muxer never pulled drains the input.
      // A chain that reports at its end (replaygain) drains the same way when nothing unbounded could keep it running.
      if((filters?.logging||filters?.endReport&&!filters.unbounded)&&!filtered)for await(const frame of filters.process(decoded(),{maxFrameBytes:context.budget.maxBufferBytes,signal:context.signal,arithmetic:remixArithmetic,inputFormat:filterInputFormat,log:(instance,message)=>context.reportDiagnostic?.({code:'filter-log',message:`[${instance}] ${message}`})}))void frame;
      return muxer.noFile ? [] : [output.url];
    }
  };
  return withUrlProtocols(withFilterInputFiles(backend));
}

/** Backward-compatible factory name for the finite audio/rawvideo backend. */
export const createWavBackend = createMediaBackend;

export { planPcmMemory } from './memory-plan.js';
export type { PcmMemoryRequest, PcmMemoryPlan } from './memory-plan.js';

export {withUrlProtocols,resolveUrlProtocols,avBase64Decode,dataUriPayload,parseSubfileUrl,collapseDictionary,ProtocolOpenFailure,ProtocolRefusal,DATA_URI_MAX_BYTES,MD5_OUTPUT_MUXERS} from './url-protocols.js';
export type {ProtocolResolution,SubfileUrl,SubfileDictionary,ProtocolStatus} from './url-protocols.js';
export {OutputGroupError} from './output-group.js';
export type {OutputEffect,OutputStatus} from './output-group.js';
export {ComplexVideoFailure} from './complex-video.js';

export {createVideoEncoderSyncQueue} from './video-output/encoder-sync-queue.js';
export type {VideoEncoderSyncFrame,VideoEncoderSyncQueueOptions} from './video-output/encoder-sync-queue.js';

export {createTimedVideoBackend} from './actor-video/backend.js';

export {createGifBackend,guessGifFrameRate,GifDecodeFailure} from './gif-stream.js';
export {probeGifInput,probeGifStreamInfo,gifDemuxPackets} from './gif-probe.js';
export type {GifDemuxerOptions,GifInputFormat,GifStreamInfo} from './gif-probe.js';
export type {TimedVideoBackendOptions} from './actor-video/backend.js';


export {createTimedEventCodec} from './actor-video/spool/event-codec.js';
export type {TimedVideoStore,TimedVideoStoreFactory,TimedVideoScheduler,TimedVideoBackendLimits} from './actor-video/backend.js';

export {createMp4H264Backend} from './mp4-h264.js';
export {MpegTsInput} from './mpegts-input-demux.js';
export {H264RawInput,h264ProbeScore,probeH264RawInput,H264_RAW_TIME_BASE,H264_RAW_PACKET_SIZE,H264_PROBE_SCORE} from './h264-raw-input.js';
export type {H264RawInputInfo,H264RawStreamInfo,H264RawPacket as H264RawInputPacket,H264RawInputOptions} from './h264-raw-input.js';
export {createDtsEstimator,createDecodedFrameClock,h264RawFramerate} from './h264-raw-input-cli.js';
export {HevcRawInput,HevcParser,hevcProbeScore,probeHevcRawInput,HEVC_RAW_TIME_BASE,HEVC_PROBE_SCORE} from './hevc-raw-input.js';
export type {HevcRawInputInfo,HevcRawStreamInfo,HevcRawPacket as HevcRawInputPacket,HevcRawInputOptions} from './hevc-raw-input.js';
export {createHevcDtsEstimator,hevcRawFramerate} from './hevc-raw-input-cli.js';
export {isomHvcConfiguration,HvccConfigurationError} from './hevc-hvcc.js';
export {isHevcRawOutput} from './hevc-raw-output.js';
export {readMp4HevcConfiguration,MOV_DEMUXER_NAMES} from './hevc-raw-mp4.js';
export {annexBToLengthPrefixed,annexBUnits,isomAvcConfiguration,AvcConfigurationError} from './avc-annexb.js';
export type {TsInputInfo,TsStreamInfo,TsPacket} from './mpegts-input-demux.js';
export {MpegTsDemuxer,MpegTsError,mpegTsProbeScore,mpegCrc32} from './mpegts-input-ts.js';
export {probeMpegTsInput,executeMpegTsInput} from './mpegts-input-cli.js';
export {MpegTsMuxer,MpegTsMuxError} from './mpegts-mux.js';
export {MpegPsMuxer,MpegPsMuxError} from './mpegps-mux.js';
export type {MpegPsFormat,MpegPsMuxStream} from './mpegps-mux.js';
export type {MpegTsMuxStream,MpegTsMuxOptions} from './mpegts-mux.js';
export {mpegTsOutputRequested,preflightMpegTsOutput} from './mpegts-output.js';
export {mp3OutputRequested,preflightMp3Output,mp3OutputMetadata} from './mp3-output.js';
export {Mp3Muxer,Mp3MuxError,writeId3v2,id3v1Tag,crc16AnsiLe} from './mp3-mux.js';
export type {Mp3MuxOptions,Mp3MuxReplayGain,Mp3SkipSideData} from './mp3-mux.js';
export {mpegTsStreamSections,mpegTsFormatSection} from './mpegts-input-probe.js';
export type {H264BackendConfiguration} from './mp4-h264.js';

export type {FlacBackendConfiguration} from './flac-decode.js';
export {decodeFlacAudioFrames,prepareFlacAudioFrames} from './flac-wave-frames.js';
export type {FlacAudioFrames,FlacAudioFramesMetadata,FlacAudioFramesOptions} from './flac-wave-frames.js';
export {compileFlacTimePolicy,resolveFlacTimePolicy} from './flac-wave-time.js';
export type {FlacTimePolicy,FlacTimeScope,ResolvedFlacTimePolicy} from './flac-wave-time.js';
export {trimFlacAudio,countTrimmedFlacSamples} from './flac-wave-trim.js';
export type {FlacAudioTrimRange,FlacAudioTrimOptions} from './flac-wave-trim.js';
export {remixFlacAudio} from './flac-wave-remix.js';
export type {FlacAudioRemixOptions} from './flac-wave-remix.js';
export {resampleFlacAudio,countResampledFlacSamples} from './flac-wave-resample.js';
export type {FlacAudioResampleOptions} from './flac-wave-resample.js';
export {compileFlacAudioFilters,processFlacAudioFilters} from './flac-wave-filters.js';
export type {CompiledFlacAudioFilters,FlacAudioFilterPlan,FlacAudioFilterOptions} from './flac-wave-filters.js';

export {createAudioCheckpointPipeline,inspectAudioCheckpointPipeline,serializeAudioCheckpointPipeline,deserializeAudioCheckpointPipeline,audioCheckpointPipelinePatches,validateAudioCheckpointPipelineConfig,AudioCheckpointPipelineError} from './audio-checkpoint-pipeline.js';
export type {AudioCheckpointPipeline,AudioCheckpointPipelineCodec,AudioCheckpointPipelineConfig,AudioCheckpointPipelineInput,AudioCheckpointPipelineLimits,AudioCheckpointPipelinePlan,AudioCheckpointPipelinePosition,AudioCheckpointPipelineSnapshot,AudioCheckpointPipelineStage,AudioCheckpointPipelineStageCheckpoint,AudioCheckpointPipelineState,AudioCheckpointPipelineUnit} from './audio-checkpoint-pipeline.js';
export {createVideoCheckpointPipeline,inspectVideoCheckpointPipeline,validateVideoCheckpointPipelineConfig,VideoCheckpointPipelineError} from './video-checkpoint-pipeline.js';
export type {VideoCheckpointPipeline,VideoCheckpointPipelineConfig,VideoCheckpointSynchronization,VideoCheckpointPipelineLimits,VideoCheckpointPipelinePlan,VideoCheckpointPipelinePosition,VideoCheckpointPipelineState,VideoCheckpointPipelineUnit} from './video-checkpoint-pipeline.js';
export {planVideoCheckpointCommand,planParsedVideoCheckpointCommand} from './video-checkpoint-command.js';
export type {VideoCheckpointCommandOptions,VideoCheckpointCommandPlan} from './video-checkpoint-command.js';

export {createVideoEncoderSync} from './video-output/sync.js';
export type {VideoSyncMode,SyncFrame,SyncRun} from './video-output/sync.js';
export {videoEncoderSyncCheckpointBytes} from './video-output/sync-checkpoint.js';
export type {VideoSyncPayloadCodec,VideoSyncCheckpointOptions,VideoSyncRestoreOptions} from './video-output/sync-checkpoint.js';
export {FFprobe,FFprobeError} from './ffprobe/ffprobe.js';
export type {FFprobeOptions,FFprobeResult} from './ffprobe/ffprobe.js';

export {executeProresOutput,wantsProresOutput,parseProresProfileOption,parseProresCodecFlags,proresReferenceCodecIdent} from './prores-output.js';

export {probeAsfInput,asfProbeDecoderFields} from './asf/probe.js';
export type {AsfProbeResult,AsfProbeValue} from './asf/probe.js';
export {openAsfDemux} from './asf/demux.js';
export type {AsfDemux,AsfDemuxStream,AsfDemuxPacket,AsfDemuxOptions,AsfFraction} from './asf/demux.js';
