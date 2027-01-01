// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe fields of scoped MP4/MOV inputs, adapted from FFmpeg 9.0.2
// libavformat/mov.c (mov_probe; mov_read_ftyp/mvhd/mdhd/hdlr/tkhd/stts and
// mov_parse_stsd_video/audio metadata; mov_read_trak's sample aspect ratio and
// constant-stts r_frame_rate; mov_build_index's stream-size bit rate;
// mov_read_header's avg_frame_rate; mov_estimate_video_delay; the edit-list
// start, duration and initial padding), libavformat/isom.c
// ff_mp4_read_dec_config_descr, libavcodec/mpeg4audio.c
// ff_mpeg4audio_get_config_gb, the H.264 decoder state find_stream_info
// copies back (h264_ps.c SPS/VUI fields, h264_slice.c has_b_frames,
// ff_h264_get_profile, the exported is_avc/nal_length_size options),
// libavcodec/codec_par.c ff_make_codec_str, libavutil/dict.c timestamps
// (ff_dict_set_timestamp) and libavformat/demux.c estimate_timings; see
// NOTICE-FFPROBE.
import { channelLayoutName, reduceBoundedRational } from '@edge-ffmpeg/avutil';
import type { ReadHandle } from '@edge-ffmpeg/core';
import { aacConfiguration, Mp4Error, mp4AudioDecoderConfig, openMp4 } from '@edge-ffmpeg/containers';
import type { Mp4Input, Mp4TrackInfo } from '@edge-ffmpeg/containers';
import { readMp4AvcDescription } from '../mp4-avc.js';
import { estimateMp4H264Delay } from '../mp4-video-delay.js';
import { h264Profile, parseH264Sps } from '../mpegts-input-parse.js';
import type { H264Sps } from '../mpegts-input-parse.js';
import { audioCodecs } from './codecs.js';
import { Dict } from './dict.js';
import { ProbeInvalidData } from './io.js';
import type { ProbeReader } from './io.js';
import { CHROMA_LOCATIONS, H264_LONG_NAME, H264_PROFILES, MPEG_AUDIO_LONG_NAMES, MPEG_AUDIO_MIME } from './mpegts.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE } from './show.js';
import type { ProbeRational, ProbeStream } from './show.js';
import { estimateTimings } from './timing.js';
import type { FormatTiming, StreamTiming } from './timing.js';
import type { ProbedFile } from './wav.js';

const MOV_DEMUXER = 'mov,mp4,m4a,3gp,3g2,mj2';
const refuse = (message: string): never => { throw new FFprobeRefusal(message); };
const tag = (text: string): number => (text.charCodeAt(0) | (text.charCodeAt(1) << 8) | (text.charCodeAt(2) << 16) | (text.charCodeAt(3) << 24)) >>> 0;
const rb32 = (bytes: Uint8Array, at: number): number => ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
const byteString = (bytes: Uint8Array): string => { let text = ''; for (const byte of bytes) text += String.fromCharCode(byte); return text; };
/** Bytes up to the first NUL: what av_dict_set copies from a C string. */
const cString = (bytes: Uint8Array): string => { const end = bytes.indexOf(0); return byteString(end < 0 ? bytes : bytes.subarray(0, end)); };
const hex2 = (value: number): string => value.toString(16).padStart(2, '0');
const narrow = (q: { readonly num: bigint; readonly den: bigint }): ProbeRational => ({ num: Number(q.num), den: Number(q.den) });

/**
 * mov_probe over the probe buffer: AVPROBE_SCORE_MAX for ftyp/moov/mdat/pnot/udta boxes, less for the
 * weaker tags, and 5 for a MOV-packed MPEG-PS (an 'hdlr' .... 'mhlr' 'MPEG' atom after the last moov).
 */
export function movProbeScore(buffer: Uint8Array): number {
  let score = 0, offset = 0, moovOffset = -1;
  while (offset + 8 <= buffer.length) {
    let size = rb32(buffer, offset), minimum = 8;
    if (size === 1 && offset + 16 <= buffer.length) {
      const wide = (BigInt(rb32(buffer, offset + 8)) << 32n) | BigInt(rb32(buffer, offset + 12));
      size = wide > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(wide);
      minimum = 16;
    } else if (size === 0) size = buffer.length - offset;
    if (size < minimum) { offset += 4; continue; }
    const type = String.fromCharCode(...buffer.subarray(offset + 4, offset + 8));
    if (type === 'moov') moovOffset = offset + 4;
    if (['moov', 'mdat', 'pnot', 'udta', 'ftyp'].includes(type)) {
      const brand = offset + 12 <= buffer.length ? String.fromCharCode(...buffer.subarray(offset + 8, offset + 12)) : '';
      score = type === 'ftyp' && ['jp2 ', 'jpx ', 'jxl '].includes(brand) ? Math.max(score, 5) : 100;
    } else if (['ediw', 'wide', 'free', 'junk', 'pict'].includes(type)) score = Math.max(score, 95);
    else if (type === '\x82\x82\x7f\x7d') score = Math.max(score, 45);
    else if (['skip', 'uuid', 'prfl'].includes(type)) score = Math.max(score, 50);
    offset += size;
  }
  if (score > 50 && moovOffset !== -1) {
    // moov atom in the header: make sure this is not a MOV-packed MPEG-PS.
    for (let at = moovOffset; at < buffer.length - 16; at += 2) {
      if (rb32(buffer, at) === 0x68646c72 && rb32(buffer, at + 8) === 0x6d686c72 && rb32(buffer, at + 12) === 0x4d504547) return 5; // 'hdlr', 'mhlr', 'MPEG'
    }
  }
  return score;
}

/** ff_dict_set_timestamp of mov_metadata_creation_time's value (seconds since 1904). */
export function creationTime(seconds1904: bigint, version1: boolean): string | null {
  let time = seconds1904;
  if (!version1 && time > 0n && time < 2082844800n) time += 2082844800n; // the "before 1970" unix-time fallback
  if (version1 && time >= 1n << 63n) return null;
  if (!time) return null;
  time -= 2082844800n;
  if (time < 0n || time > 253402300799n) refuse('MP4 creation times outside 1970-9999 are not supported by the ffprobe port');
  return new Date(Number(time) * 1000).toISOString().replace(/\.\d{3}Z$/, '.000000Z');
}

/** creationTime for an mvhd/mdhd value whose box version the demuxer does not report: values before 1970 depend on it (the version-0 unix-time fallback). */
function boxCreationTime(seconds1904: bigint): string | null {
  if (seconds1904 > 0n && seconds1904 < 2082844800n) refuse('MP4 creation times before 1970 are not supported by the ffprobe port');
  return creationTime(seconds1904, seconds1904 > 0xffffffffn);
}

interface AudioSpecificConfig { readonly objectType: number; readonly sampleRate: number; readonly channelConfig: number; readonly sbr: number }
/** ff_mpeg4audio_get_config_gb with sync_extension = 1 (the fields codecpar takes from the ASC). */
export function audioSpecificConfig(bytes: Uint8Array): AudioSpecificConfig {
  let bit = 0;
  const left = (): number => bytes.length * 8 - bit;
  const read = (count: number): number => { let value = 0; for (let i = 0; i < count; i++, bit++) value = value * 2 + (bit < bytes.length * 8 ? (bytes[bit >> 3]! >> (7 - (bit & 7))) & 1 : 0); return value; };
  const objectType = (): number => { const type = read(5); return type === 31 ? 32 + read(6) : type; };
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const sampleRate = (): number => { const index = read(4); return index === 15 ? read(24) : rates[index] ?? 0; };
  const type = objectType(), rate = sampleRate(), channelConfig = read(4);
  if (type === 5 || type === 29) refuse('HE-AAC (explicit SBR/PS signalling) is not supported by the ffprobe port');
  let sbr = -1;
  while (left() > 15) {
    if ((read(11) === 0x2b7)) {
      const extension = objectType();
      if (extension === 5) { sbr = read(1); if (sbr === 1) refuse('HE-AAC (backward-compatible SBR signalling) is not supported by the ffprobe port'); }
      if (left() > 11 && read(11) === 0x548) refuse('Parametric stereo signalling is not supported by the ffprobe port');
      break;
    }
    bit -= 10;
  }
  return { objectType: type, sampleRate: rate, channelConfig, sbr };
}

/** The AAC decoder's output layouts for channel configurations 1 and 2 (ff_aac_channel_layout). */
const AAC_LAYOUTS: Readonly<Record<number, string>> = { 1: 'mono', 2: 'stereo' };

/** MOV/QuickTime PCM sample entry tags ff_codec_movaudio_tags maps to a PCM codec (version-0 entries). */
const PCM_TAGS: Readonly<Record<string, string>> = { sowt: 'pcm_s16le', twos: 'pcm_s16be', 'raw ': 'pcm_u8', in24: 'pcm_s24be', in32: 'pcm_s32be', fl32: 'pcm_f32be', fl64: 'pcm_f64be', ulaw: 'pcm_mulaw', alaw: 'pcm_alaw' };

function streamTags(track: Mp4TrackInfo, isom: boolean): Dict | null {
  const tags = new Dict();
  const set = (key: string, value: string): void => tags.set(key, value);
  if (track.creationTime) { const value = boxCreationTime(track.creationTime); if (value) set('creation_time', value); }
  if (track.language !== undefined) set('language', track.language);
  const name = track.probe!.handlerNameBytes;
  if (name.length && name[0]) {
    const off = !isom && name[0] === name.length - 1 ? 1 : 0;
    const value = cString(name.subarray(off));
    if (tags.get('handler_name') === null) set('handler_name', value);
  }
  if (!isom) set('vendor_id', vendorId(track.sampleEntry));
  if (track.type === 'video' && track.compressorName) set('encoder', cString(track.compressorName));
  return tags.count ? tags : null;
}

/** av_fourcc2str of the sample description vendor field (stsd entry bytes 20..23, read little-endian). */
function vendorId(entry: Uint8Array): string {
  let result = '';
  for (let i = 0; i < 4; i++) {
    const c = entry[20 + i]!;
    const printable = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2e || c === 0x20 || c === 0x2d || c === 0x5f;
    result += printable ? String.fromCharCode(c) : `[${c}]`;
  }
  return result;
}

/** mov_build_index: stream_size * 8 * time_scale / st->duration in uint64 arithmetic, before any edit list. */
export function streamBitRate(track: Mp4TrackInfo): bigint {
  const probe = track.probe!;
  if (probe.indexDuration === null) refuse('MP4 tracks whose mdhd duration is the unknown (all-ones) value are not supported by the ffprobe port');
  const duration = probe.indexDuration!;
  if (duration <= 0n) return 0n;
  const product = probe.dataSize * 8n * track.timeBase.den;
  if (product >= 1n << 64n) refuse('MP4 bit rates that overflow the 64-bit computation are not supported by the ffprobe port');
  return product / duration;
}

function videoStream(source: Mp4Input, track: Mp4TrackInfo, isom: boolean): ProbeStream {
  if (track.codecTag !== 'avc1' && track.codecTag !== 'avc3') refuse(`MP4 video sample entry '${track.codecTag}' is not supported by the ffprobe port (only H.264 avc1/avc3)`);
  let description: ReturnType<typeof readMp4AvcDescription>;
  try { description = readMp4AvcDescription(track, 1 << 20, 64); }
  catch (error) { return refuse(`MP4 H.264 sample entry is not supported by the ffprobe port: ${error instanceof Error ? error.message : String(error)}`); }
  const avcC = description.configuration;
  if (avcC.length < 7 || avcC[0] !== 1) refuse('MP4 H.264 without a version-1 avcC configuration is not supported by the ffprobe port');
  const nalLengthSize = (avcC[4]! & 3) + 1, spsCount = avcC[5]! & 31;
  if (spsCount < 1 || avcC.length < 8) refuse('MP4 H.264 without an SPS in avcC is not supported by the ffprobe port');
  const spsLength = (avcC[6]! << 8) | avcC[7]!;
  if (8 + spsLength > avcC.length) refuse('Truncated avcC SPS is not supported by the ffprobe port');
  let sps: H264Sps;
  try { sps = parseH264Sps(avcC.subarray(8, 8 + spsLength)); }
  catch (error) { return refuse(`MP4 H.264 SPS is not supported by the ffprobe port: ${error instanceof Error ? error.message : String(error)}`); }
  const profile = H264_PROFILES[h264Profile(sps)];
  if (profile === undefined) refuse(`ffprobe H.264 profile ${sps.profileIdc} is not implemented`);
  if (sps.chromaFormatIdc !== 1 || sps.bitDepth !== 8) refuse('ffprobe fields of H.264 streams other than 8-bit 4:2:0 are not implemented');
  if (!sps.frameMbsOnly) refuse('ffprobe fields of interlaced (field-coded) H.264 streams are not implemented');
  if (sps.colourDescription) refuse('ffprobe fields of H.264 streams with a VUI colour description are not implemented');
  // Without bitstream_restriction_flag the decoder's POC reorder heuristic (h264_select_output_frame) can raise has_b_frames while find_stream_info decodes.
  if (!sps.bitstreamRestriction) refuse('ffprobe has_b_frames of H.264 streams without VUI bitstream restriction (decoder POC heuristics) is not implemented');
  const probe = track.probe!;
  if (probe.matrix.some((value, i) => value !== [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824][i])) refuse('MP4 tracks with a non-identity display matrix (displaymatrix side data) are not supported by the ffprobe port');
  const width = sps.mbWidth * 16 - sps.crop.left - sps.crop.right, height = sps.mbHeight * 16 - sps.crop.top - sps.crop.bottom;
  // mov_read_trak: pasp spacing, else the tkhd display size against the sample entry size; av_guess_sample_aspect_ratio then prefers it over the VUI value.
  let streamSar: ProbeRational | null = description.sampleAspectRatio ? narrow(description.sampleAspectRatio) : null;
  if (!streamSar && probe.displayWidth && probe.displayHeight && (track.width !== probe.displayWidth || track.height !== probe.displayHeight))
    streamSar = narrow(reduceBoundedRational(BigInt(track.height) * BigInt(probe.displayWidth), BigInt(track.width) * BigInt(probe.displayHeight)));
  if (streamSar && !(streamSar.num > 0 && streamSar.den > 0)) streamSar = null;
  const vui = sps.sar.num && sps.sar.den ? narrow(reduceBoundedRational(BigInt(sps.sar.num), BigInt(sps.sar.den))) : null;
  const sampleAspectRatio = streamSar ?? (vui && vui.num > 0 && vui.den > 0 ? vui : null);
  const delay = track.hasCompositionOffsets ? estimateMp4H264Delay(source.interleavedPacketHeaders(), track.index, Number.MAX_SAFE_INTEGER) : 0;
  const hasBFrames = Math.max(delay, sps.numReorderFrames);
  if (probe.constantDuration === null) refuse('MP4 video with a variable stts (r_frame_rate from ff_rfps_calculate) is not supported by the ffprobe port');
  if (!track.sttsDuration || !track.sampleCount) refuse('MP4 video without timed samples is not supported by the ffprobe port');
  const scale = track.timeBase.den;
  const full = sps.videoSignalType && sps.fullRange;
  return {
    index: track.index, codecName: 'h264', codecLongName: H264_LONG_NAME, profile: profile!, codecType: 'video', codecTag: tag(track.codecTag),
    mimeCodecString: `avc1.${hex2(avcC[1]!)}${hex2(avcC[2]!)}${hex2(avcC[3]!)}`,
    video: {
      width, height, codedWidth: width, codedHeight: height, hasBFrames, sampleAspectRatio, pixelFormat: full ? 'yuvj420p' : 'yuv420p', level: sps.levelIdc,
      colorRange: sps.videoSignalType ? (sps.fullRange ? 'pc' : 'tv') : null, colorSpace: null, colorTransfer: null, colorPrimaries: null,
      chromaLocation: CHROMA_LOCATIONS[sps.chromaLocation] ?? null, fieldOrder: 'progressive',
    },
    privateFields: [['is_avc', 'true'], ['nal_length_size', String(nalLengthSize)]], id: track.id,
    rFrameRate: narrow(reduceBoundedRational(scale, BigInt(probe.constantDuration!))),
    avgFrameRate: narrow(reduceBoundedRational(scale * track.sampleCount, track.sttsDuration!)),
    timeBase: { num: 1, den: Number(scale) }, startTime: track.startTime ?? AV_NOPTS_VALUE, duration: track.duration, bitRate: streamBitRate(track),
    bitsPerRawSample: 8, nbFrames: track.sampleCount, extradataSize: avcC.length, disposition: track.defaultDisposition ? 1 : 0, tags: streamTags(track, isom),
  };
}

function audioStream(track: Mp4TrackInfo, isom: boolean): ProbeStream {
  const scale = track.timeBase.den;
  const common = {
    index: track.index, codecType: 'audio' as const, codecTag: tag(track.codecTag), id: track.id, rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 },
    timeBase: { num: 1, den: Number(scale) }, startTime: track.startTime ?? AV_NOPTS_VALUE, duration: track.duration, nbFrames: track.sampleCount,
    disposition: track.defaultDisposition ? 1 : 0, tags: streamTags(track, isom),
  };
  if (track.codecTag === 'mp4a') {
    let config: ReturnType<typeof mp4AudioDecoderConfig>;
    try { config = mp4AudioDecoderConfig(track.sampleEntry); }
    catch (error) { return refuse(`MP4 audio sample entry is not supported by the ffprobe port: ${error instanceof Error ? error.message : String(error)}`); }
    if (config.kind !== 'config') return refuse('mp4a sample entries without a DecoderConfigDescriptor are not supported by the ffprobe port');
    if (config.objectTypeIndication === 0x6b || config.objectTypeIndication === 0x69) {
      const codec = 'mp3';
      if (config.objectTypeIndication === 0x69) refuse('MPEG-2 audio (object type 0x69) in MP4 is not supported by the ffprobe port');
      const channels = track.containerChannels ?? 0;
      if (channels !== 1 && channels !== 2) refuse('MP3 in MP4 with other than one or two channels is not supported by the ffprobe port');
      return {
        ...common, codecName: codec, codecLongName: MPEG_AUDIO_LONG_NAMES[codec], profile: null, mimeCodecString: MPEG_AUDIO_MIME[codec],
        audio: { sampleFormat: 'fltp', sampleRate: track.sampleRate!, channels, channelLayout: channels === 1 ? 'mono' : 'stereo', bitsPerSample: 0, initialPadding: Number(track.initialPadding ?? 0n) },
        bitRate: streamBitRate(track), bitsPerRawSample: 0, extradataSize: 0,
      };
    }
    if (config.objectTypeIndication !== 0x40) refuse(`MP4 audio object type 0x${config.objectTypeIndication.toString(16)} is not supported by the ffprobe port`);
    const extradata = config.decoderSpecificInfo;
    if (!extradata || !extradata.length) return refuse('AAC in MP4 without an AudioSpecificConfig is not supported by the ffprobe port');
    const asc = audioSpecificConfig(extradata);
    if (asc.objectType !== 2) refuse(`AAC audio object type ${asc.objectType} is not supported by the ffprobe port (only AAC-LC)`);
    const layout = AAC_LAYOUTS[asc.channelConfig];
    if (layout === undefined) refuse(`AAC channel configuration ${asc.channelConfig} is not supported by the ffprobe port`);
    if (!asc.sampleRate) refuse('AAC with an invalid sampling frequency index is not supported by the ffprobe port');
    return {
      ...common, codecName: 'aac', codecLongName: 'AAC (Advanced Audio Coding)', profile: 'LC', mimeCodecString: 'mp4a.40.2',
      audio: { sampleFormat: 'fltp', sampleRate: asc.sampleRate, channels: asc.channelConfig, channelLayout: layout!, bitsPerSample: 0, initialPadding: Number(track.initialPadding ?? 0n) },
      bitRate: streamBitRate(track), bitsPerRawSample: 0, extradataSize: extradata.length,
    };
  }
  let pcm = PCM_TAGS[track.codecTag];
  // mov_parse_stsd_audio: bits_per_coded_sample (the entry's sample size) retargets the 8/16-bit PCM tags.
  const sampleSize = (track.sampleEntry[26]! << 8) | track.sampleEntry[27]!;
  if ((pcm === 'pcm_s8' || pcm === 'pcm_u8') && sampleSize === 16) pcm = 'pcm_s16be';
  else if (pcm === 'pcm_s16le' || pcm === 'pcm_s16be') {
    const big = pcm === 'pcm_s16be';
    if (sampleSize === 8) pcm = 'pcm_s8';
    else if (sampleSize === 24) pcm = big ? 'pcm_s24be' : 'pcm_s24le';
    else if (sampleSize === 32) pcm = big ? 'pcm_s32be' : 'pcm_s32le';
  }
  if (pcm === undefined) return refuse(`MP4 audio sample entry '${track.codecTag}' is not supported by the ffprobe port`);
  const codec = audioCodecs.get(pcm)!, channels = track.containerChannels ?? 0;
  if (channels < 1 || channels > 2) refuse('MOV PCM with other than one or two channels is not supported by the ffprobe port');
  return {
    ...common, codecName: codec.name, codecLongName: codec.longName, profile: null, mimeCodecString: null,
    audio: { sampleFormat: codec.sampleFormat, sampleRate: track.sampleRate!, channels, channelLayout: channelLayoutName(channels === 1 ? 0x4n : 0x3n), bitsPerSample: codec.bitsPerSample, initialPadding: 0 },
    bitRate: streamBitRate(track), bitsPerRawSample: codec.bitsPerRawSample, extradataSize: 0,
  };
}

export function mp4ProbedFile(source: Mp4Input, size: bigint, probeScore: number): ProbedFile {
  const info = source.info, metadata = info.metadata;
  if (!info.tracks.length) refuse('MP4 files without video or audio tracks are not supported by the ffprobe port');
  if (metadata && metadata.userData !== 'none' && !metadata.encoder) refuse('MP4 user data other than a single encoder (©too) item is not supported by the ffprobe port');
  const ftyp = metadata?.ftyp, isom = ftyp !== undefined && byteString(ftyp.majorBrand) !== 'qt  ';
  const streams: ProbeStream[] = [];
  for (const track of info.tracks) {
    if (track.userData) refuse('MP4 track user data (udta/meta) is not supported by the ffprobe port');
    if (!track.probe) refuse('MP4 track index facts are unavailable');
    streams.push(track.type === 'video' ? videoStream(source, track, isom) : audioStream(track, isom));
  }
  const tags = new Dict();
  if (ftyp) {
    tags.set('major_brand', cString(ftyp.majorBrand));
    tags.set('minor_version', String(ftyp.minorVersion));
    tags.set('compatible_brands', cString(ftyp.compatibleBrands));
  }
  if (metadata?.creationTime) { const value = boxCreationTime(metadata.creationTime); if (value) tags.set('creation_time', value); }
  if (metadata?.encoder) tags.set('encoder', cString(metadata.encoder));
  // mov_read_mvhd stores the movie duration only in MOVContext.duration, which nothing reads, and
  // mov_read_header leaves fc->duration at AV_NOPTS_VALUE: update_stream_timings derives it from the
  // stream extents (max of the stream durations and end_time - start_time), not from mvhd.
  const timing: FormatTiming = { startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n };
  const timings: StreamTiming[] = streams.map(stream => ({ timeBase: stream.timeBase, startTime: stream.startTime, duration: stream.duration, bitRate: stream.bitRate }));
  estimateTimings(timings, timing, size, 0n);
  streams.forEach((stream, index) => { const value = timings[index]!; Object.assign(stream, { startTime: value.startTime, duration: value.duration }); });
  return {
    streams,
    format: { nbStreams: streams.length, formatName: MOV_DEMUXER, formatLongName: 'QuickTime / MOV', startTime: timing.startTime, duration: timing.duration, size, bitRate: timing.bitRate, probeScore, tags: tags.count ? tags : null },
  };
}

/**
 * The mp4a reader openMp4 uses for audio edit lists: AAC-LC from the ASC, and MPEG-1/2 Layer III
 * (object type 0x6B) with its fixed frame size, whose mov_fix_index edit handling is codec-agnostic.
 */
function mp4aConfiguration(entry: Uint8Array): ReturnType<typeof aacConfiguration> {
  let config: ReturnType<typeof mp4AudioDecoderConfig>;
  try { config = mp4AudioDecoderConfig(entry); } catch { return aacConfiguration(entry); }
  if (config.kind === 'config' && config.objectTypeIndication === 0x6b) {
    const sampleRate = rb32(entry, 32) / 65536, channels = (entry[24]! << 8) | entry[25]!;
    if (!Number.isInteger(sampleRate) || !sampleRate || !channels) return undefined;
    return { frameSamples: sampleRate >= 32000 ? 1152 : 576, channels, sampleRate };
  }
  return aacConfiguration(entry);
}

export async function probeMp4(reader: ProbeReader, probeScore: number): Promise<ProbedFile> {
  const handle: ReadHandle = { size: reader.size, readAt: (offset, length) => reader.read(offset, length) };
  let source: Mp4Input;
  try {
    source = await openMp4(handle, {
      aacConfiguration: mp4aConfiguration, maxReadBytes: reader.maxReadBytes, maxMoovBytes: 64 << 20, maxIndexBytes: 256 << 20, maxPacketBytes: 1 << 30, maxSamples: 1 << 22, maxTracks: 64, maxBoxes: 1 << 22, maxDepth: 32,
      ...(reader.signal ? { signal: reader.signal } : {}),
    });
  } catch (error) {
    if (error instanceof Mp4Error) {
      if (error.message === 'Missing MP4 moov') throw new ProbeInvalidData('moov atom not found', MOV_DEMUXER);
      throw new FFprobeRefusal(`MP4/MOV input is not supported by the ffprobe port: ${error.message}`);
    }
    throw error;
  }
  return mp4ProbedFile(source, reader.size, probeScore);
}
