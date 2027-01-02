// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped sws_flags AVOption (libswscale/options.c "sws_flags" constants) as the
// ffmpeg CLI forwards it from the output group's sws_dict; see ../../NOTICE.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {PackedYuvScaler} from '@edge-ffmpeg/swscale';
const supported:readonly PackedYuvScaler[]=['bicubic','bilinear','fast_bilinear','neighbor'];
/**
 * The scaler algorithm of an -sws_flags value. A plain single constant replaces the default SWS_BICUBIC; every other value
 * (other algorithms, modifier flags such as accurate_rnd or full_chroma_int, "+"/"-" combinations, numbers and names
 * sws_flags does not define, such as "point") is refused before any output is opened.
 */
export function parseSwsScaler(value:string|null):PackedYuvScaler{
 if(value===null)return 'bicubic';
 if((supported as readonly string[]).includes(value))return value as PackedYuvScaler;
 throw new ExecutionError('unsupported-command',`-sws_flags ${value} is not implemented (supported: ${supported.join(', ')})`);
}
