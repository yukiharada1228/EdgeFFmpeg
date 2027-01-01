import {it,expect} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {loadHlsInputs,memoryFileSystem} from '../helpers/hls-mux.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';
import {runEdgeSegment,runNativeSegment,segmentDifference,SEGMENT_BUDGET} from '../helpers/segment-mux.js';

// The segment and stream_segment,ssegment muxers (libavformat/segment.c) around mpegts segments, by stream copy:
// every segment file and the segment list byte-identical to the pinned reference on the backend API, Native's
// failures with the same message and status (and nothing published here), and refusals before any output is opened.
const inputs = loadHlsInputs(), byId = new Map(inputs.map(row => [row.id, Buffer.from(row.input, 'base64')]));

async function compare(bytes: Uint8Array, args: string[], label: string, inputName = 'in.mp4'): Promise<'match' | 'failure'> {
  const native = runNativeSegment(bytes, args, inputName), {result, files} = await runEdgeSegment(bytes, args, SEGMENT_BUDGET, inputName);
  if (native.status) {
    // seg_init opens an incremental (flat/csv/ffconcat) list before select_reference_stream and the inner mpegts_init, so
    // Native can leave an empty list file behind; Edge publishes nothing on failure.
    for (const [name, data] of native.files) expect(!name.endsWith('.ts') && data.length === 0, label + ' leaves ' + name).toBe(true);
    expect(result.exitCode, label + native.stderr + JSON.stringify(result.diagnostics)).toBe(native.status);
    // Edge's final message is one of Native's error lines (without the log context prefix).
    expect(native.stderr.trim().split('\n').map(line => line.replace(/^\[[^\]]+\] /, '')), label).toContain(result.diagnostics.at(-1)?.message);
    expect(files.size, label).toBe(0);
    return 'failure';
  }
  expect(result.exitCode, label + JSON.stringify(result.diagnostics)).toBe(0);
  expect([...files.keys()].sort(), label).toEqual([...native.files.keys()].sort());
  expect([...result.outputs].sort(), label).toEqual([...native.files.keys()].sort());
  for (const [name, data] of native.files) if (!files.get(name)?.equals(data)) throw Error(label + ': ' + segmentDifference(name, files.get(name), data));
  return 'match';
}

/** Output options after -c copy; each set is run on every stored HLS fixture. */
const optionSets: string[][] = [
  ['-f', 'segment', '/out/seg%03d.ts'],
  ['-f', 'segment', '-segment_time', '0.5', '-segment_list', '/out/list.csv', '/out/seg%03d.ts'],
  ['-f', 'stream_segment', '-segment_time', '0.3', '-segment_list', '/out/list.m3u8', '/out/s%d.ts'],
  ['-f', 'ssegment', '-segment_time', '0.2', '-segment_list', '/out/list.ffconcat', '/out/p%02d.ts'],
  ['-f', 'segment', '-segment_time', '0.2', '-segment_list', '/out/list.txt', '-segment_list_size', '2', '/out/w%d.ts'],
  ['-f', 'segment', '-segment_time', '0.2', '-segment_list', '/out/list.m3u8', '-segment_list_size', '3', '-segment_list_flags', '-cache', '/out/w%d.ts'],
  ['-f', 'segment', '-segment_time', '0.25', '-reset_timestamps', '1', '-segment_list', '/out/list.csv', '/out/r%d.ts'],
  ['-f', 'segment', '-segment_time', '0.25', '-break_non_keyframes', '1', '-segment_list', '/out/list.csv', '/out/b%d.ts'],
  ['-f', 'segment', '-segment_time', '0.25', '-break_non_keyframes', 'on', '-reset_timestamps', 'true', '-segment_list', '/out/list.m3u8', '/out/br%d.ts'],
  ['-f', 'segment', '-segment_times', '0.3,0.31,1,2.5', '-segment_list', '/out/list.csv', '/out/t%d.ts'],
  ['-f', 'segment', '-segment_times', '0.1,0.2,0.3,1.5', '-write_empty_segments', '1', '-segment_list', '/out/list.csv', '/out/e%d.ts'],
  ['-f', 'segment', '-segment_time', '0.15', '-write_empty_segments', '1', '-segment_list', '/out/list.m3u8', '/out/e%d.ts'],
  ['-f', 'segment', '-segment_frames', '3,7,20', '-segment_list', '/out/list.csv', '/out/f%d.ts'],
  ['-f', 'segment', '-segment_frames', '2,5', '-break_non_keyframes', '1', '-reset_timestamps', '1', '-segment_list', '/out/list.ext', '/out/fb%d.ts'],
  ['-f', 'segment', '-segment_time', '1', '-segment_time_delta', '0.15', '-segment_list', '/out/list.csv', '/out/d%d.ts'],
  ['-f', 'segment', '-segment_time', '0.3', '-min_seg_duration', '0.2', '-segment_list', '/out/list.csv', '/out/m%d.ts'],
  ['-f', 'segment', '-segment_time', '0.2', '-segment_wrap', '3', '-segment_list', '/out/list.m3u8', '/out/wrap%d.ts'],
  ['-f', 'segment', '-segment_time', '0.2', '-segment_start_number', '7', '-segment_wrap', '4', '-segment_wrap_number', '2', '-segment_list', '/out/list.m3u8', '/out/n%03d.ts'],
  ['-f', 'segment', '-segment_time', '0.5', '-segment_list_entry_prefix', 'http://h/a,b"c/', '-segment_list', '/out/list.csv', '/out/x%d.ts'],
  ['-f', 'segment', '-segment_time', '0.5', '-segment_list_entry_prefix', "it's a\\dir\t/", '-segment_list', '/out/list.ffcat', '/out/y%d.ts'],
  ['-f', 'segment', '-segment_time', '0.5', '-segment_list_type', 'hls', '-segment_list', '/out/list.txt', '/out/h%d.ts'],
  ['-f', 'segment', '-segment_time', '0.5', '-segment_list_type', 'flat', '-segment_list', '/out/list.m3u8', '/out/h%d.ts'],
  ['-f', 'segment', '-segment_time', '0.5', '-segment_list_type', '1+1', '-segment_list_size', 'max/1e9', '-segment_list', '/out/list', '/out/h%d.ts'],
  ['-f', 'segment', '-reference_stream', 'a', '-segment_time', '0.4', '-segment_list', '/out/list.csv', '/out/ra%d.ts'],
  ['-f', 'segment', '-reference_stream', '1', '-segment_time', '0.4', '-break_non_keyframes', '1', '-segment_list', '/out/list.csv', '/out/ri%d.ts'],
  ['-f', 'segment', '-segment_time', '0', '-segment_list', '/out/list.csv', '/out/z%d.ts'],
  ['-f', 'segment', '-segment_time', '100', '-segment_list', '/out/list.m3u8', '/out/big%%%d.ts'],
  ['-f', 'segment', '-segment_format', 'mpegts', '-segment_time', '00:00:00.4', '/out/up%d.TS'],
  ['-f', 'segment', '-segment_time', '400ms', '/out/m2t%d.m2t'],
  ['-f', 'ssegment', '-segment_time', '0.3', '-segment_list_flags', '+live', '-segment_list', '/out/list.m3u8', '/out/mts%d.mts'],
  ['-an', '-f', 'segment', '-segment_time', '0.3', '-reset_timestamps', '1', '-segment_list', '/out/list.csv', '/out/v%d.ts'],
  ['-vn', '-f', 'segment', '-segment_time', '0.3', '-segment_list', '/out/list.csv', '/out/a%d.ts'],
  ['-map', '0:a', '-map', '0:v', '-f', 'segment', '-segment_time', '0.3', '-segment_list', '/out/list.csv', '/out/av%d.ts'],
];

it('matches 198 Native segment sets (segments and lists) byte for byte on the stored fixtures', async () => {
  let count = 0;
  const outcomes = {match: 0, failure: 0};
  for (const id of ['h264-gop2', 'h264-bframes', 'h264-aac-mono', 'aac-only', 'h264-bframes-aac-eng', 'h264-encoder-tag']) for (const options of optionSets) {
    const outcome = await compare(byId.get(id)!, ['-c', 'copy', ...options], id + ' ' + options.join(' '));outcomes[outcome]++;
    count++;
  }
  expect(count).toBe(198);
  // Native's failures on single-stream inputs: -vn/-an leave no stream and -map 0:a/0:v match nothing (EINVAL, 234),
  // and reference_stream a or 1 selects no stream (seg_init, EINVAL) - 15 in all.
  expect(outcomes).toEqual({match: 183, failure: 15});
}, 300000);

it('matches Native on the H.264 MP4 corpus, including two video streams and B-frame reordering', async () => {
  const corpus = loadH264Mp4Corpus(), ids = corpus.inputs.map(row => row.id).filter(id => !id.startsWith('hd-'));
  expect(ids).toHaveLength(24);
  let matched = 0;
  for (const id of ids) for (const options of [['-f', 'segment', '/out/s%d.ts'], ['-map', '0', '-f', 'segment', '-segment_time', '0.04', '-segment_list', '/out/l.csv', '/out/s%d.ts'], ['-f', 'ssegment', '-segment_time', '0.1', '-reset_timestamps', '1', '-segment_list', '/out/l.m3u8', '/out/s%d.ts']]) {
    const bytes = Buffer.from(corpus.inputs.find(row => row.id === id)!.data, 'base64');
    if (await compare(bytes, ['-c', 'copy', ...options], id + ' ' + options.join(' ')) === 'match') matched++;
  }
  expect(matched).toBe(72);
}, 300000);

it('matches Native for MPEG-TS and MP3 inputs', async () => {
  const files = [...readdirSync('tests/fixtures/mpegts').filter(name => name.endsWith('.m2t')).map(name => 'tests/fixtures/mpegts/' + name),
    ...readdirSync('tests/fixtures/mp3').filter(name => name.endsWith('.mp3')).map(name => 'tests/fixtures/mp3/' + name),
    ...readdirSync('tests/fixtures/mp2').filter(name => /^l2-.*\.mp2$/.test(name)).map(name => 'tests/fixtures/mp2/' + name)];
  const counts = {match: 0, refused: 0};
  for (const path of files) for (const options of [['-f', 'segment', '-segment_time', '0.5', '-segment_list', '/out/l.csv', '/out/x%d.ts'], ['-f', 'segment', '-segment_time', '0.3', '-reset_timestamps', '1', '-segment_list', '/out/l.m3u8', '/out/y%d.ts']]) {
    const bytes = readFileSync(path), args = ['-c', 'copy', ...options], name = 'in.' + path.split('.').at(-1)!;
    const {result, files: edge} = await runEdgeSegment(bytes, args, SEGMENT_BUDGET, name);
    if (result.exitCode) {
      // AAC in MPEG-TS input is not copied by the MPEG-TS stream copy path.
      expect((result.error as Error).message, path).toBe('MPEG-TS stream #0:1 (aac, stream type 0xf) is not supported for stream copy');
      expect(edge.size).toBe(0);
      counts.refused++;
      continue;
    }
    expect(await compare(bytes, args, path + ' ' + options.join(' '), name)).toBe('match');
    counts.match++;
  }
  expect(counts).toEqual({match: 96, refused: 2});
}, 300000);

it('fails like Native on invalid options, templates, lists and reference streams', async () => {
  const bytes = byId.get('h264-aac-mono')!;
  const cases: string[][] = [
    ['-segment_list_type', 'bogus'], ['-segment_list_size', '-1'], ['-segment_list_size', '2147483648'], ['-segment_time', 'abc'],
    ['-reset_timestamps', 'maybe'], ['-reset_timestamps', '2'], ['-break_non_keyframes', 'auto'], ['-segment_frames', '0'], ['-segment_frames', '3,x'],
    ['-segment_frames', '5,3'], ['-segment_frames', '1,,2'], ['-segment_times', '2,1'], ['-segment_times', '1,,2'], ['-segment_times', 'x'],
    ['-segment_time', '1', '-segment_frames', '3'], ['-segment_times', '1', '-segment_frames', '3'], ['-segment_time', '0.3', '-min_seg_duration', '0.9'],
    ['-segment_time', '-1'], ['-segment_time_delta', '-1'], ['-segment_list_flags', '+bogus'], ['-segment_list_flags', '0.5'],
    ['-reference_stream', 's'], ['-reference_stream', '5'], ['-segment_wrap', '-2'], ['-segment_list_type', '9'],
    ['-segment_list_type', 'csv', '-segment_list_type', 'bogus'], ['-segment_list_size', '2', '-segment_list_size', '-3'],
  ];
  for (const options of cases) expect(await compare(bytes, ['-c', 'copy', '-f', 'segment', ...options, '-segment_list', '/out/l.csv', '/out/s%d.ts'], options.join(' '))).toBe('failure');
  for (const template of ['/out/plain.ts', '/out/a%d%d.ts', '/out/a%x.ts', '/out/a%9999999999d.ts'])
    expect(await compare(bytes, ['-c', 'copy', '-f', 'segment', template], template)).toBe('failure');
  // segment_format picks the inner muxer; explicit maps make the segment names free.
  expect(await compare(bytes, ['-map', '0:v', '-map', '0:a', '-c', 'copy', '-f', 'segment', '-segment_format', 'mpegts', '-segment_time', '0.5', '/out/s%d.seg'], 'mapped unknown extension')).toBe('match');
  expect(await compare(bytes, ['-c', 'copy', '-vn', '-an', '-f', 'segment', '/out/s%d.ts'], 'no streams')).toBe('failure');
}, 120000);

it('refuses unported segment options, inner formats and inputs before opening any output', async () => {
  const bytes = byId.get('h264-aac-mono')!;
  const cases: [string[], RegExp][] = [
    [['-f', 'segment', '-strftime', '1', '/out/s%d.ts'], /strftime segment filenames are not supported/],
    [['-f', 'segment', '-segment_atclocktime', '1', '/out/s%d.ts'], /segment_atclocktime .* is not supported/],
    [['-f', 'segment', '-increment_tc', '1', '/out/s%d.ts'], /increment_tc/],
    [['-f', 'segment', '-segment_header_filename', '/out/h.ts', '/out/s%d.ts'], /segment_header_filename is not supported/],
    [['-f', 'segment', '-individual_header_trailer', '0', '/out/s%d.ts'], /individual_header_trailer 0/],
    [['-f', 'segment', '-write_header_trailer', '0', '/out/s%d.ts'], /write_header_trailer 0/],
    [['-f', 'segment', '-initial_offset', '1', '/out/s%d.ts'], /initial_offset/],
    [['-f', 'segment', '-segment_format_options', 'mpegts_flags=+resend_headers', '/out/s%d.ts'], /segment_format_options/],
    [['-f', 'segment', '-segment_format', 'mp4', '/out/s%d.ts'], /Segment format "mp4" is not implemented/],
    [['-f', 'segment', '/out/s%d.mp4'], /other inner formats are not implemented/],
    [['-f', 'segment', '/out/s%d.mkv'], /other inner formats are not implemented/],
    [['-f', 'segment', '/out/s%d.aac'], /other inner formats are not implemented/],
    [['-f', 'segment', '/out/s%d.m2ts'], /M2TS segments/],
    [['-f', 'segment', '-segment_format', 'mpegts', '/out/s%d.seg'], /Automatic stream selection for segment names/],
    [['-f', 'segment', '-segment_times', '-1,2', '/out/s%d.ts'], /Negative segment_times/],
    [['-f', 'segment', '-segment_list', 'http://host/list.m3u8', '/out/s%d.ts'], /protocol outputs are not supported/],
    [['-f', 'segment', '-segment_list', 'list.csv', '/out/s%d.ts'], /absolute virtual file path/],
    [['-f', 'segment', '-segment_list', '/out/s0.ts', '/out/s%d.ts'], /must be different paths/],
    [['-f', 'segment', '-reference_stream', 'v:0:0', '/out/s%d.ts'], /Unsupported reference_stream specifier/],
    [['-f', 'mpegts', '-segment_time', '1', '/out/s.ts'], /requires the segment or stream_segment output format/],
    [['-c:v', 'mpeg2video', '-f', 'segment', '/out/s%d.ts'], /Encoding for MPEG-TS output is not implemented/],
  ];
  for (const [options, pattern] of cases) {
    const memory = memoryFileSystem(bytes);
    const result = await new FFmpeg({backend: createMediaBackend(), budget: SEGMENT_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...(options[0] === '-c:v' ? ['-c:a', 'copy'] : ['-c', 'copy']), ...options]);
    expect(result.exitCode, options.join(' ')).toBe(1);
    expect((result.error as Error).message, options.join(' ')).toMatch(pattern);
    expect(memory.opens, options.join(' ')).toEqual([]);
  }
}, 60000);

it('replaces existing segment files without -y, keeps the last segment of a wrapped name and publishes nothing on a write failure', async () => {
  const bytes = byId.get('h264-aac-mono')!, args = ['-c', 'copy', '-f', 'segment', '-segment_time', '0.3', '-segment_wrap', '2', '-segment_list', '/out/l.m3u8', '/out/w%d.ts'];
  const native = runNativeSegment(bytes, args);
  expect(native.status).toBe(0);
  const memory = memoryFileSystem(bytes);
  const result = await new FFmpeg({backend: createMediaBackend(), budget: SEGMENT_BUDGET, filesystem: memory.filesystem}).exec(['-n', '-i', '/in.mp4', ...args]);
  expect(result.exitCode).toBe(0);
  // AVFMT_NOFILE: no overwrite prompt, every file opened for replacement once.
  expect(memory.opens).toEqual([{path: '/out/w0.ts', overwrite: true}, {path: '/out/w1.ts', overwrite: true}, {path: '/out/l.m3u8', overwrite: true}]);
  expect([...memory.files.keys()].sort()).toEqual([...native.files.keys()].sort());
  for (const [name, data] of native.files) expect(memory.files.get(name)?.equals(data), name).toBe(true);
  let writes = 0;
  const failing = memoryFileSystem(bytes, {write: () => { if (++writes === 2) throw Error('Injected write failure'); }});
  const failed = await new FFmpeg({backend: createMediaBackend(), budget: {...SEGMENT_BUDGET, maxBufferBytes: 4096}, filesystem: failing.filesystem}).exec(['-i', '/in.mp4', ...args]);
  expect(failed.exitCode).toBe(1);
  expect(failed.outputs).toEqual([]);
  expect(failing.files.size).toBe(0);
  expect(failing.aborted).toBeGreaterThan(0);
}, 60000);
