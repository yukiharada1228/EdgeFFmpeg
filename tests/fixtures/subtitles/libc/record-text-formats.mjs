// Records tests/fixtures/subtitles/text-format-vectors.json: the darwin-arm64 libc sscanf results (and av_sscanf from the
// pinned reference libavutil.a for the LRC timestamp format) for the formats the MicroDVD, MPL2 and LRC ports use, over
// hand-picked and generated inputs. Run on the reference host after `npm run bootstrap`:
//   node tests/fixtures/subtitles/libc/record-text-formats.mjs
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
const here = import.meta.dirname, path = join(here, '..', 'text-format-vectors.json');
const reference = resolve(here, '../../../../.build/reference');
const formats = ['{%*d}{}%c', '{%*d}{%*d}%c', '{DEFAULT}{}%c', '{%d}{}%6lf', '{%d}{%*d}%6lf', '{%d}{%c', '{%d}{%d}', '[%lld][%lld]%c', '[%lld][]%c', '[%lld][]%c%n', '[%lld][%lld]%c%n',
  '%lld:%llu.%llu]', '%lld', '%2[[-]%u:%lf]'];
const types = ['c', 'c', 'c', 'df', 'df', 'dc', 'dd', 'LLc', 'Lc', 'Lcn', 'LLcn', 'LUU', 'L', 'suf'];

/** Deterministic LCG. */
let state = 20270102;
const rand = n => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
const pick = list => list[rand(list.length)];
const pieces = {
  microdvd: ['{', '}', '{}', '1', '0', '-', '+', '25', '23.976', '29.97', '.', '5', '1e1', '0x1A', 'inf', 'nan', ' ', 'DEFAULT', 'x', '999999999999', '12345678901', '\n', '|', ':'],
  mpl2: ['[', ']', '[]', '1', '-', '+', '10', '9223372036854775807', '9223372036854775808', '-9223372036854775809', ' ', 'x', '\t', '\n', '0'],
  lrc: ['[', ']', '-', '+', ':', '.', '0', '1', '5', '9', '59', '60', '61', '00', '4294967295', '4294967296', '18446744073709551617', ' ', 'e', 'e3', 'E-2', 'x', '.5', 'inf', 'nan', 'offset', '\t'],
};
const hand = [
  [3, '{1}{}25.000'], [3, '{1}{}23.976'], [3, '{0}{}29.9700'], [3, '{1}{} 30'], [3, '{1}{}1e1x'], [3, '{1}{}0x1Ap1'], [3, '{1}{}-inf'], [3, '{1}{}nan(abc)'], [3, '{1}{}.'], [3, '{1}{}+.5e'],
  [4, '{1}{1}25'], [4, '{1}{2}59.940000'], [4, '{-1}{1}12.345678'], [4, '{1}{1}'], [5, '{10}{50}x'], [5, '{10}{}'], [6, '{10}{abc}'], [6, '{-5}{ 7}'],
  [7, '[10][20]x'], [7, '[ 10][ 20] '], [8, '[10][]x'], [9, '[10][]abc'], [10, '[1][2]x'], [10, '[9223372036854775807][-9223372036854775808]t'],
  [11, '00:01.00]'], [11, '-1:2.3]'], [11, '5:6'], [12, '+250'], [12, ' -1500x'], [12, '99999999999999999999'],
  [13, '[00:01.00]'], [13, '[-00:01.00]'], [13, '[--5:1]'], [13, '[[5:1]'], [13, '[00:1e1]'], [13, '[00:1e]'], [13, '[00:.5]'], [13, '[00:.]'], [13, '[00: 7]'], [13, '[4294967296:00]'],
  [13, '[00:inf]'], [13, '[00:nan]'], [13, '[00:in]'], [13, '[00:61]'], [13, '[ 00:01]'], [13, '-[00:01]'], [13, '[00:59.9999999999999999]'], [13, '[7:08.123456789]'],
];
const generated = [];
for (let i = 0; i < 1500; i++) {
  const fi = rand(formats.length);
  const family = fi <= 6 ? 'microdvd' : fi <= 10 ? 'mpl2' : 'lrc';
  let text = '';
  const count = 1 + rand(8);
  for (let k = 0; k < count; k++) text += pick(pieces[family]);
  generated.push([fi, text]);
}
const vectors = [...hand, ...generated];
const work = mkdtempSync(join(tmpdir(), 'text-format-vectors-'));
try {
  const binary = join(work, 'scan');
  execFileSync('cc', ['-O0', '-o', binary, join(here, 'scan-text-formats.c'), join(reference, 'libavutil', 'libavutil.a'), '-lm', '-lpthread']);
  const hex = text => [...text].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  const out = spawnSync(binary, {input: vectors.map(([fi, s]) => `${fi}\t${hex(s)}\n`).join(''), encoding: 'utf8'}).stdout.trim().split('\n');
  const scan = vectors.map(([fi, s], i) => [fi, s, out[i].split('ff'.repeat(255)).join('-')]);
  writeFileSync(path, JSON.stringify({note: 'darwin-arm64 libc sscanf results (av_sscanf from the pinned libavutil.a for the last format), recorded by libc/record-text-formats.mjs with 0xff-prefilled slots', formats, types, scan}) + '\n');
} finally { rmSync(work, {recursive: true, force: true}); }
