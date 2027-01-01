import type {R2Bucket} from '@cloudflare/workers-types';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createR2FileSystem} from '@edge-ffmpeg/storage-r2';

function encoded(data: Uint8Array) { let text = ''; for (let i = 0; i < data.length; i += 4096) text += String.fromCharCode(...data.subarray(i, i + 4096)); return btoa(text); }

/** POST {input: base64, options, mode?}: runs `-i /input/source.mp4 ...options /output/out.m3u8` over R2. */
export default {async fetch(request: Request, env: {BUCKET: R2Bucket}) {
  let row: {input: string; options: string[]; mode?: string};
  try {
    row = await request.json() as typeof row;
    if (typeof row.input !== 'string' || row.input.length > 200000 || !Array.isArray(row.options) || row.options.length > 32 || !row.options.every(value => typeof value === 'string' && value.length <= 128)) throw Error();
    if (row.mode !== undefined && row.mode !== 'write-failure') throw Error();
  } catch { return new Response('Invalid', {status: 400}); }
  const prefix = 'hls-' + crypto.randomUUID() + '/', binary = atob(row.input), bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  await env.BUCKET.put(prefix + 'input/source.mp4', bytes);
  const fs = createR2FileSystem({bucket: env.BUCKET, mounts: {'/input': prefix + 'input', '/output': prefix + 'output'}, maxReadBytes: 4096, output: {writableMounts: ['/output'], stagingPrefix: prefix + 'stage', partBytes: 5 * 1024 * 1024, maxWriteBytes: 65536, maxOutputBytes: 1 << 20}});
  let writes = 0;
  const filesystem = {...fs, openRead: fs.openRead.bind(fs), async openWrite(path: string, options?: {overwrite?: boolean}) {
    const writer = await fs.openWrite(path, options);
    return {...writer, async write(data: Uint8Array) { if (row.mode === 'write-failure' && ++writes === 3) throw Error('Injected write failure'); await writer.write(data); }};
  }};
  try {
    const result = await new FFmpeg({filesystem, backend: createMediaBackend(), budget: {maxResidentBytes: 16 * 1024 * 1024, maxBufferBytes: 65536, maxPendingPackets: 8, maxCpuTimeMs: 10000}}).exec(['-i', '/input/source.mp4', ...row.options, '/output/out.m3u8']);
    const files: Record<string, string> = {};
    for (const object of (await env.BUCKET.list({prefix: prefix + 'output/'})).objects) files['/output/' + object.key.slice((prefix + 'output/').length)] = encoded(new Uint8Array(await (await env.BUCKET.get(object.key))!.arrayBuffer()));
    return Response.json({exitCode: result.exitCode, outputs: result.outputs, message: result.error instanceof Error ? result.error.message : null, files, staged: (await env.BUCKET.list({prefix: prefix + 'stage/'})).objects.length});
  } finally {
    for (const object of (await env.BUCKET.list({prefix})).objects) await env.BUCKET.delete(object.key);
  }
}};
