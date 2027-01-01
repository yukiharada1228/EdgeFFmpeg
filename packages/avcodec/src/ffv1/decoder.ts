// SPDX-License-Identifier: LGPL-2.1-or-later
// FFV1 decoder adapted from pinned libavcodec/ffv1dec.c, ffv1dec_template.c,
// ffv1_parse.c, ffv1.c and golomb.h for 8-bit planar YUV, gray and packed
// RGB32 streams of versions 0-3. See NOTICE-FFV1 for provenance and scope.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {BitReader, avCrc32Ieee, getSrGolomb} from './bytes.js';
import {Ffv1DataError, RangeDecoder, defaultOneState} from './range-coder.js';
import {AC_GOLOMB_RICE, AC_RANGE_CUSTOM_TAB, CONTEXT_SIZE, MAX_QUANT_TABLES, MAX_SLICES, ceilRShift, clearPlaneStates, fold, getContext, initPlaneStates, newPlanes, predict, rgbBitsPerPlane, sliceCoord, sliceGeometry} from './common.js';
import type {Ffv1Shared, PlaneContext, SliceGeometry} from './common.js';
import {ffv1DecodedFormat} from './formats.js';
import type {Ffv1PixelFormat} from './formats.js';
import {log2Run} from './tables.js';

export {Ffv1DataError} from './range-coder.js';
/** Stream features outside the implemented 8-bit subset (Native may support them). */
export class Ffv1UnsupportedError extends Error {}

export interface Ffv1DecoderConfig {
  readonly width: number;
  readonly height: number;
  /** Container CodecPrivate / extradata (required for versions 2+). */
  readonly extradata?: Uint8Array | null;
  /** AVCodecContext.bits_per_raw_sample from the container (version 0 streams only). */
  readonly bitsPerRawSample?: number;
  readonly maxFrameBytes: number;
  readonly maxPacketBytes: number;
}
export interface Ffv1DecodeOptions { readonly signal?: AbortSignal }
export interface Ffv1DecodedFrame extends VideoFrameData {
  readonly keyFrame: boolean;
  /** Slice-header SAR for version 3 streams; null when the stream does not carry it. */
  readonly sampleAspectRatio: {readonly num: number; readonly den: number} | null;
}
export interface Ffv1Decoder {
  readonly version: number;
  readonly microVersion: number;
  decode(data: Uint8Array, options?: Ffv1DecodeOptions): Ffv1DecodedFrame;
}

interface DecoderSlice extends SliceGeometry { planes: PlaneContext[]; runIndex: number; start: number; end: number }
interface Context extends Ffv1Shared {
  version: number;
  microVersion: number;
  combinedVersion: number;
  colorspace: number;
  bitsPerRawSample: number;
  chromaPlanes: boolean;
  hShift: number;
  vShift: number;
  transparency: boolean;
  numHSlices: number;
  numVSlices: number;
  ec: number;
  crcref: number;
  format: Ffv1PixelFormat | null;
}

const invalid = (message: string): never => { throw new Ffv1DataError(message); };
const unsupported = (message: string): never => { throw new Ffv1UnsupportedError(message); };

/** read_quant_table / ff_ffv1_read_quant_tables into a flattened [5][256] table. */
function readQuantTables(c: RangeDecoder, table: Int16Array): number {
  let contextCount = 1;
  for (let t = 0; t < 5; t++) {
    const state = new Uint8Array(CONTEXT_SIZE).fill(128), base = t * 256, scale = contextCount;
    let i = 0, v = 0;
    for (; i < 128; v++) {
      const len = (c.getSymbol(state, 0, false) + 1) >>> 0;
      if (len > 128 - i || !len) invalid('read_quant_table error');
      for (let n = 0; n < len; n++) table[base + i++] = scale * v;
    }
    for (i = 1; i < 128; i++) table[base + 256 - i] = -table[base + i]!;
    table[base + 128] = -table[base + 127]!;
    contextCount *= 2 * v - 1;
    if (contextCount > 32768) invalid('read_quant_table error');
  }
  return (contextCount + 1) >> 1;
}

export function createFfv1Decoder(config: Ffv1DecoderConfig): Ffv1Decoder {
  const {width, height} = config;
  for (const budget of [config.maxFrameBytes, config.maxPacketBytes]) if (!Number.isSafeInteger(budget) || budget < 1 || budget > 2147483647) throw new RangeError('Invalid FFV1 resource budget');
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 32768 || height > 32768) invalid('Invalid FFV1 dimensions');
  const f: Context = {
    ac: 0, planeCount: 0, quantTableCount: 0, contextCount: [], quantTables: Array.from({length: MAX_QUANT_TABLES}, () => new Int16Array(5 * 256)), initialStates: [], stateTransition: new Uint8Array(256),
    version: 0, microVersion: 0, combinedVersion: 0, colorspace: 0, bitsPerRawSample: config.bitsPerRawSample ?? 0, chromaPlanes: false, hShift: 0, vShift: 0, transparency: false, numHSlices: 1, numVSlices: 1, ec: 0, crcref: 0, format: null
  };
  if (config.extradata && config.extradata.length > 0) readExtraHeader(config.extradata);
  const geometry = sliceGeometry(f.combinedVersion, width, height, f.numHSlices, f.numVSlices, f.hShift, f.vShift);
  const maxSliceCount = geometry.length;
  const slices: DecoderSlice[] = geometry.map(g => ({...g, planes: newPlanes(), runIndex: 0, start: 0, end: 0}));
  let sliceCount = 0, keyFrameOk = false;
  // Without a keyframe header, version 2+ streams still need the extradata pixel format.
  if (f.version >= 2) parseHeaderFormat();

  function readExtraHeader(extradata: Uint8Array): void {
    const c = new RangeDecoder(extradata, 0, extradata.length);
    c.buildDefaultStates();
    const state = new Uint8Array(CONTEXT_SIZE).fill(128), state2 = Array.from({length: CONTEXT_SIZE}, () => new Uint8Array(CONTEXT_SIZE).fill(128));
    f.version = c.getSymbol(state, 0, false);
    if (f.version < 2) invalid('Invalid version in global header');
    if (f.version > 4) unsupported(`unsupported version ${f.version}`);
    if (f.version > 3) unsupported('FFV1 version 4 decoding is not supported');
    f.combinedVersion = f.version << 16;
    if (f.version > 2) {
      c.end -= 4;
      f.microVersion = c.getSymbol(state, 0, false);
      if (f.microVersion < 0 || f.microVersion > 65535) invalid('Invalid FFV1 micro version');
      f.combinedVersion += f.microVersion;
    }
    f.ac = c.getSymbol(state, 0, false);
    if (f.ac === AC_RANGE_CUSTOM_TAB) for (let i = 1; i < 256; i++) f.stateTransition[i] = c.getSymbol(state, 0, true) + c.oneState[i]!;
    else for (let i = 1; i < 256; i++) f.stateTransition[i] = defaultOneState[i]!;
    f.colorspace = c.getSymbol(state, 0, false);
    f.bitsPerRawSample = c.getSymbol(state, 0, false);
    f.chromaPlanes = c.getBit(state, 0) === 1;
    f.hShift = c.getSymbol(state, 0, false);
    f.vShift = c.getSymbol(state, 0, false);
    f.transparency = c.getBit(state, 0) === 1;
    if (f.colorspace === 2) unsupported('FFV1 Bayer streams are not supported');
    f.planeCount = 1 + (f.chromaPlanes || f.version < 4 ? 1 : 0) + (f.transparency ? 1 : 0);
    f.numHSlices = 1 + c.getSymbol(state, 0, false);
    f.numVSlices = 1 + c.getSymbol(state, 0, false);
    if (f.hShift >>> 0 > 4 || f.vShift >>> 0 > 4) invalid(`chroma shift parameters ${f.hShift} ${f.vShift} are invalid`);
    if (f.numHSlices >>> 0 > width || !f.numHSlices || f.numVSlices >>> 0 > height || !f.numVSlices) invalid('slice count invalid');
    if (f.numHSlices > Math.floor(MAX_SLICES / f.numVSlices)) unsupported('slice count unsupported');
    f.quantTableCount = c.getSymbol(state, 0, false);
    if (f.quantTableCount >>> 0 > MAX_QUANT_TABLES || !f.quantTableCount) invalid(`quant table count ${f.quantTableCount} is invalid`);
    for (let i = 0; i < f.quantTableCount; i++) f.contextCount[i] = readQuantTables(c, f.quantTables[i]!);
    for (let i = 0; i < f.quantTableCount; i++) {
      const initial = new Uint8Array(f.contextCount[i]! * CONTEXT_SIZE).fill(128);
      if (c.getBit(state, 0)) {
        for (let j = 0; j < f.contextCount[i]!; j++) for (let k = 0; k < CONTEXT_SIZE; k++) {
          const pred = j ? initial[(j - 1) * CONTEXT_SIZE + k]! : 128;
          initial[j * CONTEXT_SIZE + k] = (pred + c.getSymbol(state2[k]!, 0, true)) & 0xFF;
        }
      }
      f.initialStates[i] = initial;
    }
    if (f.version > 2) {
      f.ec = c.getSymbol(state, 0, false);
      if (f.ec >= 2) f.crcref = 0x7a8c4079;
      if (f.combinedVersion >= 0x30003) c.getSymbol(state, 0, false);
    }
    if (f.version > 2) {
      const v = avCrc32Ieee(f.crcref, extradata);
      if (v !== f.crcref || extradata.length < 4) invalid(`CRC mismatch ${v.toString(16).toUpperCase()}!`);
    }
  }

  /** ff_ffv1_parse_header pixel-format selection (8-bit subset). */
  function parseHeaderFormat(): void {
    if (f.bitsPerRawSample > 8) unsupported(`FFV1 ${f.bitsPerRawSample}-bit streams are not supported`);
    if (f.colorspace === 1 && (f.hShift || f.vShift)) unsupported('chroma subsampling not supported in this colorspace');
    if (f.colorspace > 1) unsupported('colorspace not supported');
    const format = ffv1DecodedFormat(f.colorspace, f.chromaPlanes, f.transparency, f.hShift, f.vShift);
    if (!format) unsupported('FFV1 pixel format outside the implemented 8-bit subset');
    f.format = format;
  }

  function readHeader(c: RangeDecoder): void {
    const state = new Uint8Array(CONTEXT_SIZE).fill(128);
    if (f.version < 2) {
      const v = c.getSymbol(state, 0, false) >>> 0;
      if (v >= 2) invalid(`invalid version ${v} in ver01 header`);
      f.version = v;
      f.ac = c.getSymbol(state, 0, false);
      if (f.ac === AC_RANGE_CUSTOM_TAB) {
        for (let i = 1; i < 256; i++) {
          const st = c.getSymbol(state, 0, true) + c.oneState[i]!;
          if (st < 1 || st > 255) invalid(`invalid state transition ${st}`);
          f.stateTransition[i] = st;
        }
      } else for (let i = 1; i < 256; i++) f.stateTransition[i] = defaultOneState[i]!;
      const colorspace = c.getSymbol(state, 0, false), bits = f.version > 0 ? c.getSymbol(state, 0, false) : (config.bitsPerRawSample ?? 0);
      const chromaPlanes = c.getBit(state, 0) === 1, hShift = c.getSymbol(state, 0, false), vShift = c.getSymbol(state, 0, false), transparency = c.getBit(state, 0) === 1;
      if (f.planeCount && (colorspace !== f.colorspace || bits !== f.bitsPerRawSample || chromaPlanes !== f.chromaPlanes || hShift !== f.hShift || vShift !== f.vShift || transparency !== f.transparency)) invalid('Invalid change of global parameters');
      if (hShift >>> 0 > 4 || vShift >>> 0 > 4) invalid(`chroma shift parameters ${hShift} ${vShift} are invalid`);
      Object.assign(f, {colorspace, bitsPerRawSample: bits, chromaPlanes, hShift, vShift, transparency, planeCount: 2 + (transparency ? 1 : 0)});
    }
    parseHeaderFormat();
    let contextCount = -1;
    if (f.version < 2) {
      contextCount = readQuantTables(c, f.quantTables[0]!);
      sliceCount = maxSliceCount;
    } else if (f.version < 3) sliceCount = c.getSymbol(state, 0, false);
    else {
      const trailer = 3 + 5 * (f.ec ? 1 : 0);
      let p = c.end;
      for (sliceCount = 0; sliceCount < MAX_SLICES && trailer < p - c.start; sliceCount++) {
        const size = (c.data[p - trailer]! << 16) | (c.data[p - trailer + 1]! << 8) | c.data[p - trailer + 2]!;
        if (size + trailer > p - c.start) break;
        p -= size + trailer;
      }
    }
    if (sliceCount > MAX_SLICES || sliceCount <= 0 || sliceCount > maxSliceCount) invalid(`slice count ${sliceCount} is invalid (max=${maxSliceCount})`);
    for (let j = 0; j < sliceCount; j++) {
      const sc = slices[j]!;
      if (f.version === 2) {
        const sx = c.getSymbol(state, 0, false), sy = c.getSymbol(state, 0, false), sw = c.getSymbol(state, 0, false) + 1, sh = c.getSymbol(state, 0, false) + 1;
        if (sx < 0 || sy < 0 || sw <= 0 || sh <= 0) invalid('Invalid FFV1 slice position');
        if (sx > f.numHSlices - sw || sy > f.numVSlices - sh) invalid('Invalid FFV1 slice position');
        sc.x = Math.floor(sx * width / f.numHSlices);
        sc.y = Math.floor(sy * height / f.numVSlices);
        sc.width = Math.floor((sx + sw) * width / f.numHSlices) - sc.x;
        sc.height = Math.floor((sy + sh) * height / f.numVSlices) - sc.y;
      }
      sc.planes = newPlanes();
      for (let i = 0; i < f.planeCount; i++) {
        const p = sc.planes[i]!;
        if (f.version === 2) {
          const idx = c.getSymbol(state, 0, false);
          if (idx >>> 0 >= f.quantTableCount) invalid('quant_table_index out of range');
          p.quantTableIndex = idx;
          contextCount = f.contextCount[idx]!;
        }
        if (f.version <= 2) p.contextCount = contextCount;
      }
    }
  }

  function decodeSliceHeader(sc: DecoderSlice, c: RangeDecoder): {num: number; den: number} {
    const state = new Uint8Array(CONTEXT_SIZE).fill(128);
    const sx = c.getSymbol(state, 0, false), sy = c.getSymbol(state, 0, false), sw = (c.getSymbol(state, 0, false) + 1) | 0, sh = (c.getSymbol(state, 0, false) + 1) | 0;
    if (sx < 0 || sy < 0 || sw <= 0 || sh <= 0) invalid('Invalid FFV1 slice header');
    if (sx > f.numHSlices - sw || sy > f.numVSlices - sh) invalid('Invalid FFV1 slice header');
    sc.x = sliceCoord(f.combinedVersion, width, sx, f.numHSlices, f.hShift);
    sc.y = sliceCoord(f.combinedVersion, height, sy, f.numVSlices, f.vShift);
    sc.width = sliceCoord(f.combinedVersion, width, sx + sw, f.numHSlices, f.hShift) - sc.x;
    sc.height = sliceCoord(f.combinedVersion, height, sy + sh, f.numVSlices, f.vShift) - sc.y;
    if (f.ac === AC_GOLOMB_RICE && sc.width >= 1 << 23) invalid('Invalid FFV1 slice width');
    for (let i = 0; i < f.planeCount; i++) {
      const p = sc.planes[i]!, idx = c.getSymbol(state, 0, false);
      if (idx >>> 0 >= f.quantTableCount) invalid('quant_table_index out of range');
      p.quantTableIndex = idx;
      const count = f.contextCount[idx]!;
      if (p.contextCount < count) { p.state = null; p.vlc = null; }
      p.contextCount = count;
    }
    c.getSymbol(state, 0, false);
    let num = c.getSymbol(state, 0, false) | 0, den = c.getSymbol(state, 0, false) | 0;
    // av_image_check_sar: invalid ratios are ignored as 0/1.
    let valid = den > 0 && num >= 0;
    if (valid && num && num !== den) valid = (num < den ? Math.floor(width * num / den) : Math.floor(height * den / num)) > 0;
    if (!valid) { num = 0; den = 1; }
    return {num, den};
  }

  function decode(data: Uint8Array, options: Ffv1DecodeOptions = {}): Ffv1DecodedFrame {
    const signal = options.signal;
    signal?.throwIfAborted();
    if (!(data instanceof Uint8Array) || data.length < 1 || data.length > config.maxPacketBytes) invalid('Invalid FFV1 packet size or budget');
    // decode_header
    const c = new RangeDecoder(data, 0, data.length);
    c.buildDefaultStates();
    const keystate = Uint8Array.of(128);
    let keyFrame: boolean;
    if (c.getBit(keystate, 0)) { keyFrame = true; keyFrameOk = false; readHeader(c); keyFrameOk = true; }
    else { if (!keyFrameOk) invalid('Cannot decode non-keyframe without valid keyframe'); keyFrame = false; }
    if (f.ac !== AC_GOLOMB_RICE) { if (data.length < Math.floor(width * height / (128 * 8))) invalid('FFV1 packet too small'); }
    else {
      const s = 1 + Math.floor(width / (1 << 23));
      let w = Math.floor(width / s), i = 0;
      for (; w > 1 << log2Run[i]!; i++) w -= log2Run[i]!;
      if (data.length < Math.floor((height + i + 6) / 8) * s) invalid('FFV1 packet too small');
    }
    const format = f.format!;
    const frameBytes = format.planes.reduce((sum, shape) => sum + shape.bytesPerPixel * ceilRShift(width, shape.hShift) * ceilRShift(height, shape.vShift), 0);
    if (frameBytes > config.maxFrameBytes) throw new RangeError('FFV1 frame exceeds maxFrameBytes');
    const planes = format.planes.map(shape => new Uint8Array(shape.bytesPerPixel * ceilRShift(width, shape.hShift) * ceilRShift(height, shape.vShift)));
    const linesizes = format.planes.map(shape => shape.bytesPerPixel * ceilRShift(width, shape.hShift));
    // decode_slices: locate slices from the end.
    let bufEnd = data.length;
    const coders: RangeDecoder[] = [];
    for (let i = sliceCount - 1; i >= 0; i--) {
      let v = bufEnd;
      if (i || f.version > 2) {
        const trailer = 3 + 5 * (f.ec ? 1 : 0);
        v = trailer > bufEnd ? 2147483647 : ((data[bufEnd - trailer]! << 16) | (data[bufEnd - trailer + 1]! << 8) | data[bufEnd - trailer + 2]!) + trailer;
      }
      if (bufEnd < v) invalid('Slice pointer chain broken');
      const pos = i ? bufEnd - v : 0, len = v;
      bufEnd -= len;
      if (f.ec) {
        const crc = avCrc32Ieee(f.crcref, data.subarray(pos, pos + len));
        if (crc !== f.crcref) invalid(`slice CRC mismatch ${crc.toString(16).toUpperCase()}!`);
      }
      if (i) { const sc = new RangeDecoder(data, pos, pos + len); sc.buildDefaultStates(); coders[i] = sc; }
      else { c.end = pos + len; coders[0] = c; }
    }
    let sar: {num: number; den: number} | null = null;
    for (let i = 0; i < sliceCount; i++) {
      signal?.throwIfAborted();
      const slice = slices[i]!, rc = coders[i]!;
      if (f.version > 2) {
        initPlaneStates(f, slice.planes);
        if (f.ac === AC_RANGE_CUSTOM_TAB) rc.applyTransition(f.stateTransition);
        sar = decodeSliceHeader(slice, rc);
      }
      initPlaneStates(f, slice.planes);
      if (f.ac === AC_RANGE_CUSTOM_TAB) rc.applyTransition(f.stateTransition);
      if (keyFrame) clearPlaneStates(f, slice.planes);
      decodeSlice(slice, rc, planes, linesizes, format, signal);
    }
    return {width, height, pixelFormat: format.name, planes, linesizes, pts: null, metadata: {}, keyFrame, sampleAspectRatio: sar};
  }

  function decodeSlice(sc: DecoderSlice, c: RangeDecoder, planes: Uint8Array[], linesizes: number[], format: Ffv1PixelFormat, signal?: AbortSignal): void {
    let gb: BitReader | null = null;
    if (f.ac === AC_GOLOMB_RICE) {
      if (f.combinedVersion >= 0x30002) c.getBit(Uint8Array.of(129), 0);
      const acByteCount = f.version > 2 || (!sc.x && !sc.y) ? c.position - c.start - 1 : 0;
      gb = new BitReader(c.data, c.start + acByteCount, c.end - c.start - acByteCount);
    }
    if (!sc.width || !sc.height) invalid('Invalid FFV1 slice geometry');
    if (sc.x + sc.width > width || sc.y + sc.height > height) invalid('Invalid FFV1 slice geometry');
    if (f.colorspace === 0) {
      const cw = ceilRShift(sc.width, f.hShift), ch = ceilRShift(sc.height, f.vShift), cx = sc.x >> f.hShift, cy = sc.y >> f.vShift;
      decodePlane(sc, c, gb, planes[0]!, sc.x + sc.y * linesizes[0]!, sc.width, sc.height, linesizes[0]!, 0, signal);
      if (f.chromaPlanes) {
        decodePlane(sc, c, gb, planes[1]!, cx + cy * linesizes[1]!, cw, ch, linesizes[1]!, 1, signal);
        decodePlane(sc, c, gb, planes[2]!, cx + cy * linesizes[2]!, cw, ch, linesizes[2]!, 1, signal);
      }
      if (f.transparency) decodePlane(sc, c, gb, planes[format.planes.length - 1]!, sc.x + sc.y * linesizes[3]!, sc.width, sc.height, linesizes[3]!, 2, signal);
    } else decodeRgbFrame(sc, c, gb, planes[0]!, 4 * sc.x + sc.y * linesizes[0]!, sc.width, sc.height, linesizes[0]!, signal);
    if (f.ac !== AC_GOLOMB_RICE && f.version > 2) {
      c.getBit(Uint8Array.of(129), 0);
      const v = c.end - c.position - 2 - 5 * (f.ec ? 1 : 0);
      if (v) invalid(`bytestream end mismatching by ${v}`);
    }
  }

  function isInputEnd(c: RangeDecoder, gb: BitReader | null): boolean {
    if (f.ac !== AC_GOLOMB_RICE) return c.overread > 2;
    return gb!.bitsLeft() < 1;
  }

  function getVlcSymbol(gb: BitReader, p: PlaneContext, context: number, bits: number): number {
    const vlc = p.vlc!;
    let k = vlc.golombK(context);
    if (k > bits) k = bits;
    let v = getSrGolomb(gb, k, 12, bits);
    v ^= (2 * vlc.drift[context]! + vlc.count[context]!) >> 31;
    const ret = fold(v + vlc.bias[context]!, bits);
    vlc.update(context, v);
    return ret;
  }

  function decodeLine(sc: DecoderSlice, c: RangeDecoder, gb: BitReader | null, w: number, sample: Int16Array, s0: number, s1: number, planeIndex: number, bits: number): void {
    const p = sc.planes[planeIndex]!, quant = f.quantTables[p.quantTableIndex]!, mask = (1 << bits) - 1;
    let runCount = 0, runMode = 0, runIndex = sc.runIndex;
    if (isInputEnd(c, gb)) invalid('FFV1 slice data ended early');
    for (let x = 0; x < w; x++) {
      if (!(x & 1023) && isInputEnd(c, gb)) invalid('FFV1 slice data ended early');
      let context = getContext(quant, sample, s1 + x, s0 + x, s1 + x), sign = false, diff: number;
      if (context < 0) { context = -context; sign = true; }
      if (context >= p.contextCount) invalid('FFV1 context out of range');
      if (f.ac !== AC_GOLOMB_RICE) diff = c.getSymbol(p.state!, context * CONTEXT_SIZE, true);
      else {
        const reader = gb!;
        if (context === 0 && runMode === 0) runMode = 1;
        if (runMode) {
          if (runCount === 0 && runMode === 1) {
            if (reader.getBit()) {
              runCount = 1 << log2Run[runIndex]!;
              if (x + runCount <= w) runIndex++;
            } else {
              runCount = log2Run[runIndex] ? reader.getBits(log2Run[runIndex]!) : 0;
              if (runIndex) runIndex--;
              runMode = 2;
            }
          }
          if (sample[s1 + x - 1] === sample[s0 + x - 1]) {
            while (runCount > 1 && w - x > 1) { sample[s1 + x] = sample[s0 + x]!; x++; runCount--; }
          } else {
            while (runCount > 1 && w - x > 1) { sample[s1 + x] = predict(sample, s1 + x, s0 + x); x++; runCount--; }
          }
          runCount--;
          if (runCount < 0) {
            runMode = 0;
            runCount = 0;
            diff = getVlcSymbol(reader, p, context, bits);
            if (diff >= 0) diff++;
          } else diff = 0;
        } else diff = getVlcSymbol(reader, p, context, bits);
      }
      if (sign) diff = -diff | 0;
      sample[s1 + x] = (predict(sample, s1 + x, s0 + x) + diff) & mask;
    }
    sc.runIndex = runIndex;
  }

  function decodePlane(sc: DecoderSlice, c: RangeDecoder, gb: BitReader | null, plane: Uint8Array, offset: number, w: number, h: number, stride: number, planeIndex: number, signal?: AbortSignal): void {
    const sample = new Int16Array(2 * (w + 6));
    let s0 = 3, s1 = w + 6 + 3;
    sc.runIndex = 0;
    for (let y = 0; y < h; y++) {
      if ((y & 63) === 0) signal?.throwIfAborted();
      const temp = s0;
      s0 = s1;
      s1 = temp;
      sample[s1 - 1] = sample[s0]!;
      sample[s0 + w] = sample[s0 + w - 1]!;
      decodeLine(sc, c, gb, w, sample, s0, s1, planeIndex, 8);
      const row = offset + stride * y;
      for (let x = 0; x < w; x++) plane[row + x] = sample[s1 + x]!;
    }
  }

  function decodeRgbFrame(sc: DecoderSlice, c: RangeDecoder, gb: BitReader | null, plane: Uint8Array, offset: number, w: number, h: number, stride: number, signal?: AbortSignal): void {
    const {bits, offset: rctOffset} = rgbBitsPerPlane(f.combinedVersion, f.transparency, f.bitsPerRawSample), sample = new Int16Array(8 * (w + 6));
    const rows: [number, number][] = [0, 1, 2, 3].map(x => [x * 2 * (w + 6) + 3, (x * 2 + 1) * (w + 6) + 3]);
    sc.runIndex = 0;
    for (let y = 0; y < h; y++) {
      if ((y & 63) === 0) signal?.throwIfAborted();
      for (let p = 0; p < 3 + (f.transparency ? 1 : 0); p++) {
        const row = rows[p]!, temp = row[0];
        row[0] = row[1];
        row[1] = temp;
        sample[row[1] - 1] = sample[row[0]]!;
        sample[row[0] + w] = sample[row[0] + w - 1]!;
        decodeLine(sc, c, gb, w, sample, row[0], row[1], (p + 1) >> 1, bits[p]!);
      }
      const at = offset + stride * y;
      for (let x = 0; x < w; x++) {
        let g = sample[rows[0]![1] + x]!, b = sample[rows[1]![1] + x]!, r = sample[rows[2]![1] + x]!;
        const a = sample[rows[3]![1] + x]!;
        b -= rctOffset;
        r -= rctOffset;
        g -= (b + r) >> 2;
        b += g;
        r += g;
        const packed = (b + (g << 8) + (r << 16) + (a << 24)) >>> 0;
        plane[at + x * 4] = packed & 255;
        plane[at + x * 4 + 1] = (packed >>> 8) & 255;
        plane[at + x * 4 + 2] = (packed >>> 16) & 255;
        plane[at + x * 4 + 3] = packed >>> 24;
      }
    }
  }

  return Object.freeze({get version() { return f.version; }, get microVersion() { return f.microVersion; }, decode});
}
