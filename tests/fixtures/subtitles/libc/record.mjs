// Re-records the libc results of tests/fixtures/subtitles/libc-vectors.json on this host (run on the darwin-arm64
// reference host; the recorded results are that libc's). Usage: node tests/fixtures/subtitles/libc/record.mjs
// The inputs and formats stay as recorded; only the result columns are replaced.
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const here = import.meta.dirname, path = join(here, '..', 'libc-vectors.json');
const vectors = JSON.parse(readFileSync(path, 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'libc-vectors-'));
try {
  for (const name of ['scan', 'strtol']) execFileSync('cc', ['-O0', '-o', join(work, name), join(here, `${name}.c`)]);
  const hex = text => [...text].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  const scan = spawnSync(join(work, 'scan'), {input: vectors.scan.map(([fi, s]) => `${fi}\t${hex(s)}\n`).join(''), encoding: 'utf8'}).stdout.trim().split('\n');
  vectors.scan = vectors.scan.map(([fi, s], i) => [fi, s, scan[i].split('ff'.repeat(255)).join('-')]);
  const strto = spawnSync(join(work, 'strtol'), {input: vectors.strto.map(([s]) => hex(s) + '\n').join(''), encoding: 'utf8'}).stdout.trim().split('\n');
  vectors.strto = vectors.strto.map(([s], i) => [s, strto[i]]);
  writeFileSync(path, JSON.stringify(vectors) + '\n');
} finally { rmSync(work, {recursive: true, force: true}); }
