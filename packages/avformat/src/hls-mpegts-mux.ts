// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned libavformat/mpegtsenc.c (VBR, DVB system A, one service, H.264 and
// AAC streams) with the ADTS header of libavformat/adtsenc.c and the auto-inserted
// h264_mp4toannexb filter of mpegts_check_bitstream. See ../NOTICE-HLS. The HLS segmenter keeps this
// per-segment muxer state machine; the standalone -f mpegts muxer is ./mpegts-mux.ts.
import {H264Mp4ToAnnexB} from '@edge-ffmpeg/avcodec';

export class MpegTsMuxError extends Error {
  /** `native` marks errors the pinned muxers report themselves (AVERROR_INVALIDDATA, exit 183). */
  constructor(message: string, readonly native = false) { super(message); }
}

const TS_PACKET_SIZE = 188, SYNC_BYTE = 0x47, STUFFING_BYTE = 0xff, PCR_TIME_BASE = 27000000n, SYSTEM_CLOCK_FREQUENCY_DIVISOR = 300n;
const PAT_PID = 0x0000, SDT_PID = 0x0011, PAT_TID = 0x00, PMT_TID = 0x02, SDT_TID = 0x42;
const STREAM_TYPE_AUDIO_AAC = 0x0f, STREAM_TYPE_VIDEO_H264 = 0x1b;
const STREAM_ID_AUDIO_STREAM_0 = 0xc0, STREAM_ID_VIDEO_STREAM_0 = 0xe0;
const ISO_639_LANGUAGE_DESCRIPTOR = 0x0a, SERVICE_DESCRIPTOR = 0x48;
const SECTION_LENGTH = 1020, DEFAULT_PES_PAYLOAD_SIZE = 15 * 184 + 170, AV_TIME_BASE = 1000000n;
const H264_NAL_SLICE = 1, H264_NAL_IDR_SLICE = 5, H264_NAL_SPS = 7, H264_NAL_AUD = 9;
const AV_PKT_FLAG_KEY = 1;

export interface MpegTsStream {
  readonly codec: 'h264' | 'aac';
  /** Codec extradata: avcC (or Annex B) for H.264, AudioSpecificConfig for AAC. */
  readonly extradata: Uint8Array;
  /** Stream "language" metadata, when the input stream carries one. */
  readonly language?: string;
  /** AAC sample rate, used for the VBR PCR period of an audio PCR stream. */
  readonly sampleRate?: number;
}
export interface MpegTsOptions {
  /** AVFormatContext.max_delay in AV_TIME_BASE units (fftools -muxdelay, default 0.7 s). */
  readonly maxDelay: bigint;
  /** pat_period / sdt_period options in microseconds. */
  readonly patPeriodUs: bigint;
  readonly sdtPeriodUs: bigint;
  /** Largest packet or extradata the auto-inserted h264_mp4toannexb filter may allocate. */
  readonly maxBsfOutputBytes: number;
}
export interface MpegTsPacket {
  readonly data: Uint8Array;
  /** Timestamps in the 1/90000 stream time base, null for AV_NOPTS_VALUE. */
  readonly pts: bigint | null;
  readonly dts: bigint | null;
  readonly flags: number;
}

interface Section { pid: number; cc: number }
interface StreamState {
  readonly config: MpegTsStream;
  readonly pid: number;
  cc: number;
  payloadSize: number;
  firstTimestampChecked: boolean;
  prevPayloadKey: boolean;
  payloadPts: bigint | null;
  payloadDts: bigint | null;
  payloadFlags: number;
  payload: Uint8Array;
  pcrPeriod: bigint;
  lastPcr: bigint;
  nbFrames: number;
  bitstreamChecked: boolean;
  bsf: H264Mp4ToAnnexB | null;
  extradata: Uint8Array;
  adts: AdtsHeader | null;
}

/** adts_decode_extradata for the AAC configurations the ADTS muxer accepts without a PCE. */
interface AdtsHeader { readonly objectType: number; readonly sampleRateIndex: number; readonly channelConf: number }

/** Parse an AudioSpecificConfig the way adts_decode_extradata does; refuses what it refuses or we do not port. */
export function adtsHeaderFromConfig(config: Uint8Array): AdtsHeader {
  let bit = 0;
  const read = (count: number) => {
    let value = 0;
    for (let i = 0; i < count; i++, bit++) {
      if (bit >= config.length * 8) throw new MpegTsMuxError('Truncated AAC AudioSpecificConfig');
      value = value * 2 + ((config[bit >> 3]! >> (7 - (bit & 7))) & 1);
    }
    return value;
  };
  let objectType = read(5);
  if (objectType === 31) objectType = 32 + read(6);
  // Explicit SBR/PS signalling makes avpriv_mpeg4audio_get_config2 substitute the core object type.
  if (objectType === 5 || objectType === 29) throw new MpegTsMuxError(`AAC object type ${objectType} (explicit SBR/PS) is not supported by the HLS MPEG-TS path (AAC-LC only)`);
  const sampleRateIndex = read(4);
  if (sampleRateIndex === 15) read(24);
  const channelConf = read(4);
  if (objectType - 1 > 3 || objectType < 1) throw new MpegTsMuxError(`MPEG-4 AOT ${objectType} is not allowed in ADTS`, true);
  if (sampleRateIndex === 15) throw new MpegTsMuxError('Escape sample rate index illegal in ADTS', true);
  if (channelConf > 7) throw new MpegTsMuxError('channelConfiguration > 7 is not supported in ADTS', true);
  if (read(1)) throw new MpegTsMuxError('960/120 MDCT window is not allowed in ADTS', true);
  if (read(1)) throw new MpegTsMuxError('Scalable configurations are not allowed in ADTS', true);
  if (read(1)) throw new MpegTsMuxError('Extension flag is not allowed in ADTS', true);
  if (objectType !== 2) throw new MpegTsMuxError(`AAC object type ${objectType} is not supported by the HLS MPEG-TS path (AAC-LC only)`);
  if (channelConf === 0) throw new MpegTsMuxError('AAC program config element (channelConfiguration 0) is not supported by the HLS MPEG-TS path');
  // A backward-compatible SBR sync extension with sbrPresentFlag set makes mov.c report the doubled
  // extension sample rate, which changes the streamcopy clock; only sbrPresentFlag 0 is accepted.
  if (config.length * 8 - bit >= 17 && read(11) === 0x2b7 && read(5) === 5 && read(1)) throw new MpegTsMuxError('Implicit HE-AAC (SBR sync extension) is not supported by the HLS MPEG-TS path (AAC-LC only)');
  return {objectType: objectType - 1, sampleRateIndex, channelConf};
}

/** adts_write_frame_header: 7-byte header, protection absent, MPEG-4 id. */
function adtsFrame(header: AdtsHeader, payload: Uint8Array): Uint8Array {
  const full = 7 + payload.length;
  // aac_frame_length is a 13-bit field; native only checks ADTS_MAX_FRAME_BYTES (16383) and
  // put_bits would corrupt the header above 8191, so those frames are refused here.
  if (full > 8191) throw new MpegTsMuxError(`AAC frame too large for a 13-bit ADTS frame length: ${full}`);
  const out = new Uint8Array(full);
  out[0] = 0xff;
  out[1] = 0xf1; // syncword low nibble, ID 0, layer 0, protection_absent 1
  out[2] = (header.objectType << 6) | (header.sampleRateIndex << 2) | (header.channelConf >> 2);
  out[3] = ((header.channelConf & 3) << 6) | (full >> 11);
  out[4] = (full >> 3) & 0xff;
  out[5] = ((full & 7) << 5) | 0x1f;
  out[6] = 0xfc;
  out.set(payload, 7);
  return out;
}

/** MPEG-2 CRC-32 as av_crc(AV_CRC_32_IEEE, -1, ...) followed by av_bswap32. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let j = 0; j < 8; j++) c = (c & 0x80000000) ? (c << 1) ^ 0x04c11db7 : c << 1;
    table[i] = c >>> 0;
  }
  return table;
})();
export function mpegtsCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc >>> 0;
}

/** encode_str8 for names without multibyte UTF-8 (the scoped default names). */
function encodeStr8(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  if (bytes.some(byte => byte > 127)) throw new MpegTsMuxError('Multibyte MPEG-TS service names are not supported');
  if (bytes.length > 255) throw new MpegTsMuxError('Too long service or provider name');
  const out = new Uint8Array(bytes.length + 1);
  out[0] = bytes.length;
  out.set(bytes, 1);
  return out;
}

/** av_rescale(a, b, c) for non-negative int64 operands (round to nearest, halves away from zero). */
function rescale(a: bigint, b: bigint, c: bigint): bigint {
  const n = a * b;
  return n >= 0n ? (n + c / 2n) / c : -((-n + c / 2n) / c);
}

/** avpriv_find_start_code; returns [next position, state]. */
function findStartCode(data: Uint8Array, start: number, end: number, state: number): [number, number] {
  let p = start;
  if (p >= end) return [end, state];
  for (let i = 0; i < 3; i++) {
    const tmp = (state << 8) >>> 0;
    state = (tmp + data[p++]!) >>> 0;
    if (tmp === 0x100 || p === end) return [p, state];
  }
  while (p < end) {
    if (data[p - 1]! > 1) p += 3;
    else if (data[p - 2]) p += 2;
    else if (data[p - 3]! | (data[p - 1]! - 1)) p++;
    else { p++; break; }
  }
  p = Math.min(p, end) - 4;
  state = ((data[p]! << 24) | (data[p + 1]! << 16) | (data[p + 2]! << 8) | data[p + 3]!) >>> 0;
  return [p + 4, state];
}

/**
 * The mpegts muxer state machine for one AVFormatContext. Bytes are emitted through `sink` in the
 * exact order avio_write would store them; the caller owns which file receives them.
 */
export class MpegTsMuxer {
  private readonly streams: StreamState[];
  private readonly pat: Section = {pid: PAT_PID, cc: 15};
  private readonly sdt: Section = {pid: SDT_PID, cc: 15};
  private readonly pmt: Section = {pid: 0x1000, cc: 15};
  private readonly pcrPid: number;
  private readonly patPeriod: bigint;
  private readonly sdtPeriod: bigint;
  private readonly delay: bigint;
  private readonly pesPayloadSize: number;
  private readonly providerName = encodeStr8('FFmpeg');
  private readonly serviceName = encodeStr8('Service01');
  private firstPcr: bigint;
  private firstDtsChecked = false;
  private lastPatTs: bigint | null = null;
  private lastSdtTs: bigint | null = null;
  private reemitPatPmt = false;
  private readonly maxBsfOutputBytes: number;

  constructor(configs: readonly MpegTsStream[], options: MpegTsOptions, private readonly sink: (packet: Uint8Array) => void) {
    if (!configs.length) throw new MpegTsMuxError('MPEG-TS needs at least one stream');
    if (options.maxDelay < 0n) throw new MpegTsMuxError('Invalid max_delay');
    this.maxBsfOutputBytes = options.maxBsfOutputBytes;
    // round up to a whole number of TS packets
    this.pesPayloadSize = Math.floor((DEFAULT_PES_PAYLOAD_SIZE + 14 + 183) / 184) * 184 - 14;
    this.delay = rescale(options.maxDelay, 90000n, AV_TIME_BASE);
    this.streams = configs.map((config, i) => {
      const adts = config.codec === 'aac' && config.extradata.length > 0 ? adtsHeaderFromConfig(config.extradata) : null;
      if (config.codec === 'aac' && !adts) throw new MpegTsMuxError('AAC bitstream not in ADTS format and extradata missing');
      return {
        config, pid: 0x100 + i, cc: 15, payloadSize: 0, firstTimestampChecked: false, prevPayloadKey: false,
        payloadPts: null, payloadDts: null, payloadFlags: 0, payload: new Uint8Array(this.pesPayloadSize),
        pcrPeriod: 0n, lastPcr: 0n, nbFrames: 0, bitstreamChecked: false, bsf: null, extradata: config.extradata, adts,
      };
    });
    // copyts < 1: first_pcr = av_rescale(s->max_delay, PCR_TIME_BASE, AV_TIME_BASE)
    this.firstPcr = rescale(options.maxDelay, PCR_TIME_BASE, AV_TIME_BASE);
    // select_pcr_streams: the first video stream, else the first stream.
    let pcr = this.streams[0]!;
    for (const stream of this.streams) if (pcr.config.codec !== 'h264' && stream.config.codec === 'h264') pcr = stream;
    this.pcrPid = pcr.pid;
    this.enablePcrGeneration(pcr);
    this.patPeriod = rescale(options.patPeriodUs, PCR_TIME_BASE, AV_TIME_BASE);
    this.sdtPeriod = rescale(options.sdtPeriodUs, PCR_TIME_BASE, AV_TIME_BASE);
  }

  /** enable_pcr_generation_for_stream in VBR mode with pcr_period unset. */
  private enablePcrGeneration(stream: StreamState): void {
    let framePeriod = 0n;
    if (stream.config.codec === 'aac') {
      // av_get_audio_frame_duration2(par, 0) is 0 for AAC: native warns "frame size not set" and uses 512.
      const frameSize = 512n, rate = BigInt(stream.config.sampleRate ?? 0);
      if (rate <= 0n) throw new MpegTsMuxError('AAC PCR stream needs a sample rate');
      framePeriod = (frameSize * PCR_TIME_BASE + rate - 1n) / rate;
    }
    // Video: the inner AVStream.avg_frame_rate is never set by the HLS muxer, so frame_period stays 0.
    stream.pcrPeriod = framePeriod > 0n && framePeriod <= PCR_TIME_BASE / 10n ? framePeriod * (PCR_TIME_BASE / 10n / framePeriod) : 1n;
    stream.lastPcr = this.firstPcr - stream.pcrPeriod;
  }

  /** mpegts_flags=resend_headers, as hls_start sets before every segment. */
  resendHeaders(): void { this.reemitPatPmt = true; }

  private writeTsPacket(packet: Uint8Array): void {
    this.sink(packet);
  }

  private writeSection(section: Section, buf: Uint8Array): void {
    const crc = mpegtsCrc32(buf.subarray(0, buf.length - 4));
    buf[buf.length - 4] = crc >>> 24; buf[buf.length - 3] = (crc >>> 16) & 0xff; buf[buf.length - 2] = (crc >>> 8) & 0xff; buf[buf.length - 1] = crc & 0xff;
    let at = 0, len = buf.length;
    while (len > 0) {
      const first = at === 0, packet = new Uint8Array(TS_PACKET_SIZE);
      let q = 0;
      packet[q++] = SYNC_BYTE;
      packet[q++] = (section.pid >> 8) | (first ? 0x40 : 0);
      packet[q++] = section.pid & 0xff;
      section.cc = (section.cc + 1) & 0xf;
      packet[q++] = 0x10 | section.cc;
      if (first) packet[q++] = 0;
      const len1 = Math.min(TS_PACKET_SIZE - q, len);
      packet.set(buf.subarray(at, at + len1), q);
      q += len1;
      packet.fill(STUFFING_BYTE, q);
      this.writeTsPacket(packet);
      at += len1;
      len -= len1;
    }
  }

  private writeSection1(section: Section, tid: number, id: number, data: Uint8Array): void {
    const flags = tid === SDT_TID ? 0xf000 : 0xb000, total = 3 + 5 + data.length + 4;
    if (total > 1024) throw new MpegTsMuxError('MPEG-TS section too large');
    const buf = new Uint8Array(total);
    const length = flags | (data.length + 5 + 4);
    buf.set([tid, length >> 8, length & 0xff, id >> 8, id & 0xff, 0xc1, 0, 0]);
    buf.set(data, 8);
    this.writeSection(section, buf);
  }

  private writePat(): void {
    this.writeSection1(this.pat, PAT_TID, 1, Uint8Array.of(0x00, 0x01, 0xe0 | (this.pmt.pid >> 8), this.pmt.pid & 0xff));
  }

  private writePmt(): void {
    const data: number[] = [];
    const put16 = (value: number) => data.push((value >> 8) & 0xff, value & 0xff);
    put16(0xe000 | this.pcrPid);
    put16(0xf000); // program_info_length: no program descriptors outside m2ts mode
    for (const stream of this.streams) {
      if (data.length > SECTION_LENGTH - 32) throw new MpegTsMuxError('The PMT section cannot fit every stream');
      data.push(stream.config.codec === 'h264' ? STREAM_TYPE_VIDEO_H264 : STREAM_TYPE_AUDIO_AAC);
      put16(0xe000 | stream.pid);
      const descriptorStart = data.length;
      data.push(0, 0);
      const language = stream.config.language;
      if (stream.config.codec === 'aac' && language !== undefined && new TextEncoder().encode(language).length >= 3) {
        // The language pointer differs from the "und" default whenever metadata exists, so even
        // "und" is written. Disposition-only descriptors are out of scope (no dispositions copied).
        const bytes = new TextEncoder().encode(language);
        data.push(ISO_639_LANGUAGE_DESCRIPTOR);
        const lengthAt = data.length;
        data.push(0);
        for (let p = 0, next = 0; next !== -1 && data[lengthAt]! < Math.floor(255 / 4) * 4; p = next + 1) {
          if (data.length > SECTION_LENGTH - 4) throw new MpegTsMuxError('The PMT section cannot fit every language');
          next = bytes.indexOf(0x2c, p);
          const rest = bytes.length - p;
          if (rest !== 3 && (next === -1 || next !== p + 3)) continue;
          data.push(bytes[p]!, bytes[p + 1]!, bytes[p + 2]!, 0);
          data[lengthAt] = data[lengthAt]! + 4;
        }
        if (data[lengthAt] === 0) data.length -= 2;
      }
      const length = 0xf000 | (data.length - descriptorStart - 2);
      data[descriptorStart] = length >> 8;
      data[descriptorStart + 1] = length & 0xff;
    }
    this.writeSection1(this.pmt, PMT_TID, 1, Uint8Array.from(data));
  }

  private writeSdt(): void {
    const provider = this.providerName, name = this.serviceName;
    const data: number[] = [0xff, 0x01, 0xff, 0x00, 0x01, 0xfc];
    const descriptor = [SERVICE_DESCRIPTOR, 0, 0x01, ...provider, ...name];
    descriptor[1] = descriptor.length - 2;
    const list = (4 << 13) | descriptor.length;
    data.push(list >> 8, list & 0xff, ...descriptor);
    this.writeSection1(this.sdt, SDT_TID, 1, Uint8Array.from(data));
  }

  private retransmitSiInfo(forcePat: boolean, forceSdt: boolean, pcr: bigint | null): void {
    if ((pcr !== null && this.lastSdtTs === null) || (pcr !== null && pcr - this.lastSdtTs! >= this.sdtPeriod) || forceSdt) {
      if (pcr !== null) this.lastSdtTs = this.lastSdtTs === null || pcr > this.lastSdtTs ? pcr : this.lastSdtTs;
      this.writeSdt();
    }
    if ((pcr !== null && this.lastPatTs === null) || (pcr !== null && pcr - this.lastPatTs! >= this.patPeriod) || forcePat) {
      if (pcr !== null) this.lastPatTs = this.lastPatTs === null || pcr > this.lastPatTs ? pcr : this.lastPatTs;
      this.writePat();
      this.writePmt();
    }
  }

  /** mpegts_write_pes in VBR mode. */
  private writePes(stream: StreamState, payload: Uint8Array, pts: bigint | null, dts: bigint | null, key: boolean): void {
    const video = stream.config.codec === 'h264';
    let forcePat = video && key && !stream.prevPayloadKey, forceSdt = false;
    if (this.reemitPatPmt) {
      forcePat = true;
      forceSdt = true;
      this.reemitPatPmt = false;
    }
    let isStart = true, offset = 0, payloadSize = payload.length;
    while (payloadSize > 0) {
      const pcr = dts !== null ? (dts - this.delay) * SYSTEM_CLOCK_FREQUENCY_DIVISOR : null;
      this.retransmitSiInfo(forcePat, forceSdt, pcr);
      forcePat = false;
      forceSdt = false;
      let writePcr = false;
      if (stream.pcrPeriod && pcr !== null) {
        if (pcr - stream.lastPcr >= stream.pcrPeriod && isStart) {
          const a = pcr - stream.pcrPeriod, b = stream.lastPcr + stream.pcrPeriod;
          stream.lastPcr = a > b ? a : b;
          writePcr = true;
        }
      }
      const buf = new Uint8Array(TS_PACKET_SIZE);
      buf[0] = SYNC_BYTE;
      buf[1] = (stream.pid >> 8) | (isStart ? 0x40 : 0);
      buf[2] = stream.pid & 0xff;
      stream.cc = (stream.cc + 1) & 0xf;
      buf[3] = 0x10 | stream.cc;
      let q = 4;
      const setAfFlag = (flag: number) => {
        if ((buf[3]! & 0x20) === 0) {
          buf[3]! |= 0x20;
          buf[4] = 1;
          buf[5] = 0;
        }
        buf[5]! |= flag;
      };
      const payloadStart = () => (buf[3]! & 0x20 ? 5 + buf[4]! : 4);
      if (key && isStart && pts !== null) {
        if (stream.pcrPeriod) writePcr = true;
        setAfFlag(0x40);
        q = payloadStart();
      }
      if (writePcr) {
        setAfFlag(0x10);
        q = payloadStart();
        const value = pcr!;
        const low = value % SYSTEM_CLOCK_FREQUENCY_DIVISOR, high = value / SYSTEM_CLOCK_FREQUENCY_DIVISOR;
        const byte = (v: bigint) => Number(BigInt.asUintN(8, v));
        buf[q] = byte(high >> 25n);
        buf[q + 1] = byte(high >> 17n);
        buf[q + 2] = byte(high >> 9n);
        buf[q + 3] = byte(high >> 1n);
        buf[q + 4] = byte((high << 7n) | (low >> 8n) | 0x7en);
        buf[q + 5] = byte(low);
        buf[4]! += 6;
        q = payloadStart();
      }
      if (isStart) {
        buf[q++] = 0x00;
        buf[q++] = 0x00;
        buf[q++] = 0x01;
        buf[q++] = video ? STREAM_ID_VIDEO_STREAM_0 : STREAM_ID_AUDIO_STREAM_0;
        let headerLen = 0, flags = 0;
        if (pts !== null) { headerLen += 5; flags |= 0x80; }
        if (dts !== null && pts !== null && dts !== pts) { headerLen += 5; flags |= 0x40; }
        let len = payloadSize + headerLen + 3;
        if (len > 0xffff) len = 0;
        if (video) len = 0; // omit_video_pes_length defaults to 1
        buf[q++] = len >> 8;
        buf[q++] = len & 0xff;
        buf[q++] = 0x80;
        buf[q++] = flags;
        buf[q++] = headerLen;
        if (pts !== null) { writePts(buf, q, flags >> 6, pts); q += 5; }
        if (dts !== null && pts !== null && dts !== pts) { writePts(buf, q, 1, dts); q += 5; }
        isStart = false;
      }
      const headerLen = q;
      const len = Math.min(TS_PACKET_SIZE - headerLen, payloadSize);
      const stuffing = TS_PACKET_SIZE - headerLen - len;
      if (stuffing > 0) {
        if (buf[3]! & 0x20) {
          const afcLen = buf[4]! + 1;
          buf.copyWithin(4 + afcLen + stuffing, 4 + afcLen, headerLen);
          buf[4]! += stuffing;
          buf.fill(STUFFING_BYTE, 4 + afcLen, 4 + afcLen + stuffing);
        } else {
          buf.copyWithin(4 + stuffing, 4, headerLen);
          buf[3]! |= 0x20;
          buf[4] = stuffing - 1;
          if (stuffing >= 2) {
            buf[5] = 0x00;
            buf.fill(STUFFING_BYTE, 6, 6 + stuffing - 2);
          }
        }
      }
      buf.set(payload.subarray(offset, offset + len), TS_PACKET_SIZE - len);
      offset += len;
      payloadSize -= len;
      this.writeTsPacket(buf);
    }
    stream.prevPayloadKey = key;
  }

  /** av_write_frame(inner, pkt): auto-bsf check, then mpegts_write_packet_internal. */
  writePacket(index: number, packet: MpegTsPacket): void {
    const stream = this.streams[index];
    if (!stream) throw new MpegTsMuxError('Invalid MPEG-TS stream index');
    let data = packet.data;
    if (stream.config.codec === 'h264' && !stream.bitstreamChecked) {
      // mpegts_check_bitstream: h264_mp4toannexb when the first packet has no start code, or has a
      // three-byte one while the extradata is an AVCDecoderConfigurationRecord.
      const extradata = stream.extradata;
      if (data.length >= 5 && be32(data, 0) !== 1 && (be24(data, 0) !== 1 || (extradata.length > 0 && extradata[0] === 0x01))) {
        stream.bsf = new H264Mp4ToAnnexB(extradata, {maxOutputBytes: this.maxBsfOutputBytes});
        stream.extradata = stream.bsf.outputExtradata ?? new Uint8Array(0);
      }
      stream.bitstreamChecked = true;
    }
    if (stream.bsf) data = stream.bsf.filter(data);
    this.writePacketInternal(stream, data, packet.pts, packet.dts, packet.flags);
    stream.nbFrames++;
  }

  private writePacketInternal(stream: StreamState, input: Uint8Array, rawPts: bigint | null, rawDts: bigint | null, flags: number): void {
    const delay = this.delay * 2n, maxAudioDelay = this.delay / 2n;
    let pts = rawPts, dts = rawDts, buf = input;
    if (!this.firstDtsChecked && dts !== null) {
      this.firstPcr += dts * SYSTEM_CLOCK_FREQUENCY_DIVISOR;
      this.firstDtsChecked = true;
    }
    if (pts !== null) pts += delay;
    if (dts !== null) dts += delay;
    if (!stream.firstTimestampChecked && (pts === null || dts === null)) throw new MpegTsMuxError('first pts and dts value must be set');
    stream.firstTimestampChecked = true;
    if (stream.config.codec === 'h264') {
      if (input.length < 5 || (be32(input, 0) !== 1 && be24(input, 0) !== 1)) {
        if (!stream.nbFrames) throw new MpegTsMuxError("h264 bitstream malformed, no startcode found, use the video bitstream filter 'h264_mp4toannexb' to fix it ('-bsf:v h264_mp4toannexb' option with ffmpeg)");
      }
      const extradata = stream.extradata;
      let extradd = flags & AV_PKT_FLAG_KEY ? extradata.length : 0;
      if (extradd && be24(extradata, 0) > 1) extradd = 0;
      let p = 0, state = 0xffffffff, nalType: number, foundAud = -1, foundAudEnd = -1;
      const end = input.length;
      do {
        [p, state] = findStartCode(input, p, end, state);
        nalType = state & 0x1f;
        if (nalType === H264_NAL_SPS) extradd = 0;
        if (nalType === H264_NAL_AUD) {
          foundAud = Math.max(p - 4, 0);
          foundAudEnd = Math.min(p + 1, end);
        }
      } while (p < end && nalType !== H264_NAL_IDR_SLICE && nalType !== H264_NAL_SLICE && (extradd > 0 || foundAud < 0));
      if (nalType !== H264_NAL_IDR_SLICE) extradd = 0;
      if (foundAud < 0) {
        const out = new Uint8Array(input.length + 4 + 2 + extradd);
        out.set([0, 0, 0, 1, H264_NAL_AUD, 0xf0]);
        out.set(extradata.subarray(0, extradd), 6);
        out.set(input, 6 + extradd);
        buf = out;
      } else if (extradd !== 0) {
        const out = new Uint8Array(input.length + 1 + extradd);
        let at = 0;
        out[at++] = 0;
        out.set(input.subarray(foundAud, foundAudEnd), at); at += foundAudEnd - foundAud;
        out.set(extradata.subarray(0, extradd), at); at += extradd;
        out.set(input.subarray(0, foundAud), at); at += foundAud;
        out.set(input.subarray(foundAudEnd), at);
        buf = out;
      }
    } else {
      if (input.length < 2) throw new MpegTsMuxError('AAC packet too short');
      if ((((input[0]! << 8) | input[1]!) & 0xfff0) !== 0xfff0) {
        if (rawDts === null) throw new MpegTsMuxError('AAC packet without dts');
        // The nested adts muxer drops empty packets; a short AAC packet was refused above.
        buf = adtsFrame(stream.adts!, input);
      }
    }
    const size = buf.length;
    if (stream.payloadSize && (stream.payloadSize + size > this.pesPayloadSize ||
      (dts !== null && stream.payloadDts !== null && dts - stream.payloadDts >= maxAudioDelay))) {
      this.writePes(stream, stream.payload.subarray(0, stream.payloadSize), stream.payloadPts, stream.payloadDts, (stream.payloadFlags & AV_PKT_FLAG_KEY) !== 0);
      stream.payloadSize = 0;
    }
    if (stream.config.codec !== 'aac' || size > this.pesPayloadSize) {
      if (stream.payloadSize) throw new MpegTsMuxError('Unexpected buffered MPEG-TS payload');
      this.writePes(stream, buf, pts, dts, (flags & AV_PKT_FLAG_KEY) !== 0);
      return;
    }
    if (!stream.payloadSize) {
      stream.payloadPts = pts;
      stream.payloadDts = dts;
      stream.payloadFlags = flags;
    }
    stream.payload.set(buf, stream.payloadSize);
    stream.payloadSize += size;
  }

  /** mpegts_write_flush: av_write_frame(oc, NULL). */
  flush(): void {
    for (const stream of this.streams) {
      if (stream.payloadSize > 0) {
        this.writePes(stream, stream.payload.subarray(0, stream.payloadSize), stream.payloadPts, stream.payloadDts, (stream.payloadFlags & AV_PKT_FLAG_KEY) !== 0);
        stream.payloadSize = 0;
      }
    }
  }
}

function writePts(buf: Uint8Array, q: number, fourBits: number, pts: bigint): void {
  const bits = (shift: bigint, mask: bigint) => Number((pts >> shift) & mask);
  let value = (fourBits << 4) | (bits(30n, 7n) << 1) | 1;
  buf[q] = value & 0xff;
  value = (bits(15n, 0x7fffn) << 1) | 1;
  buf[q + 1] = value >> 8;
  buf[q + 2] = value & 0xff;
  value = (bits(0n, 0x7fffn) << 1) | 1;
  buf[q + 3] = value >> 8;
  buf[q + 4] = value & 0xff;
}
const be32 = (data: Uint8Array, at: number) => data.length < at + 4 ? -1 : ((data[at]! << 24) | (data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!) >>> 0;
const be24 = (data: Uint8Array, at: number) => data.length < at + 3 ? -1 : (data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!;
