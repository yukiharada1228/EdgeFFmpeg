// Deterministic generators of hostile legacy text subtitle files (SAMI, SubViewer, SubViewer v1, VPlayer, RealText,
// JACOsub, Spruce STL, PJS, MPSub, AQTitle) for the differential and unit suites: random timestamps (malformed,
// negative, reversed, out of order, duplicated, huge), markup and special codes of each format, line endings (LF,
// CRLF, lone CR), BOMs, blank and stray lines, header variants. Codes with no deterministic Native result (the JACOsub
// \D and \T date codes, av_parse_color's random colours) are not generated. Files are byte strings of UTF-8 text.
import {subtitleRandom} from './subtitle-fuzz.js';

type Rand = (n: number) => number;
const pick = <T>(rand: Rand, list: readonly T[]): T => list[rand(list.length)]!;
const pad = (value: number, width: number): string => String(value).padStart(width, '0');
const words = ['Hello', 'world', 'café', '日本語', 'a', 'Z', '42', '-1', 'x  y', '\t', 'end.', 'emoji\u{1f600}', '{curly}', 'back\\slash', '|', 'pipe|split', '"q"', '<', '>', '&amp;'];
const utf8 = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');
const eolOf = (rand: Rand): string => pick(rand, ['\n', '\n', '\n', '\r\n', '\r\n', '\r']);
const bom = (rand: Rand): string => (rand(5) === 0 ? '﻿' : '');
function phrase(rand: Rand, extras: readonly string[] = [], count = 1 + rand(5)): string {
  let out = '';
  for (let i = 0; i < count; i++) out += (i && rand(3) ? ' ' : '') + (extras.length && rand(3) === 0 ? pick(rand, extras) : pick(rand, words));
  return out;
}
/** h:mm:ss with a fraction of `digits` digits (the value in milliseconds). */
function clock(ms: number, digits: number, sep = '.'): string {
  const v = Math.max(0, ms), h = Math.floor(v / 3600000), m = Math.floor(v / 60000) % 60, s = Math.floor(v / 1000) % 60;
  const f = digits ? sep + String(v % 1000).padStart(3, '0').slice(0, digits) : '';
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}${f}`;
}

const htmlTags = ['<i>', '</i>', '<b>', '</b>', '<u>', '</u>', '<br>', '<BR>', '<br/>', '<font color="red">', '<font color=#00ff00 size=20>', '<font face="Arial">', '</font>', '<unknown>', '{\\an8}', '{', '}', '\\'];
/** A SAMI file: an optional head, <SYNC> events with one or more <P> paragraphs (Source speakers, &nbsp; blanks, tags). */
export function randomSami(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  let out = bom(rand) + pick(rand, ['<SAMI>', '<SAMI>', '<SAMI>', '<sami>']) + eol;
  if (rand(4)) out += `<HEAD>${eol}<TITLE>${phrase(rand)}</TITLE>${eol}<STYLE TYPE="text/css"><!--${eol}P { margin-left: 8pt; }${eol}.ENCC { Name: English; lang: en-US; }${eol}--></STYLE>${eol}</HEAD>${eol}`;
  out += pick(rand, ['<BODY>', '<body>', '<BODY style="x">']) + eol;
  let time = rand(3000);
  const events = 1 + rand(9);
  for (let i = 0; i < events; i++) {
    const start = rand(6) === 0 ? time - rand(2000) : time;
    out += pick(rand, [`<SYNC Start=${start}>`, `<SYNC Start=${start}>`, `<sync start="${start}">`, `<SYNC Start=${start} End=${start + 500}>`, '<SYNC>', `<SYNC  Start = ${start}>`, `<SYNC Start=-${start}>`, `<SYNC Class=x Start=${start}>`]);
    const paragraphs = rand(5) === 0 ? 0 : 1 + rand(3);
    for (let p = 0; p < paragraphs; p++) {
      if (rand(2)) out += rand(3) === 0 ? eol : '';
      out += pick(rand, ['<P Class=ENCC>', '<P>', '<p class="ENCC">', '<P Class=ENCC ID=Source>', '<P ID="Source">', '<P\tClass=x>', '<PRE>', '<P']);
      out += rand(6) === 0 ? pick(rand, ['&nbsp;', ' &nbsp;', '&NBSP;']) : phrase(rand, htmlTags);
      if (rand(4) === 0) out += eol + phrase(rand, htmlTags);
    }
    out += eol;
    time += rand(3000);
  }
  if (rand(4)) out += '</BODY>' + eol;
  if (rand(3)) out += '</SAMI>' + eol;
  return utf8(out);
}

/** A SubViewer 2 file: an optional [INFORMATION] header, style lines, timing lines with 1-4 digit fractions, [br] texts. */
export function randomSubviewer(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  let out = bom(rand);
  if (rand(4)) {
    out += '[INFORMATION]' + eol;
    for (const key of ['[TITLE]', '[AUTHOR]', '[SOURCE]', '[PRG]', '[FILEPATH]', '[DELAY]', '[CD TRACK]', '[COMMENT]', '[Title]', '[A VERY LONG KEY NAME THAT GOES ON AND ON]'])
      if (rand(2)) out += key + pick(rand, ['', ' ', phrase(rand), 'value]tail', '0']) + eol;
    out += pick(rand, ['[END INFORMATION]', '[END INFORMATION]', '[SUBTITLE]', '[end information]']) + eol;
  }
  if (rand(2)) out += '[SUBTITLE]' + eol;
  if (rand(2)) out += '[COLF]&HFFFFFF,[STYLE]bd,[SIZE]18,[FONT]Arial' + eol;
  let time = rand(4000);
  const events = 1 + rand(8);
  for (let i = 0; i < events; i++) {
    const start = rand(6) === 0 ? time - rand(3000) : time, end = rand(6) === 0 ? start - rand(1000) : start + rand(4000);
    const d1 = pick(rand, [2, 2, 2, 1, 3, 4]), d2 = pick(rand, [2, 2, 2, 1, 3, 0]);
    out += rand(10) === 0 ? `${clock(start, d1)} ,${clock(end, d2)}` : `${clock(start, d1)},${clock(end, d2)}` + (rand(8) === 0 ? ' trailing' : '');
    out += eol;
    const lines = rand(6) === 0 ? 0 : 1 + rand(3);
    for (let l = 0; l < lines; l++) out += (rand(8) === 0 ? pick(rand, ['[br]', '[notheader]', '[COLF]x']) : '') + phrase(rand, ['[br]', '[BR]', '[br', '{', '\\']) + eol;
    if (rand(4)) out += eol;
    time += rand(3000);
  }
  if (rand(12) === 0) out = 'stray text before any timing' + eol + out;
  return utf8(out);
}

/** A SubViewer 1 file: the START SCRIPT marker, [hh:mm:ss] lines each followed by a text line (or a blank one), [DELAY]. */
export function randomSubviewer1(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  let out = bom(rand) + (rand(3) ? phrase(rand) + eol : '') + '******** START SCRIPT ********' + eol;
  let time = rand(5);
  const events = 1 + rand(8);
  for (let i = 0; i < events; i++) {
    if (rand(8) === 0) out += '[DELAY]' + eol + pick(rand, ['2', '-1', 'x', '10']) + eol;
    const t = rand(6) === 0 ? time - rand(4) : time;
    out += `[${pad(Math.floor(t / 3600), 2)}:${pad(Math.floor(t / 60) % 60, 2)}:${pad(t % 60, 2)}]` + (rand(8) === 0 ? ' extra' : '') + eol;
    out += (rand(4) === 0 ? '' : phrase(rand, ['|', '{x}', '\\N'])) + eol;
    if (rand(6) === 0) out += 'garbage line' + eol;
    time += rand(6);
  }
  if (rand(2)) out += '******** END SCRIPT ********' + eol;
  return utf8(out);
}

/** A VPlayer file: "h:mm:ss[.cc]<separator>text" lines with ':', ' ', '=' and bad separators. */
export function randomVplayer(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  let out = '';
  let time = rand(300);
  const events = 1 + rand(9);
  for (let i = 0; i < events; i++) {
    const t = rand(6) === 0 ? time - rand(200) : time;
    const h = Math.floor(t / 360000), m = Math.floor(t / 6000) % 60, s = Math.floor(t / 100) % 60, c = t % 100;
    const stamp = rand(3) ? `${h}:${pad(m, 2)}:${pad(s, 2)}.${pad(c, 2)}` : `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}`;
    out += (i === 0 && rand(4) === 0 ? '' : '') + stamp + pick(rand, [':', ':', ' ', '=', ',', '']) + phrase(rand, ['|', '{b}', '\\']) + eol;
    if (rand(8) === 0) out += 'not a timed line' + eol;
    if (rand(10) === 0) out += eol;
    time += rand(400);
  }
  return utf8(out);
}

/** A RealText file: a <window> header (duration), <time begin/end> events, <br/>, <clear/> and formatting tags. */
export function randomRealtext(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  const time = (cs: number): string => pick(rand, [`${Math.floor(cs / 100)}.${cs % 100}`, `00:00:${pad(Math.floor(cs / 100) % 60, 2)}.${pad(cs % 100, 2)}`, `${Math.floor(cs / 6000)}:${pad(Math.floor(cs / 100) % 60, 2)}`, String(Math.floor(cs / 100)), `0:${Math.floor(cs / 6000)}:${Math.floor(cs / 100) % 60}`, 'bad']);
  let out = bom(rand) + pick(rand, ['<window type="generic" duration="30" bgcolor="black">', '<WINDOW duration=45>', '<window>', `<window duration="${time(2000)}" width="320">`]) + eol;
  let cs = rand(300);
  const events = 1 + rand(8);
  for (let i = 0; i < events; i++) {
    if (rand(10) === 0) out += phrase(rand) + eol;
    const begin = rand(6) === 0 ? cs - rand(200) : cs;
    out += pick(rand, [`<time begin="${time(begin)}"/>`, `<time begin="${time(begin)}" end="${time(begin + rand(500))}"/>`, `<Time Begin=${time(begin)}>`, '<time/>', `<time end="${time(begin)}"/>`]);
    if (rand(3) === 0) out += '<clear/>';
    out += phrase(rand, ['<br/>', '<BR>', '<b>', '</b>', '<i>', '<font color="red">', '</font>', '  ', '\t', '<unterminated']) + eol;
    cs += rand(500);
  }
  if (rand(12) === 0) out += '<window duration="5">' + eol;
  if (rand(2)) out += '</window>' + eol;
  return utf8(out);
}

const jssCodes = ['\\I', '\\i', '\\B', '\\b', '\\U', '\\u', '\\N', '\\n', '~', '\\~', '\\Cx', '\\Fy', '\\', '\\\\'];
/** A JACOsub file: #TIMERES/#SHIFT/other directives, timed and @frame lines with directives, codes and continuations. */
export function randomJacosub(seed: number): string {
  const rand = subtitleRandom(seed), eol = pick(rand, ['\n', '\n', '\r\n']);
  let out = bom(rand);
  if (rand(3) === 0) out += '# comment line' + eol;
  if (rand(2)) out += pick(rand, ['#TIMERES 100', '#T 25', '#timeres 0', '#TIMERES 4294967296', '#TIMERES 30']) + eol;
  if (rand(2)) out += pick(rand, ['#SHIFT 1.5', '#S -0:01', '#S 2:10.5', '#shift 1:2:3.4', '#S 7', '#S -1.25']) + eol;
  if (rand(3) === 0) out += pick(rand, ['#DIRECTIVE VB', '#FONT Arial', '#CLOCKPAUSE 1', '#Q', '#S 9']) + eol;
  let frames = rand(200);
  const events = 1 + rand(8);
  for (let i = 0; i < events; i++) {
    const start = rand(6) === 0 ? frames - rand(100) : frames, end = start + 1 + rand(150);
    const ts = (f: number): string => `${Math.floor(f / 108000)}:${pad(Math.floor(f / 1800) % 60, 2)}:${pad(Math.floor(f / 30) % 60, 2)}.${pad(f % 30, 2)}`;
    let line = (rand(6) === 0 ? pick(rand, [' ', '\t']) : '') + (rand(3) ? `${ts(start)} ${ts(end)} ` : `@${start} @${end} `);
    if (rand(2)) line += pick(rand, ['VT', 'VM JL', 'JR', 'D', '[x]', 'RLB', 'JC VB', 'vt']) + ' ';
    line += phrase(rand, jssCodes);
    if (rand(6) === 0) { out += line + ' \\' + eol; line = pick(rand, ['  continued', '\tmore text', 'x']); }
    if (rand(15) === 0) line += ' ' + 'long '.repeat(120);
    out += line + eol;
    if (rand(8) === 0) out += 'stray line' + eol;
    if (rand(8) === 0) out += eol;
    frames += rand(200);
  }
  return utf8(out);
}

/** A Spruce STL file: $ settings and // comments, "hh:mm:ss:ff , hh:mm:ss:ff , text" lines. */
export function randomStl(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  let out = bom(rand);
  if (rand(2)) out += '$FontName = Arial' + eol + '$FontSize = 30' + eol;
  if (rand(2)) out += '// comment' + eol;
  if (rand(3) === 0) out += eol;
  let frames = rand(300);
  const events = 1 + rand(8);
  for (let i = 0; i < events; i++) {
    const start = rand(6) === 0 ? frames - rand(200) : frames, end = rand(6) === 0 ? start - 10 : start + rand(400);
    const ts = (f: number): string => { const v = Math.max(0, f); return `${pad(Math.floor(v / 360000), 2)}:${pad(Math.floor(v / 6000) % 60, 2)}:${pad(Math.floor(v / 100) % 60, 2)}:${pad(v % 100, 2)}`; };
    out += `${ts(start)}${pick(rand, [' , ', ' , ', ',', '  ,  '])}${ts(end)}${pick(rand, [' , ', ' , ', ',', ' ,'])}${phrase(rand, ['|', '{x}', '\\', '^B'])}` + eol;
    if (rand(8) === 0) out += '$ColorIndex1 = 0' + eol;
    frames += rand(300);
  }
  return utf8(out);
}

/** A PJS file: `start,end,"text"` lines (deciseconds) with missing or extra quotes and reversed events. */
export function randomPjs(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  let out = '';
  let ds = rand(100);
  const events = 1 + rand(9);
  for (let i = 0; i < events; i++) {
    const start = rand(6) === 0 ? ds - rand(50) : ds, end = rand(8) === 0 ? start - 5 : start + rand(80);
    const text = phrase(rand, ['|', '{x}']);
    out += pick(rand, [`${start},${end},"${text}"`, `${start},${end},"${text}"`, `${start}, ${end}, "${text}"`, `${start},${end},${text}`, `${start},${end},"${text}" trailing "x"`, `${start},${end},"${text}`]) + eol;
    if (rand(10) === 0) out += 'junk' + eol;
    ds += rand(100);
  }
  return utf8(out);
}

/** An MPSub file: TITLE/AUTHOR lines, FORMAT=TIME or a frame rate, relative "start duration" lines and text chunks. */
export function randomMpsub(seed: number): string {
  const rand = subtitleRandom(seed), eol = pick(rand, ['\n', '\n', '\r\n']);
  let out = '';
  if (rand(2)) out += 'TITLE=' + phrase(rand) + eol;
  if (rand(2)) out += 'AUTHOR=someone' + eol;
  out += pick(rand, ['FORMAT=TIME', 'FORMAT=TIME', 'FORMAT=25', 'FORMAT=30', 'FORMAT=200']) + eol + eol;
  const events = 1 + rand(8);
  const num = (): string => pick(rand, [String(rand(5)), `${rand(5)}.${rand(10)}`, `${rand(3)}.${pad(rand(100), 2)}`, `${rand(3)}.${rand(100000000)}`, `-${rand(2)}.5`, '0.25', `${rand(4)}.`, '1e3', 'x']);
  for (let i = 0; i < events; i++) {
    out += `${num()} ${num()}` + eol;
    const lines = rand(6) === 0 ? 0 : 1 + rand(3);
    for (let l = 0; l < lines; l++) out += phrase(rand, ['{x}', '\\']) + eol;
    out += eol;
    if (rand(8) === 0) out += eol;
  }
  return utf8(out);
}

/** An AQTitle file: "-->> frame" markers followed by text lines; empty events end the previous one. */
export function randomAqtitle(seed: number): string {
  const rand = subtitleRandom(seed), eol = eolOf(rand);
  let out = '';
  // Text before any marker is an untimed event; a first marker below -1 would give it a duration (refused, not generated).
  const early = rand(10) === 0;
  if (early) out += 'text before any marker' + eol;
  let frame = rand(100);
  const events = 1 + rand(9);
  for (let i = 0; i < events; i++) {
    const f = rand(6) === 0 ? frame - rand(60) : frame;
    const odd = rand(12) === 0, width = rand(2) ? 6 : 1;
    // The first marker is a valid one at or above 0, which closes any untimed text before it.
    out += `-->> ${early || i === 0 ? pad(Math.max(f, 0), width) : odd ? pick(rand, ['-5', 'x', '']) : pad(f, width)}` + eol;
    const lines = rand(4) === 0 ? 0 : 1 + rand(3);
    for (let l = 0; l < lines; l++) out += phrase(rand, ['{x}', '\\', '|']) + eol;
    if (rand(6) === 0) out += eol;
    frame += rand(120);
  }
  return utf8(out);
}

/** The generators by demuxer name, with the file extension each corpus uses. */
export const LEGACY_GENERATORS: readonly {readonly format: string; readonly ext: string; readonly generate: (seed: number) => string}[] = [
  {format: 'sami', ext: 'smi', generate: randomSami}, {format: 'subviewer', ext: 'sub', generate: randomSubviewer},
  {format: 'subviewer1', ext: 'sub', generate: randomSubviewer1}, {format: 'vplayer', ext: 'txt', generate: randomVplayer},
  {format: 'realtext', ext: 'rt', generate: randomRealtext}, {format: 'jacosub', ext: 'jss', generate: randomJacosub},
  {format: 'stl', ext: 'stl', generate: randomStl}, {format: 'pjs', ext: 'pjs', generate: randomPjs},
  {format: 'mpsub', ext: 'sub', generate: randomMpsub}, {format: 'aqtitle', ext: 'aqt', generate: randomAqtitle},
];
