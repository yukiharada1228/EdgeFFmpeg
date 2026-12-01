// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_maskedminmax.c (maskedmin). See ../../NOTICE-MASKEDMINMAX.
import {maskedMinMaxFrames,maskedMinMaxGeometry,maskedMinMaxPixelFormats,parseMaskedMinMax} from '../video-maskedminmax.js';
import type {MaskedMinMaxStep} from '../video-maskedminmax.js';
import {defineVideoOperator} from './descriptor.js';
export type MaskedminStep=MaskedMinMaxStep<'maskedmin'>;
/** framesync sync=1, before=EXT_STOP and after=EXT_INFINITY on every pad; config_output sets ol->frame_rate = il->frame_rate and
 * process_frame calls av_frame_copy_props(out, src) from input 0: join rate 'base', props 'base'. */
export const maskedminOperator=defineVideoOperator<MaskedminStep>({name:'maskedmin',role:'join',paths:['graph','stream','actor','timed'],join:{rate:'base',props:'base'},
 examples:['split=3[a][b][c];[a][b][c]maskedmin','split=3[a][b][c];[a]vflip[x];[b]hflip[y];[x][y][c]maskedmin=planes=1'],
 parse:token=>parseMaskedMinMax('maskedmin',token),formats:()=>maskedMinMaxPixelFormats,geometry:(_step,inputs)=>maskedMinMaxGeometry('maskedmin',inputs),
 combine:(frames,step,options)=>maskedMinMaxFrames(frames,step,options),stateful:()=>true});
