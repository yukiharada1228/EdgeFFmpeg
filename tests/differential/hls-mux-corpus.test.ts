import {it,expect} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {loadHlsInputs,runEdgeHls,runNativeHls,describeDifference} from '../helpers/hls-mux.js';

// Every stored MP4 input of the MP4 behaviour corpora (edit lists, AAC priming and clocks, languages,
// multitrack, faststart, odd time bases and malformed AAC configurations) through -c copy -f hls.
loadHlsInputs();
function corpus(): {id: string; bytes: Buffer}[] {
  const rows: {id: string; bytes: Buffer}[] = [];
  for (const directory of readdirSync('compat/behavior-specs').filter(name => name.startsWith('mp4-')).sort())
    for (const file of readdirSync('compat/behavior-specs/' + directory).filter(name => name.endsWith('inputs.json')).sort()) {
      const parsed = JSON.parse(readFileSync(`compat/behavior-specs/${directory}/${file}`, 'utf8')) as unknown;
      for (const row of Array.isArray(parsed) ? parsed as {id?: string; input?: unknown}[] : [])
        if (typeof row.input === 'string') rows.push({id: `${directory}/${row.id}`, bytes: Buffer.from(row.input, 'base64')});
    }
  return rows;
}

async function sweep(options: string[]) {
  const counts = {match: 0, nativeFailure: 0, refusedMpeg4Part2: 0};
  for (const {id, bytes} of corpus()) {
    const args = [...options, '-c', 'copy', '-f', 'hls'], native = runNativeHls(bytes, args), {result, files} = await runEdgeHls(bytes, args);
    if (native.status) {
      // Header-time Native failures (unset sample rate 234, ADTS-incompatible configurations 183).
      expect(native.files.size, id).toBe(0);
      expect(result.exitCode, id + native.stderr).toBe(native.status);
      expect(files.size, id).toBe(0);
      counts.nativeFailure++;
      continue;
    }
    if (result.exitCode) {
      // The only refusal on these inputs: MPEG-4 Part 2 video, which the HLS path does not copy.
      expect((result.error as Error).message, id).toBe("HLS stream copy supports H.264 video only, not 'mp4v'");
      expect(files.size).toBe(0);
      counts.refusedMpeg4Part2++;
      continue;
    }
    expect([...files.keys()].sort(), id).toEqual([...native.files.keys()].sort());
    for (const [name, data] of native.files) if (!files.get(name)?.equals(data)) throw Error(id + ': ' + describeDifference(name, files.get(name), data));
    counts.match++;
  }
  return counts;
}

it('matches Native on 2596 MP4 corpus inputs with every stream mapped and 0.1 s segments', async () => {
  expect(await sweep(['-map', '0', '-hls_time', '0.1'])).toEqual({match: 2030, nativeFailure: 453, refusedMpeg4Part2: 113});
}, 600000);

it('matches Native on 2596 MP4 corpus inputs with default stream selection, a VOD playlist and split_by_time', async () => {
  expect(await sweep(['-hls_time', '0.3', '-hls_playlist_type', 'vod', '-hls_flags', 'split_by_time'])).toEqual({match: 2039, nativeFailure: 444, refusedMpeg4Part2: 113});
}, 600000);
