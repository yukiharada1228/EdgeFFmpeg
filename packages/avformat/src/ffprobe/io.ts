// SPDX-License-Identifier: LGPL-2.1-or-later
import type { ReadHandle } from '@edge-ffmpeg/core';
import { FFprobeRefusal } from './options.js';

/** AVERROR_INVALIDDATA from a demuxer: Native prints "<url>: Invalid data found when processing input". */
export class ProbeInvalidData extends Error {
  /** `demuxer`/`log`: the demuxer-context error line Native prints first ("[wav @ 0x...] log"), when it prints one. */
  /** `text`: the av_err2str Native prints after the file name (AVERROR_EOF prints "End of file"). */
  constructor(readonly log: string | null = null, readonly demuxer = 'wav', readonly text = 'Invalid data found when processing input') { super(log ?? text); }
}

/** Bounded random-access reads that, like avio_read, return short at end of file. */
export class ProbeReader {
  constructor(readonly handle: ReadHandle, readonly maxReadBytes: number, readonly maxTotalBytes: number, readonly signal?: AbortSignal) {}
  #total = 0;
  get size(): bigint { return this.handle.size; }

  async read(offset: bigint, length: number): Promise<Uint8Array> {
    this.signal?.throwIfAborted();
    if (offset >= this.handle.size || length <= 0) return new Uint8Array();
    const available = this.handle.size - offset;
    const count = available < BigInt(length) ? Number(available) : length;
    this.#total += count;
    if (this.#total > this.maxTotalBytes) throw new FFprobeRefusal(`Probe read budget of ${this.maxTotalBytes} bytes exceeded`);
    const result = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const requested = Math.min(count - filled, this.maxReadBytes);
      const chunk = await this.handle.readAt(offset + BigInt(filled), requested, this.signal);
      this.signal?.throwIfAborted();
      if (!chunk.length || chunk.length > requested) throw new Error('Unexpected input read length');
      result.set(chunk, filled);
      filled += chunk.length;
    }
    return result;
  }
}

export const rl16 = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
export const rl32 = (b: Uint8Array, o: number): number => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
export const rb32 = (b: Uint8Array, o: number): number => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
export const rb24 = (b: Uint8Array, o: number): number => (b[o]! << 16) | (b[o + 1]! << 8) | b[o + 2]!;
export const fourcc = (b: Uint8Array, o: number): string => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);

/** Bytes up to (not including) the first NUL, as a byte string (a C string). */
export function cString(bytes: Uint8Array): string {
  let end = bytes.indexOf(0);
  if (end < 0) end = bytes.length;
  let result = '';
  for (let i = 0; i < end; i += 8192) result += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + 8192)));
  return result;
}

/** UTF-16 text (argv, paths) to the UTF-8 byte string the reference sees. */
export function utf8ByteString(text: string): string {
  return cString(new TextEncoder().encode(text));
}
