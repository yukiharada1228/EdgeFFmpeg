import {readFileSync,readdirSync,mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {memoryFileSystem} from './hls-mux.js';

export const SEGMENT_BUDGET = {maxResidentBytes: 64 * 1024 * 1024, maxBufferBytes: 65536, maxPendingPackets: 8, maxCpuTimeMs: 20000};

/** Run Edge on /in.mp4 with `args` (output paths under /out/) and record every committed file. */
export async function runEdgeSegment(bytes: Uint8Array, args: readonly string[], budget = SEGMENT_BUDGET, inputName = 'in.mp4'): Promise<{result: ExecResult; files: Map<string, Buffer>; opens: {path: string; overwrite: boolean | undefined}[]}> {
  const memory = memoryFileSystem(bytes);
  const result = await new FFmpeg({backend: createMediaBackend(), budget, filesystem: memory.filesystem}).exec(['-i', '/' + inputName, ...args]);
  return {result, files: memory.files, opens: memory.opens};
}

/** Run the reference with the same arguments in a scratch directory; `/out/` prefixes (also inside values) map into it. */
export function runNativeSegment(bytes: Uint8Array, args: readonly string[], inputName = 'in.mp4'): {status: number | null; stderr: string; files: Map<string, Buffer>} {
  const dir = mkdtempSync(join(tmpdir(), 'edge-segment-native-'));
  try {
    const input = join(dir, inputName), out = join(dir, 'out');
    writeFileSync(input, bytes);
    mkdirSync(out);
    const mapped = args.map(value => value.replaceAll('/out/', out + '/'));
    const run = spawnSync('.build/reference/ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', input, ...mapped], {encoding: 'utf8', timeout: 30000});
    const files = new Map<string, Buffer>();
    for (const name of readdirSync(out)) files.set('/out/' + name, readFileSync(join(out, name)));
    return {status: run.status, stderr: run.stderr, files};
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** First differing byte of two outputs. */
export function segmentDifference(name: string, actual: Buffer | undefined, expected: Buffer): string {
  if (!actual) return name + ' missing';
  let i = 0;
  while (i < expected.length && actual[i] === expected[i]) i++;
  return `${name} differs at byte ${i} (TS packet ${Math.floor(i / 188)}), sizes ${actual.length}/${expected.length}`;
}

/** Every stored MP4 input of the MP4 behaviour corpora. */
export function mp4Corpus(): {id: string; bytes: Buffer}[] {
  const rows: {id: string; bytes: Buffer}[] = [];
  for (const directory of readdirSync('compat/behavior-specs').filter(name => name.startsWith('mp4-')).sort())
    for (const file of readdirSync('compat/behavior-specs/' + directory).filter(name => name.endsWith('inputs.json')).sort()) {
      const parsed = JSON.parse(readFileSync(`compat/behavior-specs/${directory}/${file}`, 'utf8')) as unknown;
      for (const row of Array.isArray(parsed) ? parsed as {id?: string; input?: unknown}[] : [])
        if (typeof row.input === 'string') rows.push({id: `${directory}/${row.id}`, bytes: Buffer.from(row.input, 'base64')});
    }
  return rows;
}
