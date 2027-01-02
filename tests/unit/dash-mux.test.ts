import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseArgv} from '@edge-ffmpeg/cli';
import type {Mp4MuxTrack,Mp4TrackInfo,MovVariantStream,MovFragmentPiece} from '@edge-ffmpeg/containers';
import {DashMovWriter,dashStyp} from '../../packages/containers/src/mp4/dash-fragment.js';
import {DashMuxer,fillDashTemplate,dashTime,strireplace,xmlEscape} from '../../packages/avformat/src/dash-mux.js';
import type {DashStream} from '../../packages/avformat/src/dash-mux.js';
import {preflightDashCopy,wantsDashMux,interleaveDashPackets} from '../../packages/avformat/src/dash-copy.js';

const context = {budget: {maxResidentBytes: 1 << 26, maxBufferBytes: 1 << 16, maxPendingPackets: 8, maxCpuTimeMs: 1000}} as unknown as BackendContext;

/** Naive restatement of ff_dash_fill_tmpl_params: scan identifiers left to right with regular expressions. */
function naiveTemplate(template: string, rep: number, number: number, bandwidth: number, time: bigint): string {
  let out = '';
  for (let i = 0; i < template.length;) {
    if (template[i] !== '$') { out += template[i++]; continue; }
    const rest = template.slice(i);
    let m: RegExpExecArray | null;
    if (rest.startsWith('$$')) { out += '$'; i += 2; continue; }
    if (rest.startsWith('$RepresentationID$')) { out += rep; i += 18; continue; }
    if ((m = /^\$(Number|Bandwidth|Time)(?:\$|%0(\d)d\$)/.exec(rest))) {
      const value = m[1] === 'Number' ? BigInt(number) : m[1] === 'Bandwidth' ? BigInt(bandwidth) : time;
      const width = m[2] ? Number(m[2]) : 0, digits = (value < 0n ? -value : value).toString();
      out += value < 0n ? '-' + digits.padStart(width - 1, '0') : digits.padStart(width, '0');
      i += m[0].length;
      continue;
    }
    out += '$';
    i++;
  }
  return out;
}

it('fills DASH segment name templates like a naive restatement of ff_dash_fill_tmpl_params', () => {
  const templates = ['init-stream$RepresentationID$.m4s', 'chunk-stream$RepresentationID$-$Number%05d$.m4s', '$Time$-$Bandwidth$', '$Time%09d$/$Number%1d$', 'a$$b$$$Number$', '$Number%10d$', '$Number%0xd$', '$Nope$', '$Number', '$', 'x$RepresentationID', '$Bandwidth%03d$$Time%02d$'];
  for (const template of templates) for (const [rep, number, bandwidth, time] of [[0, 1, 84600, 0n], [3, 12345, -7, -1024n], [12, 0, 0, 123456789012n]] as const)
    expect(fillDashTemplate(template, rep, number, bandwidth, time), template).toBe(naiveTemplate(template, rep, number, bandwidth, time));
  // The 1024-byte buffer keeps 1023 characters.
  expect(fillDashTemplate('a'.repeat(1030) + '$Number$', 0, 1, 0, 0n)).toHaveLength(1023);
  expect(fillDashTemplate('a'.repeat(1020) + '$Number%05d$', 0, 7, 0, 0n)).toBe('a'.repeat(1020) + '000');
});

it('formats manifest durations with write_time and replaces $ext$ case-insensitively', () => {
  const naive = (us: bigint) => { const s = Number(us / 1000000n), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return 'PT' + (h ? h + 'H' : '') + (h || m ? m + 'M' : '') + (s % 60) + '.' + Number(us % 1000000n / 100000n) + 'S'; };
  for (const value of [0n, 99999n, 100000n, 2400000n, 59999999n, 60000000n, 3599900000n, 3600000000n, 7384567890n, 4800000n]) expect(dashTime(value)).toBe(naive(value));
  expect(strireplace('init.$EXT$.$ext$.$Ext$', '$ext$', 'm4s')).toBe('init.m4s.m4s.m4s');
  expect(strireplace('no-ext', '$ext$', 'mp4')).toBe('no-ext');
  expect(xmlEscape(`a&b<c>d'e"f`)).toBe('a&amp;b&lt;c&gt;d&apos;e&quot;f');
});

function track(type: 'video' | 'audio', den: bigint, samples: {dts: bigint; pts: bigint; duration: number; key: boolean; size: number}[]): Mp4MuxTrack {
  const info = {index: 0, id: 1, type, codecTag: type === 'video' ? 'avc1' : 'mp4a', width: type === 'video' ? 64 : 0, height: type === 'video' ? 48 : 0, timeBase: {num: 1n, den}, duration: 0n, sampleCount: BigInt(samples.length), sampleEntry: new Uint8Array(0), ...(type === 'audio' ? {sampleRate: Number(den)} : {})} as unknown as Mp4TrackInfo;
  let position = 44n;
  return {info, samples: samples.map(sample => { const out = {size: sample.size, position, dts: sample.dts, pts: sample.pts, duration: sample.duration, flags: sample.key ? 1 : 0, ...(type === 'audio' ? {sourceSkipSamples: null} : {})}; position += BigInt(sample.size); return out; })};
}
const avc = Uint8Array.from([1, 0x42, 0xc0, 0x0b, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0xc0, 0x0b, 1, 0, 2, 0x68, 0xce]);
const videoStream: MovVariantStream = {codec: 'h264', tag: 'avc1', extradata: avc, bitRate: 80000n, width: 64, height: 48, compressorName: new Uint8Array(0)};
const audioStream: MovVariantStream = {codec: 'aac', tag: 'mp4a', extradata: Uint8Array.from([0x11, 0x90]), bitRate: 24000n, width: 0, height: 0, compressorName: new Uint8Array(0), channels: 2, sampleRate: 48000, frameSize: 1024};
const be32 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at);
const be64 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getBigUint64(at);
/** Child boxes of a box body as [type, offset, size]. */
function boxes(b: Uint8Array, start = 0, end = b.length): [string, number, number][] {
  const out: [string, number, number][] = [];
  for (let at = start; at + 8 <= end;) { const size = be32(b, at); out.push([String.fromCharCode(...b.subarray(at + 4, at + 8)), at, size]); at += size; }
  return out;
}
const find = (b: Uint8Array, path: string[], start = 0, end = b.length): number => {
  const [head, ...rest] = path;
  for (const [type, at, size] of boxes(b, start, end)) if (type === head) return rest.length ? find(b, rest, at + (type === 'stsd' ? 16 : 8), at + size) : at;
  throw Error('missing ' + path.join('/'));
};

it('writes the delayed ftyp+moov init segment with an edit list and sidx+moof+mdat fragments like a naive restatement', () => {
  // B-frames: dts starts at -2 frames, pts at 0, so the elst media time is 2 frames and the trun carries cts offsets.
  const frame = 512, samples = [
    {dts: -1024n, pts: 0n, duration: frame, key: true, size: 100}, {dts: -512n, pts: 1536n, duration: frame, key: false, size: 30},
    {dts: 0n, pts: 512n, duration: frame, key: false, size: 20}, {dts: 512n, pts: 1024n, duration: frame, key: false, size: 21},
    {dts: 1024n, pts: 2048n, duration: frame, key: true, size: 90}, {dts: 1536n, pts: 3584n, duration: frame, key: false, size: 31},
    {dts: 2048n, pts: 2560n, duration: frame, key: false, size: 22}, {dts: 2560n, pts: 3072n, duration: frame, key: false, size: 23},
  ];
  const plan = track('video', 12800n, samples), writer = new DashMovWriter(plan, videoStream, {bitexact: true, maxMetadataBytes: 1 << 20});
  const packet = (i: number) => ({ref: {stream: 0, sample: i}, dts: samples[i]!.dts, pts: samples[i]!.pts, duration: BigInt(samples[i]!.duration), size: samples[i]!.size, key: samples[i]!.key, discard: false, discardPadding: null});
  writer.write(packet(0));
  const [ftyp, moov] = writer.flush() as Uint8Array[];
  expect(String.fromCharCode(...ftyp!.subarray(4))).toBe('ftypiso5\0\0\x02\0iso5iso6mp41');
  const elst = find(moov!, ['moov', 'trak', 'edts', 'elst']);
  // One entry: duration 0 (fragmented), media time -start_dts, rate 1.0.
  expect([...moov!.subarray(elst + 8, elst + 28)]).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 4, 0, 0, 1, 0, 0]);
  const mvhd = find(moov!, ['moov', 'mvhd']), tkhd = find(moov!, ['moov', 'trak', 'tkhd']);
  expect([be32(moov!, mvhd + 20), be32(moov!, mvhd + 24), be32(moov!, mvhd + 104), be32(moov!, tkhd + 28)]).toEqual([12800, 0, 2, 0]);
  // Second fragment after the init flush: samples 1..3 join sample 0.
  for (let i = 1; i < 4; i++) writer.write(packet(i));
  const first = writer.flush();
  // Naive restatement of the fragment: sidx, moof (mfhd 1, tfhd default-base-is-moof, tfdt, trun with cts), mdat.
  const [sidx, moof, mdat] = first as Uint8Array[];
  const payload = samples.slice(0, 4).reduce((sum, s) => sum + s.size, 0);
  expect(be32(mdat!, 0)).toBe(payload + 8);
  expect(first.slice(3)).toEqual([0, 1, 2, 3].map(sample => ({stream: 0, sample})));
  // sidx: earliest presentation time 0, referenced size moof+mdat, duration end_pts - 0 = max(pts + duration).
  expect(be32(sidx!, 16)).toBe(12800);
  expect(be64(sidx!, 20)).toBe(0n);
  expect(be32(sidx!, 40) & 0x7fffffff).toBe(moof!.length + 8 + payload);
  expect(be32(sidx!, 44)).toBe(1536 + 512);
  expect([be64(sidx!, 28), be32(sidx!, 36), be32(sidx!, 48)]).toEqual([0n, 1, 0x80000000]);
  expect(be32(moof!, find(moof!, ['moof', 'mfhd']) + 12)).toBe(1);
  const tfhd = find(moof!, ['moof', 'traf', 'tfhd']), tfdt = find(moof!, ['moof', 'traf', 'tfdt']), trun = find(moof!, ['moof', 'traf', 'trun']);
  expect(be32(moof!, tfhd + 8) & 0xffffff).toBe(0x020038);
  expect(be64(moof!, tfdt + 12)).toBe(0n);
  expect([be32(moof!, trun + 8) & 0xffffff, be32(moof!, trun + 12), be32(moof!, trun + 16)]).toEqual([0xa05, 4, moof!.length + 8]);
  const ctsOf = (i: number) => be32(moof!, trun + 20 + 4 + i * 8 + 4);
  expect([0, 1, 2, 3].map(ctsOf)).toEqual([1024, 2048, 512, 512]);
  // Third fragment: the first packet's pts is rewritten to keep its cts at end_pts - dts (dash sidx), here 2048 - 1024.
  for (let i = 4; i < 8; i++) writer.write(packet(i));
  const [sidx2, moof2] = writer.flush() as Uint8Array[];
  expect(be32(moof2!, find(moof2!, ['moof', 'mfhd']) + 12)).toBe(2);
  const trun2 = find(moof2!, ['moof', 'traf', 'trun']), tfdt2 = find(moof2!, ['moof', 'traf', 'tfdt']);
  expect(be64(moof2!, tfdt2 + 12)).toBe(2048n);
  expect(be32(moof2!, trun2 + 20 + 4 + 4)).toBe(2048 - 1024);
  expect(be64(sidx2!, 20)).toBe(2048n);
  expect(writer.flush()).toEqual([]);
  expect(dashStyp()).toEqual(Uint8Array.from([0, 0, 0, 24, ...Array.from('stypmsdh', c => c.charCodeAt(0)), 0, 0, 0, 0, ...Array.from('msdhmsix', c => c.charCodeAt(0))]));
});

/** A synthetic representation of fixed-size samples with the given key flags. */
function representation(type: 'video' | 'audio', den: bigint, frame: number, count: number, key: (i: number) => boolean, start = 0n) {
  const samples = Array.from({length: count}, (_, i) => ({dts: start + BigInt(i * frame), pts: start + BigInt(i * frame), duration: frame, key: key(i), size: 10 + i}));
  return track(type, den, samples);
}
const streamOf = (type: 'video' | 'audio', den: bigint, bitRate: bigint): DashStream => ({type, den, bitRate, codecs: type === 'video' ? 'avc1.42c00b' : 'mp4a.40.2', width: 64, height: 48, sampleAspectRatio: {num: 0, den: 1}, avgFrameRate: {num: 25, den: 1}, fieldOrderUnknown: false, sampleRate: 48000, channels: 2});

it('cuts segments at keyframes past seg_duration, flushes audio with video keyframes and compacts the SegmentTimeline', () => {
  // Video 25 fps in 1/1000 with a keyframe every 10 frames; audio 48 kHz, 1024-sample frames.
  const video = representation('video', 1000n, 40, 50, i => i % 10 === 0), audio = representation('audio', 48000n, 1024, 94, () => true, -1024n);
  const plans = [video, audio], refs = interleaveDashPackets(plans, [...plans.flatMap((plan, stream) => plan.samples.map((_, sample) => ({stream, sample})))].sort((a, b) => Number(plans[a.stream]!.samples[a.sample]!.dts) / Number(plans[a.stream]!.info.timeBase.den) - Number(plans[b.stream]!.samples[b.sample]!.dts) / Number(plans[b.stream]!.info.timeBase.den)));
  const muxer = new DashMuxer('/out/x.mpd', {segDuration: 350000n, useTemplate: true, useTimeline: true, singleFile: false, initSegName: 'init-$RepresentationID$.$ext$', mediaSegName: 'seg-$RepresentationID$-$Number$.$ext$'},
    [streamOf('video', 1000n, 80000n), streamOf('audio', 48000n, 0n)], [new DashMovWriter(video, videoStream, {bitexact: true, maxMetadataBytes: 1 << 20}), new DashMovWriter(audio, audioStream, {bitexact: true, maxMetadataBytes: 1 << 20})], (stream, sample) => plans[stream]!.samples[sample]!.size);
  for (const ref of refs) { const s = plans[ref.stream]!.samples[ref.sample]!; muxer.packet({stream: ref.stream, ref, dts: s.dts, pts: s.pts, duration: BigInt(s.duration), size: s.size, key: (s.flags & 1) === 1, discard: false, discardPadding: null}); }
  const mpd = muxer.finish();
  // Video: keyframes every 400 ms (>= 350 ms), five segments of 400 ms: one S with r=4.
  expect(mpd).toContain('<S t="0" d="400" r="4" />');
  // Audio is a keyframe on every packet, so it cuts itself once pts - start_pts reaches 350 ms (16800 ticks): the first segment
  // runs from -1024 to 16384 (the negative start is trimmed by the edit list), then 17 frames (17408) each, and the rest.
  // The video cut at each 400 ms keyframe does not flush audio again, because audio's segment index is already ahead.
  expect(mpd).toContain('<S t="0" d="16384" />\n\t\t\t\t\t\t<S d="17408" r="3" />\n\t\t\t\t\t\t<S d="9216" />');
  expect(muxer.files).toHaveLength(2 + 5 + 6);
  expect(muxer.files.slice(0, 2).map(file => file.path)).toEqual(['/out/init-0.m4s', '/out/init-1.m4s']);
  expect(muxer.files.map(file => file.path).filter(path => path.startsWith('/out/seg-0-'))).toEqual([1, 2, 3, 4, 5].map(n => '/out/seg-0-' + n + '.m4s'));
  const bytes = muxer.files.filter(file => /\/(init-1|seg-1-)/.test(file.path)).reduce((sum, file) => sum + file.pieces.reduce((total, piece: MovFragmentPiece) => total + (piece instanceof Uint8Array ? piece.length : audio.samples[piece.sample]!.size), 0), 0);
  expect(mpd).toContain(`mediaPresentationDuration="PT2.0S"`);
  expect(mpd).toContain(`bandwidth="${Math.trunc(bytes * 8 * 1e6 / 2000000)}" audioSamplingRate="48000"`);
  expect(mpd).toContain('minBufferTime="PT0.8S"');
  expect(mpd).toContain('<S t="0" d="');
});

it('writes SegmentList byte ranges for single_file and duration templates without a timeline', () => {
  const video = representation('video', 1000n, 40, 30, i => i % 5 === 0);
  const run = (singleFile: boolean, useTemplate: boolean) => {
    const muxer = new DashMuxer('/o/m.mpd', {segDuration: 200000n, useTemplate, useTimeline: false, singleFile, initSegName: 'i$RepresentationID$.$ext$', mediaSegName: 'c$RepresentationID$_$Number$.$ext$'}, [streamOf('video', 1000n, 1000n)], [new DashMovWriter(video, videoStream, {bitexact: true, maxMetadataBytes: 1 << 20})], (_, sample) => video.samples[sample]!.size);
    for (const [sample, s] of video.samples.entries()) muxer.packet({stream: 0, ref: {stream: 0, sample}, dts: s.dts, pts: s.pts, duration: BigInt(s.duration), size: s.size, key: (s.flags & 1) === 1, discard: false, discardPadding: null});
    return {mpd: muxer.finish(), files: muxer.files};
  };
  const single = run(true, false), size = (piece: MovFragmentPiece) => piece instanceof Uint8Array ? piece.length : video.samples[piece.sample]!.size;
  expect(single.files.map(file => file.path)).toEqual(['/o/m-stream0.mp4']);
  // Naive restatement: init range, then six segments (sidx first, so indexRange is the 52-byte sidx).
  const pieces = single.files[0]!.pieces, init = size(pieces[0]!) + size(pieces[1]!);
  expect(single.mpd).toContain(`<BaseURL>m-stream0.mp4</BaseURL>\n\t\t\t\t<SegmentList timescale="1000000" duration="200000" startNumber="1">\n\t\t\t\t\t<Initialization range="0-${init - 1}" />\n`);
  let at = init, index = 2;
  for (let segment = 0; segment < 6; segment++) {
    let length = 0;
    const start = index;
    do { length += size(pieces[index]!); index++; } while (index < pieces.length && !(pieces[index] instanceof Uint8Array && String.fromCharCode(...(pieces[index] as Uint8Array).subarray(4, 8)) === 'sidx'));
    expect(single.mpd).toContain(`<SegmentURL mediaRange="${at}-${at + length - 1}" indexRange="${at}-${at + 51}" />`);
    expect(size(pieces[start]!)).toBe(52);
    at += length;
  }
  const template = run(false, true);
  expect(template.mpd).toContain('<SegmentTemplate timescale="1000000" duration="200000" initialization="i$RepresentationID$.m4s" media="c$RepresentationID$_$Number$.m4s" startNumber="1">\n\t\t\t\t</SegmentTemplate>');
  expect(template.files.map(file => file.path)).toEqual(['/o/i0.m4s', ...Array.from({length: 6}, (_, i) => `/o/c0_${i + 1}.m4s`)]);
  const list = run(false, false);
  expect(list.mpd).toContain('<Initialization sourceURL="i0.m4s" />\n\t\t\t\t\t<SegmentURL media="c0_1.m4s" />');
});

it('orders packets like ff_interleave_packet_per_dts: exact dts ties by stream index and the 10 s delta flush', () => {
  const a = representation('video', 1000n, 1000, 15, () => true), b = representation('audio', 100n, 50, 4, () => true);
  // Demuxer order: all of stream 0 first (a badly interleaved file), then stream 1.
  const order = interleaveDashPackets([a, b], [...a.samples.map((_, sample) => ({stream: 0, sample})), ...b.samples.map((_, sample) => ({stream: 1, sample}))]);
  // Stream 1 is absent until the end, so stream 0 is released once its queue spans more than 10 s (at dts 11 s: 0 and 1 leave).
  const naive: string[] = [];
  const queue = a.samples.map((_, i) => i);
  let released = 0;
  for (let i = 0; i < a.samples.length; i++) while (i - released > 10) naive.push('0:' + released++);
  const rest = [...queue.slice(released).map(i => ({key: i * 1000, s: 0, i})), ...b.samples.map((_, i) => ({key: i * 500, s: 1, i}))].sort((x, y) => x.key - y.key || x.s - y.s);
  naive.push(...rest.map(p => p.s + ':' + p.i));
  expect(order.map(ref => ref.stream + ':' + ref.sample)).toEqual(naive);
});

it('parses dash AVOptions like opt.c, refuses unsupported forms and routes only dash outputs', () => {
  const preflight = (args: string[]) => preflightDashCopy(parseArgv(['-i', '/in.mp4', '-c', 'copy', ...args, '/out/a.mpd']), context);
  const options = preflight(['-seg_duration', '1.5', '-use_template', 'Yes', '-use_timeline', ' +0', '-single_file', 'OFF', '-window_size', '0.4', '-extra_window_size', 'max']).options;
  expect(options).toMatchObject({segDuration: 1500000n, useTemplate: true, useTimeline: false, singleFile: false});
  expect(preflight(['-single_file_name', 'a.$ext$']).options).toMatchObject({singleFile: true, useTemplate: false, singleFileName: 'a.$ext$'});
  expect(preflight(['-use_template', '']).options.useTemplate).toBe(false);
  const fails = (args: string[], message: string, exitCode: number) => {
    let error: unknown;
    try { preflight(args); } catch (caught) { error = caught; }
    expect((error as Error).message, args.join(' ')).toBe(message);
    expect((error as {exitCode: number}).exitCode, args.join(' ')).toBe(exitCode);
  };
  fails(['-use_template', '1 '], 'Unable to parse "use_template" option value "1 " as boolean', 234);
  fails(['-use_template', '+'], 'Unable to parse "use_template" option value "+" as boolean', 234);
  fails(['-write_prft', '-2'], 'Unable to parse "write_prft" option value "-2" as boolean', 234);
  // `int n = strtol(val, &end, 10)`: naive restatement with a 64-bit long saturating, then wrapping to 32 bits.
  const strtolInt = (text: string) => {
    const digits = text.trim().replace(/^\+/, ''), negative = digits.startsWith('-');
    let long = 0n;
    for (const c of negative ? digits.slice(1) : digits) long = long * 10n + BigInt(c.charCodeAt(0) - 48);
    if (negative) long = -long;
    if (long > 9223372036854775807n) long = 9223372036854775807n;
    if (long < -9223372036854775808n) long = -9223372036854775808n;
    let low = Number(long & 0xffffffffn);
    if (low >= 2 ** 31) low -= 2 ** 32;
    return low;
  };
  for (const value of ['4294967296', '4294967297', ' +4294967296', '-4294967295', '8589934593', '-9223372036854775809', '-99999999999999999999']) {
    expect([0, 1], value).toContain(strtolInt(value));
    expect(preflight(['-use_template', value]).options.useTemplate, value).toBe(strtolInt(value) === 1);
  }
  for (const value of ['4294967295', '2147483648', '9223372036854775807', '9223372036854775808', '99999999999999999999']) fails(['-use_template', value], `Unable to parse "use_template" option value "${value}" as boolean`, 234);
  // write_prft [-1, 1]: LONG_MAX wraps to -1 (the default), which is accepted; 2^32 + 1 wraps to 1 and is refused.
  for (const value of ['4294967295', '9223372036854775807', '99999999999999999999']) { expect(strtolInt(value), value).toBe(-1); preflight(['-write_prft', value]); }
  fails(['-write_prft', '4294967297'], 'DASH producer reference time (-write_prft) is not supported', 1);
  fails(['-write_prft', '2147483648'], 'Unable to parse "write_prft" option value "2147483648" as boolean', 234);
  fails(['-seg_duration', '-0.5'], "Value -0.500000 for parameter 'seg_duration' out of range [0 - 2147.48]", 222);
  fails(['-window_size', '2147483648'], "Value 2147483648.000000 for parameter 'window_size' out of range [0 - 2.14748e+09]", 222);
  // A repeated key keeps its last value in the first key's dictionary slot.
  fails(['-seg_duration', 'x', '-window_size', '-1', '-seg_duration', 'y'], "Value -1.000000 for parameter 'window_size' out of range [0 - 2.14748e+09]", 222);
  fails(['-streaming', '1'], 'DASH streaming mode (-streaming 1) is not supported; only static VOD manifests are', 1);
  fails(['-write_prft', 'auto', '-dash_segment_type', 'webm'], 'DASH WebM segments (-dash_segment_type webm) are not supported', 1);
  expect(wantsDashMux(parseArgv(['-i', '/a.mp4', '/b.MPD']))).toBe(true);
  expect(wantsDashMux(parseArgv(['-i', '/a.mp4', '-f', 'dash', '/b']))).toBe(true);
  expect(wantsDashMux(parseArgv(['-i', '/a.mp4', '-seg_duration', '2', '/b.mp4']))).toBe(true);
  expect(wantsDashMux(parseArgv(['-i', '/a.mp4', '-f', 'hls', '-method', 'PUT', '/b.m3u8']))).toBe(false);
  expect(wantsDashMux(parseArgv(['-i', '/a.mp4', '-f', 'mp4', '/b.mpd']))).toBe(false);
  expect(() => preflightDashCopy(parseArgv(['-i', '/a.mp4', '-seg_duration', '2', '/b.mp4']), context)).toThrow('Option -seg_duration requires the dash output format');
  expect(() => preflightDashCopy(parseArgv(['-seg_duration', '2', '-i', '/a.mp4', '/b.mpd']), context)).toThrow('DASH muxer option -seg_duration is an output option');
  expect(() => preflightDashCopy(parseArgv(['-i', '/a.mp4', '-i', '/c.mp4', '/b.mpd']), context)).toThrow('one input and one output');
  expect(() => preflightDashCopy(parseArgv(['-i', '/a.mp4', '-c', 'copy', '-f', 'dash', 'relative.mpd']), context)).toThrow('absolute virtual paths');
});

it('fails a missing input and an empty budget without publishing anything', async () => {
  const opened: string[] = [];
  const filesystem = {async openRead(): Promise<never> { throw Error('no input'); }, async openWrite(path: string): Promise<never> { opened.push(path); throw Error('unexpected'); }};
  const result = await new FFmpeg({backend: createMediaBackend(), budget: {maxResidentBytes: 1 << 24, maxBufferBytes: 65536, maxPendingPackets: 8, maxCpuTimeMs: 1000}, filesystem}).exec(['-i', '/in.mp4', '-c', 'copy', '/out/a.mpd']);
  expect(result.exitCode).not.toBe(0);
  expect(opened).toEqual([]);
  const tiny = await new FFmpeg({backend: createMediaBackend(), budget: {maxResidentBytes: 4096, maxBufferBytes: 4096, maxPendingPackets: 8, maxCpuTimeMs: 1000}, filesystem}).exec(['-i', '/in.mp4', '-c', 'copy', '/out/a.mpd']);
  expect(String((tiny.error as Error).message)).toMatch(/budget/);
});
