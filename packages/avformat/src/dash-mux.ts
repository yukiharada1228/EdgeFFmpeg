// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of the pinned libavformat/dashenc.c (static VOD manifests: window_size 0, no streaming/ldash/lhls, mp4
// segments, one AdaptationSet per stream) and libavformat/dash.c ff_dash_fill_tmpl_params. See ../NOTICE-DASH.
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {DashMovWriter,dashStyp} from '@edge-ffmpeg/containers';
import type {DashMovPacket,MovFragmentPiece} from '@edge-ffmpeg/containers';

export class DashMuxError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

/** The dash muxer AVOptions that shape a static VOD manifest (after parsing). */
export interface DashOptions {
  /** seg_duration in microseconds (AV_OPT_TYPE_DURATION, default 5 s). */
  readonly segDuration: bigint;
  readonly useTemplate: boolean;
  readonly useTimeline: boolean;
  readonly singleFile: boolean;
  readonly singleFileName?: string;
  readonly initSegName: string;
  readonly mediaSegName: string;
}

/** What the manifest needs from one output stream (the stream-copied AVCodecParameters/AVStream fields). */
export interface DashStream {
  readonly type: 'video' | 'audio';
  /** The stream time base denominator (numerator 1): the mp4 track clock. */
  readonly den: bigint;
  /** AVCodecParameters.bit_rate (int64; dashenc.c stores it in an int). */
  readonly bitRate: bigint;
  /** ff_make_codec_str. */
  readonly codecs: string;
  readonly width: number;
  readonly height: number;
  /** AVStream.sample_aspect_ratio (0/1 when unset). */
  readonly sampleAspectRatio: {readonly num: number; readonly den: number};
  /** AVStream.avg_frame_rate (0/0 when unknown). */
  readonly avgFrameRate: {readonly num: number; readonly den: number};
  /** codecpar->field_order is AV_FIELD_UNKNOWN (scanType="unknown"); otherwise progressive. */
  readonly fieldOrderUnknown: boolean;
  readonly sampleRate: number;
  readonly channels: number;
  /** AVStream "language" metadata. */
  readonly language?: string;
}

export interface DashOuterPacket extends Omit<DashMovPacket, 'duration'> {
  readonly stream: number;
  readonly duration: bigint;
}

export interface DashFile { readonly path: string; readonly pieces: MovFragmentPiece[] }

const AV_TIME_BASE = 1000000n, INT32 = (value: bigint) => Number(BigInt.asIntN(32, value));
/** av_rescale_q(value, {1, den}, AV_TIME_BASE_Q) (AV_ROUND_NEAR_INF). */
function toMicroseconds(value: bigint, den: bigint): bigint {
  const n = value * AV_TIME_BASE, q = n / den, r = n % den;
  if (r === 0n) return q;
  return 2n * (r < 0n ? -r : r) >= den ? (n < 0n ? q - 1n : q + 1n) : q;
}
/** av_compare_ts(a, {1, aDen}, b, AV_TIME_BASE_Q) with exact arithmetic. */
const compareToMicroseconds = (a: bigint, aDen: bigint, b: bigint) => { const left = a * AV_TIME_BASE, right = b * aDen; return left < right ? -1 : left > right ? 1 : 0; };

/** av_strireplace(str, from, to): case-insensitive replacement of every occurrence. */
export function strireplace(text: string, from: string, to: string): string {
  // av_stristr folds ASCII letters only (av_toupper).
  const fold = (value: string) => value.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
  const lowerFrom = fold(from), folded = fold(text);
  let out = '', at = 0;
  for (;;) {
    const found = folded.indexOf(lowerFrom, at);
    if (found < 0) return out + text.slice(at);
    out += text.slice(at, found) + to;
    at = found + from.length;
  }
}

/** snprintf of "%d", "%0Nd" (and the int64 forms) for one value. */
const formatNumber = (value: bigint, width: number) => {
  const negative = value < 0n, digits = (negative ? -value : value).toString();
  return negative ? '-' + digits.padStart(Math.max(0, width - 1), '0') : digits.padStart(width, '0');
};

/** ff_dash_fill_tmpl_params into a 1024-byte buffer (dash.c). */
export function fillDashTemplate(template: string, representationId: number, number: number, bitRate: number, time: bigint, bufferSize = 1024): string {
  let out = '', at = 0;
  const room = () => bufferSize - 1 - out.length;
  while (out.length < bufferSize - 1 && at < template.length) {
    const dollar = template.indexOf('$', at);
    if (dollar < 0) { out += template.slice(at, at + room()); break; }
    out += template.slice(at, dollar).slice(0, room());
    at = dollar;
    if (out.length >= bufferSize - 1) break;
    // dash_read_tmpl_id
    const rest = template.slice(at);
    let kind: 'escape' | 'rep' | 'number' | 'bandwidth' | 'time' | 'undefined' = 'undefined', width = 0, next = at + 1;
    if (rest.startsWith('$$')) { kind = 'escape'; next = at + 2; }
    else if (rest.startsWith('$RepresentationID$')) { kind = 'rep'; next = at + 18; }
    else {
      const prefix = rest.startsWith('$Number') ? 7 : rest.startsWith('$Bandwidth') ? 10 : rest.startsWith('$Time') ? 5 : 0;
      if (prefix) {
        kind = prefix === 7 ? 'number' : prefix === 10 ? 'bandwidth' : 'time';
        const tag = rest.slice(prefix);
        if (tag[0] === '$') next = at + prefix + 1;
        else if (tag.startsWith('%0') && tag[2] !== undefined && tag[2] >= '0' && tag[2] <= '9' && tag.startsWith('d$', 3)) { width = Number(tag[2]); next = at + prefix + 5; }
        else { kind = 'undefined'; next = at + 1; }
      }
    }
    let text: string;
    if (kind === 'escape') text = '$';
    else if (kind === 'rep') text = String(representationId);
    else if (kind === 'number') text = formatNumber(BigInt(number), width);
    else if (kind === 'bandwidth') text = formatNumber(BigInt(bitRate), width);
    else if (kind === 'time') text = formatNumber(time, width);
    else text = '$';
    out += text.slice(0, room());
    at = next;
  }
  return out;
}

/** write_time: "PT[H][M]S.dS" from microseconds. */
export function dashTime(time: bigint): string {
  const seconds = Number(BigInt.asIntN(32, time / AV_TIME_BASE)), fractions = Number(BigInt.asIntN(32, time % AV_TIME_BASE));
  const minutes = Math.trunc(seconds / 60), hours = Math.trunc(minutes / 60);
  let text = 'PT';
  if (hours) text += hours + 'H';
  if (hours || minutes) text += (minutes % 60) + 'M';
  return text + (seconds % 60) + '.' + Math.trunc(fractions / 100000) + 'S';
}

interface Segment { readonly file: string; readonly time: bigint; readonly duration: bigint; readonly startPos: bigint; readonly rangeLength: bigint; readonly indexLength: bigint }
interface OutputState {
  readonly writer: DashMovWriter;
  packetsWritten: number;
  segmentIndex: number;
  startPts: bigint;
  firstPts: bigint | null;
  maxPts: bigint | null;
  lastDts: bigint | null;
  lastDuration: bigint;
  segments: Segment[];
  pos: bigint;
  initRangeLength: bigint;
  /** The dynamic buffer of the open segment (non single_file). */
  pending: MovFragmentPiece[];
  /** Bytes in `pending`, or every byte of the single file. */
  pendingBytes: bigint;
  /** The open segment file (or the single file). */
  file: DashFile | null;
  filename: string;
  initfile: string;
  initSegName: string;
  mediaSegName: string;
  readonly bitRate: number;
}

/**
 * dashenc.c from dash_init to dash_write_trailer over the packets the outer muxer hands it (after mux.c's interleaving;
 * avoid_negative_ts is disabled because the segment muxer uses edit lists). `sizes` resolves a piece reference's size.
 */
export class DashMuxer {
  readonly files: DashFile[] = [];
  private readonly outputs: OutputState[];
  private readonly dirname: string;
  private readonly hasVideo: boolean;
  private readonly streamsToFlush: number;
  private lastDuration = 0n;
  private totalDuration = 0n;
  private readonly pieceSize: (piece: MovFragmentPiece) => bigint;

  constructor(private readonly url: string, private readonly options: DashOptions, private readonly streams: readonly DashStream[], writers: readonly DashMovWriter[], sizeOf: (stream: number, sample: number) => number) {
    this.pieceSize = piece => piece instanceof Uint8Array ? BigInt(piece.length) : BigInt(sizeOf(piece.stream, piece.sample));
    const slash = url.lastIndexOf('/');
    this.dirname = slash >= 0 ? url.slice(0, slash + 1) : '';
    let basename = slash >= 0 ? url.slice(slash + 1) : url;
    const dot = basename.lastIndexOf('.');
    if (dot >= 0) basename = basename.slice(0, dot);
    this.hasVideo = streams.some(stream => stream.type === 'video');
    this.streamsToFlush = streams.filter(stream => stream.type === 'video').length;
    const extension = options.singleFile ? 'mp4' : 'm4s';
    this.outputs = streams.map((stream, i) => {
      const bitRate = INT32(stream.bitRate);
      const initSegName = strireplace(options.initSegName, '$ext$', extension), mediaSegName = strireplace(options.mediaSegName, '$ext$', extension);
      let initfile: string;
      if (options.singleFile) initfile = options.singleFileName !== undefined ? fillDashTemplate(strireplace(options.singleFileName, '$ext$', extension), i, 0, bitRate, 0n) : (`${basename}-stream${i}.mp4`).slice(0, 1023);
      else initfile = fillDashTemplate(initSegName, i, 0, bitRate, 0n);
      const file = {path: this.dirname + initfile, pieces: []};
      this.files.push(file);
      return {writer: writers[i]!, packetsWritten: 0, segmentIndex: 1, startPts: 0n, firstPts: null, maxPts: null, lastDts: null, lastDuration: 0n, segments: [], pos: 0n, initRangeLength: 0n, pending: [], pendingBytes: 0n, file, filename: '', initfile, initSegName, mediaSegName, bitRate};
    });
    if (!this.hasVideo && options.segDuration <= 0n) throw new DashMuxError('no video stream and no seg duration set', 234);
  }

  /** Bytes written to the representation's AVIOContext: a dynamic buffer per segment, or the single file itself. */
  private append(os: OutputState, pieces: readonly MovFragmentPiece[]): void {
    for (const piece of pieces) {
      if (this.options.singleFile) os.file!.pieces.push(piece);
      else os.pending.push(piece);
      os.pendingBytes += this.pieceSize(piece);
    }
  }

  /** flush_dynbuf: av_write_frame(ctx, NULL); returns range_length (with single_file, avio_tell - pos). */
  private flushDynbuf(os: OutputState): bigint {
    this.append(os, os.writer.flush());
    if (this.options.singleFile) return os.pendingBytes - os.pos;
    const range = os.pendingBytes;
    os.file!.pieces.push(...os.pending);
    os.pending = [];
    os.pendingBytes = 0n;
    return range;
  }

  /** dash_flush: with `stream` >= 0 only that stream and (with video) the audio streams not yet ahead of it. */
  private flush(stream: number): void {
    const current = stream >= 0 ? this.outputs[stream]!.segmentIndex : 0;
    for (const [i, os] of this.outputs.entries()) {
      if (!os.packetsWritten) continue;
      if (stream >= 0 && i !== stream) {
        // Flush audio streams together with a video keyframe, but not the other video streams.
        if (this.streams[stream]!.type !== 'video' && this.streams[i]!.type !== 'video') continue;
        if (this.streams[i]!.type !== 'audio') continue;
        if (this.hasVideo && os.segmentIndex > current) continue;
      }
      const start = os.file!.pieces.length, range = this.flushDynbuf(os);
      os.packetsWritten = 0;
      let indexLength = 0n;
      // find_index_range: the box at the segment's start position, when it is a sidx.
      if (this.options.singleFile) {
        const first = os.file!.pieces[start];
        if (first instanceof Uint8Array && first.length >= 8 && String.fromCharCode(...first.subarray(4, 8)) === 'sidx') indexLength = BigInt(new DataView(first.buffer, first.byteOffset, 4).getUint32(0));
      }
      const duration = toMicroseconds(os.maxPts! - os.startPts, this.streams[i]!.den);
      if (duration > os.lastDuration) os.lastDuration = duration;
      // add_segment: a negative start is cut by the edit list.
      let time = os.startPts, segmentDuration = os.maxPts! - os.startPts;
      if (time < 0n) { segmentDuration += time; time = 0n; }
      os.segments.push({file: os.filename, time, duration: segmentDuration, startPos: os.pos, rangeLength: range, indexLength});
      os.segmentIndex++;
      os.pos += range;
    }
  }

  /** dash_write_packet. */
  packet(packet: DashOuterPacket): void {
    const os = this.outputs[packet.stream]!, stream = this.streams[packet.stream]!, options = this.options;
    let duration = packet.duration;
    if (!duration && os.lastDts !== null) duration = packet.dts - os.lastDts;
    os.lastDts = packet.dts;
    if (os.firstPts === null) os.firstPts = packet.pts;
    let elapsed: bigint, segmentEnd: bigint;
    if (options.useTemplate && !options.useTimeline) { elapsed = packet.pts - os.firstPts; segmentEnd = BigInt(os.segmentIndex) * options.segDuration; }
    else { elapsed = packet.pts - os.startPts; segmentEnd = options.segDuration; }
    if (packet.key && os.packetsWritten && compareToMicroseconds(elapsed, stream.den, segmentEnd) >= 0) {
      if (!this.hasVideo || stream.type === 'video') {
        this.lastDuration = toMicroseconds(packet.pts - os.startPts, stream.den);
        this.totalDuration = toMicroseconds(packet.pts - os.firstPts, stream.den);
      }
      this.flush(packet.stream);
    }
    if (!os.packetsWritten) os.startPts = os.maxPts !== null ? os.maxPts : packet.pts;
    const end = packet.pts + duration;
    os.maxPts = os.maxPts === null || end > os.maxPts ? end : os.maxPts;
    os.writer.write({...packet, duration});
    os.packetsWritten++;
    if (!os.initRangeLength) {
      // flush_init_segment
      const range = this.flushDynbuf(os);
      os.pos = os.initRangeLength = range;
    }
    if (!options.singleFile && os.packetsWritten === 1) {
      this.append(os, [dashStyp()]);
      os.filename = fillDashTemplate(os.mediaSegName, packet.stream, os.segmentIndex, os.bitRate, os.startPts);
      os.file = {path: this.dirname + os.filename, pieces: []};
      this.files.push(os.file);
    }
  }

  /** dash_write_trailer up to write_manifest(final = 1); returns the manifest. */
  finish(title?: string): string {
    const os = this.outputs[0]!, den = this.streams[0]!.den;
    if (os.maxPts === null || os.firstPts === null) throw new DashMuxError('DASH output of a stream without packets is not implemented');
    if (!this.lastDuration) this.lastDuration = toMicroseconds(os.maxPts - os.startPts, den);
    this.totalDuration = toMicroseconds(os.maxPts - os.firstPts, den);
    this.flush(-1);
    return this.manifest(title);
  }

  private segmentList(os: OutputState, stream: DashStream): string {
    const options = this.options;
    let out = '';
    if (options.useTemplate) {
      const timescale = options.useTimeline ? stream.den : AV_TIME_BASE;
      out += `\t\t\t\t<SegmentTemplate timescale="${timescale}" `;
      if (!options.useTimeline) out += `duration="${options.segDuration}" `;
      out += `initialization="${os.initSegName}" media="${os.mediaSegName}" startNumber="1">\n`;
      if (options.useTimeline) {
        out += '\t\t\t\t\t<SegmentTimeline>\n';
        let currentTime = 0n;
        for (let i = 0; i < os.segments.length;) {
          const segment = os.segments[i]!;
          let repeat = 0;
          out += '\t\t\t\t\t\t<S ';
          if (i === 0 || segment.time !== currentTime) { currentTime = segment.time; out += `t="${segment.time}" `; }
          out += `d="${segment.duration}" `;
          while (i + repeat + 1 < os.segments.length && os.segments[i + repeat + 1]!.duration === segment.duration && os.segments[i + repeat + 1]!.time === os.segments[i + repeat]!.time + os.segments[i + repeat]!.duration) repeat++;
          if (repeat > 0) out += `r="${repeat}" `;
          out += '/>\n';
          i += 1 + repeat;
          currentTime += BigInt(1 + repeat) * segment.duration;
        }
        out += '\t\t\t\t\t</SegmentTimeline>\n';
      }
      out += '\t\t\t\t</SegmentTemplate>\n';
    } else {
      const duration = options.segDuration < os.lastDuration ? options.segDuration : os.lastDuration;
      if (options.singleFile) {
        out += `\t\t\t\t<BaseURL>${os.initfile}</BaseURL>\n`;
        out += `\t\t\t\t<SegmentList timescale="${AV_TIME_BASE}" duration="${duration}" startNumber="1">\n`;
        out += `\t\t\t\t\t<Initialization range="0-${os.initRangeLength - 1n}" />\n`;
        for (const segment of os.segments) {
          out += `\t\t\t\t\t<SegmentURL mediaRange="${segment.startPos}-${segment.startPos + BigInt(INT32(segment.rangeLength)) - 1n}" `;
          if (segment.indexLength) out += `indexRange="${segment.startPos}-${segment.startPos + segment.indexLength - 1n}" `;
          out += '/>\n';
        }
      } else {
        out += `\t\t\t\t<SegmentList timescale="${AV_TIME_BASE}" duration="${duration}" startNumber="1">\n`;
        out += `\t\t\t\t\t<Initialization sourceURL="${os.initfile}" />\n`;
        for (const segment of os.segments) out += `\t\t\t\t\t<SegmentURL media="${segment.file}" />\n`;
      }
      out += '\t\t\t\t</SegmentList>\n';
    }
    return out;
  }

  private adaptationSet(index: number): string {
    const stream = this.streams[index]!, os = this.outputs[index]!, video = stream.type === 'video';
    let out = `\t\t<AdaptationSet id="${index}" contentType="${video ? 'video' : 'audio'}" startWithSAP="1" segmentAlignment="true" bitstreamSwitching="true"`;
    // One stream per set: min and max frame rate are the stream's avg_frame_rate.
    if (video && stream.avgFrameRate.num > 0) out += ` frameRate="${stream.avgFrameRate.num}/${stream.avgFrameRate.den}"`;
    const sar = stream.sampleAspectRatio.num ? stream.sampleAspectRatio : {num: 1, den: 1};
    if (video) {
      const par = reduceBoundedRational(BigInt(stream.width) * BigInt(sar.num), BigInt(stream.height) * BigInt(sar.den), 1024n * 1024n);
      out += ` maxWidth="${stream.width}" maxHeight="${stream.height}" par="${par.num}:${par.den}"`;
    }
    if (stream.language !== undefined) out += ` lang="${stream.language}"`;
    out += '>\n';
    let bandwidth = '';
    if (os.bitRate > 0) bandwidth = ` bandwidth="${os.bitRate}"`;
    else {
      if (!this.totalDuration) throw new DashMuxError('DASH bandwidth of a stream without a bit rate needs a nonzero duration');
      bandwidth = ` bandwidth="${INT32(os.pos * 8n * AV_TIME_BASE / this.totalDuration)}"`;
    }
    if (video) {
      out += `\t\t\t<Representation id="${index}" mimeType="video/mp4" codecs="${stream.codecs}"${bandwidth} width="${stream.width}" height="${stream.height}"`;
      if (stream.fieldOrderUnknown) out += ' scanType="unknown"';
      out += ` sar="${sar.num}:${sar.den}">\n`;
    } else {
      out += `\t\t\t<Representation id="${index}" mimeType="audio/mp4" codecs="${stream.codecs}"${bandwidth} audioSamplingRate="${stream.sampleRate}">\n`;
      out += `\t\t\t\t<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="${stream.channels}" />\n`;
    }
    out += this.segmentList(os, stream);
    out += '\t\t\t</Representation>\n';
    return out + '\t\t</AdaptationSet>\n';
  }

  /** write_manifest(final = 1). */
  private manifest(title?: string): string {
    let out = '<?xml version="1.0" encoding="utf-8"?>\n';
    out += '<MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"\n\txmlns="urn:mpeg:dash:schema:mpd:2011"\n\txmlns:xlink="http://www.w3.org/1999/xlink"\n\txsi:schemaLocation="urn:mpeg:DASH:schema:MPD:2011 http://standards.iso.org/ittf/PubliclyAvailableStandards/MPEG-DASH_schema_files/DASH-MPD.xsd"\n\tprofiles="';
    out += 'urn:mpeg:dash:profile:isoff-live:2011"\n';
    out += '\ttype="static"\n';
    out += '\tmediaPresentationDuration="' + dashTime(this.totalDuration) + '"\n';
    out += '\tmaxSegmentDuration="' + dashTime(this.options.segDuration) + '"\n';
    out += '\tminBufferTime="' + dashTime(this.lastDuration * 2n) + '">\n';
    out += '\t<ProgramInformation>\n';
    if (title !== undefined) out += '\t\t<Title>' + xmlEscape(title) + '</Title>\n';
    out += '\t</ProgramInformation>\n';
    out += '\t<ServiceDescription id="0">\n\t</ServiceDescription>\n';
    out += '\t<Period id="0" start="PT0.0S">\n';
    for (let i = 0; i < this.streams.length; i++) out += this.adaptationSet(i);
    out += '\t</Period>\n';
    return out + '</MPD>\n';
  }
}

/** xmlescape. */
export function xmlEscape(text: string): string {
  return text.replace(/[&<>'"]/g, c => c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === "'" ? '&apos;' : '&quot;');
}
