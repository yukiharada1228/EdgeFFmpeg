import {afterAll, beforeAll, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {randomVtt} from '../helpers/subtitle-fuzz.js';

// WebVTT on the text subtitle pipeline: the webvtt demuxer (NOTE/STYLE/REGION skipping, identifiers and settings as side
// data, the header read ending at the first unparsable timing), the webvtt decoder (tags, escapes, character references,
// inline karaoke timestamps), the webvtt encoder and muxer, and the conversions vtt->vtt (stream copy with the side data,
// and re-encode), vtt<->srt, vtt<->ass, with the CLI's -ss/-t/-to/-itsoffset handling and the framecrc/framemd5 listings;
// ffprobe -show_streams/-show_format/-show_packets on WebVTT inputs. Complete outputs byte-identical to the pinned Native
// reference on the backend API and the Node launchers, Native's failures with the same message and status (no output
// here), refusals before any output, over hand-made fixtures (tests/fixtures/subtitles/*.vtt) and a generated corpus.
const native = resolve('.build/reference/ffmpeg'), nativeProbe = resolve('.build/reference/ffprobe');
const FUZZ_FILES = 160;
let root = '';
let commands = 0, probes = 0;
const fixtures: string[] = [];
beforeAll(() => {
  pinnedReference();
  root = mkdtempSync(join(tmpdir(), 'edgeffmpeg-webvtt-'));
  for (const name of readdirSync('tests/fixtures/subtitles').filter(file => /\.(srt|ass|vtt)$/.test(file))) { copyFileSync(join('tests/fixtures/subtitles', name), join(root, name)); if (name.endsWith('.vtt')) fixtures.push(name); }
  for (let seed = 1; seed <= FUZZ_FILES; seed++) writeFileSync(join(root, `fz${seed}.vtt`), Buffer.from(randomVtt(seed * 6271), 'latin1'));
});
afterAll(() => { console.log(`webvtt differential: ${commands} ffmpeg commands and ${probes} ffprobe commands compared byte for byte`); if (root) rmSync(root, {recursive: true, force: true}); });

const budget = {maxResidentBytes: 64 * 1024 * 1024, maxBufferBytes: 1024 * 1024, maxPendingPackets: 64, maxCpuTimeMs: 120000};
function run(args: readonly string[]) { return spawnSync(native, ['-hide_banner', '-v', 'error', '-nostdin', ...args], {cwd: root, encoding: 'latin1', timeout: 60000}); }
async function edge(args: readonly string[]) { const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536}); return new FFmpeg({filesystem, backend: createMediaBackend(), budget}).exec(args); }
const file = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name)) : null);
const clear = (...names: string[]) => { for (const name of names) rmSync(join(root, name), {force: true}); };
/**
 * The webvtt_probe signature. Native also attributes a .vtt file without it to the webvtt demuxer by extension (score 1)
 * when no other demuxer claims it; that fallback is not reproduced (the route refuses such inputs unless -f webvtt).
 */
const signed = (name: string) => /^(\xef\xbb\xbf)?WEBVTT([\n\r\t ]|$)/.test(readFileSync(join(root, name)).subarray(0, 10).toString('latin1'));
const edgeArgs = (args: readonly string[]) => args.map((arg, i, all) => (all[i - 1] === '-i' ? '/' + arg : arg));
/** Native attributes the file (above AVPROBE_SCORE_RETRY) to a ported text subtitle demuxer other than webvtt. */
function otherTextDemuxer(name: string): boolean {
  const probed = spawnSync(nativeProbe, ['-v', 'error', '-show_entries', 'format=format_name,probe_score', '-of', 'csv=p=0', name], {cwd: root, encoding: 'latin1'});
  const [formatName, score] = probed.stdout.trim().split(',');
  return probed.status === 0 && Number(score) > 25 && ['srt', 'ass', 'microdvd', 'mpl2', 'lrc', 'sami', 'subviewer', 'subviewer1', 'vplayer', 'realtext', 'jacosub', 'stl', 'pjs', 'mpsub', 'aqtitle'].includes(formatName ?? '');
}
let serial = 0;
/**
 * One command written as Native argv with the input name after -i and the output last: Native writes n<k>.<ext> and Edge
 * writes /e<k>.<ext> from the same arguments with VFS paths. Both succeed with identical bytes, or both fail with the
 * same status (and Edge leaves no file).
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
    expect(actual!.toString('latin1'), line).toBe(expected.toString('latin1'));
  } else expect(existsSync(join(root, edgeFile)), line).toBe(false);
  clear(nativeFile, edgeFile);
  commands++;
}
/** Native fails with `message` (the last line Edge reports) and `status`; Edge leaves no output. */
async function failsLikeNative(line: string, message: string, status: number, nativeLine = message): Promise<void> {
  const args = line.trim().split(/\s+/), k = ++serial, output = `f${k}.${args.at(-1)!.split('.').at(-1)}`;
  const reference = run(['-y', ...args.slice(0, -1), output]);
  expect(reference.status, `${line}\n${reference.stderr}`).toBe(status);
  expect(reference.stderr, line).toContain(nativeLine);
  const result = await edge(['-y', ...edgeArgs(args.slice(0, -1)), '/e' + output]);
  expect(result.exitCode, `${line} ${JSON.stringify(result.diagnostics)}`).toBe(status);
  expect(result.diagnostics.at(-1)?.message, line).toBe(message);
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
  if (output.startsWith('/')) expect(existsSync(join(root, output.slice(1))), args.join(' ')).toBe(false);
}

const SHAPES = ['o.vtt', 'o.srt', 'o.ass', '-c copy o.vtt', '-map 0 -c copy -f framecrc o.crc', '-map 0 -c copy -f framemd5 o.md5', '-map 0 -c:s webvtt -f framecrc o.crc',
  '-map 0 -c:s ass -f framemd5 o.md5', '-c:s text o.srt', '-ss 2.5 o.vtt', '-ss 2.5 -c copy o.vtt', '-t 4 o.vtt', '-t 4 -c copy o.vtt', 'IN-ss 2.5 o.vtt', 'IN-ss 2.5 -c copy o.vtt',
  'IN-ss 3 IN-t 3 -c copy o.vtt', 'IN-itsoffset -2.5 o.vtt', 'IN-itsoffset -2.5 -c copy o.vtt', 'IN-itsoffset 0.75 o.ass', 'IN-to 4 o.srt'];
/** A shape with IN- input options around `input` (declared with -f when `declare`). */
function shaped(shape: string, input: string, declare: boolean): string {
  const parts = shape.split(' '), pre: string[] = [], post: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith('IN-')) { pre.push(parts[i]!.slice(2), parts[i + 1]!); i++; }
    else post.push(parts[i]!);
  }
  return [...pre, ...(declare ? ['-f', 'webvtt'] : []), '-i', input, ...post].join(' ');
}

it('matches Native for every WebVTT fixture across transcode, copy, checksum and time-selection shapes', async () => {
  expect(fixtures.length).toBe(8);
  for (const name of fixtures) for (const shape of SHAPES) await compare(shaped(shape, name, name === 'nohead.vtt'));
}, 600000);

it('matches Native converting SRT and ASS fixtures to WebVTT', async () => {
  const inputs = readdirSync(root).filter(name => /^[a-z].*\.(srt|ass)$/.test(name) && !/^[nef]\d/.test(name));
  expect(inputs.length).toBe(12);
  for (const name of inputs) {
    const declare = name === 'malformed.srt' ? `-f ${name.split('.').at(-1)!} ` : '';
    for (const shape of ['o.vtt', '-map 0 -c:s webvtt -f framemd5 o.md5', '-ss 2.5 o.vtt', '-itsoffset -2.5 IN o.vtt', '-itsoffset 1 IN -t 3 o.vtt'])
      await compare(shape.includes('IN') ? shape.replace('IN', `${declare}-i ${name}`) : `${declare}-i ${name} ${shape}`);
  }
}, 300000);

it('matches Native command spellings: codec and map specifiers, format names, bitexact flags and offsets', async () => {
  for (const line of [
    '-i styled.vtt -scodec copy o.vtt', '-i styled.vtt -codec:s copy o.vtt', '-i styled.vtt -c:0 webvtt o.vtt', '-i styled.vtt -c:s:0 webvtt -f webvtt o.txt', '-f webvtt -i styled.vtt o.vtt',
    '-i styled.vtt -map 0:0 o.srt', '-i styled.vtt -map 0:s:0 -c copy o.vtt', '-i styled.vtt -map 0:s o.ass', '-i styled.vtt -c:v copy -c:a copy o.vtt', '-i styled.vtt -vn -an -dn o.vtt',
    '-i styled.vtt -c:s ssa o.ssa', '-i styled.vtt -c:s srt -f srt o.txt', '-i styled.vtt -to 5 o.vtt', '-to 5 -i styled.vtt -c copy o.vtt', '-ss 2 -to 5 -i styled.vtt o.vtt',
    '-i unordered.vtt -ss 2 -c copy o.vtt', '-ss 2 -i unordered.vtt -c copy o.vtt', '-ss 2 -i unordered.vtt o.vtt', '-ss 4 -i unordered.vtt -c copy o.vtt', '-i unordered.vtt -ss 4 -t 3 o.ass',
    '-i styled.vtt -map 0 -c:s webvtt -bitexact -f framecrc o.crc', '-i styled.vtt -map 0 -c copy -fflags +bitexact -f framemd5 o.md5', '-bitexact -i styled.vtt o.ass',
    '-flags +bitexact -i styled.vtt o.ass', '-flags:s bitexact -i styled.vtt -map 0 -c:s ass -f framemd5 o.md5', '-itsoffset 0.0005 -i styled.vtt o.vtt', '-itsoffset 0.0005 -i styled.vtt -c copy o.vtt',
    '-ss 0.0015 -i styled.vtt -c copy o.vtt', '-i styled.vtt -ss 0.0015 -c copy o.vtt', '-ss -1 -i styled.vtt o.vtt', '-i styled.vtt -ss -1 -c copy o.vtt', '-itsoffset 36000 -i styled.vtt o.vtt',
    '-itsoffset 36000 -i styled.vtt -c copy o.vtt', '-itsoffset -3 -i styled.vtt -map 0 -c copy -f framecrc o.crc', '-itsoffset -3 -i karaoke.vtt o.ass', '-itsoffset 0.004 -i karaoke.vtt o.ass',
    '-sub_charenc UTF-8 -i styled.vtt -c copy o.vtt', '-f webvtt -i styled.srt -c copy o.vtt', '-f webvtt -i styled.ass o.srt', '-i latin1.vtt -map 0 -c:s webvtt -f framecrc o.crc',
    '-i styled.vtt -c:s text -f framemd5 -map 0 o.md5', '-i styled.ass -c:s webvtt o.vtt', '-i styled.srt -c:s webvtt -f webvtt o.txt', '-i short-style.ass o.vtt',
  ]) await compare(line);
}, 300000);

it(`matches Native on ${FUZZ_FILES} generated hostile WebVTT files, declared and probed`, async () => {
  const shapes = ['o.vtt', 'o.srt', 'o.ass', '-c copy o.vtt', '-map 0 -c copy -f framecrc o.crc', '-map 0 -c:s webvtt -f framemd5 o.md5', 'IN-ss 1.2 -c copy o.vtt', 'IN-ss 1.2 o.ass',
    '-ss 0.7 -t 5 o.vtt', '-ss 0.7 -t 5 -c copy o.vtt', 'IN-itsoffset -1.5 o.vtt'];
  for (let seed = 1; seed <= FUZZ_FILES; seed++) {
    const name = `fz${seed}.vtt`;
    for (const [i, shape] of shapes.entries()) {
      // Half of the commands declare the demuxer; undeclared inputs that Native cannot probe fail there and are refused here.
      const declare = (seed + i) % 2 === 0, line = shaped(shape, name, declare);
      if (declare) await compare(line);
      else {
        const args = line.split(' '), reference = run(['-y', ...args.slice(0, -1), 'probe.out']);
        clear('probe.out');
        if (reference.status === 0 && signed(name)) await compare(line);
        // An unsigned file Native reads with another ported text demuxer (a first line "00:00:00.00 --> ..." is VPlayer).
        else if (reference.status === 0 && otherTextDemuxer(name)) await compare(line);
        else {
          const result = await edge(['-y', ...edgeArgs(args.slice(0, -1)), '/probe-edge.out']);
          expect(result.exitCode, line).not.toBe(0);
          expect(existsSync(join(root, 'probe-edge.out')), line).toBe(false);
        }
      }
    }
  }
}, 900000);

it("reproduces Native's option, stream selection, codec and header failures with the same message and status", async () => {
  await failsLikeNative('-i styled.vtt -sn o.vtt', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.vtt -c copy -f framecrc o.crc', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.vtt -map 0:a o.vtt', "Stream map '' matches no streams.", 234);
  await failsLikeNative('-i styled.vtt -map 0 -f framecrc o.crc', 'Error opening output files: Encoder not found', 8, 'Automatic encoder selection failed');
  await failsLikeNative('-i styled.srt -c copy o.vtt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'webvtt muxer supports only codec webvtt for type subtitle');
  await failsLikeNative('-i styled.ass -c copy o.vtt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'webvtt muxer supports only codec webvtt for type subtitle');
  await failsLikeNative('-i styled.vtt -c:s srt o.vtt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'webvtt muxer supports only codec webvtt for type subtitle');
  await failsLikeNative('-i styled.vtt -c copy o.srt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitles codec: webvtt');
  await failsLikeNative('-i styled.vtt -c:s webvtt o.srt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitles codec: webvtt');
  await failsLikeNative('-i styled.vtt -c copy o.ass', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'ass muxer supports only codec ass for type subtitle');
  await failsLikeNative('-i styled.vtt -to 1 -ss 2 o.vtt', 'Error opening output files: Invalid argument', 234, '-to value smaller than -ss; aborting.');
  await failsLikeNative('-sub_charenc UTF-8 -i styled.vtt o.vtt', 'Error opening output files: Function not implemented', 178, 'needs a libavcodec built with iconv support');
}, 120000);

it('refuses unported shapes before any output', async () => {
  await refused(['-i', '/styled.vtt', '/o.mkv'], /Matroska/);
  await refused(['-i', '/styled.vtt', '-c', 'copy', '/o.webm'], /WebM output requires -bitexact/);
  // mov_text into mp4/mov/ipod and the Native failures of other codecs there are covered by subtitles-mov-text.test.ts.
  await refused(['-i', '/styled.vtt', '-c:s', 'mov_text', '/o.3g2'], /3g2/);
  await refused(['-i', '/styled.vtt', '-c:s', 'mov_text', '/o.mkv'], /Matroska/);
  await refused(['-kind', 'captions', '-i', '/styled.vtt', '/o.vtt'], /-kind/);
  await refused(['-i', '/styled.vtt', '-i', '/styled.srt', '/o.vtt'], /one input and one output/);
  // Native attributes a .vtt file without the signature to webvtt by extension (score 1) when nothing else claims it.
  writeFileSync(join(root, 'plain.vtt'), 'just text\n\n00:01.000 --> 00:02.000\nx\n');
  await refused(['-i', '/plain.vtt', '/o.vtt'], /Cannot attribute/);
  expect(run(['-y', '-i', 'plain.vtt', 'plain-native.vtt']).status).toBe(0);
  clear('plain-native.vtt');
  // nohead.vtt starts like an SRT file (an event number, then a timing line with '.' separators): srt_probe claims it
  // for Native too, so it goes through the srt demuxer and subrip decoder.
  await compare('-i nohead.vtt o.vtt');
  await compare('-i nohead.vtt -c copy o.srt');
  await refused(['-i', '/styled.vtt', '-f', 'webvtt', 'pipe:'], /absolute virtual paths/);
  await refused(['-i', '/styled.vtt', '/o.webvtt'], /\.vtt/);
});

it('produces the same bytes through the Node CLI launcher', () => {
  for (const [args, ext] of [[['-i', 'styled.vtt'], 'vtt'], [['-i', 'styled.vtt', '-c', 'copy'], 'vtt'], [['-i', 'karaoke.vtt'], 'ass'], [['-i', 'styled.srt'], 'vtt'], [['-i', 'unordered.vtt', '-map', '0', '-c', 'copy', '-f', 'framemd5'], 'md5']] as const) {
    const k = ++serial, nativeFile = `cli-n${k}.${ext}`, edgeFile = `cli-e${k}.${ext}`;
    const reference = run(['-y', ...args, nativeFile]);
    expect(reference.status, reference.stderr).toBe(0);
    const result = spawnSync(process.execPath, ['tools/cli/run.mjs', '--root', root, '--', '-y', ...edgeArgs(args), '/' + edgeFile], {encoding: 'utf8', timeout: 120000});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(file(edgeFile)!.toString('latin1')).toBe(file(nativeFile)!.toString('latin1'));
    commands++;
  }
}, 300000);

const PROBE_OPTIONS = [['-show_streams'], ['-show_format'], ['-show_packets'], ['-show_packets', '-show_streams', '-show_format', '-of', 'json'], ['-show_streams', '-of', 'json=c=1'],
  ['-show_packets', '-select_streams', 's'], ['-show_packets', '-select_streams', 'a'], ['-show_streams', '-show_packets', '-of', 'default=nw=1']];
it('matches Native ffprobe on every WebVTT fixture and the generated corpus (streams, format, packets; default and json writers)', async () => {
  const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536});
  const names = [...fixtures, ...Array.from({length: 60}, (_, i) => `fz${i + 1}.vtt`)];
  for (const name of names) for (const options of PROBE_OPTIONS) for (const forced of [[], ['-f', 'webvtt']]) {
    const argv = ['-v', 'error', ...forced, ...options, name];
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1', timeout: 60000});
    const result = await new FFprobe({filesystem}).exec(argv);
    if ((reference.status !== 0 || (!forced.length && !signed(name))) && result.error?.code === 'unsupported-command') continue;
    expect(result.exitCode, argv.join(' ') + result.stderr).toBe(reference.status);
    expect(Buffer.from(result.stdout).toString('latin1'), argv.join(' ')).toBe(reference.stdout);
    probes++;
  }
  expect(probes).toBeGreaterThan(600);
}, 600000);

it('produces the same ffprobe output through the Node ffprobe launcher', () => {
  for (const argv of [['-v', 'error', '-show_packets', '-show_streams', '-of', 'json', 'styled.vtt'], ['-v', 'error', '-show_format', '-show_streams', 'unordered.vtt']]) {
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1'});
    const result = spawnSync(process.execPath, ['tools/cli/ffprobe.mjs', '--root', root, '--', ...argv], {encoding: 'latin1', timeout: 120000});
    expect(result.status, result.stderr).toBe(reference.status);
    expect(result.stdout).toBe(reference.stdout);
    probes++;
  }
}, 300000);
