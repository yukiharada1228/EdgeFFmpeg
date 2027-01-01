import {it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {loadHlsInputs} from '../helpers/hls-mux.js';
import {runNativeSegment,segmentDifference} from '../helpers/segment-mux.js';

const inputs = loadHlsInputs();

it('writes byte-identical segments and segment lists through the Node launcher and its real filesystem', () => {
  const root = mkdtempSync(join(tmpdir(), 'edge-node-segment-'));
  try {
    const jobs: [string, string[]][] = [
      ['h264-aac-mono', ['-c', 'copy', '-f', 'segment', '-segment_time', '0.5', '-segment_list', '/out/list.csv', '/out/seg%03d.ts']],
      ['aac-only', ['-c', 'copy', '-f', 'ssegment', '-segment_time', '1', '-reset_timestamps', '1', '-segment_list', '/out/list.m3u8', '/out/a%d.ts']],
      ['h264-bframes-aac-eng', ['-c', 'copy', '-f', 'stream_segment', '-segment_frames', '4,9', '-segment_wrap', '2', '-segment_list', '/out/list.ffconcat', '/out/w%d.ts']],
    ];
    for (const [id, args] of jobs) {
      const bytes = Buffer.from(inputs.find(row => row.id === id)!.input, 'base64');
      rmSync(join(root, 'out'), {recursive: true, force: true});
      mkdirSync(join(root, 'out'));
      writeFileSync(join(root, 'in.mp4'), bytes);
      // A stale segment is replaced without -y: the segment muxers are AVFMT_NOFILE.
      writeFileSync(join(root, 'out', args.at(-1)!.slice(5).replace(/%(\d*)d/, (_all, width: string) => '0'.padStart(Number(width || 1), '0'))), 'stale');
      const run = spawnSync(process.execPath, [resolve('tools/cli/run.mjs'), '--root', root, '--', '-i', '/in.mp4', ...args], {encoding: 'utf8', timeout: 30000});
      expect(run.status, id + run.stderr).toBe(0);
      const report = JSON.parse(run.stdout) as {exitCode: number; outputs: string[]};
      const native = runNativeSegment(bytes, args);
      expect(native.status, native.stderr).toBe(0);
      expect(report.exitCode).toBe(0);
      expect([...report.outputs].sort()).toEqual([...native.files.keys()].sort());
      expect(readdirSync(join(root, 'out')).sort()).toEqual([...native.files.keys()].map(name => name.slice(5)).sort());
      for (const [name, data] of native.files) {
        const actual = readFileSync(join(root, name.slice(1)));
        if (!actual.equals(data)) throw Error(id + ': ' + segmentDifference(name, actual, data));
      }
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
}, 60000);
