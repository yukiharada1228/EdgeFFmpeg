import {readFileSync,readdirSync,mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {memoryFileSystem} from './hls-mux.js';
import {pinnedReference} from './reference-identity.js';

export const DASH_BUDGET = {maxResidentBytes: 256 * 1024 * 1024, maxBufferBytes: 1 << 21, maxPendingPackets: 8, maxCpuTimeMs: 20000};
export const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('hex');

/** Verifies the pinned reference binary once per process. */
let verified = false;
export function verifyDashReference(): void {
  if (verified) return;
  const reference = pinnedReference();
  if (createHash('sha256').update(readFileSync('.build/reference/ffmpeg')).digest('hex') !== reference.ffmpeg) throw Error('Reference ffmpeg differs from the pin');
  verified = true;
}

/** Run Edge on /in.mp4 -> /out/out.mpd with `options` placed before the output. */
export async function runEdgeDash(bytes: Uint8Array, options: readonly string[], inputOptions: readonly string[] = [], manifest = '/out/out.mpd'): Promise<{result: ExecResult; files: Map<string, Buffer>; opens: {path: string; overwrite: boolean | undefined}[]}> {
  const memory = memoryFileSystem(bytes);
  const result = await new FFmpeg({backend: createMediaBackend(), budget: DASH_BUDGET, filesystem: memory.filesystem}).exec([...inputOptions, '-i', '/in.mp4', ...options, manifest]);
  return {result, files: memory.files, opens: memory.opens};
}

/** Run the reference with the same options in a scratch directory; `/out/` prefixes map into it. */
export function runNativeDash(bytes: Uint8Array, options: readonly string[], inputOptions: readonly string[] = [], manifest = '/out/out.mpd'): {status: number | null; stderr: string; files: Map<string, Buffer>} {
  verifyDashReference();
  const dir = mkdtempSync(join(tmpdir(), 'edge-dash-native-'));
  try {
    const input = join(dir, 'in.mp4'), out = join(dir, 'out');
    writeFileSync(input, bytes);
    mkdirSync(out);
    const map = (value: string) => value.startsWith('/out/') ? join(out, value.slice(5)) : value;
    const run = spawnSync('.build/reference/ffmpeg', ['-v', 'error', '-y', ...inputOptions, '-i', input, ...options.map(map), map(manifest)], {encoding: 'utf8', timeout: 60000});
    const files = new Map<string, Buffer>();
    for (const name of readdirSync(out)) files.set('/out/' + name, readFileSync(join(out, name)));
    return {status: run.status, stderr: run.stderr, files};
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** Generate an input with the reference (arguments before the output path); returns its bytes. */
export function nativeInput(args: readonly string[], extension = 'mp4'): Buffer {
  verifyDashReference();
  const dir = mkdtempSync(join(tmpdir(), 'edge-dash-input-'));
  try {
    const file = join(dir, 'in.' + extension);
    const run = spawnSync('.build/reference/ffmpeg', ['-v', 'error', '-y', ...args, file], {encoding: 'utf8', timeout: 60000});
    if (run.status !== 0) throw Error('Native input generation failed: ' + run.stderr);
    return readFileSync(file);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** First differing byte of two outputs. */
export function describeDashDifference(name: string, actual: Buffer | undefined, expected: Buffer): string {
  if (!actual) return name + ' missing';
  let i = 0;
  while (i < expected.length && actual[i] === expected[i]) i++;
  return `${name} differs at byte ${i}, sizes ${actual.length}/${expected.length}`;
}
