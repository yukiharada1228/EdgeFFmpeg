// SPDX-License-Identifier: LGPL-2.1-or-later
// Configuration adapted from pinned FFmpeg libavfilter/vf_separatefields.c (no options, no query_formats, config_props_output).
// See ../../NOTICE-INTERLACE.
import {createSeparatefieldsConverter,separateFieldsFit,separatefieldsClock} from '../video-interlace.js';
import {VideoFilterInitError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {finishNativeOptions,optionRefusal,scanNativeOptions} from './native-option-values.js';
import {requireFieldFlags} from './field-flags.js';
export type SeparatefieldsStep={readonly name:'separatefields'};
/** ff_filter_opt_parse of a filter without options: any value is 'No option name near', enable= is AVERROR_PATCHWELCOME. */
export function parseSeparatefieldsOptions(args:string|null):SeparatefieldsStep{
 finishNativeOptions('separatefields',scanNativeOptions('separatefields',args,[]),false);
 return Object.freeze({name:'separatefields' as const});
}
/** config_props_output: 'height must be even' (AVERROR_INVALIDDATA); heights whose bottom field would read past a
 * subsampled chroma plane (4:2:0 heights 4n + 2) are refused. */
export function separatefieldsGeometry(format:string,width:number,height:number):{readonly width:number;readonly height:number}{
 if(height&1)throw new VideoFilterInitError('height must be even',183);
 if(!separateFieldsFit(format,width,height))throw optionRefusal(`separatefields of ${format} at height ${height} is not implemented (Native reads past the chroma plane)`);
 return Object.freeze({width,height:height/2});
}
/**
 * Actor and timed paths of single-input chains. Every input frame yields two fields of half the height at twice the frame
 * rate; the converter holds the pending second field's frame. Every format with frame storage here runs (the fields are
 * copied line by line).
 */
export const separatefieldsOperator=defineVideoOperator<never,SeparatefieldsStep>({name:'separatefields',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['separatefields','separatefields,weave','format=gbrp,separatefields'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseSeparatefieldsOptions(token.options)}),
 geometry:(_step,[input])=>separatefieldsGeometry(input!.format,input!.width,input!.height),
 rateClock:(_step,input)=>separatefieldsClock(input),
 rateConverter<F>(_step:SeparatefieldsStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  return Object.assign(createSeparatefieldsConverter<F>(options),{outputClock:separatefieldsClock(input)});
 },
 upstreamStep:(step,upstream)=>{requireFieldFlags('separatefields',upstream);return step;},
 stateful:()=>true});
