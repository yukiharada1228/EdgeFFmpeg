import {describe, expect, it} from 'vitest';
import {AacEncoder, AacEncoderError, LIBAVCODEC_IDENT} from '@edge-ffmpeg/avcodec';
import {adtsConfigFromExtradata, adtsFrameHeader} from '@edge-ffmpeg/containers';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {fma32, fma64} from '../../packages/avcodec/src/aacenc/float32.js';
import {mdctForward} from '../../packages/avcodec/src/aacenc/tx.js';
import {atanf, cos, exp2f, expf, logf, powf} from '../../packages/avcodec/src/aacenc/libm.js';
import {BitWriter} from '../../packages/avcodec/src/aacenc/bits.js';
import {collectingOutput} from '../helpers/output.js';
import {parseAacBool} from '../../packages/avformat/src/aac-encode.js';

const f32 = Math.fround;
const bits32 = (x: number) => new Uint32Array(Float32Array.of(x).buffer)[0]!;
const fromBits = (b: number) => new Float32Array(Uint32Array.of(b).buffer)[0]!;
let seed = 0x1234567;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const randFloat = () => f32((rnd() - 0.5) * 2 ** Math.floor(rnd() * 40 - 20));

describe('binary32/binary64 fused multiply-add', () => {
  it('matches an exact big-integer single rounding (independent restatement)', () => {
    for (let i = 0; i < 20000; i++) {
      const a = randFloat(), b = randFloat();
      // Half of the addends cancel the product to probe the double-rounding midpoint paths.
      const c = i & 1 ? randFloat() : f32(-(a * b) + randFloat() * 2 ** -30);
      expect(fma32(a, b, c)).toBe(fusedMultiplyAdd(a, b, c, 24));
    }
  });
  it('resolves binary32 midpoints exactly', () => {
    // 1 + 2^-24 is the midpoint between 1 and 1 + 2^-23; the tiny product decides the side.
    const mid = 1 + 2 ** -24;
    expect(fma32(2 ** -60, 1, mid)).toBe(fusedMultiplyAdd(2 ** -60, 1, mid, 24));
    expect(fma32(-(2 ** -60), 1, mid)).toBe(fusedMultiplyAdd(-(2 ** -60), 1, mid, 24));
  });
  it('fma64 matches the exact big-integer rounding', () => {
    for (let i = 0; i < 5000; i++) {
      const a = (rnd() - 0.5) * 1e3, b = (rnd() - 0.5) * 1e-3, c = i & 1 ? (rnd() - 0.5) : -(a * b);
      expect(fma64(a, b, c)).toBe(fusedMultiplyAdd(a, b, c, 53));
    }
  });
});

describe('MDCT', () => {
  it('agrees with the direct MDCT definition X[k] = 32768 * sum x[n] cos(pi/N (n + 1/2 + N/2)(k + 1/2))', () => {
    for (const N of [128, 1024] as const) {
      const src = Float32Array.from({length: 2 * N}, (_, i) => f32(Math.sin(i * 0.37) * 0.5 + Math.cos(i * 1.3) * 0.2));
      const dst = new Float32Array(N);
      mdctForward(dst, 0, src, 0, N, new Float32Array(2 * N));
      let maxErr = 0, maxRef = 0;
      for (let k = 0; k < N; k++) {
        let sum = 0;
        for (let n = 0; n < 2 * N; n++) sum += src[n]! * Math.cos(Math.PI / N * (n + 0.5 + N / 2) * (k + 0.5));
        maxErr = Math.max(maxErr, Math.abs(sum * 32768 - dst[k]!)); maxRef = Math.max(maxRef, Math.abs(sum * 32768));
      }
      expect(maxErr / maxRef).toBeLessThan(1e-5);
    }
  });
});

describe('darwin-arm64 libm replicas', () => {
  // Reference results captured from the pinned platform libm where the correctly rounded value differs.
  const golden: Record<string, [number, number][]> = {
    expf: [[0x42811880, 0x6e0b60ec], [0x42443b13, 0x62db1361], [0xc0cf31db, 0x3aca149d], [0x41a39d40, 0x4e35bbe9], [0x4219cfd7, 0x5b32057c], [0xc19a2ed0, 0x31928a10]],
    exp2f: [[0x42da4b1d, 0x760db371], [0x40160b46, 0x40a2841a], [0x415ffa2e, 0x467fbf7b], [0x41f4d7f2, 0x4ec2beb4], [0x418fbaf8, 0x487a1696], [0xc297c6c6, 0x198a4f95]],
    atanf: [[0x3ea77f60, 0x3ea1e0f9], [0x40b39778, 0x3fb27dd3], [0x408790e7, 0x3fab6417], [0x401cd844, 0x3f9778c0], [0x421f8cd4, 0x3fc5da84]],
    logf: [[0x3fe2753e, 0x3f120e32], [0x40638cb4, 0x3fa25db9], [0x3f737c50, 0xbd4d4a46], [0x34d9764e, 0xc16b8206], [0x1f5c9104, 0xc2320aa6]],
    powf: [[0x42300d1f, 0x4024d838], [0x420debea, 0x401c32d5], [0x422c9e4c, 0x402408fa], [0x4210dbda, 0x401d0024], [0x413fa50c, 0x3fee1fe3]],
  };
  const fns: Record<string, (x: number) => number> = {expf, exp2f, atanf, logf, powf: x => powf(x, 0.25)};
  it('reproduces captured platform results bit for bit', () => {
    for (const [name, rows] of Object.entries(golden))
      for (const [x, y] of rows) expect(bits32(fns[name]!(fromBits(x))), `${name}(${fromBits(x)})`).toBe(y);
  });
  it('stays within one binary32 ulp of the exact functions (naive restatement)', () => {
    const exact: Record<string, (x: number) => number> = {expf: Math.exp, exp2f: x => 2 ** x, atanf: Math.atan, logf: Math.log, powf: x => x ** 0.25};
    for (let i = 0; i < 20000; i++) {
      const x = f32(rnd() * 40 - (i % 3 ? 20 : 0)), name = Object.keys(fns)[i % 5]!;
      if ((name === 'logf' || name === 'powf') && x <= 0) continue;
      const got = fns[name]!(x), want = exact[name]!(x), ulp = Math.abs(f32(want) - fromBits(bits32(f32(want)) + 1));
      expect(Math.abs(got - want)).toBeLessThanOrEqual(ulp);
    }
  });
  it('binary64 cos matches captured values and stays within an ulp', () => {
    const d = new Float64Array(1), u = new BigUint64Array(d.buffer);
    d[0] = cos((2 * Math.PI * 50) / 445); expect(u[0]).toBe(4605029507115270709n); // captured TNS window row (len 446, i 50); Math.cos differs by one ulp
    for (let i = 0; i < 2000; i++) { const x = rnd() * 3.2; expect(Math.abs(cos(x) - Math.cos(x))).toBeLessThan(4e-16); }
  });
});

describe('bit writer and ADTS framing', () => {
  it('writes MSB-first bits like a naive bit string', () => {
    const w = new BitWriter(1024);
    let naive = '';
    for (let i = 0; i < 200; i++) { const n = 1 + Math.floor(rnd() * 24), v = Math.floor(rnd() * 2 ** n); w.put(n, v); naive += v.toString(2).padStart(n, '0'); }
    w.align(); naive = naive.padEnd(Math.ceil(naive.length / 8) * 8, '0');
    expect(Array.from(w.bytes(), b => b.toString(2).padStart(8, '0')).join('')).toBe(naive);
  });
  it('frames payloads with the adtsenc.c fixed and variable header', () => {
    const cfg = adtsConfigFromExtradata(Uint8Array.of(0x12, 0x10, 0x56, 0xe5, 0x00));
    expect(cfg).toEqual({objectType: 1, samplingIndex: 4, channelConfiguration: 2, pce: new Uint8Array(0)});
    const payload = Uint8Array.from({length: 300}, (_, i) => i), frame = new Uint8Array([...adtsFrameHeader(cfg, payload.length, 0, 0), ...payload]);
    const fields: [number, number][] = [[12, 0xfff], [1, 0], [2, 0], [1, 1], [2, 1], [4, 4], [1, 0], [3, 2], [1, 0], [1, 0], [1, 0], [1, 0], [13, 307], [11, 0x7ff], [2, 0]];
    const header = fields.map(([n, v]) => v.toString(2).padStart(n, '0')).join('');
    expect(Array.from(frame.subarray(0, 7), b => b.toString(2).padStart(8, '0')).join('')).toBe(header);
    expect(frame.subarray(7)).toEqual(payload);
    // ADTS_MAX_FRAME_BYTES is (1 << 14) - 1 upstream.
    expect(() => adtsFrameHeader(cfg, (1 << 14) - 1 - 7, 0, 0)).not.toThrow();
    expect(() => adtsFrameHeader(cfg, (1 << 14) - 7, 0, 0)).toThrow(/frame size too large/);
  });
});

describe('AacEncoder API', () => {
  const tone = (ch: number, n: number) => Array.from({length: ch}, (_, c) => Float32Array.from({length: n}, (_, i) => f32(0.3 * Math.sin(i * (0.05 + c * 0.01)))));
  function run(options: ConstructorParameters<typeof AacEncoder>[0], samples: number) {
    const enc = new AacEncoder(options), all = tone(options.channels, samples), packets = [];
    for (let s = 0; s < samples; s += 1024) packets.push(...enc.encode(all.map(p => p.subarray(s, Math.min(samples, s + 1024)))));
    packets.push(...enc.flush());
    return {enc, packets};
  }
  it('writes the AudioSpecificConfig with the explicit SBR-absent sync extension', () => {
    expect(Array.from(new AacEncoder({sampleRate: 44100, channels: 2}).extradata)).toEqual([0x12, 0x10, 0x56, 0xe5, 0x00]);
    expect(Array.from(new AacEncoder({sampleRate: 48000, channels: 1}).extradata)).toEqual([0x11, 0x88, 0x56, 0xe5, 0x00]);
  });
  it('clamps the default and requested bit rates like aac_encode_init', () => {
    expect(new AacEncoder({sampleRate: 44100, channels: 1}).bitRate).toBe(69000);
    expect(new AacEncoder({sampleRate: 44100, channels: 2}).bitRate).toBe(128000);
    expect(new AacEncoder({sampleRate: 8000, channels: 1, bitRate: 1000000}).bitRate).toBe(48000);
  });
  it('emits ceil((N + 1024) / 1024) packets with the encoder delay in their timestamps', () => {
    const {packets} = run({sampleRate: 48000, channels: 2}, 5000);
    expect(packets.length).toBe(Math.ceil((5000 + 1024) / 1024));
    expect(packets.map(p => p.pts)).toEqual(packets.map((_, i) => i * 1024 - 1024));
    expect(packets.reduce((s, p) => s + p.duration, 0)).toBe(5000 + 1024);
    expect(packets.at(-1)!.duration).toBe((5000 + 1024) % 1024);
  });
  it('identifies the encoder in the first packet unless bitexact', () => {
    const ident = Buffer.from(LIBAVCODEC_IDENT);
    const normal = run({sampleRate: 44100, channels: 1}, 3000).packets, exact = run({sampleRate: 44100, channels: 1, bitexact: true}, 3000).packets;
    expect(Buffer.from(normal[0]!.data).includes(ident)).toBe(true);
    expect(normal.slice(1).some(p => Buffer.from(p.data).includes(ident))).toBe(false);
    expect(exact.some(p => Buffer.from(p.data).includes(ident))).toBe(false);
  });
  it('is deterministic across encoder instances', () => {
    const a = run({sampleRate: 44100, channels: 2, bitRate: 96000}, 4096).packets, b = run({sampleRate: 44100, channels: 2, bitRate: 96000}, 4096).packets;
    expect(a.map(p => Buffer.from(p.data).toString('hex'))).toEqual(b.map(p => Buffer.from(p.data).toString('hex')));
  });
  it('refuses unsupported layouts, rates, frames and non-finite input explicitly', () => {
    expect(() => new AacEncoder({sampleRate: 44100, channels: 3 as 2})).toThrow(AacEncoderError);
    expect(() => new AacEncoder({sampleRate: 22000, channels: 1})).toThrow(/sample rate/);
    const enc = new AacEncoder({sampleRate: 44100, channels: 1});
    expect(() => enc.encode([new Float32Array(1025)])).toThrow(/Invalid AAC input frame/);
    expect(() => enc.encode([new Float32Array(10), new Float32Array(10)])).toThrow(/Invalid AAC input frame/);
    enc.encode([new Float32Array(1024).fill(NaN)]);
    expect(() => enc.encode([new Float32Array(1024)])).toThrow(/NaN/);
    const done = new AacEncoder({sampleRate: 44100, channels: 1});
    done.flush();
    expect(() => done.encode([new Float32Array(4)])).toThrow(/flushed/);
  });
});

describe('CLI refusals', () => {
  const wav = (() => {
    const n = 2048, b = Buffer.alloc(44 + n * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(22000, 24); b.writeUInt32LE(44000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
    return new Uint8Array(b);
  })();
  async function exec(args: string[], out = '/o.aac') {
    const sink = collectingOutput();
    let opened = 0;
    const result = await new FFmpeg({backend: createMediaBackend(), filesystem: {async openRead() { return {size: BigInt(wav.length), async readAt(at, len) { return wav.slice(Number(at), Number(at) + len); }}; }, async openWrite() { opened++; return sink.output; }}})
      .exec(['-i', '/in.wav', ...args, out]);
    return {result, opened};
  }
  it('refuses unported coders, PCE, other muxers and resampling before opening the output', async () => {
    for (const [args, out] of [[['-aac_coder', 'fast'], '/o.aac'], [['-aac_pce', '1'], '/o.aac'], [['-c:a', 'aac'], '/o.m4a'], [['-c:a', 'aac', '-f', 'matroska'], '/o.mkv'], [[], '/o.aac'], [['-af', 'volume=2'], '/o.aac']] as const) {
      const {result, opened} = await exec([...args], out);
      expect(result.exitCode, args.join(' ') + out).toBe(1);
      expect(opened).toBe(0);
    }
  });
});

describe('set_string_bool restatement', () => {
  /** Naive C-level restatement: strcmp "auto", av_match_name (per-name strncasecmp over max(len)), strtol + (int) store. */
  function naive(val: string): number | 'EINVAL' {
    const match = (names: string) => names.split(',').some(n => { const len = Math.max(n.length, val.length); return val.slice(0, len).toLowerCase() === n.slice(0, len).toLowerCase(); });
    let n: number;
    if (val === 'auto') n = -1;
    else if (match('true,y,yes,enable,enabled,on')) n = 1;
    else if (match('false,n,no,disable,disabled,off')) n = 0;
    else {
      let i = 0;
      while (' \t\n\v\f\r'.includes(val[i] ?? 'x')) i++;
      let neg = false;
      if (val[i] === '+' || val[i] === '-') { neg = val[i] === '-'; i++; }
      const digitsStart = i;
      let acc = 0n;
      while (i < val.length && val[i]! >= '0' && val[i]! <= '9') { acc = acc * 10n + BigInt(val.charCodeAt(i) - 48); i++; }
      const end = i === digitsStart ? 0 : i;
      if (end !== val.length) return 'EINVAL';
      let l = neg ? -acc : acc;
      if (l > 2n ** 63n - 1n) l = 2n ** 63n - 1n;
      if (l < -(2n ** 63n)) l = -(2n ** 63n);
      n = Number(BigInt.asIntN(32, l));
    }
    return n < -1 || n > 1 ? 'EINVAL' : n;
  }
  it('agrees with the restatement on words, cases, whitespace, signs and overflow', () => {
    const values = ['auto', 'AUTO', 'Auto', 'true', 'TRUE', 'y', 'Y', 'yes', 'enable', 'enabled', 'ENABLED', 'on', 'false', 'n', 'no', 'disable', 'disabled', 'off', 'OFF',
      '', ' ', '+', '-', '0', '1', '-1', '2', '-2', ' 1', '\t-1', '1 ', '+1', '01', '0x1', '4294967297', '4294967295', '-4294967295', '18446744073709551617', '99999999999999999999', 'tru', 'truex', 'all', 'ALL', 'en', '1.0'];
    for (const v of values) {
      const want = naive(v);
      if (want === 'EINVAL') {
        let status: number | undefined;
        try { parseAacBool('aac_ms', v); } catch (error) { status = (error as {exitCode?: number}).exitCode; }
        expect(status, JSON.stringify(v)).toBe(234);
      } else expect(parseAacBool('aac_ms', v), JSON.stringify(v)).toBe(want);
    }
  });
});

describe('AacEncoder frame sizes', () => {
  it('accepts only one short frame, as the last one, like libavcodec encode.c', () => {
    const enc = new AacEncoder({sampleRate: 48000, channels: 1});
    enc.encode([new Float32Array(1024)]);
    expect(() => enc.encode([new Float32Array(1025)])).toThrow(/Invalid AAC input frame/);
    enc.encode([new Float32Array(1000)]);
    expect(() => enc.encode([new Float32Array(1024)])).toThrow(/not respected for a non-last frame/);
    expect(() => enc.encode([new Float32Array(10)])).toThrow(AacEncoderError);
    expect(enc.flush().length).toBeGreaterThan(0);
  });
});
