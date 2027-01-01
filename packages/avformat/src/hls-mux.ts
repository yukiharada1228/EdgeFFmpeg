// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned libavformat/hlsenc.c (one variant stream, MPEG-TS segments, no
// encryption, no byte ranges) and libavformat/hlsplaylist.c. See ../NOTICE-HLS.
import {AV_ROUND_NEAR_INF,rescaleQRounding} from '@edge-ffmpeg/avutil';

export class HlsMuxError extends Error {
  constructor(message: string, readonly exitCode = 234) { super(message); }
}

export const HLS_PLAYLIST_TYPE_NONE = 0, HLS_PLAYLIST_TYPE_EVENT = 1, HLS_PLAYLIST_TYPE_VOD = 2;
/** The HLSFlags bits this port implements. */
export const HLS_FLAG_SINGLE_FILE = 1, HLS_FLAG_DELETE_SEGMENTS = 2, HLS_FLAG_ROUND_DURATIONS = 4, HLS_FLAG_DISCONT_START = 8, HLS_FLAG_OMIT_ENDLIST = 16, HLS_FLAG_SPLIT_BY_TIME = 32, HLS_FLAG_APPEND_LIST = 64, HLS_FLAG_PROGRAM_DATE_TIME = 128, HLS_FLAG_SECOND_LEVEL_SEGMENT_INDEX = 256, HLS_FLAG_SECOND_LEVEL_SEGMENT_DURATION = 512, HLS_FLAG_SECOND_LEVEL_SEGMENT_SIZE = 1024, HLS_FLAG_TEMP_FILE = 2048, HLS_FLAG_PERIODIC_REKEY = 4096, HLS_FLAG_INDEPENDENT_SEGMENTS = 8192, HLS_FLAG_I_FRAMES_ONLY = 16384;

export interface HlsOptions {
  /** hls_time and hls_init_time in microseconds (AV_OPT_TYPE_DURATION). */
  readonly time: bigint;
  readonly initTime: bigint;
  readonly listSize: number;
  readonly playlistType: number;
  readonly startNumber: bigint;
  readonly flags: number;
  readonly allowCache: number;
  /** Playlist URL (s->url) and the optional hls_segment_filename template. */
  readonly playlist: string;
  readonly segmentFilename?: string;
}
export interface HlsSegment { readonly url: string; readonly filename: string; readonly duration: number }

const TIME_BASE = {num: 1n, den: 90000n}, MICROSECONDS = {num: 1n, den: 1000000n};
/** int64_t arithmetic as the reference build executes it (two's complement wrap). */
const int64 = (value: bigint): bigint => BigInt.asIntN(64, value);

/** replace_int_data_in_filename; returns [expanded, found_count]. */
export function replaceIntDataInFilename(filename: string, placeholder: string, number: bigint): [string, number] {
  let out = '', found = 0, p = 0;
  const digit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
  while (p < filename.length) {
    const c = filename[p]!;
    let add: number;
    if (c === '%' && filename[p + 1] === '%') add = 2;
    else if (c === '%' && (digit(filename[p + 1]) || filename[p + 1] === placeholder)) {
      let nd = 0;
      add = 1;
      while (digit(filename[p + add])) {
        nd = nd * 10 + Number(filename[p + add]);
        add++;
        if (nd > 4096) throw new HlsMuxError('Segment filename field width is too large');
      }
      if (filename[p + add] === placeholder) {
        const text = (number < 0n ? -number : number).toString(), width = number < 0n ? nd - 1 : nd;
        out += (number < 0n ? '-' : '') + text.padStart(Math.max(0, width), '0');
        p += add + 1;
        add = 0;
        found++;
      }
    } else add = 1;
    out += filename.slice(p, p + add);
    p += add;
  }
  return [out, found];
}

/** lrint() under the default round-to-nearest-even mode. */
export function lrint(value: number): number {
  const floor = Math.floor(value), diff = value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** printf("%f"): six decimals from the exact binary value, halves to even like the C library. */
export function formatFixed6(value: number): string {
  if (!Number.isFinite(value)) throw new HlsMuxError('Non-finite segment duration');
  const negative = value < 0 || Object.is(value, -0), magnitude = Math.abs(value);
  // Exact rational magnitude = mantissa * 2^exponent.
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, magnitude);
  const bits = view.getBigUint64(0), exponentBits = Number((bits >> 52n) & 0x7ffn);
  let mantissa = bits & ((1n << 52n) - 1n), exponent: number;
  if (exponentBits === 0) exponent = -1074;
  else { mantissa |= 1n << 52n; exponent = exponentBits - 1075; }
  let numerator = mantissa * 1000000n, denominator = 1n;
  if (exponent >= 0) numerator <<= BigInt(exponent);
  else denominator <<= BigInt(-exponent);
  let scaled = numerator / denominator;
  const remainder = numerator - scaled * denominator, twice = remainder * 2n;
  if (twice > denominator || (twice === denominator && scaled % 2n === 1n)) scaled++;
  const text = scaled.toString().padStart(7, '0');
  return (negative ? '-' : '') + text.slice(0, -6) + '.' + text.slice(-6);
}

/** av_basename on POSIX. */
function basename(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

/**
 * One HLS variant stream: segment cutting of hls_write_packet, the segment list of
 * hls_append_segment and the playlist text of hls_window. Packets are the outer muxer's
 * packets in the 1/90000 stream time base after interleaving and avoid_negative_ts.
 */
export class HlsSegmenter {
  readonly segments: HlsSegment[] = [];
  private readonly all: HlsSegment[] = [];
  private readonly basename: string;
  private recordingTime: bigint;
  private flags: number;
  private maxSegments: number;
  private sequence: bigint;
  private number = 0n;
  private nbEntries = 0;
  private startPts: bigint | null = null;
  private startPtsFromAudio = false;
  private endPts: bigint | null = null;
  private newStart = true;
  private duration = 0;
  private dpp = 0;
  private packetsWritten = 0;
  private readonly hasVideo: number;
  private readonly referenceStream: number;
  private currentUrl = '';
  readonly warnings: string[] = [];

  constructor(private readonly options: HlsOptions, private readonly types: readonly ('video' | 'audio')[]) {
    this.maxSegments = options.listSize;
    this.recordingTime = options.initTime && options.listSize > 0 ? options.initTime : options.time;
    this.flags = options.flags;
    if (this.flags & HLS_FLAG_SPLIT_BY_TIME && this.flags & HLS_FLAG_INDEPENDENT_SEGMENTS) {
      this.flags &= ~HLS_FLAG_INDEPENDENT_SEGMENTS;
      this.warnings.push("'split_by_time' and 'independent_segments' cannot be enabled together. Disabling 'independent_segments' flag");
    }
    this.sequence = options.startNumber;
    let video = 0, reference = -1;
    types.forEach((type, index) => {
      if (type === 'video') { video++; if (video === 1) reference = index; }
    });
    this.hasVideo = video;
    this.referenceStream = reference;
    if (video > 1) this.warnings.push('More than a single video stream present, expect issues decoding it.');
    if (options.segmentFilename !== undefined) this.basename = options.segmentFilename;
    else {
      const dot = options.playlist.lastIndexOf('.');
      this.basename = (dot >= 0 ? options.playlist.slice(0, dot) : options.playlist) + '%d.ts';
    }
    this.start();
    this.number++;
  }

  /** The segment file the next packets belong to (oc->url). */
  get url(): string { return this.currentUrl; }

  /** hls_start: the next segment filename from the current sequence number. */
  private start(): void {
    const [url, found] = replaceIntDataInFilename(this.basename, 'd', this.sequence);
    if (found < 1) throw new HlsMuxError(`Invalid segment filename template '${this.basename}' you can try to use -strftime 1 with it`);
    this.currentUrl = url;
  }

  /** Check the segment filename template without touching the segmenter. */
  static validateTemplate(template: string): void {
    if (replaceIntDataInFilename(template, 'd', 0n)[1] < 1) throw new HlsMuxError(`Invalid segment filename template '${template}' you can try to use -strftime 1 with it`);
  }

  private appendSegment(duration: number): void {
    const segment = {url: this.currentUrl, filename: basename(this.currentUrl), duration};
    this.all.push(segment);
    this.segments.push(segment);
    // EVENT or VOD playlists imply sliding window cannot be used
    if (this.options.playlistType !== HLS_PLAYLIST_TYPE_NONE) this.maxSegments = 0;
    if (this.maxSegments && this.nbEntries >= this.maxSegments) this.segments.shift();
    else this.nbEntries++;
    // vs->sequence is an int64_t; the reference build wraps it in two's complement.
    this.sequence = int64(this.sequence + 1n);
  }

  /**
   * hls_write_packet up to ff_write_chained. Returns true when the current segment ends before
   * this packet; `url` then names the segment the packet starts.
   */
  packet(streamIndex: number, pts: bigint | null, duration: bigint, key: boolean): boolean {
    const type = this.types[streamIndex];
    if (!type) throw new HlsMuxError('Unable to find mapping variant stream', 1);
    if (pts === null) throw new HlsMuxError('HLS packets without pts are not supported');
    let endPts = int64(this.recordingTime * this.number);
    const startSequence = this.options.startNumber;
    if (int64(this.sequence - BigInt(this.nbEntries)) > startSequence && this.options.initTime > 0n) {
      const initListDuration = int64(this.options.initTime * BigInt(this.nbEntries));
      const afterInitListDuration = int64(int64(int64(this.sequence - startSequence) - BigInt(this.nbEntries)) * this.options.time);
      this.recordingTime = this.options.time;
      endPts = int64(initListDuration + afterInitListDuration);
    }
    const microseconds = rescaleQRounding(pts, TIME_BASE, MICROSECONDS, AV_ROUND_NEAR_INF);
    if (this.startPts === null) {
      this.startPts = microseconds;
      if (type === 'audio') this.startPtsFromAudio = true;
    }
    if (this.startPtsFromAudio && type === 'video' && this.startPts > microseconds) {
      this.startPts = microseconds;
      this.startPtsFromAudio = false;
    }
    let canSplit = true, isRef = true;
    if (this.hasVideo) {
      canSplit = type === 'video' && (key || (this.flags & HLS_FLAG_SPLIT_BY_TIME) !== 0);
      isRef = type === 'video' && streamIndex === this.referenceStream;
    }
    const seconds = (value: bigint) => Number(value) * 1 / 90000;
    if (isRef) {
      if (this.endPts === null) this.endPts = pts;
      if (this.newStart) {
        this.newStart = false;
        this.duration = seconds(pts - this.endPts);
        this.dpp = seconds(duration);
      } else if (duration) {
        this.duration += seconds(duration);
      } else {
        this.warnings.push(`Stream ${streamIndex} packet with pts ${pts} has duration 0. The segment duration may not be precise.`);
        this.duration = seconds(pts - this.endPts);
      }
    }
    // vs->end_pts stays AV_NOPTS_VALUE (INT64_MIN) while the reference stream has no packet. The
    // reference build evaluates `pkt->pts - vs->end_pts > 0` as `pkt->pts > vs->end_pts` (signed
    // overflow is undefined, clang folds it), while the duration subtraction wraps in two's complement.
    const endPtsValue = this.endPts ?? -(1n << 63n);
    canSplit = canSplit && pts > endPtsValue;
    let cut = false;
    if (this.packetsWritten && canSplit && microseconds - this.startPts >= endPts) {
      this.appendSegment(seconds(BigInt.asIntN(64, pts - endPtsValue)));
      this.endPts = pts;
      this.duration = 0;
      this.start();
      this.number++;
      cut = true;
    }
    this.packetsWritten++;
    return cut;
  }

  /** hls_write_trailer: the last segment is the accumulated duration plus one reference packet duration. */
  finish(): void {
    this.appendSegment(this.duration + this.dpp);
  }

  /** Every segment file written, oldest first (also those that left the playlist window). */
  get files(): readonly HlsSegment[] { return this.all; }

  /** hls_window(last = 1). */
  playlist(): string {
    const options = this.options;
    let version = options.flags & HLS_FLAG_ROUND_DURATIONS ? 2 : 3;
    if (this.flags & HLS_FLAG_INDEPENDENT_SEGMENTS) version = 6;
    const start = options.startNumber, windowStart = int64(this.sequence - BigInt(this.nbEntries));
    const sequence = start > windowStart ? start : windowStart;
    let targetDuration = 0;
    for (const segment of this.segments) if (targetDuration <= segment.duration) targetDuration = lrint(segment.duration);
    let text = '#EXTM3U\n#EXT-X-VERSION:' + version + '\n';
    if (options.allowCache === 0 || options.allowCache === 1) text += '#EXT-X-ALLOW-CACHE:' + (options.allowCache === 0 ? 'NO' : 'YES') + '\n';
    text += '#EXT-X-TARGETDURATION:' + targetDuration + '\n';
    text += '#EXT-X-MEDIA-SEQUENCE:' + sequence + '\n';
    if (options.playlistType === HLS_PLAYLIST_TYPE_EVENT) text += '#EXT-X-PLAYLIST-TYPE:EVENT\n';
    else if (options.playlistType === HLS_PLAYLIST_TYPE_VOD) text += '#EXT-X-PLAYLIST-TYPE:VOD\n';
    if (options.flags & HLS_FLAG_DISCONT_START && sequence === start) text += '#EXT-X-DISCONTINUITY\n';
    if (this.hasVideo && this.flags & HLS_FLAG_INDEPENDENT_SEGMENTS) text += '#EXT-X-INDEPENDENT-SEGMENTS\n';
    for (const segment of this.segments) {
      text += options.flags & HLS_FLAG_ROUND_DURATIONS ? '#EXTINF:' + lrint(segment.duration) + ',\n' : '#EXTINF:' + formatFixed6(segment.duration) + ',\n';
      text += segment.filename + '\n';
    }
    if (!(options.flags & HLS_FLAG_OMIT_ENDLIST)) text += '#EXT-X-ENDLIST\n';
    return text;
  }
}
