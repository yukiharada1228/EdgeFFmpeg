import {it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {loadHlsInputs} from '../helpers/hls-mux.js';
import {runNativeDash,describeDashDifference} from '../helpers/dash-mux.js';

const inputs = loadHlsInputs();

it('writes byte-identical DASH manifests, init and media segments through the Node launcher and its real filesystem', () => {
  const root = mkdtempSync(join(tmpdir(), 'edge-node-dash-'));
  try {
    for (const [id, options] of [['h264-aac-mono', ['-seg_duration', '0.5']], ['aac-only', ['-seg_duration', '1', '-use_template', '0']], ['h264-bframes-aac-eng', ['-seg_duration', '0.3', '-single_file', '1']]] as const) {
      const bytes = Buffer.from(inputs.find(row => row.id === id)!.input, 'base64');
      rmSync(join(root, 'out'), {recursive: true, force: true});
      mkdirSync(join(root, 'out'));
      writeFileSync(join(root, 'in.mp4'), bytes);
      // A stale manifest is replaced, as Native does without -y.
      writeFileSync(join(root, 'out', 'out.mpd'), 'stale');
      const args = ['-i', '/in.mp4', '-c', 'copy', ...options, '-f', 'dash', '/out/out.mpd'];
      const run = spawnSync(process.execPath, [resolve('tools/cli/run.mjs'), '--root', root, '--', ...args], {encoding: 'utf8', timeout: 30000});
      expect(run.status, id + run.stderr).toBe(0);
      const report = JSON.parse(run.stdout) as {exitCode: number; outputs: string[]; diagnostics: unknown[]};
      const native = runNativeDash(bytes, ['-c', 'copy', ...options, '-f', 'dash']);
      expect(native.status, native.stderr).toBe(0);
      expect(report.exitCode).toBe(0);
      expect(report.outputs.at(-1)).toBe('/out/out.mpd');
      expect([...report.outputs].sort()).toEqual([...native.files.keys()].sort());
      expect(readdirSync(join(root, 'out')).sort()).toEqual([...native.files.keys()].map(name => name.slice(5)).sort());
      for (const [name, data] of native.files) {
        const actual = readFileSync(join(root, name.slice(1)));
        if (!actual.equals(data)) throw Error(id + ': ' + describeDashDifference(name, actual, data));
      }
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
}, 60000);
