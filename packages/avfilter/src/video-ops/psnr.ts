// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_psnr.c and libavfilter/psnr.c. See ../../NOTICE-PSNR-SSIM.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import type {FrameSyncOptions} from '../framesync-core.js';
import {filterBoolean} from './options.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoJoinContext,VideoSyncInstance,VideoShape} from './descriptor.js';
import {fma,optionFailure,applyFrameSyncOption,defaultFrameSyncOptions,formatFixed,frameSyncLayout,log10,metadataValue,metricGeometry,metricPlanes,warnTimeBases} from './quality-metric.js';
export type PsnrStep={readonly name:'psnr';readonly statsFile:string|null;readonly statsVersion:number;readonly outputMax:boolean;readonly shortest:boolean;readonly frameSync:FrameSyncOptions};
/** The pinned pix_fmts in declared order (native-endian names). */
export const psnrPixelFormats:readonly string[]=Object.freeze(('gray gray9le gray10le gray12le gray14le gray16le yuv420p yuv422p yuv444p yuva420p yuva422p yuva444p '+
 'yuv420p9le yuv422p9le yuv444p9le yuva420p9le yuva422p9le yuva444p9le yuv420p10le yuv422p10le yuv444p10le yuva420p10le yuva422p10le yuva444p10le '+
 'yuv420p12le yuv422p12le yuv444p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p16le yuva422p16le yuva444p16le '+
 'yuv440p yuv411p yuv410p yuvj411p yuvj420p yuvj422p yuvj440p yuvj444p gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le').split(' '));
/** Option parsing of the psnr class and its framesync child: the shorthand is the class's own options without the 'f'
 * alias (ff_filter_opt_parse skips an option sharing the previous offset). */
export function parsePsnrOptions(options:string|null):PsnrStep{
 const values={statsFile:null as string|null,statsVersion:1,outputMax:false},sync={...defaultFrameSyncOptions};
 for(const option of filterOptions(options,['stats_file','stats_version','output_max'],rest=>new VideoFilterParseError(`No option name near '${rest}'`))){
  if(option.key==='stats_file'||option.key==='f')values.statsFile=option.value;
  else if(option.key==='stats_version'){try{values.statsVersion=filterIntegerOption(option.value,{min:1,max:2,defaultValue:1});}catch(error){throw optionFailure('psnr','stats_version',error);}}
  else if(option.key==='output_max'){try{values.outputMax=filterBoolean(option.value);}catch(error){throw optionFailure('psnr','output_max',error);}}
  else if(applyFrameSyncOption(sync,option,'psnr'))continue;
  else if(option.key==='enable')throw new VideoFilterParseError('Psnr timeline expressions are not implemented');
  else throw new VideoFilterParseError(`Error applying option '${option.key}' to filter 'psnr': Option not found`,8);
 }
 // init(): output_max needs stats_version 2 once a stats file is set.
 if(values.statsFile!==null&&values.statsVersion<2&&values.outputMax)throw new VideoFilterParseError('stats_add_max was specified but stats_version < 2.');
 return Object.freeze({name:'psnr',...values,shortest:sync.shortest,frameSync:Object.freeze(sync)});
}
/** sse_line_8bit: the unsigned 32-bit line sum of squared differences. */
function sseLine(main:Uint8Array,mainOffset:number,ref:Uint8Array,refOffset:number,width:number):number{
 let sum=0;for(let x=0;x<width;x++){const error=main[mainOffset+x]!-ref[refOffset+x]!;sum=(sum+error*error)>>>0;}return sum;
}
/** get_psnr: pow_2(max) is unsigned, the quotient and log10 double. */
export const psnrValue=(mse:number,frames:number,max:number)=>10.0*log10((max*max)/(mse/frames));
/** lrint under round-to-nearest-even. */
const lrint=(value:number)=>{const floor=Math.floor(value),fraction=value-floor;return fraction<0.5?floor:fraction>0.5?floor+1:floor%2===0?floor:floor+1;};
export const psnrGeometry=(inputs:readonly VideoShape[])=>{
 const [main,ref]=inputs;if(!main||!ref||inputs.length!==2)throw new Error('psnr requires two inputs');
 if(main.width!==ref.width||main.height!==ref.height)throw new VideoFilterParseError('Width and height of input videos must be same.',22);
 return {width:main.width,height:main.height};
};
/** One psnr instance: config_input_ref geometry, do_psnr per synchronized frame pair, uninit's summary. */
export function createPsnrInstance(step:PsnrStep,context:VideoJoinContext):VideoSyncInstance{
 psnrGeometry(context.inputs);
 const geometry=metricGeometry(context.inputs[0]!,'psnr'),{components,rgb,map,widths,heights}=geometry,max=Array<number>(components).fill(255),comps=rgb?['r','g','b','a']:['y','u','v','a'];
 let sum=0;for(let j=0;j<components;j++)sum+=heights[j]!*widths[j]!;
 const weights=Array.from({length:components},(_,j)=>heights[j]!*widths[j]!/sum);
 // The reference build vectorizes average_max for four components (multiply, then ordered adds) and fuses the scalar tail.
 let averageMax=0;for(let j=0;j<components;j++)averageMax=components>=4?averageMax+max[j]!*weights[j]!:fma(max[j]!,weights[j]!,averageMax);
 const average=lrint(averageMax);
 const stats=step.statsFile===null?null:context.report?.openStats?.(context.instance,step.statsFile);
 warnTimeBases(context,step.frameSync);
 if(step.statsFile!==null&&!stats)throw new Error('psnr stats_file needs a statistics sink, which this execution path does not provide');
 let totalMse=0,minMse=Infinity,maxMse=-Infinity,frames=0,headerWritten=false,finished=false;const mseComp=Array<number>(components).fill(0);
 return {stateBytes:512,
  combine(values:readonly (VideoFrameData|null)[],options):VideoFrameData{
   options.signal?.throwIfAborted();const main=values[0],ref=values[1];if(!main)throw new Error('psnr framesync event without a main frame');
   if(!ref)return main;
   const a=metricPlanes(main,geometry,options.maxFrameBytes,'psnr'),b=metricPlanes(ref,geometry,options.maxFrameBytes,'psnr'),compMse:number[]=[];let mse=0;
   for(let c=0;c<components;c++){let total=0;for(let y=0;y<heights[c]!;y++)total+=sseLine(a.planes[c]!,y*a.strides[c]!,b.planes[c]!,y*b.strides[c]!,widths[c]!);compMse.push(total/(widths[c]!*heights[c]!));}
   // mse += comp_mse[c] * planeweight[c] contracts to fmadd for fewer than eight components.
   for(let c=0;c<components;c++)mse=fma(compMse[c]!,weights[c]!,mse);
   minMse=minMse>mse?mse:minMse;maxMse=maxMse<mse?mse:maxMse;totalMse+=mse;for(let j=0;j<components;j++)mseComp[j]=mseComp[j]!+compMse[j]!;frames++;
   const metadata:Record<string,unknown>={...main.metadata};
   for(let j=0;j<components;j++){const c=rgb?map[j]!:j;metadata['lavfi.psnr.mse.'+comps[j]]=metadataValue(compMse[c]!);metadata['lavfi.psnr.psnr.'+comps[j]]=metadataValue(psnrValue(compMse[c]!,1,max[c]!));}
   metadata['lavfi.psnr.mse_avg']=metadataValue(mse);metadata['lavfi.psnr.psnr_avg']=metadataValue(psnrValue(mse,1,average));
   if(stats){
    let text='';
    if(step.statsVersion===2&&!headerWritten){text+='psnr_log_version:2 fields:n,mse_avg';for(let j=0;j<components;j++)text+=',mse_'+comps[j];text+=',psnr_avg';for(let j=0;j<components;j++)text+=',psnr_'+comps[j];if(step.outputMax){text+=',max_avg';for(let j=0;j<components;j++)text+=',max_'+comps[j];}text+='\n';headerWritten=true;}
    text+=`n:${frames} mse_avg:${formatFixed(mse,2)} `;
    for(let j=0;j<components;j++){const c=rgb?map[j]!:j;text+=`mse_${comps[j]}:${formatFixed(compMse[c]!,2)} `;}
    text+=`psnr_avg:${formatFixed(psnrValue(mse,1,average),2)} `;
    for(let j=0;j<components;j++){const c=rgb?map[j]!:j;text+=`psnr_${comps[j]}:${formatFixed(psnrValue(compMse[c]!,1,max[c]!),2)} `;}
    if(step.statsVersion===2&&step.outputMax){text+=`max_avg:${average} `;for(let j=0;j<components;j++){const c=rgb?map[j]!:j;text+=`max_${comps[j]}:${max[c]} `;}}
    stats(text+'\n');
   }
   return {...main,metadata};
  },
  finish(){
   if(finished)return;finished=true;if(!frames)return;
   let buffer='';for(let j=0;j<components;j++){const c=rgb?map[j]!:j;buffer+=` ${comps[j]}:${formatFixed(psnrValue(mseComp[c]!,frames,max[c]!),6)}`;}
   context.report?.log?.(context.instance,32,`PSNR${buffer} average:${formatFixed(psnrValue(totalMse,frames,average),6)} min:${formatFixed(psnrValue(maxMse,1,average),6)} max:${formatFixed(psnrValue(minMse,1,average),6)}\n`);
  }};
}
const pads=(token:FilterToken):FilterPads<PsnrStep>=>({inputs:2,outputs:1,configuration:parsePsnrOptions(token.options)});
/** Timeline (enable=) and runtime commands are refused; the main frame passes with lavfi.psnr.* metadata. */
export const psnrOperator=defineVideoOperator<PsnrStep>({name:'psnr',role:'join',paths:['graph','stream','actor','timed'],readsColorProperties:['range'],refusesCommands:true,
 examples:['split,psnr','split[a][b];[a][b]psnr=eof_action=endall','split[a][b];[b]hflip[c];[a][c]psnr=shortest=1'],
 parse:pads,formats:()=>psnrPixelFormats,geometry:(_step,inputs)=>psnrGeometry(inputs),
 frameSyncLayout:step=>frameSyncLayout(step.frameSync),outputFiles:step=>step.statsFile===null?[]:[step.statsFile],syncInstance:(step,context)=>createPsnrInstance(step,context),stateful:()=>true});
