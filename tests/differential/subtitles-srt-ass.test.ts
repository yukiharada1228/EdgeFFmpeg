import {afterAll, beforeAll, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {randomAss, randomSrt} from '../helpers/subtitle-fuzz.js';

// The text subtitle pipeline (srt/ass demuxers, subrip/ass decoders, subrip/srt/text/ass encoders, srt/ass muxers and the
// framecrc/framemd5 listings, with the CLI's -ss/-t/-to/-itsoffset handling) and ffprobe -show_streams/-show_format/
// -show_packets on SRT/ASS inputs: complete outputs byte-identical to the pinned Native reference on the backend API and
// the Node CLI launchers, Native's failures with the same message and status (and no output here), refusals before any
// output, over hand-made fixtures (tests/fixtures/subtitles) and a generated hostile corpus (tests/helpers/subtitle-fuzz.ts).
const native = resolve('.build/reference/ffmpeg'), nativeProbe = resolve('.build/reference/ffprobe');
const FUZZ_FILES = 160;
let root = '';
let commands = 0, probes = 0;
const fixtures: string[] = [];
beforeAll(() => {
  pinnedReference();
  root = mkdtempSync(join(tmpdir(), 'edgeffmpeg-subtitles-'));
  for (const name of readdirSync('tests/fixtures/subtitles').filter(file => /\.(srt|ass)$/.test(file))) { copyFileSync(join('tests/fixtures/subtitles', name), join(root, name)); fixtures.push(name); }
  for (let seed = 1; seed <= FUZZ_FILES; seed++) {
    writeFileSync(join(root, `fz${seed}.srt`), Buffer.from(randomSrt(seed * 7919), 'latin1'));
    writeFileSync(join(root, `fz${seed}.ass`), Buffer.from(randomAss(seed * 104729), 'latin1'));
  }
});
afterAll(() => { console.log(`text subtitle differential: ${commands} ffmpeg commands and ${probes} ffprobe commands compared byte for byte`); if (root) rmSync(root, {recursive: true, force: true}); });

const budget = {maxResidentBytes: 64 * 1024 * 1024, maxBufferBytes: 1024 * 1024, maxPendingPackets: 64, maxCpuTimeMs: 120000};
function run(args: readonly string[]) { return spawnSync(native, ['-hide_banner', '-v', 'error', '-nostdin', ...args], {cwd: root, encoding: 'latin1', timeout: 60000}); }
async function edge(args: readonly string[]) { const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536}); return new FFmpeg({filesystem, backend: createMediaBackend(), budget}).exec(args); }
const file = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name)) : null);
const clear = (...names: string[]) => { for (const name of names) rmSync(join(root, name), {force: true}); };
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
  const result = await edge(['-y', ...args.slice(0, -1).map((arg, i, all) => (all[i - 1] === '-i' ? '/' + arg : arg)), '/' + edgeFile]);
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
  const result = await edge(['-y', ...args.slice(0, -1).map((arg, i, all) => (all[i - 1] === '-i' ? '/' + arg : arg)), '/e' + output]);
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

const SHAPES = ['o.srt', 'o.ass', '-c copy o.X', '-map 0 -c copy -f framecrc o.crc', '-map 0 -c:s srt -f framecrc o.crc', '-map 0 -c:s ass -f framemd5 o.md5', '-c:s text o.srt',
  '-ss 2.5 o.srt', '-ss 2.5 -c copy o.X', '-t 4 o.ass', '-t 4 -c copy o.X', 'IN-ss 2.5 o.srt', 'IN-ss 2.5 -c copy o.X', 'IN-ss 3 IN-t 3 -c copy o.X', 'IN-itsoffset -2.5 o.srt',
  'IN-itsoffset -2.5 o.ass', 'IN-itsoffset -2.5 -c copy o.X', 'IN-to 4 o.ass'];
/** A shape with IN- input options around `input` (declared with -f when `declare`). */
function shaped(shape: string, input: string, declare: boolean): string {
  const ext = input.split('.').at(-1)!, parts = shape.split(' '), pre: string[] = [], post: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith('IN-')) { pre.push(parts[i]!.slice(2), parts[i + 1]!); i++; }
    else post.push(parts[i]!.replace('o.X', 'o.' + ext));
  }
  return [...pre, ...(declare ? ['-f', ext] : []), '-i', input, ...post].join(' ');
}

it('matches Native for every fixture across transcode, copy, checksum and time-selection shapes', async () => {
  expect(fixtures.length).toBe(12);
  for (const name of fixtures) for (const shape of SHAPES) await compare(shaped(shape, name, name === 'malformed.srt'));
}, 600000);

it('matches Native command spellings: codec and map specifiers, format names, bitexact flags, -to and sub-millisecond offsets', async () => {
  for (const line of [
    '-i styled.srt -scodec copy o.srt', '-i styled.srt -codec:s copy o.srt', '-i styled.srt -c:0 ass o.ass', '-i styled.srt -c:s:0 srt o.srt', '-i styled.srt -c:s subrip -f srt o.txt',
    '-i styled.srt -map 0:0 o.ass', '-i styled.srt -map 0:s:0 -c copy o.srt', '-i styled.srt -map 0:s o.srt', '-i styled.srt -c:v copy -c:a copy o.srt', '-i styled.srt -vn -an -dn o.ass',
    '-i styled.srt -c:s ssa o.ssa', '-i styled.ass -c:s ssa -f ass o.txt', '-f ass -i styled.ass -c:s text o.srt', '-i styled.ass -to 5 o.srt', '-to 5 -i styled.ass -c copy o.ass',
    '-ss 2 -to 5 -i styled.ass o.srt', '-i styled.ass -ss 2 -to 5 -c copy o.ass', '-i styled.ass -t 3 -to 5 o.srt', '-i unordered.ass -ss 2 -c copy o.ass', '-ss 2 -i unordered.ass -c copy o.ass',
    '-ss 2 -i unordered.ass o.ass', '-ss 4 -i overlap.srt -c copy o.srt', '-ss 4 -i overlap.srt o.ass', '-i overlap.srt -ss 4 -t 3 o.ass', '-i overlap.srt -map 0 -c copy -f framemd5 o.md5',
    '-i overlap.srt -map 0 -c:s ass -bitexact -f framecrc o.crc', '-i overlap.srt -map 0 -c copy -fflags +bitexact -f framecrc o.crc', '-i no-events.ass o.ass', '-i no-events.ass o.srt',
    '-i bom-crlf.srt -c copy o.srt', '-f srt -i malformed.srt -c:s ass o.ass', '-itsoffset 0.0005 -i styled.srt o.ass', '-itsoffset 0.005 -i styled.ass -c copy o.ass',
    '-ss 0.0015 -i styled.srt -c copy o.srt', '-i styled.srt -ss 0.0015 -c copy o.srt', '-ss -1 -i styled.srt o.srt', '-i styled.srt -ss -1 o.srt', '-i styled.srt -ss -1 -c copy o.srt',
    '-itsoffset 36000 -i styled.srt o.ass', '-itsoffset -3 -i styled.srt -map 0 -c copy -f framecrc o.crc', '-bitexact -i styled.srt o.ass', '-flags +bitexact -i styled.srt o.ass',
    '-flags:s bitexact -i overlap.srt -map 0 -c:s ass -f framemd5 o.md5', '-sub_charenc UTF-8 -i styled.srt -c copy o.srt', '-f srt -i styled.ass o.srt', '-f ass -i styled.srt o.ass',
    '-i latin1.srt -map 0 -c:s srt -f framecrc o.crc', '-i styled.srt -c:s text -f framemd5 -map 0 o.md5',
  ]) await compare(line);
}, 300000);

it(`matches Native on ${FUZZ_FILES * 2} generated hostile SRT/ASS files, declared and probed`, async () => {
  const shapes = ['o.srt', 'o.ass', '-c copy o.X', '-map 0 -c:s srt -f framecrc o.crc', '-map 0 -c copy -f framemd5 o.md5', 'IN-ss 1.2 -c copy o.X', 'IN-ss 1.2 o.ass',
    '-ss 0.7 -t 5 o.srt', '-ss 0.7 -t 5 -c copy o.X', 'IN-itsoffset -1.5 o.srt', '-c:s text o.srt'];
  for (let seed = 1; seed <= FUZZ_FILES; seed++) for (const kind of ['srt', 'ass']) {
    const name = `fz${seed}.${kind}`;
    for (const [i, shape] of shapes.entries()) {
      // Half of the commands declare the demuxer; undeclared inputs that Native cannot probe fail there and are refused here.
      const declare = (seed + i) % 2 === 0, line = shaped(shape, name, declare);
      if (declare) await compare(line);
      else {
        const args = line.split(' '), reference = run(['-y', ...args.slice(0, -1), 'probe.out']);
        if (reference.status === 0) await compare(line);
        else {
          const result = await edge(['-y', ...args.slice(0, -1).map((arg, j, all) => (all[j - 1] === '-i' ? '/' + arg : arg)), '/probe-edge.out']);
          expect(result.exitCode, line).not.toBe(0);
          expect(existsSync(join(root, 'probe-edge.out')), line).toBe(false);
        }
      }
    }
  }
}, 900000);

it("reproduces Native's option, stream selection, codec and header failures with the same message and status", async () => {
  await failsLikeNative('-i styled.srt -sn o.srt', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.srt -map 0 -sn -c copy -f framecrc o.crc', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.srt -c copy -f framecrc o.crc', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.srt -map 0:a o.srt', "Stream map '' matches no streams.", 234);
  await failsLikeNative('-i styled.srt -map 0:s:1 o.srt', "Stream map '' matches no streams.", 234);
  await failsLikeNative('-i styled.srt -map -0 o.srt', "Stream map '' matches no streams.", 234);
  await failsLikeNative('-i styled.srt -map 1 o.srt', 'Error opening output files: Invalid argument', 234, 'Invalid input file index: 1.');
  await failsLikeNative('-i styled.srt -map 0 -f framecrc o.crc', 'Error opening output files: Encoder not found', 8, 'Automatic encoder selection failed');
  await failsLikeNative('-i styled.srt -c copy o.ass', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'ass muxer supports only codec ass for type subtitle');
  await failsLikeNative('-i styled.ass -c copy o.srt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitles codec: ass');
  await failsLikeNative('-i styled.srt -c:s ass o.srt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitles codec: ass');
  await failsLikeNative('-i styled.srt -c:s text o.ass', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'ass muxer supports only codec ass for type subtitle');
  await failsLikeNative('-i styled.srt -to 1 -ss 2 o.srt', 'Error opening output files: Invalid argument', 234, '-to value smaller than -ss; aborting.');
  await failsLikeNative('-ss 3 -to 2 -i styled.srt o.srt', 'Error opening input files: Invalid argument', 234, '-to value smaller than -ss; aborting.');
  await failsLikeNative('-i styled.srt -t -1 o.srt', 'Error opening output files: Invalid argument', 234, '-t value must be non-negative; aborting.');
  await failsLikeNative('-ss abc -i styled.srt o.srt', 'Error opening input files: Invalid argument', 234, 'Invalid duration for option ss: abc');
  await failsLikeNative('-sub_charenc UTF-8 -i styled.srt o.srt', 'Error opening output files: Function not implemented', 178, 'needs a libavcodec built with iconv support');
  await failsLikeNative('-sub_charenc CP1252 -i latin1.srt o.ass', 'Error opening output files: Function not implemented', 178, 'needs a libavcodec built with iconv support');
}, 120000);

it('refuses unported shapes before any output', async () => {
  await refused(['-i', '/styled.srt', '/o.mkv'], /Matroska/);
  // mov_text into mp4/mov/ipod and the Native failures of other codecs there are covered by subtitles-mov-text.test.ts.
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '/o.3gp'], /3gp/);
  await refused(['-i', '/styled.srt', '-f', 'mpegts', '/o.ts'], /MPEG-TS/);
  await refused(['-i', '/styled.srt', '-c:s', 'mov_text', '/o.mkv'], /Matroska/);
  await refused(['-i', '/styled.srt', '-vf', 'subtitles=styled.srt', '/o.srt'], /Unsupported output option/);
  await refused(['-filter_complex', 'subtitles=styled.srt', '-i', '/styled.srt', '/o.srt'], /libass|filter/i);
  await refused(['-copyts', '-i', '/styled.srt', '/o.srt'], /-copyts/);
  await refused(['-i', '/styled.srt', '-i', '/overlap.srt', '/o.srt'], /one input and one output/);
  await refused(['-i', '/styled.srt', '-map', '0', '-map', '0', '/o.srt'], /Several -map/);
  await refused(['-i', '/styled.srt', '-map', '0:s?', '/o.srt'], /Optional/);
  await refused(['-i', '/styled.srt', '-f', 'srt', 'pipe:'], /absolute virtual paths/);
  await refused(['-i', '/malformed.srt', '/o.srt'], /Cannot attribute/);
  await refused(['-i', '/styled.srt', '-f', 'framehash', '/o.hash'], /framehash/);
  // A random font colour has no deterministic Native output.
  writeFileSync(join(root, 'random.srt'), '1\n00:00:01,000 --> 00:00:02,000\n<font color="random">x</font>\n');
  await refused(['-i', '/random.srt', '/o.ass'], /random colour/);
});

it('produces the same bytes through the Node CLI launcher', () => {
  for (const [args, ext] of [[['-i', 'styled.srt'], 'ass'], [['-i', 'styled.ass'], 'srt'], [['-ss', '2', '-i', 'overlap.srt', '-c', 'copy'], 'srt'], [['-i', 'unordered.ass', '-map', '0', '-c', 'copy', '-f', 'framemd5'], 'md5']] as const) {
    const k = ++serial, nativeFile = `cli-n${k}.${ext}`, edgeFile = `cli-e${k}.${ext}`;
    const reference = run(['-y', ...args, nativeFile]);
    expect(reference.status, reference.stderr).toBe(0);
    const result = spawnSync(process.execPath, ['tools/cli/run.mjs', '--root', root, '--', '-y', ...args.map((arg, i, all) => (all[i - 1] === '-i' ? '/' + arg : arg)), '/' + edgeFile], {encoding: 'utf8', timeout: 120000});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(file(edgeFile)!.toString('latin1')).toBe(file(nativeFile)!.toString('latin1'));
    commands++;
  }
}, 300000);

const PROBE_OPTIONS = [['-show_streams'], ['-show_format'], ['-show_packets'], ['-show_packets', '-show_streams', '-show_format', '-of', 'json'], ['-show_streams', '-of', 'json=c=1'],
  ['-show_packets', '-select_streams', 's'], ['-show_packets', '-select_streams', 'a'], ['-show_streams', '-show_packets', '-of', 'default=nw=1']];
it('matches Native ffprobe on every fixture and the generated corpus (streams, format, packets; default and json writers)', async () => {
  const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536});
  const names = [...fixtures, ...Array.from({length: 60}, (_, i) => `fz${i + 1}.${i % 2 ? 'ass' : 'srt'}`)];
  for (const name of names) for (const options of PROBE_OPTIONS) for (const forced of [[], ['-f', name.endsWith('.srt') ? 'srt' : 'ass']]) {
    const argv = ['-v', 'error', ...forced, ...options, name];
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1', timeout: 60000});
    const result = await new FFprobe({filesystem}).exec(argv);
    if (reference.status !== 0 && result.error?.code === 'unsupported-command') continue;
    expect(result.exitCode, argv.join(' ') + result.stderr).toBe(reference.status);
    expect(Buffer.from(result.stdout).toString('latin1'), argv.join(' ')).toBe(reference.stdout);
    probes++;
  }
  expect(probes).toBeGreaterThan(900);
}, 600000);

it('produces the same ffprobe output through the Node ffprobe launcher', () => {
  for (const argv of [['-v', 'error', '-show_packets', '-show_streams', '-of', 'json', 'styled.srt'], ['-v', 'error', '-show_format', '-show_streams', 'unordered.ass']]) {
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1'});
    const result = spawnSync(process.execPath, ['tools/cli/ffprobe.mjs', '--root', root, '--', ...argv], {encoding: 'latin1', timeout: 120000});
    expect(result.status, result.stderr).toBe(reference.status);
    expect(result.stdout).toBe(reference.stdout);
    probes++;
  }
}, 300000);
