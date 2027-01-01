// SPDX-License-Identifier: LGPL-2.1-or-later
// MSB-first bit writer with the observable behaviour of libavcodec/put_bits.h.
export class BitWriter {
  buf: Uint8Array;
  private bitPos = 0;
  constructor(size: number) { this.buf = new Uint8Array(size); }
  reset() { this.buf.fill(0, 0, (this.bitPos + 7) >> 3); this.bitPos = 0; }
  get count() { return this.bitPos; }
  put(n: number, value: number) {
    if (n === 0) return;
    if (this.bitPos + n > this.buf.length * 8) throw new RangeError('AAC packet buffer overflow');
    for (let i = n - 1; i >= 0; i--) {
      const bit = Math.floor(value / 2 ** i) & 1;
      if (bit) this.buf[this.bitPos >> 3]! |= 0x80 >> (this.bitPos & 7);
      this.bitPos++;
    }
  }
  /** put_sbits: the low n bits of a signed value. */
  putSigned(n: number, value: number) { this.put(n, value & ((1 << n) - 1)); }
  align() { this.bitPos = (this.bitPos + 7) & ~7; }
  bytes() { return this.buf.slice(0, (this.bitPos + 7) >> 3); }
}
