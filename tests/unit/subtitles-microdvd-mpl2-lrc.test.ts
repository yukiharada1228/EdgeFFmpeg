import {describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {cSscanf} from '../../packages/avutil/src/c-scan.js';
import {avScanLrcTimestamp, lrcProbeScore, lrcReadTs, microdvdProbeScore, mpl2ProbeScore, openLrc, openMicrodvd, openMpl2} from '../../packages/containers/src/subtitles/text-formats.js';
import {LrcMuxer, MicrodvdMuxer} from '../../packages/containers/src/subtitles/mux.js';
import {MicrodvdDecoder, Mpl2Decoder, TextSubtitleDecoder, microdvdEventToAss, mpl2EventToAss, textEventToAss} from '../../packages/avcodec/src/subtitles/microdvd-mpl2-text.js';
import {assSubtitleHeaderDefault} from '../../packages/avcodec/src/subtitles/ass.js';
import {lrcOutputMetadata, parseKeepAssMarkup, parseLrcPrecision, parseSubfps, SubtitleOptionError} from '../../packages/avformat/src/subtitle-text-options.js';
import {randomLrc, randomMicrodvd, randomMpl2, subtitleRandom} from '../helpers/subtitle-fuzz.js';

const bytes = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0));
const pad = (value: number | bigint, width: number) => String(value).padStart(width, '0');

// ---- Independent naive restatements: grammars written from the format descriptions, not from the ports. ----

interface NaiveEvent { start: number; end: number | null; text: string }
function wellFormedEvents(seed: number, words: readonly string[]): NaiveEvent[] {
  const rand = subtitleRandom(seed), events: NaiveEvent[] = [];
  let clock = rand(200);
  for (let i = 0; i < 1 + rand(8); i++) {
    const start = clock + rand(5), end = rand(5) === 0 ? null : start + 1 + rand(300);
    const lines = Array.from({length: 1 + rand(3)}, () => Array.from({length: 1 + rand(3)}, () => words[rand(words.length)]!).join(' '));
    events.push({start, end, text: lines.join('|')});
    clock += rand(400);
  }
  return events;
}
/** The demuxer's view of events: sorted by start (file order for ties), open ends repaired from the next start, consecutive duplicates dropped. */
function naiveQueue(events: readonly NaiveEvent[]): {pts: number; duration: number; text: string}[] {
  const sorted = events.map((event, i) => ({...event, i})).sort((a, b) => a.start - b.start || a.i - b.i);
  const out = sorted.map((event, i) => ({pts: event.start, duration: event.end === null ? (sorted[i + 1] ? sorted[i + 1]!.start - event.start : -1) : event.end - event.start, text: event.text}));
  return out.filter((event, i) => !(i && out[i - 1]!.pts === event.pts && out[i - 1]!.duration === event.duration && out[i - 1]!.text === event.text));
}
/** MicroDVD styles at the start of a line ({y:...} over i, b, u, s) opened per line and closed in reverse at the split. */
function naiveMicrodvdStyles(text: string): string {
  return text.split('|').map((line, i, all) => {
    const match = /^\{y:([a-z]*)\}/.exec(line);
    const flags = match ? 'ibus'.split('').filter(flag => match[1]!.includes(flag)) : [];
    const body = match ? line.slice(match[0].length) : line;
    return flags.map(flag => `{\\${flag}1}`).join('') + body + (i < all.length - 1 ? flags.reverse().map(flag => `{\\${flag}0}`).join('') + '\\N' : '');
  }).join('');
}
/** MPL2 markers at each line start (/ italic, \ bold, _ underline), {\r} before the break of a styled line, one leading space dropped. */
function naiveMpl2(text: string): string {
  const lines = (text.startsWith(' ') ? text.slice(1) : text).split('|');
  return lines.map((line, i) => {
    const markers = /^[/\\_]*/.exec(line)![0];
    const tags = [...markers].map(marker => (marker === '/' ? '{\\i1}' : marker === '\\' ? '{\\b1}' : '{\\u1}')).join('');
    return tags + line.slice(markers.length) + (i < lines.length - 1 ? (markers ? '{\\r}' : '') + '\\N' : '');
  }).join('');
}
/** Raw text to ASS: { as \{{}, \ followed by a word joiner, inner line feeds as \N, CR LF pairs and a final line feed dropped. */
function naiveText(text: string): string {
  const body = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  return body.replace(/[{\\\n]/g, c => (c === '{' ? '\\{{}' : c === '\\' ? '\\\xe2\x81\xa0' : '\\N'));
}
/** LRC timestamps in centiseconds and their AV_TIME_BASE value. */
const lrcStamp = (cs: number) => `[${pad(Math.floor(cs / 6000), 2)}:${pad(Math.floor(cs / 100) % 60, 2)}.${pad(cs % 100, 2)}]`;
/** The lrc muxer stamp: minutes, seconds and the fraction rounded (halves up) to `precision` digits of |pts| microseconds. */
function naiveLrcStamp(pts: bigint, precision: number): string {
  const abs = pts < 0n ? -pts : pts, scale = 10n ** BigInt(6 - precision);
  const fraction = abs % 1000000n, rounded = (2n * fraction + scale) / (2n * scale);
  return `[${pts < 0n ? '-' : ''}${pad(abs / 60000000n, 2)}:${pad((abs / 1000000n) % 60n, 2)}.${pad(rounded, precision)}]`;
}

describe('text format scanning against recorded darwin-arm64 libc sscanf and libavutil av_sscanf results', () => {
  const vectors = JSON.parse(readFileSync('tests/fixtures/subtitles/text-format-vectors.json', 'utf8')) as {formats: string[]; types: string[]; scan: [number, string, string][]};
  it('reproduces every recorded conversion count and assigned value', () => {
    expect(vectors.scan.length).toBeGreaterThan(1500);
    const sameDouble = (actual: number, recorded: string) => (recorded === 'nan' ? Number.isNaN(actual) : recorded === 'inf' ? actual === Infinity : recorded === '-inf' ? actual === -Infinity : actual === Number(recorded));
    for (const [fi, input, result] of vectors.scan) {
      const [count, ...recorded] = result.split('\t'), types = vectors.types[fi]!;
      const label = `${vectors.formats[fi]} on ${JSON.stringify(input)}`;
      if (fi === 13) {
        const scan = avScanLrcTimestamp(input);
        expect(scan.count, label).toBe(Number(count));
        if (scan.count >= 1) expect(Buffer.from(scan.prefix, 'latin1').toString('hex'), label).toBe(recorded[0]);
        if (scan.count >= 2) expect(scan.mm, label).toBe(Number(recorded[1]));
        if (scan.count >= 3) expect(sameDouble(scan.ss, recorded[2]!), `${label}: ${scan.ss} vs ${recorded[2]}`).toBe(true);
        continue;
      }
      const format = vectors.formats[fi]!.replace(/%lld/g, '%lld').replace(/%llu/g, '%llu');
      const scan = cSscanf(input, format);
      expect(scan.count, label).toBe(Number(count));
      let assigned = 0;
      for (let i = 0; i < types.length; i++) {
        const type = types[i]!;
        if (type === 'n') { if (assigned === scan.count && scan.count > 0) expect(scan.values[i], label).toBe(Number(recorded[i])); continue; }
        if (assigned >= scan.count) break;
        const value = scan.values[i]!;
        if (type === 'f') expect(sameDouble(value as number, recorded[i]!), `${label}: ${String(value)} vs ${recorded[i]}`).toBe(true);
        else if (type === 'c') expect((value as string).charCodeAt(0).toString(16).padStart(2, '0'), label).toBe(recorded[i]);
        else if (type === 'L' || type === 'U') expect(String(value), label).toBe(recorded[i]);
        else expect(value, label).toBe(Number(recorded[i]));
        assigned++;
      }
    }
  });
});

describe('microdvd demuxer, decoder and muxer', () => {
  const words = ['Hello', 'world', 'a', 'x-y', 'café', '42'];
  it('demuxes 300 well-formed files like the naive restatement, with the frame rate line or the 23.976 default', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const events = wellFormedEvents(seed, words), fps = [null, '25', '29.97', '50'][seed % 4]!;
      const text = (fps ? `{1}{1}${fps}\n` : '') + events.map(event => `{${event.start}}{${event.end ?? ''}}${event.text}\n`).join('');
      const input = openMicrodvd(bytes(text)), expected = naiveQueue(events);
      expect(input.all.map(packet => ({pts: Number(packet.pts), duration: Number(packet.duration), text: packet.data}))).toEqual(expected);
      const timeBase = fps === null ? [125n, 2997n] : fps === '25' ? [1n, 25n] : fps === '50' ? [1n, 50n] : [100n, 2997n];
      expect([input.timeBase.num, input.timeBase.den]).toEqual(timeBase);
      // Stream copy through the muxer writes the queue back as MicroDVD lines ({} for the last open end).
      const muxer = new MicrodvdMuxer();
      expect(input.all.map(packet => muxer.packet(packet)).join('')).toBe(expected.map(event => `{${event.pts}}{${event.duration < 0 ? '' : event.pts + event.duration}}${event.text}\n`).join(''));
    }
  });
  it('converts 2000 random styled lines like the naive style restatement', () => {
    const rand = subtitleRandom(77);
    for (let i = 0; i < 2000; i++) {
      const lines = Array.from({length: 1 + rand(3)}, () => (rand(2) ? `{y:${'ibus'.split('').filter(() => rand(2)).join('')}}` : '') + words[rand(words.length)]!);
      const text = lines.join('|');
      expect(microdvdEventToAss(text), text).toBe(naiveMicrodvdStyles(text));
    }
  });
  it('keeps Native edge cases: persistent tags, positions, colours, the slash marker, mid-line and unknown tags', () => {
    // Outputs recorded from the pinned reference (tests/fixtures/subtitles/styled.sub through -bitexact o.ass).
    expect(microdvdEventToAss('Hello {y:i}world|second line')).toBe('Hello {y:i}world\\Nsecond line');
    expect(microdvdEventToAss('{y:b}Bold|{c:$00FF00}green {f:Courier}font')).toBe('{\\b1}Bold{\\b0}\\N{\\c&H00FF00&}green {f:Courier}font');
    expect(microdvdEventToAss('{P:0}top|/italic slash')).toBe('{\\an8}top\\N{\\i1}italic slash');
    expect(microdvdEventToAss('{Y:u}{C:$FF0000}a|b')).toBe('{\\c&HFF0000&}{\\u1}a\\Nb');
    expect(microdvdEventToAss('{o:10,20}x')).toBe('{\\pos(10,20)}x');
    expect(microdvdEventToAss('{x:unknown}y')).toBe('{x:unknown}y');
    expect(microdvdEventToAss('{s:-3}z')).toBe('{\\fs-3}z');
    expect(microdvdEventToAss('{c:$-1}z')).toBe('{\\c&HFFFFFF&}z');
    const decoder = new MicrodvdDecoder('{y:b}{c:$0000ff}{s:20}{f:Courier New}', true);
    expect(decoder.subtitleHeader).toContain('Style: Default,Courier New,20,&Hff,&Hff,&H0,&H0,-1,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n');
    expect(new MicrodvdDecoder(null, true).subtitleHeader).toBe(assSubtitleHeaderDefault(true));
    expect(new MicrodvdDecoder('/{P:1}', false).subtitleHeader).toContain(',0,-1,0,0,100,100,0,0,1,1,0,8,10,10,10,1\n');
    expect(decoder.decode('')).toBeNull();
    expect(decoder.decode('{y:i}')).toBe('0,0,Default,,0,0,0,,{\\i1}');
  });
  it('reads header lines, BOMs, line breaks and invalid events like microdvd_read_header', () => {
    const input = openMicrodvd(bytes('\xEF\xBB\xBF{DEFAULT}{}{y:i}\r\n{0}{}29.97\r{10}{}\n\n\xEF\xBB\xBF{20}{x}a\nbad\n{30}{40}b'));
    expect(input.extradata).toBe('{y:i}');
    expect([input.timeBase.num, input.timeBase.den]).toEqual([100n, 2997n]);
    expect(input.all.map(packet => [packet.pts, packet.duration, packet.data])).toEqual([[20n, 10n, 'a'], [30n, 10n, 'b']]);
    expect(input.warnings).toEqual(['Invalid event "bad" at line 5']);
    // -subfps applies only without a frame rate line; an unreduced fraction is reduced by avpriv_set_pts_info.
    expect(openMicrodvd(bytes('{1}{2}a\n'), {num: 50, den: 2}).timeBase).toEqual({num: 1n, den: 25n});
    expect(openMicrodvd(bytes('{1}{1}25\n{1}{2}a\n'), {num: 10, den: 1}).timeBase).toEqual({num: 1n, den: 25n});
    // A NUL at a line start ends the read; lines beyond 2047 bytes are truncated.
    expect(openMicrodvd(bytes('{1}{2}a\n\0{3}{4}b\n')).all.length).toBe(1);
    expect(openMicrodvd(bytes(`{1}{2}${'x'.repeat(3000)}\n`)).all[0]!.data.length).toBe(2047 - 6);
    expect(microdvdProbeScore(bytes('{1}{2}a\n{3}{4}b\n{DEFAULT}{}c\n'))).toBe(100);
    expect(microdvdProbeScore(bytes('{1}{2}a\n\n{3}{4}b\n'))).toBe(0);
  });
});

describe('mpl2 demuxer and decoder', () => {
  const words = ['Hello', '/it', '\\b', '_u', 'x y', '{x}'];
  it('demuxes 300 well-formed files like the naive restatement', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const events = wellFormedEvents(seed * 3, words);
      const text = (seed % 3 === 0 ? '\xEF\xBB\xBF' : '') + events.map(event => `[${event.start}][${event.end ?? ''}]${event.text}${seed % 2 ? '\r\n' : '\n'}`).join('');
      const input = openMpl2(bytes(text));
      expect(input.all.map(packet => ({pts: Number(packet.pts), duration: Number(packet.duration), text: packet.data}))).toEqual(naiveQueue(events));
      expect(input.timeBase).toEqual({num: 1n, den: 10n});
    }
  });
  it('converts 2000 random lines like the naive marker restatement', () => {
    const rand = subtitleRandom(91), markers = ['', '', '/', '\\', '_', '/\\', '_/\\'];
    for (let i = 0; i < 2000; i++) {
      const text = (rand(4) ? '' : ' ') + Array.from({length: 1 + rand(3)}, () => markers[rand(markers.length)]! + ['a', 'b c', 'x'][rand(3)]).join('|');
      expect(mpl2EventToAss(text), text).toBe(naiveMpl2(text));
    }
    expect(new Mpl2Decoder(true).decode(' ')).toBe('0,0,Default,,0,0,0,,');
    expect(mpl2ProbeScore(bytes('[1][2]a\n[3][4]b\nc'))).toBe(100);
    // mpl2_probe needs data after its second line.
    expect(mpl2ProbeScore(bytes('[1][2]a\n[3][4]b\n'))).toBe(0);
  });
});

describe('lrc demuxer, text decoder and lrc muxer', () => {
  it('demuxes 300 well-formed files like the naive restatement (metadata names, offsets, several stamps per line)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = subtitleRandom(seed * 11), offset = [0, 250, -1500][seed % 3]!;
      let text = `[ti:Title ${seed}]\n[ar:Artist]\n` + (offset ? `[offset:${offset}]\n` : '');
      const expected: {pts: number; text: string}[] = [];
      let clock = rand(1000);
      for (let i = 0; i < 1 + rand(8); i++) {
        const stamps = [clock, ...(rand(3) === 0 ? [clock + 1 + rand(500)] : [])], lyric = ['la', 'la la', 'x', ''][rand(4)]!;
        text += stamps.map(lrcStamp).join('') + lyric + '\n';
        for (const cs of stamps) expected.push({pts: cs * 10000 - offset, text: lyric + '\n'});
        clock += 1 + rand(900);
      }
      const input = openLrc(bytes(text));
      const sorted = expected.sort((a, b) => a.pts - b.pts);
      expect(input.all.map(packet => ({pts: Number(packet.pts), text: packet.data}))).toEqual(sorted.map(event => ({pts: event.pts, text: event.text})));
      expect(input.all.map(packet => Number(packet.duration))).toEqual(sorted.map((event, i) => (sorted[i + 1] ? sorted[i + 1]!.pts - event.pts : -1)));
      expect(input.metadata).toEqual([['title', `Title ${seed}`], ['artist', 'Artist']]);
    }
  });
  it('formats 3000 muxer timestamps like the naive rounding, including the round-up past the last digit', () => {
    const rand = subtitleRandom(5);
    for (let i = 0; i < 3000; i++) {
      const pts = BigInt(rand(2) ? rand(1 << 30) : -rand(1 << 30)) * BigInt(1 + rand(50)), precision = 1 + rand(6);
      expect(new LrcMuxer(precision).packet({data: 'x', pts}), `${pts}`).toBe(naiveLrcStamp(pts, precision) + 'x\n');
    }
    expect(new LrcMuxer().packet({data: 'a\n', pts: 999500n})).toBe('[00:00.100]a\n');
    expect(new LrcMuxer().packet({data: '\r\nfirst\r\n\nthird\n\n', pts: 0n})).toBe('[00:00.00]first\n[00:00.00]\n[00:00.00]third\n');
    expect(new LrcMuxer().packet({data: '', pts: 0n})).toBe('[00:00.00]\n');
  });
  it('escapes 2000 random raw texts like the naive restatement, and keeps ASS markup on request', () => {
    const rand = subtitleRandom(13), pieces = ['a', ' ', '{', '}', '\\', '\\N', '\n', '\r\n', 'é', 'x'];
    for (let i = 0; i < 2000; i++) {
      const text = Array.from({length: 1 + rand(8)}, () => pieces[rand(pieces.length)]!).join('');
      expect(textEventToAss(text, false), JSON.stringify(text)).toBe(naiveText(text));
    }
    expect(textEventToAss('a {\\i1}b\n', true)).toBe('a {\\i1}b');
    expect(textEventToAss('x\0y', false)).toBe('x');
    expect(new TextSubtitleDecoder(false, true).decode('\0')).toBeNull();
  });
  it('reads timestamps, headers and offsets like lrcdec.c', () => {
    expect(lrcReadTs('[00:01.00]x')).toEqual({length: 10, start: 1000000n});
    expect(lrcReadTs('[-00:01.50]x')).toEqual({length: 11, start: -1500000n});
    expect(lrcReadTs('[00:60.5]x')).toBeNull();
    expect(lrcReadTs('[00:1e1]x')).toEqual({length: 8, start: 10000000n});
    expect(lrcReadTs('[00:inf]x')).toBeNull();
    expect(lrcReadTs(' [00:01]')).toBeNull();
    const input = openLrc(bytes('[TI:a]\n[ti:b]\n[offset:x]\n[offset:100]\n[title:c]\n[00:01.00]y'));
    expect(input.metadata).toEqual([['title', 'b'], ['offset', 'x'], ['title', 'c']]);
    expect(input.all.map(packet => [packet.pts, packet.data])).toEqual([[999900n, 'y\0']]);
    expect(lrcProbeScore(bytes('\n[00:01.00]a'))).toBe(50);
    expect(lrcProbeScore(bytes('[offset:1]'))).toBe(40);
    expect(lrcProbeScore(bytes('[by:x]'))).toBe(40);
    expect(lrcProbeScore(bytes('[bye:x]'))).toBe(5);
    expect(lrcProbeScore(bytes('x'))).toBe(0);
  });
  it('builds the output metadata like copy_meta, of_add_metadata, init_muxer and lrc_write_header', () => {
    const input: [string, string][] = [['title', 'T'], ['artist', 'A'], ['album', 'B'], ['creator', 'C']];
    const report: string[] = [];
    expect(lrcOutputMetadata({input, inputMetadata: true, recordingTime: false, globalMetadata: ['title=New', 'foo=bar'], bitexact: false}, m => report.push(m)))
      .toEqual([['by', 'C'], ['ar', 'A'], ['al', 'B'], ['ti', 'New'], ['foo', 'bar'], ['re', 'Lavf63.1.102'], ['ve', '63.1.102']]);
    expect(lrcOutputMetadata({input: [['duration', '1'], ['encoder', 'x'], ['encoder-a', '1'], ['encoder-b', '2']], inputMetadata: true, recordingTime: true, globalMetadata: [], bitexact: true}, m => report.push(m))).toEqual([['encoder-a', '1']]);
    expect(report).toEqual([]);
  });
  it('parses subfps, keep_ass_markup and precision like libavutil/opt.c', () => {
    expect(parseSubfps('30000/1001')).toEqual({num: 30000, den: 1001});
    expect(parseSubfps('25')).toEqual({num: 25, den: 1});
    expect(parseSubfps('23.976')).toEqual({num: 2997, den: 125});
    expect(() => parseSubfps('-1')).toThrow(SubtitleOptionError);
    expect(() => parseSubfps('2*5')).toThrow(/expressions/);
    expect(parseKeepAssMarkup('YES')).toBe(true);
    expect(parseKeepAssMarkup('0')).toBe(false);
    expect(() => parseKeepAssMarkup('auto')).toThrow(/as boolean/);
    expect(parseLrcPrecision('6')).toBe(6);
    expect(() => parseLrcPrecision('7')).toThrow(/out of range \[1 - 6\]/);
  });
  it('generates stable hostile corpora', () => {
    expect(randomMicrodvd(1)).toBe(randomMicrodvd(1));
    expect(randomMpl2(2)).toBe(randomMpl2(2));
    expect(randomLrc(3)).toBe(randomLrc(3));
    for (let seed = 1; seed <= 200; seed++) {
      expect(() => openMicrodvd(bytes(randomMicrodvd(seed)))).not.toThrow();
      expect(() => openMpl2(bytes(randomMpl2(seed)))).not.toThrow();
      expect(() => openLrc(bytes(randomLrc(seed)))).not.toThrow();
    }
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
  it('converts MicroDVD, MPL2 and LRC through the backend and refuses unported shapes before any output', async () => {
    const fs = memoryFs({'/a.sub': '{1}{1}25\n{25}{50}{y:i}Hi|there\n{60}{70}z\n', '/b.txt': '[10][20]/x\n[30][40]y\n[50][]z\n', '/c.lrc': '[ti:T]\n[00:01.00]a\n[00:02.00]b\n', '/low.lrc': '[x]\n[00:01.00]a\n'});
    const ffmpeg = new FFmpeg({filesystem: fs, backend: createMediaBackend(), budget});
    const first = await ffmpeg.exec(['-i', '/a.sub', '/o1.srt']);
    expect(first.exitCode, JSON.stringify(first.diagnostics)).toBe(0);
    expect(text(fs.written.get('/o1.srt'))).toBe('1\n00:00:01,000 --> 00:00:02,000\n<i>Hi</i>\nthere\n\n2\n00:00:02,400 --> 00:00:02,800\nz\n\n');
    expect((await ffmpeg.exec(['-i', '/a.sub', '-c:s', 'copy', '/o2.sub'])).exitCode).toBe(0);
    expect(text(fs.written.get('/o2.sub'))).toBe('{25}{50}{y:i}Hi|there\n{60}{70}z\n');
    expect((await ffmpeg.exec(['-i', '/b.txt', '/o3.srt'])).exitCode).toBe(0);
    expect(text(fs.written.get('/o3.srt'))).toBe('1\n00:00:01,000 --> 00:00:02,000\n<i>x</i>\n\n2\n00:00:03,000 --> 00:00:04,000\ny\n\n3\n00:00:05,000 --> 1193:02:52,196\nz\n\n');
    expect((await ffmpeg.exec(['-i', '/c.lrc', '-c', 'copy', '-bitexact', '/o4.lrc'])).exitCode).toBe(0);
    expect(text(fs.written.get('/o4.lrc'))).toBe('[ti:T]\n\n[00:01.00]a\n[00:02.00]b\n');
    const low = await ffmpeg.exec(['-i', '/low.lrc', '/o5.srt']);
    expect(low.exitCode).toBe(1);
    expect(low.diagnostics.at(-1)?.message).toMatch(/declare -f lrc/);
    const precision = await ffmpeg.exec(['-i', '/a.sub', '-precision', '3', '/o6.srt']);
    expect(precision.exitCode).toBe(1);
    expect(fs.written.has('/o5.srt') || fs.written.has('/o6.srt')).toBe(false);
  });
  it('reports MicroDVD, MPL2 and LRC streams and format tags in ffprobe', async () => {
    const fs = memoryFs({'/a.sub': '{1}{1}25\n{DEFAULT}{}{s:9}\n{25}{50}x\n', '/c.lrc': '[ti:T]\n[00:01.00]a\n'});
    const sub = await new FFprobe({filesystem: fs}).exec(['-v', 'error', '-show_streams', '-show_format', '/a.sub']);
    const out = Buffer.from(sub.stdout).toString('latin1');
    expect(out).toContain('codec_name=microdvd\n');
    expect(out).toContain('time_base=1/25\n');
    expect(out).toContain('extradata_size=5\n');
    expect(out).toContain('format_name=microdvd\n');
    const lrc = Buffer.from((await new FFprobe({filesystem: fs}).exec(['-v', 'error', '-show_format', '/c.lrc'])).stdout).toString('latin1');
    expect(lrc).toContain('probe_score=40\nTAG:title=T\n');
  });
});
