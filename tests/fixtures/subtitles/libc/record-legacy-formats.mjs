// Records tests/fixtures/subtitles/legacy-format-vectors.json: the darwin-arm64 libc sscanf results (and av_sscanf from
// the pinned reference libavutil.a for the MPSub value format) for the formats the legacy text subtitle ports use
// (SubViewer, SubViewer 1, VPlayer, RealText, JACOsub, Spruce STL, PJS, MPSub, AQTitle), over hand-picked and generated
// inputs. Run on the reference host after `npm run bootstrap`:
//   node tests/fixtures/subtitles/libc/record-legacy-formats.mjs
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
const here = import.meta.dirname, path = join(here, '..', 'legacy-format-vectors.json');
const reference = resolve(here, '../../../../.build/reference');
const formats = ['%*u:%*u:%*u.%*u,%*u:%*u:%*u.%*u%c', '%u:%u:%u.%n%u%n,%u:%u:%u.%n%u%n', '[%d:%d:%d]', '%d', '%*3d:%*2d:%*2d.%*2d%c', '%*3d:%*2d:%*2d%c', '%d:%d:%d.%d%c%n', '%d:%d:%d%c%n',
  '%u:%u:%u.%u', '%u:%u:%u', '%u:%u.%u', '%u:%u', '%u.%u', '%*u:%*u:%*u.%*u %*u:%*u:%*u.%*u %c', '@%u @%u %c', '%u:%u:%u.%u %u:%u:%u.%u %n', '@%u @%u %n', '%d%*1[.:]%d%*1[.:]%d%*1[.:]%d',
  '%*d:%*d:%*d:%*d , %*d:%*d:%*d:%*d , %c', '%2d:%2d:%2d:%2d , %2d:%2d:%2d:%2d , %n', '%lld,%lld,%c', '%lld,%lld', 'FORMAT=%d', '-->> %d', '-->> %lld', '%lld%n.%lld%n'];
const types = ['c', 'ddndndddndn', 'ddd', 'd', 'c', 'c', 'ddddcn', 'dddcn', 'dddd', 'ddd', 'ddd', 'dd', 'dd', 'c', 'ddc', 'uuuuuuuun', 'ddn', 'dddd', 'c', 'ddddddddn', 'LLc', 'LL', 'd', 'd', 'L', 'LnLn'];

/** Deterministic LCG. */
let state = 20270103;
const rand = n => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
const pick = list => list[rand(list.length)];
const pieces = ['0', '1', '5', '9', '00', '01', '59', '123', '1234', '99999', '4294967295', '4294967296', '-', '+', ':', '.', ',', ' ', '  ', '\t', '@', '[', ']', 'x', '=',
  'FORMAT=', 'TIME', '-->> ', '"', '9223372036854775807', '9223372036854775808', '18446744073709551616', '-9223372036854775809', '2147483648', '-2147483649', '\n'];
const hand = [
  [1, '00:00:01.5,00:00:02.123'], [1, '00:00:01. 5,00:00:02.-12'], [1, '1:2:3.0004,1:2:3.4'], [1, '-1:00:00.00,00:00:00.00'], [1, '00:00:01.00,00:00:02'],
  [2, '[00:00:01]'], [2, '[1:2:3] x'], [2, '[-1:60:99]'], [3, '2'], [3, ' -7x'], [6, '0:00:01.50:Hello'], [6, '0:00:03:x'], [7, '0:00:03:x'], [7, '12:34:56=t'],
  [8, '00:00:04.20"'], [12, '1.5"/>'], [11, '0:10'], [14, '@500 @700 t'], [14, '@700 @500 t'], [15, '0:00:01.00 0:00:02.50 D x'], [16, '@10 @20 x'],
  [17, '1.5'], [17, '-0:01'], [17, '1:2:3.4'], [17, '7'], [17, '-2147483648'], [17, '1::2'], [19, '00:00:01:00 , 00:00:02:50 , Hello'], [19, '00:00:03:10,00:00:04:00,x'], [19, '123:00:00:00 , 1:1:1:1 , '],
  [20, '10,25,"x"'], [21, '10, 25'], [22, 'FORMAT=25'], [22, 'FORMAT=TIME'], [24, '-->> 25'], [24, '-->>  -5'], [23, '-->> x'],
  [25, '1 2.5'], [25, '0.5 1'], [25, '2.123456789 1'], [25, '-1.5 2'], [25, '1. 5'], [25, '1.'], [25, '99999999999999999999 1'], [25, '-'], [25, ''], [25, ' '], [25, '1.-5'], [25, '18446744073709551615.1'],
];
const generated = [];
for (let i = 0; i < 2500; i++) {
  const fi = rand(formats.length);
  let text = '';
  const count = 1 + rand(10);
  for (let k = 0; k < count; k++) text += pick(pieces);
  generated.push([fi, text]);
}
const vectors = [...hand, ...generated];
const work = mkdtempSync(join(tmpdir(), 'legacy-format-vectors-'));
try {
  const binary = join(work, 'scan');
  execFileSync('cc', ['-O0', '-o', binary, join(here, 'scan-legacy-formats.c'), join(reference, 'libavutil', 'libavutil.a'), '-lm', '-lpthread']);
  const hex = text => [...text].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  const out = spawnSync(binary, {input: vectors.map(([fi, s]) => `${fi}\t${hex(s)}\n`).join(''), encoding: 'utf8'}).stdout.trim().split('\n');
  const scan = vectors.map(([fi, s], i) => [fi, s, out[i]]);
  writeFileSync(path, JSON.stringify({note: 'darwin-arm64 libc sscanf results (av_sscanf from the pinned libavutil.a for the last format), recorded by libc/record-legacy-formats.mjs with 0xff-prefilled slots', formats, types, scan}) + '\n');
} finally { rmSync(work, {recursive: true, force: true}); }
