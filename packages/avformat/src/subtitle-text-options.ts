// SPDX-License-Identifier: LGPL-2.1-or-later
// Options and metadata of the MicroDVD/MPL2/LRC subtitle path, adapted from FFmpeg 9.0.2 libavutil/opt.c
// (set_string_number, write_number and double_to_rational for the microdvd demuxer's subfps rational and the lrc muxer's
// precision integer, set_string_bool for the text decoder's keep_ass_markup), fftools/ffmpeg_mux_init.c (copy_meta's
// default global metadata copy and removals, of_add_metadata), libavformat/mux.c (the encoder tag of init_muxer) and
// libavformat/lrcenc.c (lrc_write_header's metadata conversion and ve tag). See ../NOTICE-MICRODVD-MPL2-LRC.
import {numberToBoundedRational} from '@edge-ffmpeg/avutil';
import {SubtitleDict, lrcMetadataConv} from '@edge-ffmpeg/containers';
import type {SubtitleRational} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';

const INT_MAX = 2147483647;
/** LIBAVFORMAT_VERSION of the pinned reference build. */
const LIBAVFORMAT_VERSION = '63.1.102';
const EINVAL = 234, ERANGE = 222;

/** A Native AVOption failure (messages in order, the AVERROR reason and the exit status) or a refusal of an unported form. */
export class SubtitleOptionError extends Error {
  constructor(message: string, readonly messages: readonly string[], readonly reason: string, readonly exitCode: number, readonly refusal = false) { super(message); }
}
const refuse = (message: string): never => { throw new SubtitleOptionError(message, [], '', 1, true); };
/** write_number's range failure: "Value %f for parameter '%s' out of range [%g - %g]" then av_opt_set_dict2's line. */
function rangeFailure(name: string, value: number, min: string, max: string, text: string): never {
  const messages = [`Value ${value.toFixed(6)} for parameter '${name}' out of range [${min} - ${max}]`, `Error setting option ${name} to value ${text}.`];
  throw new SubtitleOptionError(messages[0]!, messages, 'Result too large', ERANGE);
}

/**
 * The microdvd demuxer's subfps (AV_OPT_TYPE_RATIONAL in [0, INT_MAX]) through set_string_number: "num/den" or "num:den"
 * with non-negative int terms is written unreduced; a decimal number is written as {d, 1} when integral and through
 * double_to_rational (av_d2q at 1 << 24, retried at INT_MAX) otherwise; negative or too large numbers fail the range
 * check like Native. Other expressions are refused.
 */
export function parseSubfps(text: string): SubtitleRational {
  const pair = /^(\d+)[:/](\d+)$/.exec(text);
  if (pair) {
    const num = Number(pair[1]), den = Number(pair[2]);
    if (num > INT_MAX || den > INT_MAX || den === 0) refuse(`-subfps ${text}: fractions with a zero or out-of-range term are not implemented`);
    return {num, den};
  }
  const number = /^(-?)(\d+(?:\.\d*)?|\.\d+)$/.exec(text);
  if (!number) return refuse(`-subfps ${JSON.stringify(text)}: only decimal numbers and num/den or num:den fractions are implemented (Native also evaluates expressions)`);
  const value = Number(text);
  if (value < 0 || value > INT_MAX) rangeFailure('subfps', value, '0', '2.14748e+09', text);
  if (Math.trunc(value) === value) return {num: value, den: 1};
  let r = numberToBoundedRational(value, 1 << 24);
  if ((r.num === 0n || r.den === 0n) && value) r = numberToBoundedRational(value, INT_MAX);
  return {num: Number(r.num), den: Number(r.den)};
}

/** The text decoder's keep_ass_markup (AV_OPT_TYPE_BOOL) through set_string_bool. */
export function parseKeepAssMarkup(text: string): boolean {
  const lower = text.toLowerCase();
  let n: number | null = null;
  if (text === 'auto') n = -1;
  else if (['true', 'y', 'yes', 'enable', 'enabled', 'on'].includes(lower)) n = 1;
  else if (['false', 'n', 'no', 'disable', 'disabled', 'off'].includes(lower)) n = 0;
  else if (/^[+-]?\d+$/.test(text)) n = Number(text);
  else if (text === '') n = 0;
  if (n === null || n < 0 || n > 1) {
    const messages = [`Unable to parse "keep_ass_markup" option value "${text}" as boolean`, `Error setting option keep_ass_markup to value ${text}.`];
    throw new SubtitleOptionError(messages[0]!, messages, 'Invalid argument', EINVAL);
  }
  return n === 1;
}

/** The lrc muxer's precision (AV_OPT_TYPE_INT in [1, 6]) for integer literals; other expressions are refused. */
export function parseLrcPrecision(text: string): number {
  if (!/^[+-]?\d+$/.test(text)) return refuse(`-precision ${JSON.stringify(text)}: only integer values are implemented`);
  const value = Number(text);
  if (value < 1 || value > 6) rangeFailure('precision', value, '1', '6', text);
  return value;
}

/** What lrc_write_header prints, from the input's format metadata and the output options. */
export interface LrcMetadataRequest {
  /** The input file's (converted) format metadata. */
  readonly input: readonly (readonly [string, string])[];
  /** copy_meta's default global copy (no -map_metadata). */
  readonly inputMetadata: boolean;
  /** An output -t/-to is set (the duration tag is then dropped). */
  readonly recordingTime: boolean;
  /** The -metadata key=value options in order. */
  readonly globalMetadata: readonly string[];
  /** AVFMT_FLAG_BITEXACT (-bitexact or -fflags +bitexact on the output). */
  readonly bitexact: boolean;
}
/**
 * The output format metadata as lrc_write_header prints it: copy_meta's av_dict_copy (AV_DICT_DONT_OVERWRITE) and its
 * removals (duration with a recording time, creation_time, company_name, product_name, product_version), of_add_metadata
 * (an empty value deletes), init_muxer's encoder tag (deleted under bitexact) and encoder-* removal, the
 * generic-to-LRC conversion and the ve tag (LIBAVFORMAT_VERSION, deleted under bitexact).
 */
export function lrcOutputMetadata(request: LrcMetadataRequest, report: (message: string) => void): readonly (readonly [string, string])[] {
  const dict = new SubtitleDict();
  if (request.inputMetadata) {
    for (const [key, value] of request.input) dict.set(key, value, {dontOverwrite: true});
    if (request.recordingTime) dict.set('duration', null);
    for (const key of ['creation_time', 'company_name', 'product_name', 'product_version']) dict.set(key, null);
  }
  for (const option of request.globalMetadata) {
    const equals = option.indexOf('=');
    if (equals < 0) {
      report(`No '=' character in metadata string ${option}.`);
      throw new ExecutionError('invalid-arguments', 'Error opening output files: Invalid argument', {exitCode: EINVAL});
    }
    const key = option.slice(0, equals), value = option.slice(equals + 1);
    if (key.toLowerCase() === 'creation_time' && value) throw new ExecutionError('unsupported-command', 'A creation_time tag on lrc outputs (ff_standardize_creation_time) is not implemented');
    dict.set(key, value || null);
  }
  dict.set('encoder', request.bitexact ? null : `Lavf${LIBAVFORMAT_VERSION}`);
  for (let at = dict.find('encoder-', -1, true); at >= 0; at = dict.find('encoder-', at, true)) dict.set(dict.entries[at]![0], null);
  const converted = lrcMetadataConv(dict.entries, true);
  converted.set('ve', request.bitexact ? null : LIBAVFORMAT_VERSION);
  return converted.entries;
}
