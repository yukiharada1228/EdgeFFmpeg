// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_chromakey.c (chromakey only). See ../../NOTICE-KEYING and ../../NOTICE-COLORS.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {filterBoolean,filterFloatOption} from './options.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {parseAvColor} from './colorkey.js';
import {checkFrame,enableOption,ownedCopy,ownedFrame,sliceJobs,slicePosition,withoutTimeline} from './keying-common.js';
export type ChromakeyStep={readonly name:'chromakey';readonly color:readonly [number,number,number,number];readonly similarity:number;readonly blend:number;readonly yuv:boolean};
/** The activation configuration: the same options plus the generic enable= timeline. */
export type TimedChromakeyStep=ChromakeyStep&{readonly enableExpression?:string};
/** The pinned chromakey_fmts in declared order (native-endian names): planar YUVA at 8 to 16 bits. */
export const chromakeyPixelFormats:readonly string[]=Object.freeze('yuva420p yuva422p yuva444p yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le'.split(' '));
/** The eight-bit members with frame storage here (yuva420p); the others are refused at plan time. */
const executable:readonly string[]=Object.freeze(chromakeyPixelFormats.filter(executableFormat));
/** chromakey_options: COLOR color, FLOAT similarity and blend, BOOL yuv (shorthand in that order). */
export function parseChromakeyOptions(options:string|null,timeline=false):TimedChromakeyStep{
 let color:readonly [number,number,number,number]=[0,0,0,255],similarity=Math.fround(0.01),blend=0,yuv=false,enableExpression:string|undefined;
 for(const option of filterOptions(options,['color','similarity','blend','yuv'])){
  if(option.key==='color')color=parseAvColor(option.value,'chromakey');
  else if(option.key==='similarity')similarity=filterFloatOption(option.value,{min:0.00001,max:1,defaultValue:0.01},'chromakey similarity');
  else if(option.key==='blend')blend=filterFloatOption(option.value,{min:0,max:1,defaultValue:0},'chromakey blend');
  else if(option.key==='yuv'){try{yuv=filterBoolean(option.value);}catch(error){throw new VideoFilterParseError(`Invalid chromakey yuv: ${(error as Error).message}`);}}
  else if(option.key==='enable')enableExpression=enableOption(option.value,timeline,'chromakey');
  else throw new VideoFilterParseError('Unsupported chromakey option');
 }
 return Object.freeze({name:'chromakey',color:Object.freeze([...color]) as unknown as readonly [number,number,number,number],similarity,blend,yuv,...(enableExpression===undefined?{}:{enableExpression})});
}
/** config_output for depth 8: the key chroma, either the color's second and third bytes (yuv=1) or RGB_TO_U/RGB_TO_V with
 * FIXNUM(x) = lrint(x * 1024) (173, 339, 512, 429, 83), an arithmetic >> 10 and the uint16 store. */
export function chromakeyKey(step:ChromakeyStep):readonly [number,number]{
 const [r,g,b]=step.color;
 if(step.yuv)return [step.color[1],step.color[2]];
 return [(((-173*r-339*g+512*b+511)>>10)+128)&0xffff,(((512*r-429*g-83*b+511)>>10)+128)&0xffff];
}
const checkStep=(step:ChromakeyStep)=>{
 if(!Array.isArray(step.color)||step.color.length!==4||!step.color.every(c=>Number.isInteger(c)&&c>=0&&c<=255)||typeof step.yuv!=='boolean'||!Number.isFinite(step.similarity)||step.similarity<Math.fround(0.00001)||step.similarity>1||Math.fround(step.similarity)!==step.similarity||!Number.isFinite(step.blend)||step.blend<0||step.blend>1||Math.fround(step.blend)!==step.blend)throw new Error('Invalid chromakey settings');
};
/** do_chromakey_pixel in double: the mean over nine window samples of sqrt((du^2+dv^2)/130050), then the float32 blend
 * (promoted) clip or the similarity threshold; the double result converts to uint8 by truncation. */
const chromakeyPixel=(u:Uint8Array,v:Uint8Array,keyU:number,keyV:number,similarity:number,blend:number):number=>{
 let diff=0;
 for(let i=0;i<9;i++){const du=u[i]!-keyU,dv=v[i]!-keyV;diff+=Math.sqrt((du*du+dv*dv)/130050);}
 diff/=9;
 if(blend>0.0001)return Math.trunc(Math.min(1,Math.max(0,(diff-similarity)/blend))*255);
 return diff>similarity?255:0;
};
/** do_chromakey_slice for every job of ff_filter_execute with FFMIN(height, threads) jobs. The 3x3 u/v window is
 * memset to the key once per slice and get_pixel_uv leaves a sample unchanged outside the frame, so edge samples carry
 * the last in-frame value written to that slot (or the key at the slice start): the slice boundaries change the alpha of
 * the left and last columns, and the threads come from the graph profile. */
export function chromakeyVideoFrame(frame:VideoFrameData,step:ChromakeyStep,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();checkStep(step);
 const layout=checkFrame(frame,executable,options.maxFrameBytes,'Chromakey'),owned=ownedCopy(frame,layout,options.signal),[keyU,keyV]=chromakeyKey(step);
 const uPlane=owned.planes[1]!,vPlane=owned.planes[2]!,alpha=owned.planes[3]!,chromaStride=owned.strides[1]!,alphaStride=owned.strides[3]!,hsub=1,vsub=1;
 const {width,height}=frame,jobs=sliceJobs(height,options.filterThreads),u=new Uint8Array(9),v=new Uint8Array(9);
 for(let job=0;job<jobs;job++){
  const start=slicePosition(height,job,jobs),end=slicePosition(height,job+1,jobs);u.fill(keyU);v.fill(keyV);
  for(let y=start;y<end;y++){
   options.signal?.throwIfAborted();
   for(let x=0;x<width;x++){
    for(let yo=0;yo<3;yo++)for(let xo=0;xo<3;xo++){
     const px=x+xo-1,py=y+yo-1;if(px<0||px>=width||py<0||py>=height)continue;
     const at=(py>>vsub)*chromaStride+(px>>hsub);u[yo*3+xo]=uPlane[at]!;v[yo*3+xo]=vPlane[at]!;
    }
    alpha[y*alphaStride+x]=chromakeyPixel(u,v,keyU,keyV,step.similarity,step.blend);
   }
  }
 }
 return ownedFrame(frame,owned);
}
/** A stateless frame operator. enable= (TIMELINE_GENERIC) runs on the activation schedulers; the scoped paths and the pull
 * scheduler refuse it before output. Runtime commands (native process_command re-running config_output) are refused. */
export const chromakeyOperator=defineVideoOperator<ChromakeyStep,TimedChromakeyStep>({name:'chromakey',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,timeline:true,
 examples:['format=yuva420p,chromakey','format=yuva420p,chromakey=color=green:similarity=0.1:blend=0.2','format=yuva420p,chromakey=0x808080:0.3:0:1'],
 parse:(token:FilterToken)=>singlePad(withoutTimeline(parseChromakeyOptions(token.options)) as ChromakeyStep),
 parseTimed:(token:FilterToken)=>singlePad(parseChromakeyOptions(token.options,true)),
 formats:()=>chromakeyPixelFormats,
 frame:(frame,step,options)=>chromakeyVideoFrame(frame,step,options),
 actorFrame:(frame,step,context)=>context.enabled(frame)?chromakeyVideoFrame(frame,step,{maxFrameBytes:context.maxFrameBytes,filterThreads:context.filterThreads}):frame});
