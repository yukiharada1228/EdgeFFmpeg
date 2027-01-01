import {describe, expect, it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {openWebvtt, webvttProbeScore} from '../../packages/containers/src/subtitles/demux.js';
import {AssMuxer, SrtMuxer, WebvttMuxer, webvttTime} from '../../packages/containers/src/subtitles/mux.js';
import {WebvttDecoder, WebvttEncoder, parseWebvttTimestamp, webvttEventToAss} from '../../packages/avcodec/src/subtitles/webvtt.js';
import {AssDecoder, AssEncoder, SrtEncoder, SubripDecoder} from '../../packages/avcodec/src/subtitles/codecs.js';
import {assSubtitleHeaderDefault} from '../../packages/avcodec/src/subtitles/ass.js';
import {randomVtt, subtitleRandom} from '../helpers/subtitle-fuzz.js';

const bytes = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0));

// ---- Independent naive restatements: simple grammars written from the WebVTT description, not from the port. ----

interface NaiveCue { id: string | null; start: number; end: number; settings: string | null; lines: string[] }
const pad = (value: number, width: number) => String(value).padStart(width, '0');
/** The muxer's [HH:]MM:SS.mmm for non-negative milliseconds. */
const naiveVttTime = (ms: number) => (ms >= 3600000 ? `${pad(Math.floor(ms / 3600000), 2)}:` : '') + `${pad(Math.floor(ms / 60000) % 60, 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}.${pad(ms % 1000, 3)}`;
/** Well-formed WebVTT: a header, blocks separated by one blank line, optional id line, "start --> end[ settings]", text lines. */
function naiveVtt(cues: readonly NaiveCue[], style: 'long' | 'short'): string {
  const time = (ms: number) => style === 'long' ? `${pad(Math.floor(ms / 3600000), 2)}:${pad(Math.floor(ms / 60000) % 60, 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}.${pad(ms % 1000, 3)}` : `${pad(Math.floor(ms / 60000), 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}.${pad(ms % 1000, 3)}`;
  return 'WEBVTT\n\nNOTE generated\n\n' + cues.map(cue => `${cue.id !== null ? cue.id + '\n' : ''}${time(cue.start)} --> ${time(cue.end)}${cue.settings ? ' ' + cue.settings : ''}\n${cue.lines.join('\n')}\n`).join('\n');
}
function wellFormedCues(seed: number): NaiveCue[] {
  const rand = subtitleRandom(seed);
  const words = ['Hello', 'world', 'a', 'bc', 'x-y', 'ok.', '&amp;', '&lt;', '{x}', 'back\\slash'];
  const cues: NaiveCue[] = [];
  let clock = rand(2000);
  for (let i = 0; i < 1 + rand(6); i++) {
    const start = clock, end = clock + 1 + rand(4000);
    const lines: string[] = [];
    for (let l = 0; l < 1 + rand(3); l++) {
      const parts: string[] = [];
      for (let p = 0; p < 1 + rand(4); p++) {
        const word = words[rand(words.length)]!, tag = 'ibu'[rand(3)]!;
        parts.push(rand(3) === 0 ? `<${tag}>${word}</${tag}>` : rand(8) === 0 ? `<c.x>${word}</c>` : word);
      }
      lines.push(parts.join(' '));
    }
    cues.push({id: rand(2) ? `cue ${i}` : null, start, end, settings: rand(2) ? ['align:start', 'line:0 position:20%', 'size:50%'][rand(3)]! : null, lines});
    clock = end + rand(500);
  }
  return cues;
}
/** WebVTT cue text to ASS as the format description says: b/i/u overrides, other tags dropped, escapes and references. */
function naiveToAss(lines: readonly string[]): string {
  return lines.map(line => line
    .replace(/\\/g, '\\\xe2\x81\xa0').replace(/\{/g, '\\{{}')
    .replace(/<(\/?)([ibu])>/g, (_, close: string, tag: string) => `\x01${tag}${close ? 0 : 1}\x02`).replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&amp;/g, '&')
    .replace(/\x01/g, '{\\').replace(/\x02/g, '}')).join('\\N');
}
/** ASS back to WebVTT tags (default style): {\x1}/{\x0} to <x>/</x>, \N to a line break, unclosed tags closed at the end. */
function naiveAssToVtt(ass: string): string {
  const open: string[] = [];
  let out = ass.replace(/\{\\([ibu])([01])\}/g, (_, tag: string, on: string) => {
    if (on === '1') { open.push(tag); return `<${tag}>`; }
    const at = open.lastIndexOf(tag);
    if (at < 0) return '';
    const closed = open.splice(at).reverse().map(t => `</${t}>`).join('');
    return closed;
  }).replace(/\\N/g, '\n');
  out += open.reverse().map(t => `</${t}>`).join('');
  return out;
}

describe('webvtt ports against naive restatements', () => {
  it('demuxes well-formed WebVTT like the naive grammar and copies it back byte for byte (300 files, both timestamp spellings)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const cues = wellFormedCues(seed), text = naiveVtt(cues, seed % 2 ? 'long' : 'short');
      const input = openWebvtt(bytes(text));
      expect(input.codec).toBe('webvtt');
      expect(input.timeBase).toEqual({num: 1n, den: 1000n});
      expect(input.all.map(p => [Number(p.pts), Number(p.duration), p.identifier ?? null, p.settings ?? null, p.data]), String(seed))
        .toEqual(cues.map(c => [c.start, c.end - c.start, c.id, c.settings, c.lines.join('\n')]));
      const muxer = new WebvttMuxer();
      const copy = muxer.header() + input.all.map(p => muxer.packet(p)).join('');
      const expected = 'WEBVTT\n' + cues.map(c => `\n${c.id !== null ? c.id + '\n' : ''}${naiveVttTime(c.start)} --> ${naiveVttTime(c.end)}${c.settings ? ' ' + c.settings : ''}\n${c.lines.join('\n')}\n`).join('');
      expect(copy, String(seed)).toBe(expected);
    }
  });

  it('decodes to ASS like the naive tag conversion and re-encodes to WebVTT tags (300 files)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const cues = wellFormedCues(seed + 1000), input = openWebvtt(bytes(naiveVtt(cues, 'long')));
      const decoder = new WebvttDecoder(true), encoder = new AssEncoder(decoder.subtitleHeader), vttEncoder = new WebvttEncoder(decoder.subtitleHeader);
      input.all.forEach((p, i) => {
        const rect = decoder.decode(p.data, p.pts, p.pts + p.duration)!;
        expect(rect, `${seed}/${i}`).toBe(`${i},0,Default,,0,0,0,,${naiveToAss(cues[i]!.lines)}`);
        expect(encoder.encode([rect])).toBe(rect);
        const text = naiveToAss(cues[i]!.lines);
        expect(vttEncoder.encode([rect]), `${seed}/${i}`).toBe(naiveAssToVtt(text));
      });
    }
  });

  it('formats muxer timestamps like C int64 division and %02/%03 printf, hours only when positive, negatives included', () => {
    const rand = subtitleRandom(91);
    const cPad = (v: number, w: number) => (v < 0 ? '-' + String(-v).padStart(w - 1, '0') : String(v).padStart(w, '0'));
    for (let i = 0; i < 3000; i++) {
      const ms = rand(4) === 0 ? -rand(10000000) : rand(4) === 0 ? rand(2000000000) * 7 : rand(4000000);
      const sec0 = Math.trunc(ms / 1000), msRest = ms - 1000 * sec0, min0 = Math.trunc(sec0 / 60), sec = sec0 - 60 * min0, hour = Math.trunc(min0 / 60), min = min0 - 60 * hour;
      const expected = (hour > 0 ? cPad(hour, 2) + ':' : '') + `${cPad(min, 2)}:${cPad(sec, 2)}.${cPad(msRest, 3)}`;
      expect(webvttTime(BigInt(ms)), String(ms)).toBe(expected);
    }
    expect(webvttTime(1000n * 3600n * 1000000n)).toBe('1000000:00:00.000');
  });

  it('splits cues at inline timestamps into {\\kf} segments like a naive centisecond restatement', () => {
    const rand = subtitleRandom(4242);
    for (let i = 0; i < 2000; i++) {
      const start = rand(100000), end = start + 1 + rand(5000);
      const marks: number[] = [];
      let text = '', expected = '', last = -1, startCs = 0, segment = '';
      for (let k = 0; k < rand(5); k++) {
        const word = `w${k}`;
        text += word; segment += word;
        const ts = start - 50 + rand(end - start + 100);
        text += `<${naiveVttTime(ts)}>`;
        // A timestamp counts only strictly inside the cue and after the previous accepted one.
        if (ts > start && ts < end && (last < 0 || ts > last)) {
          const endCs = Math.trunc((ts - start + 5) / 10);
          expected += (endCs - startCs > 0 ? `{\\kf${endCs - startCs}}` : '') + segment;
          segment = ''; startCs = endCs; last = ts; marks.push(ts);
        }
      }
      text += 'tail'; segment += 'tail';
      const finalCs = last < 0 ? 0 : Math.trunc((end - start + 5) / 10) - startCs;
      expected += (finalCs > 0 ? `{\\kf${finalCs}}` : '') + segment;
      expect(webvttEventToAss(text, BigInt(start), BigInt(end)), `${text} ${start} ${end}`).toBe(expected);
    }
  });
});

describe('webvtt demuxer, codec and muxer edge cases', () => {
  it('probes the WEBVTT signature after an optional BOM like webvtt_probe', () => {
    for (const [head, score] of [['WEBVTT', 100], ['WEBVTT\n', 100], ['WEBVTT\r\n', 100], ['WEBVTT - x', 100], ['WEBVTT\tx', 100], ['\xef\xbb\xbfWEBVTT\n', 100], ['WEBVTTX', 0],
      ['webvtt\n', 0], [' WEBVTT\n', 0], ['\xef\xbb\xbf\xef\xbb\xbfWEBVTT', 0], ['WEBVT', 0], ['', 0]] as const) expect(webvttProbeScore(bytes(head)), JSON.stringify(head)).toBe(score);
  });

  it('reads chunks like ff_subtitles_read_text_chunk: CRLF, lone CR, leading breaks, NUL and the end of the file', () => {
    const cues = (text: string) => openWebvtt(bytes(text)).all.map(p => [Number(p.pts), Number(p.duration), p.data, p.identifier ?? null, p.settings ?? null, Number(p.pos)]);
    expect(cues('WEBVTT\r\n\r\n\r\nid\r\n00:01.000 --> 00:02.000 a:b\r\nx\r\ny\r\n\r\n')).toEqual([[1000, 1000, 'x\r\ny', 'id', 'a:b', 53]]);
    // Two lone CRs count as one line break (the first CR adds nothing), so the header chunk swallows the first cue.
    expect(cues('\n\nWEBVTT\r\r00:01.000 --> 00:02.000\rx\r\r00:03.000 --> 00:04.000\ry')).toEqual([[3000, 1000, 'y', null, null, 62]]);
    // A NUL ends the chunk; the rest ("cd") starts a block whose timing does not parse, which ends the header read.
    expect(cues('WEBVTT\n\n00:01.000 --> 00:02.000\nab\0cd\n\n00:03.000 --> 00:04.000\nz\n')).toEqual([[1000, 1000, 'ab', null, null, 35]]);
    // The BOM is not skipped by the reader but matched by the header check; header-like blocks are skipped anywhere.
    expect(cues('\xef\xbb\xbfWEBVTT\n\nSTYLEX\n\nREGIONS\n\nNOTE\n\nNOTED 00:01.000 --> 00:02.000\nq\n\n00:05.000 --> 00:06.000\nr\n').map(c => c[2])).toEqual(['r']);
    // Without a header, a BOM before the timing line makes read_ts fail, which ends the read with no cue.
    expect(cues('\xef\xbb\xbf00:01.000 --> 00:02.000\nx\n')).toEqual([]);
  });

  it('parses timings like read_ts: %u fields, fractions as integers, signs, a lone arrow search and settings', () => {
    const one = (timing: string) => { const p = openWebvtt(bytes(`WEBVTT\n\n${timing}\ntext\n`)).all[0]; return p ? [Number(p.pts), Number(p.duration), p.settings ?? null, p.identifier ?? null] : null; };
    expect(one('00:01.5 --> 00:02.25')).toEqual([1005, 1020, null, null]);
    expect(one('1:2:3.4 --> 1:2:3.40')).toEqual([3723004, 36, null, null]);
    expect(one('00:01.000-->00:02.000')).toEqual([1000, 1000, null, null]);
    expect(one('00:01.000 -->\t \t00:02.000 \t a:b c:d')).toEqual([1000, 1000, 'a:b c:d', null]);
    expect(one('00:01.000 --> 00:02.000x  y')).toEqual([1000, 1000, 'y', null]);
    // %u reads "-00" as 0, so the long form fails at '.' and the short form applies.
    expect(one('-00:01.000 --> 00:02.000')).toEqual([1000, 1000, null, null]);
    expect(one('4294967295:00.000 --> 00:00.000')).toEqual([-60000, 60000, null, null]);
    expect(one('00:02.000 --> 00:01.000')).toEqual([2000, -1000, null, null]);
    expect(one('00:01,000 --> 00:02.000')).toBeNull();
    expect(one('00:01.000 -> 00:02.000')).toBeNull();
    expect(one('00:01.000 --> x')).toBeNull();
    // A first line without "-->" is the identifier, even when the arrow comes later in the text.
    expect(one('ident\n00:01.000 --> 00:02.000')).toEqual([1000, 1000, null, 'ident']);
  });

  it('repairs negative durations from the next cue, drops consecutive duplicates (side data ignored) and seeks like the queue', () => {
    const input = openWebvtt(bytes('WEBVTT\n\n00:03.000 --> 00:02.000\nneg\n\na\n00:05.000 --> 00:06.000\nd\n\nb\n00:05.000 --> 00:06.000 x:y\nd\n\n00:01.000 --> 00:09.000\nlong\n'));
    expect(input.warnings).toEqual(['Dropping 1 duplicated subtitle events']);
    expect(input.all.map(p => [Number(p.pts), Number(p.duration), p.identifier ?? null])).toEqual([[1000, 8000, null], [3000, 2000, null], [5000, 1000, 'a']]);
    expect(input.seek(5500000n)).toBe(true);
    expect(input.packets().map(p => p.data)).toEqual(['long', 'neg', 'd']);
  });

  it('parses inline timestamps like parse_webvtt_timestamp (widths, the 59 limits, -1 on failure)', () => {
    expect(parseWebvttTimestamp('00:00:01.500')).toBe(1500n);
    expect(parseWebvttTimestamp('01:02.003')).toBe(62003n);
    expect(parseWebvttTimestamp('123:00:00.000')).toBe(442800000n);
    expect(parseWebvttTimestamp('00:60:00.000')).toBe(-1n);
    expect(parseWebvttTimestamp('00:60.000')).toBe(-1n);
    expect(parseWebvttTimestamp('00:00:01.5')).toBe(1005n);
    expect(parseWebvttTimestamp('000:01.000')).toBe(-1n);
    expect(parseWebvttTimestamp('x')).toBe(-1n);
  });

  it('converts cue text like webvtt_event_to_ass: escapes, references, tag prefixes, CR, trailing line feeds and an open <', () => {
    const ass = (text: string) => webvttEventToAss(text, 0n, 0n);
    expect(ass('a{b}c\\d')).toBe('a\\{{}b}c\\\xe2\x81\xa0d');
    expect(ass('&gt;&lt;&lrm;&rlm;&amp;&nbsp;&amp')).toBe('><\xe2\x80\x8e\xe2\x80\x8f&\\h&amp');
    expect(ass('<in>x</iz> <bold>y</b.x> <uu>z</u>')).toBe('{\\i1}x{\\i0} {\\b1}y{\\b0} {\\u1}z{\\u0}');
    expect(ass('<v Bob>hi</v> <c.a.b>c</c> <>e')).toBe('hi c e');
    // A final line feed (nothing after it) is kept as a byte, not \N.
    expect(ass('one\r\ntwo\n\nthree\n')).toBe('one\\Ntwo\\N\\Nthree\n');
    expect(ass('before <never closed')).toBe('before ');
    expect(ass('<i><b>x</b></i>')).toBe('{\\i1}{\\b1}x{\\b0}{\\i0}');
    // A NUL ends the C string.
    expect(ass('ab\0cd')).toBe('ab');
  });

  it('keeps the decoder readorder, the default header (bitexact) and empty packets like webvtt_decode_frame', () => {
    const decoder = new WebvttDecoder();
    expect(decoder.subtitleHeader).toBe(assSubtitleHeaderDefault(false));
    expect(new WebvttDecoder(true).subtitleHeader).toBe(assSubtitleHeaderDefault(true));
    expect(decoder.decode('', 0n, 0n)).toBeNull();
    expect(decoder.decode('a', 0n, 0n)).toBe('0,0,Default,,0,0,0,,a');
    expect(decoder.decode('b', 0n, 0n)).toBe('1,0,Default,,0,0,0,,b');
    decoder.flush();
    expect(decoder.decode('c', 0n, 0n)).toBe('0,0,Default,,0,0,0,,c');
  });

  it('encodes ASS like webvtt_encode_frame: style b/i/u, no strikethrough, colours/fonts ignored, \\r resets, the tag stack', () => {
    const header = '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Underline, Alignment\n'
      + 'Style: Default,Arial,16,&H00FFFFFF,0,0,0,2\nStyle: Loud,Times,30,&H000000FF,-1,1,1,8\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
    const encoder = new WebvttEncoder(header);
    expect(encoder.encode(['0,0,Loud,,0,0,0,,text'])).toBe('<b><i><u>text</u></i></b>');
    expect(encoder.encode(['0,0,Default,,0,0,0,,{\\s1}s{\\s0} {\\c&HFF&}c {\\fnX}f {\\fs9}z {\\an8}a {\\pos(1,2)}p'])).toBe('s c f z a p');
    // Closing <i> also closes the <b> above it; the later {\b0} finds nothing to close.
    expect(encoder.encode(['0,0,Default,,0,0,0,,{\\i1}a{\\b1}b{\\i0}c{\\b0}d'])).toBe('<i>a<b>b</b></i>cd');
    expect(encoder.encode(['0,0,Default,,0,0,0,,{\\b1}x{\\rLoud}y\\Nz\\nw'])).toBe('<b>x</b><b><i><u>y\nz\nw</u></i></b>');
    expect(encoder.encode(['0,0,Default,,0,0,0,,'])).toBe('');
    // Two rects in one AVSubtitle are concatenated.
    expect(encoder.encode(['0,0,Default,,0,0,0,,a', '1,0,Loud,,0,0,0,,b'])).toBe('a<b><i><u>b</u></i></b>');
    // 65 nested openings overflow the 64-entry stack.
    const deep = new WebvttEncoder(header);
    expect(deep.encode(['0,0,Default,,0,0,0,,' + '{\\i1}'.repeat(65) + 'x']).endsWith('x' + '</i>'.repeat(64))).toBe(true);
    expect(deep.errors).toEqual(['tag stack overflow']);
  });

  it('converts between WebVTT, SRT and ASS through the shared ASS dialogue', () => {
    const vtt = openWebvtt(bytes('WEBVTT\n\nid\n00:01.000 --> 00:02.500 line:0\n<b>bold</b> &amp;\n<i>two</i>\n'));
    const rect = new WebvttDecoder(true).decode(vtt.all[0]!.data, 1000n, 2500n)!;
    expect(new SrtMuxer().packet({data: new SrtEncoder('subrip', assSubtitleHeaderDefault(true)).encode([rect]), pts: 1000n, duration: 1500n, position: null}))
      .toBe('1\n00:00:01,000 --> 00:00:02,500\n<b>bold</b> &\n<i>two</i>\n\n');
    const ass = new AssMuxer();
    expect(ass.header(assSubtitleHeaderDefault(true)) + ass.packet({data: rect, pts: 100n, duration: 150n, position: null}) + ass.trailer())
      .toBe(assSubtitleHeaderDefault(true) + 'Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,{\\b1}bold{\\b0} &\\N{\\i1}two{\\i0}\n');
    const srtRect = new SubripDecoder(true).decode('<u>under</u> <font color="red">red</font>', null)!;
    expect(new WebvttEncoder(assSubtitleHeaderDefault(true)).encode([srtRect])).toBe('<u>under</u> red');
    const assRect = new AssDecoder('[Script Info]\n').decode('0,0,Default,,0,0,0,,{\\b1}x')!;
    expect(new WebvttEncoder('[Script Info]\n').encode([assRect])).toBe('<b>x</b>');
  });

  it('demuxes the generated corpus without throwing and keeps every payload free of NUL bytes', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const input = openWebvtt(bytes(randomVtt(seed * 6271)));
      for (const p of input.all) { expect(p.data.includes('\0')).toBe(false); expect(p.pts).toBeTypeOf('bigint'); }
    }
  });
});

/** A minimal in-memory VFS for the route: outputs are recorded when opened and stored on commit. */
function memoryFs(files: Record<string, string>): VirtualFileSystem & {writes: string[]} {
  const writes: string[] = [];
  return {
    writes,
    async openRead(path: string) {
      const data = files[path];
      if (data === undefined) throw Object.assign(new Error('missing'), {code: 'ENOENT'});
      const b = bytes(data);
      return {size: BigInt(b.length), async readAt(offset: bigint, length: number) { return b.slice(Number(offset), Number(offset) + length); }};
    },
    async openWrite(path: string) { writes.push(path); const chunks: Uint8Array[] = []; return {async write(c: Uint8Array) { chunks.push(c); }, async commit() { files[path] = Buffer.concat(chunks).toString('latin1'); }, async abort() {}}; },
    async outputExists(path: string) { return path in files; },
  };
}

describe('webvtt route planning and ffprobe fields', () => {
  const vtt = 'WEBVTT\n\nid\n00:01.000 --> 00:02.000 align:start\n<b>x</b>\n\n00:03.000 --> 00:04.000\ny\n';
  const run = async (args: string[], files: Record<string, string> = {'/a.vtt': vtt, '/plain.vtt': 'text\n'}) => {
    const fs = memoryFs(files);
    const result = await new FFmpeg({filesystem: fs, backend: createMediaBackend(), budget: {maxResidentBytes: 1 << 24, maxBufferBytes: 1 << 16, maxPendingPackets: 8, maxCpuTimeMs: 10000}}).exec(['-y', ...args]);
    return {...result, writes: fs.writes, files};
  };
  it('refuses Matroska/WebM outputs, unknown encoders, undetected inputs and demuxer options before any output', async () => {
    for (const [args, pattern] of [
      [['-i', '/a.vtt', '/o.mkv'], /Matroska/], [['-i', '/a.vtt', '-c', 'copy', '/o.webm'], /WebM output requires -bitexact/], [['-i', '/a.vtt', '-c:s', 'mov_text', '/o.mkv'], /Matroska/],
      [['-i', '/plain.vtt', '/o.vtt'], /Cannot attribute/], [['-f', 'webvtt', '-kind', 'captions', '-i', '/a.vtt', '/o.vtt'], /kind/], [['-i', '/a.vtt', '/o.webvtt'], /\.vtt/],
      [['-i', '/a.vtt', '-i', '/a.vtt', '/o.vtt'], /one input and one output/],
    ] as const) {
      const result = await run([...args]);
      expect(result.exitCode, args.join(' ')).toBe(1);
      expect(result.diagnostics.at(-1)?.message, args.join(' ')).toMatch(pattern);
      expect(result.writes, args.join(' ')).toEqual([]);
    }
  });

  it('copies, re-encodes and converts WebVTT through the backend, with Native header failures and no output', async () => {
    const copy = await run(['-i', '/a.vtt', '-c', 'copy', '/o.vtt']);
    expect(copy.exitCode).toBe(0);
    expect(copy.files['/o.vtt']).toBe('WEBVTT\n\nid\n00:01.000 --> 00:02.000 align:start\n<b>x</b>\n\n00:03.000 --> 00:04.000\ny\n');
    const encoded = await run(['-ss', '2', '-i', '/a.vtt', '/o.vtt']);
    // Input -ss 2 seeks to the cue still on screen at 1 s; ts_offset -2 s and avoid_negative_ts shift it back to zero.
    expect(encoded.files['/o.vtt']).toBe('WEBVTT\n\n00:00.000 --> 00:01.000\n<b>x</b>\n\n00:02.000 --> 00:03.000\ny\n');
    const srt = await run(['-i', '/a.vtt', '/o.srt']);
    expect(srt.files['/o.srt']).toBe('1\n00:00:01,000 --> 00:00:02,000\n<b>x</b>\n\n2\n00:00:03,000 --> 00:00:04,000\ny\n\n');
    const crc = await run(['-i', '/a.vtt', '-map', '0', '-c', 'copy', '-f', 'framecrc', '/o.crc']);
    expect(crc.files['/o.crc']).toContain(', S=2, WebVTT ID,        2, ');
    const failed = await run(['-i', '/a.vtt', '-c', 'copy', '/o.srt']);
    expect(failed.exitCode).toBe(234);
    expect(failed.diagnostics.map(d => d.message)).toContain('Unsupported subtitles codec: webvtt');
    expect(failed.files['/o.srt']).toBeUndefined();
  });

  it('reports WebVTT streams and side data in ffprobe', async () => {
    const {createNodeFileSystem} = await import('@edge-ffmpeg/runtime-node');
    const {mkdtempSync, writeFileSync, rmSync} = await import('node:fs');
    const {tmpdir} = await import('node:os');
    const {join} = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'edgeffmpeg-vtt-unit-'));
    try {
      writeFileSync(join(root, 'a.vtt'), 'WEBVTT\n\nid\n00:01.000 --> 00:02.000 align:start\nx\n');
      const filesystem = await createNodeFileSystem({root, maxReadBytes: 65536, maxWriteBytes: 65536});
      const result = await new FFprobe({filesystem}).exec(['-v', 'error', '-show_streams', '-show_packets', '-of', 'default=nw=1', 'a.vtt']);
      const text = Buffer.from(result.stdout).toString('latin1');
      expect(result.exitCode).toBe(0);
      expect(text).toContain('codec_name=webvtt\n');
      expect(text).toContain('codec_long_name=WebVTT subtitle\n');
      expect(text).toContain('time_base=1/1000\n');
      expect(text).toContain('side_data_type=WebVTT ID\n');
      expect(text).toContain('side_data_type=WebVTT Settings\n');
    } finally { rmSync(root, {recursive: true, force: true}); }
  });
});
