import {describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {cAtoi, cSscanf, cStrto, cStrtol} from '../../packages/avutil/src/c-scan.js';
import {AssMuxer, SrtMuxer, writeLines} from '../../packages/containers/src/subtitles/mux.js';
import {TextReader, assProbeScore, openAss, openSrt, srtProbeScore, SubtitleDemuxError} from '../../packages/containers/src/subtitles/demux.js';
import {AssDecoder, AssEncoder, SrtEncoder, SubripDecoder, utf8Check} from '../../packages/avcodec/src/subtitles/codecs.js';
import {assSubtitleHeaderDefault} from '../../packages/avcodec/src/subtitles/ass.js';
import {AssSplitContext, assSplitDialog, assSplitOverrideCodes} from '../../packages/avcodec/src/subtitles/ass-split.js';
import {htmlMarkupToAss, parseColor, SubtitleConversionRefusal} from '../../packages/avcodec/src/subtitles/html.js';
import {createMediaBackend, FFprobe} from '@edge-ffmpeg/avformat';
import {frameCrcChecksum} from '@edge-ffmpeg/containers';
import {randomAss, randomSrt, subtitleRandom} from '../helpers/subtitle-fuzz.js';

const bytes = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0));
const utf8 = (text: string) => Buffer.from(text, 'utf8').toString('latin1');

// ---- Independent naive restatements: simple grammars written from the format descriptions, not from the port. ----

/** Well-formed SRT only: blocks of "<n>\n<hh:mm:ss,mmm> --> <hh:mm:ss,mmm>\n<lines>\n\n". */
function naiveSrtEvents(text: string): {start: number; end: number; lines: string[]}[] {
  return text.split(/\n\n+/).filter(block => block.trim()).map(block => {
    const [, timing, ...lines] = block.split('\n');
    const ms = (t: string) => { const [h, m, rest] = t.split(':'); const [s, f] = rest!.split(','); return ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(f); };
    const [a, b] = timing!.split(' --> ');
    return {start: ms(a!), end: ms(b!), lines};
  });
}
/** <i>/<b>/<u> (and closers) to {\x1}/{\x0}; lines joined with \N. */
const naiveTags = (line: string) => line.replace(/<(\/?)([ibu])>/g, (_, close: string, tag: string) => `{\\${tag}${close ? 0 : 1}}`);
/** The ASS muxer's h:mm:ss.cc for non-negative centiseconds below ten hours. */
const naiveAssTime = (cs: number) => `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
const naiveSrtTime = (ms: number) => `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;

function wellFormedSrt(seed: number): string {
  const rand = subtitleRandom(seed);
  let out = '', clock = rand(2000);
  const words = ['Hello', 'world', 'a', 'bc', 'x-y', 'ok.'];
  for (let i = 0; i < 1 + rand(6); i++) {
    const start = clock, end = clock + 1 + rand(4000);
    const lines: string[] = [];
    for (let l = 0; l < 1 + rand(3); l++) {
      const parts: string[] = [];
      for (let p = 0; p < 1 + rand(4); p++) {
        const word = words[rand(words.length)]!, tag = 'ibu'[rand(3)]!;
        parts.push(rand(3) === 0 ? `<${tag}>${word}</${tag}>` : word);
      }
      lines.push(parts.join(' '));
    }
    out += `${i + 1}\n${naiveSrtTime(start)} --> ${naiveSrtTime(end)}\n${lines.join('\n')}\n\n`;
    clock = end + rand(500);
  }
  return out;
}

describe('text subtitle ports against naive restatements', () => {
  it('demuxes, decodes to ASS and muxes well-formed SRT like the naive grammar (300 files)', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const text = wellFormedSrt(seed), events = naiveSrtEvents(text);
      const input = openSrt(bytes(text));
      expect(input.all.map(p => [Number(p.pts), Number(p.duration), p.data]), String(seed)).toEqual(events.map(e => [e.start, e.end - e.start, e.lines.join('\n')]));
      const decoder = new SubripDecoder(true), encoder = new AssEncoder(decoder.subtitleHeader), muxer = new AssMuxer();
      let out = muxer.header(encoder.extradata);
      input.all.forEach(p => { out += muxer.packet({data: encoder.encode([decoder.decode(p.data, p.position)!]), pts: p.pts / 10n, duration: p.duration / 10n, position: null}); });
      out += muxer.trailer();
      const dialogues = events.map(e => `Dialogue: 0,${naiveAssTime(Math.floor(e.start / 10))},${naiveAssTime(Math.floor(e.start / 10) + Math.floor((e.end - e.start) / 10))},Default,,0,0,0,,${e.lines.map(naiveTags).join('\\N')}\n`);
      expect(out, String(seed)).toBe(assSubtitleHeaderDefault(true) + dialogues.join(''));
      // srt -> srt through the ASS dialogue: the default style adds nothing and the tags come back.
      const srtEncoder = new SrtEncoder('subrip', decoder.subtitleHeader), srt = new SrtMuxer();
      const again = input.all.map(p => srt.packet({data: srtEncoder.encode([new SubripDecoder().decode(p.data, null)!]), pts: p.pts, duration: p.duration, position: null})).join('');
      expect(again, String(seed)).toBe(text);
    }
  });

  it('formats srt and ass muxer timestamps like C integer division and printf, including negatives and the 9:59:59.99 clamp', () => {
    const rand = subtitleRandom(77);
    const cTrunc = (a: number, b: number) => Math.trunc(a / b), pad = (v: number, w: number) => (v < 0 ? '-' + String(-v).padStart(w - 1, '0') : String(v).padStart(w, '0'));
    for (let i = 0; i < 2000; i++) {
      const pts = rand(3) === 0 ? -rand(100000) : rand(50000000), duration = rand(400000);
      const srt = new SrtMuxer().packet({data: 'x', pts: BigInt(pts), duration: BigInt(duration), position: null});
      const t = (ms: number) => `${pad(cTrunc(ms, 3600000), 2)}:${pad(cTrunc(ms, 60000) % 60, 2)}:${pad(cTrunc(ms, 1000) % 60, 2)},${pad(ms % 1000, 3)}`;
      expect(srt).toBe(`1\n${t(pts)} --> ${t(pts + duration)}\nx\n\n`);
      const ass = new AssMuxer();
      ass.header('[Script Info]\n\n[V4+ Styles]\n[Events]\nFormat: Layer, Text\n');
      const line = ass.packet({data: '0,3,Default,,0,0,0,,t', pts: BigInt(pts), duration: BigInt(duration), position: null});
      const a = (cs: number) => cTrunc(cs, 360000) > 9 ? '9:59:59.99' : `${cTrunc(cs, 360000)}:${pad(cTrunc(cs, 6000) % 60, 2)}:${pad(cTrunc(cs, 100) % 60, 2)}.${pad(cs % 100, 2)}`;
      expect(line).toBe(`Dialogue: 3,${a(pts)},${a(pts + duration)},Default,,0,0,0,,t\n`);
    }
  });

  it('normalises header line endings like a naive split (ffio_write_lines)', () => {
    const rand = subtitleRandom(5), pieces = ['a', 'bc', '\n', '\r', '\r\n', '\n\n', ' '];
    for (let i = 0; i < 2000; i++) {
      let text = '';
      for (let k = rand(8); k > 0; k--) text += pieces[rand(pieces.length)];
      const segments = text.split(/\r\n|\r|\n/);
      if (/(\r\n|\r|\n)$/.test(text)) segments.pop();
      expect(writeLines(text), JSON.stringify(text)).toBe(text === '' ? '' : segments.map(segment => segment + '\n').join(''));
    }
  });

  it('accepts exactly the UTF-8 that a fatal TextDecoder accepts, minus U+FFFE (utf8_check)', () => {
    const rand = subtitleRandom(9), decoder = new TextDecoder('utf-8', {fatal: true});
    for (let i = 0; i < 20000; i++) {
      const length = 1 + rand(6), raw = new Uint8Array(length);
      for (let k = 0; k < length; k++) raw[k] = [0x41, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80, 0xed, 0xa0, 0xef, 0xbf, 0xbe, 0xc0, 0x80, 0xf8, 0xfe, 0xff][rand(20)]!;
      let naive: boolean;
      try { const text = decoder.decode(raw); naive = !text.includes('\ufffe'); } catch { naive = false; }
      expect(utf8Check(String.fromCharCode(...raw)), [...raw].join(',')).toBe(naive);
    }
  });
});

describe('libc conversions recorded from the darwin-arm64 reference environment', () => {
  const vectors = JSON.parse(readFileSync('tests/fixtures/subtitles/libc-vectors.json', 'utf8')) as {formats: string[]; types: string[]; scan: [number, string, string][]; strto: [string, string][]};
  it('reproduces sscanf return values and stores for every subtitle format (2500 recorded calls)', () => {
    expect(vectors.scan.length).toBe(2500);
    const hex = (s: string) => [...s].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    for (const [fi, input, expected] of vectors.scan) {
      const r = cSscanf(input, vectors.formats[fi]!), t = vectors.types[fi]!;
      let line = String(r.count);
      for (let k = 0; k < t.length; k++) {
        const v = r.values[k];
        if (t[k] === 'd' || t[k] === 'n') line += '\t' + (v === undefined ? -1 : v);
        else if (t[k] === 'u') line += '\t' + (v === undefined ? 4294967295 : v);
        else if (t[k] === 'c') line += '\t' + (v === undefined ? 'ff' : hex((v as string)[0]!));
        else line += '\t' + (v === undefined ? '-' : hex(v as string));
      }
      expect(line, `${vectors.formats[fi]} ${JSON.stringify(input)}`).toBe(expected);
    }
  });
  it('reproduces strtol, atoi and strtoul(16) including LP64 saturation and int narrowing (1500 recorded calls)', () => {
    expect(vectors.strto.length).toBe(1500);
    for (const [input, expected] of vectors.strto) {
      const l = cStrtol(input), u = cStrto(input, 0, 16, true);
      expect(`${l.value}\t${l.end}\t${cAtoi(input)}\t${u.value}\t${u.end}`, JSON.stringify(input)).toBe(expected);
    }
  });
});

describe('demuxers', () => {
  it('probes srt and ass signatures like srt_probe/ass_probe', () => {
    expect(srtProbeScore(bytes('\r\n\n1\n00:00:01,000 --> 00:00:02,000\nx'))).toBe(100);
    expect(srtProbeScore(bytes('1 garbage\n-00:00:01.000 --> 00:00:02.000\n'))).toBe(100);
    expect(srtProbeScore(bytes('x\n00:00:01,000 --> 00:00:02,000\n'))).toBe(0);
    expect(srtProbeScore(bytes('-1\n00:00:01,000 --> 00:00:02,000\n'))).toBe(0);
    expect(srtProbeScore(bytes('1\n00:00:01,000 -> 00:00:02,000\n'))).toBe(0);
    expect(srtProbeScore(bytes('1\n00:00:01,000 --> 00:00:02\n'))).toBe(0);
    expect(assProbeScore(bytes('\xef\xbb\xbf\n[Script Info]\n'))).toBe(100);
    expect(assProbeScore(bytes(' [Script Info]'))).toBe(0);
  });
  it('keeps line-cache, standalone-number, duplicate, sort and duration-repair semantics of srt_read_header', () => {
    const input = openSrt(bytes('1\n00:00:03,000 --> 00:00:04,000\nthird\n12\n\n2\n00:00:01,000 --> 00:00:00,500\nfirst, reversed\n\n3\n00:00:02,000 --> 00:00:02,500\ndup\n\n4\n00:00:02,000 --> 00:00:02,500\ndup\n\n5\n00:00:06,000 --> 00:00:07,000\n\n6\n00:00:08,000 --> 00:00:09,000\n2024'));
    expect(input.all.map(p => [Number(p.pts), Number(p.duration), p.data])).toEqual([[1000, 1000, 'first, reversed'], [2000, 500, 'dup'], [3000, 1000, 'third\n12'], [8000, 1000, '2024']]);
    expect(input.warnings).toEqual(['Dropping 1 duplicated subtitle events']);
    expect(openSrt(bytes('1\n00:00:01,000 --> 00:00:02,000 X1:1 X2:9 Y1:2 Y2:8\nc')).all[0]!.position).toEqual([1, 2, 9, 8]);
    expect(() => openSrt(bytes('\xff\xfe1\x00'))).toThrow(SubtitleDemuxError);
  });
  it('reads the ASS header, ReadOrder prefixes and hidden zero-duration events like assdec', () => {
    const input = openAss(bytes('[Script Info]\r\nDialogue: 1,0:00:02.00,0:00:03.00,S,,0,0,0,,b\r\nDialogue:Marked=1,0:00:01.00,0:00:01.50,S,,0,0,0,,a\nDialogue: 0,0:00:04.00,0:00:04.00,S,,0,0,0,,hidden\n'));
    expect(input.extradata).toBe('[Script Info]\r\nDialogue: 0,0:00:04.00,0:00:04.00,S,,0,0,0,,hidden\n');
    expect(input.all.map(p => [Number(p.pts), Number(p.duration), p.data])).toEqual([[100, 50, '1,0,S,,0,0,0,,a'], [200, 100, '0,1,S,,0,0,0,,b']]);
  });
  it('seeks like ff_subtitles_queue_seek: nearest lower event, then earlier events still on screen', () => {
    const text = '1\n00:00:01,000 --> 00:00:09,000\nlong\n\n2\n00:00:02,000 --> 00:00:03,000\nshort\n\n3\n00:00:05,000 --> 00:00:06,000\nlater\n';
    const seek = (us: bigint) => { const input = openSrt(bytes(text)); const ok = input.seek(us); return [ok, input.packets().map(p => p.data)]; };
    expect(seek(5500000n)).toEqual([true, ['long', 'short', 'later']]);
    expect(seek(2500000n)).toEqual([true, ['long', 'short', 'later']]);
    expect(seek(0n)).toEqual([false, ['long', 'short', 'later']]);
    // 1.5 ms rounds to ts 2 but max_ts 1: the selected event is after max_ts and the seek fails (AVERROR(ERANGE)).
    expect(seek(1500n)).toEqual([false, ['long', 'short', 'later']]);
  });
  it('treats short files and NUL bytes like FFTextReader (buffered zeros; a NUL ends the header read, dropping its line)', () => {
    const reader = new TextReader(bytes('a'));
    expect(reader.readLine(10)).toEqual({length: -1, line: 'a'});
    expect(openSrt(bytes('1\n00:00:01,000 --> 00:00:02,000\nab\x00cd\n')).all.map(p => p.data)).toEqual([]);
  });
});

describe('codecs', () => {
  it('converts SubRip markup like ff_htmlmarkup_to_ass', () => {
    expect(htmlMarkupToAss('<font color="#ff0000" size=10 face="A B">x<font size=20>y</font>z</font>', '')).toBe('{\\c&HFF&}{\\fs10}{\\fnA B}x{\\fs20}y{\\fs10}z{\\fs}{\\c}{\\fn}');
    expect(htmlMarkupToAss('{\\an8}{\\an2}{\\b1}k<<x>> <br>y   \n   \nlost', '')).toBe('{\\an8}k<<x>> \\Ny');
    expect(htmlMarkupToAss('<x-y>a</x-y><weird tag>b', '')).toBe('<x-y>a</x-y>b');
    expect(() => htmlMarkupToAss('<font color="random">x</font>', '')).toThrow(SubtitleConversionRefusal);
    expect(parseColor('#00ff0080', 9)).toEqual([0, 255, 0]);
    expect(parseColor('white@0.5', 9)).toEqual([255, 255, 255]);
    expect(parseColor('white@2', 7)).toBeNull();
    expect(parseColor('nosuch', 6)).toBeNull();
  });
  it('parses ASS headers and dialogue fields like ass_split, including short Style lines that eat the next line', () => {
    const ctx = new AssSplitContext('[V4+ Styles]\nFormat: Name, Fontsize, Bold\nStyle: A,20\nStyle: B,30,1\n[V4 Styles]\nStyle: C,Font,12,255,0,0,0,1,0,1,1,1,6,0,0,0,0,0\n');
    expect(ctx.styles.map(s => [s.name, s.font_size, s.bold])).toEqual([['A', 20, 0], ['C', 12, 1]]);
    expect(ctx.styles[1]!.alignment).toBe(8);
    expect(new AssSplitContext('[V4 Styles]\nStyle: C,Font,12,255,0,0,0,1,0,1,1,1,6,0,0,0,0,0\n').styles[0]!.alignment).toBe(8);
    expect(assSplitDialog('3, 1 ,Style , Name,0,0,0,,text, with commas')).toMatchObject({readorder: 3, layer: 1, style: 'Style ', name: 'Name', text: 'text, with commas'});
  });
  it('emits override callbacks in order and stops without end() on an unterminated block', () => {
    const events: string[] = [];
    const rc = assSplitOverrideCodes({text: t => events.push(`t:${t}`), newLine: f => events.push(`n:${f}`), style: (s, c) => events.push(`s:${s}${c}`), color: (c, id) => events.push(`c:${c.toString(16)}:${id}`), alignment: a => events.push(`a:${a}`), end: () => events.push('end')}, 'a{\\i1\\c&HFF&\\a6}b\\Nc\\n{\\b}d{\\k1');
    expect(rc).toBe(-1);
    expect(events).toEqual(['t:a', 's:i0', 'c:ff:0', 'a:8', 't:b', 'n:true', 't:c', 'n:false', 's:b-1', 't:d']);
  });
  it('encodes ASS to SubRip with styles, the tag stack and its persistence after malformed overrides', () => {
    const header = '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Underline, Alignment\nStyle: Default,Arial,16,&H00FFFFFF,0,0,0,2\nStyle: Fancy,Times,24,&H0000FFFF,-1,1,0,8\n';
    const enc = new SrtEncoder('subrip', header);
    expect(enc.encode(['0,0,Fancy,,0,0,0,,hi'])).toBe('<font face="Times" size="24" color="#ffff00"><b><i>{\\an8}hi</i></b></font>');
    expect(enc.encode(['1,0,Default,,0,0,0,,{\\i1}open {\\b1'])).toBe('<i>open <b>');
    expect(enc.encode(['2,0,Default,,0,0,0,,next'])).toBe('next</b></i>');
    expect(new SrtEncoder('text', header).encode(['0,0,Fancy,,0,0,0,,{\\i1}a\\Nb'])).toBe('a\nb');
    expect(new AssDecoder('h').decode('1,0,x\x00tail')).toBe('1,0,x');
    expect(() => new AssEncoder('').encode(['a', 'b'])).toThrow(/one rect/);
  });
});

/** A minimal in-memory VFS for route-level refusals (nothing is ever opened for writing in these checks). */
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

describe('CLI route planning', () => {
  const srt = utf8('1\n00:00:01,000 --> 00:00:02,000\nhello\n');
  const run = async (args: string[], files: Record<string, string> = {'/in.srt': srt}) => {
    const fs = memoryFs(files);
    const result = await new FFmpeg({filesystem: fs, backend: createMediaBackend(), budget: {maxResidentBytes: 1 << 24, maxBufferBytes: 1 << 16, maxPendingPackets: 8, maxCpuTimeMs: 10000}}).exec(['-y', ...args]);
    return {...result, writes: fs.writes, files};
  };
  it('refuses unported shapes before any output is opened', async () => {
    for (const [args, pattern] of [
      [['-i', '/in.srt', '/out.mkv'], /Matroska/], [['-i', '/in.srt', '-c:s', 'mov_text', '/out.3gp'], /3gp/], [['-i', '/in.srt', '-f', 'framehash', '/o'], /framehash/],
      [['-i', '/in.srt', '-vf', 'subtitles=in.srt', '/out.srt'], /Unsupported output option/], [['-filter_complex', '[0:s]null', '-i', '/in.srt', '/out.srt'], /libass/],
      [['-copyts', '-i', '/in.srt', '/out.srt'], /-copyts/], [['-i', '/in.srt', '-c:s', 'tx3g', '/out.srt'], /tx3g/], [['-i', '/in.srt', '-map', '0:s?', '/out.srt'], /Optional/],
      [['-i', '/in.srt', '-map', '0', '-map', '0', '/out.srt'], /Several -map/], [['-i', '/in.srt', '-i', '/in.srt', '/out.srt'], /one input and one output/],
      [['-i', '/in.srt', '/out.srt', '/out2.ass'], /one input and one output/], [['-i', '/in.srt', 'pipe:'], /absolute virtual paths|Text subtitle input is implemented/],
      [['-i', '/in.srt', '-flags', '+global_header', '/out.srt'], /only bitexact/],
    ] as const) {
      const result = await run([...args]);
      expect(result.exitCode, args.join(' ')).toBe(1);
      expect(result.diagnostics.at(-1)?.message, args.join(' ')).toMatch(pattern);
      expect(result.writes, args.join(' ')).toEqual([]);
    }
    const utf16 = await run(['-f', 'srt', '-i', '/u.srt', '/out.srt'], {'/u.srt': '\xff\xfe1\x00'});
    expect(utf16.diagnostics.at(-1)?.message).toMatch(/UTF-16/);
  });
  it('reproduces Native option failures with their statuses and no output', async () => {
    for (const [args, status, message] of [
      [['-i', '/in.srt', '-sn', '/out.srt'], 234, 'Output file does not contain any stream'],
      [['-i', '/in.srt', '-map', '0:a', '/out.srt'], 234, "Stream map '' matches no streams."],
      [['-i', '/in.srt', '-map', '1', '/out.srt'], 234, 'Error opening output files: Invalid argument'],
      [['-i', '/in.srt', '-map', '0', '-f', 'framecrc', '/o.crc'], 8, 'Error opening output files: Encoder not found'],
      [['-i', '/in.srt', '-c', 'copy', '/out.ass'], 234, 'Could not write header (incorrect codec parameters ?): Invalid argument'],
      [['-i', '/in.srt', '-to', '1', '-ss', '2', '/out.srt'], 234, 'Error opening output files: Invalid argument'],
      [['-ss', 'x', '-i', '/in.srt', '/out.srt'], 234, 'Error opening input files: Invalid argument'],
      [['-sub_charenc', 'UTF-8', '-i', '/in.srt', '/out.srt'], 178, 'Error opening output files: Function not implemented'],
    ] as const) {
      const result = await run([...args]);
      expect(result.exitCode, args.join(' ')).toBe(status);
      expect(result.diagnostics.at(-1)?.message, args.join(' ')).toBe(message);
      expect(result.writes, args.join(' ')).toEqual([]);
    }
  });
  it('transcodes, copies and hashes through the backend', async () => {
    const result = await run(['-i', '/in.srt', '-map', '0', '-c:s', 'ass', '-bitexact', '-f', 'framecrc', '/o.crc']);
    expect(result.exitCode).toBe(0);
    const header = assSubtitleHeaderDefault(false), dialog = '0,0,Default,,0,0,0,,hello';
    const adler = (text: string) => frameCrcChecksum(bytes(text)).toString(16).padStart(8, '0');
    expect(result.files['/o.crc']).toBe(`#extradata 0: ${String(header.length).padStart(8)}, 0x${adler(header)}\n#tb 0: 1/1000000\n#media_type 0: subtitle\n#codec_id 0: ass\n0,    1000000,    1000000,  1000000,       ${dialog.length}, 0x${adler(dialog)}\n`);
    const copy = await run(['-itsoffset', '-2', '-i', '/in.srt', '-c', 'copy', '/o.srt']);
    expect(copy.files['/o.srt']).toBe('1\n00:00:00,000 --> 00:00:01,000\nhello\n\n');
    const other = await run(['-i', '/in.wav', '-itsoffset', '1', '/o.wav'], {'/in.wav': 'RIFF'});
    expect(other.diagnostics.at(-1)?.message).toMatch(/Unsupported option|only for text subtitle/);
  });
});

describe('ffprobe', () => {
  it('lists packets for text subtitle inputs only', async () => {
    const files: Record<string, string> = {'/a.srt': utf8('1\n00:00:01,000 --> 00:00:01,000\nx\n'), '/a.wav': 'RIFF\x24\x00\x00\x00WAVE'};
    const probe = new FFprobe({filesystem: memoryFs(files)});
    const ok = await probe.exec(['-v', 'error', '-show_packets', '-show_streams', '-of', 'json=c=1', '/a.srt']);
    expect(ok.exitCode).toBe(0);
    const text = Buffer.from(ok.stdout).toString('latin1');
    expect(text).toContain('"codec_type": "subtitle", "stream_index": 0, "pts": 1000, "pts_time": "1.000000", "dts": 1000, "dts_time": "1.000000", "size": "1", "pos": "2", "flags": "K__"');
    expect(text).toContain('"start_pts": 1000');
    const refused = await probe.exec(['-v', 'error', '-show_packets', '/a.wav']);
    expect(refused.exitCode).toBe(1);
    expect(refused.error?.code).toBe('unsupported-command');
    expect(refused.stderr).toMatch(/-show_packets is implemented for Ogg and text subtitle \(SRT\/ASS\/WebVTT\/MicroDVD\/MPL2\/LRC\/SAMI\/SubViewer\/VPlayer\/RealText\/JACOsub\/STL\/PJS\/MPSub\/AQTitle\) inputs only/);
  });
  it('generates stable hostile corpora', () => {
    expect(randomSrt(1)).toBe(randomSrt(1));
    expect(randomAss(2)).not.toBe(randomAss(3));
  });
});
