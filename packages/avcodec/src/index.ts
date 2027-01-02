import type {PackedSampleFormat} from '@edge-ffmpeg/swresample';
import {decodeG711,encodeG711,isG711Codec} from './g711.js';
import { convertAudioFrame } from '@edge-ffmpeg/swresample';
import { rescale } from '@edge-ffmpeg/avutil';
import type { AudioFrameData, MediaPacket, PcmCodec } from '@edge-ffmpeg/avutil';
export type { PcmCodec } from '@edge-ffmpeg/avutil';
export interface PcmFormat { readonly codec: PcmCodec; readonly channels: number; readonly sampleRate: number; readonly channelLayout?: string }
export interface PcmOptions { readonly maxFrameBytes: number; readonly signal?: AbortSignal }
export class PcmError extends Error {}
interface PcmEncoding {bytes:1|2|3|4|8;sampleFormat:PackedSampleFormat;frameBytes:1|2|4|8;bigEndian?:boolean;flipSign?:boolean}
const formats:Record<PcmCodec,PcmEncoding> = {
  pcm_s8:{bytes:1,sampleFormat:'u8',frameBytes:1,flipSign:true},
  pcm_s16be:{bytes:2,sampleFormat:'s16',frameBytes:2,bigEndian:true},
  pcm_s24be:{bytes:3,sampleFormat:'s32',frameBytes:4,bigEndian:true},
  pcm_s32be:{bytes:4,sampleFormat:'s32',frameBytes:4,bigEndian:true},
  pcm_u16le:{bytes:2,sampleFormat:'s16',frameBytes:2,flipSign:true},
  pcm_u16be:{bytes:2,sampleFormat:'s16',frameBytes:2,bigEndian:true,flipSign:true},
  pcm_u24le:{bytes:3,sampleFormat:'s32',frameBytes:4,flipSign:true},
  pcm_u24be:{bytes:3,sampleFormat:'s32',frameBytes:4,bigEndian:true,flipSign:true},
  pcm_u32le:{bytes:4,sampleFormat:'s32',frameBytes:4,flipSign:true},
  pcm_u32be:{bytes:4,sampleFormat:'s32',frameBytes:4,bigEndian:true,flipSign:true},
  pcm_f32be:{bytes:4,sampleFormat:'flt',frameBytes:4,bigEndian:true},
  pcm_f64be:{bytes:8,sampleFormat:'dbl',frameBytes:8,bigEndian:true},
  pcm_alaw:{bytes:1,sampleFormat:'s16',frameBytes:2},
  pcm_mulaw:{bytes:1,sampleFormat:'s16',frameBytes:2},
  pcm_u8: { bytes: 1, sampleFormat: 'u8', frameBytes: 1 },
  pcm_s16le: { bytes: 2, sampleFormat: 's16', frameBytes: 2 },
  pcm_s24le: { bytes: 3, sampleFormat: 's32', frameBytes: 4 },
  pcm_s32le: { bytes: 4, sampleFormat: 's32', frameBytes: 4 },
  pcm_f32le: { bytes: 4, sampleFormat: 'flt', frameBytes: 4 },
  pcm_f64le: { bytes: 8, sampleFormat: 'dbl', frameBytes: 8 }
};
export function getPcmFormat(codec: PcmCodec) {
  const spec = encoding(codec);
  return Object.freeze({ bytesPerSample: spec.bytes, frameBytesPerSample: spec.frameBytes, sampleFormat: spec.sampleFormat });
}
export function isPcmCodec(codec:string):codec is PcmCodec{return Object.hasOwn(formats,codec);}
export function isIntegerPcm(codec: PcmCodec): boolean {const format=encoding(codec).sampleFormat;return format!=='flt'&&format!=='dbl';}
function encoding(codec: PcmCodec) {
  if (!Object.hasOwn(formats, codec)) throw new PcmError('Unsupported PCM codec');
  return formats[codec];
}
function checkSize(bytes: number, options: PcmOptions): void {
  options.signal?.throwIfAborted();
  if (!Number.isSafeInteger(options.maxFrameBytes) || options.maxFrameBytes <= 0 || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > options.maxFrameBytes) throw new PcmError('PCM frame exceeds allocation limit');
}
function checkFormat(channels: number, sampleRate: number): void {
  if (!Number.isSafeInteger(channels) || channels <= 0 || !Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new PcmError('Invalid PCM channels or sample rate');
}
/** Packed little-endian frames. Signed8 becomes biased u8; 24-bit words expand to left-justified s32. */
export function decodePcm(packet: MediaPacket, format: PcmFormat, options: PcmOptions): AudioFrameData {
  checkFormat(format.channels, format.sampleRate);
  if(isG711Codec(format.codec))return decodeG711(packet,{...format,codec:format.codec},options);
  const spec = encoding(format.codec), block = spec.bytes * format.channels;
  if (packet.data.length % block !== 0 || packet.timeBase.num <= 0n || packet.timeBase.den <= 0n) throw new PcmError('Invalid PCM packet alignment or time base');
  const samples = packet.data.length / block, count = samples * format.channels;
  checkSize(count * spec.frameBytes, options);
  const data = new Uint8Array(count * spec.frameBytes);
  if(spec.bytes===spec.frameBytes&&!spec.bigEndian&&!spec.flipSign)data.set(packet.data);
  else for(let i=0;i<count;i++){
    if((i&4095)===0)options.signal?.throwIfAborted();
    const padding=spec.frameBytes-spec.bytes;
    for(let j=0;j<spec.bytes;j++)data[i*spec.frameBytes+padding+j]=packet.data[i*spec.bytes+(spec.bigEndian?spec.bytes-1-j:j)]!;
    if(spec.flipSign)data[(i+1)*spec.frameBytes-1]=data[(i+1)*spec.frameBytes-1]!^128;
  }
  return { sampleRate: format.sampleRate, channels: format.channels, channelLayout: format.channelLayout ?? (format.channels === 1 ? 'mono' : format.channels === 2 ? 'stereo' : 'unspecified'), sampleFormat: spec.sampleFormat, samples, planes: [data], pts: packet.pts === null ? null : { value: packet.pts, timeBase: { ...packet.timeBase } } };
}
/** Integer bit-depth conversion truncates low bits; no dither, resampling or channel remix. */
export function encodePcm(frame: AudioFrameData, codec: PcmCodec, options: PcmOptions): MediaPacket {
  checkFormat(frame.channels, frame.sampleRate);
  if(isG711Codec(codec))return encodeG711(frame,codec,options);
  const target = encoding(codec);
  if (!Number.isSafeInteger(frame.samples) || frame.samples <= 0) throw new PcmError('Invalid PCM sample count');
  const count = frame.samples * frame.channels;
  checkSize(count * target.bytes, options);
  const native = frame.sampleFormat === target.sampleFormat ? frame : convertAudioFrame(frame, target.sampleFormat, options);
  if (native.planes.length !== 1 || native.planes[0]!.length !== count * target.frameBytes) throw new PcmError('Invalid packed PCM frame');
  const data = new Uint8Array(count * target.bytes), input = native.planes[0]!;
  if(target.bytes===target.frameBytes&&!target.bigEndian&&!target.flipSign)data.set(input);
  else for(let i=0;i<count;i++){
    if((i&4095)===0)options.signal?.throwIfAborted();
    const padding=target.frameBytes-target.bytes;
    for(let j=0;j<target.bytes;j++){
      const value=input[i*target.frameBytes+padding+(target.bigEndian?target.bytes-1-j:j)]!;
      data[i*target.bytes+j]=target.flipSign&&j===(target.bigEndian?0:target.bytes-1)?value^128:value;
    }
  }
  const timeBase = { num: 1n, den: BigInt(frame.sampleRate) };
  const pts = frame.pts === null ? null : rescale(frame.pts.value, frame.pts.timeBase, timeBase);
  return { streamIndex: 0, data, pts, dts: pts, duration: BigInt(frame.samples), timeBase, flags: 1 };
}
export { decodeG711, encodeG711, isG711Codec, G711Error } from './g711.js';
export type { G711Codec, G711Format, G711Options } from './g711.js';
export {decodeRawVideo,encodeRawVideo,RawVideoCodecError} from './raw-video.js';
export type {RawVideoCodecOptions,RawVideoFrameFormat} from './raw-video.js';

export {decodeBmp,encodeBmp,probeBmpHeader,probeBmpDimensions,BmpError} from './bmp.js';
export type {BmpOptions,BmpDimensions,BmpHeaderProbe} from './bmp.js';

/** Bounded H264 decoding with an explicitly supplied trusted precompiled module. */
export {createH264Decoder,validateH264DecoderOptions} from './h264/decoder.js';
export type {H264DecoderOptions} from './h264/decoder.js';
export type {H264DecodedFrame,H264VideoParameters} from './h264/decode-order.js';
export {createAvcDecoder,parseAvcConfiguration,avcPacketToAnnexB} from './h264/avcc.js';
export type {AvcConfiguration} from './h264/avcc.js';
export {H264InputError,H264ResourceError} from './h264/sps.js';

export type {H264Resource} from './h264/errors.mjs';

/** Bounded parameter inspection without loading a decoder module. */
export {inspectH264AnnexB,inspectH264Sps,H264ParameterSets} from './h264/sps.js';
export type {H264Inspection,H264Sps} from './h264/sps.js';

/** The h264_mp4toannexb bitstream filter and the raw h264 muxer's check_bitstream decision. */
export {H264Mp4ToAnnexB,H264BitstreamFilterError,h264NeedsMp4ToAnnexB} from './bsf/h264-mp4toannexb.js';
export type {H264Mp4ToAnnexBOptions} from './bsf/h264-mp4toannexb.js';
/** The h264 parser's key_frame (AV_PKT_FLAG_KEY for AVSTREAM_PARSE_HEADERS demuxers such as mov.c). */
export {H264ParserKeyFrames,H264ParserRefusal} from './h264/parser-key-frame.js';

export {parseFlacHeaderCandidate} from './flac/header.js';
export {createFlacDescriptorParser} from './flac/parser.js';
export {FlacWindowLimitError} from './flac/graph.js';
export type {FlacFrameHeader,FlacHeaderResult,FlacHeaderCandidate,FlacDiscoveryRequest,FlacParserOptions,FlacPacketRange,FlacParserResult,FlacParserMetrics,FlacDescriptorParser} from './flac/types.js';
export {updateFlacCrc16} from './flac/crc.js';
export {FlacEncoder,FlacEncoderError,flacMaxFrameSize,flacSelectBlocksize} from './flac/encoder.js';
export type {FlacEncoderOptions,FlacLpcType,FlacOrderMethod} from './flac/encoder.js';

export {createFlacDecoder} from './flac/decoder.js';
export type {FlacDecoder,FlacDecoderInput,FlacDecoderOptions,FlacDecoderMetadata,FlacDecoderResult,FlacDecodedFrame} from './flac/decoder-types.js';

export {PARSER_FLAG_COMPLETE_FRAMES,PARSER_FLAG_USE_CODEC_TS} from './flac/parser.js';
export type {FlacParserFlags,FlacParserInput,FlacCompleteHeader,FlacCompleteHeaderRequest} from './flac/types.js';

export {decodePng,PngError,PngDataError} from './png.js';
export type {PngOptions} from './png.js';

export {encodePng} from './png-encode.js';
export type {PngEncodeOptions} from './png-encode.js';

export {decodePbm,encodePbm,inspectPbmHeader,PbmHeaderParser,PbmError} from './pbm.js';
export type {PbmOptions,PbmHeader} from './pbm.js';
export {decodePnm,decodePnmHeader,encodePnm,pnmPlaneLayout,pnmFrameBytes,pnmEncoderPixelFormats,pnmCodecs,PnmError,PnmUnsupportedError,PnmEncoderInputError} from './pnm.js';
export type {PnmCodec,PnmPixelFormat,PnmHeaderResult,PnmOptions,PnmCodecState} from './pnm.js';
export {createMjpegDecoder,findMjpegMarker,inspectMjpegExif,mjpegPlaneLayout,mjpegChromaShift,mjpegIdctPermutation,simpleIdctPutC,simpleIdctPutNeon,MjpegError,MjpegUnsupportedError} from './mjpeg.js';
export type {MjpegDecoder,MjpegDecoderOptions,MjpegIdct,MjpegPixelFormat,MjpegPictureInfo,MjpegExif} from './mjpeg.js';
export {encodeMjpeg,mjpegQscale,mjpegQuantMatrix,mjpegEncoderPixelFormats,mjpegEncoderIdent,ffQp2Lambda,MjpegEncoderError} from './mjpeg-encode.js';
export type {MjpegEncoderOptions,MjpegHuffman,MjpegForwardDct} from './mjpeg-encode.js';
export {Mpeg12VideoEncoder,Mpeg12EncoderError,mpeg12FrameRateIndex} from './mpeg12/encoder.js';
export type {Mpeg12Codec,Mpeg12EncoderOptions,Mpeg12Frame,Mpeg12Packet} from './mpeg12/encoder.js';
export {mpeg12FrameRates,mpeg2FrameRates} from './mpeg12/tables.js';
export {Mpeg4VideoEncoder,Mpeg4EncoderError,MPEG4_LIBAVCODEC_IDENT} from './mpeg4/encoder.js';
export type {Mpeg4EncoderOptions,Mpeg4Frame,Mpeg4Packet} from './mpeg4/encoder.js';
export {FlvVideoEncoder,H263VideoEncoder,H263EncoderError,H263_FORMATS,flvSizeError,h263SizeError,h263SourceFormat} from './h263/encoder.js';
export type {H263EncoderOptions,H263Frame,H263Packet} from './h263/encoder.js';
export {H263VideoDecoder,splitH263Frames} from './h263/decoder.js';
export type {H263DecoderCodec,H263DecoderOptions} from './h263/decoder.js';
export {Vp8Decoder,Vp8DecodeError,Vp8Picture,vp8FrameHeaderInfo} from './vp8/decoder.js';
export {Vp8RangeCoder} from './vp8/range-coder.js';
export type {Vp8DecoderOptions,Vp8DecodeResult,Vp8Frame,Vp8FrameHeaderInfo} from './vp8/decoder.js';
export {ProresDecoder,ProresDecodeError,PRORES_CODEC_TAGS,PRORES_PROFILE_NAMES} from './prores/decoder.js';
export type {ProresDecoderOptions,ProresFrame,ProresPixelFormat} from './prores/decoder.js';
export {proresIdct,proresIdctPut,PRORES_IDCT_10,PRORES_IDCT_12} from './prores/idct.js';
export {decodeWebp,webpProbeScore,webpAnimProbeScore,alphaInversePrediction,WebpBudgetError,WebpDecodeError,WebpUnsupportedError} from './webp/decoder.js';
export type {WebpCodecContext,WebpDecodeOptions,WebpPicture,WebpPixelFormat} from './webp/decoder.js';
export {WebpBitReader,buildWebpVlc,readWebpVlc,decodeWebpLossless,inversePredict,imageSizeValid} from './webp/lossless.js';
export type {WebpVlc,WebpLosslessImage,WebpLosslessOptions} from './webp/lossless.js';
export {Mpeg4VideoDecoder,Mpeg4DecodeError,Mpeg4UnsupportedError,splitMpeg4Frames} from './mpeg4/decoder.js';
export type {Mpeg4DecoderOptions,Mpeg4DecodedFrame,Mpeg4StreamInfo,Mpeg4Idct,Mpeg4Rational} from './mpeg4/decoder.js';
export {Mpeg12VideoDecoder,Mpeg12DecodeError,Mpeg12UnsupportedError,splitMpeg12Frames,findStartCode as findMpeg12StartCode} from './mpeg12/decoder.js';
export type {Mpeg12DecoderOptions,Mpeg12DecodedFrame,Mpeg12StreamInfo,Mpeg12Idct,Mpeg12DecoderCodec,Mpeg12Rational} from './mpeg12/decoder.js';
export {simpleIdctAddC,simpleIdctAddNeon} from './mjpeg-idct.js';
export {jpegFdctIslow8,fdctNeon} from './mjpeg-fdct.js';
export {optimalHuffmanTable,buildHuffmanCodes} from './mjpeg-huffman-encode.js';
export {GifEncoder,GifEncoderError,gifEncoderPixelFormats,gifSystematicPalette,gifFlagOffsetting,gifFlagTransdiff} from './gif.js';
export type {GifEncoderOptions,GifPacket,GifPixelFormat} from './gif.js';
export {LzwEncoder,LzwEncodeError} from './lzw-encode.js';

export {decodeQoi,encodeQoi,inspectQoiHeader,QoiError} from './qoi.js';
export type {QoiOptions,QoiDecodeOptions,QoiHeader} from './qoi.js';

export {inspectPngColor} from './png-color-decode.js';
export type {PngColorState,PngColorInspectionOptions,PngColorInspection} from './png-color-decode.js';

export type {PngIccProfile} from './png-icc.js';

export {pngZlibHeaderRejected} from './png-zlib-header.js';

export {decodeImaWavBlock,ImaWavError} from './ima-wav.js';
export type {ImaWavFormat,ImaWavOptions,ImaWavDecodedBlock} from './ima-wav.js';

export {createImaWavEncoder,imaWavEncoderGeometry,ImaWavEncodeError,IMA_WAV_BLOCK_SIZE_MIN,IMA_WAV_BLOCK_SIZE_MAX,IMA_WAV_BLOCK_SIZE_DEFAULT} from './ima-wav-encode.js';
export type {ImaWavEncoder,ImaWavEncoderGeometry} from './ima-wav-encode.js';

export {decodeAdpcmMsBlock,adpcmMsBlockSamples,createAdpcmMsEncoder,adpcmMsEncoderGeometry,AdpcmMsError,ADPCM_MS_BLOCK_SIZE_MIN,ADPCM_MS_BLOCK_SIZE_MAX,ADPCM_MS_BLOCK_SIZE_DEFAULT} from './adpcm-ms.js';
export type {AdpcmMsFormat,AdpcmMsOptions,AdpcmMsDecodedBlock,AdpcmMsEncoder,AdpcmMsEncoderGeometry} from './adpcm-ms.js';
export {ADPCM_STEP_TABLE,ADPCM_INDEX_TABLE,ADPCM_YAMAHA_DIFFLOOKUP,ADPCM_YAMAHA_INDEXSCALE,ADPCM_SWF_INDEX_TABLES} from './adpcm-tables.js';
export {createAdpcmEncoder,createAdpcmDecoder,adpcmEncoderGeometry,adpcmPacketSamples,AdpcmCodecError,ADPCM_YAMAHA_BLOCK_SIZE_MIN,ADPCM_YAMAHA_BLOCK_SIZE_MAX,ADPCM_YAMAHA_BLOCK_SIZE_DEFAULT,ADPCM_SWF_SAMPLE_RATES,ADPCM_SWF_FRAME_SIZE,ADPCM_IMA_QT_FRAME_SIZE} from './adpcm-qt-swf-yamaha.js';
export type {AdpcmQtSwfYamahaCodec,AdpcmEncoder,AdpcmEncoderGeometry,AdpcmDecoder,AdpcmDecodedPacket} from './adpcm-qt-swf-yamaha.js';
export {Mp3Decoder,Mp3Error} from './mp3/decoder.js';
export {createMp2Encoder,planMp2Encoder,mp2EncoderTables,mp2PacketSizer,Mp2EncodeError,MP2_FRAME_SIZE,MP2_INITIAL_PADDING,MP2_ENCODER_SAMPLE_RATES,MP2_DEFAULT_BIT_RATE} from './mp2-encode.js';
export type {Mp2Encoder,Mp2EncoderArithmetic,Mp2EncoderPlan,Mp2EncoderTables} from './mp2-encode.js';
export type {Mp3DecoderOptions,Mp3DecodedFrame} from './mp3/decoder.js';
export {checkMpaHeader,decodeMpaHeader,emptyMpaHeader,MP3_MASK} from './mp3/header.js';
export type {MpaHeader} from './mp3/header.js';
export {mpeg4audioGetConfig,mpeg4audioGetConfigGb,Mpeg4AudioConfigError,copyPceData,BitReader,BitWriter,mpeg4audioSampleRates,mpeg4audioChannels,MAX_PCE_SIZE} from './aac/mpeg4audio.js';
export type {Mpeg4AudioConfig} from './aac/mpeg4audio.js';
export {AacDecoder,AacError} from './aac/decoder.js';
export type {AacDecodedFrame,AacDecoderOptions} from './aac/decoder.js';
export {VorbisDecoder,VorbisError,VORBIS_CHANNEL_MASKS,splitVorbisHeaders} from './vorbis/decoder.js';
export type {VorbisDecodedFrame} from './vorbis/decoder.js';

export {assSubtitleHeaderDefault,assDialog,LIBAVCODEC_VERSION,ASS_DEFAULT_PLAYRESX,ASS_DEFAULT_PLAYRESY} from './subtitles/ass.js';
export {AssSplitContext,assSplitDialog,assSplitOverrideCodes} from './subtitles/ass-split.js';
export type {AssStyle,AssDialog,AssCodesCallbacks} from './subtitles/ass-split.js';
export {htmlMarkupToAss,parseColor as parseSubtitleColor,SubtitleConversionRefusal} from './subtitles/html.js';
export {SubripDecoder,AssDecoder,SrtEncoder,AssEncoder,SubtitleCodecError,utf8Check,SUBTITLE_OUT_MAX_SIZE} from './subtitles/codecs.js';
export {WebvttDecoder,WebvttEncoder,webvttEventToAss,parseWebvttTimestamp} from './subtitles/webvtt.js';
export {MicrodvdDecoder,Mpl2Decoder,TextSubtitleDecoder,microdvdEventToAss,mpl2EventToAss,textEventToAss} from './subtitles/microdvd-mpl2-text.js';
export {SamiDecoder,SubviewerDecoder,RealtextDecoder,JacosubDecoder,LinebreakTextDecoder,subviewerEventToAss,realtextEventToAss,jacosubEventToAss} from './subtitles/legacy-text.js';

export {ALAC_CHANNEL_ELEMENTS,ALAC_CHANNEL_LAYOUTS,ALAC_CHANNEL_LAYOUT_OFFSETS,ALAC_EXTRADATA_SIZE,ALAC_MAX_CHANNELS,AlacEncoder,AlacEncodeError,alacEncoderExtradata,alacMaxFrameSize,ALAC_COMPRESSION_DEFAULT,ALAC_DEFAULT_FRAME_SIZE,ALAC_DEFAULT_MAX_PREDICTION_ORDER,ALAC_DEFAULT_MIN_PREDICTION_ORDER,ALAC_MAX_LPC_ORDER,AlacDecoder,AlacError,parseAlacExtradata} from './alac/index.js';
export type {AlacEncoderOptions,AlacSampleFormat,AlacDecodedFrame,AlacDecoderOptions} from './alac/index.js';
export {createGifDecoder,isGifSignature,GifDecodeError,GifResourceError} from './gif-decode.js';
export type {GifDecoder,GifDecoderOptions,GifDecodeErrorCode} from './gif-decode.js';
export {GifLzwDecoder} from './lzw-decode.js';
export {Ac3Decoder,Ac3DecodeError,kbdWindow,besselI0} from './ac3/decoder.js';
export type {Ac3DecoderOptions,Ac3DecodedFrame,Ac3DecodeResult} from './ac3/decoder.js';
export {Ac3Parser,ac3Sync,ac3PacketSampleRate,ac3PacketTiming} from './ac3/parser.js';
export {idct6 as eac3Idct6,decodeAhtChannel as eac3DecodeAhtChannel,applySpectralExtension as eac3ApplySpectralExtension} from './ac3/eac3.js';
export type {SpectralExtensionState as Eac3SpectralExtensionState} from './ac3/eac3.js';
export {parseAc3Header,findAc3Syncword,ac3HeaderFrame,crc16Ansi} from './ac3/header.js';
export type {Ac3Header,Ac3ParseError} from './ac3/header.js';
export {BitReader as Ac3BitReader} from './ac3/bits.js';
export {InverseMdct,NeonFft,fmaf} from './ac3/tx.js';
export {calcPsd as ac3CalcPsd,calcMask as ac3CalcMask,calcBap as ac3CalcBap} from './ac3/bitalloc.js';
export type {BitAllocParams as Ac3BitAllocParams} from './ac3/bitalloc.js';
export {Lfg as Ac3Lfg} from './ac3/lfg.js';
export {Ac3Encoder,Ac3EncodeError,planAc3Encoder,ac3FrameSizer,ac3BitAllocationMayFail,ffSqrt as ac3FfSqrt,AC3_ENCODER_FRAME_SIZE,AC3_ENCODER_INITIAL_PADDING,AC3_ENCODER_SAMPLE_RATES,AC3_ENCODER_CHANNEL_LAYOUTS,AC3_DEFAULT_CENTER_MIXLEV,AC3_DEFAULT_SURROUND_MIXLEV} from './ac3/encoder.js';
export type {Ac3EncoderArithmetic,Ac3EncoderOptions,Ac3EncoderPlan} from './ac3/encoder.js';
export {ForwardMdctFloat as Ac3ForwardMdctFloat,ForwardMdctInt32 as Ac3ForwardMdctInt32,mulAdd31 as ac3MulAdd31,rescaleInt32 as ac3RescaleInt32} from './ac3/mdct-forward.js';
export {DcaDecoder,DcaUnsupportedError} from './dca/decoder.js';
export type {DcaDecoderOptions,DcaDecodeResult} from './dca/decoder.js';
export {DcaParser,dcaPacketParams} from './dca/parser.js';
export type {DcaPacketParams} from './dca/parser.js';
export {DcaCore,DcaCoreError,dcaConvertBitstream,parseDcaCoreHeader,channelRemap as dcaChannelRemap,wavMask as dcaWavMask,crc16Ccitt as dcaCrc16Ccitt} from './dca/core.js';
export type {DcaCoreFrame,DcaCoreHeader,DcaHeaderError,DcaErrorKind} from './dca/core.js';
export {DcaBits,DcaVlc,dcaVlcs,dcaVlcCodes} from './dca/bits.js';
export type {DcaVlcCode} from './dca/bits.js';
export {imdctHalf32 as dcaImdctHalf32,SynthState as DcaSynthState,subQmf32Fixed as dcaSubQmf32Fixed,subQmf32Float as dcaSubQmf32Float,lfeFirFixed as dcaLfeFirFixed,lfeFirFloat as dcaLfeFirFloat,adpcmPredict as dcaAdpcmPredict,norm as dcaNorm} from './dca/dsp.js';
export {MovTextEncoder,MovTextDecoder,utf8Strlen as movTextUtf8Strlen} from './subtitles/mov-text.js';
export {assSubtitleHeaderFull} from './subtitles/ass.js';
export type {AssHeaderStyle} from './subtitles/ass.js';
export { OpusDecoder, OpusError, OpusHeaderError } from './opus/decoder.js';
export type { OpusDecodedFrame } from './opus/decoder.js';
export { parseOpusExtradata, parseOpusPacket, newOpusPacket, opusPacketDuration } from './opus/parse.js';
export type { OpusHeader, OpusPacket, OpusChannelMap } from './opus/parse.js';
export {createFfv1Encoder,createFfv1Decoder,ffv1PixelFormat,Ffv1EncoderError,Ffv1DataError,Ffv1UnsupportedError} from './ffv1/index.js';
export type {Ffv1Encoder,Ffv1EncoderConfig,Ffv1EncodeOptions,Ffv1EncodedPacket,Ffv1Decoder,Ffv1DecoderConfig,Ffv1DecodeOptions,Ffv1DecodedFrame,Ffv1PixelFormat} from './ffv1/index.js';

export {WavpackDecoder,WavpackDecodeError} from './wavpack/decoder.js';
export type {WavpackDecodedFrame,WavpackDecodeResult,WavpackSampleFormat} from './wavpack/decoder.js';
export {wpExp2,wpLog2,WP_EXP2_TABLE,WP_LOG2_TABLE,WV_RATES} from './wavpack/tables.js';

export {ApeDecoder,ApeDecodeError,scalarproductAndMaddInt16,APE_FILTER_ORDERS,APE_FILTER_FRACBITS,APE_BLOCKS_PER_LOOP} from './ape/decoder.js';
export type {ApeDecoderConfig,ApeDecodedFrame,ApeDecodeStep,ApeSampleFormat} from './ape/decoder.js';
export {AacEncoder,AacEncoderError,AAC_SAMPLE_RATES,LIBAVCODEC_IDENT} from './aacenc/encoder.js';
export type {AacEncoderOptions,AacPacket} from './aacenc/encoder.js';
/** HEVC parameter sets, the hevc parser's NAL walk and picture analysis (no decoder). */
export {HevcParamSets,HevcParserRefusal,hevcComputePoc} from './hevc/ps.js';
export {BitReader as H2645BitReader} from './h2645/bits.js';
export type {HevcPtl,HevcVps,HevcSps,HevcPps,HevcVui,HevcWindow} from './hevc/ps.js';
export {HevcParserCore,HEVC_NAL,hevcPacketSplit,hevcNalReader,extractHevcExtradata,hevcSeiPayloadTypes} from './hevc/parser.js';
export type {HevcNal,HevcParsedPicture,HevcPictType} from './hevc/parser.js';
/** The hevc_mp4toannexb bitstream filter and the raw hevc muxer's check_bitstream decision. */
export {HevcMp4ToAnnexB,HevcBitstreamFilterError,hevcNeedsMp4ToAnnexB} from './bsf/hevc-mp4toannexb.js';
export type {HevcMp4ToAnnexBOptions} from './bsf/hevc-mp4toannexb.js';
export {createTiffDecoder,tiffPlaneRows,tiffProbeScore,TiffBudgetError,TiffDecodeError,TiffUnsupportedError} from './tiff/decoder.js';
export type {TiffCodecContext,TiffDecodeOptions,TiffDecoder,TiffPicture,TiffPixelFormat} from './tiff/decoder.js';
export {encodeTiff,packBitsEncode,tiffEncoderPixelFormats,tiffEncoderSoftware,TiffEncodeError} from './tiff/encoder.js';
export type {TiffCompression,TiffEncodeOptions} from './tiff/encoder.js';
export {TiffLzwDecoder,TiffLzwEncoder,TiffLzwEncodeError} from './tiff/lzw.js';
/** ProRes encoder (prores / prores_aw, Anatoliy) for 10-bit planar 4:2:2/4:4:4(+alpha) frames. */
export {createProresEncoder,ProresError,PRORES_PROFILE_UNKNOWN} from './prores/encoder.js';
export type {ProresEncoder,ProresEncoderOptions,ProresEncoderInfo,ProresEncoderPixelFormat,ProresProfile,ProresCodecTag,ProresErrorCode} from './prores/encoder.js';
export {encodePcmDvdFrame,parsePcmDvdHeader,pcmDvdEncoderGeometry,PcmDvdDecoder,PcmDvdError,PCM_DVD_ENCODER_LAYOUTS,PCM_DVD_ENCODER_SAMPLE_RATES} from './pcm-dvd.js';
export type {PcmDvdDecodeResult,PcmDvdDecodedFrame,PcmDvdEncoderGeometry,PcmDvdStreamParameters} from './pcm-dvd.js';
export {decodePcmBlurayFrame,encodePcmBlurayFrame,parsePcmBlurayHeader,pcmBlurayEncoderGeometry,PcmBlurayError,PCM_BLURAY_ENCODER_LAYOUTS,PCM_BLURAY_ENCODER_SAMPLE_RATES} from './pcm-bluray.js';
export type {PcmBlurayDecodedFrame,PcmBlurayEncoderGeometry,PcmBlurayStreamParameters} from './pcm-bluray.js';
export {deinterleavePcm,interleavePlanarPcm,isPlanarPcmCodec,PcmPlanarError,PLANAR_PCM_PACKED,PLANAR_PCM_SAMPLE_BYTES} from './pcm-planar.js';
export {parseTtaExtradata,decodeTtaFrame,ttaFrameBytes,TtaError} from './tta/decode.js';
export type {TtaDecoderConfig,TtaDecodeOptions,TtaDecodedFrame,TtaSampleFormat} from './tta/decode.js';
export {encodeTtaFrame,ttaEncoderParameters} from './tta/encode.js';
export type {TtaEncoderConfig,TtaEncoderParameters,TtaEncodeOptions} from './tta/encode.js';
export {ttaCrc32,ttaCrcUpdate} from './tta/data.js';
/** Scoped 8-bit HuffYUV/FFVHuff encoder and decoder (huffyuvenc.c/huffyuvdec.c). */
export {createHuffyuvEncoder,createHuffyuvDecoder,HuffyuvError,huffGenLenTable,generateBitsTable,storeTable,readLenTable,huffyuvEncoderFormat,huffyuvEncoderFormats,huffyuvFormatInfo,HUFFYUV_LEFT,HUFFYUV_PLANE,HUFFYUV_MEDIAN} from './huffyuv/index.js';
export type {HuffyuvEncoder,HuffyuvEncoderOptions,HuffyuvDecoder,HuffyuvDecoderOptions,HuffyuvStreamInfo,HuffyuvCodec,HuffyuvPredictor,HuffyuvFormatInfo} from './huffyuv/index.js';
export {encodeV210,createV210Decoder,resolveV210Stride,v210Stride,v210PacketBytes,v210EncoderInitError,V210Error} from './v210.js';
export type {PackedVideoCodecOptions,V210DecoderOptions,V210Decoder} from './v210.js';
export {decodeV210x,v210xDecoderInitError} from './v210x.js';
export type {V210xDecodeOptions} from './v210x.js';
export {decodeR210,encodeR210,r210AlignedWidth,r210PacketBytes} from './r210.js';
export type {R210Codec,R210DecodeOptions} from './r210.js';
/** The still-image codecs targa.c/targaenc.c, sgidec.c/sgienc.c, sunrast.c/sunrastenc.c and pcx.c/pcxenc.c. */
export {ByteReader,ImageCodecBudgetError,ImageCodecDecodeError,ImageCodecUnsupportedError,imageCodecPlaneRows} from './image-codec.js';
export type {ImageCodecContext,ImageCodecDecodeOptions,ImageCodecDecoder,ImageCodecPicture} from './image-codec.js';
export {rleCountPixels,rleEncode} from './image-rle.js';
export {createTargaDecoder,encodeTarga,checkTargaEncoderSize,targaEncoderPixelFormats,targaPacketBytes,TargaEncodeError} from './targa.js';
export type {TargaEncodeOptions} from './targa.js';
export {createSgiDecoder,encodeSgi,checkSgiEncoderSize,sgiEncoderPixelFormats,sgiPacketBytes,SgiEncodeError} from './sgi.js';
export type {SgiEncodeOptions} from './sgi.js';
export {createSunrastDecoder,encodeSunrast,sunrastEncoderPixelFormats,sunrastPacketBytes,SunrastEncodeError} from './sunrast.js';
export type {SunrastEncodeOptions} from './sunrast.js';
export {createPcxDecoder,encodePcx,pcxEncoderPixelFormats,pcxLineBytes,pcxPacketBytes,systematicPaletteEntry,PcxEncodeError} from './pcx.js';
export type {PcxEncodeOptions} from './pcx.js';
/** The DPX image codec (dpx.c, dpxenc.c). */
export {createDpxDecoder,encodeDpx,dpxPacketBytes,dpxDecoderPixelFormats,dpxEncoderPixelFormats,dpxEncoderStoredPixelFormats,dpxEncoderIdent,DPX_HEADER_SIZE,DpxEncodeError} from './dpx.js';
export type {DpxEncodeOptions} from './dpx.js';
export {WmaDecoder,WmaDecodeError,wmaFrameLenBits,wmaTotalGainToBits,wmaSineWindow} from './wma/decoder.js';
export {WmaEncoder,WmaEncodeError} from './wma/encoder.js';
export type {WmaEncoderConfig} from './wma/encoder.js';
export {ForwardMdct as WmaForwardMdct} from './wma/mdct-forward.js';
export type {WmaDecoderConfig,WmaDecodedFrame,WmaDecodeResult} from './wma/decoder.js';
/** DV video decoder (dvdec.c) with the dv_profile.c profiles, the dv.c DIF layout and the 2-4-8 IDCT. */
export {DvVideoDecoder,DvDecodeError,dvRunLevelVlc,DV_PROFILES,DV_PROFILE_BYTES,DV_MAX_FRAME_SIZE,DV_TIMESCALE_AUDIO,DV_TIMESCALE_VIDEO,DV_AUDIO_SOURCE,DV_AUDIO_CONTROL,DV_VIDEO_CONTROL,DV_TIMECODE,dvFrameProfile,dvWorkChunks,dvWorkPoolSize,dvMbXY,dvProfileIsHd,dvProfileIs1080i50,dvProfileIs720p50,simpleIdct248Put,dvIdctPut,dvIdctPermutation,DV_ZIGZAG248_DIRECT,DV_QUANT_SHIFTS,DV_QUANT_OFFSET,DV_VLC_LEN,DV_VLC_RUN,DV_VLC_LEVEL,NB_DV_VLC,DV_IWEIGHT_88,DV_IWEIGHT_248,DV_IWEIGHT_1080_Y,DV_IWEIGHT_1080_C,DV_IWEIGHT_720_Y,DV_IWEIGHT_720_C,DV100_QSTEP} from './dv/index.js';
export type {DvDecoderOptions,DvDecodedFrame,DvProfile,DvPixelFormat,DvRational,DvWorkChunk,DvIdct} from './dv/index.js';
/** DV video encoder (dvenc.c) for the SD 4:2:0 and 4:2:2 profiles. */
export {DvVideoEncoder,DvEncodeError,dvCodecProfile,dvVlcMap,fdct248Islow8,vsadIntra8,DV_WEIGHT_88,DV_WEIGHT_248,DV_ENCODER_PIXEL_FORMATS} from './dv/index.js';
export type {DvEncoderOptions,DvEncoderFrame,DvFdct} from './dv/index.js';
export {simpleIdctRowCondDc} from './mjpeg-idct.js';
