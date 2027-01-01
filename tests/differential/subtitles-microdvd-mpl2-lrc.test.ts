import {afterAll, beforeAll, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {randomLrc, randomMicrodvd, randomMpl2} from '../helpers/subtitle-fuzz.js';

// MicroDVD, MPL2 and LRC on the text subtitle pipeline: the microdvd demuxer (frame time base from the {1}{1}fps line,
// the 23.976 default or -subfps, the {DEFAULT} extradata), the mpl2 demuxer (deciseconds), the lrc demuxer (metadata,
// offset, several timestamps per line), the microdvd, mpl2 and text decoders (MicroDVD tags, MPL2 markers, ASS escaping
// and keep_ass_markup), the microdvd muxer (stream copy only, as no encoder exists), the lrc muxer (metadata, precision
// and its rounding) with the subrip/text encoders, conversions to srt/ass/webvtt/framecrc/framemd5, the CLI's
// -ss/-t/-to/-itsoffset handling, and ffprobe -show_streams/-show_format/-show_packets. Complete outputs byte-identical to
// the pinned Native reference on the backend API and the Node launchers, Native's failures with the same message and
// status (no output here), refusals before any output, over hand-made fixtures and a generated corpus.
const native = resolve('.build/reference/ffmpeg'), nativeProbe = resolve('.build/reference/ffprobe');
const FUZZ_FILES = 150;
let root = '';
let commands = 0, probes = 0;
const FIXTURES = ['styled.sub', 'nofps.sub', 'fps.sub', 'styled.mpl2', 'plain.txt', 'tags.lrc', 'plain.lrc', 'offset.lrc'];
/** Fixtures that Native cannot probe (nofps.sub starts with a line break after its first event). */
const UNPROBED: Record<string, string> = {'nofps.sub': 'microdvd'};
const formatOf = (name: string): string => UNPROBED[name] ?? (name.endsWith('.sub') ? 'microdvd' : name.endsWith('.lrc') ? 'lrc' : 'mpl2');
beforeAll(() => {
  pinnedReference();
  root = mkdtempSync(join(tmpdir(), 'edgeffmpeg-microdvd-'));
  for (const name of readdirSync('tests/fixtures/subtitles').filter(file => /\.(srt|ass|vtt|sub|mpl2|lrc|txt)$/.test(file))) copyFileSync(join('tests/fixtures/subtitles', name), join(root, name));
  for (let seed = 1; seed <= FUZZ_FILES; seed++) {
    writeFileSync(join(root, `fz${seed}.sub`), Buffer.from(randomMicrodvd(seed * 7919), 'latin1'));
    writeFileSync(join(root, `fz${seed}.mpl2`), Buffer.from(randomMpl2(seed * 104729), 'latin1'));
    writeFileSync(join(root, `fz${seed}.lrc`), Buffer.from(randomLrc(seed * 1299709), 'latin1'));
  }
});
afterAll(() => { console.log(`microdvd/mpl2/lrc differential: ${commands} ffmpeg commands and ${probes} ffprobe commands compared byte for byte`); if (root) rmSync(root, {recursive: true, force: true}); });

const budget = {maxResidentBytes: 64 * 1024 * 1024, maxBufferBytes: 1024 * 1024, maxPendingPackets: 64, maxCpuTimeMs: 120000};
function run(args: readonly string[]) { return spawnSync(native, ['-hide_banner', '-v', 'error', '-nostdin', ...args], {cwd: root, encoding: 'latin1', timeout: 60000}); }
async function edge(args: readonly string[]) { const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536}); return new FFmpeg({filesystem, backend: createMediaBackend(), budget}).exec(args); }
const file = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name)) : null);
const clear = (...names: string[]) => { for (const name of names) rmSync(join(root, name), {force: true}); };
/**
 * Native's attribution of an undeclared input: its format name when the probe score beats AVPROBE_SCORE_RETRY (the mpl2
 * extension fallback and lrc_probe's bare-bracket score are not reproduced), else null.
 */
function nativeAttribution(name: string): string | null {
  const probed = spawnSync(nativeProbe, ['-v', 'error', '-show_entries', 'format=format_name,probe_score', '-of', 'csv=p=0', name], {cwd: root, encoding: 'latin1'});
  const [formatName, score] = probed.stdout.trim().split(',');
  return probed.status === 0 && Number(score) > 25 ? formatName ?? null : null;
}
const edgeArgs = (args: readonly string[]) => args.map((arg, i, all) => (all[i - 1] === '-i' ? '/' + arg : arg));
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

/** Shapes for every input format; SELF is the input's own muxer (microdvd: .sub with -c:s copy, lrc: .lrc), NONE skips it. */
const SHAPES = ['o.srt', '-bitexact o.ass', 'o.vtt', 'o.lrc', '-c:s text -bitexact o.lrc', '-c:s text o.srt', '-map 0 -c copy -f framecrc o.crc', '-map 0 -c copy -f framemd5 o.md5',
  '-map 0 -c:s ass -f framemd5 o.md5', '-map 0 -c:s text -f framecrc o.crc', '-ss 2.5 o.srt', '-t 4 o.srt', 'IN-ss 2.5 o.srt', 'IN-itsoffset -2.5 o.srt', 'IN-itsoffset 0.75 -bitexact o.ass',
  'IN-to 4 o.vtt', '-c:s copy SELF', '-ss 2.5 -c:s copy SELF', '-t 4 -c:s copy SELF', 'IN-ss 2.5 -c:s copy SELF', 'IN-itsoffset 1.5 -c:s copy SELF', 'IN-itsoffset -3 -c:s copy SELF'];
/** A shape with IN- input options around `input` (declared with -f when `declare`); null when the shape has no muxer for the input. */
function shaped(shape: string, input: string, declare: boolean): string | null {
  const format = formatOf(input);
  if (shape.includes('SELF')) {
    if (format === 'mpl2') return null;
    shape = shape.replace('SELF', format === 'microdvd' ? 'o.sub' : 'o.lrc');
  }
  const parts = shape.split(' '), pre: string[] = [], post: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith('IN-')) { pre.push(parts[i]!.slice(2), parts[i + 1]!); i++; }
    else post.push(parts[i]!);
  }
  return [...pre, ...(declare ? ['-f', format] : []), '-i', input, ...post].join(' ');
}

it('matches Native for every MicroDVD, MPL2 and LRC fixture across transcode, copy, checksum and time-selection shapes', async () => {
  for (const name of FIXTURES) for (const shape of SHAPES) {
    const line = shaped(shape, name, name in UNPROBED);
    if (line) await compare(line);
  }
}, 900000);

it('matches Native for the microdvd subfps fallback, frame rate lines, keep_ass_markup, lrc precision and metadata options', async () => {
  for (const line of [
    '-subfps 10 -f microdvd -i nofps.sub o.srt', '-subfps 30000/1001 -f microdvd -i nofps.sub o.srt', '-subfps 50:2 -f microdvd -i nofps.sub o.srt', '-subfps 23.976 -f microdvd -i nofps.sub o.srt',
    '-subfps 0 -f microdvd -i nofps.sub o.srt', '-subfps 29.97 -f microdvd -i nofps.sub -map 0 -c copy -f framecrc o.crc', '-subfps 10 -i styled.sub o.srt', '-subfps 12.5 -i fps.sub -c:s copy o.sub',
    '-f microdvd -i nofps.sub -c:s copy o.sub', '-i fps.sub o.ass', '-i fps.sub -bitexact o.ass', '-i styled.sub -c:s copy -f microdvd o.txt', '-i styled.sub -scodec copy o.sub', '-i styled.sub -map 0 -c:s copy o.sub',
    '-keep_ass_markup 1 -i tags.lrc -bitexact o.ass', '-keep_ass_markup true -i tags.lrc o.srt', '-keep_ass_markup 0 -i plain.lrc -bitexact o.ass', '-keep_ass_markup 1 -i styled.sub o.srt',
    '-keep_ass_markup 1 -i tags.lrc -c copy o.lrc', '-keep_ass_markup abc -i tags.lrc -c copy o.lrc',
    '-i tags.lrc -c copy -precision 1 o.lrc', '-i tags.lrc -c copy -precision 3 o.lrc', '-i tags.lrc -c copy -precision 6 o.lrc', '-i tags.lrc -precision 4 -bitexact o.lrc',
    '-i tags.lrc -c copy -bitexact o.lrc', '-i tags.lrc -c copy -fflags +bitexact o.lrc', '-i tags.lrc -c copy -metadata title=New -metadata foo=bar o.lrc', '-i tags.lrc -c copy -metadata artist= o.lrc',
    '-i tags.lrc -c copy -metadata encoder=x -metadata encoder-extra=y o.lrc', '-i tags.lrc -c copy -metadata encoder-a=1 -metadata encoder-b=2 -bitexact o.lrc',
    '-i tags.lrc -c copy -metadata encoder-a=1 -metadata encoder-b=2 -metadata encoder-c=3 o.lrc', '-i plain.lrc -c copy -metadata duration=9 -metadata encoder-x=1 -t 100 o.lrc', '-i tags.lrc -c copy -t 30 o.lrc', '-i tags.lrc -c copy -metadata:g album=A o.lrc', '-i offset.lrc -c copy o.lrc',
    '-i styled.srt o.lrc', '-i styled.srt -bitexact o.lrc', '-i styled.srt -c copy o.lrc', '-i styled.srt -c:s text o.lrc', '-i styled.ass o.lrc', '-i styled.vtt -c:s text o.lrc', '-i styled.srt -f lrc o.txt',
    '-i plain.lrc -c copy o.srt', '-i plain.lrc -c:s srt o.srt', '-i styled.mpl2 -c:s ssa o.ssa', '-f mpl2 -i styled.mpl2 o.vtt', '-f lrc -i tags.lrc -c copy o.lrc', '-f microdvd -i styled.sub o.srt',
    '-r 10 -i styled.sub o.srt', '-i styled.sub -r 10 -c:s copy o.sub', '-i styled.sub -vn -an -dn o.srt', '-i styled.mpl2 -to 5 o.srt', '-ss 2 -to 5 -i plain.txt -c copy o.srt',
    '-i styled.sub -map 0 -c:s webvtt -f framecrc o.crc', '-i tags.lrc -map 0 -c copy -bitexact -f framemd5 o.md5', '-itsoffset 36000 -i tags.lrc -c copy o.lrc', '-itsoffset -100 -i tags.lrc -c copy o.lrc',
  ]) await compare(line);
}, 600000);

it(`matches Native on ${FUZZ_FILES} generated hostile MicroDVD, MPL2 and LRC files each, declared and probed`, async () => {
  const shapes = ['o.srt', '-bitexact o.ass', '-c:s copy SELF', '-map 0 -c copy -f framecrc o.crc', '-c:s text -bitexact o.lrc', 'IN-ss 1.2 o.vtt', '-ss 0.7 -t 5 -c:s copy SELF', 'IN-itsoffset -1.5 o.srt'];
  for (let seed = 1; seed <= FUZZ_FILES; seed++) for (const ext of ['sub', 'mpl2', 'lrc']) {
    const name = `fz${seed}.${ext}`;
    for (const [i, shape] of shapes.entries()) {
      const declare = (seed + i) % 2 === 0, line = shaped(shape, name, declare);
      if (!line) continue;
      if (declare) { await compare(line); continue; }
      // Undeclared inputs that Native cannot attribute (or only by a low score) fail there and are refused here.
      const args = line.split(' '), reference = run(['-y', ...args.slice(0, -1), 'probe.out']);
      clear('probe.out');
      if (reference.status === 0 && nativeAttribution(name) === formatOf(name)) await compare(line);
      else {
        const result = await edge(['-y', ...edgeArgs(args.slice(0, -1)), '/probe-edge.out']);
        expect(result.exitCode, line).not.toBe(0);
        expect(existsSync(join(root, 'probe-edge.out')), line).toBe(false);
      }
    }
  }
}, 1800000);

it("reproduces Native's option, stream selection, codec and header failures with the same message and status", async () => {
  await failsLikeNative('-i styled.srt o.sub', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.sub o.sub', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.sub -c copy o.sub', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.sub -map 0 o.sub', 'Error opening output files: Encoder not found', 8, 'Default encoder for format microdvd (codec microdvd) is probably disabled');
  await failsLikeNative('-i styled.srt -c:s microdvd o.sub', 'Error opening output files: Encoder not found', 8, "Unknown encoder 'microdvd'");
  await failsLikeNative('-i styled.mpl2 -c:s mpl2 o.srt', 'Error opening output files: Encoder not found', 8, "Unknown encoder 'mpl2'");
  await failsLikeNative('-i styled.srt -c:s text o.sub', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'microdvd muxer supports only codec microdvd for type subtitle');
  await failsLikeNative('-i styled.srt -c:s ass o.sub', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'microdvd muxer supports only codec microdvd for type subtitle');
  await failsLikeNative('-i styled.mpl2 -c:s copy o.sub', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'microdvd muxer supports only codec microdvd for type subtitle');
  await failsLikeNative('-i tags.lrc -c:s ass o.lrc', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitle codec: ass');
  await failsLikeNative('-i styled.sub -c copy o.lrc', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitle codec: microdvd');
  await failsLikeNative('-i styled.vtt -c copy o.lrc', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitle codec: webvtt');
  await failsLikeNative('-i styled.sub -c copy o.srt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitles codec: microdvd');
  await failsLikeNative('-i tags.lrc -c copy -precision 7 o.lrc', 'Could not write header (incorrect codec parameters ?): Result too large', 222, "Value 7.000000 for parameter 'precision' out of range [1 - 6]");
  await failsLikeNative('-i tags.lrc -c copy -precision 0 o.lrc', 'Could not write header (incorrect codec parameters ?): Result too large', 222, "Value 0.000000 for parameter 'precision' out of range [1 - 6]");
  await failsLikeNative('-subfps -1 -f microdvd -i nofps.sub o.srt', 'Error opening input files: Result too large', 222, "Value -1.000000 for parameter 'subfps' out of range [0 - 2.14748e+09]");
  await failsLikeNative('-subfps 3000000000 -i styled.sub o.srt', 'Error opening input files: Result too large', 222, 'out of range [0 - 2.14748e+09]');
  await failsLikeNative('-subfps 10 -i styled.srt o.srt', 'Error opening input files: Option not found', 8, 'Option subfps not found.');
  await failsLikeNative('-subfps 10 -i tags.lrc o.srt', 'Error opening input files: Option not found', 8, 'Option subfps not found.');
  await failsLikeNative('-keep_ass_markup abc -i tags.lrc o.ass', 'Error opening output files: Invalid argument', 234, 'Unable to parse "keep_ass_markup" option value "abc" as boolean');
  await failsLikeNative('-keep_ass_markup 2 -i tags.lrc o.srt', 'Error opening output files: Invalid argument', 234, 'Unable to parse "keep_ass_markup" option value "2" as boolean');
  await failsLikeNative('-i tags.lrc -c copy -metadata foo o.lrc', 'Error opening output files: Invalid argument', 234, "No '=' character in metadata string foo.");
  await failsLikeNative('-i tags.lrc -sn o.lrc', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i styled.mpl2 -map 0:a o.srt', "Stream map '' matches no streams.", 234);
  await failsLikeNative('-sub_charenc UTF-8 -i styled.sub o.srt', 'Error opening output files: Function not implemented', 178, 'needs a libavcodec built with iconv support');
}, 300000);

it('refuses unported shapes before any output', async () => {
  // lrc_probe's bare-bracket score (5) is not attributed; Native accepts it with a misdetection warning.
  writeFileSync(join(root, 'low.lrc'), '[xx]\n[00:01.00]text\n');
  await refused(['-i', '/low.lrc', '/o.srt'], /declare -f lrc/);
  await compare('-f lrc -i low.lrc o.srt');
  await refused(['-subfps', '2*5', '-i', '/styled.sub', '/o.srt'], /-subfps/);
  await refused(['-subfps', '5/0', '-i', '/styled.sub', '/o.srt'], /-subfps/);
  await refused(['-i', '/tags.lrc', '-precision', '2.5', '/o.lrc'], /-precision/);
  await refused(['-i', '/tags.lrc', '-c', 'copy', '-metadata', 'creation_time=2020-01-01', '/o.lrc'], /creation_time/);
  await refused(['-i', '/tags.lrc', '-c', 'copy', '-map_metadata', '-1', '/o.lrc'], /-map_metadata/);
  await refused(['-i', '/styled.sub', '-c:s', 'mov_text', '/o.mp4'], /not implemented/);
  await refused(['-i', '/tags.lrc', '-c:s', 'webvtt', '-bitexact', '/o.webm'], /not implemented/);
  await refused(['-i', '/styled.srt', '-precision', '3', '/o.srt'], /precision/);
  writeFileSync(join(root, 'hex.lrc'), '[00:01.00]a\n[00:0x1p3]b\n');
  await refused(['-i', '/hex.lrc', '/o.srt'], /Hexadecimal/);
});

it('produces the same bytes through the Node CLI launcher', () => {
  for (const [args, ext] of [[['-i', 'styled.sub'], 'srt'], [['-i', 'styled.sub', '-c:s', 'copy'], 'sub'], [['-i', 'styled.mpl2'], 'vtt'], [['-i', 'tags.lrc', '-c', 'copy'], 'lrc'], [['-i', 'styled.srt'], 'lrc'],
    [['-subfps', '25', '-f', 'microdvd', '-i', 'nofps.sub', '-map', '0', '-c', 'copy', '-f', 'framemd5'], 'md5']] as const) {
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
  ['-show_packets', '-select_streams', 's'], ['-show_streams', '-show_packets', '-of', 'default=nw=1']];
it('matches Native ffprobe on every fixture and the generated corpus (streams, format, packets; default and json writers)', async () => {
  const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536});
  const names = [...FIXTURES, ...Array.from({length: 30}, (_, i) => [`fz${i + 1}.sub`, `fz${i + 1}.mpl2`, `fz${i + 1}.lrc`]).flat()];
  const attributed = new Map(names.map(name => [name, nativeAttribution(name) === formatOf(name)]));
  for (const name of names) for (const options of PROBE_OPTIONS) for (const declare of [false, true]) {
    if (!declare && !attributed.get(name)) continue;
    const argv = ['-v', 'error', ...(declare ? ['-f', formatOf(name)] : []), ...options, name];
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1', timeout: 60000});
    const result = await new FFprobe({filesystem}).exec(argv);
    expect(result.exitCode, argv.join(' ') + result.stderr).toBe(reference.status);
    expect(Buffer.from(result.stdout).toString('latin1'), argv.join(' ')).toBe(reference.stdout);
    probes++;
  }
  expect(probes).toBeGreaterThan(900);
}, 900000);

it('produces the same ffprobe output through the Node ffprobe launcher', () => {
  for (const argv of [['-v', 'error', '-show_packets', '-show_streams', '-of', 'json', 'styled.sub'], ['-v', 'error', '-show_format', '-show_streams', 'tags.lrc'], ['-v', 'error', '-show_packets', 'styled.mpl2']]) {
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1'});
    const result = spawnSync(process.execPath, ['tools/cli/ffprobe.mjs', '--root', root, '--', ...argv], {encoding: 'latin1', timeout: 120000});
    expect(result.status, result.stderr).toBe(reference.status);
    expect(result.stdout).toBe(reference.stdout);
    probes++;
  }
}, 300000);
