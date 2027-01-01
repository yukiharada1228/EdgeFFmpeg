import {expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {AacEncoder} from '@edge-ffmpeg/avcodec';
import type {AacEncoderOptions} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
import {collectingOutput} from '../helpers/output.js';

pinnedReference();
const ffmpeg = resolve('.build/reference/ffmpeg');
const dir = mkdtempSync(join(tmpdir(), 'edge-aacenc-'));
process.on('exit', () => rmSync(dir, {recursive: true, force: true}));

/** Signals chosen to exercise long/short block switching, M/S, intensity stereo, PNS, TNS and clip avoidance. */
const signals = {
  tones: {ch: 2, expr: 'aevalsrc=0.3*sin(2*PI*330*t)+0.2*sin(2*PI*1234*t)*lt(mod(t\\,0.5)\\,0.1)+0.1*(random(0)-0.5)|0.25*sin(2*PI*550*t)+0.15*sin(2*PI*4321*t)+0.05*(random(1)-0.5)', d: 1.5},
  clicks: {ch: 2, expr: 'aevalsrc=0.8*lt(mod(t\\,0.25)\\,0.003)*sin(2*PI*3000*t)+0.05*sin(2*PI*200*t)|0.6*lt(mod(t+0.1\\,0.33)\\,0.002)', d: 1.2},
  pink: {ch: 2, expr: 'anoisesrc=c=pink:a=0.5:seed=7', d: 1},
  correlated: {ch: 2, expr: 'aevalsrc=0.4*sin(2*PI*523*t)+0.1*(random(0)-0.5)|0.38*sin(2*PI*523*t)+0.1*(random(0)-0.5)', d: 1.2},
  loud: {ch: 2, expr: 'aevalsrc=0.99*sin(2*PI*440*t)+0.3*(random(0)-0.5)|0.99*sin(2*PI*660*t)', d: 1},
  sine: {ch: 1, expr: 'sine=f=440', d: 1.3},
  mix: {ch: 1, expr: 'aevalsrc=0.2*sin(2*PI*110*t)+0.2*sin(2*PI*1760*t)+0.1*sin(2*PI*7040*t)+0.05*sin(2*PI*14080*t)+0.02*(random(0)-0.5)', d: 1.1},
} as const;
type SignalName = keyof typeof signals;

function wav(name: SignalName, rate: number, format = 'pcm_s16le'): string {
  const s = signals[name], path = join(dir, `${name}-${rate}-${format}.wav`);
  const r = spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `${s.expr}:d=${s.d}`.replace('sine=f=440:', 'sine=f=440:r=' + rate + ':'), '-ac', String(s.ch), '-ar', String(rate), '-c:a', format, path]);
  expect(r.status, r.stderr?.toString()).toBe(0);
  return path;
}
function native(input: string, args: string[], out = 'native.adts'): {status: number | null; bytes: Uint8Array; stderr: string} {
  const path = join(dir, out);
  rmSync(path, {force: true});
  const r = spawnSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', input, ...args, path], {encoding: 'buffer'});
  let bytes = new Uint8Array(0);
  try { bytes = new Uint8Array(readFileSync(path)); } catch { /* no output */ }
  return {status: r.status, bytes, stderr: r.stderr.toString()};
}
function adtsPayloads(bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length;) {
    expect(bytes[i]).toBe(0xff);
    const len = ((bytes[i + 3]! & 3) << 11) | (bytes[i + 4]! << 3) | (bytes[i + 5]! >> 5);
    out.push(bytes.subarray(i + 7, i + len));
    i += len;
  }
  return out;
}
async function edge(input: string, args: string[], out = '/out.adts') {
  const data = new Uint8Array(readFileSync(input)), sink = collectingOutput();
  let opened = 0;
  const frontend = new FFmpeg({backend: createMediaBackend(), budget: {maxResidentBytes: 1 << 24, maxBufferBytes: 65536, maxPendingPackets: 8, maxCpuTimeMs: 60000},
    filesystem: {async openRead() { return {size: BigInt(data.length), async readAt(at, length) { return data.slice(Number(at), Number(at) + Math.min(length, 8192)); }}; },
      async openWrite() { opened++; return sink.output; }}});
  const result = await frontend.exec(['-y', '-i', '/in.wav', ...args, out]);
  return {result, bytes: sink.bytes(), opened, committed: sink.committed};
}
/** Library path: the AacEncoder API fed the same fltp frames the CLI builds. */
function encodeApi(input: string, options: Omit<AacEncoderOptions, 'sampleRate' | 'channels'>): Uint8Array[] {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', input, '-f', 'f32le', '-'], {encoding: 'buffer', maxBuffer: 1 << 26});
  const probe = spawnSync(resolve('.build/reference/ffprobe'), ['-v', 'error', '-show_entries', 'stream=sample_rate,channels', '-of', 'json', input], {encoding: 'utf8'});
  const info = (JSON.parse(probe.stdout) as {streams: {sample_rate: string; channels: number}[]}).streams[0]!;
  const ch = info.channels as 1 | 2, pcm = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength / 4);
  const enc = new AacEncoder({...options, sampleRate: Number(info.sample_rate), channels: ch});
  const out: Uint8Array[] = [], frames = pcm.length / ch;
  for (let s = 0; s < frames; s += 1024) {
    const n = Math.min(1024, frames - s);
    const planes = Array.from({length: ch}, (_, c) => Float32Array.from({length: n}, (_, i) => pcm[(s + i) * ch + c]!));
    for (const p of enc.encode(planes)) out.push(p.data);
  }
  for (const p of enc.flush()) out.push(p.data);
  return out;
}

const cases: [SignalName, number, string[]][] = [
  ['tones', 44100, ['-c:a', 'aac']], ['tones', 48000, ['-c:a', 'aac', '-b:a', '128k']], ['tones', 44100, ['-c:a', 'aac', '-b:a', '192k']],
  ['clicks', 48000, ['-c:a', 'aac']], ['clicks', 44100, ['-c:a', 'aac', '-b:a', '192k']],
  ['pink', 44100, ['-c:a', 'aac', '-b:a', '128k']], ['pink', 48000, ['-c:a', 'aac', '-b:a', '64k']],
  ['correlated', 48000, ['-c:a', 'aac']], ['loud', 44100, ['-c:a', 'aac', '-b:a', '192k']],
  ['sine', 44100, ['-c:a', 'aac']], ['sine', 48000, ['-c:a', 'aac', '-b:a', '128k']], ['mix', 44100, ['-c:a', 'aac', '-b:a', '192k']],
  ['tones', 44100, ['-c:a', 'aac', '-q:a', '1.5']], ['mix', 48000, ['-c:a', 'aac', '-q:a', '4']],
  ['correlated', 44100, ['-c:a', 'aac', '-aac_ms', '0']], ['correlated', 44100, ['-c:a', 'aac', '-aac_ms', '1', '-aac_is', '0']],
  ['clicks', 48000, ['-c:a', 'aac', '-aac_tns', '0', '-aac_pns', 'false']], ['pink', 44100, ['-c:a', 'aac', '-profile:a', 'mpeg2_aac_low']],
  ['tones', 48000, ['-c:a', 'aac', '-bitexact']], ['sine', 44100, ['-b:a', '96k', '-f', 'adts']],
];

it('encodes ADTS byte-identically to Native on the CLI path', async () => {
  for (const [name, rate, args] of cases) {
    const input = wav(name, rate), ref = native(input, args);
    expect(ref.status, ref.stderr).toBe(0);
    const got = await edge(input, args);
    expect(got.result.exitCode, JSON.stringify(got.result.diagnostics) + name + args.join(' ')).toBe(0);
    expect(Buffer.from(got.bytes).equals(Buffer.from(ref.bytes)), `${name} ${rate} ${args.join(' ')}`).toBe(true);
  }
}, 240000);

it('encodes the same packets through the AacEncoder API as Native', () => {
  const rows: [SignalName, number, Omit<AacEncoderOptions, 'sampleRate' | 'channels'>, string[]][] = [
    ['tones', 44100, {}, []], ['clicks', 48000, {bitRate: 192000}, ['-b:a', '192k']], ['sine', 48000, {quality: 2}, ['-q:a', '2']],
    ['correlated', 44100, {intensityStereo: false, midSide: 1}, ['-aac_is', '0', '-aac_ms', '1']],
  ];
  for (const [name, rate, options, args] of rows) {
    const input = wav(name, rate), ref = native(input, ['-c:a', 'aac', ...args]);
    expect(ref.status).toBe(0);
    const want = adtsPayloads(ref.bytes), got = encodeApi(input, options);
    expect(got.length).toBe(want.length);
    got.forEach((p, i) => expect(Buffer.from(p).equals(Buffer.from(want[i]!)), `${name} packet ${i}`).toBe(true));
  }
}, 120000);

it('converts every PCM input sample format like Native before encoding', async () => {
  for (const format of ['pcm_u8', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_f64le', 'pcm_alaw']) {
    const input = wav('tones', 48000, format), ref = native(input, ['-c:a', 'aac']);
    expect(ref.status).toBe(0);
    const got = await edge(input, ['-c:a', 'aac']);
    expect(got.result.exitCode, format).toBe(0);
    expect(Buffer.from(got.bytes).equals(Buffer.from(ref.bytes)), format).toBe(true);
  }
}, 120000);

it('fails like Native for unported profiles and invalid coder values before opening the output', async () => {
  const input = wav('sine', 44100);
  for (const args of [['-c:a', 'aac', '-profile:a', 'aac_main'], ['-c:a', 'aac', '-profile:a', 'aac_ltp'], ['-c:a', 'aac', '-aac_coder', 'anmr'], ['-c:a', 'aac', '-aac_coder', '2']]) {
    const ref = native(input, args);
    expect(ref.status).not.toBe(0);
    const got = await edge(input, args);
    expect(got.result.exitCode, args.join(' ')).toBe(ref.status);
    expect(got.opened).toBe(0);
  }
  // Native encodes these; the port refuses them explicitly instead of silently substituting.
  for (const [args, out] of [[['-c:a', 'aac', '-aac_coder', 'fast'], '/out.adts'], [['-c:a', 'aac', '-aac_pce', '1'], '/out.adts'], [['-c:a', 'aac'], '/out.mkv'], [['-c:a', 'aac', '-f', 'mp4'], '/out.mp4']] as const) {
    const got = await edge(input, [...args], out);
    expect(got.result.exitCode).toBe(1);
    expect(got.opened).toBe(0);
  }
}, 60000);
