// Regenerates compat/behavior-specs/hls-mux/inputs.json with the pinned Native reference.
// Sources are the reviewed H.264 MP4 corpus (compat/behavior-specs/h264/mp4.json); audio is the
// reference AAC encoder over lavfi sine sources. Outputs are never stored: tests compare with the
// reference binary at test time.
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const metadata = JSON.parse(readFileSync('.build/reference/build-metadata.json', 'utf8'));
const lock = JSON.parse(readFileSync('compat/upstream.lock.json', 'utf8'));
if (metadata.commit !== lock.commit) throw Error('Reference commit differs from compat/upstream.lock.json');
for (const name of ['ffmpeg', 'ffprobe']) if (hash(readFileSync('.build/reference/' + name)) !== metadata.artifacts[name]) throw Error('Reference binary changed: ' + name);
const corpus = JSON.parse(readFileSync('compat/behavior-specs/h264/mp4.json', 'utf8'));
const source = id => Buffer.from(corpus.inputs.find(row => row.id === id).data, 'base64');
const dir = mkdtempSync(join(tmpdir(), 'hls-mux-inputs-')), out = 'compat/behavior-specs/hls-mux/';
const ffmpeg = args => { const run = spawnSync(resolve('.build/reference/ffmpeg'), ['-v', 'error', '-y', ...args], {cwd: dir, encoding: 'utf8'}); if (run.error || run.status !== 0) throw Error(args.join(' ') + '\n' + run.stderr); };
// Each job lists the ffmpeg arguments run in a scratch directory holding cavlc-0.mp4 and
// moving-main-cabac-temporal-normal.mp4 from the H.264 corpus.
const jobs = [
  {id: 'h264-gop2', file: 'loopv.mp4', args: ['-stream_loop', '9', '-i', 'cavlc-0.mp4', '-c', 'copy', '-bitexact', 'loopv.mp4']},
  {id: 'h264-bframes', file: 'loopb.mp4', args: ['-stream_loop', '2', '-i', 'moving-main-cabac-temporal-normal.mp4', '-c', 'copy', '-bitexact', 'loopb.mp4']},
  {id: 'h264-aac-mono', file: 'av.mp4', args: ['-i', 'loopv.mp4', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2.5', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '24k', '-ac', '1', '-bitexact', '-shortest', 'av.mp4']},
  {id: 'aac-only', file: 'a.m4a', args: ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=3.1', '-c:a', 'aac', '-b:a', '24k', '-bitexact', 'a.m4a']},
  {id: 'h264-bframes-aac-eng', file: 'bav.mp4', args: ['-i', 'loopb.mp4', '-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000:duration=3', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '32k', '-ac', '2', '-metadata:s:a:0', 'language=eng', '-bitexact', '-shortest', 'bav.mp4']},
  {id: 'h264-encoder-tag', file: 'tooonly.mp4', args: ['-i', 'loopv.mp4', '-c', 'copy', 'tooonly.mp4']},
  {id: 'h264-title', file: 'titled.mp4', args: ['-i', 'loopv.mp4', '-c', 'copy', '-metadata', 'title=Hello', 'titled.mp4']},
];
try {
  writeFileSync(join(dir, 'cavlc-0.mp4'), source('cavlc-0'));
  writeFileSync(join(dir, 'moving-main-cabac-temporal-normal.mp4'), source('moving-main-cabac-temporal-normal'));
  const inputs = [];
  for (const job of jobs) {
    ffmpeg(job.args);
    const bytes = readFileSync(join(dir, job.file));
    inputs.push({id: job.id, args: job.args, sha256: hash(bytes), input: bytes.toString('base64')});
  }
  mkdirSync(out, {recursive: true});
  const text = JSON.stringify(inputs, null, 1) + '\n';
  writeFileSync(out + 'inputs.json', text);
  writeFileSync(out + 'provenance.json', JSON.stringify({reference: {commit: metadata.commit, artifacts: metadata.artifacts, platform: process.platform, arch: process.arch}, sources: {'compat/behavior-specs/h264/mp4.json': hash(readFileSync('compat/behavior-specs/h264/mp4.json'))}, generator: 'tools/differential-runner/hls-mux/generate.mjs'}, null, 1) + '\n');
  writeFileSync(out + 'manifest.json', JSON.stringify({inputs: inputs.length, sha256: {'inputs.json': hash(Buffer.from(text)), 'provenance.json': hash(readFileSync(out + 'provenance.json'))}}, null, 1) + '\n');
} finally {
  rmSync(dir, {recursive: true, force: true});
}
