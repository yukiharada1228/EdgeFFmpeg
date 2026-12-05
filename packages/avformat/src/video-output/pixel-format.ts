// SPDX-License-Identifier: LGPL-2.1-or-later
// Leading + and name selection follow pinned fftools/ffmpeg_mux_init.c.
import {resolveVideoPixelFormatName} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
/** A bare + leaves the sink format unspecified and disables inserted converters. */
export function parseVideoOutputPixelFormat(text:string|null):{pixelFormat:string|null;disableAutoConvert:boolean}{
 if(text===null)return {pixelFormat:null,disableAutoConvert:false};
 const disableAutoConvert=text.startsWith('+'),name=disableAutoConvert?text.slice(1):text;
 if(disableAutoConvert&&!name)return {pixelFormat:null,disableAutoConvert:true};
 const pixelFormat=resolveVideoPixelFormatName(name);if(!pixelFormat)throw new ExecutionError('invalid-arguments','Invalid output pixel format',{exitCode:234});
 return {pixelFormat,disableAutoConvert};
}
