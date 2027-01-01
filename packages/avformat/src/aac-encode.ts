// SPDX-License-Identifier: LGPL-2.1-or-later
// `ffmpeg -i <pcm input> -c:a aac out.aac|out.adts` job: the native aac encoder (pinned
// libavcodec/aacenc.c defaults and option parsing) behind the ADTS muxer, with the
// fftools sample conversion to fltp and 1024-sample encoder frames. See NOTICE-AAC-ENCODER.
import {AacEncoder, AacEncoderError, AAC_SAMPLE_RATES, decodePcm, isPcmCodec} from '@edge-ffmpeg/avcodec';
import type {AacEncoderOptions} from '@edge-ffmpeg/avcodec';
import {adtsFrame, containerFormat, detectAudioContainer, parseAdtsConfig} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {assertOutputPolicy} from './output-policy.js';

const CODEC_OPTIONS = /^-(c|codec)(?::(?:a(?::0)?|0))?$/;
const unsupported = (message: string): never => { throw new ExecutionError('unsupported-command', message); };
const lastValue = (options: readonly {name: string; value: string | null}[], test: (name: string) => boolean) => options.filter(o => test(o.name)).at(-1)?.value;
const isAdtsPath = (url: string) => /\.(aac|adts)$/i.test(url);

/** True for one-output commands whose audio encoder resolves to aac and whose input is not a declared non-PCM container. */
export function wantsAacEncode(command: ParsedCommand): boolean {
  if (command.outputs.length !== 1 || command.inputs.length !== 1) return false;
  const output = command.outputs[0]!;
  const codec = lastValue(output.options, n => CODEC_OPTIONS.test(n) || n === '-acodec');
  const format = lastValue(output.options, n => n === '-f');
  if (codec === 'aac') return true;
  if (codec !== undefined) return false;
  return format === 'adts' || (format === undefined && isAdtsPath(output.url));
}

function parseBool(name: string, value: string | null): -1 | 0 | 1 {
  const v = (value ?? '').toLowerCase();
  if (v === 'auto') return -1;
  if (['true', 'y', 'yes', 'enable', 'on'].includes(v)) return 1;
  if (['false', 'n', 'no', 'disable', 'off'].includes(v)) return 0;
  if (/^[+-]?\d+$/.test(v)) {
    const n = Number(v);
    if (n >= -1 && n <= 1) return n as -1 | 0 | 1;
    throw new ExecutionError('invalid-arguments', `Error setting option ${name.slice(1)} to value ${value}.`, {exitCode: 222});
  }
  throw new ExecutionError('invalid-arguments', `Error setting option ${name.slice(1)} to value ${value}.`, {exitCode: 234});
}
/** AV_OPT_TYPE_INT64 with av_strtod SI suffixes, as -b:a parses. */
function parseBitrate(value: string | null): number {
  const m = /^(\d+(?:\.\d*)?|\.\d+)([kKMG]?)$/.exec(value ?? '');
  if (!m) throw new ExecutionError('invalid-arguments', `Error setting option b to value ${value}.`, {exitCode: 234});
  const scale = {'': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9}[m[2] as '' | 'k' | 'K' | 'M' | 'G'];
  const n = Math.trunc(Number(m[1]) * scale);
  if (!Number.isSafeInteger(n) || n > 2147483647) throw new ExecutionError('invalid-arguments', `Error setting option b to value ${value}.`, {exitCode: 234});
  return n;
}

/** Native swresample conversion of decoded packed samples to binary32 planes. */
function toPlanar(format: string, data: Uint8Array, channels: number, samples: number): Float32Array[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const planes = Array.from({length: channels}, () => new Float32Array(samples));
  for (let i = 0; i < samples; i++)
    for (let c = 0; c < channels; c++) {
      const k = i * channels + c;
      let v: number;
      switch (format) {
        case 'u8': v = Math.fround((data[k]! - 0x80) * (1 / 128)); break;
        case 's16': v = Math.fround(view.getInt16(k * 2, true) * (1 / 32768)); break;
        case 's32': v = Math.fround(Math.fround(view.getInt32(k * 4, true)) * 2 ** -31); break;
        case 'flt': v = view.getFloat32(k * 4, true); break;
        case 'dbl': v = Math.fround(view.getFloat64(k * 8, true)); break;
        default: return unsupported(`Unsupported input sample format ${format} for AAC encoding`);
      }
      planes[c]![i] = v;
    }
  return planes;
}

export async function executeAacEncode(command: ParsedCommand, context: BackendContext): Promise<string[]> {
  const input = command.inputs[0]!, output = command.outputs[0]!;
  for (const file of [input, output]) if (!file.url.startsWith('/') || file.url === '/') unsupported('AAC encoding requires absolute virtual file paths');
  if (input.url.replace(/\/{2,}/g, '/') === output.url.replace(/\/{2,}/g, '/')) unsupported('Input and output paths must differ');
  let overwrite = false, noOverwrite = false;
  for (const option of command.global) {
    if (option.name === '-y') overwrite = true;
    else if (option.name === '-n') noOverwrite = true;
    else if (!['-hide_banner', '-loglevel', '-v', '-nostdin'].includes(option.name)) unsupported(`Unsupported global option for AAC encoding: ${option.name}`);
  }
  let inputFormat: string | undefined;
  for (const option of input.options) {
    if (option.name === '-f') inputFormat = option.value ?? '';
    else unsupported(`Unsupported input option for AAC encoding: ${option.name}`);
  }
  const options: {-readonly [K in keyof AacEncoderOptions]?: AacEncoderOptions[K]} = {};
  let format: string | undefined, profile: string | undefined;
  for (const option of output.options) {
    const base = option.name.split(':')[0]!, stream = option.name.slice(base.length);
    const audioStream = stream === '' || stream === ':a' || stream === ':a:0' || stream === ':0';
    if (CODEC_OPTIONS.test(option.name) || option.name === '-acodec') { if (option.value !== 'aac') unsupported(`Unsupported audio codec for this job: ${option.value}`); continue; }
    if (!audioStream) unsupported(`Unsupported output option: ${option.name}`);
    switch (base) {
      case '-f': format = option.value ?? ''; break;
      case '-b': options.bitRate = parseBitrate(option.value); break;
      case '-q': {
        const q = Number(option.value);
        if (option.value === null || !Number.isFinite(q)) throw new ExecutionError('invalid-arguments', `Invalid value '${option.value}' for option 'q'`);
        if (q >= 0) options.quality = q;
        break;
      }
      case '-aac_coder':
        if (option.value === 'twoloop' || option.value === '0') break;
        if (option.value === 'fast' || option.value === '1') unsupported('aac_coder fast is not implemented (only the default twoloop coder is ported)');
        throw new ExecutionError('invalid-arguments', `Error setting option aac_coder to value ${option.value}.`, {exitCode: /^\d+$/.test(option.value ?? '') ? 222 : 234});
      case '-aac_ms': options.midSide = parseBool(base, option.value); break;
      case '-aac_is': options.intensityStereo = parseBool(base, option.value) !== 0; break;
      case '-aac_pns': options.pns = parseBool(base, option.value) !== 0; break;
      case '-aac_tns': options.tns = parseBool(base, option.value) !== 0; break;
      case '-aac_pce': if (parseBool(base, option.value) !== 0) unsupported('aac_pce (program config element) encoding is not implemented'); break;
      case '-profile': profile = option.value ?? ''; break;
      case '-bitexact': options.bitexact = true; break;
      case '-flags': if (!/^\+?bitexact$/.test(option.value ?? '')) unsupported(`Unsupported codec flags for AAC encoding: ${option.value}`); options.bitexact = true; break;
      case '-map': if (!['0', '0:a', '0:a:0', '0:0'].includes(option.value ?? '')) unsupported('Only the single audio stream can be mapped for AAC encoding'); break;
      case '-vn': case '-sn': case '-dn': break;
      default: unsupported(`Unsupported output option for AAC encoding: ${option.name}`);
    }
  }
  if (profile !== undefined) {
    if (profile === 'aac_low' || profile === '1') { /* default */ }
    else if (profile === 'mpeg2_aac_low' || profile === '128') options.pns = false;
    else if (['aac_main', 'aac_ssr', 'aac_ltp', 'aac_he', 'aac_he_v2', 'aac_ld', 'aac_eld', 'aac_xhe', '0', '2', '3', '4', '28', '22', '38', '41'].includes(profile))
      throw new ExecutionError('unsupported-command', 'Profile not supported!', {exitCode: 234});
    else throw new ExecutionError('invalid-arguments', `Error setting option profile to value ${profile}.`, {exitCode: 234});
  }
  if (format === undefined) { if (!isAdtsPath(output.url)) unsupported('AAC encoding is implemented for the ADTS muxer only (use -f adts or an .aac/.adts output)'); }
  else if (format !== 'adts') unsupported(`AAC encoding into the ${format} muxer is not implemented (ADTS only)`);
  if (inputFormat !== undefined && !containerFormat(inputFormat)?.demux) unsupported(`Unsupported input format for AAC encoding: ${inputFormat}`);
  context.signal.throwIfAborted();
  const source = await context.filesystem.openRead(input.url);
  const demuxer = inputFormat !== undefined ? containerFormat(inputFormat)!.demux! : containerFormat(await detectAudioContainer(source, context.budget.maxBufferBytes, context.signal, input.url))!.demux!;
  if (containerFormat(inputFormat ?? '')?.headerless) unsupported('Headerless PCM input is not supported for AAC encoding');
  const audio = await demuxer.open(source, {maxReadBytes: context.budget.maxBufferBytes, signal: context.signal, declared: {channels: 1, sampleRate: 44100, guessLayout: true}, seek: 0n});
  const info = audio.info;
  const pcmCodec = info.codec;
  if (!isPcmCodec(pcmCodec)) return unsupported(`AAC encoding requires PCM input, got ${info.codec}`);
  if (info.channels !== 1 && info.channels !== 2) unsupported('AAC encoding is implemented for mono and stereo input only');
  if (info.channelMask && info.channelMask !== (info.channels === 1 ? 4 : 3)) unsupported('AAC encoding requires a mono or stereo channel layout');
  if (!(AAC_SAMPLE_RATES as readonly number[]).includes(info.sampleRate)) unsupported(`AAC encoding at ${info.sampleRate} Hz would need resampling, which is not implemented`);
  let encoder: AacEncoder;
  try { encoder = new AacEncoder({...options, sampleRate: info.sampleRate, channels: info.channels as 1 | 2}); }
  catch (error) { if (error instanceof AacEncoderError) throw new ExecutionError(error.code === 'unsupported' ? 'unsupported-command' : 'invalid-arguments', error.message); throw error; }
  const adts = parseAdtsConfig(encoder.extradata);
  await assertOutputPolicy(context, output.url, overwrite, noOverwrite);
  const destination = await context.filesystem.openWrite(output.url, {overwrite});
  try {
    const pending: Float32Array[] = Array.from({length: info.channels}, () => new Float32Array(1024));
    let fill = 0;
    const write = async (packets: readonly {data: Uint8Array}[]) => { for (const p of packets) { const frame = adtsFrame(adts, p.data); if (frame.length) await destination.write(frame); } };
    for await (const packet of audio.packets(0n, Math.max(1, Math.floor(context.budget.maxBufferBytes / (info.channels * 8))) * info.blockAlign)) {
      context.signal.throwIfAborted();
      const frame = decodePcm(packet, {codec: pcmCodec, channels: info.channels, sampleRate: info.sampleRate}, {maxFrameBytes: context.budget.maxBufferBytes, signal: context.signal});
      const planes = toPlanar(frame.sampleFormat, frame.planes[0]!, info.channels, frame.samples);
      let at = 0;
      while (at < frame.samples) {
        const n = Math.min(1024 - fill, frame.samples - at);
        for (let c = 0; c < info.channels; c++) pending[c]!.set(planes[c]!.subarray(at, at + n), fill);
        fill += n; at += n;
        if (fill === 1024) { await write(encoder.encode(pending.map(p => p.slice()))); fill = 0; }
      }
    }
    if (fill) await write(encoder.encode(pending.map(p => p.slice(0, fill))));
    await write(encoder.flush());
    await destination.commit();
  } catch (error) {
    try { await destination.abort(error); } catch (abortError) { throw new AggregateError([error, abortError], 'AAC encode failed and output abort failed'); }
    if (error instanceof AacEncoderError) throw new ExecutionError(error.code === 'unsupported' ? 'unsupported-command' : 'invalid-arguments', error.message);
    throw error;
  }
  return [output.url];
}
