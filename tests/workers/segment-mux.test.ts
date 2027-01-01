import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {loadHlsInputs} from '../helpers/hls-mux.js';
import {runNativeSegment,segmentDifference} from '../helpers/segment-mux.js';

it('publishes byte-identical segments and segment lists through R2 and rolls back every file on a write failure', async () => {
  const inputs = loadHlsInputs();
  const bundle = await build({entryPoints: ['tests/workers/segment-mux-fixture.ts'], tsconfig: 'tsconfig.json', bundle: true, metafile: true, write: false, platform: 'browser', format: 'esm'});
  expect(Object.keys(bundle.metafile.inputs).filter(path => path.startsWith('.build/'))).toEqual([]);
  const mf = new Miniflare(convertV4MiniflareOptions({modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-11-19', r2Buckets: ['BUCKET']}));
  try {
    const jobs: [string, string[]][] = [
      ['h264-aac-mono', ['-c', 'copy', '-f', 'segment', '-segment_time', '0.5', '-segment_list', '/output/list.csv', '/output/seg%03d.ts']],
      ['aac-only', ['-c', 'copy', '-f', 'ssegment', '-segment_time', '0.7', '-reset_timestamps', '1', '-segment_list', '/output/list.m3u8', '-segment_list_size', '2', '/output/a%d.ts']],
      ['h264-bframes-aac-eng', ['-c', 'copy', '-f', 'stream_segment', '-segment_times', '0.5,1', '-segment_list', '/output/list.ffconcat', '/output/b%d.ts']],
      ['h264-gop2', ['-c', 'copy', '-f', 'segment', '-segment_frames', '3,7', '-break_non_keyframes', '1', '-segment_wrap', '2', '/output/g%d.ts']],
    ];
    for (const [id, options] of jobs) {
      const row = inputs.find(input => input.id === id)!, bytes = Buffer.from(row.input, 'base64');
      const response = await mf.dispatchFetch('https://test/', {method: 'POST', body: JSON.stringify({input: row.input, options})});
      expect(response.status).toBe(200);
      const result = await response.json() as {exitCode: number; outputs: string[]; message: string | null; files: Record<string, string>; staged: number};
      expect(result.exitCode, id + result.message).toBe(0);
      expect(result.staged).toBe(0);
      const native = runNativeSegment(bytes, options.map(value => value.replace('/output/', '/out/')));
      expect(native.status, native.stderr).toBe(0);
      const expected = new Map([...native.files].map(([name, data]) => ['/output/' + name.slice(5), data]));
      expect(Object.keys(result.files).sort(), id).toEqual([...expected.keys()].sort());
      expect([...result.outputs].sort()).toEqual([...expected.keys()].sort());
      for (const [name, data] of expected) {
        const actual = Buffer.from(result.files[name]!, 'base64');
        if (!actual.equals(data)) throw Error(id + ': ' + segmentDifference(name, actual, data));
      }
    }
    const row = inputs.find(input => input.id === 'h264-aac-mono')!;
    const failed = await (await mf.dispatchFetch('https://test/', {method: 'POST', body: JSON.stringify({input: row.input, options: ['-c', 'copy', '-f', 'segment', '-segment_time', '0.5', '-segment_list', '/output/list.csv', '/output/seg%03d.ts'], mode: 'write-failure'})})).json() as {exitCode: number; outputs: string[]; files: Record<string, string>; staged: number};
    expect(failed.exitCode).toBe(1);
    expect(failed.outputs).toEqual([]);
    expect(failed.files).toEqual({});
    expect(failed.staged).toBe(0);
  } finally {
    await mf.dispose();
  }
}, 180000);
