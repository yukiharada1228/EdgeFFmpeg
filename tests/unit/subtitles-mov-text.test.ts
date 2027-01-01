import {describe, expect, it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {MovTextDecoder, MovTextEncoder, utf8Strlen} from '../../packages/avcodec/src/subtitles/mov-text.js';
import {assSubtitleHeaderDefault} from '../../packages/avcodec/src/subtitles/ass.js';
import {SubripDecoder} from '../../packages/avcodec/src/subtitles/codecs.js';
import {applyMovTextSamples} from '../../packages/containers/src/mp4/mov-text-mux.js';
import type {Mp4MuxTrack} from '../../packages/containers/src/mp4/mux-metadata.js';
import {planMp4Timing} from '../../packages/containers/src/mp4/mux-metadata.js';
import {buildMovVariant} from '../../packages/containers/src/mp4/mov-variant.js';
import {openMp4} from '../../packages/containers/src/mp4/index.js';
import {subtitleRandom} from '../helpers/subtitle-fuzz.js';

const hex = (text: string) => Buffer.from(text, 'latin1').toString('hex');
const be16 = (n: number) => String.fromCharCode((n >> 8) & 255, n & 255), be32 = (n: number) => be16(n >>> 16) + be16(n & 0xffff);
const utf8 = (text: string) => Buffer.from(text, 'utf8').toString('latin1');

// ---- Independent naive restatements, written from the 3GPP TS 26.245 sample layout and the movtextenc.c/movtextdec.c
// behaviour descriptions in docs/contributing/mov-text.md, not from the port. ----

/** ASS header with one Default style: font, size, primary colour (&HAABBGGRR), bold/italic/underline. */
const header = (font: string, size: number, primary: number, back: number, flags: [number, number, number]) => '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\n'
  + 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
  + `Style: Default,${font},${size},&H${primary.toString(16).padStart(8, '0')},&H000000FF,&H00000000,&H${back.toString(16).padStart(8, '0')},${-flags[0]},${-flags[1]},${-flags[2]},0,100,100,0,0,1,1,0,2,10,10,10,1\n\n`
  + '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
interface Attributes { flags: number; rgb: number; alpha: number; size: number }
const rgbOf = (bgr: number) => ((bgr & 0xff) << 16) | (bgr & 0xff00) | ((bgr >>> 16) & 0xff);
/**
 * A style record run as the format description puts it: a change at a position where the current run differs from the
 * default closes that run, and the new run is the default plus the changes made at that position.
 */
type Token = {text: string} | {field: keyof Attributes; value: number} | {bit: number; on: boolean};
function naiveEncode(tokens: readonly Token[], d: Attributes): string {
  let text = '', pos = 0, start = 0, current = {...d};
  const runs: {start: number; end: number; a: Attributes}[] = [];
  const same = (a: Attributes, b: Attributes) => a.flags === b.flags && a.rgb === b.rgb && a.alpha === b.alpha && a.size === b.size;
  for (const token of tokens) {
    if ('text' in token) { text += utf8(token.text); pos += [...token.text].length; continue; }
    // b/i/u set or clear one bit of the current run; the others replace one attribute.
    if ('bit' in token ? ((current.flags & token.bit) !== 0) === token.on : current[token.field] === token.value) continue;
    if (pos !== start) { if (!same(current, d)) runs.push({start, end: pos, a: current}); current = {...d}; start = pos; }
    current = 'bit' in token ? {...current, flags: token.on ? current.flags | token.bit : current.flags & ~token.bit} : {...current, [token.field]: token.value};
  }
  if (pos !== start && !same(current, d)) runs.push({start, end: pos, a: current});
  const records = runs.map(run => be16(run.start) + be16(run.end) + be16(1) + String.fromCharCode(run.a.flags, run.a.size) + be32(((run.a.rgb << 8) | run.a.alpha) >>> 0));
  if (!text && !runs.length) return '';
  return be16(text.length) + text + (runs.length ? be32(10 + 12 * runs.length) + 'styl' + be16(runs.length) + records.join('') : '');
}
/** Random dialogue: words (ASCII and multi-byte) and b/i/u, primary colour, primary alpha and size overrides. */
function randomDialogue(rand: (n: number) => number): {ass: string; tokens: Token[]} {
  const words = ['a', 'bc', 'def ', 'é', '日本', 'x y', '-'], tokens: Token[] = [];
  let ass = '';
  for (let i = 0; i < 1 + rand(10); i++) {
    if (rand(2)) { const word = words[rand(words.length)]!; ass += word; tokens.push({text: word}); continue; }
    switch (rand(4)) {
      case 0: { const bit = 1 << rand(3), on = rand(2); ass += `{\\${'biu'[Math.log2(bit)]}${on}}`; tokens.push({bit, on: on === 1}); break; }
      case 1: { const bgr = [0x0000ff, 0x00ff00, 0xccddee, 0xffffff][rand(4)]!; ass += `{\\1c&H${bgr.toString(16)}&}`; tokens.push({field: 'rgb', value: rgbOf(bgr)}); break; }
      case 2: { const a = [0, 0x40, 0x80, 0xff][rand(4)]!; ass += `{\\1a&H${a.toString(16)}&}`; tokens.push({field: 'alpha', value: 255 - a}); break; }
      default: { const size = [12, 18, 24, 40][rand(4)]!; ass += `{\\fs${size}}`; tokens.push({field: 'size', value: size}); }
    }
  }
  return {ass, tokens};
}

/** The decoder's ASS markup for well-formed style records (sorted, non-overlapping, non-empty), as described. */
function naiveDecode(text: string, records: readonly {start: number; end: number; flags: number; size: number; rgba: number}[], d: {flags: number; size: number; rgba: number}): string {
  const kept: typeof records[number][] = [];
  for (const record of records) {
    if (record.flags === d.flags && record.size === d.size && record.rgba === d.rgba) continue;
    const last = kept.at(-1);
    if (last && last.end === record.start && last.flags === record.flags && last.size === record.size && last.rgba === record.rgba) { kept[kept.length - 1] = {...last, end: record.end}; continue; }
    kept.push(record);
  }
  const chars = [...Buffer.from(text, 'latin1').toString('utf8')];
  let out = '', entry = 0;
  chars.forEach((c, pos) => {
    if (entry < kept.length && pos === kept[entry]!.end) { out += '{\\r}'; entry++; }
    const r = kept[entry];
    if (r && pos === r.start) {
      for (const [bit, tag] of [[1, 'b'], [2, 'i'], [4, 'u']] as const) if ((r.flags & bit) !== (d.flags & bit)) out += `{\\${tag}${r.flags & bit ? 1 : 0}}`;
      if (r.size !== d.size) out += `{\\fs${r.size}}`;
      if ((r.rgba >>> 8) !== (d.rgba >>> 8)) out += `{\\1c&H${rgbOf(r.rgba >>> 8).toString(16).toUpperCase()}&}`;
      if ((r.rgba & 255) !== (d.rgba & 255)) out += `{\\1a&H${(255 - (r.rgba & 255)).toString(16).toUpperCase().padStart(2, '0')}&}`;
    }
    out += c === '\n' ? '\\N' : c === '\r' ? '' : utf8(c);
  });
  return out;
}

/** movenc's end samples for one subtitle track starting at 0: before a later packet past the track end, and at the end. */
function naiveEnds(packets: readonly {dts: number; duration: number}[]): {dts: number; size: 'end' | number}[] {
  const out: {dts: number; size: 'end' | number}[] = [];
  let end = 0, lastEnd = false;
  packets.forEach((packet, i) => {
    if (end < packet.dts && (!out.length || !lastEnd)) { out.push({dts: end, size: 'end'}); lastEnd = true; }
    const dts = out.length && packet.dts < out.at(-1)!.dts ? out.at(-1)!.dts + 1 : packet.dts;
    out.push({dts, size: i}); end = dts + packet.duration; lastEnd = false;
  });
  if (!lastEnd) out.push({dts: end, size: 'end'});
  return out;
}

describe('mov_text encoder', () => {
  it('builds the tx3g sample description from the ASS header like movtextenc.c (default style, colours, font table)', () => {
    expect(hex(new MovTextEncoder(assSubtitleHeaderDefault(true)).extradata)).toBe('0000000001ff000000ff00000000000000000000000000010010ffffffff00000012667461620001000105417269616c');
    const enc = new MovTextEncoder(header('Georgia', 28, 0x4000ffff, 0x80102030, [1, 0, 1]));
    // back colour BGR 102030 alpha 0x80 -> RGBA 302010 7f; default style font 1, flags bold|underline, size 28, RGBA ffff00 bf.
    expect(hex(enc.extradata)).toBe('0000000001ff3020107f00000000000000000000000000010' + '51c' + 'ffff00bf' + '0000001466746162000100010747656f72676961');
    // Without styles the font table is "Serif", whose name length movtextenc.c leaves out of the ftab size (10 + 3).
    expect(hex(new MovTextEncoder('').extradata)).toBe('0000000001ff000000000000000000000000000000000001' + '0012ffffffff' + '0000000d6674616200010001055365726966');
  });
  it(`matches a naive style-record restatement on 2000 random dialogues`, () => {
    const d: Attributes = {flags: 0, rgb: 0xffffff, alpha: 0xff, size: 16};
    const enc = new MovTextEncoder(assSubtitleHeaderDefault(true));
    enc.encode(['0,0,Default,,0,0,0,,first event resets the style state']);
    for (let seed = 1; seed <= 2000; seed++) {
      const rand = subtitleRandom(seed * 104729), {ass, tokens} = randomDialogue(rand);
      expect(hex(enc.encode([`${seed},0,Default,,0,0,0,,${utf8(ass)}`])), ass).toBe(hex(naiveEncode(tokens, d)));
    }
  });
  it('keeps movtextenc.c quirks: zeroed first style state, \\c ignored, bare \\2a alpha 256, empty events, UTF-8 positions', () => {
    const h = header('Verdana', 20, 0x00eeddcc, 0x40332211, [0, 0, 0]);
    // An unknown dialogue style on the first event: the zeroed style_attributes_temp becomes a record.
    expect(hex(new MovTextEncoder(h).encode(['0,0,Missing,,0,0,0,,ab']))).toBe('00026162' + '00000016' + hex('styl') + '0001' + '0000000200000000' + '00000000');
    const enc = new MovTextEncoder(h);
    enc.encode(['0,0,Default,,0,0,0,,x']);
    expect(hex(enc.encode(['1,0,Default,,0,0,0,,{\\c&H0000FF&}green'])), 'colour id 0').toBe(hex(be16(5) + 'green'));
    expect(enc.encode(['2,0,Default,,0,0,0,,{\\an8}{\\pos(1,2)}']), 'empty event').toBe('');
    // \2c opens hlit/hclr at the first change and closes at the next; \2a without a value ORs 256 into the colour.
    expect(hex(enc.encode(['3,0,Default,,0,0,0,,a{\\2c&H00FFFF&}bc{\\2c&H00FF00&}d']))).toBe(hex(be16(4) + 'abcd' + be32(12) + 'hlit' + be16(1) + be16(3) + be32(12) + 'hclr' + be32(0xffff00ff >>> 0)));
    // The highlight end is not reset between samples: the previous sample's end (3) is written again.
    expect(hex(enc.encode(['4,0,Default,,0,0,0,,{\\2a}x']))).toBe(hex(be16(1) + 'x' + be32(12) + 'hlit' + be16(0) + be16(3) + be32(12) + 'hclr' + be32(0xccddee00 | 256)));
    expect(utf8Strlen(utf8('日本é'))).toBe(3);
    expect(utf8Strlen('\xff\x41')).toBe(0);
    expect(utf8Strlen('\xe6\x97')).toBe(1);
    expect(() => new MovTextEncoder(h).encode([`0,0,Default,,0,0,0,,${'x'.repeat(65536)}`])).toThrow('Result too large');
  });
});

describe('mov_text decoder', () => {
  const description = (h: number, v: number, back: number, font: number, flags: number, size: number, rgba: number, fonts: readonly [number, string][]) =>
    be32(0) + String.fromCharCode(h & 255, v & 255) + be32(back) + be32(0) + be32(0) + be16(0) + be16(0) + be16(font) + String.fromCharCode(flags, size) + be32(rgba)
    + be32(10 + fonts.reduce((sum, [, name]) => sum + 3 + name.length, 0)) + 'ftab' + be16(fonts.length) + fonts.map(([id, name]) => be16(id) + String.fromCharCode(name.length) + name).join('');
  it('derives the ASS header from the sample description (alignment table, colours, default font) or falls back', () => {
    const style = (a: string) => a.split('\n').find(line => line.startsWith('Style:'))!;
    const alignments: [number, number, number][] = [[0, 0, 7], [0, 1, 4], [0, -1, 1], [1, 0, 8], [1, 1, 5], [1, -1, 2], [-1, 0, 9], [-1, 1, 6], [-1, -1, 3], [2, 2, 0]];
    for (const [h, v, an] of alignments) expect(style(new MovTextDecoder(description(h, v, 0x10203040, 1, 0, 18, 0xffffffff, [[1, 'Serif']]), true).subtitleHeader).split(',')[18]).toBe(String(an));
    expect(style(new MovTextDecoder(description(1, -1, 0x10203040, 2, 5, 22, 0x80ff4020, [[1, 'A'], [2, 'Bold'], [2, 'Last']]), true).subtitleHeader))
      .toBe('Style: Default,Last,22,&Hdf40ff80,&Hdf40ff80,&Hbf302010,&Hbf302010,-1,0,-1,0,100,100,0,0,1,1,0,2,10,10,10,1');
    expect(new MovTextDecoder('x'.repeat(39), true).subtitleHeader).toBe(assSubtitleHeaderDefault(true));
    expect(new MovTextDecoder(description(1, -1, 0, 1, 0, 18, 0xffffffff, [[1, 'Serif']]).slice(0, -3), true).subtitleHeader).toBe(assSubtitleHeaderDefault(true));
    expect(new MovTextDecoder(description(1, -1, 0, 1, 0, 18, 0xffffffff, []), false).subtitleHeader).toContain('Style: Default,Arial,18,');
  });
  it('matches a naive restatement of the ASS markup on 2000 random styled samples', () => {
    const d = {flags: 0, size: 18, rgba: 0xffffffff};
    const dec = new MovTextDecoder(description(1, -1, 0, 1, d.flags, d.size, d.rgba, [[1, 'Serif']]), true);
    for (let seed = 1; seed <= 2000; seed++) {
      const rand = subtitleRandom(seed * 7717), chars = Array.from({length: 1 + rand(12)}, () => ['a', 'b', ' ', 'é', '日', '\n', '\r'][rand(7)]!), text = utf8(chars.join(''));
      const records: {start: number; end: number; flags: number; size: number; rgba: number}[] = [];
      for (let pos = 0; pos < chars.length;) {
        const length = 1 + rand(3), end = Math.min(chars.length, pos + length);
        if (rand(2)) records.push({start: pos, end, flags: rand(8), size: [18, 24][rand(2)]!, rgba: [0xffffffff, 0xff0000ff, 0x00ff0080][rand(3)]!});
        pos = end + rand(2);
      }
      const styl = records.length ? be32(10 + 12 * records.length) + 'styl' + be16(records.length) + records.map(r => be16(r.start) + be16(r.end) + be16(1) + String.fromCharCode(r.flags, r.size) + be32(r.rgba)).join('') : '';
      expect(dec.decode(be16(text.length) + text + styl), JSON.stringify({chars, records})).toBe(`${seed - 1},0,Default,,0,0,0,,${naiveDecode(text, records, d)}`);
    }
  });
  it('handles the modifier boxes and broken samples like movtextdec.c', () => {
    const dec = new MovTextDecoder(description(1, -1, 0, 1, 0, 18, 0xffffffff, [[1, 'Serif'], [2, 'Mono']]), true);
    const body = (ass: string | null) => ass?.split(',').slice(8).join(',');
    expect(body(dec.decode(be16(2) + 'ab' + be32(9) + 'twrp' + '\x01'))).toBe('{\\q1}ab');
    expect(body(dec.decode(be16(2) + 'ab' + be32(9) + 'twrp' + '\x00'))).toBe('{\\q2}ab');
    expect(body(dec.decode(be16(4) + 'abcd' + be32(12) + 'hlit' + be16(1) + be16(3)))).toBe('a{\\1c&H000000&}{\\2c&HFFFFFF&}bc{\\1c&HFFFFFF&}{\\2c&HFFFFFF&}d');
    expect(body(dec.decode(be16(4) + 'abcd' + be32(12) + 'hlit' + be16(0) + be16(2) + be32(12) + 'hclr' + be32(0x12345678)))).toBe('{\\2c&H563412&}ab{\\2c&HFFFFFF&}cd');
    expect(body(dec.decode(be16(3) + 'abc' + be32(22) + 'styl' + be16(1) + be16(0) + be16(2) + be16(2) + '\x00\x12' + be32(0xffffffff)))).toBe('{\\fnMono}ab{\\r}c');
    expect(body(dec.decode(be16(4) + 'abcd' + be32(34) + 'styl' + be16(2) + be16(0) + be16(3) + be16(1) + '\x01\x12' + be32(0xffffffff) + be16(2) + be16(4) + be16(1) + '\x02\x12' + be32(0xffffffff)))).toBe('abcd');
    expect(body(dec.decode(be16(2) + 'ab' + be32(16) + 'krok' + be32(0) + be32(0)))).toBe('ab');
    expect(body(dec.decode(be16(9) + 'ab'))).toBe('ab');
    expect(body(dec.decode(be16(3) + 'a\xffb'))).toBe('a\xffb');
    expect(dec.errors.splice(0)).toEqual(['invalid UTF-8 byte in subtitle']);
    expect(dec.decode(be16(0))).toBeNull();
    for (const broken of ['', '\x07', '\x00\x01', be16(1) + 'a' + be32(4) + 'styl']) expect(() => dec.decode(broken), hex(broken)).toThrow('Invalid data found when processing input');
  });
});

describe('mov_text muxing', () => {
  const track = (dts: readonly number[], durations: readonly number[], type: 'subtitle' | 'video', den: bigint, start: bigint): Mp4MuxTrack => ({
    info: {index: 0, id: 1, type, codecTag: type === 'video' ? 'mp4v' : 'tx3g', width: 0, height: 0, timeBase: {num: 1n, den}, duration: 0n, sampleCount: BigInt(dts.length), sampleEntry: new Uint8Array(8)},
    samples: dts.map((value, i) => ({size: 3 + i, position: start, pts: BigInt(value), dts: BigInt(value), duration: durations[i]!, flags: 1})),
  });
  it(`matches a naive end-sample restatement on 3000 random subtitle tracks`, () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const rand = subtitleRandom(seed * 5003), packets: {dts: number; duration: number}[] = [];
      let clock = rand(3) ? rand(3000) : 0;
      for (let i = 0; i < 1 + rand(8); i++) { packets.push({dts: clock, duration: rand(4) ? 1 + rand(3000) : 0}); clock += rand(4) ? rand(4000) : 0; }
      const plan = track(packets.map(p => p.dts), packets.map(p => p.duration), 'subtitle', 1000n, 0n);
      let position = 44n;
      const positioned = {...plan, samples: plan.samples.map(s => { const sample = {...s, position}; position += BigInt(s.size); return sample; })};
      const layout = applyMovTextSamples([positioned], [true]), expected = naiveEnds(packets);
      expect(layout.writes.map(w => (w.sample === null ? 'end' : w.sample)), JSON.stringify(packets)).toEqual(expected.map(e => e.size));
      const samples = layout.plan[0]!.samples;
      expect(samples.map(s => Number(s.dts))).toEqual(expected.map(e => e.dts));
      samples.forEach((s, i) => expect(s.duration).toBe(i + 1 < samples.length ? Number(samples[i + 1]!.dts - s.dts) : 0));
      expect(planMp4Timing(layout.plan).tracks[0]!.mdhdDuration).toBe(samples.at(-1)!.dts);
    }
  });
  it('compares raw dts of other tracks with the subtitle track duration, whatever the time bases (movenc.c)', () => {
    const video = track([0, 512, 1024, 1536], [512, 512, 512, 512], 'video', 12800n, 44n), subtitle = track([100], [300], 'subtitle', 1000n, 0n);
    let position = 44n;
    const order = [[0, 0], [1, 0], [0, 1], [0, 2], [0, 3]] as const, tracks = [video, subtitle].map(t => ({...t, samples: [...t.samples]}));
    for (const [t, i] of order) { tracks[t]!.samples[i] = {...tracks[t]!.samples[i]!, position}; position += BigInt(tracks[t]!.samples[i]!.size); }
    const layout = applyMovTextSamples(tracks, [false, true]);
    // The subtitle track duration 400 (0.4 s in 1/1000) is compared with the raw video dts 512 (0.04 s in 1/12800): the
    // second end sample lands before that video packet although it is later in time.
    expect(layout.writes.map(w => `${w.streamIndex}:${w.sample}`)).toEqual(['0:0', '1:null', '1:0', '1:null', '0:1', '0:2', '0:3']);
    expect(layout.plan[1]!.samples.map(s => [Number(s.dts), s.duration])).toEqual([[0, 100], [100, 300], [400, 0]]);
    expect(() => applyMovTextSamples([{...subtitle, samples: [{...subtitle.samples[0]!, size: 0, position: 44n}]}], [true])).toThrow('Zero-size packets');
  });
  it('writes the tx3g and QuickTime text tracks and reads them back through the demuxer', async () => {
    const enc = new MovTextEncoder(new SubripDecoder(true).subtitleHeader), data = Buffer.from(enc.encode(['0,0,Default,,0,0,0,,{\\b1}hi']), 'latin1');
    for (const mode of ['mp4', 'mov', 'ipod'] as const) {
      const tag = mode === 'mov' ? 'text' : 'tx3g', plan: Mp4MuxTrack[] = [{info: {index: 0, id: 1, type: 'subtitle', codecTag: tag, width: 0, height: 0, timeBase: {num: 1n, den: 1000n}, duration: 0n, sampleCount: 1n, sampleEntry: new Uint8Array(8)},
        samples: [{size: data.length, position: 44n, pts: 500n, dts: 500n, duration: 1000, flags: 1}]}];
      const layout = applyMovTextSamples(plan, [true]);
      const built = buildMovVariant(layout.plan, [{codec: 'mov_text', tag, extradata: Buffer.from(enc.extradata, 'latin1'), bitRate: 0n, width: 0, height: 0, compressorName: new Uint8Array(0), language: 'eng'}], {mode, bitexact: true, maxMetadataBytes: 1 << 20});
      const file = Buffer.concat([built.header, Uint8Array.from([0, 0]), data, Uint8Array.from([0, 0]), built.moov]), moov = Buffer.from(built.moov).toString('latin1');
      expect(moov.includes(mode === 'mov' ? 'gmhd' : 'nmhd'), mode).toBe(true);
      expect(moov.includes('btrt'), mode).toBe(mode === 'mp4');
      expect(moov.includes(mode === 'mov' ? 'mhlrtext' : 'sbtl'), mode).toBe(true);
      const input = await openMp4({size: BigInt(file.length), async readAt(at: bigint, length: number) { return new Uint8Array(file.subarray(Number(at), Number(at) + length)); }},
        {maxReadBytes: 1 << 20, maxMoovBytes: 1 << 20, maxIndexBytes: 1 << 20, maxPacketBytes: 1 << 20, maxSamples: 1000, maxTracks: 4, maxBoxes: 1000, maxDepth: 32, subtitles: true});
      const info = input.info.tracks[0]!;
      expect([info.type, info.codecTag, info.language]).toEqual(['subtitle', tag, 'eng']);
      // mov_read_glbl keeps everything after the entry header, so the MP4 btrt box (30 bytes * 8 / 1.5 s) joins the extradata.
      expect(data.length).toBe(26);
      expect(Buffer.from(info.sampleEntry.subarray(16)).toString('latin1')).toBe(enc.extradata + (mode === 'mp4' ? be32(20) + 'btrt' + be32(0) + be32(160) + be32(160) : ''));
      const packets = [];
      for await (const packet of input.packets(0)) packets.push([Number(packet.dts), Number(packet.duration), packet.data.length]);
      // The final end sample lies at the edit list end and is dropped like mov_fix_index does.
      expect(packets).toEqual([[0, 500, 2], [500, 1000, data.length]]);
      await expect(openMp4({size: BigInt(file.length), async readAt(at: bigint, length: number) { return new Uint8Array(file.subarray(Number(at), Number(at) + length)); }},
        {maxReadBytes: 1 << 20, maxMoovBytes: 1 << 20, maxIndexBytes: 1 << 20, maxPacketBytes: 1 << 20, maxSamples: 1000, maxTracks: 4, maxBoxes: 1000, maxDepth: 32})).rejects.toThrow('MP4 track handler is not implemented');
    }
  });
});

function memoryFs(files: Record<string, string>): VirtualFileSystem & {writes: string[]} {
  const writes: string[] = [];
  return {
    writes,
    async openRead(path: string) {
      const data = files[path];
      if (data === undefined) throw Object.assign(new Error('missing'), {code: 'ENOENT'});
      const b = Buffer.from(data, 'latin1');
      return {size: BigInt(b.length), async readAt(offset: bigint, length: number) { return new Uint8Array(b.subarray(Number(offset), Number(offset) + length)); }};
    },
    async openWrite(path: string) { writes.push(path); const chunks: Uint8Array[] = []; return {async write(c: Uint8Array) { chunks.push(c.slice()); }, async commit() { files[path] = Buffer.concat(chunks).toString('latin1'); }, async abort() {}}; },
    async outputExists(path: string) { return path in files; },
  };
}

describe('mov_text routes', () => {
  const srt = '1\n00:00:01,000 --> 00:00:02,000\n<b>bold</b>\n\n2\n00:00:03,000 --> 00:00:04,000\nplain\n';
  const run = async (args: string[], files: Record<string, string> = {'/in.srt': srt}) => {
    const fs = memoryFs(files);
    const result = await new FFmpeg({filesystem: fs, backend: createMediaBackend(), budget: {maxResidentBytes: 1 << 24, maxBufferBytes: 1 << 16, maxPendingPackets: 8, maxCpuTimeMs: 10000}}).exec(['-y', ...args]);
    return {...result, writes: fs.writes, files};
  };
  it('encodes SRT to mov_text in mp4/mov/ipod and decodes it back to SRT', async () => {
    const files: Record<string, string> = {'/in.srt': srt};
    for (const out of ['/o.mp4', '/o.mov', '/o.m4v']) expect((await run(['-i', '/in.srt', '-c:s', 'mov_text', '-fflags', '+bitexact', out], files)).exitCode, out).toBe(0);
    expect(files['/o.mp4']!.slice(4, 8)).toBe('ftyp');
    expect(files['/o.mov']!.includes('text')).toBe(true);
    const back = await run(['-i', '/o.mp4', '/back.srt'], files);
    expect(back.exitCode, JSON.stringify(back.diagnostics)).toBe(0);
    expect(files['/back.srt']).toBe('1\n00:00:01,000 --> 00:00:02,000\n<b>bold</b>\n\n2\n00:00:03,000 --> 00:00:04,000\nplain\n\n');
  });
  it('fails like Native (status, no output) where the MOV family or the text muxers reject the stream', async () => {
    for (const [args, status, message] of [
      [['-i', '/in.srt', '/o.mp4'], 234, 'Output file does not contain any stream'], [['-i', '/in.srt', '-c:s', 'copy', '/o.mp4'], 234, 'Could not write header (incorrect codec parameters ?): Invalid argument'],
      [['-i', '/in.srt', '-map', '0', '/o.mov'], 8, 'Error opening output files: Encoder not found'], [['-i', '/in.srt', '-c:s', 'mov_text', '/o.srt'], 234, 'Could not write header (incorrect codec parameters ?): Invalid argument'],
      [['-i', '/in.srt', '-c:s', 'mov_text', '/o.vtt'], 234, 'Could not write header (incorrect codec parameters ?): Invalid argument'],
    ] as const) {
      const result = await run([...args]);
      expect(result.exitCode, args.join(' ')).toBe(status);
      expect(result.diagnostics.at(-1)?.message, args.join(' ')).toBe(message);
      expect(result.writes, args.join(' ')).toEqual([]);
    }
  });
  it('refuses 3gp/3g2/psp, Matroska, unported metadata and input seeking before any output', async () => {
    const files: Record<string, string> = {'/in.srt': srt};
    await run(['-i', '/in.srt', '-c:s', 'mov_text', '-fflags', '+bitexact', '/sub.mp4'], files);
    for (const [args, pattern] of [
      [['-i', '/in.srt', '-c:s', 'mov_text', '/o.3gp'], /3gp/], [['-i', '/in.srt', '-c:s', 'mov_text', '-f', '3g2', '/o.mp4'], /3g2/], [['-i', '/in.srt', '-c:s', 'mov_text', '/o.mkv'], /Matroska/],
      [['-i', '/in.srt', '-c:s', 'mov_text', '-metadata:s:s:0', 'handler_name=x', '/o.mp4'], /language/], [['-ss', '1', '-i', '/sub.mp4', '/o.srt'], /Input -ss/],
      [['-i', '/sub.mp4', '-map', '0', '-c', 'copy', '/o.psp'], /3gp, 3g2 and psp|MP4 format/], [['-i', '/sub.mp4', '-c:s', 'mov_text', '/o.mov'], /MP4 encoding/],
    ] as const) {
      const result = await run([...args], {...files});
      expect(result.exitCode, args.join(' ')).toBe(1);
      expect(result.diagnostics.at(-1)?.message, args.join(' ')).toMatch(pattern);
      expect(result.writes, args.join(' ')).toEqual([]);
    }
  });
  it('stops at cancellation before the output is committed', async () => {
    const controller = new AbortController(), fs = memoryFs({'/in.srt': srt});
    controller.abort(new Error('stop'));
    const result = await new FFmpeg({filesystem: fs, backend: createMediaBackend(), budget: {maxResidentBytes: 1 << 24, maxBufferBytes: 1 << 16, maxPendingPackets: 8, maxCpuTimeMs: 10000}}).exec(['-y', '-i', '/in.srt', '-c:s', 'mov_text', '/o.mp4'], {signal: controller.signal});
    expect(result.exitCode).not.toBe(0);
    expect(fs.writes).toEqual([]);
  });
});
