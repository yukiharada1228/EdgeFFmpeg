import {it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {loadHlsInputs,runNativeHls,describeDifference} from '../helpers/hls-mux.js';

const inputs = loadHlsInputs();

it('writes byte-identical HLS playlists and segments through the Node launcher and its real filesystem', () => {
  const root = mkdtempSync(join(tmpdir(), 'edge-node-hls-'));
  try {
    for (const [id, options] of [['h264-aac-mono', ['-hls_time', '0.5']], ['aac-only', ['-hls_time', '1', '-hls_playlist_type', 'vod']], ['h264-bframes-aac-eng', ['-hls_time', '0.3', '-hls_segment_filename', '/out/s%03d.ts', '-start_number', '4']]] as const) {
      const bytes = Buffer.from(inputs.find(row => row.id === id)!.input, 'base64');
      rmSync(join(root, 'out'), {recursive: true, force: true});
      mkdirSync(join(root, 'out'));
      writeFileSync(join(root, 'in.mp4'), bytes);
      // A stale playlist is replaced, as Native does without -y.
      writeFileSync(join(root, 'out', 'out.m3u8'), 'stale');
      const args = ['-i', '/in.mp4', '-c', 'copy', ...options, '-f', 'hls', '/out/out.m3u8'];
      const run = spawnSync(process.execPath, [resolve('tools/cli/run.mjs'), '--root', root, '--', ...args], {encoding: 'utf8', timeout: 20000});
      expect(run.status, id + run.stderr).toBe(0);
      const report = JSON.parse(run.stdout) as {exitCode: number; outputs: string[]; diagnostics: unknown[]};
      const native = runNativeHls(bytes, ['-c', 'copy', ...options, '-f', 'hls']);
      expect(native.status, native.stderr).toBe(0);
      expect(report.exitCode).toBe(0);
      expect(report.outputs.at(-1)).toBe('/out/out.m3u8');
      expect([...report.outputs].sort()).toEqual([...native.files.keys()].sort());
      expect(readdirSync(join(root, 'out')).sort()).toEqual([...native.files.keys()].map(name => name.slice(5)).sort());
      for (const [name, data] of native.files) {
        const actual = readFileSync(join(root, name.slice(1)));
        if (!actual.equals(data)) throw Error(id + ': ' + describeDifference(name, actual, data));
      }
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
}, 60000);
