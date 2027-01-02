import type {Rational,Timestamp} from './rational.js';
export {rational,rescale} from './rational.js';
export type {Rational,Timestamp} from './rational.js';
export interface MediaPacket {
  streamIndex: number; data: Uint8Array; pts: bigint | null; dts: bigint | null;
  duration: bigint | null; timeBase: Rational; flags: number;
  /** AVPacket side data in insertion order; absent means none (side_data_elems 0). */
  sideData?: readonly PacketSideData[];
}
/** AVPacketSideData. AV_PKT_DATA_SKIP_SAMPLES ("Skip Samples": le32 skip, le32 discard, u8 reason, u8 discard reason) and
 * AV_PKT_DATA_STRINGS_METADATA ("Strings Metadata": av_packet_pack_dictionary's key NUL value NUL pairs, from the concat demuxer). */
export interface PacketSideData {readonly type:'skip_samples'|'strings_metadata';readonly data:Uint8Array}
export interface VideoFrameData {
  width: number; height: number; pixelFormat: string; planes: Uint8Array[];
  linesizes: number[]; pts: Timestamp | null; metadata: Record<string, unknown>;
}
export interface AudioFrameData {
  sampleRate: number; channels: number; channelLayout: string; sampleFormat: string;
  samples: number; planes: Uint8Array[]; pts: Timestamp | null;
  /** AVFrame.metadata in av_dict order (lavfi.silence_* from silencedetect); absent means none. */
  metadata?: Readonly<Record<string, string>>;
}
/** Compressed audio codecs the PCM output path can feed (frames converted to their s16p / s16 encoder input first); mp2 is
 * AV_CODEC_ID_MP2, written by the mp2 and mp2fixed encoders. */
export type AudioEncoderCodec = 'adpcm_ima_wav' | 'adpcm_ms' | 'adpcm_ima_qt' | 'adpcm_swf' | 'adpcm_yamaha' | 'mp2' | 'pcm_dvd' | 'pcm_bluray';
export type AudioOutputCodec = PcmCodec | AudioEncoderCodec | PlanarPcmCodec;
/** The planar PCM encoders of pcm.c (s16p/s32p/u8p input); each packet holds channel 0's samples, then channel 1's, in the
 * byte representation of the packed codec of the same name. Only the per-packet listing and null muxers carry them here. */
export type PlanarPcmCodec = 'pcm_s8_planar' | 'pcm_s16le_planar' | 'pcm_s16be_planar' | 'pcm_s24le_planar' | 'pcm_s32le_planar';
export type PcmCodec = 'pcm_u8' | 'pcm_s16le' | 'pcm_s24le' | 'pcm_s32le' | 'pcm_f32le' | 'pcm_f64le' | 'pcm_alaw' | 'pcm_mulaw' | 'pcm_s8' | 'pcm_s16be' | 'pcm_s24be' | 'pcm_s32be' | 'pcm_f32be' | 'pcm_f64be' | 'pcm_u16le' | 'pcm_u16be' | 'pcm_u24le' | 'pcm_u24be' | 'pcm_u32le' | 'pcm_u32be';

export {parseTimeDuration,TimeRangeError,TimeSyntaxError} from './duration.js';

/** Finite semantic packet boundaries; cumulative queries must be deterministic. */
export interface AudioPacketSchedule {
  readonly sampleCount:bigint;
  readonly packetCount:bigint;
  samplesForPackets(packets:bigint):bigint;
}
export {pixelLayout,PixelLayoutError} from './pixel-layout.js';
export type {VideoPixelFormat,PixelPlaneLayout,PixelLayout} from './pixel-layout.js';
export {highDepthPixelLayout,isHighDepthPixelFormat} from './high-depth-pixel-layout.js';
export type {HighDepthPixelFormat,HighDepthPixelLayout} from './high-depth-pixel-layout.js';
export {videoFrameRate,parseVideoFrameRate,VideoRateError} from './video-rate.js';

export {parseVideoSize,VideoSizeError} from './video-size.js';

export {compileExpression,evaluateExpression} from './expression/index.js';
export {hexFloatLiteral} from './expression/hex-float.js';
export type {CompiledExpression,ExpressionLibm,ExpressionNumericProfile,ExpressionOptions,ExpressionPrint} from './expression/index.js';

export {createThreadFrameQueue} from './thread-frame-queue.js';
export type {ThreadFrameLease,ThreadFrameQueueOptions,ThreadFrameQueueResult} from './thread-frame-queue.js';
export {reduceBoundedRational} from './bounded-rational.js';
export type {ReducedRational} from './bounded-rational.js';
export {numberToBoundedRational} from './number-rational.js';
export {Lfg} from './lfg.js';

export {snapshotFrameMetadata} from './frame-metadata.js';
export {formatPrint} from './expression/format-print.js';
export {formatFixed,timestampString} from './timestamp.js';

export {scaleSampleAspectRatio} from './video-aspect.js';

export {videoStoragePixelFormat} from './video-storage-format.js';

export {defaultChannelLayout} from './channel-layout.js';
export type {DefaultChannelLayout} from './channel-layout.js';

export {channelLayoutName,channelIdFromName,channelLayoutMask,channelNameOf,describedChannelLayoutMask} from './channel-layout-name.js';
export {parseChannelLayout,ChannelLayoutUnsupportedError} from './channel-layout-parse.js';
export type {ParsedChannelLayout} from './channel-layout-parse.js';

export {videoPixelFormatNames,resolveVideoPixelFormatName} from './pixel-format-name.js';

export {clipPacketSections as clipAudioPacketSections,packetSectionSamplesForFrames as audioPacketSectionSamplesForFrames} from './audio-packet-sections.js';
export type {AudioPacketSection} from './audio-packet-sections.js';

export {rescaleRounding,rescaleQRounding,AV_ROUND_ZERO,AV_ROUND_INF,AV_ROUND_DOWN,AV_ROUND_UP,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from './mathematics.js';

export {colorNameTable,colorNameLookup} from './color-table.js';
export {cSscanf,cStrto,cStrtol,cAtoi,cIsSpace,cString,toInt32,toUint32} from './c-scan.js';
export type {CScanResult,CScanValue} from './c-scan.js';
