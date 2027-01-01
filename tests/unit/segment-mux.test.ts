import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseArgv} from '@edge-ffmpeg/cli';
import {SegmentMuxer,SegmentMuxError,SegmentRefusal,applySegmentOptions,avBasename,csvEscape,ffconcatEscape,formatFixed6,initSegmentOptions,matchExtension,parseSegmentBool,parseSegmentDuration,parseSegmentFrames,parseSegmentNumber,parseSegmentTimes,refuseUnportedSegmentSettings,segmentFrameFilename,segmentListEntryText,segmentOptionDictionary,selectReferenceStream,LIST_TYPE_CSV,LIST_TYPE_FFCONCAT,LIST_TYPE_FLAT,LIST_TYPE_M3U8,LIST_TYPE_EXT} from '../../packages/avformat/src/segment-mux.js';
import type {SegmentOptions,SegmentStream} from '../../packages/avformat/src/segment-mux.js';
import {chainSegment,preflightSegmentOutput,segmentOutputRequested} from '../../packages/avformat/src/segment-output.js';

const TB = {num: 1n, den: 90000n};
const options = (overrides: Partial<SegmentOptions> = {}): SegmentOptions => ({referenceStream: 'auto', format: null, list: null, listType: LIST_TYPE_FLAT, listFlags: 1, listSize: 0, entryPrefix: null,
  time: 2000000n, timeDelta: 0n, minSegDuration: 0n, times: null, frames: null, wrap: 0, startNumber: 0, wrapNumber: 0, breakNonKeyframes: false, resetTimestamps: false, writeEmpty: false, ...overrides});

it('expands %d templates like a naive printf restatement of ff_bprint_get_frame_filename', () => {
  const naive = (path: string, n: number): string | null => {
    const parts = path.split('%%');
    let found = 0;
    const out = parts.map(part => part.replace(/%(\d*)(.)/g, (_all, width: string, conversion: string) => {
      if (conversion !== 'd') { found = -99; return ''; }
      found++;
      return String(n).padStart(Number(width || 0), '0');
    }));
    return found === 1 ? out.join('%') : null;
  };
  for (const path of ['/o/s%d.ts', '/o/s%03d.ts', '/o/a%%b%5d.ts', '/o/%d', '/o/plain.ts', '/o/a%d%d.ts', '/o/a%x.ts', '/o/%%d.ts', '/o/x%012d-y.ts'])
    for (const n of [0, 7, 123, 99999, 2147483647]) expect(segmentFrameFilename(path, n), path + ' ' + n).toBe(naive(path, n));
  expect(segmentFrameFilename('/o/a%9999999999d.ts', 1)).toBeNull();
  expect(() => segmentFrameFilename('/o/a%99999d.ts', 1)).toThrow(SegmentRefusal);
  expect(avBasename('/a/b/c.ts')).toBe('c.ts');
  expect(avBasename('c.ts')).toBe('c.ts');
  expect(avBasename('')).toBe('.');
});

it('escapes list entries like print_csv_escaped_str and av_escape(backslash, whitespace)', () => {
  const naiveCsv = (text: string) => { let out = ''; for (const c of text) out += c === '"' ? '""' : c; return [...text].some(c => '",\n\r'.includes(c)) ? '"' + out + '"' : out; };
  const naiveConcat = (text: string) => [...text].map(c => (c === "'" || c === '\\' || c === ' ' || c === '\t' || c === '\n' || c === '\r' ? '\\' : '') + c).join('');
  for (const text of ['a.ts', 'a,b.ts', 'say "hi".ts', 'line\nbreak', "it's a\\dir\t/x.ts", ' lead', 'trail ', '', 'cr\r.ts'])
    { expect(csvEscape(text)).toBe(naiveCsv(text)); expect(ffconcatEscape(text)).toBe(naiveConcat(text)); }
  const entry = {index: 3, startTime: 1.5, endTime: 2.0078125, startPts: 0n, filename: 'a b,c.ts', lastDuration: 0n};
  expect(segmentListEntryText(LIST_TYPE_FLAT, entry)).toBe('a b,c.ts\n');
  expect(segmentListEntryText(LIST_TYPE_CSV, entry)).toBe('"a b,c.ts",1.500000,2.007812\n');
  expect(segmentListEntryText(LIST_TYPE_EXT, entry)).toBe('"a b,c.ts",1.500000,2.007812\n');
  expect(segmentListEntryText(LIST_TYPE_M3U8, entry)).toBe('#EXTINF:0.507812,\na b,c.ts\n');
  expect(segmentListEntryText(LIST_TYPE_FFCONCAT, entry)).toBe('file a\\ b,c.ts\n');
  expect(formatFixed6(Infinity)).toBe('inf');
  expect(formatFixed6(NaN)).toBe('nan');
  expect(formatFixed6(-2147483648)).toBe('-2147483648.000000');
});

it('parses the segment AVOptions like libavutil/opt.c', () => {
  expect(parseSegmentBool('x', 'TRUE')).toBe(true);
  expect(parseSegmentBool('x', 'Off')).toBe(false);
  expect(parseSegmentBool('x', ' 1')).toBe(true);
  expect(parseSegmentBool('x', '4294967296')).toBe(false); // strtol's long narrowed to int
  for (const bad of ['auto', '2', '-1', 'maybe', '', '1x']) expect(() => parseSegmentBool('reset_timestamps', bad)).toThrow(SegmentMuxError);
  try { parseSegmentBool('reset_timestamps', 'maybe'); } catch (error) {
    expect((error as SegmentMuxError).logged).toEqual(['Unable to parse "reset_timestamps" option value "maybe" as boolean', 'Error setting option reset_timestamps to value maybe.']);
    expect((error as SegmentMuxError).exitCode).toBe(234);
  }
  expect(parseSegmentNumber('segment_list_type', 'ffconcat')).toBe(LIST_TYPE_FFCONCAT);
  expect(parseSegmentNumber('segment_list_type', 'hls')).toBe(LIST_TYPE_M3U8);
  expect(parseSegmentNumber('segment_list_type', 'csv+ext-1')).toBe(3);
  expect(parseSegmentNumber('segment_list_type', 'default')).toBe(-1);
  expect(parseSegmentNumber('segment_list_size', 'max')).toBe(2147483647);
  expect(parseSegmentNumber('segment_list_size', '2.5')).toBe(2);
  expect(parseSegmentNumber('segment_list_size', '3.5')).toBe(4);
  expect(parseSegmentNumber('segment_list_flags', '-cache')).toBe(0);
  expect(parseSegmentNumber('segment_list_flags', '+live')).toBe(3);
  expect(parseSegmentNumber('segment_list_flags', 'live')).toBe(2);
  const failure = (name: string, value: string) => { try { parseSegmentNumber(name, value); } catch (error) { return [(error as SegmentMuxError).message, (error as SegmentMuxError).exitCode]; } return null; };
  expect(failure('segment_list_size', '-1')).toEqual(["Value -1.000000 for parameter 'segment_list_size' out of range [0 - 2.14748e+09]", 222]);
  expect(failure('segment_list_type', '5')).toEqual(["Value 5.000000 for parameter 'segment_list_type' out of range [-1 - 4]", 222]);
  expect(failure('segment_list_type', 'bogus')).toEqual(['Unable to parse "segment_list_type" option value "bogus"', 234]);
  expect(failure('segment_list_flags', '0.5')).toEqual(["Value 0.500000 for parameter 'segment_list_flags' is not a valid set of 32bit integer flags", 222]);
  expect(failure('segment_wrap', '1/0')).toEqual(["Value inf for parameter 'segment_wrap' out of range [0 - 2.14748e+09]", 222]);
  expect(parseSegmentDuration('segment_time', '1.5')).toBe(1500000n);
  expect(parseSegmentDuration('segment_time', '-00:01')).toBe(-1000000n);
  expect(() => parseSegmentDuration('segment_time_delta', '-1')).toThrow("Value -1.000000 for parameter 'segment_time_delta' out of range [0 - 9.22337e+12]");
  expect(() => parseSegmentDuration('segment_time', 'abc')).toThrow('Unable to parse "segment_time" option value "abc" as duration');
  // av_dict_set: a repeated key takes the last entry's slot; FLAGS values starting with +/- are appended.
  expect(segmentOptionDictionary([{name: 'a', value: '1'}, {name: 'b', value: '2'}, {name: 'c', value: '3'}, {name: 'a', value: '4'}])).toEqual([{name: 'c', value: '3'}, {name: 'b', value: '2'}, {name: 'a', value: '4'}]);
  expect(segmentOptionDictionary([{name: 'segment_list_flags', value: 'cache'}, {name: 'segment_list_flags', value: '+live'}])).toEqual([{name: 'segment_list_flags', value: 'cache+live'}]);
  const settings = applySegmentOptions([{name: '-segment_list_flags', value: '-cache'}, {name: '-segment_list_flags', value: '+live'}, {name: '-segment_start_number', value: '5'}]);
  expect([settings.listFlags, settings.startNumber]).toEqual([2, 5]);
  expect(() => applySegmentOptions([{name: '-segment_list_size', value: '-1'}, {name: '-segment_list_type', value: 'bogus'}])).toThrow('out of range');
});

it('checks seg_init options, times, frames and list types', () => {
  expect(parseSegmentTimes('1,2.5,00:00:03')).toEqual([1000000n, 2500000n, 3000000n]);
  expect(() => parseSegmentTimes('2,1')).toThrow('Specified time 1.000000 is smaller than the last time 2.000000');
  expect(() => parseSegmentTimes('1,,2')).toThrow('Empty time specification in times list 1,,2');
  expect(() => parseSegmentTimes(',1')).toThrow('Empty time specification');
  expect(() => parseSegmentTimes('x')).toThrow("Invalid time duration specification 'x' in times list x");
  expect(parseSegmentFrames('3, 7,+20')).toEqual([3, 7, 20]);
  expect(() => parseSegmentFrames('0')).toThrow("Invalid argument '0', must be a positive integer < INT_MAX");
  expect(() => parseSegmentFrames('3,x')).toThrow("Invalid argument 'x', must be a positive integer < INT_MAX");
  expect(() => parseSegmentFrames('5,3')).toThrow('Specified frame 3 is smaller than the last frame 5');
  expect(() => parseSegmentFrames('1,')).toThrow('Empty frame specification in frame list 1,');
  expect(() => parseSegmentFrames('2147483647')).toThrow('must be a positive integer < INT_MAX');
  const init = (list: readonly {name: string; value: string}[]) => initSegmentOptions(applySegmentOptions(list));
  expect(() => init([{name: '-segment_time', value: '1'}, {name: '-segment_frames', value: '3'}])).toThrow('mutually exclusive');
  expect(() => init([{name: '-segment_time', value: '0.3'}, {name: '-min_seg_duration', value: '0.9'}])).toThrow('min_seg_duration cannot be greater than segment_time');
  expect(init([{name: '-segment_times', value: '1'}, {name: '-min_seg_duration', value: '9'}]).minSegDuration).toBe(0n);
  expect(() => init([{name: '-segment_times', value: '-1,2'}])).toThrow(SegmentRefusal);
  for (const [list, type] of [['/l.CSV', LIST_TYPE_CSV], ['/l.ext', LIST_TYPE_EXT], ['/l.m3u8', LIST_TYPE_M3U8], ['/l.ffcat', LIST_TYPE_FFCONCAT], ['/l.ffconcat', LIST_TYPE_FFCONCAT], ['/l.txt', LIST_TYPE_FLAT], ['/l', LIST_TYPE_FLAT]] as const)
    expect(init([{name: '-segment_list', value: list}]).listType, list).toBe(type);
  expect(init([{name: '-segment_list', value: '/l.csv'}, {name: '-segment_list_type', value: 'm3u8'}]).listType).toBe(LIST_TYPE_M3U8);
  expect(matchExtension('/a/b.Ts', 'ts,m2t')).toBe(true);
  expect(matchExtension('/a/b', 'ts')).toBe(false);
  for (const [name, value] of [['-strftime', '1'], ['-segment_atclocktime', 'yes'], ['-increment_tc', '1'], ['-segment_header_filename', '/h'], ['-individual_header_trailer', '0'], ['-write_header_trailer', 'off'], ['-initial_offset', '2'], ['-segment_format_options', 'a=b']] as const)
    expect(() => refuseUnportedSegmentSettings(applySegmentOptions([{name, value}])), name).toThrow(SegmentRefusal);
  expect(() => refuseUnportedSegmentSettings(applySegmentOptions([{name: '-strftime', value: '0'}, {name: '-segment_clocktime_offset', value: '5'}]))).not.toThrow();
});

it('selects the reference stream like select_reference_stream', () => {
  const s = (types: SegmentStream['type'][], attached: number[] = []): SegmentStream[] => types.map((type, index) => ({type, timeBase: TB, attachedPic: attached.includes(index)}));
  expect(selectReferenceStream(s(['audio', 'video', 'video']), 'auto', () => false)).toBe(1);
  expect(selectReferenceStream(s(['audio', 'video', 'video'], [1]), 'auto', () => false)).toBe(2);
  expect(selectReferenceStream(s(['audio', 'video'], [1]), 'auto', () => false)).toBe(0);
  expect(selectReferenceStream(s(['data', 'subtitle']), 'auto', () => false)).toBe(1);
  expect(selectReferenceStream(s(['audio', 'audio']), '1', index => index === 1)).toBe(1);
  expect(() => selectReferenceStream(s(['audio']), 'v', () => false)).toThrow("Could not select stream matching identifier 'v'");
});

/**
 * A naive restatement of the time-based cut rule for one reference stream: cut before a key reference packet whose pts
 * reaches first_pts + segment_time * (number of segments so far + 1), microseconds rounded to nearest.
 */
function naiveCuts(packets: {stream: number; pts: bigint; key: boolean}[], time: bigint, reference: number): number[] {
  const cuts: number[] = [];
  let first: bigint | null = null, count = 0, inSegment = 0;
  packets.forEach((packet, index) => {
    const us = (packet.pts * 1000000n * 2n + 90000n) / (90000n * 2n);
    if (packet.stream === reference && first === null) first = us;
    if (packet.stream === reference && packet.key && inSegment > 0 && us >= time * BigInt(count + 1) + first!) { cuts.push(index); count++; inSegment = 0; }
    if (packet.stream === reference) inSegment++;
  });
  return cuts;
}

it('cuts segments like a naive restatement and keeps the list entries of segment_end', () => {
  let seed = 5;
  const random = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 0x100000000;
  for (let trial = 0; trial < 50; trial++) {
    const packets: {stream: number; pts: bigint; duration: bigint; key: boolean}[] = [];
    let video = BigInt(Math.floor(random() * 9000)), audio = video;
    for (let i = 0; i < 120; i++) {
      if (random() < 0.5) { packets.push({stream: 0, pts: video, duration: 3003n, key: random() < 0.2}); video += 3003n; }
      else { packets.push({stream: 1, pts: audio, duration: 1920n, key: true}); audio += 1920n; }
    }
    const time = BigInt(Math.floor(random() * 500000) + 100000);
    const muxer = new SegmentMuxer(options({time, list: '/l.csv', listType: LIST_TYPE_CSV}), '/o/s%02d.ts', [{type: 'video', timeBase: TB}, {type: 'audio', timeBase: TB}], 0);
    const cuts: number[] = [];
    packets.forEach((packet, index) => { if (muxer.packet(packet.stream, packet.pts, packet.duration, packet.key).cuts) cuts.push(index); });
    muxer.finish();
    expect(cuts).toEqual(naiveCuts(packets, time, 0));
    expect(muxer.files.map(file => file.url)).toEqual(Array.from({length: cuts.length + 1}, (_, i) => `/o/s${String(i).padStart(2, '0')}.ts`));
    const lines = muxer.list!.trimEnd().split('\n');
    expect(lines).toHaveLength(cuts.length + 1);
    // Entry i starts at the cut packet's pts (the first at 0) and the previous one ends at max(pts + duration) of its video.
    lines.forEach((line, i) => {
      const start = i === 0 ? 0 : Number(packets[cuts[i - 1]!]!.pts) * (1 / 90000);
      const mine = packets.slice(i === 0 ? 0 : cuts[i - 1], cuts[i] ?? packets.length).filter(packet => packet.stream === 0);
      let end = start;
      for (const packet of mine) { const value = Number(packet.pts + packet.duration) * (1 / 90000); if (value > end) end = value; }
      expect(line).toBe(`s${String(i).padStart(2, '0')}.ts,${formatFixed6(start)},${formatFixed6(end)}`);
    });
  }
});

it('numbers, wraps, windows and resets like segment_start and segment_end', () => {
  const streams: SegmentStream[] = [{type: 'video', timeBase: TB}];
  const run = (overrides: Partial<SegmentOptions>, count = 6) => {
    const muxer = new SegmentMuxer(options({time: 1000000n, ...overrides}), '/o/%d.ts', streams, 0);
    const offsets: bigint[] = [];
    for (let i = 0; i < count; i++) offsets.push(muxer.packet(0, BigInt(i) * 90000n + 45000n, 90000n, true).offset);
    muxer.finish();
    return {muxer, offsets};
  };
  const wrapped = run({wrap: 3, startNumber: 4, wrapNumber: 1, list: '/l.m3u8', listType: LIST_TYPE_M3U8});
  expect(wrapped.muxer.files.map(file => file.url)).toEqual(['/o/1.ts', '/o/2.ts', '/o/0.ts', '/o/1.ts', '/o/2.ts', '/o/0.ts']);
  // The first entry keeps index 0 (cur_entry starts zeroed); later ones are segment_idx + wrap * wrap_nb.
  expect(wrapped.muxer.list).toBe('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-ALLOW-CACHE:YES\n#EXT-X-TARGETDURATION:2\n' +
    '#EXTINF:1.500000,\n1.ts\n#EXTINF:1.000000,\n2.ts\n#EXTINF:1.000000,\n0.ts\n#EXTINF:1.000000,\n1.ts\n#EXTINF:1.000000,\n2.ts\n#EXTINF:1.000000,\n0.ts\n#EXT-X-ENDLIST\n');
  const windowed = run({list: '/l.txt', listType: LIST_TYPE_FLAT, listSize: 2});
  expect(windowed.muxer.list).toBe('4.ts\n5.ts\n');
  const concat = run({list: '/l.ffconcat', listType: LIST_TYPE_FFCONCAT, entryPrefix: 'a b/'}, 2);
  expect(concat.muxer.list).toBe('ffconcat version 1.0\nfile a\\ b/0.ts\nfile a\\ b/1.ts\n');
  expect(run({resetTimestamps: true}).offsets).toEqual([0n, -135000n, -225000n, -315000n, -405000n, -495000n]);
  expect(run({}).offsets.every(offset => offset === 0n)).toBe(true);
  // write_empty_segments: a gap crossing several split points leaves empty segments behind.
  const empty = new SegmentMuxer(options({time: 1000000n, writeEmpty: true, list: '/l.csv', listType: LIST_TYPE_CSV}), '/o/%d.ts', streams, 0);
  expect(empty.packet(0, 0n, 9000n, true).cuts).toBe(0);
  expect(empty.packet(0, 3n * 90000n + 100n, 9000n, true).cuts).toBe(3);
  empty.finish();
  // The sanitised end time applies only after a zero-duration reference packet; last_duration carries over empty cuts.
  expect(empty.list).toBe('0.ts,0.000000,0.100000\n1.ts,3.001111,3.001111\n2.ts,3.001111,3.001111\n3.ts,3.001111,3.101111\n');
  expect(() => SegmentMuxer.validateTemplate('/o/none.ts', 0, 0)).toThrow("Invalid segment filename template '/o/none.ts'");
});

it('releases packets through the inner interleaver like ff_interleave_packet_per_dts', () => {
  const p = (stream: number, dts: bigint) => ({packet: {stream}, dts});
  const packets = [p(0, -3000n), p(1, 0n), p(0, 0n), p(1, 1920n), p(0, 3000n)];
  expect(chainSegment(packets, 2, false)).toEqual({early: packets, rest: [], offset: 3000n});
  const chained = chainSegment(packets, 2, true);
  // The head leaves while both streams are queued (equal DTS: the lower stream first); the rest waits for the trailer.
  expect(chained.early).toEqual([packets[0], packets[2], packets[1], packets[3]]);
  expect(chained.rest).toEqual([packets[4]]);
  expect(chained.offset).toBe(3000n);
  const single = chainSegment([p(0, 5n), p(0, 6n)], 1, true);
  expect(single).toEqual({early: [p(0, 5n), p(0, 6n)], rest: [], offset: 0n});
  // More than max_interleave_delta (10 s) between the head and a stream's newest packet forces output.
  const late = chainSegment([p(0, 0n), p(0, 900001n)], 2, true);
  expect(late.early).toEqual([p(0, 0n)]);
});

it('routes segment requests and refuses before any I/O', async () => {
  const route = (argv: string[]) => segmentOutputRequested(parseArgv(argv));
  expect(route(['-i', '/a.mp4', '-f', 'segment', '/o%d.ts'])).toBe(true);
  expect(route(['-i', '/a.mp4', '-f', 'ssegment', '/o%d.ts'])).toBe(true);
  expect(route(['-i', '/a.mp4', '-segment_time', '1', '/o.ts'])).toBe(true);
  expect(route(['-i', '/a.mp4', '-strftime', '1', '/o%d.png'])).toBe(false);
  expect(route(['-i', '/a.mp4', '/o.ts'])).toBe(false);
  const plan = preflightSegmentOutput(parseArgv(['-y', '-i', '/a.mp4', '-c', 'copy', '-f', 'stream_segment', '-segment_list_size', '-1', '/o%d.ts']));
  expect(plan.muxer).toBe('stream_segment');
  expect(plan.settingsError?.exitCode).toBe(222);
  expect(plan.mpegts.overwrite).toBe(true);
  let opened = 0;
  const filesystem = {async openRead() { opened++; throw Error('unexpected'); }, async openWrite() { opened++; throw Error('unexpected'); }};
  for (const argv of [['-i', '/a.mp4', '-c', 'copy', '-f', 'segment', '/o%d.mp4'], ['-i', '/a.mp4', '-c', 'copy', '-f', 'segment', '-strftime', '1', '/o%d.ts'], ['-f', 'flac', '-i', '/a.flac', '-c', 'copy', '-f', 'segment', '/o%d.ts'], ['-ss', '1', '-i', '/a.mp4', '-c', 'copy', '-f', 'segment', '/o%d.ts'], ['-i', '/a.mp4', '-c', 'copy', '-f', 'segment', '-muxdelay', '0', '/o%d.ts'], ['-i', '/a.mp4', '-i', '/b.mp4', '-c', 'copy', '-f', 'segment', '/o%d.ts'], ['-i', '/a.mp4', '-segment_time', '1', '-c', 'copy', '/o.ts']]) {
    const result = await new FFmpeg({backend: createMediaBackend(), budget: {maxResidentBytes: 1 << 24, maxBufferBytes: 65536, maxPendingPackets: 8, maxCpuTimeMs: 1000}, filesystem}).exec(argv);
    expect(result.exitCode, argv.join(' ')).toBe(1);
  }
  expect(opened).toBe(0);
});
