import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {loadHlsInputs,memoryFileSystem} from '../helpers/hls-mux.js';
import {loadH264Mp4Corpus,verifyH264Reference} from '../helpers/h264-mp4-corpus.js';
import {runEdgeDash,runNativeDash,nativeInput,describeDashDifference,DASH_BUDGET} from '../helpers/dash-mux.js';

// `-c copy -f dash`: the .mpd text and every init/media segment file against the pinned Native reference, byte for byte.
const hls = loadHlsInputs(), fixture = new Map(hls.map(row => [row.id, Buffer.from(row.input, 'base64')]));

async function compare(bytes: Uint8Array, options: readonly string[], label: string): Promise<void> {
  const args = ['-c', 'copy', ...options, '-f', 'dash'];
  const native = runNativeDash(bytes, args), {result, files} = await runEdgeDash(bytes, args);
  expect(native.status, label + native.stderr).toBe(0);
  expect(result.exitCode, label + JSON.stringify((result.error as Error | undefined)?.message)).toBe(0);
  expect([...files.keys()].sort(), label).toEqual([...native.files.keys()].sort());
  expect(files.get('/out/out.mpd')?.toString(), label).toBe(native.files.get('/out/out.mpd')!.toString());
  for (const [name, data] of native.files) if (!files.get(name)?.equals(data)) throw Error(label + ': ' + describeDashDifference(name, files.get(name), data));
  // Init files (opened by dash_init), then media segments in open order, then the manifest.
  expect(result.outputs.at(-1), label).toBe('/out/out.mpd');
  expect([...result.outputs].sort(), label).toEqual([...files.keys()].sort());
}

/** Every accepted option shape: durations, template/timeline/list/single-file manifests, name templates, selection, bitexact. */
const optionSets: string[][] = [
  [], ['-seg_duration', '0.2'], ['-seg_duration', '0.2', '-use_timeline', '0'], ['-seg_duration', '0.2', '-use_template', '0'],
  ['-seg_duration', '0.2', '-use_template', '0', '-use_timeline', '0'], ['-seg_duration', '0.2', '-single_file', '1'],
  ['-seg_duration', '0.3', '-single_file_name', 'x-$RepresentationID$-$Bandwidth$.$ext$'], ['-seg_duration', '0.2', '-bitexact'],
  ['-seg_duration', '0.2', '-init_seg_name', 'i_$RepresentationID$_$Bandwidth%08d$.$EXT$', '-media_seg_name', 'm_$RepresentationID$_$Time$_$$_$Number%03d$.mp4'],
  ['-seg_duration', '0', '-an'], ['-seg_duration', '0.5', '-vn'], ['-map', '0:a?', '-map', '0:v?', '-seg_duration', '0.4'],
  ['-seg_duration', '00:00:00.5', '-use_template', 'yes', '-use_timeline', 'off'], ['-seg_duration', '300ms', '-single_file', 'on', '-fflags', '+bitexact'],
  ['-seg_duration', '0.25', '-media_seg_name', 's$RepresentationID$-$Time%09d$.m4s', '-window_size', '0', '-extra_window_size', '9', '-streaming', '0', '-dash_segment_type', 'mp4', '-mpd_profile', 'dash'],
];

it('matches Native manifests and segments byte for byte on the stored H.264/AAC fixtures for every option shape', async () => {
  let count = 0;
  for (const id of ['h264-gop2', 'h264-bframes', 'h264-aac-mono', 'aac-only', 'h264-bframes-aac-eng', 'h264-encoder-tag']) for (const options of optionSets) {
    const bytes = fixture.get(id)!, label = id + ' ' + options.join(' ');
    const video = id !== 'aac-only', audio = !['h264-gop2', 'h264-bframes', 'h264-encoder-tag'].includes(id);
    // Selections that leave no stream are Native's "does not contain any stream" (234), compared below.
    if ((options.includes('-an') && !video) || (options.includes('-vn') && !audio)) continue;
    await compare(bytes, options, label);
    count++;
  }
  expect(count).toBe(86);
}, 300000);

it('matches Native on stream copies of Native mpeg4/aac encoder outputs: B-frames, languages, long audio, NTSC rates, small video clocks, audio first and audio only', async () => {
  const b = ['-fflags', '+bitexact', '-flags', '+bitexact'];
  const inputs: Record<string, Buffer> = {
    av: nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=48x32:r=25:d=1.2', '-f', 'lavfi', '-i', 'sine=r=48000:f=440:d=1.2', '-ac', '2', '-c:v', 'mpeg4', '-g', '6', '-c:a', 'aac', ...b]),
    vb: nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=48x32:r=25:d=1.2', '-c:v', 'mpeg4', '-g', '6', '-bf', '2', ...b]),
    a: nativeInput(['-f', 'lavfi', '-i', 'sine=r=44100:f=440:d=1.2', '-c:a', 'aac', ...b]),
    lang: nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=32x32:r=10:d=1.5', '-f', 'lavfi', '-i', 'sine=r=22050:d=1.5', '-f', 'lavfi', '-i', 'sine=r=22050:f=880:d=1.5', '-map', '0', '-map', '1', '-map', '2', '-c:v', 'mpeg4', '-g', '4', '-c:a', 'aac', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=jpn', ...b]),
    long: nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=32x32:r=10:d=1', '-f', 'lavfi', '-i', 'sine=r=8000:d=12', '-c:v', 'mpeg4', '-g', '3', '-c:a', 'aac', ...b]),
    ts600: nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=32x32:r=10:d=2', '-c:v', 'mpeg4', '-g', '5', '-video_track_timescale', '600', ...b]),
    ntsc: nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=64x48:r=30000/1001:d=2.5', '-f', 'lavfi', '-i', 'sine=r=16000:d=2.5', '-c:v', 'mpeg4', '-g', '7', '-bf', '1', '-c:a', 'aac', '-ac', '2', ...b]),
    // Audio as stream 0 (it drives mediaPresentationDuration), and two audio streams without video (audio cuts itself).
    audiofirst: nativeInput(['-f', 'lavfi', '-i', 'sine=r=48000:d=2', '-f', 'lavfi', '-i', 'testsrc=s=48x32:r=25:d=2', '-map', '0', '-map', '1', '-c:a', 'aac', '-c:v', 'mpeg4', '-g', '8', '-bf', '1', ...b]),
    twoaudio: nativeInput(['-f', 'lavfi', '-i', 'sine=r=22050:d=1.7', '-f', 'lavfi', '-i', 'sine=r=44100:f=660:d=1.5', '-map', '0', '-map', '1', '-c:a', 'aac', '-metadata:s:a:1', 'language=deu', ...b]),
    tagged: nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=48x32:r=24:d=1.5', '-f', 'lavfi', '-i', 'sine=r=32000:d=1.5', '-c:v', 'mpeg4', '-g', '12', '-c:a', 'aac', '-b:a', '48k']),
  };
  const sets: string[][] = [[], ['-seg_duration', '0.1'], ['-seg_duration', '0.25', '-use_timeline', '0'], ['-seg_duration', '0.2', '-single_file', '1'], ['-seg_duration', '0.3', '-use_template', '0', '-use_timeline', '0', '-map', '0'], ['-seg_duration', '0.4', '-media_seg_name', 's$RepresentationID$-$Time%09d$.m4s'], ['-seg_duration', '2', '-bitexact'], ['-seg_duration', '00:00:00.5', '-use_template', '0']];
  let count = 0;
  for (const [id, bytes] of Object.entries(inputs)) for (const options of sets) { await compare(bytes, options, id + ' ' + options.join(' ')); count++; }
  expect(count).toBe(80);
}, 300000);

it('matches Native when one source track is mapped more than once (each output stream gets every packet of it)', async () => {
  const bytes = nativeInput(['-f', 'lavfi', '-i', 'testsrc=s=64x48:r=25:d=3', '-f', 'lavfi', '-i', 'sine=r=48000:d=3', '-c:v', 'mpeg4', '-g', '10', '-c:a', 'aac']);
  const sets: string[][] = [
    ['-map', '0:a', '-map', '0:v', '-map', '0:v', '-seg_duration', '0.5'], ['-map', '0:v', '-map', '0:v', '-map', '0:a', '-seg_duration', '0.5'],
    ['-map', '0:a', '-map', '0:a', '-map', '0:v', '-map', '0:a', '-seg_duration', '0.4', '-use_timeline', '0'], ['-map', '0:v', '-map', '0', '-seg_duration', '0.3', '-single_file', '1'],
    ['-map', '0:a', '-map', '0:a', '-seg_duration', '0.5', '-use_template', '0'],
  ];
  for (const options of sets) await compare(bytes, options, 'duplicate maps ' + options.join(' '));
}, 120000);

it('matches Native on boolean option values past 32 bits (strtol saturates at LONG_MAX, then truncates to int)', async () => {
  const bytes = fixture.get('h264-aac-mono')!;
  // 2^32 -> 0, 2^32 + 1 -> 1, -(2^32 - 1) -> 1, LONG_MIN -> 0; write_prft's LONG_MAX -> -1 (its default).
  for (const options of [['-use_template', '4294967296'], ['-use_template', '4294967297', '-use_timeline', '-4294967295'], ['-single_file', '+4294967297'],
    ['-use_timeline', '-99999999999999999999'], ['-write_prft', '99999999999999999999'], ['-write_prft', '4294967295', '-use_template', '8589934592']]) await compare(bytes, ['-seg_duration', '0.5', ...options], options.join(' '));
  for (const value of ['4294967295', '2147483648', '9223372036854775807', '99999999999999999999']) {
    const args = ['-c', 'copy', '-use_template', value, '-f', 'dash'], native = runNativeDash(bytes, args), memory = memoryFileSystem(bytes);
    const result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...args, '/out/out.mpd']);
    const message = `Unable to parse "use_template" option value "${value}" as boolean`;
    expect([native.status, result.exitCode], value).toEqual([234, 234]);
    expect(native.stderr).toContain(message);
    expect(String((result.error as Error).message)).toBe(message);
    expect([memory.reads, memory.opens.length]).toEqual([0, 0]);
  }
});

it('matches Native on the MP4 demux behaviour corpus and the H.264 MP4 corpus (111 inputs, five option sets)', async () => {
  const mp4 = (JSON.parse(readFileSync('compat/behavior-specs/mp4-demux/inputs.json', 'utf8')) as {id: string; input: string}[]).map(row => ({id: row.id, data: Buffer.from(row.input, 'base64')}));
  verifyH264Reference();
  const h264 = loadH264Mp4Corpus().inputs.map(row => ({id: 'h264-' + row.id, data: Buffer.from(row.data, 'base64')}));
  const rows = [...mp4, ...h264];
  expect(rows).toHaveLength(111);
  const sets = [[], ['-seg_duration', '0.1'], ['-seg_duration', '0.1', '-single_file', '1', '-bitexact'], ['-seg_duration', '0.3', '-use_template', '0', '-map', '0'], ['-seg_duration', '0.2', '-use_timeline', '0', '-map', '0']];
  let count = 0;
  for (const row of rows) for (const options of sets) { await compare(row.data, options, row.id + ' ' + options.join(' ')); count++; }
  expect(count).toBe(555);
}, 900000);

it('matches Native option range and parse errors and header-time errors before any input or output is opened', async () => {
  const bytes = fixture.get('h264-aac-mono')!;
  const cases: [string[], number, string][] = [
    [['-seg_duration', '-1'], 222, "Value -1.000000 for parameter 'seg_duration' out of range [0 - 2147.48]"],
    [['-seg_duration', '3000'], 222, "Value 3000.000000 for parameter 'seg_duration' out of range [0 - 2147.48]"],
    [['-seg_duration', '2147.483648'], 222, "Value 2147.483648 for parameter 'seg_duration' out of range [0 - 2147.48]"],
    [['-seg_duration', 'abc'], 234, 'Unable to parse "seg_duration" option value "abc" as duration'],
    [['-seg_duration', '1e-1'], 234, 'Unable to parse "seg_duration" option value "1e-1" as duration'],
    [['-use_template', '2'], 234, 'Unable to parse "use_template" option value "2" as boolean'],
    [['-single_file', 'maybe'], 234, 'Unable to parse "single_file" option value "maybe" as boolean'],
    [['-streaming', '2'], 234, 'Unable to parse "streaming" option value "2" as boolean'],
    [['-window_size', '-1'], 222, "Value -1.000000 for parameter 'window_size' out of range [0 - 2.14748e+09]"],
    [['-extra_window_size', '-3'], 222, "Value -3.000000 for parameter 'extra_window_size' out of range [0 - 2.14748e+09]"],
    [['-dash_segment_type', '3'], 222, "Value 3.000000 for parameter 'dash_segment_type' out of range [0 - 2]"],
    [['-frag_type', 'bogus'], 234, 'Unable to parse "frag_type" option value "bogus"'],
    [['-mpd_profile', 'bogus'], 234, 'Unable to parse "mpd_profile" option value "bogus"'],
    [['-mpd_profile', '0'], 234, 'At least one profile must be enabled.'],
    [['-mpd_profile', 'none'], 234, 'At least one profile must be enabled.'],
    // av_opt_set_dict order: the first failing entry of the dictionary wins.
    [['-window_size', '-1', '-seg_duration', 'abc'], 222, "Value -1.000000 for parameter 'window_size' out of range [0 - 2.14748e+09]"],
    [['-seg_duration', 'abc', '-window_size', '-1'], 234, 'Unable to parse "seg_duration" option value "abc" as duration'],
  ];
  for (const [options, status, message] of cases) {
    const args = ['-c', 'copy', ...options, '-f', 'dash'], native = runNativeDash(bytes, args), memory = memoryFileSystem(bytes);
    const result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...args, '/out/out.mpd']);
    expect(native.status, options.join(' ')).toBe(status);
    expect(native.stderr, options.join(' ')).toContain(message);
    expect(native.files.size, options.join(' ')).toBe(0);
    expect(result.exitCode, options.join(' ')).toBe(status);
    expect(String((result.error as Error).message), options.join(' ')).toBe(message);
    expect([memory.reads, memory.opens.length]).toEqual([0, 0]);
  }
  // Header-time errors: audio only with seg_duration 0 (Native leaves an empty init file), no stream, unmatched map.
  const header: [Buffer, string[], number, string][] = [
    [fixture.get('aac-only')!, ['-seg_duration', '0'], 234, 'no video stream and no seg duration set'],
    [fixture.get('aac-only')!, ['-an'], 234, 'Output file does not contain any stream'],
    [fixture.get('h264-gop2')!, ['-map', '0:a'], 234, 'Stream map matches no streams.'],
  ];
  for (const [input, options, status, message] of header) {
    const args = ['-c', 'copy', ...options, '-f', 'dash'], native = runNativeDash(input, args), memory = memoryFileSystem(input);
    const result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...args, '/out/out.mpd']);
    expect(native.status, options.join(' ')).toBe(status);
    expect(native.files.has('/out/out.mpd')).toBe(false);
    expect(result.exitCode, options.join(' ')).toBe(status);
    expect(String((result.error as Error).message)).toBe(message);
    expect(memory.opens).toEqual([]);
  }
});

it('refuses live, low-latency, HLS, HTTP, WebM, custom adaptation set and encoding forms before any output is opened', async () => {
  const bytes = fixture.get('h264-aac-mono')!;
  const refused: [string[], RegExp][] = [
    [['-streaming', '1'], /streaming mode/], [['-ldash', '1'], /Low-latency DASH/], [['-lhls', 'true'], /Low-latency HLS/],
    [['-remove_at_exit', '1'], /remove_at_exit/], [['-window_size', '3'], /sliding windows/], [['-window_size', '1.5'], /sliding windows/],
    [['-dash_segment_type', 'webm'], /WebM segments/], [['-hls_playlist', '1'], /HLS playlists/], [['-master_m3u8_publish_rate', '2'], /master playlists/],
    [['-hls_master_name', 'm.m3u8'], /HLS playlists/], [['-utc_timing_url', 'https://time.example/'], /utc_timing_url/],
    [['-method', 'PUT'], /HTTP output/], [['-http_user_agent', 'x'], /HTTP output/], [['-http_persistent', '1'], /HTTP output/], [['-timeout', '5'], /HTTP output/],
    [['-format_options', 'movflags=+faststart'], /format_options/], [['-adaptation_sets', 'id=0,streams=v id=1,streams=a'], /adaptation sets/],
    [['-frag_type', 'every_frame'], /frag_type/], [['-frag_duration', '0.1'], /frag_duration/], [['-global_sidx', '1', '-single_file', '1'], /global_sidx/],
    [['-mpd_profile', 'dvb_dash'], /dvb_dash/], [['-index_correction', '1'], /index_correction/], [['-write_prft', '1'], /producer reference time/],
    [['-min_playback_rate', '0.9'], /playback rate/], [['-update_period', '3'], /live manifests/], [['-target_latency', '2'], /low-latency/],
    [['-init_seg_name', 'sub/init-$RepresentationID$.m4s'], /directories/],
  ];
  for (const [options, message] of refused) {
    const memory = memoryFileSystem(bytes);
    const result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', '-c', 'copy', ...options, '-f', 'dash', '/out/out.mpd']);
    expect(result.exitCode, options.join(' ')).toBe(1);
    expect(String((result.error as Error).message), options.join(' ')).toMatch(message);
    expect([memory.reads, memory.opens.length], options.join(' ')).toEqual([0, 0]);
  }
  // Input-dependent refusals: encoding, an input title (Native writes <Title>), name templates that collide.
  const inputRefusals: [Buffer, string[], RegExp][] = [
    [bytes, ['-c:v', 'mpeg4', '-c:a', 'copy'], /DASH encoding is not implemented/],
    [fixture.get('h264-title')!, ['-c', 'copy'], /metadata/],
    [bytes, ['-c', 'copy', '-seg_duration', '0.2', '-media_seg_name', 'chunk-$RepresentationID$.m4s'], /must be distinct/],
  ];
  for (const [input, options, message] of inputRefusals) {
    const memory = memoryFileSystem(input);
    const result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...options, '-f', 'dash', '/out/out.mpd']);
    expect(result.exitCode, options.join(' ')).toBe(1);
    expect(String((result.error as Error).message), options.join(' ')).toMatch(message);
    expect(memory.opens, options.join(' ')).toEqual([]);
  }
  // A dash-only option with another output format, and an HTTP manifest URL.
  for (const args of [['-i', '/in.mp4', '-c', 'copy', '-seg_duration', '1', '/out/out.mp4'], ['-i', '/in.mp4', '-c', 'copy', '-f', 'dash', 'http://example.com/out.mpd']]) {
    const memory = memoryFileSystem(bytes), result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem: memory.filesystem}).exec(args);
    expect(result.exitCode, args.join(' ')).toBe(1);
    expect([memory.reads, memory.opens.length]).toEqual([0, 0]);
  }
});

it('replaces existing files regardless of -y/-n (the dash muxer is AVFMT_NOFILE) and selects the muxer by the .mpd extension', async () => {
  const bytes = fixture.get('aac-only')!;
  for (const global of [[], ['-n'], ['-y', '-n']]) {
    const memory = memoryFileSystem(bytes);
    const filesystem = {...memory.filesystem, async outputExists() { return true; }};
    const result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem}).exec([...global, '-i', '/in.mp4', '-c', 'copy', '-seg_duration', '1', '/out/out.mpd']);
    expect(result.exitCode, global.join(' ')).toBe(0);
    expect(memory.opens.every(open => open.overwrite === true)).toBe(true);
    expect(memory.opens.map(open => open.path)).toEqual(['/out/init-stream0.m4s', '/out/chunk-stream0-00001.m4s', '/out/chunk-stream0-00002.m4s', '/out/chunk-stream0-00003.m4s', '/out/chunk-stream0-00004.m4s', '/out/out.mpd']);
    const native = runNativeDash(bytes, [...global, '-c', 'copy', '-seg_duration', '1']);
    expect(native.status).toBe(0);
    for (const [name, data] of native.files) expect(memory.files.get(name)?.equals(data), name).toBe(true);
  }
});
