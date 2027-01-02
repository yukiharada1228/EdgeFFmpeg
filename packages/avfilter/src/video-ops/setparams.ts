// SPDX-License-Identifier: LGPL-2.1-or-later
// Option tables adapted from pinned FFmpeg libavfilter/vf_setparams.c (setparams_options, setfield_options,
// init_setfield) and the enum bounds of libavutil/pixfmt.h. See ../../NOTICE-INTERLACE.
import {createSetparamsConverter} from '../video-interlace.js';
import type {FieldMode} from '../video-interlace.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {finishNativeOptions,nativeIntOption,scanNativeOptions} from './native-option-values.js';
/** mode is field_mode; the colour properties are -1 (auto) or the AVColor* value they set. */
export interface SetparamsStep {readonly name:'setparams'|'setfield';readonly mode:FieldMode;readonly range:number;readonly colorPrimaries:number;readonly colorTrc:number;readonly colorspace:number;readonly chromaLocation:number;readonly alphaMode:number}
const modes=new Map([['auto',-1],['bff',0],['tff',1],['prog',2]]);
/** The AV_OPT_TYPE_INT options of setparams_options in order: name, minimum, maximum and unit constants (default -1). */
const table:readonly (readonly [keyof Omit<SetparamsStep,'name'>,string,number,number,ReadonlyMap<string,number>])[]=[
 ['mode','field_mode',-1,2,modes],
 ['range','range',-1,2,new Map([['auto',-1],['unspecified',0],['unknown',0],['limited',1],['tv',1],['mpeg',1],['full',2],['pc',2],['jpeg',2]])],
 ['colorPrimaries','color_primaries',-1,256,new Map([['auto',-1],['bt709',1],['unknown',2],['bt470m',4],['bt470bg',5],['smpte170m',6],['smpte240m',7],['film',8],['bt2020',9],['smpte428',10],['smpte431',11],['smpte432',12],['jedec-p22',22],['ebu3213',22],['vgamut',256]])],
 ['colorTrc','color_trc',-1,256,new Map([['auto',-1],['bt709',1],['unknown',2],['bt470m',4],['bt470bg',5],['smpte170m',6],['smpte240m',7],['linear',8],['log100',9],['log316',10],['iec61966-2-4',11],['bt1361e',12],['iec61966-2-1',13],['bt2020-10',14],['bt2020-12',15],['smpte2084',16],['smpte428',17],['arib-std-b67',18],['vlog',256]])],
 ['colorspace','colorspace',-1,17,new Map([['auto',-1],['gbr',0],['bt709',1],['unknown',2],['fcc',4],['bt470bg',5],['smpte170m',6],['smpte240m',7],['ycgco',8],['ycgco-re',16],['ycgco-ro',17],['bt2020nc',9],['bt2020c',10],['smpte2085',11],['chroma-derived-nc',12],['chroma-derived-c',13],['ictcp',14],['ipt-c2',15]])],
 ['chromaLocation','chroma_location',-1,6,new Map([['auto',-1],['unspecified',0],['unknown',0],['left',1],['center',2],['topleft',3],['top',4],['bottomleft',5],['bottom',6]])],
 ['alphaMode','alpha_mode',-1,2,new Map([['auto',-1],['unspecified',0],['unknown',0],['premultiplied',1],['straight',2]])]
];
/**
 * setparams_options (field_mode, range, color_primaries, color_trc, colorspace, chroma_location, alpha_mode; shorthand in
 * that order) or setfield_options (mode only; init_setfield leaves every colour property at auto). Neither supports the
 * timeline: enable= is AVERROR_PATCHWELCOME.
 */
export function parseSetparamsOptions(name:'setparams'|'setfield',args:string|null):SetparamsStep{
 const rows=name==='setfield'?[['mode','mode',-1,2,modes] as const]:table;
 const scan=scanNativeOptions(name,args,rows.map(row=>row[1]));
 const values:Record<string,number>={mode:-1,range:-1,colorPrimaries:-1,colorTrc:-1,colorspace:-1,chromaLocation:-1,alphaMode:-1};
 for(const {name:option,value}of scan.options){const row=rows.find(entry=>entry[1]===option)!;values[row[0]]=nativeIntOption(name,option,value,row[2],row[3],-1,row[4]);}
 finishNativeOptions(name,scan,false);
 return Object.freeze({name,mode:values.mode as FieldMode,range:values.range!,colorPrimaries:values.colorPrimaries!,colorTrc:values.colorTrc!,colorspace:values.colorspace!,chromaLocation:values.chromaLocation!,alphaMode:values.alphaMode!});
}
const clock=(input:VideoRateClock):VideoRateClock=>Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
function setparamsOperator(name:'setparams'|'setfield'){
 return defineVideoOperator<never,SetparamsStep>({name,role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
  examples:name==='setfield'?['setfield','setfield=tff','setfield=mode=prog','format=gbrp,setfield=bff']:['setparams','setparams=field_mode=tff','setparams=prog','setparams=bff:color_primaries=bt709:color_trc=bt709:chroma_location=left'],
  parseTimed:token=>({inputs:1,outputs:1,configuration:parseSetparamsOptions(name,token.options)}),
  rateClock:(_step,input)=>clock(input),
  rateConverter<F>(step:SetparamsStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
   return Object.assign(createSetparamsConverter<F>(name,step.mode,options),{outputClock:clock(input)});
  },
  colorProperties:step=>(['range','colorPrimaries','colorTrc','colorspace','chromaLocation','alphaMode'] as const).filter(property=>step[property]>=0),
  stateful:()=>false});
}
/**
 * Actor and timed paths of single-input chains, metadata only: every frame passes unchanged with its field flags set by
 * field_mode. The colour properties are accepted (no output here carries them); any pixel format or size conversion
 * downstream of them, where Native's converter reads them, and any downstream filter reading a property set here
 * (blackdetect range, palettegen color_trc, ...) are refused at plan time.
 */
export const setparamsOperatorDescriptor=setparamsOperator('setparams');
export const setfieldOperator=setparamsOperator('setfield');
