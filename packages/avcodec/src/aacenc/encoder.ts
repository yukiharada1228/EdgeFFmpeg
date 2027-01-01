// SPDX-License-Identifier: LGPL-2.1-or-later
// AAC-LC encoder of pinned libavcodec/aacenc.c (aac_encode_init, aac_encode_frame and the
// rate control loop) for mono and stereo fltp input with the default twoloop coder.
// See NOTICE-AAC-ENCODER.
import {BitWriter} from './bits.js';
import {codebookTrellisRate, markPns, quantizeAndEncodeBand, searchForMs, searchForPns, searchForQuantizersTwoloop, setSpecialBandScalefactors} from './coder.js';
import {f32, fma32} from './float32.js';
import {searchForIs} from './is.js';
import {EIGHT_SHORT_SEQUENCE, LONG_START_SEQUENCE, LONG_STOP_SEQUENCE, ONLY_LONG_SEQUENCE, Psy} from './psy.js';
import type {PsyWindowInfo} from './psy.js';
import {kbdLong1024, kbdShort128, numSwb1024, numSwb128, scalefactorBits, scalefactorCode, sine1024, sine128, swbOffset1024, swbOffset128, swbSize1024, swbSize128, tnsMaxBands1024, tnsMaxBands128} from './tables.js';
import {applyTns, encodeTnsInfo, searchForTns} from './tns.js';
import {mdctForward} from './tx.js';
import {Cpe, INTENSITY_BT, INTENSITY_BT2, NOISE_BT, NOISE_OFFSET, NOISE_PRE, NOISE_PRE_BITS, RESERVED_BT, SCALE_DIFF_ZERO, TYPE_CPE, TYPE_END, TYPE_FIL, TYPE_LFE, TYPE_SCE} from './types.js';
import type {CoderOptions, EncContext, Sce} from './types.js';

export class AacEncoderError extends Error {
  constructor(readonly code: 'invalid-argument' | 'unsupported', message: string) { super(message); }
}
export const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350] as const;
/** LIBAVCODEC_IDENT of the pinned reference (written into the first packet unless bitexact). */
export const LIBAVCODEC_IDENT = 'Lavc63.1.102';
const CLIP_AVOIDANCE_FACTOR = f32(0.95);
const FLT_EPSILON = 1.1920928955078125e-7;

export interface AacEncoderOptions {
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  /** Target bit rate in bit/s; 0 or undefined selects the encoder default (69000 mono, 128000 stereo). */
  readonly bitRate?: number;
  /** -q:a value (global_quality = q * FF_QP2LAMBDA with the QSCALE flag); undefined for ABR. */
  readonly quality?: number;
  /** AV_CODEC_FLAG_BITEXACT: omits the encoder identification filler element. */
  readonly bitexact?: boolean;
  /** aac_ms (-1 auto), aac_is, aac_pns, aac_tns. */
  readonly midSide?: -1 | 0 | 1;
  readonly intensityStereo?: boolean;
  readonly pns?: boolean;
  readonly tns?: boolean;
  readonly cutoff?: number;
}
export interface AacPacket { readonly data: Uint8Array; readonly pts: number; readonly duration: number }

/**
 * Streaming AAC-LC encoder. Feed planar binary32 frames of exactly 1024 samples (the last may
 * be shorter), then call flush(). Packet timestamps are in samples and include the 1024-sample
 * encoder delay (initial_padding), like Native.
 */
export class AacEncoder implements EncContext {
  readonly extradata: Uint8Array;
  readonly frameSize = 1024;
  readonly initialPadding = 1024;
  readonly bitRate: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly qscale: boolean;
  readonly globalQuality: number;
  readonly cutoff: number;
  options: CoderOptions;
  pb: BitWriter;
  psy: Psy;
  curChannel = 0;
  curType = 0;
  randomState = 0x1f2e3d4c;
  lambda: number;
  samplerateIndex: number;
  qcoefs = new Int32Array(96);
  scoefs = new Float32Array(1024);
  cacheGeneration = 0;
  cacheRd = new Float32Array(256 * 128);
  cacheEnergy = new Float32Array(256 * 128);
  cacheBits = new Int32Array(256 * 128);
  cacheCb = new Int8Array(256 * 128);
  cacheRtz = new Int8Array(256 * 128);
  cacheGen = new Uint16Array(256 * 128);
  private readonly bitexact: boolean;
  private readonly chanMap: number[];
  private readonly cpe: Cpe[];
  private readonly planar: Float32Array[];
  private lastFramePbCount = 0;
  private frameNum = 0;
  private draining = false;
  /** encode.c EncodeContext.last_audio_frame: set by the first frame shorter than frame_size. */
  private lastAudioFrame = false;
  private readonly z = new Float32Array(2048);
  // AudioFrameQueue
  private afqRemainingSamples: number;
  private afqRemainingDelay: number;
  private readonly afq: {duration: number; pts: number}[] = [];
  private nextInputPts = 0;

  constructor(o: AacEncoderOptions) {
    if (o.channels !== 1 && o.channels !== 2) throw new AacEncoderError('unsupported', 'Only mono and stereo AAC encoding is supported');
    const sri = (AAC_SAMPLE_RATES as readonly number[]).indexOf(o.sampleRate);
    if (sri < 0) throw new AacEncoderError('invalid-argument', `Unsupported AAC sample rate ${o.sampleRate}`);
    this.sampleRate = o.sampleRate; this.channels = o.channels; this.samplerateIndex = sri;
    this.qscale = o.quality !== undefined;
    this.globalQuality = o.quality !== undefined ? Math.trunc(o.quality * 118) : 0;
    this.cutoff = o.cutoff ?? 0;
    this.bitexact = !!o.bitexact;
    this.lambda = this.globalQuality > 0 ? this.globalQuality : 120;
    this.chanMap = o.channels === 1 ? [1, TYPE_SCE] : [1, TYPE_CPE];
    let bitRate = o.bitRate ?? 0;
    if (!bitRate) for (let i = 1; i <= this.chanMap[0]!; i++) bitRate += this.chanMap[i] === TYPE_CPE ? 128000 : this.chanMap[i] === TYPE_LFE ? 16000 : 69000;
    bitRate = Math.trunc(Math.min(6144 * o.channels / 1024.0 * o.sampleRate, bitRate));
    this.bitRate = bitRate;
    this.options = {pns: o.pns === false ? 0 : 1, tns: o.tns === false ? 0 : 1, midSide: o.midSide ?? -1, intensityStereo: o.intensityStereo === false ? 0 : 1};
    this.pb = new BitWriter(8192 * o.channels);
    this.cpe = Array.from({length: this.chanMap[0]!}, () => new Cpe());
    this.planar = Array.from({length: o.channels}, () => new Float32Array(3 * 1024));
    this.extradata = this.audioSpecificConfig(o.channels);
    this.psy = new Psy({sampleRate: o.sampleRate, channels: o.channels, bitRate, qscale: this.qscale, globalQuality: this.globalQuality, cutoff: this.cutoff,
      bands: [swbSize1024[sri]!, swbSize128[sri]!], numBands: [numSwb1024[sri]!, numSwb128[sri]!], groups: this.chanMap.slice(1).map(t => t === TYPE_CPE ? 1 : 0)});
    this.afqRemainingDelay = this.initialPadding;
    this.afqRemainingSamples = this.initialPadding;
  }

  private audioSpecificConfig(chcfg: number) {
    const pb = new BitWriter(32);
    pb.put(5, 2); pb.put(4, this.samplerateIndex); pb.put(4, chcfg);
    pb.put(1, 0); pb.put(1, 0); pb.put(1, 0);
    pb.put(11, 0x2b7); pb.put(5, 5); pb.put(1, 0);
    return pb.bytes();
  }

  /**
   * Encodes one planar frame (channels x nbSamples, nbSamples <= 1024). As in libavcodec, only the last frame may be
   * shorter than 1024 samples: any encode() call after a short frame is rejected.
   */
  encode(frame: readonly Float32Array[]): AacPacket[] {
    if (this.draining) throw new AacEncoderError('invalid-argument', 'AAC encoder already flushed');
    const n = frame[0]?.length ?? 0;
    if (frame.length !== this.channels || n < 1 || n > 1024 || frame.some(c => c.length !== n)) throw new AacEncoderError('invalid-argument', 'Invalid AAC input frame');
    // encode.c encode_send_frame_internal: an undersized frame must have been the last one.
    if (this.lastAudioFrame) throw new AacEncoderError('invalid-argument', 'frame_size (1024) was not respected for a non-last frame');
    if (n < 1024) this.lastAudioFrame = true;
    const out: AacPacket[] = [];
    const p = this.encodeFrame(frame, n);
    if (p) out.push(p);
    this.frameNum++;
    return out;
  }
  flush(): AacPacket[] {
    if (this.draining) return [];
    this.draining = true;
    const out: AacPacket[] = [];
    let p = this.encodeFrame(null, 0);
    this.frameNum++;
    while (p) { out.push(p); p = this.encodeFrame(null, 0); }
    return out;
  }

  private encodeFrame(frame: readonly Float32Array[] | null, nb: number): AacPacket | null {
    if (frame) {
      this.afq.push({duration: nb + this.afqRemainingDelay, pts: this.nextInputPts - this.afqRemainingDelay});
      this.nextInputPts += nb;
      this.afqRemainingDelay = 0;
      this.afqRemainingSamples += nb;
    } else if (!this.afqRemainingSamples || !this.afq.length && this.frameNum === 0) return null;
    // copy_input_samples
    const end = 2048 + (frame ? nb : 0);
    for (let ch = 0; ch < this.channels; ch++) {
      const buf = this.planar[ch]!;
      buf.copyWithin(1024, 2048, 3072);
      if (frame) buf.set(frame[ch]!, 2048);
      buf.fill(0, end, 3072);
    }
    if (!this.frameNum) return null;
    const windows: PsyWindowInfo[] = [];
    let startCh = 0;
    for (let i = 0; i < this.chanMap[0]!; i++) {
      const tag = this.chanMap[i + 1]!, chans = tag === TYPE_CPE ? 2 : 1, cpe = this.cpe[i]!;
      for (let ch = 0; ch < chans; ch++) {
        const sce = cpe.ch[ch]!, ics = sce.ics;
        this.curChannel = startCh + ch;
        const audio = this.planar[this.curChannel]!;
        const wi = this.psy.window(audio, frame ? 1024 + 448 + 64 : -1, this.curChannel, ics.windowSequence[0]!);
        windows[startCh + ch] = wi;
        ics.windowSequence[1] = ics.windowSequence[0]!;
        ics.windowSequence[0] = wi.windowType[0];
        ics.useKbWindow[1] = ics.useKbWindow[0]!;
        ics.useKbWindow[0] = wi.windowShape;
        ics.numWindows = wi.numWindows;
        const short = ics.numWindows === 8;
        ics.swbSizes = short ? swbSize128[this.samplerateIndex]! : swbSize1024[this.samplerateIndex]!;
        ics.numSwb = short ? numSwb128[this.samplerateIndex]! : numSwb1024[this.samplerateIndex]!;
        ics.maxSfb = Math.min(ics.maxSfb, ics.numSwb);
        ics.swbOffset = wi.windowType[0] === EIGHT_SHORT_SEQUENCE ? swbOffset128[this.samplerateIndex]! : swbOffset1024[this.samplerateIndex]!;
        ics.tnsMaxBands = wi.windowType[0] === EIGHT_SHORT_SEQUENCE ? tnsMaxBands128[this.samplerateIndex]! : tnsMaxBands1024[this.samplerateIndex]!;
        for (let w = 0; w < ics.numWindows; w++) ics.groupLen[w] = wi.grouping[w]!;
        let clipAvoidance = 0;
        for (let w = 0; w < ics.numWindows; w++) {
          const wlen = 2048 / ics.numWindows;
          let max = 0;
          for (let j = 0; j < wlen; j++) { const v = Math.abs(audio[w * 128 + j]!); if (v > max) max = v; }
          wi.clipping[w] = max;
        }
        for (let w = 0; w < ics.numWindows; w++) {
          if (wi.clipping[w]! > CLIP_AVOIDANCE_FACTOR) { ics.windowClipping[w] = 1; clipAvoidance = Math.max(clipAvoidance, wi.clipping[w]!); }
          else ics.windowClipping[w] = 0;
        }
        ics.clipAvoidanceFactor = clipAvoidance > CLIP_AVOIDANCE_FACTOR ? f32(CLIP_AVOIDANCE_FACTOR / clipAvoidance) : 1;
        this.applyWindowAndMdct(sce, audio);
        for (let k = 0; k < 1024; k++)
          if (!(Math.abs(sce.coeffs[k]!) < 1e16)) throw new AacEncoderError('invalid-argument', 'Input contains (near) NaN/+-Inf');
        if (ics.clipAvoidanceFactor < 1) {
          for (let w = 0; w < ics.numWindows; w++) {
            let start = 0;
            for (let i2 = 0; i2 < ics.maxSfb; i2++) {
              for (let j = 0; j < ics.swbSizes[i2]!; j++) sce.coeffs[start + w * 128 + j] = f32(sce.coeffs[start + w * 128 + j]! * ics.clipAvoidanceFactor);
              start += ics.swbSizes[i2]!;
            }
          }
        }
      }
      startCh += chans;
    }
    let its = 0, isMode = 0, msMode = 0, tnsMode = 0, tag = 0;
    while (true) {
      this.pb.reset();
      if ((this.frameNum & 0xff) === 1 && !this.bitexact) this.putBitstreamInfo(LIBAVCODEC_IDENT);
      startCh = 0;
      let targetBits = 0;
      const chanElCounter = [0, 0, 0, 0];
      for (let i = 0; i < this.chanMap[0]!; i++) {
        tag = this.chanMap[i + 1]!;
        const chans = tag === TYPE_CPE ? 2 : 1, cpe = this.cpe[i]!, wi = windows.slice(startCh, startCh + chans);
        cpe.commonWindow = 0;
        cpe.isMask.fill(0); cpe.msMask.fill(0);
        this.pb.put(3, tag); this.pb.put(4, chanElCounter[tag]!++);
        for (let ch = 0; ch < chans; ch++) {
          const sce = cpe.ch[ch]!;
          sce.tns.clear();
          for (let w = 0; w < 128; w++) if (sce.bandType[w]! > RESERVED_BT) sce.bandType[w] = 0;
        }
        this.psy.bitres.alloc = -1;
        this.psy.bitres.bits = Math.trunc(this.lastFramePbCount / this.channels);
        this.psy.analyze(startCh, chans, cpe.ch.slice(0, chans).map(c => c.coeffs), wi);
        if (this.psy.bitres.alloc > 0) {
          targetBits = Math.trunc(fma32(this.psy.bitres.alloc, f32(this.lambda / (this.globalQuality ? this.globalQuality : 120)), targetBits));
          this.psy.bitres.alloc = Math.trunc(this.psy.bitres.alloc / chans);
        }
        this.curType = tag;
        for (let ch = 0; ch < chans; ch++) {
          this.curChannel = startCh + ch;
          if (this.options.pns) markPns(this, cpe.ch[ch]!);
          searchForQuantizersTwoloop(this, cpe.ch[ch]!, this.lambda);
        }
        if (chans > 1 && wi[0]!.windowType[0] === wi[1]!.windowType[0] && wi[0]!.windowShape === wi[1]!.windowShape) {
          cpe.commonWindow = 1;
          for (let w = 0; w < wi[0]!.numWindows; w++) if (wi[0]!.grouping[w] !== wi[1]!.grouping[w]) { cpe.commonWindow = 0; break; }
        }
        for (let ch = 0; ch < chans; ch++) {
          const sce = cpe.ch[ch]!;
          this.curChannel = startCh + ch;
          if (this.options.tns) { searchForTns(this, sce); applyTns(sce); }
          if (sce.tns.present) tnsMode = 1;
          if (this.options.pns) searchForPns(this, sce);
        }
        this.curChannel = startCh;
        if (this.options.intensityStereo) {
          if (chans > 1) searchForIs(this, cpe);
          if (cpe.isMode) isMode = 1;
          applyIntensityStereo(cpe);
        }
        if (this.options.midSide) {
          if (this.options.midSide === -1) { if (chans > 1) searchForMs(this, cpe); }
          else if (cpe.commonWindow) cpe.msMask.fill(1);
          applyMidSideStereo(cpe);
        }
        adjustFrameInformation(cpe, chans);
        if (chans === 2) {
          this.pb.put(1, cpe.commonWindow);
          if (cpe.commonWindow) {
            this.putIcsInfo(cpe.ch[0]);
            this.encodeMsInfo(cpe);
            if (cpe.msMode) msMode = 1;
          }
        }
        for (let ch = 0; ch < chans; ch++) {
          this.curChannel = startCh + ch;
          this.encodeIndividualChannel(cpe.ch[ch]!, cpe.commonWindow);
        }
        startCh += chans;
      }
      if (this.qscale) break;
      const frameBits = this.pb.count;
      let rateBits = Math.trunc(this.bitRate * 1024 / this.sampleRate);
      rateBits = Math.min(rateBits, 6144 * this.channels - 3);
      let tooManyBits = Math.max(targetBits, rateBits);
      tooManyBits = Math.min(tooManyBits, 6144 * this.channels - 3);
      let tooFewBits = Math.min(Math.max(rateBits - Math.trunc(rateBits / 4), targetBits), tooManyBits);
      tooFewBits = tooFewBits - Math.trunc(tooFewBits / 8);
      tooManyBits = tooManyBits + Math.trunc(tooManyBits / 2);
      if (its === 0 || (its < 5 && (frameBits < tooFewBits || frameBits > tooManyBits)) || frameBits >= 6144 * this.channels - 3) {
        let ratio = f32(f32(rateBits) / frameBits);
        if (frameBits >= tooFewBits && frameBits <= tooManyBits) {
          ratio = f32(Math.sqrt(f32(Math.sqrt(ratio))));
          ratio = Math.min(Math.max(ratio, f32(0.9)), f32(1.1));
        } else ratio = f32(Math.sqrt(ratio));
        this.lambda = Math.min(Math.max(f32(this.lambda * ratio), FLT_EPSILON), 65536);
        if (ratio > f32(0.9) && ratio < f32(1.1)) break;
        if (isMode || msMode || tnsMode) {
          for (let i = 0; i < this.chanMap[0]!; i++) {
            const chans = tag === TYPE_CPE ? 2 : 1, cpe = this.cpe[i]!;
            for (let ch = 0; ch < chans; ch++) cpe.ch[ch]!.coeffs.set(cpe.ch[ch]!.pcoeffs);
          }
        }
        its++;
      } else break;
    }
    this.pb.put(3, TYPE_END);
    this.pb.align();
    this.lastFramePbCount = this.pb.count;
    const data = this.pb.bytes();
    // ff_af_queue_remove(1024)
    const pts = this.afq.length ? this.afq[0]!.pts : 0;
    let need = 1024, removed = 0, i = 0;
    for (; need && i < this.afq.length; i++) {
      const e = this.afq[i]!, n = Math.min(e.duration, need);
      e.duration -= n; need -= n; removed += n; e.pts += n;
    }
    this.afqRemainingSamples -= removed;
    if (i && this.afq[i - 1]!.duration) i--;
    this.afq.splice(0, i);
    if (need && this.afq.length) this.afq[0]!.pts += need;
    return {data, pts, duration: removed};
  }

  private applyWindowAndMdct(sce: Sce, audio: Float32Array) {
    const ics = sce.ics, out = sce.retBuf;
    const seq = ics.windowSequence[0];
    const lw = (k: number) => ics.useKbWindow[k] ? kbdLong1024 : sine1024;
    const sw = (k: number) => ics.useKbWindow[k] ? kbdShort128 : sine128;
    const mul = (o: number, a: number, win: Float32Array, len: number) => { for (let i = 0; i < len; i++) out[o + i] = f32(audio[a + i]! * win[i]!); };
    const mulRev = (o: number, a: number, win: Float32Array, len: number) => { for (let i = 0; i < len; i++) out[o + i] = f32(audio[a + i]! * win[len - 1 - i]!); };
    if (seq === ONLY_LONG_SEQUENCE) { mul(0, 0, lw(0), 1024); mulRev(1024, 1024, lw(1), 1024); }
    else if (seq === LONG_START_SEQUENCE) {
      mul(0, 0, lw(1), 1024);
      out.set(audio.subarray(1024, 1024 + 448), 1024);
      mulRev(1024 + 448, 1024 + 448, sw(0), 128);
      out.fill(0, 1024 + 576, 2048);
    } else if (seq === LONG_STOP_SEQUENCE) {
      out.fill(0, 0, 448);
      mul(448, 448, sw(1), 128);
      out.set(audio.subarray(576, 576 + 448), 576);
      mulRev(1024, 1024, lw(0), 1024);
    } else {
      let o = 0, a = 448;
      for (let w = 0; w < 8; w++) {
        mul(o, a, w ? sw(1) : sw(0), 128); o += 128; a += 128;
        mulRev(o, a, sw(0), 128); o += 128;
      }
    }
    if (seq !== EIGHT_SHORT_SEQUENCE) mdctForward(sce.coeffs, 0, out, 0, 1024, this.z);
    else for (let i = 0; i < 1024; i += 128) mdctForward(sce.coeffs, i, out, i * 2, 128, this.z);
    audio.copyWithin(0, 1024, 2048);
    sce.pcoeffs.set(sce.coeffs);
  }

  private putBitstreamInfo(name: string) {
    const namelen = name.length + 2;
    this.pb.put(3, TYPE_FIL);
    this.pb.put(4, Math.min(namelen, 15));
    if (namelen >= 15) this.pb.put(8, namelen - 14);
    this.pb.put(4, 0);
    const padbits = -this.pb.count & 7;
    this.pb.align();
    for (let i = 0; i < namelen - 2; i++) this.pb.put(8, name.charCodeAt(i));
    this.pb.put(12 - padbits, 0);
  }
  private putIcsInfo(sce: Sce) {
    const info = sce.ics;
    this.pb.put(1, 0); this.pb.put(2, info.windowSequence[0]!); this.pb.put(1, info.useKbWindow[0]!);
    if (info.windowSequence[0] !== EIGHT_SHORT_SEQUENCE) { this.pb.put(6, info.maxSfb); this.pb.put(1, 0); }
    else { this.pb.put(4, info.maxSfb); for (let w = 1; w < 8; w++) this.pb.put(1, info.groupLen[w] ? 0 : 1); }
  }
  private encodeMsInfo(cpe: Cpe) {
    const ics = cpe.ch[0].ics;
    this.pb.put(2, cpe.msMode);
    if (cpe.msMode === 1) for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) for (let i = 0; i < ics.maxSfb; i++) this.pb.put(1, cpe.msMask[w * 16 + i]!);
  }
  private encodeIndividualChannel(sce: Sce, commonWindow: number) {
    const ics = sce.ics;
    this.pb.put(8, sce.sfIdx[0]! & 0xff);
    if (!commonWindow) this.putIcsInfo(sce);
    setSpecialBandScalefactors(sce);
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) codebookTrellisRate(this, sce, w, ics.groupLen[w]!);
    // encode_scale_factors
    let offSf = sce.sfIdx[0]!, offPns = sce.sfIdx[0]! - NOISE_OFFSET, offIs = 0, noiseFlag = 1;
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
      for (let i = 0; i < ics.maxSfb; i++) {
        const b = w * 16 + i;
        if (sce.zeroes[b]) continue;
        let diff: number;
        if (sce.bandType[b] === NOISE_BT) {
          diff = sce.sfIdx[b]! - offPns; offPns = sce.sfIdx[b]!;
          if (noiseFlag-- > 0) { this.pb.put(NOISE_PRE_BITS, diff + NOISE_PRE); continue; }
        } else if (sce.bandType[b] === INTENSITY_BT || sce.bandType[b] === INTENSITY_BT2) {
          diff = sce.sfIdx[b]! - offIs; offIs = sce.sfIdx[b]!;
        } else { diff = sce.sfIdx[b]! - offSf; offSf = sce.sfIdx[b]!; }
        diff += SCALE_DIFF_ZERO;
        if (diff < 0 || diff > 120) throw new AacEncoderError('invalid-argument', 'AAC scalefactor difference out of range');
        this.pb.put(scalefactorBits[diff]!, scalefactorCode[diff]!);
      }
    this.pb.put(1, 0); // no pulse data
    this.pb.put(1, sce.tns.present ? 1 : 0);
    encodeTnsInfo(this, sce);
    this.pb.put(1, 0); // ssr
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
      let start = 0;
      for (let i = 0; i < ics.maxSfb; i++) {
        if (sce.zeroes[w * 16 + i]) { start += ics.swbSizes[i]!; continue; }
        for (let w2 = w; w2 < w + ics.groupLen[w]!; w2++)
          quantizeAndEncodeBand(this, sce.coeffs, start + w2 * 128, ics.swbSizes[i]!, sce.sfIdx[w * 16 + i]!, sce.bandType[w * 16 + i]!, this.lambda, ics.windowClipping[w]!);
        start += ics.swbSizes[i]!;
      }
    }
  }
}

function adjustFrameInformation(cpe: Cpe, chans: number) {
  for (let ch = 0; ch < chans; ch++) {
    const sce = cpe.ch[ch]!, ics = sce.ics;
    let maxsfb = 0;
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!) {
      let cmaxsfb = ics.numSwb;
      for (; cmaxsfb > 0 && sce.zeroes[w * 16 + cmaxsfb - 1]; cmaxsfb--);
      maxsfb = Math.max(maxsfb, cmaxsfb);
    }
    ics.maxSfb = maxsfb;
    for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
      for (let g = 0; g < ics.maxSfb; g++) {
        let z = 1;
        for (let w2 = w; w2 < w + ics.groupLen[w]!; w2++) if (!sce.zeroes[w2 * 16 + g]) { z = 0; break; }
        sce.zeroes[w * 16 + g] = z;
      }
  }
  if (chans > 1 && cpe.commonWindow) {
    const ics0 = cpe.ch[0].ics, ics1 = cpe.ch[1].ics;
    let msc = 0;
    ics0.maxSfb = Math.max(ics0.maxSfb, ics1.maxSfb);
    ics1.maxSfb = ics0.maxSfb;
    for (let w = 0; w < ics0.numWindows * 16; w += 16) for (let i = 0; i < ics0.maxSfb; i++) if (cpe.msMask[w + i]) msc++;
    if (msc === 0 || ics0.maxSfb === 0) cpe.msMode = 0;
    else cpe.msMode = msc < ics0.maxSfb * ics0.numWindows ? 1 : 2;
  }
}
function applyIntensityStereo(cpe: Cpe) {
  const ics = cpe.ch[0].ics;
  if (!cpe.commonWindow) return;
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
      let start = (w + w2) * 128;
      for (let g = 0; g < ics.numSwb; g++) {
        const b = w * 16 + g;
        let p = -1 + 2 * (cpe.ch[1].bandType[b]! - 14);
        const scale = cpe.ch[0].isEner[b]!;
        if (!cpe.isMask[b]) { start += ics.swbSizes[g]!; continue; }
        if (cpe.msMask[b]) p *= -1;
        for (let i = 0; i < ics.swbSizes[g]!; i++) {
          cpe.ch[0].coeffs[start + i] = f32(fma32(p, cpe.ch[1].coeffs[start + i]!, cpe.ch[0].coeffs[start + i]!) * scale);
          cpe.ch[1].coeffs[start + i] = 0;
        }
        start += ics.swbSizes[g]!;
      }
    }
}
function applyMidSideStereo(cpe: Cpe) {
  const ics = cpe.ch[0].ics;
  if (!cpe.commonWindow) return;
  for (let w = 0; w < ics.numWindows; w += ics.groupLen[w]!)
    for (let w2 = 0; w2 < ics.groupLen[w]!; w2++) {
      let start = (w + w2) * 128;
      for (let g = 0; g < ics.numSwb; g++) {
        const b = w * 16 + g;
        if (!cpe.msMask[b] || cpe.isMask[b] || cpe.ch[0].bandType[b]! >= NOISE_BT || cpe.ch[1].bandType[b]! >= NOISE_BT) { start += ics.swbSizes[g]!; continue; }
        for (let i = 0; i < ics.swbSizes[g]!; i++) {
          const L = f32(f32(cpe.ch[0].coeffs[start + i]! + cpe.ch[1].coeffs[start + i]!) * 0.5);
          const R = f32(L - cpe.ch[1].coeffs[start + i]!);
          cpe.ch[0].coeffs[start + i] = L; cpe.ch[1].coeffs[start + i] = R;
        }
        start += ics.swbSizes[g]!;
      }
    }
}
