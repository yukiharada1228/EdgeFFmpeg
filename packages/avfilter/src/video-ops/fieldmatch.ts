// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, init, format query and configuration adapted from pinned FFmpeg libavfilter/vf_fieldmatch.c
// (fieldmatch_options, fieldmatch_init, query_formats, config_input, config_output). See ../../NOTICE-IVTC.
import {createFieldmatchConverter,fieldmatchShapeRefusal} from '../video-ivtc.js';
import type {FieldmatchSettings} from '../video-ivtc.js';
import {VideoFilterInitError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {finishNativeOptions,nativeBoolOption,nativeIntOption,nativeRealOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
import {requireFieldFlags} from './field-flags.js';
export type FieldmatchStep={readonly name:'fieldmatch';readonly settings:FieldmatchSettings};
const INT_MAX=2147483647;
const orderConstants:ReadonlyMap<string,number>=new Map([['auto',-1],['bff',0],['tff',1]]);
const fieldConstants:ReadonlyMap<string,number>=new Map([['auto',-1],['bottom',0],['top',1]]);
const modeConstants:ReadonlyMap<string,number>=new Map([['pc',0],['pc_n',1],['pc_u',2],['pc_n_ub',3],['pcn',4],['pcn_ub',5]]);
const combmatchConstants:ReadonlyMap<string,number>=new Map([['none',0],['sc',1],['full',2]]);
const combdbgConstants:ReadonlyMap<string,number>=new Map([['none',0],['pcn',1],['pcnub',2]]);
/** fieldmatch_options in declaration (shorthand) order. */
export const fieldmatchOptionNames=['order','mode','ppsrc','field','mchroma','y0','y1','scthresh','combmatch','combdbg','cthresh','chroma','blockx','blocky','combpel'] as const;
/**
 * fieldmatch_options with Native's bounds and constants, then fieldmatch_init: 'blockx and blocky settings must be power of
 * two' and 'Combed pixel should not be larger than blockx x blocky' (EINVAL). ppsrc=1 (the clean source input) and
 * combdbg pcn/pcnub (the debug weaves) are refused after Native's own checks.
 */
export function parseFieldmatchOptions(args:string|null):FieldmatchStep{
 const scan=scanNativeOptions('fieldmatch',args,fieldmatchOptionNames);
 let order=-1,mode=1,ppsrc=false,field=-1,mchroma=true,y0=0,y1=0,scthresh=12,combmatch=1,combdbg=0,cthresh=9,chroma=false,blockx=16,blocky=16,combpel=80;
 for(const {name,value}of scan.options){
  switch(name){
   case 'order':order=nativeIntOption('fieldmatch',name,value,-1,1,-1,orderConstants);break;
   case 'mode':mode=nativeIntOption('fieldmatch',name,value,0,5,1,modeConstants);break;
   case 'ppsrc':ppsrc=nativeBoolOption('fieldmatch',name,value);break;
   case 'field':field=nativeIntOption('fieldmatch',name,value,-1,1,-1,fieldConstants);break;
   case 'mchroma':mchroma=nativeBoolOption('fieldmatch',name,value);break;
   case 'y0':y0=nativeIntOption('fieldmatch',name,value,0,INT_MAX,0);break;
   case 'y1':y1=nativeIntOption('fieldmatch',name,value,0,INT_MAX,0);break;
   case 'scthresh':scthresh=nativeRealOption('fieldmatch',name,value,0,100,12,false);break;
   case 'combmatch':combmatch=nativeIntOption('fieldmatch',name,value,0,2,1,combmatchConstants);break;
   case 'combdbg':combdbg=nativeIntOption('fieldmatch',name,value,0,2,0,combdbgConstants);break;
   case 'cthresh':cthresh=nativeIntOption('fieldmatch',name,value,-1,0xff,9);break;
   case 'chroma':chroma=nativeBoolOption('fieldmatch',name,value);break;
   case 'blockx':blockx=nativeIntOption('fieldmatch',name,value,4,1<<9,16);break;
   case 'blocky':blocky=nativeIntOption('fieldmatch',name,value,4,1<<9,16);break;
   default:combpel=nativeIntOption('fieldmatch',name,value,0,INT_MAX,80);
  }
 }
 finishNativeOptions('fieldmatch',scan,false);
 if(blockx&(blockx-1)||blocky&(blocky-1))throw new VideoFilterInitError('blockx and blocky settings must be power of two',234);
 if(combpel>blockx*blocky)throw new VideoFilterInitError('Combed pixel should not be larger than blockx x blocky',234);
 if(ppsrc)throw optionRefusal('fieldmatch ppsrc=1 (a second clean source input) is not implemented');
 if(combdbg)throw optionRefusal('fieldmatch combdbg=pcn and combdbg=pcnub are not implemented');
 return Object.freeze({name:'fieldmatch' as const,settings:Object.freeze({order:order as -1|0|1,mode:mode as 0|1|2|3|4|5,field:field as -1|0|1,mchroma,y0,y1,scthresh,combmatch:combmatch as 0|1|2,cthresh,chroma,blockx,blocky,combpel})});
}
/** query_formats without ppsrc: pix_fmts, in Native's order (no yuvj siblings). */
export const fieldmatchPixelFormats:readonly string[]=Object.freeze(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p']);
const clock=(input:VideoRateClock):VideoRateClock=>Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
/**
 * Actor and timed paths of single-input chains. Each frame is matched against its neighbours' fields and leaves as is or
 * rebuilt from the matching fields, with the input clock (config_output copies it). yuv420p, yuv422p and yuv444p run;
 * yuv411p and yuv410p have no frame storage here and are refused by name, as are the shapes whose Native output is
 * undefined (fieldmatchShapeRefusal).
 */
export const fieldmatchOperator=defineVideoOperator<never,FieldmatchStep>({name:'fieldmatch',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['format=yuv420p,fieldmatch=blockx=4:blocky=4:combpel=16','format=yuv444p,fieldmatch=order=tff:combmatch=full:blockx=4:blocky=4:combpel=8','format=yuv422p,fieldmatch=mode=pcn_ub:blockx=4:blocky=4:combpel=16:chroma=1'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:parseFieldmatchOptions(token.options)}),
 formats:()=>fieldmatchPixelFormats,
 validate:(format,step,context)=>{
  if(!['yuv420p','yuv422p','yuv444p'].includes(format))throw optionRefusal(`fieldmatch of ${format} is not implemented`);
  if(context?.input){const refusal=fieldmatchShapeRefusal(step.settings,format,context.input.width,context.input.height);if(refusal)throw optionRefusal(refusal);}
 },
 rateClock:(_step,input)=>clock(input),
 rateConverter<F>(step:FieldmatchStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  return Object.assign(createFieldmatchConverter<F>(step.settings,options),{outputClock:clock(input)});
 },
 // order=auto reads AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST of each frame.
 upstreamStep:(step,upstream)=>{if(step.settings.order===-1)requireFieldFlags('fieldmatch',upstream);return step;},
 stateful:()=>true});
