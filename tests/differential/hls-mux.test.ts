import {it,expect} from 'vitest';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {loadHlsInputs,runEdgeHls,runNativeHls,describeDifference,memoryFileSystem,HLS_BUDGET} from '../helpers/hls-mux.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';

const inputs = loadHlsInputs(), byId = new Map(inputs.map(row => [row.id, Buffer.from(row.input, 'base64')]));
/** -c copy -f hls plus each option set; every set is run on every accepted fixture. */
const optionSets: string[][] = [
  [], ['-hls_time', '0.5'], ['-hls_time', '0.2', '-hls_list_size', '0'], ['-hls_time', '0.2', '-hls_list_size', '2'],
  ['-hls_time', '0.2', '-hls_playlist_type', 'vod'], ['-hls_time', '0.2', '-hls_playlist_type', 'event', '-hls_list_size', '2'],
  ['-hls_time', '0.5', '-hls_init_time', '0.1'], ['-hls_time', '0.5', '-hls_init_time', '0.1', '-hls_list_size', '2'],
  ['-hls_time', '0.5', '-hls_init_time', '0.1', '-hls_playlist_type', 'vod'], ['-hls_time', '0.5', '-hls_init_time', '0.1', '-hls_list_size', '0'],
  ['-hls_time', '0.3', '-start_number', '7', '-hls_segment_filename', '/out/seg_%03d.ts'], ['-hls_time', '0.3', '-hls_segment_filename', '/out/a%%b-%d-%5d.ts'],
  ['-hls_time', '0.2', '-hls_flags', 'independent_segments'], ['-hls_time', '0.2', '-hls_flags', 'split_by_time'],
  ['-hls_time', '0.2', '-hls_flags', 'split_by_time+independent_segments'], ['-hls_time', '0.2', '-hls_flags', '+omit_endlist+round_durations'],
  ['-hls_time', '0.2', '-hls_flags', 'discont_start', '-hls_allow_cache', '0'], ['-hls_time', '0.2', '-hls_allow_cache', '1', '-hls_list_size', '1'],
  ['-hls_time', '0.2', '-hls_flags', 'omit_endlist', '-hls_flags', 'independent_segments-independent_segments'], ['-hls_time', '0.2', '-hls_allow_cache', '7', '-hls_playlist_type', '2'],
  ['-hls_time', '0', '-an'], ['-hls_time', '0.25', '-vn'], ['-hls_time', '0.04', '-map', '0:a', '-map', '0:v'],
  ['-hls_time', '1', '-hls_flags', 'split_by_time', '-hls_list_size', '3', '-start_number', '3'], ['-hls_time', '00:00:00.4', '-hls_segment_type', 'mpegts'],
  ['-hls_time', '300ms', '-hls_init_time', '0.1s', '-hls_playlist_type', 'event'],
];

async function compare(bytes: Uint8Array, options: string[], label: string): Promise<void> {
  const args = ['-c', 'copy', ...options, '-f', 'hls'];
  const native = runNativeHls(bytes, args);
  const {result, files} = await runEdgeHls(bytes, args);
  if (native.status) {
    // Native failures are compared by status; Edge must not publish anything.
    expect(native.files.size, label).toBe(0);
    expect(result.exitCode, label + native.stderr).toBe(native.status);
    expect(files.size, label).toBe(0);
    return;
  }
  expect(result.exitCode, label + JSON.stringify(result.diagnostics)).toBe(0);
  expect([...files.keys()].sort(), label).toEqual([...native.files.keys()].sort());
  expect(files.get('/out/out.m3u8')?.toString(), label).toBe(native.files.get('/out/out.m3u8')!.toString());
  for (const [name, data] of native.files) if (!files.get(name)?.equals(data)) throw Error(label + ': ' + describeDifference(name, files.get(name), data));
  // Segments first in write order, then the playlist.
  expect(result.outputs.at(-1)).toBe('/out/out.m3u8');
  expect([...result.outputs].sort()).toEqual([...files.keys()].sort());
}

it('matches 156 Native HLS playlists and MPEG-TS segments byte for byte on the stored fixtures', async () => {
  let count = 0;
  for (const id of ['h264-gop2', 'h264-bframes', 'h264-aac-mono', 'aac-only', 'h264-bframes-aac-eng', 'h264-encoder-tag']) for (const options of optionSets) {
    await compare(byId.get(id)!, options, id + ' ' + options.join(' '));
    count++;
  }
  expect(count).toBe(156);
}, 120000);

it('matches Native on the H.264 MP4 corpus, including two video streams and B-frame reordering', async () => {
  const corpus = loadH264Mp4Corpus(), ids = corpus.inputs.map(row => row.id).filter(id => !id.startsWith('hd-'));
  expect(ids).toHaveLength(24);
  for (const id of ids) for (const options of [[], ['-hls_time', '0.04'], ['-map', '0', '-hls_time', '0.1', '-hls_list_size', '0']])
    await compare(Buffer.from(corpus.inputs.find(row => row.id === id)!.data, 'base64'), options, id + ' ' + options.join(' '));
}, 120000);

it('matches Native option range and parse errors before any output exists', async () => {
  const bytes = byId.get('h264-aac-mono')!;
  const cases: [string[], number, string][] = [
    [['-hls_time', '-1'], 222, "Value -1.000000 for parameter 'hls_time' out of range [0 - 9.22337e+12]"],
    [['-hls_init_time', '-0.5'], 222, "Value -0.500000 for parameter 'hls_init_time' out of range [0 - 9.22337e+12]"],
    [['-hls_time', 'abc'], 234, 'Unable to parse "hls_time" option value "abc" as duration'],
    [['-hls_list_size', '-1'], 222, "Value -1.000000 for parameter 'hls_list_size' out of range [0 - 2.14748e+09]"],
    [['-start_number', '-3'], 222, "Value -3.000000 for parameter 'start_number' out of range [0 - 9.22337e+18]"],
    [['-hls_segment_filename', '/out/x.ts'], 234, "Invalid segment filename template '/out/x.ts' you can try to use -strftime 1 with it"],
  ];
  for (const [options, status, message] of cases) {
    const args = ['-c', 'copy', ...options, '-f', 'hls'], native = runNativeHls(bytes, args), memory = memoryFileSystem(bytes);
    const result = await new FFmpeg({backend: createMediaBackend(), budget: HLS_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...args, '/out/out.m3u8']);
    expect(native.status, options.join(' ')).toBe(status);
    expect(native.stderr).toContain(message.split("'/out/")[0]);
    expect(native.files.size).toBe(0);
    expect(result.exitCode, options.join(' ')).toBe(status);
    expect(String((result.error as Error).message)).toBe(message);
    expect([memory.reads, memory.opens.length]).toEqual([0, 0]);
  }
});

it('matches Native header-time errors: unset audio sample rate (234) and ADTS-incompatible AudioSpecificConfig (183)', async () => {
  // Rows from the AAC corpora that Native rejects in init_muxer and adts_decode_extradata.
  const zero = (JSON.parse(readFileSync('compat/behavior-specs/mp4-aac-zero/inputs.json', 'utf8')) as {id: string; input: string}[]).find(row => row.id.endsWith('zero-one'))!;
  const explicit = (JSON.parse(readFileSync('compat/behavior-specs/mp4-aac-explicit/inputs.json', 'utf8')) as {id: string; input: string}[]).find(row => row.id === 'faststart-owned-audio-0')!;
  for (const [row, status, message] of [[zero, 234, 'sample rate not set'], [explicit, 183, 'Escape sample rate index illegal in ADTS']] as const) {
    const bytes = Buffer.from(row.input, 'base64'), args = ['-map', '0', '-c', 'copy', '-f', 'hls'], native = runNativeHls(bytes, args);
    expect(native.status, row.id).toBe(status);
    expect(native.stderr).toContain(message);
    expect(native.files.size).toBe(0);
    const memory = memoryFileSystem(bytes), result = await new FFmpeg({backend: createMediaBackend(), budget: HLS_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...args, '/out/out.m3u8']);
    expect(result.exitCode, row.id).toBe(status);
    expect((result.error as Error).message).toBe(message);
    expect(memory.opens).toEqual([]);
  }
});

it('replaces existing files regardless of -y/-n like Native (the HLS muxer never runs assert_file_overwrite)', async () => {
  const bytes = byId.get('aac-only')!;
  for (const global of [[], ['-n'], ['-y', '-n']]) {
    const dir = mkdtempSync(join(tmpdir(), 'edge-hls-overwrite-'));
    try {
      const input = join(dir, 'in.mp4');
      writeFileSync(input, bytes);
      const first = spawnSync('.build/reference/ffmpeg', ['-v', 'error', ...global, '-i', input, '-c', 'copy', '-f', 'hls', join(dir, 'out.m3u8')], {encoding: 'utf8'});
      const second = spawnSync('.build/reference/ffmpeg', ['-v', 'error', ...global, '-i', input, '-c', 'copy', '-f', 'hls', join(dir, 'out.m3u8')], {encoding: 'utf8'});
      expect([first.status, second.status], global.join(' ')).toEqual([0, 0]);
    } finally { rmSync(dir, {recursive: true, force: true}); }
    const memory = memoryFileSystem(bytes);
    const filesystem = {...memory.filesystem, async outputExists() { return true; }};
    const result = await new FFmpeg({backend: createMediaBackend(), budget: HLS_BUDGET, filesystem}).exec([...global, '-i', '/in.mp4', '-c', 'copy', '-f', 'hls', '/out/out.m3u8']);
    expect(result.exitCode, global.join(' ')).toBe(0);
    expect(memory.opens.every(open => open.overwrite === true)).toBe(true);
    expect(memory.opens.map(open => open.path)).toEqual(['/out/out0.ts', '/out/out1.ts', '/out/out.m3u8']);
  }
});

it('uses the input title as the Native MPEG-TS service name, which Edge refuses explicitly before writing', async () => {
  const bytes = byId.get('h264-title')!, args = ['-c', 'copy', '-f', 'hls'], native = runNativeHls(bytes, args);
  expect(native.status).toBe(0);
  expect(native.files.get('/out/out0.ts')!.subarray(0, 188).includes(Buffer.from('Hello'))).toBe(true);
  const memory = memoryFileSystem(bytes), result = await new FFmpeg({backend: createMediaBackend(), budget: HLS_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', ...args, '/out/out.m3u8']);
  expect(result.exitCode).toBe(1);
  expect((result.error as Error).message).toMatch(/title or custom metadata would name the MPEG-TS service/);
  expect(memory.opens).toEqual([]);
});

it('refuses MPEG audio in MP4 (Native runs the MPEG audio parser) with a clear error and no outputs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-hls-mp2-'));
  try {
    const file = join(dir, 'mp2.mp4');
    // Raw MP2 stream-copied into MP4 (no encoder-delay edit list); mov.c reads object type 0x6B back as mp3.
    const raw = join(dir, 'x.mp2');
    for (const args of [['-f', 'lavfi', '-i', 'sine=duration=0.5', '-c:a', 'mp2', raw], ['-i', raw, '-c', 'copy', '-bitexact', file]]) {
      const made = spawnSync('.build/reference/ffmpeg', ['-v', 'error', '-y', ...args], {encoding: 'utf8'});
      expect(made.status, made.stderr).toBe(0);
    }
    const bytes = readFileSync(file), native = runNativeHls(bytes, ['-c', 'copy', '-f', 'hls']);
    expect(native.status).toBe(0);
    const memory = memoryFileSystem(bytes), result = await new FFmpeg({backend: createMediaBackend(), budget: HLS_BUDGET, filesystem: memory.filesystem}).exec(['-i', '/in.mp4', '-c', 'copy', '-f', 'hls', '/out/out.m3u8']);
    expect(result.exitCode).toBe(1);
    expect((result.error as Error).message).toMatch(/AAC only; MP3 needs the MPEG audio parser|supports AAC audio only/);
    expect(memory.opens).toEqual([]);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
