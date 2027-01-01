import {afterAll, beforeAll, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {applyMovTextSamples, buildMovVariant} from '@edge-ffmpeg/containers';
import type {Mp4MuxTrack, MovVariantStream} from '@edge-ffmpeg/containers';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {randomAss, randomSrt, randomVtt} from '../helpers/subtitle-fuzz.js';

// mov_text (3GPP timed text, tx3g) against the pinned Native reference: the movtextenc.c encoder from SRT/ASS/WebVTT into
// mp4/mov/ipod (movenc.c's tx3g/text sample entry, sbtl/text handler, nmhd/gmhd, btrt, the subtitle end samples) and
// framecrc; the movtextdec.c decoder from the tx3g/text tracks of MP4/MOV inputs (mov.c's entry and edit list) to
// srt/ass/webvtt/framecrc/framemd5, including hand-built samples with every modifier box; -c copy of mov_text tracks
// MP4->MP4/MOV/iPod alongside copied video and audio; a second text input encoded next to copied MP4 streams. Complete
// outputs byte-identical to Native on the backend API and the Node launcher, Native's failures with the same status (no
// output here), refusals before any output.
const native = resolve('.build/reference/ffmpeg');
const FUZZ_FILES = 100;
let root = '';
let commands = 0;
const budget = {maxResidentBytes: 64 * 1024 * 1024, maxBufferBytes: 1024 * 1024, maxPendingPackets: 64, maxCpuTimeMs: 120000};
function run(args: readonly string[]) { return spawnSync(native, ['-hide_banner', '-v', 'error', '-nostdin', ...args], {cwd: root, encoding: 'latin1', timeout: 60000}); }
async function edge(args: readonly string[]) { const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536}); return new FFmpeg({filesystem, backend: createMediaBackend(), budget}).exec(args); }
const file = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name)) : null);
const clear = (...names: string[]) => { for (const name of names) rmSync(join(root, name), {force: true}); };
const edgeArgs = (args: readonly string[]) => args.map((arg, i, all) => (all[i - 1] === '-i' ? '/' + arg : arg));
function make(args: readonly string[]) { const result = spawnSync(native, ['-v', 'error', '-y', ...args], {cwd: root, encoding: 'latin1'}); if (result.status) throw new Error(`${args.join(' ')}\n${result.stderr}`); }

const be16 = (n: number) => [(n >> 8) & 255, n & 255], be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (text: string) => Array.from(Buffer.from(text, 'utf8'));
const box = (type: string, body: readonly number[]) => [...be32(body.length + 8), ...ascii(type), ...body];
/** A tx3g sample: the text length, the text and modifier boxes. */
const sample = (text: string | readonly number[], ...boxes: (readonly number[])[]) => { const bytes = typeof text === 'string' ? ascii(text) : [...text]; return [...be16(bytes.length), ...bytes, ...boxes.flat()]; };
const styleRecord = (start: number, end: number, font: number, flags: number, size: number, rgba: number) => [...be16(start), ...be16(end), ...be16(font), flags, size, ...be32(rgba)];
const styl = (...records: (readonly number[])[]) => box('styl', [...be16(records.length), ...records.flat()]);
/** A tx3g sample description: justification, background, default style and font table. */
function description(h: number, v: number, back: number, style: readonly number[], fonts: readonly (readonly [number, string])[]) {
  const table = fonts.flatMap(([id, name]) => [...be16(id), ascii(name).length, ...ascii(name)]);
  return [0, 0, 0, 0, h & 255, v & 255, ...be32(back), 0, 0, 0, 0, 0, 0, 0, 0, ...style, ...box('ftab', [...be16(fonts.length), ...table])];
}
/** An mp4 file with one mov_text track holding `samples` (1 s apart), written by the MOV-family writer. */
function craftMp4(samples: readonly (readonly number[])[], extradata: readonly number[]): Buffer {
  let position = 44n;
  const planned = samples.map((data, i) => { const entry = {size: data.length, position, pts: BigInt(i) * 1000n, dts: BigInt(i) * 1000n, duration: 1000, flags: 1}; position += BigInt(data.length); return entry; });
  const plan: Mp4MuxTrack[] = [{info: {index: 0, id: 1, type: 'subtitle', codecTag: 'tx3g', width: 0, height: 0, timeBase: {num: 1n, den: 1000n}, duration: 0n, sampleCount: BigInt(samples.length), defaultDisposition: false, sampleEntry: new Uint8Array(8)}, samples: planned}];
  const layout = applyMovTextSamples(plan, [true]);
  const stream: MovVariantStream = {codec: 'mov_text', tag: 'tx3g', extradata: Uint8Array.from(extradata), bitRate: 0n, width: 0, height: 0, compressorName: new Uint8Array(0)};
  const built = buildMovVariant(layout.plan, [stream], {mode: 'mp4', bitexact: true, maxMetadataBytes: 1 << 20});
  const media = layout.writes.map(write => (write.sample === null ? [0, 0] : samples[write.sample]!)).flat();
  return Buffer.concat([built.header, Uint8Array.from(media), built.moov]);
}

beforeAll(() => {
  pinnedReference();
  root = mkdtempSync(join(tmpdir(), 'edgeffmpeg-movtext-'));
  for (const name of readdirSync('tests/fixtures/subtitles').filter(entry => /\.(srt|ass|vtt)$/.test(entry))) copyFileSync(join('tests/fixtures/subtitles', name), join(root, name));
  for (let seed = 1; seed <= FUZZ_FILES; seed++) {
    writeFileSync(join(root, `fz${seed}.srt`), Buffer.from(randomSrt(seed * 7919), 'latin1'));
    writeFileSync(join(root, `fz${seed}.ass`), Buffer.from(randomAss(seed * 7919), 'latin1'));
    writeFileSync(join(root, `fz${seed}.vtt`), Buffer.from(randomVtt(seed * 6271), 'latin1'));
  }
  // MP4/MOV inputs written by Native: subtitle-only tracks in each muxer, overlapping events, video+audio+subtitle, two
  // subtitle tracks with languages, and video(+audio) files for the second-input mux.
  make(['-i', 'styled.srt', '-c:s', 'mov_text', '-fflags', '+bitexact', 'sub.mp4']);
  make(['-i', 'movtext.ass', '-c:s', 'mov_text', 'ass.mp4']);
  make(['-i', 'styled.ass', '-c:s', 'mov_text', 'ass.mov']);
  make(['-i', 'styled.vtt', '-c:s', 'mov_text', 'vtt.m4v']);
  make(['-i', 'overlap.srt', '-c:s', 'mov_text', 'overlap.mp4']);
  make(['-f', 'lavfi', '-i', 'testsrc=s=32x32:r=10:d=6', '-f', 'lavfi', '-i', 'sine=r=22050:d=6', '-i', 'styled.srt', '-map', '0', '-map', '1', '-map', '2', '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'mov_text', '-fflags', '+bitexact', 'av.mp4']);
  make(['-i', 'styled.srt', '-i', 'unordered.ass', '-map', '0', '-map', '1', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=fra', 'two.mp4']);
  make(['-f', 'lavfi', '-i', 'testsrc=s=32x32:r=10:d=6', '-f', 'lavfi', '-i', 'sine=r=22050:d=6', '-map', '0', '-map', '1', '-c:v', 'mpeg4', '-c:a', 'aac', '-fflags', '+bitexact', 'va.mp4']);
  make(['-f', 'lavfi', '-i', 'testsrc=s=32x32:r=25:d=5', '-c:v', 'mpeg4', '-fflags', '+bitexact', 'v.mp4']);
  // Hand-built samples through the decoder: wrap boxes, ignored karaoke boxes, style records that are empty, equal to the
  // default, adjacent and mergeable, overlapping (invalid), truncated, repeated; highlights with and without a colour; a
  // 64-bit box size, a text length past the sample, CR/LF, invalid UTF-8, fonts from the table; and broken samples.
  const normal = description(1, -1, 0x102030ff, styleRecord(0, 0, 1, 0, 18, 0xffffffff), [[1, 'Serif'], [2, 'Mono']]);
  const samples = [
    sample('wrap one', box('twrp', [1])), sample('wrap none', box('twrp', [0])), sample('karaoke', box('krok', [0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 3])),
    sample('abcdefgh', styl(styleRecord(0, 2, 1, 1, 18, 0xff0000ff), styleRecord(2, 2, 1, 2, 18, 0xffffffff), styleRecord(2, 4, 1, 0, 18, 0xffffffff), styleRecord(4, 6, 2, 4, 24, 0x00ff0080), styleRecord(6, 8, 2, 4, 24, 0x00ff0080))),
    sample('overlap', styl(styleRecord(0, 4, 1, 1, 18, 0xffffffff), styleRecord(2, 6, 1, 2, 18, 0xffffffff))),
    sample('truncated', box('styl', [0, 5, ...styleRecord(0, 3, 1, 1, 18, 0xffffffff)])),
    sample('two styl', styl(styleRecord(0, 3, 1, 1, 18, 0xffffffff)), styl(styleRecord(4, 8, 1, 2, 30, 0x11223344))),
    sample('highlight', box('hlit', [...be16(2), ...be16(5)])), sample('coloured', box('hlit', [...be16(0), ...be16(3)]), box('hclr', be32(0x12345678))),
    sample('color then hl', styl(styleRecord(1, 4, 1, 0, 18, 0xff000000)), box('hlit', [...be16(2), ...be16(6)])),
    sample('wide box', [0, 0, 0, 1, ...ascii('hlit'), 0, 0, 0, 0, 0, 0, 0, 20, ...be16(1), ...be16(3)]),
    [...be16(40), ...ascii('short text')], sample('crlf\r\nline\nend'), sample([0x61, 0xff, 0x62, 0xc3]), sample('日本語 text', styl(styleRecord(1, 2, 1, 1, 18, 0xffffffff))),
    sample('', box('hlit', [...be16(0), ...be16(1)])), sample('bad box', [0, 0, 0, 4, ...ascii('styl')]), [0, 1], [7], sample('after errors'),
  ];
  writeFileSync(join(root, 'boxes.mp4'), craftMp4(samples, normal));
  writeFileSync(join(root, 'short-desc.mp4'), craftMp4(samples.slice(0, 6), normal.slice(0, 30)));
  writeFileSync(join(root, 'bad-ftab.mp4'), craftMp4(samples.slice(3, 8), [...normal.slice(0, 38), 0, 9, 0, 1, 20, ...ascii('xy')]));
  for (const [h, v] of [[0, 0], [0, 1], [0, -1], [1, 0], [1, 1], [-1, 0], [-1, 1], [-1, -1], [2, 5]] as const)
    writeFileSync(join(root, `align${h}${v}.mp4`), craftMp4(samples.slice(3, 5), description(h, v, 0xa0b0c080, styleRecord(0, 0, 2, 7, 22, 0x80ff4020), [[2, 'Bold Font'], [1, 'Other']])));
  writeFileSync(join(root, 'nofonts.mp4'), craftMp4(samples.slice(3, 5), description(1, -1, 0, styleRecord(0, 0, 1, 0, 18, 0xffffffff), [])));
});
afterAll(() => { console.log(`mov_text differential: ${commands} ffmpeg commands compared byte for byte`); if (root) rmSync(root, {recursive: true, force: true}); });

let serial = 0;
/**
 * One command written as Native argv with the input names after -i and the output last: both succeed with identical
 * bytes, or both fail with the same status (and Edge leaves no file).
 */
async function compare(line: string): Promise<void> {
  const args = line.trim().split(/\s+/), output = args.at(-1)!, ext = output.slice(output.lastIndexOf('.') + 1), k = ++serial;
  const nativeFile = `n${k}.${ext}`, edgeFile = `e${k}.${ext}`;
  clear(nativeFile, edgeFile);
  const reference = run(['-y', ...args.slice(0, -1), nativeFile]);
  const result = await edge(['-y', ...edgeArgs(args.slice(0, -1)), '/' + edgeFile]);
  expect(result.exitCode, `${line}\n${reference.stderr}\n${JSON.stringify(result.diagnostics)}`).toBe(reference.status);
  if (reference.status === 0) {
    const expected = file(nativeFile)!, actual = file(edgeFile);
    expect(actual, line).not.toBeNull();
    expect(actual!.equals(expected), line).toBe(true);
  } else expect(existsSync(join(root, edgeFile)), line).toBe(false);
  clear(nativeFile, edgeFile);
  commands++;
}
/** Native fails with `nativeLine` in its log and `status`; Edge reports `message` last with the same status and no output. */
async function failsLikeNative(line: string, message: string, status: number, nativeLine = message): Promise<void> {
  const args = line.trim().split(/\s+/), k = ++serial, output = `f${k}.${args.at(-1)!.split('.').at(-1)}`;
  const reference = run(['-y', ...args.slice(0, -1), output]);
  expect(reference.status, `${line}\n${reference.stderr}`).toBe(status);
  expect(reference.stderr, line).toContain(nativeLine);
  const result = await edge(['-y', ...edgeArgs(args.slice(0, -1)), '/e' + output]);
  expect(result.exitCode, `${line} ${JSON.stringify(result.diagnostics)}`).toBe(status);
  expect(result.diagnostics.map(entry => entry.message), line).toContain(message);
  expect(existsSync(join(root, 'e' + output)), line).toBe(false);
  clear(output);
  commands++;
}
async function refused(args: readonly string[], pattern: RegExp): Promise<void> {
  const output = args.at(-1)!;
  clear(output.slice(1));
  const result = await edge(['-y', ...args]);
  expect(result.exitCode, `${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(1);
  expect(result.diagnostics.at(-1)?.message, args.join(' ')).toMatch(pattern);
  expect(existsSync(join(root, output.slice(1))), args.join(' ')).toBe(false);
}

const ENCODE_SHAPES = ['-c:s mov_text o.mp4', '-c:s mov_text o.mov', '-c:s mov_text -fflags +bitexact o.m4a', '-map 0 -c:s mov_text -f framecrc o.crc', '-c:s mov_text -ss 2.5 o.mp4',
  '-c:s mov_text -t 4 o.mov', 'IN-itsoffset -2.5 -c:s mov_text o.mp4', 'IN-ss 2.5 -c:s mov_text -bitexact o.mp4', '-scodec mov_text -metadata:s:s:0 language=jpn o.mov'];
function shaped(shape: string, input: string, declare: string | null): string {
  const parts = shape.split(' '), pre: string[] = [], post: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith('IN-')) { pre.push(parts[i]!.slice(2), parts[i + 1]!); i++; }
    else post.push(parts[i]!);
  }
  return [...pre, ...(declare ? ['-f', declare] : []), '-i', input, ...post].join(' ');
}

it('matches Native encoding every SRT/ASS/WebVTT fixture to mov_text in mp4, mov, ipod and framecrc, with time options', async () => {
  const inputs = readdirSync(root).filter(name => /^[a-z][a-z0-9-]*\.(srt|ass|vtt)$/.test(name) && !/^(fz|[nef]\d)/.test(name));
  expect(inputs.length).toBe(20);
  for (const name of inputs) {
    const declare = name === 'malformed.srt' ? 'srt' : name === 'nohead.vtt' ? 'webvtt' : null;
    for (const shape of ENCODE_SHAPES) await compare(shaped(shape, name, declare));
  }
}, 600000);

it(`matches Native encoding ${FUZZ_FILES * 3} generated SRT/ASS/WebVTT files to mov_text`, async () => {
  for (let seed = 1; seed <= FUZZ_FILES; seed++) {
    await compare(`-f srt -i fz${seed}.srt -c:s mov_text o.mp4`);
    await compare(`-f ass -i fz${seed}.ass -c:s mov_text o.mov`);
    await compare(`-f webvtt -i fz${seed}.vtt -c:s mov_text o.m4v`);
    if (seed % 4 === 0) await compare(`-ss 1.2 -f ass -i fz${seed}.ass -c:s mov_text -fflags +bitexact o.mp4`);
  }
}, 900000);

it('matches Native decoding MP4/MOV mov_text tracks to srt, ass, webvtt, framecrc and framemd5', async () => {
  const shapes = ['o.srt', 'o.ass', 'o.vtt', '-map 0:s -c copy -f framecrc o.crc', '-map 0:s:0 -c:s ass -f framemd5 o.md5', '-c:s text o.srt', 'IN-itsoffset -1.5 o.srt',
    '-ss 2.5 o.ass', '-t 3 o.vtt', 'IN-flags +bitexact o.ass', '-map 0:s -c copy -bitexact -f framemd5 o.md5', '-vn -an -c:s webvtt -f framecrc o.crc'];
  // Several subtitle streams into the checksum muxers are refused (see below), so two.mp4 maps one of them there.
  for (const name of ['sub.mp4', 'ass.mp4', 'ass.mov', 'vtt.m4v', 'overlap.mp4', 'av.mp4', 'two.mp4']) for (const shape of shapes) await compare(shaped(name === 'two.mp4' ? shape.replace('-map 0:s ', '-map 0:s:1 ') : shape, name, null));
  for (const line of ['-i two.mp4 -map 0:s:1 o.srt', '-i two.mp4 -map 0:1 -c:s ass o.ass', '-i av.mp4 -map 0:2 o.vtt', '-f mp4 -i sub.mp4 o.srt', '-f mov -i ass.mov -map 0:s -c copy -f framecrc o.crc',
    '-i av.mp4 -c:s:0 srt o.srt', '-i sub.mp4 -c:0 webvtt o.vtt', '-i av.mp4 -map 0:s -c copy -f framemd5 o.md5']) await compare(line);
}, 600000);

it('matches Native decoding hand-built tx3g samples: modifier boxes, style records, sample descriptions and broken samples', async () => {
  for (const name of readdirSync(root).filter(entry => /^(boxes|short-desc|bad-ftab|align.*|nofonts)\.mp4$/.test(entry)))
    for (const shape of ['o.ass', 'o.srt', '-map 0:s -c:s ass -f framemd5 o.md5', '-map 0:s -c copy -f framecrc o.crc', 'IN-flags +bitexact o.ass']) await compare(shaped(shape, name, null));
}, 300000);

it('matches Native decoding Native mov_text files made from the generated ASS corpus (encoder and decoder round trip)', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const reference = run(['-y', '-f', 'ass', '-i', `fz${seed}.ass`, '-c:s', 'mov_text', `rt${seed}.mp4`]);
    if (reference.status !== 0) continue;
    await compare(`-i rt${seed}.mp4 o.ass`);
    await compare(`-i rt${seed}.mp4 -map 0:s -c copy -f framecrc o.crc`);
  }
}, 600000);

it('matches Native copying mov_text tracks MP4 to MP4, MOV and iPod, alone and next to copied video and audio', async () => {
  const shapes = ['-map 0 -c copy o.mp4', '-map 0 -c copy o.mov', '-map 0 -c copy o.m4v', '-c copy -c:s copy o.mp4', '-map 0 -c copy -fflags +bitexact o.mp4', '-map 0:s -c copy o.mov',
    '-map 0:s -c:s copy -bitexact o.m4a'];
  for (const name of ['sub.mp4', 'ass.mp4', 'ass.mov', 'vtt.m4v', 'overlap.mp4', 'av.mp4', 'two.mp4', 'boxes.mp4']) for (const shape of shapes) await compare(`-i ${name} ${shape}`);
  for (const line of ['-i av.mp4 -map 0:v -map 0:s -c copy o.mp4', '-i av.mp4 -map 0:s -map 0:a -c copy o.mov', '-i av.mp4 -map 0:2 -map 0:0 -c copy o.mp4', '-i two.mp4 -map 0:s:1 -map 0:s:0 -c copy o.mp4',
    '-i av.mp4 -c copy o.mov', '-f mp4 -i ass.mov -map 0 -c copy o.mp4', '-i av.mp4 -map 0 -map -0:a -c copy o.m4v', '-i av.mp4 -map 0 -c copy -sn o.mov']) await compare(line);
}, 600000);

it('matches Native muxing a mov_text stream encoded from a second text input next to copied MP4 video and audio', async () => {
  for (const name of ['va.mp4', 'v.mp4']) for (const text of ['styled.srt', 'movtext.ass', 'overlap.srt', 'unordered.vtt', 'styled.ass'])
    for (const shape of ['-map 0 -map 1 -c copy -c:s mov_text o.mp4', '-map 0 -map 1 -c copy -c:s mov_text o.mov', '-c copy -c:s mov_text -fflags +bitexact o.m4v', '-map 0:v -map 1:s -c copy -c:s mov_text o.mp4'])
      await compare(`-i ${name} -i ${text} ${shape}`);
  await compare('-i va.mp4 -f ass -i unordered.ass -map 0 -map 1 -c copy -c:s mov_text o.mp4');
}, 600000);

it('fails like Native for codecs the MOV family has no tag for, missing encoders and muxer limits', async () => {
  const header = 'Could not write header (incorrect codec parameters ?): Invalid argument';
  await failsLikeNative('-i styled.srt -c:s copy o.mp4', 'Could not find tag for codec subrip in stream #0, codec not currently supported in container', 234);
  await failsLikeNative('-i styled.ass -c:s ass o.mov', 'Could not find tag for codec ass in stream #0, codec not currently supported in container', 234);
  await failsLikeNative('-i styled.vtt -c:s copy o.m4v', 'Could not find tag for codec webvtt in stream #0, codec not currently supported in container', 234);
  await failsLikeNative('-i styled.srt -map 0 o.mp4', 'Error selecting an encoder', 8);
  await failsLikeNative('-i styled.srt o.mp4', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.srt -c:s mov_text -sn o.mov', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.srt -c:s mov_text o.srt', 'Unsupported subtitles codec: mov_text', 234);
  await failsLikeNative('-i sub.mp4 -c copy o.srt', 'Unsupported subtitles codec: mov_text', 234);
  await failsLikeNative('-i sub.mp4 -c copy o.ass', 'ass muxer supports only codec ass for type subtitle', 234);
  await failsLikeNative('-i two.mp4 -map 0:s o.vtt', 'webvtt muxer does not support more than one stream of type subtitle', 234);
  await failsLikeNative('-i two.mp4 -map 0:s -c:s ass o.ass', 'ass muxer does not support more than one stream of type subtitle', 234);
  await failsLikeNative('-i two.mp4 -map 0:s o.srt', 'srt muxer does not support more than one stream of type subtitle', 234);
  await failsLikeNative('-i two.mp4 -map 0:s -c copy o.vtt', 'webvtt muxer supports only codec webvtt for type subtitle', 234);
  await failsLikeNative('-i av.mp4 -map 0 o.srt', 'Error selecting an encoder', 8);
  await failsLikeNative('-i timing.vtt -c:s mov_text o.mp4', 'Application provided duration: 359992000000 in stream 0 is invalid', 234);
  await failsLikeNative('-i va.mp4 -i styled.srt -map 0 -map 1 -c copy o.mp4', 'Could not find tag for codec subrip in stream #2, codec not currently supported in container', 234);
  await failsLikeNative('-i va.mp4 -i timing.vtt -map 0 -map 1 -c copy -c:s mov_text o.mp4', 'Application provided duration: 359992000000 in stream 2 is invalid', 234);
  expect(header.length).toBeGreaterThan(0);
}, 300000);

it('refuses unported mov_text shapes before any output', async () => {
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '/o.3gp'], /3gp/);
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '-f', 'psp', '/o.mp4'], /psp/);
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '/o.mkv'], /Matroska/);
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '-fflags', '+bitexact', '/o.webm'], /mov_text in Matroska/);
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '-metadata:s:s:0', 'title=x', '/o.mp4'], /language/);
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '-movflags', 'faststart', '/o.mp4'], /-movflags/);
  await refused(['-i', '/sub.mp4', '-map', '0', '-c', 'copy', '/o.3gp'], /3gp/);
  await refused(['-i', '/sub.mp4', '-c:s', 'mov_text', '/o.mp4'], /MP4 encoding is not implemented/);
  await refused(['-ss', '1', '-i', '/sub.mp4', '/o.srt'], /Input -ss on MP4\/MOV mov_text/);
  await refused(['-i', '/sub.mp4', '-map', '0:s', '-c:s', 'webvtt', '-fflags', '+bitexact', '/o.webm'], /WebM output of the mov_text track/);
  await refused(['-i', '/av.mp4', '-map', '0:v', '-c', 'copy', '/o.srt'], /video\/audio streams/);
  await refused(['-i', '/two.mp4', '-map', '0:s', '-c', 'copy', '-f', 'framecrc', '/o.crc'], /Several subtitle streams/);
  await refused(['-i', '/av.mp4', '-i', '/styled.srt', '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'mov_text', '/o.mp4'], /MP4 encoding is not implemented/);
  await refused(['-i', '/va.mp4', '-i', '/styled.srt', '-map', '1', '-map', '0', '-c', 'copy', '-c:s', 'mov_text', '/o.mp4'], /one last -map 1/);
  await refused(['-i', '/va.mp4', '-i', '/styled.srt', '-map', '0', '-c', 'copy', '-c:s', 'mov_text', '/o.mp4'], /unmapped text subtitle input/);
  await refused(['-i', '/va.mp4', '-i', '/styled.srt', '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'mov_text', '/o.3gp'], /one input and one output|3gp/);
});

it('produces the same bytes through the Node CLI launcher', () => {
  for (const [args, ext] of [[['-i', 'movtext.ass', '-c:s', 'mov_text'], 'mp4'], [['-i', 'ass.mp4'], 'ass'], [['-i', 'av.mp4', '-map', '0', '-c', 'copy'], 'mov'], [['-i', 'va.mp4', '-i', 'styled.srt', '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'mov_text'], 'mp4']] as const) {
    const k = ++serial, nativeFile = `cli-n${k}.${ext}`, edgeFile = `cli-e${k}.${ext}`;
    const reference = run(['-y', ...args, nativeFile]);
    expect(reference.status, reference.stderr).toBe(0);
    const result = spawnSync(process.execPath, ['tools/cli/run.mjs', '--root', root, '--', '-y', ...args.map((arg, i, all) => (all[i - 1] === '-i' ? '/' + arg : arg)), '/' + edgeFile], {encoding: 'utf8', timeout: 120000});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(file(edgeFile)!.equals(file(nativeFile)!)).toBe(true);
    commands++;
  }
}, 300000);
