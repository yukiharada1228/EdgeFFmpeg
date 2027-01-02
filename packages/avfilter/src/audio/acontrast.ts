// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_acontrast.c (Copyright (c) 2008 Rob Sykes, Copyright (c) 2017 Paul B Mahol).
// See ../../NOTICE-ACONTRAST and docs/contributing/simple-audio-effects.md.
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import {darwinSinf} from '../showspectrum-libm.js';
import {fmaf} from '../xfade-libm.js';
import {AudioFilterError,defineAudioFilter,frameReservation} from './descriptor.js';
import {fma} from './darwin-libm.js';
import {hostSin,parseEffectOptions} from './simple-effects.js';
/** contrast is AV_OPT_TYPE_FLOAT: the parsed double, range-checked, then stored as binary32. */
export interface AudioContrastStep {readonly name:'acontrast';readonly contrast:number}
const M_PI_2=1.5707963267948966;
export function parseContrast(text:string):AudioContrastStep{
  const values=parseEffectOptions('acontrast',text,[{name:'contrast',kind:'double',min:0,max:100,defaultValue:33}],false);
  return Object.freeze({name:'acontrast',contrast:Math.fround(values.contrast as number)});
}
/** filter_frame's `s->contrast / 750`, a binary32 division. */
export const contrastFactor=(step:AudioContrastStep):number=>Math.fround(step.contrast/750);
/** filter_flt/filter_fltp as af_acontrast.o computes them: d = (float)(src * M_PI_2) in double, sinf(d * 4), one fused fmaf(contrast, s, d), sinf,
 * with the reference host's libsystem_m sinf. */
export function contrastFloat(factor:number,src:number):number{
  const d=Math.fround(src*M_PI_2);
  return darwinSinf(fmaf(factor,darwinSinf(Math.fround(d*4)),d));
}
/** filter_dbl/filter_dblp: d = src * M_PI_2, sin(fma((double)contrast, sin(d * 4), d)) with the reference host's sin(). */
export function contrastDouble(factor:number,src:number):number{
  const d=src*M_PI_2;
  return hostSin(fma(factor,hostSin(d*4),d));
}
/** Audio contrast (libavfilter/af_acontrast.c): a stateless sinusoidal waveshaper in flt, fltp, dbl or dblp (FILTER_SAMPLEFMTS order).
 * acontrast has no timeline support and no runtime commands. */
export const acontrast=defineAudioFilter<AudioContrastStep>({
  name:'acontrast',
  examples:['acontrast','acontrast=contrast=80','acontrast=12.5'],
  parse:parseContrast,
  capabilities:()=>({generatesOutput:false,reframes:false,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['flt','fltp','dbl','dblp'],
  apply(step,frame,target,options){
    const float=target==='flt'||target==='fltp';
    if(!float&&target!=='dbl'&&target!=='dblp')throw new AudioFilterError(`acontrast cannot run in ${target}`);
    const converted=convertAudioFrame(frame,target,options),factor=contrastFactor(step);
    for(const plane of converted.planes){
      if(float){
        const samples=new Float32Array(plane.buffer,plane.byteOffset,plane.byteLength>>2);
        for(let i=0;i<samples.length;i++){if((i&4095)===0)options.signal?.throwIfAborted();samples[i]=contrastFloat(factor,samples[i]!);}
      }else{
        const samples=new Float64Array(plane.buffer,plane.byteOffset,plane.byteLength>>3);
        for(let i=0;i<samples.length;i++){if((i&4095)===0)options.signal?.throwIfAborted();samples[i]=contrastDouble(factor,samples[i]!);}
      }
    }
    return converted;
  },
  reserve:()=>frameReservation
});
