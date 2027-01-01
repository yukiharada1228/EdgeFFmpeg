// SPDX-License-Identifier: LGPL-2.1-or-later
// Declared rawvideo -> FFV1 encoding with framecrc or raw bitstream output.
// Encoder option names/constants follow pinned libavcodec/ffv1enc.c; the
// framecrc lines follow libavformat/framecrcenc.c and framehash header
// printing. See packages/avcodec/NOTICE-FFV1.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import {parseVideoFrameRate, parseVideoSize, pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile, Rational, VideoFrameData} from '@edge-ffmpeg/avutil';
import {createFfv1Encoder, ffv1PixelFormat, Ffv1EncoderError} from '@edge-ffmpeg/avcodec';
import type {Ffv1Encoder} from '@edge-ffmpeg/avcodec';
import {openRawVideo, frameCrcChecksum} from '@edge-ffmpeg/containers';
import {assertOutputPolicy} from './output-policy.js';
import {needsRawVideoRateProbe} from './raw-video-rate.js';

const codecOptions = ['-c', '-codec', '-c:v', '-codec:v', '-c:v:0', '-codec:v:0', '-c:0', '-codec:0', '-vcodec'];
const streamSuffix = (name: string, base: string) => name === base || name === `${base}:v` || name === `${base}:v:0` || name === `${base}:0`;

/** True when the single output explicitly selects the ffv1 encoder for a declared rawvideo input. */
export function wantsFfv1RawVideo(command: ParsedCommand): boolean {
  if (command.inputs.length !== 1 || command.outputs.length !== 1) return false;
  if (command.inputs[0]!.options.filter(option => option.name === '-f').at(-1)?.value !== 'rawvideo') return false;
  return command.outputs[0]!.options.filter(option => codecOptions.includes(option.name)).at(-1)?.value === 'ffv1';
}

const constants: Record<string, Record<string, number>> = {
  coder: {rice: 0, range_def: -2, range_tab: 2, ac: 1},
  qtable: {default: -1, '8bit': 0, greater8bit: 1},
  strict: {very: 2, strict: 1, normal: 0, unofficial: -1, experimental: -2},
  slicecrc: {},
  context: {},
  level: {},
  g: {},
  slices: {}
};
const ranges: Record<string, [number, number]> = {coder: [-2, 2], qtable: [-1, 2], strict: [-2147483648, 2147483647], slicecrc: [-1, 2], context: [0, 1], level: [-2147483648, 2147483647], g: [-2147483648, 2147483647], slices: [0, 2147483647]};
function integerOption(name: string, text: string | null): number {
  const value = text ?? '';
  const named = constants[name]![value];
  const parsed = named ?? (/^[+-]?\d+$/.test(value) ? Number(value) : Number.NaN);
  const [min, max] = ranges[name]!;
  if (!Number.isSafeInteger(parsed)) throw new ExecutionError('invalid-arguments', `Unable to parse option value "${value}" for ffv1 option ${name}`, {exitCode: 234});
  if (parsed < min || parsed > max) throw new ExecutionError('invalid-arguments', `Value ${parsed} for parameter '${name}' out of range [${min} - ${max}]`, {exitCode: 234});
  return parsed;
}

/** Finite rawvideo input encoded by the FFV1 module into framecrc or a raw packet stream. */
export async function executeFfv1RawVideo(command: ParsedCommand, context: BackendContext, numericProfile: ExpressionNumericProfile): Promise<readonly string[]> {
  const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };
  const input = command.inputs[0]!, output = command.outputs[0]!;
  for (const file of [input, output]) if (!file.url.startsWith('/') || file.url === '/') unsupported('FFV1 output requires absolute virtual file paths');
  if (input.url.replace(/\/{2,}/g, '/') === output.url.replace(/\/{2,}/g, '/')) unsupported('Input and output paths must differ');
  let overwrite = false, noOverwrite = false;
  for (const option of command.global) {
    if (option.name === '-y') overwrite = true;
    else if (option.name === '-n') noOverwrite = true;
    else if (option.name !== '-hide_banner') unsupported(`Unsupported FFV1 global option: ${option.name}`);
  }
  let width = 0, height = 0, pixelFormat = 'yuv420p', frameRate: Rational = {num: 25n, den: 1n};
  for (const option of input.options) {
    if (option.name === '-f') continue;
    if (option.name === '-video_size' || option.name === '-s') {
      try { ({width, height} = parseVideoSize(option.value ?? '')); } catch { throw new ExecutionError('invalid-arguments', 'Invalid raw video input size'); }
    } else if (option.name === '-pixel_format' || option.name === '-pix_fmt') pixelFormat = option.value ?? '';
    else if (option.name === '-framerate') {
      try { frameRate = parseVideoFrameRate(option.value ?? '', numericProfile); } catch (error) { throw new ExecutionError('invalid-arguments', error instanceof Error ? error.message : String(error), {exitCode: 234}); }
    } else if (codecOptions.includes(option.name)) { if (option.value !== 'rawvideo') unsupported('Declared rawvideo requires the rawvideo decoder'); }
    else unsupported(`Unsupported FFV1 raw video input option: ${option.name}`);
  }
  if (!width || !height) unsupported('Declared rawvideo input requires -video_size');
  if (needsRawVideoRateProbe(frameRate)) unsupported('FFV1 output supports declared frame rates from 5 to 100 fps without stream-info rate probing');
  let format: string | null = null, outputPixel: string | null = null, maxFrames: bigint | null = null, bitexact = false, maps = 0;
  const encoderOptions: Record<string, number> = {};
  for (const option of output.options) {
    const name = option.name;
    if (codecOptions.includes(name)) continue;
    if (name === '-f') format = option.value;
    else if (name === '-pix_fmt' || name === '-pix_fmt:v' || name === '-pix_fmt:v:0') outputPixel = option.value;
    else if (['-frames', '-frames:v', '-frames:v:0', '-frames:0', '-vframes'].includes(name)) {
      try { maxFrames = parseFrameLimit(option.value ?? ''); } catch (error) { throw new ExecutionError('invalid-arguments', error instanceof Error ? error.message : String(error)); }
    } else if (name === '-bitexact' || name === '-fflags' && ['bitexact', '+bitexact'].includes(option.value ?? '')) bitexact = true;
    else if (name === '-map') { if (++maps > 1 || !['0', '0:0', '0:v', '0:v:0'].includes(option.value ?? '')) unsupported('Only one raw video stream mapping is supported'); }
    else if (['-an', '-sn', '-dn'].includes(name)) continue;
    else if (['-pass', '-pass:v', '-passlogfile', '-stats_in', '-stats_out'].includes(name) || (name === '-flags' || name === '-flags:v') && /pass[12]/.test(option.value ?? '')) unsupported('FFV1 two-pass encoding (-pass, pass1/pass2 flags and stats files) is not supported');
    else if (name === '-remap_mode' || name === '-remap_optimizer') unsupported('FFV1 remap options (version 4 float/remap coding) are not supported');
    else {
      const key = ['-coder', '-context', '-qtable', '-slicecrc', '-slices', '-g', '-level', '-strict'].find(base => streamSuffix(name, base));
      if (!key) unsupported(`Unsupported FFV1 output option: ${name}`);
      encoderOptions[key!.slice(1)] = integerOption(key!.slice(1), option.value);
    }
  }
  if (format !== 'framecrc' && format !== 'rawvideo') unsupported('FFV1 output currently requires -f framecrc or -f rawvideo; Matroska, AVI and NUT muxing are not implemented');
  const inputFormat = ffv1PixelFormat(pixelFormat);
  if (!inputFormat && pixelFormat !== 'gbrp') unsupported(`FFV1 input pixel format ${pixelFormat} is not supported`);
  const requested = outputPixel ?? pixelFormat;
  // Native auto-selects bgr0 for planar 8-bit GBR (not in the encoder's list).
  const encoderPixel = requested === 'gbrp' ? 'bgr0' : requested;
  if (!ffv1PixelFormat(encoderPixel)) unsupported(`FFV1 encoder pixel format ${requested} is not supported; only 8-bit yuv420p, yuv422p, yuv444p, yuva420p, gray, gbrp, bgr0 and bgra are implemented`);
  const sourcePixel = inputFormat?.name ?? 'gbrp';
  if (encoderPixel !== sourcePixel && !(sourcePixel === 'gbrp' && encoderPixel === 'bgr0')) unsupported(`FFV1 output pixel-format conversion from ${pixelFormat} to ${requested} is not implemented`);
  const layout = pixelLayout(sourcePixel, width, height);
  if (layout.bytes * 4 > context.budget.maxBufferBytes || layout.bytes * 8 > context.budget.maxResidentBytes) throw new ExecutionError('resource-budget', 'FFV1 frame buffers exceed the configured payload budget');
  if (encoderOptions.g !== undefined && encoderOptions.g < 0) unsupported('Negative FFV1 GOP sizes are not supported');
  if (maxFrames === 0n) unsupported('FFV1 output with zero selected frames is not supported');
  let encoder: Ffv1Encoder;
  try {
    encoder = createFfv1Encoder({width, height, pixelFormat: encoderPixel, ...(encoderOptions.level !== undefined ? {level: encoderOptions.level} : {}), ...(encoderOptions.coder !== undefined ? {coder: encoderOptions.coder} : {}), ...(encoderOptions.context !== undefined ? {context: encoderOptions.context} : {}), gopSize: encoderOptions.g ?? 12, ...(encoderOptions.slices !== undefined ? {slices: encoderOptions.slices} : {}), ...(encoderOptions.slicecrc !== undefined ? {sliceCrc: encoderOptions.slicecrc} : {}), ...(encoderOptions.qtable !== undefined ? {qtable: encoderOptions.qtable} : {}), ...(encoderOptions.strict !== undefined ? {strict: encoderOptions.strict} : {}), maxFrameBytes: context.budget.maxBufferBytes, maxPacketBytes: context.budget.maxBufferBytes});
  } catch (error) {
    if (error instanceof Ffv1EncoderError) throw new ExecutionError('encoder-init', error.message, {exitCode: (error.averror + 256) & 255 || 1});
    throw error;
  }
  context.signal.throwIfAborted();
  const source = await context.filesystem.openRead(input.url);
  if (typeof source.size !== 'bigint' || source.size % BigInt(layout.bytes) !== 0n) unsupported('FFV1 output requires whole declared rawvideo frames');
  if (source.size === 0n) unsupported('FFV1 output requires at least one rawvideo frame');
  const video = await openRawVideo(source, {width, height, pixelFormat: sourcePixel, frameRate, maxFrameBytes: context.budget.maxBufferBytes, maxReadBytes: context.budget.maxBufferBytes, signal: context.signal});
  const total = maxFrames !== null && maxFrames < video.info.frameCount ? maxFrames : video.info.frameCount;
  await assertOutputPolicy(context, output.url, overwrite, noOverwrite);
  context.signal.throwIfAborted();
  const opened = await context.filesystem.openWrite(output.url, {overwrite});
  const encoderText = new TextEncoder();
  try {
    const write = async (data: Uint8Array) => { for (let at = 0; at < data.length; at += context.budget.maxBufferBytes) { context.signal.throwIfAborted(); await opened.write(data.subarray(at, at + context.budget.maxBufferBytes)); } };
    if (format === 'framecrc') {
      let header = '';
      if (encoder.extradata) header += `#extradata 0: ${String(encoder.extradata.length).padStart(8)}, 0x${frameCrcChecksum(encoder.extradata).toString(16).padStart(8, '0')}\n`;
      if (!bitexact) header += '#software: Lavf63.1.102\n';
      header += `#tb 0: ${frameRate.den}/${frameRate.num}\n#media_type 0: video\n#codec_id 0: ffv1\n#dimensions 0: ${width}x${height}\n#sar 0: 0/1\n`;
      await write(encoderText.encode(header));
    }
    let index = 0n;
    for await (const packet of video.packets(0n, total)) {
      context.signal.throwIfAborted();
      const frame = rawFrame(packet.data, sourcePixel, width, height);
      const encoded = encoder.encode(frame, {signal: context.signal});
      if (format === 'framecrc') {
        const pts = String(index).padStart(10);
        await write(encoderText.encode(`0, ${pts}, ${pts}, ${String(1).padStart(8)}, ${String(encoded.data.length).padStart(8)}, 0x${frameCrcChecksum(encoded.data, context.signal).toString(16).padStart(8, '0')}${encoded.keyFrame ? '' : ', F=0x0'}\n`));
      } else await write(encoded.data);
      index++;
    }
    context.signal.throwIfAborted();
    await opened.commit();
  } catch (error) {
    try { await opened.abort(error); } catch (abortError) { throw new AggregateError([error, abortError], 'FFV1 output and abort failed'); }
    throw error;
  }
  return [output.url];
}

/** Tight rawvideo packet -> encoder frame (gbrp is reordered into bgr0 like the Native auto-selected conversion). */
function rawFrame(data: Uint8Array, pixelFormat: string, width: number, height: number): VideoFrameData {
  const layout = pixelLayout(pixelFormat, width, height);
  if (pixelFormat === 'gbrp') {
    const packed = new Uint8Array(width * height * 4), size = width * height;
    for (let i = 0; i < size; i++) {
      packed[i * 4] = data[size + i]!;
      packed[i * 4 + 1] = data[i]!;
      packed[i * 4 + 2] = data[2 * size + i]!;
    }
    return {width, height, pixelFormat: 'bgr0', planes: [packed], linesizes: [width * 4], pts: null, metadata: {}};
  }
  return {width, height, pixelFormat, planes: layout.planes.map(plane => data.subarray(plane.offset, plane.offset + plane.bytes)), linesizes: layout.planes.map(plane => plane.rowBytes), pts: null, metadata: {}};
}
