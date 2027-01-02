import {afterAll, beforeAll, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {LEGACY_GENERATORS} from '../helpers/legacy-subtitle-fuzz.js';

// SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS, MPSub and AQTitle on the text subtitle pipeline:
// their demuxers (probe scores against each other and srt/microdvd/webvtt/mpl2/lrc, headers and extradata, format
// metadata, queue merging, the libc qsort order, read_header failures), the sami/subviewer/realtext/jacosub decoders and
// textdec.c's vplayer/stl/pjs/subviewer1/text decoders, the jacosub muxer (stream copy only, as no encoder exists), the
// matroska muxer's refusal of their codecs, conversions to srt/ass/webvtt/lrc/framecrc/framemd5 with the CLI's
// -ss/-t/-to/-itsoffset handling, the decode error rate exit, and ffprobe -show_streams/-show_format/-show_packets.
// Complete outputs byte-identical to the pinned Native reference on the backend API and the Node launchers, Native's
// failures with the same message and status (no output here), refusals before any output, over hand-made fixtures and
// a generated corpus.
const native = resolve('.build/reference/ffmpeg'), nativeProbe = resolve('.build/reference/ffprobe');
const FUZZ_FILES = Number(process.env.LEGACY_FUZZ_FILES ?? 150);
let root = '';
let commands = 0, probes = 0;
/** The hand-made fixtures and the demuxer each one is for. */
const FIXTURES: Record<string, string> = {
  'legacy.smi': 'sami', 'legacy-source.smi': 'sami', 'legacy.sub': 'subviewer', 'legacy-plain.sub': 'subviewer', 'legacy-v1.sub': 'subviewer1',
  'legacy-vplayer.txt': 'vplayer', 'legacy.rt': 'realtext', 'legacy.jss': 'jacosub', 'legacy-frames.jss': 'jacosub', 'legacy.stl': 'stl', 'legacy.pjs': 'pjs',
  'legacy-mpsub.sub': 'mpsub', 'legacy-mpsub-frames.sub': 'mpsub', 'legacy.aqt': 'aqtitle', 'legacy-ties.sub': 'subviewer',
};
/** Fixtures Native attributes only with a probe score below AVPROBE_SCORE_RETRY (mpsub's FORMAT=<fps> scores 16): declared. */
const DECLARED: readonly string[] = ['legacy-mpsub-frames.sub'];
const FUZZ: {readonly name: string; readonly format: string}[] = [];
beforeAll(() => {
  pinnedReference();
  root = mkdtempSync(join(tmpdir(), 'edgeffmpeg-legacy-subs-'));
  for (const name of readdirSync('tests/fixtures/subtitles').filter(file => /\.(srt|ass|vtt|sub|smi|txt|rt|jss|stl|pjs|aqt|lrc|mpl2)$/.test(file))) copyFileSync(join('tests/fixtures/subtitles', name), join(root, name));
  for (const {format, ext, generate} of LEGACY_GENERATORS) {
    for (let seed = 1; seed <= FUZZ_FILES; seed++) {
      const name = `fz-${format}-${seed}.${ext}`;
      writeFileSync(join(root, name), Buffer.from(generate(seed * 7919 + format.length * 104729), 'latin1'));
      FUZZ.push({name, format});
    }
  }
});
afterAll(() => { console.log(`legacy text subtitle differential: ${commands} ffmpeg commands and ${probes} ffprobe commands compared byte for byte`); if (root) rmSync(root, {recursive: true, force: true}); });

const budget = {maxResidentBytes: 64 * 1024 * 1024, maxBufferBytes: 1024 * 1024, maxPendingPackets: 64, maxCpuTimeMs: 120000};
function run(args: readonly string[]) { return spawnSync(native, ['-hide_banner', '-v', 'error', '-nostdin', ...args], {cwd: root, encoding: 'latin1', timeout: 60000}); }
async function edge(args: readonly string[]) { const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536}); return new FFmpeg({filesystem, backend: createMediaBackend(), budget}).exec(args); }
const file = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name)) : null);
const clear = (...names: string[]) => { for (const name of names) rmSync(join(root, name), {force: true}); };
/** Native's attribution of an undeclared input: its format name when the probe score beats AVPROBE_SCORE_RETRY, else null. */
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
 * same status (Edge leaves no file, except after the decode error rate exit, where both outputs are complete).
 */
async function compare(line: string): Promise<void> {
  const args = line.trim().split(/\s+/), output = args.at(-1)!, ext = output.slice(output.lastIndexOf('.') + 1), k = ++serial;
  const nativeFile = `n${k}.${ext}`, edgeFile = `e${k}.${ext}`;
  clear(nativeFile, edgeFile);
  const reference = run(['-y', ...args.slice(0, -1), nativeFile]);
  const result = await edge(['-y', ...edgeArgs(args.slice(0, -1)), '/' + edgeFile]);
  expect(result.exitCode, `${line}\n${reference.stderr}\n${JSON.stringify(result.diagnostics)}`).toBe(reference.status);
  if (reference.status === 0 || reference.status === 69) {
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
  if (status !== 69) expect(existsSync(join(root, 'e' + output)), line).toBe(false);
  clear(output, 'e' + output);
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

/** Shapes for every input; SELF is the jacosub muxer for jacosub inputs (skipped for the others). */
const SHAPES = ['o.srt', '-bitexact o.ass', 'o.vtt', 'o.lrc', '-c:s text -bitexact o.lrc', '-c:s text o.srt', '-map 0 -c copy -f framecrc o.crc', '-map 0 -c copy -f framemd5 o.md5',
  '-map 0 -c:s ass -f framemd5 o.md5', '-map 0 -c:s text -f framecrc o.crc', '-ss 2.5 o.srt', '-t 4 o.srt', 'IN-ss 2.5 o.srt', 'IN-itsoffset -2.5 o.srt', 'IN-itsoffset 0.75 -bitexact o.ass',
  'IN-to 4 o.vtt', '-c copy o.srt', '-c:s copy SELF', '-ss 2.5 -c:s copy SELF', '-t 4 -c:s copy SELF', 'IN-ss 2.5 -c:s copy SELF', 'IN-itsoffset 1.5 -c:s copy SELF', '-c:s copy o.mkv'];
/** A shape with IN- input options around `input` (declared with -f `format` when `declare`); null when it has no muxer for the input. */
function shaped(shape: string, input: string, format: string, declare: boolean): string | null {
  if (shape.includes('SELF')) {
    if (format !== 'jacosub') return null;
    shape = shape.replace('SELF', 'o.jss');
  }
  const parts = shape.split(' '), pre: string[] = [], post: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith('IN-')) { pre.push(parts[i]!.slice(2), parts[i + 1]!); i++; }
    else post.push(parts[i]!);
  }
  return [...pre, ...(declare ? ['-f', format] : []), '-i', input, ...post].join(' ');
}
const textCodec = (format: string): boolean => format === 'mpsub' || format === 'aqtitle';

it('matches Native for every legacy fixture across transcode, copy, checksum and time-selection shapes', async () => {
  for (const [name, format] of Object.entries(FIXTURES)) for (const shape of SHAPES) {
    // Text (mpsub/aqtitle) streams are valid Matroska S_TEXT/UTF8 tracks, whose muxing is not implemented (refused below).
    if (shape.endsWith('.mkv') && textCodec(format)) continue;
    const line = shaped(shape, name, format, DECLARED.includes(name));
    if (line) await compare(line);
  }
}, 900000);

it('attributes every fixture like Native (probe scores against each other and the older text formats)', () => {
  for (const [name, format] of Object.entries(FIXTURES)) expect(nativeAttribution(name), name).toBe(DECLARED.includes(name) ? null : format);
  // A JACOsub line that also reads as a VPlayer line: vplayer's 100 beats jacosub's 51.
  expect(nativeAttribution('legacy-date.jss')).toBe('vplayer');
  // tty_probe (extension-gated, cnt * 99 / size for over 400 printable bytes) beats jacosub's 51 and subviewer1's 50.
  expect(nativeAttribution('legacy-tty-jacosub.txt')).toBe('tty');
  expect(nativeAttribution('legacy-tty-subviewer1.txt')).toBe('tty');
  expect(nativeAttribution('legacy-short-jacosub.txt')).toBe('jacosub');
});

it('refuses plain ASCII .txt inputs that Native reads with the tty demuxer, and reads them when declared or short', async () => {
  const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536});
  for (const name of ['legacy-tty-jacosub.txt', 'legacy-tty-subviewer1.txt']) {
    // Native opens a tty video stream: no stream for a subtitle output.
    const reference = run(['-y', '-i', name, 'tty-n.srt']);
    expect(reference.status, reference.stderr).toBe(234);
    expect(reference.stderr).toContain('Output file does not contain any stream');
    clear('tty-n.srt');
    for (const output of ['/o.srt', '/o.ass', '/o.crc']) await refused(['-i', '/' + name, ...(output.endsWith('.crc') ? ['-map', '0', '-c', 'copy', '-f', 'framecrc'] : []), output], /tty/);
    const probe = await new FFprobe({filesystem}).exec(['-v', 'error', '-show_format', name]);
    expect(probe.exitCode, name).not.toBe(0);
    expect(probe.error?.code, name).toBe('unsupported-command');
    expect(probe.error?.message, name).toMatch(/tty/);
    expect(Buffer.from(probe.stdout).length, name).toBe(0);
  }
  for (const line of ['-f jacosub -i legacy-tty-jacosub.txt o.srt', '-f jacosub -i legacy-tty-jacosub.txt -c copy o.jss', '-f subviewer1 -i legacy-tty-subviewer1.txt -bitexact o.ass',
    '-i legacy-short-jacosub.txt o.srt', '-i legacy-short-jacosub.txt -map 0 -c copy -f framecrc o.crc']) await compare(line);
  for (const argv of [['-v', 'error', '-f', 'jacosub', '-show_packets', '-show_format', 'legacy-tty-jacosub.txt'], ['-v', 'error', '-show_streams', '-show_format', 'legacy-short-jacosub.txt']]) {
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1'});
    const result = await new FFprobe({filesystem}).exec(argv);
    expect(result.exitCode, argv.join(' ')).toBe(reference.status);
    expect(Buffer.from(result.stdout).toString('latin1'), argv.join(' ')).toBe(reference.stdout);
    probes++;
  }
}, 300000);

it('matches Native for the aqtitle subfps, keep_ass_markup, the jacosub muxer, encoders and the error paths of the demuxers', async () => {
  for (const line of [
    '-subfps 10 -i legacy.aqt o.srt', '-subfps 30000/1001 -i legacy.aqt o.srt', '-subfps 50:2 -f aqtitle -i legacy.aqt -map 0 -c copy -f framecrc o.crc', '-subfps 23.976 -i legacy.aqt -c copy o.srt',
    '-keep_ass_markup 1 -i legacy-vplayer.txt -bitexact o.ass', '-keep_ass_markup 1 -i legacy.stl o.srt', '-keep_ass_markup true -i legacy.pjs -bitexact o.ass', '-keep_ass_markup 1 -i legacy-v1.sub o.srt',
    '-keep_ass_markup 1 -i legacy-mpsub.sub -bitexact o.ass', '-keep_ass_markup 1 -i legacy.aqt o.srt', '-keep_ass_markup 1 -i legacy.smi o.srt', '-keep_ass_markup 1 -i legacy.jss -c copy o.jss',
    '-i legacy.jss -c:s copy -f jacosub o.txt', '-i legacy.jss -scodec copy o.js', '-i legacy.jss -map 0 -c:s copy o.jss', '-i legacy-frames.jss -c copy -bitexact o.jss', '-f jacosub -i legacy.jss -c copy o.jss',
    '-i legacy.smi -c:s srt o.srt', '-i legacy.rt -c:s ssa o.ssa', '-i legacy.sub -c:s webvtt -f framecrc o.crc', '-i legacy.sub o.lrc', '-i legacy.sub -bitexact o.lrc', '-i legacy.sub -c copy o.lrc',
    '-i legacy-mpsub.sub -c copy o.lrc', '-i legacy.aqt -c copy o.lrc', '-i legacy-v1.sub -c copy -f framemd5 o.md5', '-r 10 -i legacy.stl o.srt', '-i legacy.pjs -vn -an -dn o.srt', '-i legacy.rt -to 5 o.srt',
    '-ss 2 -to 5 -i legacy-vplayer.txt -c copy o.srt', '-i legacy.smi -map 0 -c:s webvtt -f framecrc o.crc', '-itsoffset 3600 -i legacy.sub -c copy o.srt', '-itsoffset -100 -i legacy.jss -c copy o.jss',
    '-f sami -i legacy.smi o.srt', '-f subviewer -i legacy.sub o.srt', '-f subviewer1 -i legacy-v1.sub o.srt', '-f vplayer -i legacy-vplayer.txt o.srt', '-f realtext -i legacy.rt o.srt', '-f stl -i legacy.stl o.srt',
    '-f pjs -i legacy.pjs o.srt', '-f mpsub -i legacy-mpsub.sub o.srt', '-f aqtitle -i legacy.aqt o.srt', '-f vplayer -i legacy-mpsub.sub o.srt', '-f sami -i legacy.rt o.srt', '-f realtext -i legacy.smi o.srt',
    '-f subviewer -i legacy-v1.sub o.srt', '-f jacosub -i legacy.stl o.srt', '-f pjs -i legacy.jss o.srt', '-f mpsub -i legacy.aqt o.srt', '-f aqtitle -i legacy-mpsub.sub o.srt',
    '-i legacy-nbsp.smi o.srt', '-i legacy-nbsp.smi -bitexact o.ass', '-i legacy-nbsp.smi -c copy -map 0 -f framecrc o.crc', '-i legacy-nbsp-few.smi o.srt', '-i legacy-latin1.vplayer.txt o.srt',
    // ff_htmlmarkup_to_ass's AVERROR(ENOMEM) for a conversion reaching the 2048-byte buffer before (strip) and after its \N strip.
    '-i legacy-overflow-strip.smi o.srt', '-i legacy-overflow-strip.smi -bitexact o.ass', '-i legacy-overflow-strip.smi -map 0 -c:s ass -f framemd5 o.md5',
    '-i legacy-overflow-edge.smi o.srt', '-i legacy-overflow-edge.smi -bitexact o.ass', '-i legacy-overflow-words.smi o.srt', '-i legacy-overflow-words.smi -c:s webvtt o.vtt', '-i legacy-overflow-words.smi -map 0 -c copy -f framecrc o.crc',
    // Timestamps in libavformat's relative range, moved down by RELATIVE_TS_BASE.
    '-i legacy-relative.pjs -map 0 -c copy -f framecrc o.crc', '-i legacy-relative.pjs -map 0 -c copy -f framemd5 o.md5', '-i legacy-relative.pjs -map 0 -c:s text -f framecrc o.crc',
    '-i legacy-relative-mpsub.sub -map 0 -c copy -f framecrc o.crc', '-i legacy-relative-mpsub.sub -map 0 -c:s ass -f framemd5 o.md5',
    '-i legacy-relative.aqt -map 0 -c copy -f framecrc o.crc', '-i legacy-relative.aqt -map 0 -c:s ass -f framecrc o.crc', '-i legacy-relative.aqt -c copy o.srt',
  ]) await compare(line);
}, 600000);

it(`matches Native on ${FUZZ_FILES} generated hostile files per legacy format, declared and probed`, async () => {
  const shapes = ['o.srt', '-bitexact o.ass', '-map 0 -c copy -f framecrc o.crc', '-c:s text -bitexact o.lrc', 'IN-ss 1.2 o.vtt', '-ss 0.7 -t 5 -c copy o.srt', 'IN-itsoffset -1.5 o.srt', '-c:s copy SELF'];
  for (const [index, {name, format}] of FUZZ.entries()) {
    for (const [i, shape] of shapes.entries()) {
      const declare = (index + i) % 2 === 0, line = shaped(shape, name, format, declare);
      if (!line) continue;
      if (declare) { await compare(line); continue; }
      // Undeclared inputs that Native cannot attribute to the generator's format fail there or go elsewhere, and are refused here.
      if (nativeAttribution(name) === format) { await compare(line); continue; }
      const args = line.split(' ');
      const result = await edge(['-y', ...edgeArgs(args.slice(0, -1)), '/probe-edge.out']);
      const reference = run(['-y', ...args.slice(0, -1), 'probe.out']);
      clear('probe.out');
      if (reference.status !== 0) expect(result.exitCode, line).not.toBe(0);
      if (result.exitCode !== 0) expect(existsSync(join(root, 'probe-edge.out')), line).toBe(false);
      clear('probe-edge.out');
    }
  }
}, 3600000);

it("reproduces Native's read_header, option, stream selection, codec and header failures with the same message and status", async () => {
  await failsLikeNative('-i legacy-invalid.sub o.srt', 'Error opening input files: Invalid data found when processing input', 183, 'Error opening input: Invalid data found when processing input');
  await failsLikeNative('-f realtext -i legacy-twowindows.rt o.srt', 'Error opening input files: Invalid data found when processing input', 183);
  await failsLikeNative('-i legacy-huge.smi o.srt', 'Error opening input files: Not yet implemented in FFmpeg, patches welcome', 176);
  await failsLikeNative('-f mpsub -i legacy-mpsub-overflow.sub o.srt', 'Error opening input files: Invalid data found when processing input', 183);
  await failsLikeNative('-f jacosub -i legacy-longheader.jss o.srt', 'Error opening input files: Cannot allocate memory', 244);
  await failsLikeNative('-i legacy-nbsp.smi o.vtt', 'Decode error rate 0.75 exceeds maximum 0.666667', 69);
  await failsLikeNative('-i legacy.jss o.jss', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i legacy.smi o.jss', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i legacy.jss -map 0 o.jss', 'Error opening output files: Encoder not found', 8, 'Default encoder for format jacosub (codec jacosub) is probably disabled');
  await failsLikeNative('-i legacy.smi -c:s copy o.jss', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'jacosub muxer supports only codec jacosub for type subtitle');
  await failsLikeNative('-i styled.srt -c:s text o.jss', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'jacosub muxer supports only codec jacosub for type subtitle');
  for (const name of ['sami', 'subviewer', 'subviewer1', 'vplayer', 'realtext', 'jacosub', 'stl', 'pjs'])
    await failsLikeNative(`-i legacy.smi -c:s ${name} o.srt`, 'Error opening output files: Encoder not found', 8, `Unknown encoder '${name}'`);
  await failsLikeNative('-i legacy.smi -c:s copy o.mkv', 'Could not write header (incorrect codec parameters ?): Function not implemented', 178, 'Subtitle codec sami (94220) is not supported.');
  await failsLikeNative('-i legacy.jss -c copy o.mkv', 'Could not write header (incorrect codec parameters ?): Function not implemented', 178, 'Subtitle codec jacosub (94219) is not supported.');
  await failsLikeNative('-i legacy.pjs -c:s copy -f matroska o.out', 'Could not write header (incorrect codec parameters ?): Function not implemented', 178, 'Subtitle codec pjs (94229) is not supported.');
  await failsLikeNative('-i legacy.smi -c copy o.srt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitles codec: sami');
  await failsLikeNative('-i legacy.stl -c copy o.vtt', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'webvtt muxer supports only codec webvtt for type subtitle');
  await failsLikeNative('-i legacy.rt -c copy o.lrc', 'Could not write header (incorrect codec parameters ?): Invalid argument', 234, 'Unsupported subtitle codec: realtext');
  await failsLikeNative('-subfps 10 -i legacy.smi o.srt', 'Error opening input files: Option not found', 8, 'Option subfps not found.');
  await failsLikeNative('-subfps -1 -i legacy.aqt o.srt', 'Error opening input files: Result too large', 222, "Value -1.000000 for parameter 'subfps' out of range [0 - 2.14748e+09]");
  await failsLikeNative('-keep_ass_markup abc -i legacy-vplayer.txt o.ass', 'Error opening output files: Invalid argument', 234, 'Unable to parse "keep_ass_markup" option value "abc" as boolean');
  await failsLikeNative('-i legacy.stl -sn o.srt', 'Output file does not contain any stream', 234);
  await failsLikeNative('-i legacy.pjs -map 0:a o.srt', "Stream map '' matches no streams.", 234);
  await failsLikeNative('-sub_charenc UTF-8 -i legacy.smi o.srt', 'Error opening output files: Function not implemented', 178, 'needs a libavcodec built with iconv support');
}, 300000);

it('refuses unported shapes before any output', async () => {
  // Codes whose Native result is not deterministic.
  await refused(['-f', 'jacosub', '-i', '/legacy-date.jss', '/o.srt'], /current date or time/);
  // Native's final-window acceptance of mpsub's FORMAT=<fps> score (16) is not reproduced.
  await refused(['-i', '/legacy-mpsub-frames.sub', '/o.srt'], /declare/);
  await refused(['-i', '/legacy-random.smi', '/o.srt'], /random colour/);
  // Text streams into Matroska, legacy inputs into MP4/WebM, the aqtitle subfps that leaves no time base.
  await refused(['-i', '/legacy-mpsub.sub', '-c:s', 'copy', '/o.mkv'], /Matroska/);
  await refused(['-i', '/legacy.smi', '/o.mkv'], /Matroska/);
  await refused(['-i', '/legacy.sub', '-c:s', 'mov_text', '/o.mp4'], /not implemented/);
  await refused(['-i', '/legacy.rt', '-c:s', 'webvtt', '-bitexact', '/o.webm'], /not implemented/);
  await refused(['-subfps', '0', '-i', '/legacy.aqt', '/o.srt'], /invalid time base/);
  // The extension-only probe scores (1) of the .smi/.rt/.stl/.pjs/.aqt names are not attributed.
  writeFileSync(join(root, 'plain.smi'), 'just text\n');
  await refused(['-i', '/plain.smi', '/o.srt'], /Cannot attribute|declare/);
  await compare('-f sami -i plain.smi o.srt');
});

it('produces the same bytes through the Node CLI launcher', () => {
  for (const [args, ext] of [[['-i', 'legacy.smi'], 'srt'], [['-i', 'legacy.jss', '-c:s', 'copy'], 'jss'], [['-i', 'legacy.rt'], 'vtt'], [['-i', 'legacy-mpsub.sub', '-c', 'copy'], 'lrc'],
    [['-i', 'legacy.sub', '-bitexact'], 'ass'], [['-subfps', '10', '-f', 'aqtitle', '-i', 'legacy.aqt', '-map', '0', '-c', 'copy', '-f', 'framemd5'], 'md5']] as const) {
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
  const inputs = [...Object.entries(FIXTURES).map(([name, format]) => ({name, format})), ...FUZZ.filter((_, i) => i % 3 === 0),
    {name: 'legacy-invalid.sub', format: 'subviewer'}, {name: 'legacy-huge.smi', format: 'sami'}, {name: 'legacy-twowindows.rt', format: 'realtext'},
    {name: 'legacy-overflow-strip.smi', format: 'sami'}, {name: 'legacy-overflow-edge.smi', format: 'sami'}, {name: 'legacy-overflow-words.smi', format: 'sami'}, {name: 'legacy-relative.pjs', format: 'pjs'}, {name: 'legacy-relative-mpsub.sub', format: 'mpsub'}, {name: 'legacy-relative.aqt', format: 'aqtitle'}];
  for (const {name, format} of inputs) {
    const attributed = nativeAttribution(name) === format;
    for (const options of PROBE_OPTIONS) for (const declare of [false, true]) {
      if (!declare && !attributed && !name.startsWith('legacy-')) continue;
      if (!declare && DECLARED.includes(name)) continue;
      const argv = ['-v', 'error', ...(declare ? ['-f', format] : []), ...options, name];
      const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1', timeout: 60000});
      const result = await new FFprobe({filesystem}).exec(argv);
      expect(result.exitCode, argv.join(' ') + result.stderr).toBe(reference.status);
      expect(Buffer.from(result.stdout).toString('latin1'), argv.join(' ')).toBe(reference.stdout);
      probes++;
    }
  }
  expect(probes).toBeGreaterThan(900);
}, 900000);

it('produces the same ffprobe output through the Node ffprobe launcher', () => {
  for (const argv of [['-v', 'error', '-show_packets', '-show_streams', '-of', 'json', 'legacy.smi'], ['-v', 'error', '-show_format', '-show_streams', 'legacy.sub'], ['-v', 'error', '-show_packets', 'legacy-mpsub.sub'],
    ['-v', 'error', 'legacy-invalid.sub']]) {
    const reference = spawnSync(nativeProbe, argv, {cwd: root, encoding: 'latin1'});
    const result = spawnSync(process.execPath, ['tools/cli/ffprobe.mjs', '--root', root, '--', ...argv], {encoding: 'latin1', timeout: 120000});
    expect(result.status, result.stderr).toBe(reference.status);
    expect(result.stdout).toBe(reference.stdout);
    probes++;
  }
}, 300000);
