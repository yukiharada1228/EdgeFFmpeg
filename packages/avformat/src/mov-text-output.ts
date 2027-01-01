// SPDX-License-Identifier: LGPL-2.1-or-later
// mov_text (3GPP timed text) streams in the MOV family for the pinned FFmpeg 9.0.2 CLI
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): the encoded subtitle track written through libavformat/movenc.c
// (mov_write_subtitle_tag with the tx3g/text entry, the sbtl/text handler, nmhd/gmhd, the subtitle end samples of
// mov_write_packet and mov_write_trailer) and the tx3g/text tracks of an MP4/MOV input read through libavformat/mov.c
// (mov_parse_stsd_subtitle's extradata, update_stream_timings' text start time). See ../NOTICE-MOV-TEXT.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext, ReadHandle} from '@edge-ffmpeg/core';
import type {Rational} from '@edge-ffmpeg/avutil';
import {applyMovTextSamples, movTextPackets, muxMovVariant, Mp4Error, stringBytes} from '@edge-ffmpeg/containers';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import type {MovVariantStream, MovWriterMode, Mp4Input, Mp4MuxTrack, Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {openMp4Input} from './open-mp4-input.js';
import {openOutputGroup, OutputGroupError} from './output-group.js';

const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };

/** The MOV-family writer modes this path produces mov_text tracks in (3gp, 3g2 and psp are refused). */
export type MovTextMode = 'mp4' | 'mov' | 'ipod';

/** One muxer input packet of the encoded mov_text stream, after mux_fixup_ts (stream time base 1/1000000), possibly empty. */
export interface MovTextMuxPacket { readonly data: Uint8Array; readonly dts: bigint; readonly duration: bigint }

/** Stream parameters of the encoded mov_text track. */
export interface MovTextStreamSettings {
  readonly extradata: Uint8Array;
  /** The stream's "language" metadata (absent: "und"). */
  readonly language?: string;
  /** AVCodecParameters width/height: the encoder context's, copied from the input stream. */
  readonly width: number; readonly height: number;
}

/**
 * Writes one encoded mov_text stream into an mp4/mov/ipod output: the planned samples (positions from 44), movenc's end
 * samples, the moov (tx3g in MP4/iPod, QuickTime 'text' in MOV), in one output transaction.
 */
export async function writeMovTextOutput(context: BackendContext, url: string, overwrite: boolean, mode: MovTextMode, bitexact: boolean,
  settings: MovTextStreamSettings, packets: readonly MovTextMuxPacket[], report: (message: string) => void): Promise<readonly string[]> {
  const timeBase: Rational = {num: 1n, den: 1000000n};
  // check_pkt: a duration outside 0..INT_MAX fails the packet with AVERROR(EINVAL), which ends ffmpeg with that status.
  for (const pkt of packets) if (pkt.duration < 0n || pkt.duration > 0x7fffffffn) {
    report(`Application provided duration: ${pkt.duration} in stream 0 is invalid`);
    throw new ExecutionError('invalid-arguments', 'Error muxing a packet', {exitCode: 234});
  }
  // Zero-size packets (events the encoder turns into nothing) pass check_pkt, then the muxer discards them.
  packets = packets.filter(pkt => pkt.data.length > 0);
  let position = 44n;
  const samples = packets.map(pkt => { const sample = {size: pkt.data.length, position, pts: pkt.dts, dts: pkt.dts, duration: Number(pkt.duration), flags: 1}; position += BigInt(pkt.data.length); return sample; });
  const tag = mode === 'mov' ? 'text' : 'tx3g';
  const info: Mp4TrackInfo = {index: 0, id: 1, type: 'subtitle', codecTag: tag, width: settings.width, height: settings.height, timeBase, duration: 0n,
    sampleCount: BigInt(samples.length), defaultDisposition: false, ...(settings.language !== undefined ? {language: settings.language} : {}), sampleEntry: new Uint8Array([0, 0, 0, 8, ...stringBytes(tag)])};
  const plan: Mp4MuxTrack[] = [{info, samples}];
  let layout;
  try { layout = applyMovTextSamples(plan, [true]); } catch (error) { if (error instanceof Mp4Error) unsupported(error.message); throw error; }
  const stream: MovVariantStream = {codec: 'mov_text', tag, extradata: settings.extradata, bitRate: 0n, width: settings.width, height: settings.height, compressorName: new Uint8Array(0),
    ...(settings.language !== undefined ? {language: settings.language} : {})};
  async function* source(): AsyncGenerator<MediaPacket> {
    for (const pkt of packets) { context.signal.throwIfAborted(); yield {streamIndex: 0, data: pkt.data, pts: pkt.dts, dts: pkt.dts, duration: pkt.duration, timeBase, flags: 1}; }
  }
  const maxWriteBytes = Math.max(1, Math.min(65536, context.budget.maxBufferBytes));
  const maxMetadataBytes = Math.max(65536, Math.min(0x7fffffff, Math.floor(context.budget.maxResidentBytes / 4)));
  const maxPacketBytes = Math.max(2, ...packets.map(pkt => pkt.data.length));
  const group = await openOutputGroup(context.filesystem, [url], overwrite, context.signal);
  try {
    await muxMovVariant(group.writers[0]!, layout.plan, [stream], movTextPackets(layout, source()), {mode: mode as MovWriterMode, bitexact, maxMetadataBytes, maxPacketBytes, maxWriteBytes, signal: context.signal});
    await group.commit();
    return [url];
  } catch (error) {
    if (error instanceof OutputGroupError) throw error;
    try { await group.abort(error); } catch (cleanup) { throw new OutputGroupError('MOV-family subtitle output cleanup failed', group.effects(), error, [cleanup]); }
    if (error instanceof Mp4Error) throw new ExecutionError(error.code === 'resource-budget' ? 'resource-budget' : error.code === 'unsupported' ? 'unsupported-command' : 'invalid-data', error.message);
    throw error;
  }
}

/** One mov_text track of an MP4/MOV input, as the subtitle route reads it. */
export interface Mp4SubtitleSource {
  readonly info: Mp4TrackInfo;
  /** AVCodecParameters.extradata: the sample entry after its 16-byte header (mov_read_glbl). */
  readonly extradata: string;
  /** The input's start time in AV_TIME_BASE units (update_stream_timings), 0 when unset. */
  readonly startTimeUs: bigint;
  /** Stream index and type of every input stream, for the stream specifiers of -map and -c. */
  readonly streams: readonly {readonly index: number; readonly type: 'video' | 'audio' | 'subtitle'}[];
  readonly input: Mp4Input;
}

/** Opens an MP4/MOV input with its timed text tracks exposed. */
export async function openMp4Subtitles(context: BackendContext, handle: ReadHandle): Promise<Mp4Input> {
  const maxIndexBytes = Math.max(1024, Math.floor(context.budget.maxResidentBytes / 8)), maxSamples = Math.max(1, Math.min(1048576, Math.floor(maxIndexBytes / 128)));
  try {
    return await openMp4Input(handle, {maxReadBytes: context.budget.maxBufferBytes, maxMoovBytes: maxIndexBytes, maxIndexBytes, maxPacketBytes: context.budget.maxBufferBytes, maxSamples,
      maxTracks: 64, maxBoxes: Math.max(64, maxSamples * 8), maxDepth: 32, signal: context.signal, subtitles: true});
  } catch (error) {
    if (error instanceof Mp4Error) throw new ExecutionError(error.code === 'resource-budget' ? 'resource-budget' : error.code === 'unsupported' ? 'unsupported-command' : 'invalid-data', `MP4 subtitle input: ${error.message}`);
    throw error;
  }
}
