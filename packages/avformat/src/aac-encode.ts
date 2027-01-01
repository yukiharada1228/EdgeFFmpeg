// SPDX-License-Identifier: LGPL-2.1-or-later
// `ffmpeg -i <pcm input> -c:a aac out.aac|out.adts` job: the native aac encoder (pinned
// libavcodec/aacenc.c defaults and option parsing) behind the ADTS muxer, with the
// fftools sample conversion to fltp and 1024-sample encoder frames. Option values follow
// libavutil/opt.c set_string_bool/set_string_number/write_number, libavutil/dict.c av_dict_set
// and fftools opt_bitrate/filter_codec_opts/parse_number. See NOTICE-AAC-ENCODER.
import {AacEncoder, AacEncoderError, AAC_SAMPLE_RATES, decodePcm, isPcmCodec} from '@edge-ffmpeg/avcodec';
import type {AacEncoderOptions} from '@edge-ffmpeg/avcodec';
import {adtsConfigFromExtradata, adtsFrameHeader, AdtsMuxError, containerFormat, detectAudioContainer} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {assertOutputPolicy} from './output-policy.js';
import {parseNativeDoubleOption} from './native-float-option.js';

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

const invalidOption = (name: string, value: string | null, exitCode: 222 | 234): never => {
  throw new ExecutionError('invalid-arguments', `Error setting option ${name} to value ${value ?? ''}.`, {exitCode});
};
/**
 * libavutil/opt.c set_string_bool: exactly "auto" (case-sensitive), then av_match_name's case-insensitive lists, then
 * strtol(val, 10) over the whole string, with the long stored into an int. Every failure, the [-1, 1] range check
 * included, is AVERROR(EINVAL).
 */
export function parseAacBool(name: string, value: string | null): -1 | 0 | 1 {
  const v = value ?? '';
  let n: number;
  if (v === 'auto') n = -1;
  else if (['true', 'y', 'yes', 'enable', 'enabled', 'on'].includes(v.toLowerCase())) n = 1;
  else if (['false', 'n', 'no', 'disable', 'disabled', 'off'].includes(v.toLowerCase())) n = 0;
  else {
    // strtol skips C isspace, takes one optional sign and base-10 digits; with no digits it consumes nothing.
    const m = /^[ \t\n\v\f\r]*([+-]?\d+)/.exec(v);
    if (m ? m[0].length !== v.length : v.length !== 0) return invalidOption(name, value, 234);
    let l = m ? BigInt(m[1]!) : 0n;
    const longMax = (1n << 63n) - 1n;
    if (l > longMax) l = longMax; else if (l < -longMax - 1n) l = -longMax - 1n;
    n = Number(BigInt.asIntN(32, l));
  }
  if (n < -1 || n > 1) return invalidOption(name, value, 234);
  return n as -1 | 0 | 1;
}
/**
 * libavutil/opt.c set_string_number then write_number for a numeric AVOption: an AV_OPT_TYPE_CONST of the option's unit
 * by exact name, else av_expr_parse_and_eval (av_strtod literals with SI/binary suffixes, arithmetic and functions) with
 * the unit constants and default/max/min/none/all. A parse failure or NaN is EINVAL; a value outside [min, max] is ERANGE.
 */
function parseAvOptionNumber(name: string, value: string | null, o: {default: number; min: number; max: number; unit?: Readonly<Record<string, number>>}, profile: ExpressionNumericProfile): number {
  const text = value ?? '';
  const unit = o.unit ?? {};
  let d: number;
  if (Object.hasOwn(unit, text)) d = unit[text]!;
  // av_expr_parse of an empty string fails ("Undefined constant or missing '('").
  else if (text === '') return invalidOption(name, value, 234);
  else {
    const constants: Record<string, number> = {...unit, default: o.default, max: o.max, min: o.min, none: 0, all: -1};
    try { d = compileExpression(text, {numericProfile: profile, constants: Object.keys(constants)})(Float64Array.from(Object.values(constants))); }
    catch (error) {
      // The evaluator's own resource bounds (length, nesting, operation and execution budgets) are not Native failures.
      if (error instanceof Error && /limit|bound|budget|length|NUL/i.test(error.message)) return unsupported(`AAC encoder option ${name} value ${JSON.stringify(text)} exceeds the expression evaluator bounds`);
      return invalidOption(name, value, 234);
    }
    if (Number.isNaN(d)) return invalidOption(name, value, 234);
  }
  if (o.max < d || o.min > d) return invalidOption(name, value, 222);
  return d;
}
/** llrint in the default round-to-nearest-even mode. */
const llrint = (d: number) => { const f = Math.floor(d), r = d - f; return r > 0.5 || (r === 0.5 && f % 2 !== 0) ? f + 1 : f; };
/** AVCodecContext "b" (AV_OPT_TYPE_INT64, default 200000, range [0, INT64_MAX]); the stored int64 is llrint of the double. */
function parseBitrate(value: string | null, profile: ExpressionNumericProfile): number {
  const d = parseAvOptionNumber('b', value, {default: 200000, min: 0, max: 2 ** 63}, profile);
  return d === 2 ** 63 ? d : llrint(d) + 0;
}
const AAC_CODEC_OPTIONS = ['-b', '-aac_coder', '-aac_ms', '-aac_is', '-aac_pns', '-aac_tns', '-aac_pce'];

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

export async function executeAacEncode(command: ParsedCommand, context: BackendContext, numericProfile: ExpressionNumericProfile = 'darwin-arm64'): Promise<string[]> {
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
  // fftools codec_opts: av_dict_set per "name[:spec]" key (a repeated key replaces the earlier value), then
  // filter_codec_opts keeps the keys whose specifier matches the audio stream, stripped to the bare AVOption name and set
  // again, and avcodec_open2 applies the resulting dictionary in order. Only the final value of each option is parsed.
  const dictSet = (dict: {name: string; value: string | null}[], name: string, value: string | null) => {
    const at = dict.findIndex(e => e.name === name);
    if (at >= 0) { dict[at] = dict[dict.length - 1]!; dict.pop(); }
    dict.push({name, value});
  };
  const codecOpts: {name: string; value: string | null}[] = [];
  for (const option of output.options) {
    const base = option.name.split(':')[0]!, stream = option.name.slice(base.length);
    const audioStream = stream === '' || stream === ':a' || stream === ':a:0' || stream === ':0';
    if (CODEC_OPTIONS.test(option.name) || option.name === '-acodec') { if (option.value !== 'aac') unsupported(`Unsupported audio codec for this job: ${option.value}`); continue; }
    // opt_bitrate: a bare -b warns "-b is ambiguous" and is stored as b:v, which never matches the audio stream.
    if (option.name === '-b') { context.reportDiagnostic?.({code: 'ambiguous-option', message: 'Please use -b:a or -b:v, -b is ambiguous'}); continue; }
    if (!audioStream) unsupported(`Unsupported output option: ${option.name}`);
    if (AAC_CODEC_OPTIONS.includes(base)) { dictSet(codecOpts, option.name.slice(1), option.value); continue; }
    switch (base) {
      case '-f': format = option.value ?? ''; break;
      case '-q': {
        // OPT_TYPE_DOUBLE through parse_number (av_strtod over the whole string), checked while the options are parsed.
        const q = parseNativeDoubleOption(option.value ?? '', option.name.slice(1), numericProfile);
        if (q >= 0) {
          // global_quality = FF_QP2LAMBDA * qscale converts a double to int; out of int range that conversion is target-specific.
          if (!(q * 118 < 2 ** 31)) unsupported(`AAC quality ${option.value} is out of the global_quality int range`);
          options.quality = q;
        }
        break;
      }
      case '-profile': profile = option.value ?? ''; break;
      case '-bitexact': options.bitexact = true; break;
      case '-flags': if (!/^\+?bitexact$/.test(option.value ?? '')) unsupported(`Unsupported codec flags for AAC encoding: ${option.value}`); options.bitexact = true; break;
      case '-map': if (!['0', '0:a', '0:a:0', '0:0'].includes(option.value ?? '')) unsupported('Only the single audio stream can be mapped for AAC encoding'); break;
      case '-vn': case '-sn': case '-dn': break;
      default: unsupported(`Unsupported output option for AAC encoding: ${option.name}`);
    }
  }
  const applied: {name: string; value: string | null}[] = [];
  for (const entry of codecOpts) dictSet(applied, entry.name.split(':')[0]!, entry.value);
  for (const {name, value} of applied) {
    switch (name) {
      case 'b': options.bitRate = parseBitrate(value, numericProfile); break;
      case 'aac_coder': {
        const coder = llrint(parseAvOptionNumber(name, value, {default: 0, min: 0, max: 1, unit: {twoloop: 0, fast: 1}}, numericProfile));
        if (coder === 1) unsupported('aac_coder fast is not implemented (only the default twoloop coder is ported)');
        break;
      }
      case 'aac_ms': options.midSide = parseAacBool(name, value); break;
      case 'aac_is': options.intensityStereo = parseAacBool(name, value) !== 0; break;
      case 'aac_pns': options.pns = parseAacBool(name, value) !== 0; break;
      case 'aac_tns': options.tns = parseAacBool(name, value) !== 0; break;
      case 'aac_pce': if (parseAacBool(name, value) !== 0) unsupported('aac_pce (program config element) encoding is not implemented'); break;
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
  let adts: ReturnType<typeof adtsConfigFromExtradata>;
  try { adts = adtsConfigFromExtradata(encoder.extradata); }
  catch (error) { if (error instanceof AdtsMuxError) throw new ExecutionError('invalid-arguments', error.message, {exitCode: error.exitCode}); throw error; }
  // The native encoder writes a channel configuration 1-2 AudioSpecificConfig, so adts_init copies no PCE.
  if (adts.pce.length) unsupported('ADTS program config elements are not produced by the AAC encode job');
  await assertOutputPolicy(context, output.url, overwrite, noOverwrite);
  const destination = await context.filesystem.openWrite(output.url, {overwrite});
  try {
    const pending: Float32Array[] = Array.from({length: info.channels}, () => new Float32Array(1024));
    let fill = 0;
    // adts_write_packet: empty packets are skipped; otherwise the 7-byte adts_write_frame_header precedes the payload.
    const write = async (packets: readonly {data: Uint8Array}[]) => {
      for (const p of packets) {
        if (!p.data.length) continue;
        const frame = new Uint8Array(7 + p.data.length);
        frame.set(adtsFrameHeader(adts, p.data.length, 0, 0)); frame.set(p.data, 7);
        await destination.write(frame);
      }
    };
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
    if (error instanceof AdtsMuxError) throw new ExecutionError('invalid-arguments', error.message, {exitCode: error.exitCode});
    throw error;
  }
  return [output.url];
}
