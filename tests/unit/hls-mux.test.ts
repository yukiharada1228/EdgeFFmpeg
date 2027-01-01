import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseArgv} from '@edge-ffmpeg/cli';
import {H264Mp4ToAnnexB,H264BitstreamFilterError} from '../../packages/avcodec/src/bsf/h264-mp4toannexb.js';
import {mpegtsCrc32,adtsHeaderFromConfig,MpegTsMuxer,MpegTsMuxError} from '../../packages/avformat/src/hls-mpegts-mux.js';
import {HlsSegmenter,formatFixed6,lrint,replaceIntDataInFilename,HLS_PLAYLIST_TYPE_VOD,HLS_FLAG_SPLIT_BY_TIME,HLS_FLAG_INDEPENDENT_SEGMENTS} from '../../packages/avformat/src/hls-mux.js';
import type {HlsOptions} from '../../packages/avformat/src/hls-mux.js';
import {planHlsPackets,wantsHlsMux,preflightHlsCopy,parseHlsNumericOption,hlsOptionDictionary} from '../../packages/avformat/src/hls-copy.js';
import type {Mp4PacketHeader} from '@edge-ffmpeg/containers';

it('computes the MPEG-2 CRC-32 of PSI sections like a naive bitwise restatement', () => {
  const naive = (data: Uint8Array) => {
    let crc = 0xffffffff;
    for (const byte of data) for (let bit = 7; bit >= 0; bit--) {
      const top = ((crc >>> 31) ^ (byte >> bit)) & 1;
      crc = ((crc << 1) ^ (top ? 0x04c11db7 : 0)) >>> 0;
    }
    return crc;
  };
  expect(mpegtsCrc32(new TextEncoder().encode('123456789'))).toBe(0x0376e6e7);
  let seed = 7;
  for (let n = 0; n < 200; n++) {
    const data = Uint8Array.from({length: n}, () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24);
    expect(mpegtsCrc32(data)).toBe(naive(data));
  }
});

it('formats EXTINF with printf %f (halves to even on the exact binary value) and lrint', () => {
  // Exact ties: k/128 with k odd puts the seventh decimal exactly on 5.
  expect(formatFixed6(1 / 128)).toBe('0.007812');
  expect(formatFixed6(3 / 128)).toBe('0.023438');
  expect(formatFixed6(0.48)).toBe('0.480000');
  expect(formatFixed6(-102481911520608.14)).toBe('-102481911520608.140625');
  let seed = 11;
  for (let n = 0; n < 2000; n++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const value = (seed / 0xffffffff) * 50;
    expect(formatFixed6(value)).toBe(value.toFixed(6)); // non-ties: toFixed uses the exact value too
  }
  expect([0.5, 1.5, 2.5, -0.5, -1.5, 2.4999, 2.5001].map(lrint)).toEqual([0, 2, 2, 0, -2, 2, 3]);
});

it('expands segment templates like replace_int_data_in_filename', () => {
  const naive = (template: string, n: bigint) => {
    let out = '', found = 0;
    for (let i = 0; i < template.length;) {
      const match = /^%(\d*)d/.exec(template.slice(i));
      if (template.startsWith('%%', i)) { out += '%%'; i += 2; }
      else if (match) { out += n.toString().padStart(Number(match[1] || 0), '0'); i += match[0].length; found++; }
      else { out += template[i]; i++; }
    }
    return [out, found];
  };
  for (const template of ['/o/out%d.ts', '/o/seg_%03d.ts', '/o/a%%b-%d-%5d.ts', '/o/x%2y%d', '/o/none.ts', '/o/%d%d', '/o/%10d'])
    for (const n of [0n, 7n, 12345n]) expect(replaceIntDataInFilename(template, 'd', n), template).toEqual(naive(template, n));
});

it('builds the ADTS header the muxer prefixes to raw AAC frames', () => {
  const header = adtsHeaderFromConfig(Uint8Array.of(0x12, 0x10, 0x56, 0xe5, 0x00)); // LC, 44.1 kHz, stereo, SBR sync extension off
  expect(header).toEqual({objectType: 1, sampleRateIndex: 4, channelConf: 2});
  expect(() => adtsHeaderFromConfig(Uint8Array.of(0x17, 0x80, 0, 0, 0))).toThrow(/Escape sample rate index illegal in ADTS/);
  expect(() => adtsHeaderFromConfig(Uint8Array.of(0x12, 0x14))).toThrow(/960\/120 MDCT window/);
  expect(() => adtsHeaderFromConfig(Uint8Array.of(0x12, 0x00))).toThrow(/program config element/);
  expect(() => adtsHeaderFromConfig(Uint8Array.of(0x2b, 0x92, 0x08, 0x00))).toThrow(/explicit SBR/);
  expect(() => adtsHeaderFromConfig(Uint8Array.of(0x12, 0x10, 0x56, 0xe5, 0x80))).toThrow(/Implicit HE-AAC/);
  const errors: MpegTsMuxError[] = [];
  try { adtsHeaderFromConfig(Uint8Array.of(0x17, 0x80, 0, 0, 0)); } catch (error) { errors.push(error as MpegTsMuxError); }
  expect(errors[0]!.native).toBe(true);
});

/** Split a TS byte stream into packets and PES/PSI payloads with a naive parser. */
function parseTs(bytes: Uint8Array) {
  expect(bytes.length % 188).toBe(0);
  const packets: {pid: number; start: boolean; cc: number; af: Uint8Array | null; payload: Uint8Array}[] = [];
  for (let at = 0; at < bytes.length; at += 188) {
    const p = bytes.subarray(at, at + 188);
    expect(p[0]).toBe(0x47);
    const pid = ((p[1]! & 0x1f) << 8) | p[2]!, hasAf = (p[3]! & 0x20) !== 0, afLength = hasAf ? p[4]! + 1 : 0;
    packets.push({pid, start: (p[1]! & 0x40) !== 0, cc: p[3]! & 15, af: hasAf ? p.subarray(5, 4 + afLength) : null, payload: p.subarray(4 + afLength)});
  }
  return packets;
}
const avcC = Uint8Array.of(1, 0x42, 0xc0, 0x1e, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0xc0, 0x1e, 1, 0, 3, 0x68, 0xce, 0x3c);
const lengthPrefixed = (...nals: number[][]) => Uint8Array.from(nals.flatMap(nal => [0, 0, nal.length >> 8, nal.length & 0xff, ...nal]));

it('converts AVCC packets to Annex B like a naive restatement of h264_mp4toannexb', () => {
  const bsf = new H264Mp4ToAnnexB(avcC, {maxOutputBytes: 1 << 20});
  expect([...bsf.outputExtradata!]).toEqual([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0, 0, 0, 1, 0x68, 0xce, 0x3c]);
  // IDR without in-band parameter sets: out-of-band SPS/PPS (already start-coded), then a 3-byte start code.
  expect([...bsf.filter(lengthPrefixed([0x06, 0x05, 1], [0x65, 0x88, 0x80]))]).toEqual([0, 0, 0, 1, 0x06, 0x05, 1, 0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0, 0, 1, 0x65, 0x88, 0x80]);
  // Non-IDR: first NAL gets 4 bytes, later ones 3.
  expect([...bsf.filter(lengthPrefixed([0x41, 0x9a], [0x41, 0x9b]))]).toEqual([0, 0, 0, 1, 0x41, 0x9a, 0, 0, 1, 0x41, 0x9b]);
  // In-band SPS/PPS: 4-byte start codes for parameter sets and nothing inserted.
  expect([...bsf.filter(lengthPrefixed([0x67, 1], [0x68, 2], [0x65, 0x88]))]).toEqual([0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 2, 0, 0, 1, 0x65, 0x88]);
  expect(() => bsf.filter(Uint8Array.of(0, 0, 0, 9, 0x41))).toThrow(H264BitstreamFilterError);
  expect(() => bsf.filter(new Uint8Array(0))).toThrow(H264BitstreamFilterError);
  expect(() => new H264Mp4ToAnnexB(Uint8Array.of(1, 2, 3), {maxOutputBytes: 1 << 20})).toThrow(/Invalid extradata size/);
  const annexB = new H264Mp4ToAnnexB(Uint8Array.of(0, 0, 1, 0x67), {maxOutputBytes: 1 << 20});
  const packet = Uint8Array.of(0, 0, 0, 1, 0x65);
  expect(annexB.filter(packet)).toBe(packet);
});

it('writes MPEG-TS tables, AUD-prefixed PES with 1.4 s muxer delay and ADTS audio that a naive parser reassembles', () => {
  const chunks: Uint8Array[] = [];
  const muxer = new MpegTsMuxer([{codec: 'h264', extradata: avcC}, {codec: 'aac', extradata: Uint8Array.of(0x12, 0x10), sampleRate: 44100, language: 'eng'}], {maxDelay: 700000n, patPeriodUs: 1n << 50n, sdtPeriodUs: 1n << 50n, maxBsfOutputBytes: 1 << 20}, bytes => chunks.push(bytes.slice()));
  muxer.resendHeaders();
  const idr = lengthPrefixed([0x65, 0x88, 0x80, ...new Array(400).fill(7)]), aac = Uint8Array.from({length: 100}, (_, i) => i);
  muxer.writePacket(0, {data: idr, pts: 3600n, dts: 0n, flags: 1});
  muxer.writePacket(1, {data: aac, pts: 0n, dts: 0n, flags: 1});
  muxer.writePacket(1, {data: aac, pts: 2090n, dts: 2090n, flags: 1});
  muxer.flush();
  const stream = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  chunks.reduce((at, c) => { stream.set(c, at); return at + c.length; }, 0);
  const packets = parseTs(stream);
  expect(packets.slice(0, 3).map(p => p.pid)).toEqual([0x11, 0x0000, 0x1000]); // SDT, PAT, PMT
  for (const table of packets.slice(0, 3)) {
    const length = ((table.payload[2]! & 0x0f) << 8) | table.payload[3]!, section = table.payload.subarray(1, 4 + length);
    expect(mpegtsCrc32(section)).toBe(0); // CRC over the section including its CRC is zero
  }
  const pmt = packets[2]!.payload.subarray(1);
  expect([...pmt.subarray(8, 12)]).toEqual([0xe1, 0x00, 0xf0, 0x00]); // PCR pid 0x100, no program info
  expect([...pmt.subarray(12, 17)]).toEqual([0x1b, 0xe1, 0x00, 0xf0, 0x00]);
  expect([...pmt.subarray(17, 28)]).toEqual([0x0f, 0xe1, 0x01, 0xf0, 0x06, 0x0a, 4, 0x65, 0x6e, 0x67, 0]);
  const video = packets.filter(p => p.pid === 0x100), audio = packets.filter(p => p.pid === 0x101);
  expect(video.map(p => p.cc)).toEqual(video.map((_, i) => i & 15));
  expect(video[0]!.af![0]! & 0x50).toBe(0x50); // random access + PCR
  const pes = Buffer.concat(video.map(p => p.payload));
  expect([...pes.subarray(0, 9)]).toEqual([0, 0, 1, 0xe0, 0, 0, 0x80, 0xc0, 10]);
  const decode = (at: number) => (BigInt(pes[at]! & 0x0e) << 29n) | (BigInt(pes[at + 1]!) << 22n) | (BigInt(pes[at + 2]! & 0xfe) << 14n) | (BigInt(pes[at + 3]!) << 7n) | BigInt(pes[at + 4]! >> 1);
  expect([decode(9), decode(14)]).toEqual([3600n + 126000n, 126000n]);
  expect([...pes.subarray(19, 25)]).toEqual([0, 0, 0, 1, 9, 0xf0]);
  expect(pes.subarray(25).equals(Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0, 0, 1, ...idr.subarray(4)]))).toBe(true);
  // Both AAC frames share one PES (within max_audio_delay), each with a 7-byte ADTS header.
  expect(audio.filter(p => p.start)).toHaveLength(1);
  const apes = Buffer.concat(audio.map(p => p.payload)), adtsLength = 107;
  expect(apes.readUInt16BE(4)).toBe(2 * adtsLength + 8);
  expect([...apes.subarray(14, 21)]).toEqual([0xff, 0xf1, 0x50, 0x80 | (adtsLength >> 11), (adtsLength >> 3) & 0xff, ((adtsLength & 7) << 5) | 0x1f, 0xfc]);
  expect(() => new MpegTsMuxer([{codec: 'aac', extradata: new Uint8Array(0)}], {maxDelay: 0n, patPeriodUs: 0n, sdtPeriodUs: 0n, maxBsfOutputBytes: 1 << 20}, () => undefined)).toThrow(/extradata missing/);
});

const baseOptions: HlsOptions = {time: 2000000n, initTime: 0n, listSize: 5, playlistType: 0, startNumber: 0n, flags: 0, allowCache: -1, playlist: '/o/out.m3u8'};
/** 25 fps video with a keyframe every `gop` frames, durations 3600 ticks. */
function segmentVideo(options: Partial<HlsOptions>, frames: number, gop: number) {
  const segmenter = new HlsSegmenter({...baseOptions, ...options}, ['video']), cuts: number[] = [];
  for (let i = 0; i < frames; i++) if (segmenter.packet(0, BigInt(i * 3600), 3600n, i % gop === 0)) cuts.push(i);
  segmenter.finish();
  return {segmenter, cuts};
}

it('cuts segments on keyframes once the elapsed time reaches hls_time * number, like a naive model', () => {
  for (const [time, gop] of [[1000000n, 10], [500000n, 7], [0n, 5], [2000000n, 3]] as const) {
    const {segmenter, cuts} = segmentVideo({time, listSize: 0}, 100, gop);
    const expected: number[] = [];
    let number = 1n;
    for (let i = 1; i < 100; i++) if (i % gop === 0 && BigInt(i * 40000) >= time * number) { expected.push(i); number++; }
    expect(cuts, `${time}/${gop}`).toEqual(expected);
    const bounds = [0, ...expected, 100];
    // Each segment lasts until the next cut; the last is (frames after its first) + one frame duration.
    const durations = bounds.slice(1).map((end, k) => (end - bounds[k]!) * 0.04);
    expect(segmenter.files.map(file => file.duration.toFixed(6))).toEqual(durations.map(value => value.toFixed(6)));
    expect(segmenter.files.map(file => file.filename)).toEqual(durations.map((_, k) => `out${k}.ts`));
  }
});

it('keeps hls_init_time for every VOD segment but switches sliding windows to hls_time after the init list', () => {
  const vod = segmentVideo({time: 1000000n, initTime: 200000n, playlistType: HLS_PLAYLIST_TYPE_VOD}, 60, 5);
  expect(vod.cuts).toEqual([5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
  const sliding = segmentVideo({time: 1000000n, initTime: 200000n, listSize: 2}, 100, 5);
  // recording_time * number until the window first drops an entry (after the third segment), then
  // init_time * nb_entries + (sequence - start - nb_entries) * hls_time.
  expect(sliding.cuts).toEqual([5, 10, 15, 35, 60, 85]);
  expect(sliding.segmenter.playlist()).toBe('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:1.000000,\nout5.ts\n#EXTINF:0.600000,\nout6.ts\n#EXT-X-ENDLIST\n');
});

it('writes playlist headers, sequence and flags like hls_window', () => {
  const {segmenter} = segmentVideo({time: 1000000n, startNumber: 9n, allowCache: 0, playlistType: 1, flags: HLS_FLAG_SPLIT_BY_TIME | HLS_FLAG_INDEPENDENT_SEGMENTS, segmentFilename: '/s/p%02d.ts'}, 30, 100);
  expect(segmenter.warnings[0]).toMatch(/cannot be enabled together/);
  expect(segmenter.playlist()).toBe('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-ALLOW-CACHE:NO\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:9\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:1.000000,\np09.ts\n#EXTINF:0.200000,\np10.ts\n#EXT-X-ENDLIST\n');
  expect(() => new HlsSegmenter({...baseOptions, segmentFilename: '/s/fixed.ts'}, ['video'])).toThrow(/Invalid segment filename template/);
});

it('keeps vs->end_pts at AV_NOPTS_VALUE when the reference video stream never has a packet', () => {
  const segmenter = new HlsSegmenter({...baseOptions, time: 100000n}, ['video', 'video']);
  const cuts = [0, 1, 2, 3].map(i => segmenter.packet(1, BigInt(i * 9000), 9000n, true));
  segmenter.finish();
  expect(cuts).toEqual([false, true, true, true]);
  expect(formatFixed6(segmenter.files[0]!.duration)).toBe(formatFixed6(Number(BigInt.asIntN(64, 9000n + (1n << 63n))) / 90000));
  expect(segmenter.playlist()).toContain('#EXT-X-TARGETDURATION:0\n');
});

function header(streamIndex: number, sampleIndex: number, pts: bigint, dts: bigint, duration: bigint, flags: number, den: bigint): {stream: number; header: Mp4PacketHeader} {
  return {stream: streamIndex, header: {streamIndex, sampleIndex: BigInt(sampleIndex), size: 10, position: 0n, pts, dts, duration, flags, timeBase: {num: 1n, den}}};
}
it('plans streamcopy packets: drops leading non-keyframes, interleaves by dts and shifts negative timestamps', () => {
  const video = {type: 'video' as const, sampleRate: 0, frameSamples: 0}, audio = {type: 'audio' as const, sampleRate: 48000, frameSamples: 1024};
  const packets = planHlsPackets([
    header(0, 0, 0n, -800n, 800n, 0, 20000n), // dropped: not a keyframe
    header(0, 1, 800n, -800n, 800n, 1, 20000n),
    header(1, 0, -1024n, -1024n, 1024n, 1, 48000n),
    header(0, 2, 2400n, 0n, 800n, 0, 20000n),
    header(1, 1, 0n, 0n, 1024n, 1, 48000n),
    header(1, 2, 1024n, 1024n, 1024n, 1, 48000n),
  ], [video, audio], 100);
  // Video: 90 kHz = 4.5 ticks per 1/20000; audio via av_rescale_delta at 1/48000.
  expect(packets.map(p => [p.stream, p.dts, p.pts])).toEqual([[0, 0n, 7200n], [1, 1680n, 1680n], [0, 3600n, 14400n], [1, 3600n, 3600n], [1, 5520n, 5520n]]);
  // Equal dts: the lower stream index first.
  const tie = planHlsPackets([header(1, 0, 0n, 0n, 1024n, 1, 48000n), header(0, 0, 0n, 0n, 800n, 1, 20000n)], [video, audio], 10);
  expect(tie.map(p => p.stream)).toEqual([0, 1]);
  // Non-monotonic dts becomes last + 1.
  const fixed = planHlsPackets([header(0, 0, 0n, 0n, 1n, 1, 90000n), header(0, 1, 5n, 0n, 1n, 0, 90000n)], [video], 10);
  expect(fixed.map(p => [p.dts, p.pts])).toEqual([[0n, 0n], [1n, 5n]]);
  expect(() => planHlsPackets([header(0, 0, 0n, 0n, 0n, 1, 90000n)], [video], 10)).toThrow(/zero-duration video/);
});

it('routes HLS commands and refuses unsupported HLS features before any I/O', async () => {
  expect(wantsHlsMux(parseArgv(['-i', '/a.mp4', '-c', 'copy', '/o/x.m3u8']))).toBe(true);
  expect(wantsHlsMux(parseArgv(['-i', '/a.mp4', '-c', 'copy', '/o/x.mp4']))).toBe(false);
  const refusals: [string[], RegExp][] = [
    [['-hls_segment_type', 'fmp4'], /fMP4 segments/], [['-hls_key_info_file', '/k'], /encryption/], [['-hls_enc', '1'], /encryption/],
    [['-master_pl_name', 'm.m3u8'], /master playlists/], [['-var_stream_map', 'v:0'], /variant streams/], [['-hls_subtitle_path', '/s'], /WebVTT/],
    [['-hls_flags', 'delete_segments'], /delete_segments/], [['-hls_flags', 'single_file'], /single_file/], [['-hls_flags', 'append_list'], /append_list/],
    [['-hls_flags', 'temp_file'], /temp_file/], [['-hls_flags', 'program_date_time'], /program_date_time/], [['-hls_flags', '-1+2'], /delete_segments/],
    [['-hls_segment_filename', 'rel%d.ts'], /absolute virtual file path/], [['-hls_segment_type', 'fmp4*1'], /fMP4 segments/], [['-method', 'PUT'], /HTTP/],
    [['-hls_flags', 'second_level_segment_index'], /second_level_segment_index/], [['-c', 'aac'], /-c copy/],
  ];
  for (const [options, message] of refusals) {
    let reads = 0, writes = 0;
    const result = await new FFmpeg({backend: createMediaBackend(), filesystem: {async openRead() { reads++; throw Error('opened'); }, async openWrite() { writes++; throw Error('opened'); }}}).exec(['-i', '/in.mp4', '-c', 'copy', ...options, '-f', 'hls', '/o/out.m3u8']);
    expect(result.exitCode, options.join(' ')).toBe(1);
    if (options[1] === 'aac') { expect(reads).toBe(1); expect(String((result.error as Error).message)).toMatch(/opened/); continue; }
    expect(String((result.error as Error).message), options.join(' ')).toMatch(message);
    expect([reads, writes]).toEqual([0, 0]);
  }
  const context = {filesystem: {openRead: async () => { throw Error(); }, openWrite: async () => { throw Error(); }}, signal: new AbortController().signal, budget: {maxResidentBytes: 1 << 26, maxBufferBytes: 65536, maxCpuTimeMs: 1000, maxPendingPackets: 8}};
  expect(() => preflightHlsCopy(parseArgv(['-i', '/in.mp4', '-c', 'copy', 'http://host/out.m3u8']), context)).toThrow(/HTTP/);
  expect(() => preflightHlsCopy(parseArgv(['-i', '/in.mp4', '-c', 'copy', '-hls_time', '1', '/o/out.mp4']), context)).toThrow(/requires the hls output format/);
  expect(() => preflightHlsCopy(parseArgv(['-hls_time', '1', '-i', '/in.mp4', '-c', 'copy', '/o/out.m3u8']), context)).toThrow(/is an output option/);
  const accepted = preflightHlsCopy(parseArgv(['-n', '-y', '-i', '/in.mp4', '-c', 'copy', '-hls_flags', 'omit_endlist', '-hls_flags', 'split_by_time+round_durations-round_durations', '-hls_time', '1.5', '-hls_enc', '0', '/o/out.m3u8']), context);
  expect(accepted.options).toMatchObject({time: 1500000n, flags: HLS_FLAG_SPLIT_BY_TIME, listSize: 5, allowCache: -1});
});

it('parses hls muxer INT, INT64 and FLAGS options like opt.c set_string_number/write_number', () => {
  // Naive restatement: the double value, a range check on it, then round-half-even storage.
  const halfEven = (value: number) => { const low = Math.floor(value); return value - low !== 0.5 ? Math.round(value) : low % 2 === 0 ? low : low + 1; };
  for (const [text, value] of [['1.5', 1.5], ['2.5', 2.5], ['1k', 1000], ['0x10', 16], ['1e3', 1000], ['3*2+0.5', 6.5], ['default', 5], ['max', 2147483647], ['min', 0], ['none', 0]] as const)
    expect(parseHlsNumericOption('hls_list_size', text, 'darwin-arm64'), text).toBe(BigInt(halfEven(value)));
  expect(parseHlsNumericOption('hls_playlist_type', 'vod', 'darwin-arm64')).toBe(2n);
  expect(parseHlsNumericOption('hls_playlist_type', 'event*2', 'darwin-arm64')).toBe(2n);
  expect(parseHlsNumericOption('hls_playlist_type', '1.4', 'darwin-arm64')).toBe(1n);
  expect(parseHlsNumericOption('hls_segment_type', 'fmp4-1', 'darwin-arm64')).toBe(0n);
  expect(parseHlsNumericOption('hls_allow_cache', '1.0', 'darwin-arm64')).toBe(1n);
  expect(parseHlsNumericOption('hls_allow_cache', 'all', 'darwin-arm64')).toBe(-1n);
  // (double)9223372036854775806 == 2^63 == (double)INT64_MAX: stored as INT64_MAX.
  expect(parseHlsNumericOption('start_number', '9223372036854775806', 'darwin-arm64')).toBe(9223372036854775807n);
  expect(parseHlsNumericOption('start_number', '9223372036854775000', 'darwin-arm64')).toBe(9223372036854774784n);
  expect(parseHlsNumericOption('start_number', '2.5', 'darwin-arm64')).toBe(2n);
  // FLAGS: '+'/'-' combine with the stored unsigned value; a leading '-' on a fresh value clears.
  const flags = (text: string) => Number(BigInt.asUintN(32, parseHlsNumericOption('hls_flags', text, 'darwin-arm64')));
  expect([flags('16'), flags('0x10+round_durations-0x10'), flags('-1'), flags('+omit_endlist+16'), flags('all'), flags('1e1'), flags('65536')]).toEqual([16, 4, 0, 16, 0xffffffff, 10, 65536]);
  const failure = (name: string, text: string) => { try { parseHlsNumericOption(name, text, 'darwin-arm64'); } catch (error) { return [(error as {exitCode?: number}).exitCode, (error as Error).message]; } return null; };
  expect(failure('hls_playlist_type', '3')).toEqual([222, "Value 3.000000 for parameter 'hls_playlist_type' out of range [0 - 2]"]);
  expect(failure('hls_playlist_type', 'vod+1')).toEqual([222, "Value 3.000000 for parameter 'hls_playlist_type' out of range [0 - 2]"]);
  expect(failure('hls_segment_type', '2')).toEqual([222, "Value 2.000000 for parameter 'hls_segment_type' out of range [0 - 1]"]);
  expect(failure('hls_list_size', '2147483647.6')).toEqual([222, "Value 2147483647.600000 for parameter 'hls_list_size' out of range [0 - 2.14748e+09]"]);
  expect(failure('start_number', '1e19')).toEqual([222, "Value 10000000000000000000.000000 for parameter 'start_number' out of range [0 - 9.22337e+18]"]);
  expect(failure('hls_list_size', '1/0')).toEqual([222, "Value inf for parameter 'hls_list_size' out of range [0 - 2.14748e+09]"]);
  expect(failure('hls_flags', '16.5')).toEqual([222, "Value 16.500000 for parameter 'hls_flags' is not a valid set of 32bit integer flags"]);
  expect(failure('hls_flags', '4294967296')).toEqual([222, "Value 4294967296.000000 for parameter 'hls_flags' is not a valid set of 32bit integer flags"]);
  for (const [name, text] of [['hls_flags', 'bogus'], ['hls_flags', '1e-1'], ['hls_list_size', 'nan'], ['hls_list_size', 'abc'], ['hls_allow_cache', 'yes'], ['hls_allow_cache', '1+'], ['hls_playlist_type', 'live']] as const)
    expect(failure(name, text), text).toEqual([234, `Unable to parse "${name}" option value "${text}"`]);
});

it('builds the muxer option dictionary like av_dict_set: replacement swaps in the last entry, FLAGS +/- values append', () => {
  const dictionary = hlsOptionDictionary([{name: '-hls_list_size', value: '-1'}, {name: '-hls_playlist_type', value: '3'}, {name: '-hls_time', value: '1'}, {name: '-hls_list_size', value: '2'}, {name: '-hls_flags', value: 'omit_endlist'}, {name: '-hls_flags', value: '+round_durations'}, {name: '-hls_flags', value: '-omit_endlist'}]);
  expect(dictionary).toEqual([{name: '-hls_time', value: '1'}, {name: '-hls_playlist_type', value: '3'}, {name: '-hls_list_size', value: '2'}, {name: '-hls_flags', value: 'omit_endlist+round_durations-omit_endlist'}]);
  expect(hlsOptionDictionary([{name: '-hls_flags', value: 'omit_endlist'}, {name: '-hls_flags', value: 'round_durations'}])).toEqual([{name: '-hls_flags', value: 'round_durations'}]);
});

it('wraps the int64 segment sequence number in two\'s complement like the reference build', () => {
  const max = (1n << 63n) - 1n;
  const segmenter = new HlsSegmenter({time: 1000000n, initTime: 0n, listSize: 5, playlistType: 0, startNumber: max, flags: 0, allowCache: -1, playlist: '/o/out.m3u8'}, ['video']);
  for (let second = 0; second < 4; second++) segmenter.packet(0, BigInt(second) * 90000n, 90000n, true);
  segmenter.finish();
  expect(segmenter.files.map(file => file.filename)).toEqual(['out9223372036854775807.ts', 'out-9223372036854775808.ts', 'out-9223372036854775807.ts', 'out-9223372036854775806.ts']);
  // EXT-X-MEDIA-SEQUENCE = FFMAX(start_number, sequence - nb_entries) with a wrapped sequence.
  expect(segmenter.playlist()).toContain('#EXT-X-MEDIA-SEQUENCE:9223372036854775807\n');
});
