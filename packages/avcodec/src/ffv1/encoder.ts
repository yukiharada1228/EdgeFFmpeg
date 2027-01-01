// SPDX-License-Identifier: LGPL-2.1-or-later
// FFV1 encoder adapted from pinned libavcodec/ffv1enc.c,
// ffv1enc_template.c, ffv1.c and put_golomb.h for the 8-bit planar YUV, gray
// and packed RGB32 subset. See NOTICE-FFV1 for provenance and scope.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {BitWriter, GrowableBytes, avCrc32Ieee, putSrGolomb} from './bytes.js';
import {RangeEncoder, defaultOneState} from './range-coder.js';
import {AC_GOLOMB_RICE, AC_RANGE_CUSTOM_TAB, AC_RANGE_DEFAULT_TAB, CONTEXT_SIZE, MAX_SLICES, ceilRShift, clearPlaneStates, fold, getContext, initPlaneStates, needNewSlices, newPlanes, predict, rgbBitsPerPlane, sliceGeometry} from './common.js';
import type {Ffv1Shared, PlaneContext, SliceGeometry} from './common.js';
import {log2Run, quant11, quant5, quant5_10bit, quant9_10bit, ver2State} from './tables.js';
import {ffv1PixelFormat} from './formats.js';
import type {Ffv1PixelFormat} from './formats.js';

/** Errors carry the Native AVERROR so command layers can reproduce exit statuses. */
export class Ffv1EncoderError extends Error {
  constructor(message: string, readonly averror: number) { super(message); }
}
export const AVERROR_EINVAL = -22, AVERROR_ENOSYS = -78, AVERROR_INVALIDDATA = -1094995529;

export interface Ffv1EncoderConfig {
  readonly width: number;
  readonly height: number;
  readonly pixelFormat: string;
  /** AVCodecContext.level; FF_LEVEL_UNKNOWN (-99) by default. */
  readonly level?: number;
  /** ffv1 `coder`: 0 rice, 1/2 range_tab, -2 range_def. */
  readonly coder?: number;
  /** ffv1 `context`: 0 or 1. */
  readonly context?: number;
  /** AVCodecContext.gop_size; the ffmpeg CLI default is 12. */
  readonly gopSize?: number;
  /** AVCodecContext.slices; 0 lets the encoder choose. */
  readonly slices?: number;
  /** ffv1 `slicecrc`: -1 auto, 0 off, 1 CRC. Value 2 needs version 4 and is refused. */
  readonly sliceCrc?: number;
  /** ffv1 `qtable`: -1 default, 0/2 quant9_10bit, 1 quant11 (upstream naming). */
  readonly qtable?: number;
  /** AVCodecContext.strict_std_compliance; -2 enables experimental version 2. */
  readonly strict?: number;
  readonly maxFrameBytes: number;
  readonly maxPacketBytes: number;
}
export interface Ffv1EncodeOptions {
  readonly sampleAspectRatio?: {readonly num: number; readonly den: number};
  readonly signal?: AbortSignal;
}
export interface Ffv1EncodedPacket { readonly data: Uint8Array; readonly keyFrame: boolean }
export interface Ffv1Encoder {
  readonly version: number;
  readonly microVersion: number;
  readonly coder: number;
  readonly sliceCount: number;
  readonly numHSlices: number;
  readonly numVSlices: number;
  readonly sliceCrc: number;
  /** Global header (CodecPrivate) for version 2+, null for versions 0/1. */
  readonly extradata: Uint8Array | null;
  encode(frame: VideoFrameData, options?: Ffv1EncodeOptions): Ffv1EncodedPacket;
}

interface EncoderSlice extends SliceGeometry { planes: PlaneContext[]; runIndex: number }
const int = (value: number | undefined, fallback: number, name: string, min: number, max: number): number => {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < min || v > max) throw new Ffv1EncoderError(`Invalid FFV1 ${name}: ${String(value)}`, AVERROR_EINVAL);
  return v;
};

export function createFfv1Encoder(config: Ffv1EncoderConfig): Ffv1Encoder {
  const {width, height} = config;
  for (const budget of [config.maxFrameBytes, config.maxPacketBytes]) if (!Number.isSafeInteger(budget) || budget < 1 || budget > 2147483647) throw new Ffv1EncoderError('Invalid FFV1 resource budget', AVERROR_EINVAL);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 32768 || height > 32768) throw new Ffv1EncoderError('Invalid FFV1 dimensions', AVERROR_INVALIDDATA);
  const maybeFormat = ffv1PixelFormat(config.pixelFormat);
  if (!maybeFormat) throw new Ffv1EncoderError(`FFV1 encoder pixel format ${config.pixelFormat} is not supported; only 8-bit yuv420p, yuv422p, yuv444p, yuva420p, gray, bgr0 and bgra are implemented`, AVERROR_ENOSYS);
  const format: Ffv1PixelFormat = maybeFormat;
  const level = int(config.level, -99, 'level', -99, 2147483647);
  let ac = int(config.coder, 0, 'coder', -2, 2);
  if (ac === -1) throw new Ffv1EncoderError('FFV1 coder -1 is not supported', AVERROR_EINVAL);
  if (ac === 1) ac = AC_RANGE_CUSTOM_TAB;
  else if (ac === -2) ac = AC_RANGE_DEFAULT_TAB;
  const contextModel = int(config.context, 0, 'context', 0, 1);
  const gopSize = int(config.gopSize, 12, 'gop size', 0, 2147483647);
  const slicesRequested = int(config.slices, 0, 'slices', 0, 2147483647);
  let ec = int(config.sliceCrc, -1, 'slicecrc', -1, 2);
  const qtable = int(config.qtable, -1, 'qtable', -1, 2);
  const strict = int(config.strict, 0, 'strict', -2, 2);
  const bitsPerRawSample = 8, transparency = format.transparency, chromaPlanes = format.chromaPlanes, colorspace = format.colorspace;
  // ff_ffv1_encode_init version selection.
  let version = 0;
  if (slicesRequested > 1) version = Math.max(version, 2);
  if (slicesRequested === 0 && level < 0 && width * height > 720 * 576) version = Math.max(version, 2);
  if (level <= 0 && version === 2) version = 3;
  if (level >= 0 && level <= 4) {
    if (level < version) throw new Ffv1EncoderError(`Version ${version} needed for requested features but ${level} requested`, AVERROR_EINVAL);
    version = level;
  } else if (version < 3) version = 3;
  if (ec < 0) ec = version >= 4 ? 2 : version >= 3 ? 1 : 0;
  if (ec === 1) version = Math.max(version, 3);
  if (ec === 2) version = Math.max(version, 4);
  if ((version === 2 || version > 3) && strict > -2) throw new Ffv1EncoderError('Version 2 or 4 needed for requested features but version 2 or 4 is experimental and not enabled', AVERROR_INVALIDDATA);
  if (version > 3) throw new Ffv1EncoderError('FFV1 version 4 encoding is not supported', AVERROR_ENOSYS);
  const stateTransition = new Uint8Array(256);
  for (let i = 1; i < 256; i++) stateTransition[i] = ac === AC_RANGE_CUSTOM_TAB ? ver2State[i]! : defaultOneState[i]!;
  const quantTables = [new Int16Array(5 * 256), new Int16Array(5 * 256)], contextCount = [0, 0];
  const eightBit = (qtable === -1 && bitsPerRawSample <= 8) || qtable === 1, a = eightBit ? quant11 : quant9_10bit, q5 = eightBit ? quant5 : quant5_10bit, n = eightBit ? 11 : 9;
  for (let i = 0; i < 256; i++) {
    quantTables[0]![i] = a[i]!; quantTables[0]![256 + i] = n * a[i]!; quantTables[0]![512 + i] = n * n * a[i]!;
    quantTables[1]![i] = a[i]!; quantTables[1]![256 + i] = n * a[i]!; quantTables[1]![512 + i] = n * n * q5[i]!;
    quantTables[1]![768 + i] = 5 * n * n * q5[i]!; quantTables[1]![1024 + i] = 5 * 5 * n * n * q5[i]!;
  }
  contextCount[0] = (n * n * n + 1) >> 1;
  contextCount[1] = (n * n * 5 * 5 * 5 + 1) >> 1;
  const planeCount = transparency ? 3 : 2;
  let numHSlices = 1, numVSlices = 1;
  const microVersion = version === 3 ? 4 : 0, combinedVersion = (version << 16) + microVersion;
  const shared: Ffv1Shared = {ac, planeCount, quantTableCount: 2, contextCount, quantTables, initialStates: [null, null], stateTransition};
  let extradata: Uint8Array | null = null;
  if (version > 1) {
    ({numHSlices, numVSlices} = determineSlices(width, height, format, slicesRequested, version, bitsPerRawSample));
    extradata = writeExtradata();
  }
  const geometry = sliceGeometry(combinedVersion, width, height, numHSlices, numVSlices, format.hShift, format.vShift);
  if (numHSlices * numVSlices > MAX_SLICES) throw new Ffv1EncoderError('Invalid FFV1 slice count', AVERROR_EINVAL);
  const slices: EncoderSlice[] = geometry.map(g => ({...g, planes: newPlanes(), runIndex: 0}));
  for (const slice of slices) {
    for (let i = 0; i < planeCount; i++) { slice.planes[i]!.quantTableIndex = contextModel; slice.planes[i]!.contextCount = contextCount[contextModel]!; }
    initPlaneStates(shared, slice.planes);
  }
  const sliceCount = slices.length;
  let pictureNumber = 0;
  const frameBytes = width * height * (transparency ? 2 : 1) + (chromaPlanes ? 2 * ceilRShift(width, format.hShift) * ceilRShift(height, format.vShift) : 0);
  if (frameBytes > config.maxFrameBytes) throw new Ffv1EncoderError('FFV1 frame exceeds maxFrameBytes', AVERROR_EINVAL);

  function writeQuantTable(c: RangeEncoder, table: Int16Array, offset: number): void {
    const state = new Uint8Array(CONTEXT_SIZE).fill(128);
    let last = 0, i = 1;
    for (; i < 128; i++) if (table[offset + i] !== table[offset + i - 1]) { c.putSymbol(state, 0, i - last - 1, false); last = i; }
    c.putSymbol(state, 0, i - last - 1, false);
  }
  function writeQuantTables(c: RangeEncoder, table: Int16Array): void { for (let i = 0; i < 5; i++) writeQuantTable(c, table, i * 256); }

  function writeExtradata(): Uint8Array {
    const sink = new GrowableBytes(10000 + 4 + (11 * 11 * 5 * 5 * 5 + 11 * 11 * 11) * 32), c = new RangeEncoder(sink, 0, 10000 + 4 + (11 * 11 * 5 * 5 * 5 + 11 * 11 * 11) * 32);
    c.buildDefaultStates();
    const state = new Uint8Array(CONTEXT_SIZE).fill(128);
    c.putSymbol(state, 0, version, false);
    if (version > 2) c.putSymbol(state, 0, microVersion, false);
    c.putSymbol(state, 0, ac, false);
    if (ac === AC_RANGE_CUSTOM_TAB) for (let i = 1; i < 256; i++) c.putSymbol(state, 0, stateTransition[i]! - c.oneState[i]!, true);
    c.putSymbol(state, 0, colorspace, false);
    c.putSymbol(state, 0, bitsPerRawSample, false);
    c.putBit(state, 0, chromaPlanes ? 1 : 0);
    c.putSymbol(state, 0, format.hShift, false);
    c.putSymbol(state, 0, format.vShift, false);
    c.putBit(state, 0, transparency ? 1 : 0);
    c.putSymbol(state, 0, numHSlices - 1, false);
    c.putSymbol(state, 0, numVSlices - 1, false);
    c.putSymbol(state, 0, 2, false);
    for (let i = 0; i < 2; i++) writeQuantTables(c, quantTables[i]!);
    for (let i = 0; i < 2; i++) c.putBit(state, 0, 0);
    if (version > 2) {
      c.putSymbol(state, 0, ec, false);
      c.putSymbol(state, 0, gopSize < 2 ? 1 : 0, false);
    }
    const size = c.terminate(0), out = new Uint8Array(size + 4);
    out.set(sink.view(0, size));
    new DataView(out.buffer).setUint32(size, avCrc32Ieee(0, out.subarray(0, size)), true);
    return out;
  }

  /** ff_ffv1_encode_buffer_size for versions <= 3. */
  function bufferSize(): number {
    const w = width + numHSlices, h = height + numVSlices;
    let maxsize = w * h * (1 + (transparency ? 1 : 0));
    if (chromaPlanes) maxsize += ceilRShift(w, format.hShift) * ceilRShift(h, format.vShift) * 2;
    maxsize += sliceCount * 800;
    maxsize += sliceCount * 2 * (width + height);
    maxsize *= 8 * (2 * bitsPerRawSample + 5);
    maxsize = Math.floor(maxsize / 8) + 16384;
    return Math.min(maxsize, 2147483647 - 64 - 32);
  }

  function encodeLine(slice: EncoderSlice, c: RangeEncoder, pb: BitWriter | null, w: number, sample: Int16Array, s0: number, s1: number, s2: number, planeIndex: number, bits: number): void {
    const p = slice.planes[planeIndex]!, quant = quantTables[p.quantTableIndex]!;
    let runIndex = slice.runIndex, runCount = 0, runMode = 0;
    if (bits === 0) return;
    if (ac !== AC_GOLOMB_RICE) { if (c.remaining() < w * 35) throw new Ffv1EncoderError('encoded Range Coder frame too large', AVERROR_INVALIDDATA); }
    else if (pb!.bytesLeft() < w * 4) throw new Ffv1EncoderError('encoded Golomb Rice frame too large', AVERROR_INVALIDDATA);
    for (let x = 0; x < w; x++) {
      let context = getContext(quant, sample, s0 + x, s1 + x, s2 + x), diff = sample[s0 + x]! - predict(sample, s0 + x, s1 + x);
      if (context < 0) { context = -context; diff = -diff; }
      diff = fold(diff, bits);
      if (ac !== AC_GOLOMB_RICE) c.putSymbol(p.state!, context * CONTEXT_SIZE, diff, true);
      else {
        if (context === 0) runMode = 1;
        if (runMode) {
          if (diff) {
            while (runCount >= 1 << log2Run[runIndex]!) { runCount -= 1 << log2Run[runIndex]!; runIndex++; pb!.put(1, 1); }
            pb!.put(1 + log2Run[runIndex]!, runCount);
            if (runIndex) runIndex--;
            runCount = 0;
            runMode = 0;
            if (diff > 0) diff--;
          } else runCount++;
        }
        if (runMode === 0) putVlcSymbol(pb!, p, context, diff, bits);
      }
    }
    if (runMode) {
      while (runCount >= 1 << log2Run[runIndex]!) { runCount -= 1 << log2Run[runIndex]!; runIndex++; pb!.put(1, 1); }
      if (runCount) pb!.put(1, 1);
    }
    slice.runIndex = runIndex;
  }

  function putVlcSymbol(pb: BitWriter, p: PlaneContext, context: number, v: number, bits: number): void {
    const vlc = p.vlc!;
    v = fold(v - vlc.bias[context]!, bits);
    const k = vlc.golombK(context), code = v ^ ((2 * vlc.drift[context]! + vlc.count[context]!) >> 31);
    putSrGolomb(pb, code, k, 12, bits);
    vlc.update(context, v);
  }

  function encodePlane(slice: EncoderSlice, c: RangeEncoder, pb: BitWriter | null, plane: Uint8Array, offset: number, w: number, h: number, stride: number, planeIndex: number, signal?: AbortSignal): void {
    const ring = contextModel ? 3 : 2, sample = new Int16Array(ring * (w + 6)), rows = [0, 0, 0];
    slice.runIndex = 0;
    for (let y = 0; y < h; y++) {
      if ((y & 63) === 0) signal?.throwIfAborted();
      for (let i = 0; i < ring; i++) rows[i] = (w + 6) * ((h + i - y) % ring) + 3;
      const s0 = rows[0]!, s1 = rows[1]!;
      sample[s0 - 1] = sample[s1]!;
      sample[s1 + w] = sample[s1 + w - 1]!;
      const row = offset + stride * y;
      for (let x = 0; x < w; x++) sample[s0 + x] = plane[row + x]!;
      encodeLine(slice, c, pb, w, sample, s0, s1, rows[2]!, planeIndex, 8);
    }
  }

  function encodeRgbFrame(slice: EncoderSlice, c: RangeEncoder, pb: BitWriter | null, plane: Uint8Array, offset: number, w: number, h: number, stride: number, signal?: AbortSignal): void {
    const ring = contextModel ? 3 : 2, sample = new Int16Array(ring * 4 * (w + 6)), rows: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const {bits, offset: rctOffset} = rgbBitsPerPlane(combinedVersion, transparency, bitsPerRawSample);
    slice.runIndex = 0;
    for (let y = 0; y < h; y++) {
      if ((y & 63) === 0) signal?.throwIfAborted();
      for (let i = 0; i < ring; i++) for (let p = 0; p < 4; p++) rows[p]![i] = p * ring * (w + 6) + ((h + i - y) % ring) * (w + 6) + 3;
      const row = offset + stride * y;
      for (let x = 0; x < w; x++) {
        let b = plane[row + x * 4]!, g = plane[row + x * 4 + 1]!, r = plane[row + x * 4 + 2]!;
        const alpha = plane[row + x * 4 + 3]!;
        b -= g;
        r -= g;
        g += (b + r) >> 2;
        b += rctOffset;
        r += rctOffset;
        sample[rows[0]![0]! + x] = g;
        sample[rows[1]![0]! + x] = b;
        sample[rows[2]![0]! + x] = r;
        sample[rows[3]![0]! + x] = alpha;
      }
      for (let p = 0; p < 3 + (transparency ? 1 : 0); p++) {
        const [s0, s1, s2] = rows[p]! as [number, number, number];
        sample[s0 - 1] = sample[s1]!;
        sample[s1 + w] = sample[s1 + w - 1]!;
        encodeLine(slice, c, pb, w, sample, s0, s1, s2, (p + 1) >> 1, bits[p]!);
      }
    }
  }

  function encodeSliceHeader(slice: EncoderSlice, c: RangeEncoder, sar: {num: number; den: number}): void {
    const state = new Uint8Array(CONTEXT_SIZE).fill(128);
    c.putSymbol(state, 0, slice.sx, false);
    c.putSymbol(state, 0, slice.sy, false);
    c.putSymbol(state, 0, 0, false);
    c.putSymbol(state, 0, 0, false);
    for (let j = 0; j < planeCount; j++) c.putSymbol(state, 0, slice.planes[j]!.quantTableIndex, false);
    c.putSymbol(state, 0, 3, false);
    c.putSymbol(state, 0, sar.num, false);
    c.putSymbol(state, 0, sar.den, false);
  }

  function writeHeader(c: RangeEncoder): void {
    const state = new Uint8Array(CONTEXT_SIZE).fill(128);
    if (version < 2) {
      c.putSymbol(state, 0, version, false);
      c.putSymbol(state, 0, ac, false);
      if (ac === AC_RANGE_CUSTOM_TAB) for (let i = 1; i < 256; i++) c.putSymbol(state, 0, stateTransition[i]! - c.oneState[i]!, true);
      c.putSymbol(state, 0, colorspace, false);
      if (version > 0) c.putSymbol(state, 0, bitsPerRawSample, false);
      c.putBit(state, 0, chromaPlanes ? 1 : 0);
      c.putSymbol(state, 0, format.hShift, false);
      c.putSymbol(state, 0, format.vShift, false);
      c.putBit(state, 0, transparency ? 1 : 0);
      writeQuantTables(c, quantTables[contextModel]!);
    } else if (version < 3) {
      c.putSymbol(state, 0, sliceCount, false);
      for (const fs of slices) {
        c.putSymbol(state, 0, Math.floor((fs.x + 1) * numHSlices / width), false);
        c.putSymbol(state, 0, Math.floor((fs.y + 1) * numVSlices / height), false);
        c.putSymbol(state, 0, Math.floor((fs.width + 1) * numHSlices / width) - 1, false);
        c.putSymbol(state, 0, Math.floor((fs.height + 1) * numVSlices / height) - 1, false);
        for (let j = 0; j < planeCount; j++) c.putSymbol(state, 0, fs.planes[j]!.quantTableIndex, false);
      }
    }
  }

  function encode(frame: VideoFrameData, options: Ffv1EncodeOptions = {}): Ffv1EncodedPacket {
    const signal = options.signal;
    signal?.throwIfAborted();
    const planes = validateFrame(frame, width, height, format);
    const sar = options.sampleAspectRatio ?? {num: 0, den: 1};
    if (!Number.isInteger(sar.num) || !Number.isInteger(sar.den) || sar.num < 0 || sar.den < 0 || sar.num > 2147483647 || sar.den > 2147483647) throw new Ffv1EncoderError('Invalid FFV1 sample aspect ratio', AVERROR_EINVAL);
    const size = bufferSize(), len = Math.floor(size / sliceCount);
    const keyFrame = gopSize === 0 || pictureNumber % gopSize === 0;
    const outputs: {sink: GrowableBytes; bytes: number}[] = [];
    for (let index = 0; index < sliceCount; index++) {
      signal?.throwIfAborted();
      const slice = slices[index]!, sink = new GrowableBytes(config.maxPacketBytes), c = new RangeEncoder(sink, 0, len);
      c.buildDefaultStates();
      if (index === 0) {
        const keystate = Uint8Array.of(128);
        c.putBit(keystate, 0, keyFrame ? 1 : 0);
        if (keyFrame) writeHeader(c);
      }
      if (ac === AC_RANGE_CUSTOM_TAB) c.applyTransition(stateTransition);
      // encode_slice
      if (keyFrame) clearPlaneStates(shared, slice.planes);
      if (version > 2) encodeSliceHeader(slice, c, sar);
      let acByteCount = 0, pb: BitWriter | null = null;
      if (ac === AC_GOLOMB_RICE) {
        acByteCount = version > 2 || (!slice.x && !slice.y) ? c.terminate(version > 2 ? 1 : 0) : 0;
        pb = new BitWriter(sink, acByteCount, len - acByteCount);
      }
      if (colorspace === 0) {
        const cx = slice.x >> format.hShift, cy = slice.y >> format.vShift, cw = ceilRShift(slice.width, format.hShift), ch = ceilRShift(slice.height, format.vShift);
        encodePlane(slice, c, pb, planes[0]!.data, planes[0]!.offset + slice.x + slice.y * planes[0]!.stride, slice.width, slice.height, planes[0]!.stride, 0, signal);
        if (chromaPlanes) {
          encodePlane(slice, c, pb, planes[1]!.data, planes[1]!.offset + cx + cy * planes[1]!.stride, cw, ch, planes[1]!.stride, 1, signal);
          encodePlane(slice, c, pb, planes[2]!.data, planes[2]!.offset + cx + cy * planes[2]!.stride, cw, ch, planes[2]!.stride, 1, signal);
        }
        if (transparency) encodePlane(slice, c, pb, planes[3]!.data, planes[3]!.offset + slice.x + slice.y * planes[3]!.stride, slice.width, slice.height, planes[3]!.stride, 2, signal);
      } else encodeRgbFrame(slice, c, pb, planes[0]!.data, planes[0]!.offset + 4 * slice.x + slice.y * planes[0]!.stride, slice.width, slice.height, planes[0]!.stride, signal);
      if (ac !== AC_GOLOMB_RICE) acByteCount = c.terminate(1);
      else acByteCount += pb!.flush();
      outputs.push({sink, bytes: acByteCount});
    }
    let total = 0;
    for (let i = 0; i < sliceCount; i++) total += outputs[i]!.bytes + (i > 0 || version > 2 ? 3 : 0) + (ec ? 5 : 0);
    if (total > config.maxPacketBytes) throw new Ffv1EncoderError('FFV1 packet exceeds maxPacketBytes', AVERROR_EINVAL);
    const data = new Uint8Array(total);
    let at = 0;
    for (let i = 0; i < sliceCount; i++) {
      const {sink, bytes} = outputs[i]!, begin = at;
      if (bytes >= len) throw new Ffv1EncoderError('FFV1 slice exceeds its Native packet share', AVERROR_INVALIDDATA);
      data.set(sink.view(0, bytes), at);
      at += bytes;
      if (i > 0 || version > 2) { data[at++] = bytes >>> 16; data[at++] = (bytes >>> 8) & 255; data[at++] = bytes & 255; }
      if (ec) {
        data[at++] = 0;
        new DataView(data.buffer).setUint32(at, avCrc32Ieee(0, data.subarray(begin, at)), true);
        at += 4;
      }
    }
    pictureNumber++;
    return {data, keyFrame};
  }

  return Object.freeze({version, microVersion, coder: ac, sliceCount, numHSlices, numVSlices, sliceCrc: ec, extradata, encode});
}

/** ff_ffv1_encode_determine_slices (no Bayer). */
function determineSlices(width: number, height: number, format: Ffv1PixelFormat, slices: number, version: number, bits: number): {numHSlices: number; numVSlices: number} {
  const planeCount = 1 + 2 * (format.chromaPlanes ? 1 : 0) + (format.transparency ? 1 : 0);
  const maxH = ceilRShift(width, format.hShift), maxV = ceilRShift(height, format.vShift);
  let numV = width > 352 || height > 288 || !slices ? 2 : 1;
  numV = Math.min(numV, maxV);
  for (; numV <= 32; numV++) {
    for (let numH = numV; numH <= 2 * numV; numH++) {
      const maxw = Math.floor((width + numH - 1) / numH), maxh = Math.floor((height + numV - 1) / numV);
      if (numH > maxH || numV > maxV) continue;
      if (maxw * maxh * (bits + 1) * planeCount > 8 << 24) continue;
      if (version < 4 && (needNewSlices(width, numH, format.hShift) || needNewSlices(height, numV, format.vShift))) continue;
      if (slices === numH * numV && slices <= MAX_SLICES) return {numHSlices: numH, numVSlices: numV};
      if (maxw * maxh > 360 * 288) continue;
      if (!slices) return {numHSlices: numH, numVSlices: numV};
    }
  }
  throw new Ffv1EncoderError(`Unsupported number ${slices} of slices requested, please specify a supported number with -slices (ex:4,6,9,12,16, ...)`, AVERROR_ENOSYS);
}

interface PlaneView { data: Uint8Array; offset: number; stride: number }
function validateFrame(frame: VideoFrameData, width: number, height: number, format: Ffv1PixelFormat): PlaneView[] {
  if (frame.width !== width || frame.height !== height || frame.pixelFormat !== format.name) throw new Ffv1EncoderError('FFV1 frame geometry or pixel format changed after encoder initialization', AVERROR_EINVAL);
  if (!Array.isArray(frame.planes) || frame.planes.length !== format.planes.length || !Array.isArray(frame.linesizes) || frame.linesizes.length < format.planes.length) throw new Ffv1EncoderError('Malformed FFV1 input frame planes', AVERROR_EINVAL);
  return format.planes.map((shape, index) => {
    const data = frame.planes[index]!, stride = frame.linesizes[index]!, rowBytes = shape.bytesPerPixel * ceilRShift(width, shape.hShift), rows = ceilRShift(height, shape.vShift);
    if (!(data instanceof Uint8Array) || !Number.isSafeInteger(stride) || stride < rowBytes || data.length < stride * (rows - 1) + rowBytes) throw new Ffv1EncoderError('Malformed FFV1 input frame storage', AVERROR_EINVAL);
    return {data, offset: 0, stride};
  });
}
