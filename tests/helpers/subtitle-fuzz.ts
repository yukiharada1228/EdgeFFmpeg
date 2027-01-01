// Deterministic generators of hostile SRT and ASS files for the text subtitle differential and unit suites: random
// event orders, timestamps (including malformed, negative, reversed and huge ones), markup (SubRip HTML-ish tags, ASS
// override blocks, braces, backslashes, guillemets), line endings (LF, CRLF, lone CR), BOMs, blank and whitespace-only
// lines, event numbers, coordinates and ASS headers with shuffled Format lines and V4/V4+ styles; and hostile WebVTT
// files (header variants, NOTE/STYLE/REGION blocks, identifiers, settings, inline timestamps, tags and references).

/** Park-Miller style LCG so the corpus is stable across runs and platforms. */
export function subtitleRandom(seed: number): (n: number) => number {
  let state = seed >>> 0 || 1;
  return (n: number) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
}

const words = ['Hello', 'world', 'café', '日本', 'a', 'Z', '42', '-1', 'x y', '  ', '\t', 'end.', ' nbsp', 'emoji\u{1f600}'];
const srtTags = ['<i>', '</i>', '<b>', '</b>', '<u>', '</u>', '<s>', '</s>', '<I>', '</B>', '<br>', '<br/>', '<BR/>', '<font color="red">', '<font color="#00FF00">',
  '<font color=blue size=12>', '<font size="30">', '<font face="Courier New">', '<font face=Arial color="#123">', '<font color="##ABCDEF">', '<font color="0x102030">',
  '<font color="#11223344">', '<font color="white@0.5">', '<font color="red@0x80">', '<font color="nosuch">', '</font>', '</FONT>', '<unknown>', '</unknown>', '<x y="1">',
  '< i>', '<>', '<<', '>>', '<', '>', '{\\an1}', '{\\an9}', '{\\b1}', '{\\i0}', '{Y:b}', '{c:$0000ff}', '{', '}', '\\', '\\N', '\\n', '{\\pos(1,2)}', '{\\unclosed'];
const assTags = ['{\\i1}', '{\\i0}', '{\\b1}', '{\\b0}', '{\\b}', '{\\u1}', '{\\s1}', '{\\c&H0000FF&}', '{\\c}', '{\\1c&HFF00&}', '{\\2c&H00FF00&}', '{\\3c}', '{\\alpha&H80&}',
  '{\\1a&HFF&}', '{\\fnArial}', '{\\fnTimes New Roman}', '{\\fn}', '{\\fs20}', '{\\fs}', '{\\fs4294967295}', '{\\an5}', '{\\an}', '{\\a3}', '{\\a10}', '{\\a}', '{\\r}', '{\\rAlt}',
  '{\\move(1,2,3,4)}', '{\\move(1,2,3,4,5,6)}', '{\\pos(10,20)}', '{\\org(1,1)}', '{\\k10}', '{\\blur3\\i1}', '{\\i1\\b1\\u1}', '{\\b1\\}', '\\N', '\\n', '\\h', '{', '}', '{\\',
  '{\\i1', '\\', '<i>', '{comment}'];

function pick<T>(rand: (n: number) => number, list: readonly T[]): T { return list[rand(list.length)]!; }
const pad = (value: number, width: number) => String(value).padStart(width, '0');

function srtTime(rand: (n: number) => number, base: number): string {
  const ms = Math.max(0, base);
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, f = ms % 1000;
  switch (rand(12)) {
    case 0: return `${h}:${m}:${s},${f}`;
    case 1: return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(f, 3)}`;
    case 2: return `-${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(f, 3)}`;
    case 3: return `${pad(h + 100, 3)}:${pad(m, 2)}:${pad(s, 2)},${pad(f, 3)}`;
    case 4: return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(f, 2)}`;
    default: return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(f, 3)}`;
  }
}

/** One random SRT file as a byte string (UTF-8 encoded text). */
export function randomSrt(seed: number): string {
  const rand = subtitleRandom(seed);
  const eol = pick(rand, ['\n', '\n', '\r\n', '\r\n', '\r']);
  let out = rand(4) === 0 ? '﻿' : '';
  if (rand(6) === 0) out += eol;
  const count = 1 + rand(8);
  let clock = rand(3000);
  for (let i = 0; i < count; i++) {
    if (rand(10) === 0) out += 'stray line' + eol;
    const number = rand(8) === 0 ? pick(rand, ['', '007', 'x', '-3', '12 extra']) : String(i + 1);
    if (number) out += number + eol;
    const start = rand(5) === 0 ? clock - rand(4000) : clock;
    const end = rand(6) === 0 ? start - rand(2000) : start + rand(5000);
    let timing = `${srtTime(rand, start)} --> ${srtTime(rand, end)}`;
    if (rand(6) === 0) timing += pick(rand, ['  X1:100 X2:300 Y1:10 Y2:50', ' X1:5 X2:5 Y1:7 Y2:7', ' X1:40 X2:20 Y1:10 Y2:30', ' X1:10 Y1:20', ' junk']);
    if (rand(15) === 0) timing = timing.replace(' --> ', ' -> ');
    out += timing + eol;
    const lines = rand(6) === 0 ? 0 : 1 + rand(3);
    for (let l = 0; l < lines; l++) {
      let line = '';
      const pieces = 1 + rand(6);
      for (let p = 0; p < pieces; p++) line += rand(3) === 0 ? pick(rand, srtTags) : (p ? ' ' : '') + pick(rand, words);
      if (rand(10) === 0) line = String(rand(100));
      if (rand(12) === 0) line = '   ';
      out += line + eol;
    }
    if (i < count - 1 || rand(2)) out += eol;
    if (rand(8) === 0) out += eol;
    clock += rand(3000);
  }
  if (rand(5) === 0) out = out.replace(/(\r\n|\n|\r)+$/, '');
  return Buffer.from(out, 'utf8').toString('latin1');
}

function assTime(rand: (n: number) => number, cs: number): string {
  const v = Math.max(0, cs);
  const h = Math.floor(v / 360000), m = Math.floor(v / 6000) % 60, s = Math.floor(v / 100) % 60, c = v % 100;
  switch (rand(10)) {
    case 0: return `${h}:${m}:${s}.${c}`;
    case 1: return `${h}:${pad(m, 2)}:${pad(s, 2)}:${pad(c, 2)}`;
    case 2: return `${h + 10}:${pad(m, 2)}:${pad(s, 2)}.${pad(c, 2)}`;
    default: return `${h}:${pad(m, 2)}:${pad(s, 2)}.${pad(c, 2)}`;
  }
}

/** One random ASS file as a byte string (UTF-8 encoded text). */
export function randomAss(seed: number): string {
  const rand = subtitleRandom(seed);
  const eol = pick(rand, ['\n', '\n', '\r\n']);
  const v4plus = rand(4) !== 0;
  let out = (rand(4) === 0 ? '﻿' : '') + '[Script Info]' + eol + '; generated' + eol + `ScriptType: ${v4plus ? 'v4.00+' : 'v4.00'}` + eol + 'PlayResX: 384' + eol + eol;
  const styleNames = ['Default', 'Alt', 'Big', 'Top'];
  if (rand(8) !== 0) {
    out += (v4plus ? '[V4+ Styles]' : '[V4 Styles]') + eol;
    const fields = v4plus
      ? ['Name', 'Fontname', 'Fontsize', 'PrimaryColour', 'SecondaryColour', 'OutlineColour', 'BackColour', 'Bold', 'Italic', 'Underline', 'StrikeOut', 'ScaleX', 'ScaleY', 'Spacing', 'Angle', 'BorderStyle', 'Outline', 'Shadow', 'Alignment', 'MarginL', 'MarginR', 'MarginV', 'Encoding']
      : ['Name', 'Fontname', 'Fontsize', 'PrimaryColour', 'SecondaryColour', 'TertiaryColour', 'BackColour', 'Bold', 'Italic', 'BorderStyle', 'Outline', 'Shadow', 'Alignment', 'MarginL', 'MarginR', 'MarginV', 'AlphaLevel', 'Encoding'];
    let order = [...fields];
    if (rand(4) === 0) order = order.filter(() => rand(5) !== 0);
    if (rand(4) === 0) order.sort(() => rand(3) - 1);
    if (rand(3) !== 0) out += 'Format: ' + order.join(rand(5) === 0 ? ',' : ', ') + eol;
    else order = fields;
    const styles = 1 + rand(4);
    for (let i = 0; i < styles; i++) {
      const value = (field: string): string => {
        switch (field) {
          case 'Name': return styleNames[i]!;
          case 'Fontname': return pick(rand, ['Arial', 'Arial', 'Verdana', 'Times New Roman', '']);
          case 'Fontsize': return pick(rand, ['16', '16', '20', '12', 'x']);
          case 'PrimaryColour': return pick(rand, ['&H00FFFFFF', '&H0000FFFF', '16777215', '255', '&HFF', '&H']);
          case 'Bold': case 'Italic': case 'Underline': return pick(rand, ['0', '0', '-1', '1']);
          case 'Alignment': return pick(rand, ['2', '2', '1', '5', '8', '10', '7']);
          default: return String(rand(20));
        }
      };
      let line = 'Style: ' + order.map(value).join(',');
      if (rand(10) === 0) line = line.split(',').slice(0, 3 + rand(5)).join(',');
      out += line + eol;
    }
    out += eol;
  }
  if (rand(10) !== 0) out += '[Events]' + eol + `Format: ${v4plus ? 'Layer' : 'Marked'}, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text` + eol;
  const count = rand(9);
  for (let i = 0; i < count; i++) {
    const start = rand(1500), end = rand(6) === 0 ? start - rand(300) : start + rand(500);
    const kind = rand(12);
    const head = kind === 0 ? 'Comment' : kind === 1 ? 'Dialogue:' : 'Dialogue';
    let text = '';
    const pieces = rand(7);
    for (let p = 0; p < pieces; p++) text += rand(2) === 0 ? pick(rand, assTags) : (p ? ' ' : '') + pick(rand, words);
    const layer = v4plus ? String(rand(3)) : (rand(2) ? 'Marked=0' : 'Marked=1');
    const style = rand(6) === 0 ? pick(rand, ['', '*Default', 'Missing']) : pick(rand, styleNames);
    out += `${head}: ${layer},${assTime(rand, start)},${assTime(rand, end)},${style},${rand(5) === 0 ? 'Actor' : ''},0,0,0,${rand(8) === 0 ? 'Karaoke' : ''},${text}` + eol;
  }
  if (rand(6) === 0) out += eol + '[Fonts]' + eol + 'fontname: x.ttf' + eol;
  if (rand(5) === 0) out = out.replace(/(\r\n|\n)+$/, '');
  return Buffer.from(out, 'utf8').toString('latin1');
}

const vttTags = ['<i>', '</i>', '<b>', '</b>', '<u>', '</u>', '<c.yellow>', '</c>', '<v Bob>', '</v>', '<b.loud>', '<in>', '<ruby>', '<rt>', '</rt>', '<>', '< b>', '<',
  '>', '&amp;', '&lt;', '&gt;', '&nbsp;', '&lrm;', '&rlm;', '&amp', '&unknown;', '{', '}', '{\\b1}', '\\', '\\N', '-->', '<00:00:00.500>'];

function vttTime(rand: (n: number) => number, base: number): string {
  const ms = Math.max(0, base);
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, f = ms % 1000;
  switch (rand(14)) {
    case 0: return `${h}:${m}:${s}.${f}`;
    case 1: return `${pad(m + 60 * h, 2)}:${pad(s, 2)}.${pad(f, 3)}`;
    case 2: return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(f, 3)}`;
    case 3: return `${pad(h + 100, 3)}:${pad(m, 2)}:${pad(s, 2)}.${pad(f, 3)}`;
    case 4: return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(f, 2)}`;
    case 5: return `-${pad(m, 2)}:${pad(s, 2)}.${pad(f, 3)}`;
    case 6: return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}`;
    default: return rand(2) ? `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(f, 3)}` : `${pad(m, 2)}:${pad(s, 2)}.${pad(f, 3)}`;
  }
}

/**
 * One random WebVTT file as a byte string (UTF-8 encoded text): header variants, NOTE/STYLE/REGION blocks, identifiers,
 * settings, malformed and reversed timings, inline timestamps, tags, character references and mixed line breaks.
 */
export function randomVtt(seed: number): string {
  const rand = subtitleRandom(seed);
  const eol = pick(rand, ['\n', '\n', '\r\n', '\r\n', '\r']);
  let out = rand(4) === 0 ? '﻿' : '';
  out += pick(rand, ['WEBVTT', 'WEBVTT', 'WEBVTT - title', 'WEBVTT\tx', 'WEBVTT' + eol + 'Kind: captions', 'WEBVTTX', '']);
  out += eol + eol;
  if (rand(6) === 0) out += eol;
  const count = 1 + rand(8);
  let clock = rand(3000);
  for (let i = 0; i < count; i++) {
    if (rand(8) === 0) out += pick(rand, ['NOTE hello', 'NOTE' + eol + 'two' + eol + 'lines', 'STYLE' + eol + '::cue {}', 'REGION' + eol + 'id:r', 'stray block']) + eol + eol;
    if (rand(2) === 0) out += pick(rand, [String(i + 1), 'cue-' + i, 'id with spaces', '  ', 'café', 'a-->b']) + eol;
    const start = rand(5) === 0 ? clock - rand(4000) : clock;
    const end = rand(6) === 0 ? start - rand(2000) : start + 1 + rand(5000);
    let timing = `${vttTime(rand, start)}${pick(rand, [' --> ', ' --> ', '-->', ' -->\t', ' --> '])}${vttTime(rand, end)}`;
    if (rand(3) === 0) timing += pick(rand, [' align:start', ' position:10% line:0', '\tsize:50%', '  vertical:rl ', ' ']);
    if (rand(15) === 0) timing = timing.replace('-->', '->');
    out += timing + eol;
    const lines = rand(6) === 0 ? 0 : 1 + rand(3);
    for (let l = 0; l < lines; l++) {
      let line = '';
      const pieces = 1 + rand(6);
      for (let p = 0; p < pieces; p++) {
        if (rand(8) === 0) { const t = start + rand(Math.max(1, end - start + 200)) - 100; line += `<${vttTime(rand, t)}>`; }
        else line += rand(3) === 0 ? pick(rand, vttTags) : (p ? ' ' : '') + pick(rand, words);
      }
      out += line + eol;
    }
    if (i < count - 1 || rand(2)) out += eol;
    if (rand(8) === 0) out += eol + eol;
    clock += rand(3000);
  }
  if (rand(5) === 0) out = out.replace(/(\r\n|\n|\r)+$/, '');
  return Buffer.from(out, 'utf8').toString('latin1');
}
