// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_paletteuse.c (query_formats, config_output, config_input_palette,
// load_apply_palette) and ff_framesync_init_dualinput of libavfilter/framesync.c. See ../../NOTICE-PALETTE.
import {PaletteUser} from '../video-palette.js';
import type {PaletteuseSettings} from '../video-palette.js';
import {parsePaletteuseOptions} from './palette-options.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoShape} from './descriptor.js';
export type PaletteuseStep={readonly name:'paletteuse';readonly shortest:false;readonly settings:PaletteuseSettings};
/** config_input_palette: the palette link must carry exactly AVPALETTE_COUNT pixels (EINVAL). */
function paletteuseGeometry(inputs:readonly VideoShape[]):{readonly width:number;readonly height:number}{
 const main=inputs[0]!,palette=inputs[1]!,pixels=palette.width*palette.height;
 if(pixels!==256)throw new VideoFilterParseError(`Palette input must contain exactly 256 pixels. Specified input has ${palette.width}x${palette.height}=${pixels} pixels`,234,'invalid-arguments');
 return {width:main.width,height:main.height};
}
/**
 * Graph and stream paths. The main and palette inputs negotiate bgra (AV_PIX_FMT_RGB32) separately, the output PAL8.
 * Dual-input framesync: the main input at sync level 2 (EXT_STOP before, EXT_INFINITY after), the palette at level 1 with
 * EXT_INFINITY on both sides and repeatlast; the output keeps the main link's clock and frame properties.
 */
export const paletteuseOperator=defineVideoOperator<PaletteuseStep>({name:'paletteuse',role:'join',paths:['graph','stream'],refusesCommands:true,
 examples:['split[a][b];[b]scale=16:16,format=bgra[p];[a][p]paletteuse','split[a][b];[b]scale=16:16[p];[a][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle','split[a][b];[b]scale=256:1[p];[a][p]paletteuse=dither=floyd_steinberg:new=1'],
 parse:token=>({inputs:2,outputs:1,configuration:Object.freeze({name:'paletteuse' as const,shortest:false as const,settings:parsePaletteuseOptions(token.options)})}),
 padFormats:()=>({inputs:[['bgra'],['bgra']],outputs:[['pal8']]}),
 geometry:(_step,inputs)=>paletteuseGeometry(inputs),
 framesync:[{sync:2,before:'stop',after:'infinity'},{sync:1,before:'infinity',after:'infinity'}],
 primaryClock:true,
 joinInstance(step){
  const user=new PaletteUser(step.settings);
  return {get stateBytes(){return user.stateBytes;},combine(frames,options){
   const [main,palette]=frames;
   // load_apply_palette returns AVERROR_BUG without both frames (a palette input that ends without a frame).
   if(!main||!palette)throw new VideoFilterParseError('paletteuse without a main or palette frame (Native: Internal bug, should not have happened)',1,'unsupported-filter');
   return user.apply(main,palette,options.signal);
  }};
 },
 stateful:()=>true});
