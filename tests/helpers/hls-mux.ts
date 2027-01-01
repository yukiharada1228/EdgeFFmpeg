import {readFileSync,readdirSync,mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult,VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from './reference-identity.js';

export interface HlsInput {id: string; args: string[]; sha256: string; input: string}
const root = 'compat/behavior-specs/hls-mux/';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The stored HLS inputs after verifying the manifest, every input hash and the pinned reference binary. */
export function loadHlsInputs(): HlsInput[] {
  const manifest = JSON.parse(readFileSync(root + 'manifest.json', 'utf8')) as {inputs: number; sha256: Record<string, string>};
  for (const [name, digest] of Object.entries(manifest.sha256)) if (sha(readFileSync(root + name)) !== digest) throw Error('HLS corpus file changed: ' + name);
  const inputs = JSON.parse(readFileSync(root + 'inputs.json', 'utf8')) as HlsInput[];
  if (inputs.length !== manifest.inputs) throw Error('Incomplete HLS corpus');
  for (const row of inputs) if (sha(Buffer.from(row.input, 'base64')) !== row.sha256) throw Error('HLS input changed: ' + row.id);
  const reference = pinnedReference();
  if (sha(readFileSync('.build/reference/ffmpeg')) !== reference.ffmpeg) throw Error('Reference ffmpeg differs from the pin');
  return inputs;
}

/** An in-memory VFS over one input that records every committed output and every open. */
export function memoryFileSystem(bytes: Uint8Array, hooks: {write?: (path: string, count: number) => void} = {}) {
  const files = new Map<string, Buffer>(), opens: {path: string; overwrite: boolean | undefined}[] = [];
  let reads = 0, aborted = 0;
  const filesystem: VirtualFileSystem = {
    async openRead() { reads++; return {size: BigInt(bytes.length), async readAt(at, length) { return bytes.slice(Number(at), Number(at) + length); }}; },
    async openWrite(path, options) {
      opens.push({path, overwrite: options?.overwrite});
      const parts: Uint8Array[] = [];
      let count = 0;
      return {
        async write(part) { hooks.write?.(path, ++count); parts.push(part.slice()); },
        async commit() { files.set(path, Buffer.concat(parts)); },
        async abort() { aborted++; parts.length = 0; },
      };
    },
  };
  return {filesystem, files, opens, get reads() { return reads; }, get aborted() { return aborted; }};
}

export const HLS_BUDGET = {maxResidentBytes: 64 * 1024 * 1024, maxBufferBytes: 65536, maxPendingPackets: 8, maxCpuTimeMs: 10000};

/** Run Edge on /in.mp4 -> /out/out.m3u8 with `options` placed before the output. */
export async function runEdgeHls(bytes: Uint8Array, options: readonly string[], inputOptions: readonly string[] = []): Promise<{result: ExecResult; files: Map<string, Buffer>}> {
  const memory = memoryFileSystem(bytes);
  const result = await new FFmpeg({backend: createMediaBackend(), budget: HLS_BUDGET, filesystem: memory.filesystem}).exec([...inputOptions, '-i', '/in.mp4', ...options, '/out/out.m3u8']);
  return {result, files: memory.files};
}

/** Run the reference with the same options in a scratch directory; `/out/` prefixes map into it. */
export function runNativeHls(bytes: Uint8Array, options: readonly string[], inputOptions: readonly string[] = []): {status: number | null; stderr: string; files: Map<string, Buffer>} {
  const dir = mkdtempSync(join(tmpdir(), 'edge-hls-native-'));
  try {
    const input = join(dir, 'in.mp4'), out = join(dir, 'out');
    writeFileSync(input, bytes);
    mkdirSync(out);
    const mapped = options.map(value => value.startsWith('/out/') ? join(out, value.slice(5)) : value);
    const run = spawnSync('.build/reference/ffmpeg', ['-v', 'error', '-y', ...inputOptions, '-i', input, ...mapped, join(out, 'out.m3u8')], {encoding: 'utf8', timeout: 20000});
    const files = new Map<string, Buffer>();
    for (const name of readdirSync(out)) files.set('/out/' + name, readFileSync(join(out, name)));
    return {status: run.status, stderr: run.stderr, files};
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** First differing byte of two outputs, as a readable TS packet position. */
export function describeDifference(name: string, actual: Buffer | undefined, expected: Buffer): string {
  if (!actual) return name + ' missing';
  let i = 0;
  while (i < expected.length && actual[i] === expected[i]) i++;
  return `${name} differs at byte ${i} (TS packet ${Math.floor(i / 188)}), sizes ${actual.length}/${expected.length}`;
}
