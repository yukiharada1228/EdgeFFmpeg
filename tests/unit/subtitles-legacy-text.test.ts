import {describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {cSscanf} from '../../packages/avutil/src/c-scan.js';
import {avScanMpsubValue, jacosubShift, mpsubParseLine, openAqtitle, openJacosub, openMpsub, openPjs, openRealtext, openSami, openStl, openSubviewer, openSubviewer1, openVplayer,
  probeTextSubtitleWindow, smilAttr, SubtitleReadHeaderError, ttyProbeScore} from '../../packages/containers/src/subtitles/legacy-text-formats.js';
import {JacosubMuxer} from '../../packages/containers/src/subtitles/mux.js';
import {JacosubDecoder, LinebreakTextDecoder, RealtextDecoder, SamiDecoder, SubviewerDecoder, jacosubEventToAss, realtextEventToAss, subviewerEventToAss} from '../../packages/avcodec/src/subtitles/legacy-text.js';
import {SubtitleCodecError} from '../../packages/avcodec/src/subtitles/codecs.js';
import {SubtitleConversionRefusal, htmlMarkupToAss, htmlMarkupToAssBounded} from '../../packages/avcodec/src/subtitles/html.js';
import {subtitleRandom} from '../helpers/subtitle-fuzz.js';
import {LEGACY_GENERATORS} from '../helpers/legacy-subtitle-fuzz.js';

const bytes = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0));
const pad = (value: number, width: number) => String(value).padStart(width, '0');
const WORDS = ['Hello', 'world', 'a', 'Z', '42', 'caf\xc3\xa9', 'x-y', 'end.'];

// ---- Independent naive restatements: grammars written from the format descriptions, not from the ports. ----

interface NaiveEvent { start: number; end: number | null; lines: string[] }
/** Events with strictly increasing starts (no ties: subviewer events all share pos 0, so ties follow the libc qsort). */
function increasingEvents(seed: number, unit: number): NaiveEvent[] {
  const rand = subtitleRandom(seed), events: NaiveEvent[] = [];
  let clock = 1 + rand(50);
  for (let i = 0; i < 1 + rand(8); i++) {
    const end = rand(5) === 0 ? null : clock + 1 + rand(300);
    events.push({start: clock * unit, end: end === null ? null : end * unit, lines: Array.from({length: 1 + rand(3)}, () => Array.from({length: 1 + rand(3)}, () => WORDS[rand(WORDS.length)]!).join(' '))});
    clock += 1 + rand(400);
  }
  return events;
}
/** The queue of in-order events: open ends take the next start, the last one keeps -1. */
const naiveQueue = (events: readonly NaiveEvent[], text: (event: NaiveEvent) => string) =>
  events.map((event, i) => ({pts: BigInt(event.start), duration: BigInt(event.end === null ? (events[i + 1] ? events[i + 1]!.start - event.start : -1) : event.end - event.start), data: text(event)}));
const queueOf = (input: {readonly all: readonly {readonly pts: bigint; readonly duration: bigint; readonly data: string}[]}) => input.all.map(({pts, duration, data}) => ({pts, duration, data}));
const hms = (seconds: number) => `${pad(Math.floor(seconds / 3600), 2)}:${pad(Math.floor(seconds / 60) % 60, 2)}:${pad(seconds % 60, 2)}`;

/** SubViewer [br] and inner line feeds as \N, CR and final line feeds dropped. */
const naiveSubviewer = (text: string) => text.replace(/\r/g, '').replace(/\n$/, '').replace(/\[br\]|\n/g, '\\N');
/** RealText tags dropped (<br>, <br/> as \N), blank runs as one space, leading blanks dropped. */
function naiveRealtext(text: string): string {
  let out = '', space = true;
  for (const part of text.split(/(<[^>]*>)/)) {
    if (part.startsWith('<')) { if (/^<br\/?>$/i.test(part)) out += '\\N'; continue; }
    for (const c of part) { if (/\s/.test(c)) { if (!space) out += ' '; space = true; } else { out += c; space = false; } }
  }
  return out;
}
/** JACOsub codes over plain words (no directives): ~ hard space, \I..\u styles, \N reset, \n break. */
const JSS: Record<string, string> = {'\\I': '{\\i1}', '\\i': '{\\i0}', '\\B': '{\\b1}', '\\b': '{\\b0}', '\\U': '{\\u1}', '\\u': '{\\u0}', '\\N': '{\\r}', '\\n': '\\N', '~': '{\\h}', '\\~': '~'};
const naiveJacosub = (text: string) => text.replace(/\\~|\\[IiBbUuNn]|~/g, code => JSS[code]!);

describe('legacy format scanning against recorded darwin-arm64 libc sscanf and libavutil av_sscanf results', () => {
  const vectors = JSON.parse(readFileSync('tests/fixtures/subtitles/legacy-format-vectors.json', 'utf8')) as {formats: string[]; types: string[]; scan: [number, string, string][]};
  it('reproduces every recorded conversion count and assigned value', () => {
    expect(vectors.scan.length).toBeGreaterThan(2500);
    const last = vectors.formats.length - 1;
    for (const [fi, input, result] of vectors.scan) {
      const [count, ...recorded] = result.split('\t'), types = vectors.types[fi]!;
      const label = `${vectors.formats[fi]} on ${JSON.stringify(input)}`;
      if (fi === last) {
        const scan = avScanMpsubValue(input);
        expect(scan.n, label).toBe(Number(count));
        if (scan.n >= 1) { expect(String(scan.intval), label).toBe(recorded[0]); expect(scan.p1, label).toBe(Number(recorded[1])); }
        if (scan.n === 2) { expect(String(scan.fracval), label).toBe(recorded[2]); expect(scan.p2, label).toBe(Number(recorded[3])); }
        continue;
      }
      const scan = cSscanf(input, vectors.formats[fi]!);
      expect(scan.count, label).toBe(Number(count));
      for (let i = 0; i < types.length; i++) {
        const t = types[i]!, value = scan.values[i];
        const expected = recorded[i]!;
        if (value === undefined) { expect(expected, `${label} slot ${i} unassigned`).toBe(t === 'c' ? 'ff' : t === 'u' ? '4294967295' : '-1'); continue; }
        if (t === 'c') expect((value as string).charCodeAt(0).toString(16).padStart(2, '0'), label).toBe(expected);
        else if (t === 'L') expect(String(value), label).toBe(expected);
        else if (t === 'u') expect(String((value as number) >>> 0), label).toBe(expected);
        else expect(String((value as number) | 0), label).toBe(expected);
      }
    }
  });
});

describe('probe scores (av_probe_input_format3 over the text subtitle probes)', () => {
  const probe = (text: string) => probeTextSubtitleWindow(bytes(text));
  it('scores each format and breaks ties to no format', () => {
    expect(probe('<SAMI>\n<BODY>')).toEqual({format: 'sami', score: 100});
    expect(probe('\xef\xbb\xbf<SAMI>')).toEqual({format: 'sami', score: 100});
    expect(probe('00:00:01.00,00:00:02.00\nx')).toEqual({format: 'subviewer', score: 50});
    expect(probe('[INFORMATION]\n')).toEqual({format: 'subviewer', score: 33});
    expect(probe('x\n******** START SCRIPT ********\n')).toEqual({format: 'subviewer1', score: 50});
    expect(probe('0:00:01.50:Hello')).toEqual({format: 'vplayer', score: 100});
    expect(probe('0:00:01,bad')).toBeNull();
    expect(probe('<WINDOW duration=5>')).toEqual({format: 'realtext', score: 50});
    expect(probe('#T 100\n\n@1 @2 x')).toEqual({format: 'jacosub', score: 51});
    expect(probe('@2 @1 x')).toBeNull();
    expect(probe('$x\n// c\n00:00:01:00 , 00:00:02:00 , x')).toEqual({format: 'stl', score: 100});
    expect(probe('10,25,"x"\n')).toEqual({format: 'pjs', score: 100});
    expect(probe('10,25,"x\n"')).toBeNull();
    expect(probe('TITLE=x\nFORMAT=TIME\n')).toEqual({format: 'mpsub', score: 50});
    expect(probe('FORMAT=25\n')).toEqual({format: 'mpsub', score: 16});
    expect(probe('-->> 25\n')).toEqual({format: 'aqtitle', score: 50});
    // A JACOsub timed line is also a VPlayer line: vplayer's 100 wins.
    expect(probe('0:00:01.00 0:00:02.00 text\n')).toEqual({format: 'vplayer', score: 100});
    // Against the older formats: an SRT cue, a MicroDVD line and a WebVTT header keep their AVPROBE_SCORE_MAX.
    expect(probe('1\n00:00:01,000 --> 00:00:02,000\nx\n')).toEqual({format: 'srt', score: 100});
    expect(probe('{1}{2}a\n{3}{4}b\n{5}{6}c\n')).toEqual({format: 'microdvd', score: 100});
    expect(probe('WEBVTT\n\n00:01.000 --> 00:02.000\nx\n')).toEqual({format: 'webvtt', score: 100});
    // A tie at the best score leaves no demuxer (subviewer1's marker and an aqtitle marker, both 50).
    expect(probe('-->> 1\n******** START SCRIPT ********\n')).toEqual({format: null, score: 50});
    expect(probe('plain text\n')).toBeNull();
  });
  it('scores tty_probe by the file name and lets it beat jacosub, subviewer1 and the 50-point probes', () => {
    // Naive restatement of tty.c read_probe: the printable share of 99 when the first 8 and over 400 bytes are
    // ESC/LF/CR/0x20-0x7e and the extension is a tty one.
    const naive = (data: string, name: string): number => {
      const ok = [...data].map(c => c === '\x1b' || c === '\n' || c === '\r' || (c >= ' ' && c <= '~'));
      if (!data.length || !ok.slice(0, 8).every(Boolean) || ok.length < 8) return 0;
      const cnt = ok.filter(Boolean).length;
      return cnt > 400 && /\.(ans|art|asc|diz|ice|nfo|txt|vt)$/i.test(name) ? Math.floor(cnt * 99 / data.length) : 0;
    };
    const rand = subtitleRandom(4242);
    for (let i = 0; i < 300; i++) {
      const length = rand(900);
      const data = Array.from({length}, () => (rand(40) === 0 ? String.fromCharCode(rand(256)) : String.fromCharCode(32 + rand(95)))).join('');
      for (const name of ['a.txt', 'b.TXT', 'c.nfo', 'd.srt', 'txt', 'e.vt']) expect(ttyProbeScore(bytes(data), name), `${name} ${i}`).toBe(naive(data, name));
    }
    const jaco = Array.from({length: 30}, (_, i) => `@${i * 10} @${i * 10 + 5} line number ${i} here\n`).join('');
    expect(probeTextSubtitleWindow(bytes(jaco))).toEqual({format: 'jacosub', score: 51});
    expect(probeTextSubtitleWindow(bytes(jaco), 'jaco.jss')).toEqual({format: 'jacosub', score: 51});
    expect(probeTextSubtitleWindow(bytes(jaco), '/dir/jaco.txt')).toEqual({format: 'tty', score: 99});
    const sv1 = 'x\n******** START SCRIPT ********\n' + '[00:00:01]\nsome text\n'.repeat(30);
    expect(probeTextSubtitleWindow(bytes(sv1), 'sv1.txt')).toEqual({format: 'tty', score: 99});
    // Short files stay with the subtitle probes, and vplayer's 100 beats tty's 99.
    expect(probeTextSubtitleWindow(bytes('@1 @2 x\n'), 'short.txt')).toEqual({format: 'jacosub', score: 51});
    expect(probeTextSubtitleWindow(bytes('0:00:01.00:x\n'.repeat(50)), 'vp.txt')).toEqual({format: 'vplayer', score: 100});
  });
  it('generates corpora whose files the own probe attributes to their format or to nothing', () => {
    for (const {format, generate} of LEGACY_GENERATORS) {
      let own = 0;
      for (let seed = 1; seed <= 100; seed++) {
        const probed = probeTextSubtitleWindow(bytes(generate(seed)));
        if (probed?.format === format) own++;
      }
      expect(own, format).toBeGreaterThan(format === 'mpsub' ? 30 : 50);
    }
  });
});

describe('demuxers against naive restatements', () => {
  it('demuxes 300 well-formed SubViewer files', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const events = increasingEvents(seed, 10);
      const ts = (ms: number) => `${hms(Math.floor(ms / 1000))}.${pad(Math.floor((ms % 1000) / 10), 2)}`;
      const file = events.map(e => `${ts(e.start)},${ts(e.end ?? e.start)}\n${e.lines.join('\n')}\n\n`).join('');
      const expected = events.map(e => ({pts: BigInt(e.start), duration: BigInt((e.end ?? e.start) - e.start), data: e.lines.join('\n')}));
      expect(queueOf(openSubviewer(bytes(file))), file).toEqual(expected);
    }
  });
  it('demuxes 300 well-formed VPlayer, STL, PJS and SubViewer 1 files', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const events = increasingEvents(seed, 1);
      const cs = (v: number) => `${Math.floor(v / 360000)}:${pad(Math.floor(v / 6000) % 60, 2)}:${pad(Math.floor(v / 100) % 60, 2)}.${pad(v % 100, 2)}`;
      expect(queueOf(openVplayer(bytes(events.map(e => `${cs(e.start)}:${e.lines.join('|')}\n`).join(''))))).toEqual(naiveQueue(events.map(e => ({...e, end: null})), e => e.lines.join('|')));
      const stl = (v: number) => `${pad(Math.floor(v / 360000), 2)}:${pad(Math.floor(v / 6000) % 60, 2)}:${pad(Math.floor(v / 100) % 60, 2)}:${pad(v % 100, 2)}`;
      const timed = events.map(e => ({...e, end: e.end ?? e.start}));
      expect(queueOf(openStl(bytes(timed.map(e => `${stl(e.start)} , ${stl(e.end)} , ${e.lines.join('|')}\n`).join(''))))).toEqual(naiveQueue(timed, e => e.lines.join('|')));
      expect(queueOf(openPjs(bytes(timed.map(e => `${e.start},${e.end},"${e.lines.join('|')}"\n`).join(''))))).toEqual(naiveQueue(timed, e => e.lines.join('|')));
      // SubViewer 1: one second units, a text line after each stamp (its line feed becomes a NUL in the packet).
      const secs = events.map((e, i) => ({...e, start: i * 7 + 1, end: null, lines: [e.lines.join('|')]}));
      const v1 = '******** START SCRIPT ********\n' + secs.map(e => `[${hms(e.start)}]\n${e.lines[0]}\n`).join('');
      expect(queueOf(openSubviewer1(bytes(v1)))).toEqual(naiveQueue(secs, e => e.lines[0]! + '\0'));
    }
  });
  it('demuxes 300 well-formed AQTitle, SAMI, RealText and JACOsub files', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const events = increasingEvents(seed, 1).map(e => ({...e, end: null}));
      const aqt = events.map(e => `-->> ${e.start}\n${e.lines.join('\n')}\n`).join('');
      expect(queueOf(openAqtitle(bytes(aqt)))).toEqual(naiveQueue(events, e => e.lines.join('\n')));
      const sami = '<SAMI><BODY>\n' + events.map(e => `<SYNC Start=${e.start}><P>${e.lines.join(' ')}\n`).join('');
      expect(queueOf(openSami(bytes(sami)))).toEqual(naiveQueue(events, e => `<SYNC Start=${e.start}><P>${e.lines.join(' ')}\n`));
      const timed = increasingEvents(seed + 1000, 1).map(e => ({...e, end: e.end ?? e.start + 1}));
      const rt = '<window duration="7">' + timed.map(e => `<time begin="${Math.floor(e.start / 100)}.${pad(e.start % 100, 2)}" end="${e.end}"/>${e.lines[0]}`).join('');
      // begin "s.cc" reads seconds and centiseconds, end an integer number of seconds (kept when after begin, else the 7 s default).
      expect(queueOf(openRealtext(bytes(rt)))).toEqual(timed.map(e => ({pts: BigInt(e.start), duration: BigInt(e.end * 100 > e.start ? e.end * 100 - e.start : 700), data: `<time begin="${Math.floor(e.start / 100)}.${pad(e.start % 100, 2)}" end="${e.end}"/>${e.lines[0]}`})));
      // JACOsub @frames with TIMERES 100 and a 1.5 s shift (150 ticks): centiseconds.
      const jss = '#TIMERES 100\n#SHIFT 1.50\n' + timed.map(e => `@${e.start} @${e.end} ${e.lines[0]}\n`).join('');
      expect(queueOf(openJacosub(bytes(jss)))).toEqual(timed.map(e => ({pts: BigInt(e.start + 150), duration: BigInt(e.end - e.start), data: `@${e.start} @${e.end} ${e.lines[0]}\n`})));
    }
  });
  it('demuxes MPSub in time and frame units with the common factor time base', () => {
    const time = openMpsub(bytes('FORMAT=TIME\n\n1 2.5\nHello\nworld\n\n0.5 1\nSecond\n\n'));
    expect(time.timeBase).toEqual({num: 1n, den: 2n});
    expect(queueOf(time)).toEqual([{pts: 2n, duration: 5n, data: 'Hello\nworld'}, {pts: 6n, duration: 2n, data: 'Second'}]);
    const frames = openMpsub(bytes('FORMAT=25\n\n25 50\nx\n\n10 25\ny\n'));
    expect(frames.timeBase).toEqual({num: 1n, den: 5n});
    expect(queueOf(frames)).toEqual([{pts: 5n, duration: 10n, data: 'x'}, {pts: 17n, duration: 5n, data: 'y'}]);
    expect(mpsubParseLine('0.5 1')).toEqual([-5000000n, 10000000n]);
    expect(mpsubParseLine('2.123456789 0')).toEqual([21234567n, 0n]);
    expect(mpsubParseLine('x 1')).toBeNull();
    expect(() => openMpsub(bytes('FORMAT=TIME\n\n922337203685 1\nx\n\n'))).toThrow(SubtitleReadHeaderError);
  });
});

describe('demuxer edge cases as upstream reads them', () => {
  it('reads SAMI heads, attributes and failures', () => {
    const sami = openSami(bytes('<SAMI><HEAD>h</HEAD><BODY>\n<SYNC Start=5>a<SYNC start="3" >b</BODY><SYNC Start=9>c'));
    expect(sami.extradata).toBe('<SAMI><HEAD>h</HEAD><BODY>\n');
    expect(queueOf(sami)).toEqual([{pts: 3n, duration: 2n, data: '<SYNC start="3" >b'}, {pts: 5n, duration: -1n, data: '<SYNC Start=5>a'}]);
    expect(smilAttr('<SYNC  Class="a b" Start=7>', 'start')).toBe(25);
    expect(smilAttr('<SYNC Start="7">', 'Start')).toBe(13);
    expect(smilAttr('<SYNC>', 'Start')).toBe(-1);
    expect(() => openSami(bytes('<SAMI><SYNC Start=4611686018427387903>x'))).toThrow(SubtitleReadHeaderError);
    expect(openSami(bytes('<SAMI><SYNC Start=4611686018427387902>x')).all[0]!.pts).toBe(4611686018427387902n);
  });
  it('reads SubViewer metadata, fractions and the invalid-data case', () => {
    const sub = openSubviewer(bytes('\xef\xbb\xbf[INFORMATION]\n[TITLE]T\n[Title]U\n[AUTHOR]  A]b\n[END INFORMATION]\n[SUBTITLE]\n00:00:01.5,00:00:02.123\nx\n00:00:03.1234,00:00:04.00\ny\n'));
    expect(sub.metadata).toEqual([['title', 'U'], ['author', 'A']]);
    expect(sub.extradata).toBe('[INFORMATION]\n[TITLE]T\n[Title]U\n[AUTHOR]  A]b\n[END INFORMATION]\n');
    expect(queueOf(sub)).toEqual([{pts: 1500n, duration: 623n, data: 'x\n00:00:03.1234,00:00:04.00\ny'}]);
    expect(sub.all[0]!.pos).toBe(0n);
    expect(() => openSubviewer(bytes('text\n00:00:01.00,00:00:02.00\nx\n'))).toThrow(SubtitleReadHeaderError);
  });
  it('reads SubViewer 1 delays, VPlayer separators, RealText windows and JACOsub shifts', () => {
    const v1 = openSubviewer1(bytes('[00:00:01]\na\n[DELAY]\n3\n[00:00:02]\n\n[00:00:04]\nb'));
    expect(queueOf(v1)).toEqual([{pts: 1n, duration: 4n, data: 'a\0'}, {pts: 7n, duration: -1n, data: 'b'}]);
    expect(queueOf(openVplayer(bytes('0:00:01.5=a\n0:00:02 b\n0:00:03,c\n')))).toEqual([{pts: 105n, duration: 95n, data: 'a'}, {pts: 200n, duration: -1n, data: 'b'}]);
    const rt = openRealtext(bytes('<window duration="2:00">\n<time begin="1"/>a'));
    expect(rt.extradata).toBe('<window duration="2:00">\0');
    expect(queueOf(rt)).toEqual([{pts: 0n, duration: 0n, data: '\n'}, {pts: 100n, duration: 12000n, data: '<time begin="1"/>a'}]);
    expect(() => openRealtext(bytes('<window><window>'))).toThrow(SubtitleReadHeaderError);
    expect(jacosubShift(30n, '1.5')).toBe(35);
    expect(jacosubShift(100n, '-0:01')).toBe(-1);
    expect(jacosubShift(100n, '7')).toBe(0);
    expect(jacosubShift(100n, '1:2:3.4')).toBe(372304);
    const jss = openJacosub(bytes('#T 10\n#S 1\n#S 2.0\n0:00:01.5 0:00:02.0 a \\\n  b\n  @1 @5 c\n'));
    expect(jss.extradata).toBe('#T 10\n#S 1\n#S 2.0\n');
    expect(queueOf(jss)).toEqual([{pts: 0n, duration: 0n, data: '  @1 @5 c\n'}, {pts: 150n, duration: 50n, data: '0:00:01.5 0:00:02.0 a \\\n  b\n'}]);
    // ff_get_line keeps 511 bytes of a line, so only many directive lines pass the 4095-byte header bound.
    expect(() => openJacosub(bytes(Array.from({length: 9}, () => '#S 1 '.padEnd(500, 'x') + '\n').join('')))).toThrow(SubtitleReadHeaderError);
    expect(openJacosub(bytes(Array.from({length: 8}, () => '#S 1 '.padEnd(500, 'x') + '\n').join(''))).extradata!.length).toBe(8 * 501);
  });
  it('orders SubViewer events with equal times like the libc qsort (every pos is 0)', () => {
    const sub = openSubviewer(bytes(Array.from({length: 12}, (_, i) => `00:00:0${i % 3}.00,00:00:09.00\ntie ${i}\n\n`).join('')));
    // Recorded from the reference (tests/fixtures/subtitles/legacy-ties.sub through ffprobe -show_packets).
    expect(sub.all.map(packet => packet.data)).toEqual(['tie 0', 'tie 3', 'tie 6', 'tie 9', 'tie 10', 'tie 1', 'tie 7', 'tie 4', 'tie 11', 'tie 5', 'tie 8', 'tie 2']);
  });
  it('reads AQTitle subfps and refuses its unreproduced untimed duration', () => {
    const aqt = openAqtitle(bytes('-->> 30\nx\n'), {num: 30000, den: 1001});
    expect(aqt.timeBase).toEqual({num: 1001n, den: 30000n});
    expect(() => openAqtitle(bytes('x\n'), {num: 0, den: 1})).toThrow(/invalid time base/);
    expect(() => openAqtitle(bytes('early\n-->> -5\nx\n'))).toThrow(/before the first marker/);
    expect(openAqtitle(bytes('early\n-->> 5\nx\n')).all[0]!.pts).toBe(-(1n << 63n));
  });
  it('moves pts in the relative range (above INT64_MAX - 2^49) down by RELATIVE_TS_BASE on read, keeping the raw queue for seeking', () => {
    const RELATIVE_TS_BASE = (1n << 63n) - 1n - (1n << 48n), edge = RELATIVE_TS_BASE - (1n << 48n);
    const pjs = openPjs(bytes(`1000,2000,"a"\n${edge},${edge},"edge"\n${edge + 1n},${edge + 1n},"in"\n9223372036854775807,9223372036854775807,"max"\n`));
    expect(pjs.all.map(p => [p.pts, p.relative ?? false])).toEqual([[1000n, false], [edge, false], [edge + 1n - RELATIVE_TS_BASE, true], [1n << 48n, true]]);
    const aqt = openAqtitle(bytes('-->> 9223372036854775000\nbig\n-->> 9223372036854775807\n'));
    expect(aqt.all[0]!.pts).toBe(281474976709849n);
    expect(aqt.all[0]!.duration).toBe(807n);
  });
});

describe('decoders against naive restatements', () => {
  it('converts 2000 random SubViewer, RealText, JACOsub and linebreak texts', () => {
    const rand = subtitleRandom(4242);
    const pieces = ['Hello', ' ', '  ', '\t', 'a', '[br]', '\n', '<br>', '<BR/>', '<b>', '</i>', 'x y', '|', '~', '\\I', '\\i', '\\B', '\\b', '\\U', '\\u', '\\N', '\\n', '\\~'];
    for (let i = 0; i < 2000; i++) {
      const text = Array.from({length: 1 + rand(8)}, () => pieces[rand(pieces.length)]!).join('');
      const plain = text.replace(/[<>\\~]/g, '');
      expect(subviewerEventToAss(plain + '\n'), JSON.stringify(plain)).toBe(naiveSubviewer(plain + '\n'));
      const rtText = text.replace(/[\\~[\]|]/g, '');
      expect(realtextEventToAss(rtText), JSON.stringify(rtText)).toBe(naiveRealtext(rtText));
      // A leading non-letter keeps the text out of the directive word.
      const jssText = '1 ' + text.replace(/[<>[\]\n]/g, '');
      expect(jacosubEventToAss(jssText), JSON.stringify(jssText)).toBe(naiveJacosub(jssText));
      const lb = text.replace(/[\\{\n\r]/g, '');
      expect(new LinebreakTextDecoder().decode(lb), JSON.stringify(lb)).toBe(lb.length ? `0,0,Default,,0,0,0,,${lb.replace(/\|/g, '\\N')}` : null);
    }
  });
  it('keeps Native edge cases of the sami decoder: speakers, paragraphs, <BR>, &nbsp; failures, refusals', () => {
    const sami = new SamiDecoder(true);
    expect(sami.decode('<SYNC Start=1><P Class=A ID=Source>Bob<P>hi  <i>there</i><br>x')).toBe('0,0,Default,,0,0,0,,{\\i1}Bob{\\i0}\\Nhi {\\i1}there{\\i0}\\Nx');
    expect(sami.decode('<SYNC><P>again')).toBe('1,0,Default,,0,0,0,,{\\i1}Bob{\\i0}\\Nagain');
    expect(() => sami.decode('<SYNC><P> &nbsp;')).toThrow(SubtitleCodecError);
    expect(sami.decode('<SYNC><PRE>p</PRE><P>a<P>b')).toBe('2,0,Default,,0,0,0,,{\\i1}Bob{\\i0}\\Na\\Nb');
    // A Source paragraph that fails still clears the kept speaker.
    expect(() => sami.decode('<SYNC><P ID="Source">&nbsp;')).toThrow(SubtitleCodecError);
    expect(sami.decode('<SYNC><P>z')).toBe('3,0,Default,,0,0,0,,z');
    expect(new SamiDecoder().decode('<SYNC Start=1>no paragraph')).toBe('0,0,Default,,0,0,0,,');
    // ff_htmlmarkup_to_ass fails with AVERROR(ENOMEM) when its 2048-byte buffer ends incomplete, checked before the
    // trailing \N strip: also when the stripped text would fit. The packet is dropped (readorder not advanced).
    const big = new SamiDecoder();
    expect(() => big.decode(`<P>${'<i>x</i>'.repeat(300)}`)).toThrow(SubtitleCodecError);
    expect(() => big.decode(`<P>${'a'.repeat(1400)}${'<i>x</i>'.repeat(40)}${'<br>'.repeat(140)}`)).toThrow(/Cannot allocate memory/);
    expect(big.decode('<P>next')).toBe('0,0,Default,,0,0,0,,next');
    // The bound (checked against the reference): 2047 converted bytes pass, 2048 fail.
    expect(new SamiDecoder().decode(`<P>${'a'.repeat(2036)}<i>x</i>`)).toBe(`0,0,Default,,0,0,0,,${'a'.repeat(2036)}{\\i1}x{\\i0}`);
    expect(() => new SamiDecoder().decode(`<P>${'a'.repeat(2037)}<i>x</i>`)).toThrow(SubtitleCodecError);
  });
  it('bounds ff_htmlmarkup_to_ass like an AVBPrint: incomplete before the strip, no trailing-space trim once incomplete', () => {
    // Naive restatement: the unbounded conversion plus the stripped \N pairs and trimmed spaces tell the pre-strip length.
    for (const [text, size] of [['ab<br><br>', 6], ['ab<br><br>', 7], ['abc  \nx', 6], ['x', 2], ['', 1]] as const) {
      const unbounded = htmlMarkupToAss(text, '');
      const bounded = htmlMarkupToAssBounded(text, size);
      expect(bounded === null || bounded === unbounded, text).toBe(true);
    }
    expect(htmlMarkupToAssBounded('ab<br><br>', 6)).toBeNull();
    expect(htmlMarkupToAssBounded('ab<br><br>', 7)).toBe('ab');
    expect(htmlMarkupToAssBounded('a'.repeat(10), 10)).toBeNull();
    expect(htmlMarkupToAssBounded('a'.repeat(9), 10)).toBe('a'.repeat(9));
  });
  it('keeps Native edge cases of the jacosub decoder: directives, continuations, skipped codes and the 511-byte buffer', () => {
    const jss = new JacosubDecoder();
    expect(jss.decode('0:00:01.00 0:00:02.00 VTJL top~text')).toBe('0,0,Default,,0,0,0,,{\\an7}top{\\h}text');
    // Only the first word holds directives: JL is text here.
    expect(new JacosubDecoder().decode('0:00:01.00 0:00:02.00 VT JL x')).toBe('0,0,Default,,0,0,0,,{\\an8}JL x');
    expect(jss.decode('@1 @2 vm x \\\n  y\n')).toBe('1,0,Default,,0,0,0,,{\\an5}x y');
    expect(jss.decode('@1 @2 plain')).toBe('2,0,Default,,0,0,0,,');
    expect(jss.decode('@1 @2 1 \\Cxa\\Fyb')).toBe('3,0,Default,,0,0,0,,1 ab');
    expect(jss.decode('@1')).toBeNull();
    expect(jss.decode('@1 @2 1 ' + 'y'.repeat(600))!.length).toBe('4,0,Default,,0,0,0,,'.length + 511);
    expect(() => jss.decode('@1 @2 1 \\T')).toThrow(SubtitleConversionRefusal);
    expect(new SubviewerDecoder().decode('a[br]b\r\n')).toBe('0,0,Default,,0,0,0,,a\\Nb');
    expect(new RealtextDecoder().decode('<time begin="1"/>  a <b>b</b><br/>c <x')).toBe('0,0,Default,,0,0,0,,a b\\Nc ');
  });
  it('writes jacosub streams as their extradata and raw packets', () => {
    const muxer = new JacosubMuxer();
    expect(muxer.header('#T 100\n') + muxer.packet({data: '@1 @2 x\n'})).toBe('#T 100\n@1 @2 x\n');
    expect(JacosubMuxer.checkCodec('jacosub')).toBeNull();
    expect(JacosubMuxer.checkCodec('text')).toBe('jacosub muxer supports only codec jacosub for type subtitle');
  });
});

describe('route', () => {
  function memoryFs(files: Record<string, string>): VirtualFileSystem & {written: Map<string, Uint8Array>} {
    const written = new Map<string, Uint8Array>();
    return {
      written,
      async openRead(path: string) {
        const data = written.get(path) ?? (files[path] !== undefined ? bytes(files[path]!) : undefined);
        if (data === undefined) throw Object.assign(new Error('missing'), {code: 'ENOENT'});
        return {size: BigInt(data.length), async readAt(offset: bigint, length: number) { return data.slice(Number(offset), Number(offset) + length); }};
      },
      async openWrite(path: string) { const chunks: Uint8Array[] = []; return {async write(c: Uint8Array) { chunks.push(c.slice()); }, async commit() { written.set(path, Buffer.concat(chunks)); }, async abort() {}}; },
      async outputExists(path: string) { return path in files || written.has(path); },
    };
  }
  const budget = {maxResidentBytes: 1 << 24, maxBufferBytes: 1 << 16, maxPendingPackets: 64, maxCpuTimeMs: 60000};
  const text = (data: Uint8Array | undefined) => (data ? String.fromCharCode(...data) : null);
  it('converts the legacy formats through the backend, copies JACOsub and fails or refuses like the plan says', async () => {
    const fs = memoryFs({
      '/a.smi': '<SAMI><BODY>\n<SYNC Start=1000><P>Hi <b>there</b>\n<SYNC Start=2000><P>&nbsp;\n<SYNC Start=3000><P>bye\n',
      '/b.jss': '#T 100\n@100 @200 1 \\Iy\\i\n', '/c.aqt': '-->> 25\nA\nB\n-->> 50\n\n', '/d.sub': 'x\n00:00:01.00,00:00:02.00\ny\n', '/e.smi': '<SAMI><SYNC Start=1><P>&nbsp;\n',
    });
    const ffmpeg = new FFmpeg({filesystem: fs, backend: createMediaBackend(), budget});
    const first = await ffmpeg.exec(['-i', '/a.smi', '/o1.srt']);
    expect(first.exitCode, JSON.stringify(first.diagnostics)).toBe(0);
    expect(text(fs.written.get('/o1.srt'))).toBe('1\n00:00:01,000 --> 00:00:02,000\nHi <b>there</b>\n\n2\n00:00:03,000 --> 1193:02:50,295\nbye\n\n');
    expect(first.diagnostics.map(d => d.message)).toContain('Error decoding subtitles: Operation not permitted');
    expect((await ffmpeg.exec(['-i', '/b.jss', '-c:s', 'copy', '/o2.jss'])).exitCode).toBe(0);
    expect(text(fs.written.get('/o2.jss'))).toBe('#T 100\n@100 @200 1 \\Iy\\i\n');
    expect((await ffmpeg.exec(['-i', '/b.jss', '/o3.srt'])).exitCode).toBe(0);
    expect(text(fs.written.get('/o3.srt'))).toBe('1\n00:00:01,000 --> 00:00:02,000\n1 <i>y</i>\n\n');
    expect((await ffmpeg.exec(['-i', '/c.aqt', '/o4.srt'])).exitCode).toBe(0);
    expect(text(fs.written.get('/o4.srt'))).toBe('1\n00:00:01,000 --> 00:00:02,000\nA\nB\n\n');
    const invalid = await ffmpeg.exec(['-f', 'subviewer', '-i', '/d.sub', '/o5.srt']);
    expect([invalid.exitCode, invalid.diagnostics.at(-1)?.message]).toEqual([183, 'Error opening input files: Invalid data found when processing input']);
    const rate = await ffmpeg.exec(['-i', '/e.smi', '/o6.srt']);
    expect([rate.exitCode, rate.diagnostics.at(-1)?.message]).toEqual([69, 'Decode error rate 1 exceeds maximum 0.666667']);
    expect(text(fs.written.get('/o6.srt'))).toBe('');
    const mkv = await ffmpeg.exec(['-i', '/b.jss', '-c', 'copy', '/o7.mkv']);
    expect([mkv.exitCode, mkv.diagnostics.at(-1)?.message]).toEqual([178, 'Could not write header (incorrect codec parameters ?): Function not implemented']);
    const mkvText = await ffmpeg.exec(['-i', '/c.aqt', '-c', 'copy', '/o8.mkv']);
    expect(mkvText.exitCode).toBe(1);
    expect(fs.written.has('/o5.srt') || fs.written.has('/o7.mkv') || fs.written.has('/o8.mkv')).toBe(false);
  });
  it('reports the legacy streams, extradata and format tags in ffprobe', async () => {
    const fs = memoryFs({'/a.sub': '[INFORMATION]\n[TITLE]T\n[END INFORMATION]\n00:00:01.00,00:00:02.00\nx\n', '/b.rt': '<window duration="3">\n<time begin="1"/>x\n', '/c.sub': 'FORMAT=TIME\n1 2\nx\n'});
    const sub = Buffer.from((await new FFprobe({filesystem: fs}).exec(['-v', 'error', '-show_streams', '-show_format', '/a.sub'])).stdout).toString('latin1');
    expect(sub).toContain('codec_name=subviewer\n');
    expect(sub).toContain('extradata_size=41\n');
    expect(sub).toContain('probe_score=33\nTAG:title=T\n');
    const rt = Buffer.from((await new FFprobe({filesystem: fs}).exec(['-v', 'error', '-show_streams', '/b.rt'])).stdout).toString('latin1');
    expect(rt).toContain('codec_name=realtext\n');
    expect(rt).toContain('time_base=1/100\n');
    expect(rt).toContain('extradata_size=22\n');
    const mp = Buffer.from((await new FFprobe({filesystem: fs}).exec(['-v', 'error', '-show_streams', '-show_format', '/c.sub'])).stdout).toString('latin1');
    expect(mp).toContain('codec_name=text\n');
    expect(mp).toContain('time_base=1/1\n');
    expect(mp).toContain('format_name=mpsub\n');
  });
});
