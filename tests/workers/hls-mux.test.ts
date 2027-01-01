import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {loadHlsInputs,runNativeHls,describeDifference} from '../helpers/hls-mux.js';

it('publishes byte-identical HLS playlists and MPEG-TS segments through R2 and rolls back every file on a write failure', async () => {
  const inputs = loadHlsInputs();
  const bundle = await build({entryPoints: ['tests/workers/hls-mux-fixture.ts'], tsconfig: 'tsconfig.json', bundle: true, metafile: true, write: false, platform: 'browser', format: 'esm'});
  expect(Object.keys(bundle.metafile.inputs).filter(path => path.startsWith('.build/'))).toEqual([]);
  const mf = new Miniflare(convertV4MiniflareOptions({modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-11-19', r2Buckets: ['BUCKET']}));
  try {
    const jobs: [string, string[]][] = [
      ['h264-aac-mono', ['-c', 'copy', '-hls_time', '0.5', '-f', 'hls']],
      ['aac-only', ['-c', 'copy', '-hls_time', '1', '-hls_list_size', '0', '-f', 'hls']],
      ['h264-bframes-aac-eng', ['-c', 'copy', '-hls_time', '0.3', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments', '-hls_segment_filename', '/output/part_%02d.ts', '-f', 'hls']],
      ['h264-gop2', ['-c', 'copy', '-hls_time', '0.1', '-hls_list_size', '3', '-start_number', '2', '-hls_flags', 'omit_endlist', '-f', 'hls']],
    ];
    for (const [id, options] of jobs) {
      const row = inputs.find(input => input.id === id)!, bytes = Buffer.from(row.input, 'base64');
      const response = await mf.dispatchFetch('https://test/', {method: 'POST', body: JSON.stringify({input: row.input, options})});
      expect(response.status).toBe(200);
      const result = await response.json() as {exitCode: number; outputs: string[]; message: string | null; files: Record<string, string>; staged: number};
      expect(result.exitCode, id + result.message).toBe(0);
      expect(result.staged).toBe(0);
      const native = runNativeHls(bytes, options.map(value => value.replace('/output/', '/out/')));
      expect(native.status, native.stderr).toBe(0);
      const expected = new Map([...native.files].map(([name, data]) => ['/output/' + name.slice(5), data]));
      expect(Object.keys(result.files).sort(), id).toEqual([...expected.keys()].sort());
      expect([...result.outputs].sort()).toEqual([...expected.keys()].sort());
      for (const [name, data] of expected) {
        const actual = Buffer.from(result.files[name]!, 'base64');
        if (!actual.equals(data)) throw Error(id + ': ' + describeDifference(name, actual, data));
      }
    }
    const row = inputs.find(input => input.id === 'h264-aac-mono')!;
    const failed = await (await mf.dispatchFetch('https://test/', {method: 'POST', body: JSON.stringify({input: row.input, options: ['-c', 'copy', '-hls_time', '0.5', '-f', 'hls'], mode: 'write-failure'})})).json() as {exitCode: number; outputs: string[]; files: Record<string, string>; staged: number; message: string};
    expect(failed.exitCode).toBe(1);
    expect(failed.outputs).toEqual([]);
    expect(failed.files).toEqual({});
    expect(failed.staged).toBe(0);
  } finally {
    await mf.dispose();
  }
}, 180000);
