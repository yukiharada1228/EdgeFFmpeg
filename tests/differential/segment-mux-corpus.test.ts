import {it,expect} from 'vitest';
import {loadHlsInputs} from '../helpers/hls-mux.js';
import {mp4Corpus,runEdgeSegment,runNativeSegment,segmentDifference} from '../helpers/segment-mux.js';

// Every stored MP4 input of the MP4 behaviour corpora (edit lists, AAC priming and clocks, languages, multitrack,
// faststart, odd time bases and malformed AAC configurations) through -c copy -f segment into mpegts segments with a
// segment list: every segment file and the list byte-identical to the pinned reference, Native's header failures with
// its status and nothing published here, and the input shapes the MPEG-TS stream copy path refuses.
loadHlsInputs();

async function sweep(options: string[]) {
  const counts = {match: 0, nativeFailure: 0, refused: 0};
  const refusals = new Map<string, number>();
  for (const {id, bytes} of mp4Corpus()) {
    const args = [...options], native = runNativeSegment(bytes, args), {result, files} = await runEdgeSegment(bytes, args);
    if (native.status) {
      expect(result.exitCode, id + native.stderr + JSON.stringify(result.diagnostics)).toBe(native.status);
      expect(files.size, id).toBe(0);
      counts.nativeFailure++;
      continue;
    }
    if (result.exitCode) {
      // Refusals of the MPEG-TS stream copy path (no output published).
      expect(result.exitCode, id).toBe(1);
      expect(files.size, id).toBe(0);
      const message = (result.error as Error).message;
      refusals.set(message, (refusals.get(message) ?? 0) + 1);
      counts.refused++;
      continue;
    }
    expect([...files.keys()].sort(), id).toEqual([...native.files.keys()].sort());
    for (const [name, data] of native.files) if (!files.get(name)?.equals(data)) throw Error(id + ': ' + segmentDifference(name, files.get(name), data));
    counts.match++;
  }
  return {counts, refusals: Object.fromEntries([...refusals].sort())};
}

it('matches Native on 2596 MP4 corpus inputs with every stream mapped, 0.1 s segments and a CSV list', async () => {
  const result = await sweep(['-map', '0', '-c', 'copy', '-f', 'segment', '-segment_time', '0.1', '-segment_list', '/out/list.csv', '/out/seg%03d.ts']);
  expect(result.counts).toEqual({match: 2030, nativeFailure: 453, refused: 113});
  expect(result.refusals).toEqual({'MPEG-TS copy of MP4 video "mp4v" is not implemented; only H.264 (avc1/avc3) is': 113});
}, 900000);

it('matches Native on 2596 MP4 corpus inputs with default selection, reset timestamps and a windowed m3u8 list', async () => {
  const result = await sweep(['-c', 'copy', '-f', 'ssegment', '-segment_time', '0.3', '-reset_timestamps', '1', '-segment_list', '/out/list.m3u8', '-segment_list_size', '3', '/out/s%d.ts']);
  expect(result.counts).toEqual({match: 2039, nativeFailure: 444, refused: 113});
  expect(result.refusals).toEqual({
    'Automatic selection among 2 video streams including MP4 video "mp4v" is not implemented; use -map': 8,
    'MPEG-TS copy of MP4 video "mp4v" is not implemented; only H.264 (avc1/avc3) is': 105,
  });
}, 900000);
