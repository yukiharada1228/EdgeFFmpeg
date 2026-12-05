// SPDX-License-Identifier: LGPL-2.1-or-later
// PBM singleton pixel-format selection follows pinned fftools/ffmpeg_mux_init.c.
import {resolveVideoPixelFormatName} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
/** The PBM encoder supports monow only. A valid requested name can select that
 * fallback without needing storage for the requested format itself. */
export function pbmEncoderPixelFormat(requested:string|null):'monow'{
 if(requested!==null&&!resolveVideoPixelFormatName(requested))throw new ExecutionError('invalid-arguments','Invalid PBM encoder pixel format',{exitCode:234});
 return 'monow';
}
