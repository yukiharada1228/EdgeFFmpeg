// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of pinned libavcodec/bsf/h264_mp4toannexb.c (h264_extradata_to_annexb,
// h264_mp4toannexb_filter_ps, h264_mp4toannexb_filter). See ../NOTICE-H264-MP4TOANNEXB.

/** Errors the native filter reports as AVERROR_INVALIDDATA. */
export class H264Mp4ToAnnexBError extends Error {}

const NAL_SLICE = 1, NAL_IDR_SLICE = 5, NAL_SEI = 6, NAL_SPS = 7, NAL_PPS = 8, SEI_TYPE_BUFFERING_PERIOD = 0;
/** AV_INPUT_BUFFER_PADDING_SIZE: native reads past the end into zeroed padding. */
const PADDING = 64;
enum PsSource { OutOfBand = -1, None = 0, InBand = 1 }

/**
 * Stateful h264_mp4toannexb bitstream filter. `init` mirrors h264_mp4toannexb_init: it returns the
 * Annex B parameter sets native copies into par_out->extradata, or null when the input extradata is
 * already Annex B (or empty) and packets pass through unchanged.
 */
export class H264Mp4ToAnnexB {
  private sps = new Uint8Array(0);
  private pps = new Uint8Array(0);
  private lengthSize = 0;
  private newIdr = 0;
  private idrSpsSeen = 0;
  private idrPpsSeen = 0;
  private extradataParsed = false;
  /** par_out->extradata after init. */
  readonly extradata: Uint8Array;

  constructor(extradata: Uint8Array) {
    const size = extradata.length;
    if (!size || (size >= 3 && readBe(extradata, 0, 3) === 1) || (size >= 4 && readBe(extradata, 0, 4) === 1)) {
      this.extradata = extradata.slice();
      return;
    }
    this.extradata = this.extradataToAnnexB(extradata);
  }

  private extradataToAnnexB(extradata: Uint8Array): Uint8Array {
    if (extradata.length < 7) throw new H264Mp4ToAnnexBError(`Invalid extradata size: ${extradata.length}`);
    // bytestream2 unchecked reads may run into the AV_INPUT_BUFFER_PADDING_SIZE zero padding.
    const padded = new Uint8Array(extradata.length + PADDING);
    padded.set(extradata);
    let at = 4;
    const lengthSize = (padded[at++]! & 3) + 1;
    let unitNb = padded[at++]! & 0x1f;
    const parts: Uint8Array[] = [];
    let total = 0, spsDone = 0, ppsOffset = 0;
    // bytestream2_get_bytes_left turns negative after unchecked reads past the end.
    const left = () => extradata.length - at;
    let skipToPps = unitNb === 0;
    for (;;) {
      if (!skipToPps) {
        if (unitNb-- === 0) break;
        const unitSize = (padded[at]! << 8) | padded[at + 1]!;
        at += 2;
        total += unitSize + 4;
        if (left() < unitSize + (spsDone ? 0 : 1))
          throw new H264Mp4ToAnnexBError('Global extradata truncated, corrupted stream or invalid MP4/AVCC bitstream');
        const unit = new Uint8Array(unitSize + 4);
        unit.set([0, 0, 0, 1]);
        unit.set(padded.subarray(at, at + unitSize), 4);
        at += unitSize;
        parts.push(unit);
      }
      skipToPps = false;
      // pps: label
      if (!unitNb && !spsDone++) {
        unitNb = padded[at++]!;
        ppsOffset = total;
      }
    }
    const out = concat(parts, total);
    this.sps = ppsOffset ? out.slice(0, ppsOffset) : new Uint8Array(0);
    this.pps = ppsOffset < total ? out.slice(ppsOffset) : new Uint8Array(0);
    this.lengthSize = lengthSize;
    this.newIdr = 1;
    this.idrSpsSeen = 0;
    this.idrPpsSeen = 0;
    this.extradataParsed = true;
    return out;
  }

  private savePs(which: 'sps' | 'pps', nal: Uint8Array, first: boolean): void {
    const previous = first ? new Uint8Array(0) : this[which];
    const next = new Uint8Array(previous.length + 4 + nal.length);
    next.set(previous);
    next.set([0, 0, 0, 1], previous.length);
    next.set(nal, previous.length + 4);
    this[which] = next;
  }

  /** One packet in, one packet out (native filter is 1:1 with no delay). */
  filter(data: Uint8Array): Uint8Array {
    if (!this.extradataParsed) return data;
    const padded = new Uint8Array(data.length + PADDING);
    padded.set(data);
    const end = data.length;
    // h264_mp4toannexb_filter_ps
    {
      let buf = 0, spsCount = 0, ppsCount = 0;
      do {
        let nalSize = 0;
        for (let i = 0; i < this.lengthSize; i++) nalSize = ((nalSize << 8) | padded[buf + i]!) >>> 0;
        buf += this.lengthSize;
        if (nalSize > end - buf) throw new H264Mp4ToAnnexBError('Invalid NAL unit size');
        if (!nalSize) continue;
        const unitType = padded[buf]! & 0x1f;
        if (unitType === NAL_SPS) this.savePs('sps', padded.subarray(buf, buf + nalSize), !spsCount++);
        else if (unitType === NAL_PPS) this.savePs('pps', padded.subarray(buf, buf + nalSize), !ppsCount++);
        buf += nalSize;
      } while (buf < end);
    }
    const chunks: Uint8Array[] = [];
    let outSize = 0;
    const countOrCopy = (input: Uint8Array, ps: PsSource) => {
      const startCode = ps === PsSource.OutOfBand ? 0 : ps === PsSource.InBand || outSize === 0 ? 4 : 3;
      if (startCode === 4) chunks.push(Uint8Array.of(0, 0, 0, 1));
      else if (startCode === 3) chunks.push(Uint8Array.of(0, 0, 1));
      chunks.push(input);
      outSize += startCode + input.length;
    };
    let buf = 0, newIdr = this.newIdr, spsSeen = this.idrSpsSeen, ppsSeen = this.idrPpsSeen;
    do {
      let nalSize = 0;
      for (let i = 0; i < this.lengthSize; i++) nalSize = ((nalSize << 8) | padded[buf + i]!) >>> 0;
      buf += this.lengthSize;
      if (nalSize > end - buf) throw new H264Mp4ToAnnexBError('Invalid NAL unit size');
      if (!nalSize) continue;
      const unitType = padded[buf]! & 0x1f;
      if (unitType === NAL_SPS) {
        spsSeen = newIdr = 1;
      } else if (unitType === NAL_PPS) {
        ppsSeen = newIdr = 1;
        if (!spsSeen && this.sps.length) {
          countOrCopy(this.sps, PsSource.OutOfBand);
          spsSeen = 1;
        }
      }
      if (!newIdr && unitType === NAL_IDR_SLICE && (padded[buf + 1]! & 0x80)) newIdr = 1;
      if (unitType === NAL_SEI && padded[buf + 1] === SEI_TYPE_BUFFERING_PERIOD && !spsSeen && !ppsSeen) {
        if (this.sps.length) { countOrCopy(this.sps, PsSource.OutOfBand); spsSeen = 1; }
        if (this.pps.length) { countOrCopy(this.pps, PsSource.OutOfBand); ppsSeen = 1; }
      }
      if (newIdr && unitType === NAL_IDR_SLICE && !spsSeen && !ppsSeen) {
        if (this.sps.length) countOrCopy(this.sps, PsSource.OutOfBand);
        if (this.pps.length) countOrCopy(this.pps, PsSource.OutOfBand);
        newIdr = 0;
      } else if (newIdr && unitType === NAL_IDR_SLICE && spsSeen && !ppsSeen) {
        if (this.pps.length) countOrCopy(this.pps, PsSource.OutOfBand);
      }
      countOrCopy(padded.subarray(buf, buf + nalSize), unitType === NAL_SPS || unitType === NAL_PPS ? PsSource.InBand : PsSource.None);
      if (unitType === NAL_SLICE) {
        newIdr = 1;
        spsSeen = 0;
        ppsSeen = 0;
      }
      buf += nalSize;
    } while (buf < end);
    this.newIdr = newIdr;
    this.idrSpsSeen = spsSeen;
    this.idrPpsSeen = ppsSeen;
    return concat(chunks, outSize);
  }
}

function readBe(data: Uint8Array, at: number, bytes: number): number {
  let value = 0;
  for (let i = 0; i < bytes; i++) value = value * 256 + data[at + i]!;
  return value;
}

function concat(parts: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}
