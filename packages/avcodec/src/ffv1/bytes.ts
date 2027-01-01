// SPDX-License-Identifier: LGPL-2.1-or-later
// Byte sinks, MSB-first bit writer/reader and CRC adapted from pinned
// libavcodec/put_bits.h, get_bits.h, put_golomb.h, golomb.h and
// libavutil/crc.c (AV_CRC_32_IEEE). See NOTICE-FFV1 for provenance.

/** Sparse-growth byte sink: Native preallocates a worst-case packet, this grows to what is written. */
export class GrowableBytes {
  private buffer: Uint8Array;
  length = 0;
  constructor(private readonly limit: number, initial = 4096) { this.buffer = new Uint8Array(Math.max(16, Math.min(initial, limit))); }
  private ensure(size: number): void {
    if (size <= this.buffer.length) return;
    if (size > this.limit) throw new RangeError('FFV1 packet exceeds maxPacketBytes');
    let next = this.buffer.length * 2;
    while (next < size) next *= 2;
    const grown = new Uint8Array(Math.min(next, this.limit));
    grown.set(this.buffer.subarray(0, this.length));
    this.buffer = grown;
  }
  set(index: number, value: number): void {
    this.ensure(index + 1);
    this.buffer[index] = value;
    if (index + 1 > this.length) this.length = index + 1;
  }
  get(index: number): number { return index < this.length ? this.buffer[index]! : 0; }
  view(start: number, end: number): Uint8Array { this.ensure(end); return this.buffer.subarray(start, end); }
}

/** put_bits.h writer starting at a byte offset of a GrowableBytes sink. */
export class BitWriter {
  private bitCount = 0;
  private current = 0;
  private currentBits = 0;
  private written = 0;
  constructor(private readonly bytes: GrowableBytes, private readonly start: number, private readonly size: number) {}
  /** put_bits(pb, n, value) for 0 < n <= 31 and 0 <= value < 2^n. */
  put(n: number, value: number): void {
    this.bitCount += n;
    while (n > 0) {
      const take = Math.min(8 - this.currentBits, n);
      n -= take;
      this.current = (this.current << take) | ((value >>> n) & ((1 << take) - 1));
      this.currentBits += take;
      if (this.currentBits === 8) { this.bytes.set(this.start + this.written++, this.current); this.current = 0; this.currentBits = 0; }
    }
  }
  /** put_bytes_left(pb, 0). */
  bytesLeft(): number { return this.size - (this.bitCount >> 3); }
  /** flush_put_bits (zero padding) + put_bytes_output. */
  flush(): number {
    if (this.currentBits) { this.bytes.set(this.start + this.written++, this.current << (8 - this.currentBits)); this.current = 0; this.currentBits = 0; }
    return this.written;
  }
}

/** get_bits.h reader over [start, start + bytes) with zero reads past the array. */
export class BitReader {
  index = 0;
  readonly sizeInBits: number;
  constructor(private readonly data: Uint8Array, private readonly start: number, bytes: number) { this.sizeInBits = Math.max(0, bytes) * 8; }
  private bit(position: number): number {
    const byte = this.data[this.start + (position >> 3)] ?? 0;
    return (byte >> (7 - (position & 7))) & 1;
  }
  bitsLeft(): number { return this.sizeInBits - this.index; }
  getBit(): number { return this.bit(this.index++); }
  getBits(n: number): number { let v = 0; for (let i = 0; i < n; i++) v = v * 2 + this.bit(this.index++); return v; }
  /** get_ur_golomb (non-cached reader): the cache exposes 32 bits from the current index. */
  getUrGolomb(k: number, limit: number, escLen: number): number {
    let zeros = 0;
    while (zeros < 32 && this.bit(this.index + zeros) === 0) zeros++;
    const log = zeros === 32 ? 0 : 31 - zeros;
    if (log > 31 - limit) {
      this.index += zeros + 1;
      const low = this.getBits(k);
      return ((30 - log) * 2 ** k + 2 ** k + low) >>> 0;
    }
    this.index += limit;
    return (this.getBits(escLen) + limit - 1) >>> 0;
  }
}

/** set_ur_golomb / set_sr_golomb (ffv1 variant). */
export function putSrGolomb(writer: BitWriter, i: number, k: number, limit: number, escLen: number): void {
  let v = -2 * i - 1;
  v ^= v >> 31;
  const e = v >> k;
  if (e < limit) writer.put(e + k + 1, (1 << k) + (v & ((1 << k) - 1)));
  else writer.put(limit + escLen, v - limit + 1);
}
export function getSrGolomb(reader: BitReader, k: number, limit: number, escLen: number): number {
  const v = reader.getUrGolomb(k, limit, escLen);
  return ((v >>> 1) ^ -(v & 1)) | 0;
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) c = ((c << 1) ^ (0x04C11DB7 & ((c | 0) >> 31))) >>> 0;
    table[i] = (((c & 0xFF) << 24) | ((c & 0xFF00) << 8) | ((c >>> 8) & 0xFF00) | (c >>> 24)) >>> 0;
  }
  return table;
})();
/** av_crc(av_crc_get_table(AV_CRC_32_IEEE), crc, buffer, length). */
export function avCrc32Ieee(crc: number, data: Uint8Array): number {
  let value = crc >>> 0;
  for (let i = 0; i < data.length; i++) value = (crcTable[(value & 0xFF) ^ data[i]!]! ^ (value >>> 8)) >>> 0;
  return value;
}
