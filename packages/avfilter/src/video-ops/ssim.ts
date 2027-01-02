// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_ssim.c (C ssim_4x4xn_8bit/ssim_endn_8bit DSP paths). See ../../NOTICE-PSNR-SSIM.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import type {FrameSyncOptions} from '../framesync-core.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoJoinContext,VideoSyncInstance,VideoShape} from './descriptor.js';
import {fma,applyFrameSyncOption,defaultFrameSyncOptions,formatFixed,frameSyncLayout,log10,metadataValue,metricGeometry,metricPlanes,warnTimeBases,slicePosition} from './quality-metric.js';
export type SsimStep={readonly name:'ssim';readonly statsFile:string|null;readonly shortest:boolean;readonly frameSync:FrameSyncOptions};
/** The pinned pix_fmts in declared order (native-endian names). */
export const ssimPixelFormats:readonly string[]=Object.freeze(('gray gray9le gray10le gray12le gray14le gray16le yuv420p yuv422p yuv444p yuv440p yuv411p yuv410p '+
 'yuvj411p yuvj420p yuvj422p yuvj440p yuvj444p gbrp yuv420p9le yuv422p9le yuv444p9le gbrp9le yuv420p10le yuv422p10le yuv444p10le gbrp10le '+
 'yuv420p12le yuv422p12le yuv444p12le gbrp12le yuv420p14le yuv422p14le yuv444p14le gbrp14le yuv420p16le yuv422p16le yuv444p16le gbrp16le').split(' '));
export function parseSsimOptions(options:string|null):SsimStep{
 let statsFile:string|null=null;const sync={...defaultFrameSyncOptions};
 for(const option of filterOptions(options,['stats_file'],rest=>new VideoFilterParseError(`No option name near '${rest}'`))){
  if(option.key==='stats_file'||option.key==='f')statsFile=option.value;
  else if(applyFrameSyncOption(sync,option,'ssim'))continue;
  else if(option.key==='enable')throw new VideoFilterParseError('Ssim timeline expressions are not implemented');
  else throw new VideoFilterParseError(`Error applying option '${option.key}' to filter 'ssim': Option not found`,8);
 }
 return Object.freeze({name:'ssim',statsFile,shortest:sync.shortest,frameSync:Object.freeze(sync)});
}
const f=Math.fround;
const SSIM_C1=Math.trunc(.01*.01*255*255*64+.5),SSIM_C2=Math.trunc(.03*.03*255*255*64*63+.5);
/** ssim_end1: int32 arithmetic (no overflow for eight-bit sums), float32 products and quotient. */
export function ssimEnd1(s1:number,s2:number,ss:number,s12:number):number{
 const vars=ss*64-s1*s1-s2*s2,covar=s12*64-s1*s2;
 return f(f(f(2*s1*s2+SSIM_C1)*f(2*covar+SSIM_C2))/f(f(s1*s1+s2*s2+SSIM_C1)*f(vars+SSIM_C2)));
}
/** ssim_4x4xn_8bit: per 4x4 block sums s1, s2, ss (both squares), s12 into sums[4*z..4*z+3]. */
function ssim4x4Line(main:Uint8Array,mainOffset:number,mainStride:number,ref:Uint8Array,refOffset:number,refStride:number,sums:Int32Array,width:number):void{
 for(let z=0;z<width;z++){
  let s1=0,s2=0,ss=0,s12=0;
  for(let y=0;y<4;y++)for(let x=0;x<4;x++){const a=main[mainOffset+4*z+x+y*mainStride]!,b=ref[refOffset+4*z+x+y*refStride]!;s1+=a;s2+=b;ss+=a*a;ss+=b*b;s12+=a*b;}
  sums[4*z]=s1;sums[4*z+1]=s2;sums[4*z+2]=ss;sums[4*z+3]=s12;
 }
}
/** ssim_endn_8bit: the double sum of width float ssim_end1 values over adjacent 2x2 block sums of two rows. */
function ssimEndLine(sum0:Int32Array,sum1:Int32Array,width:number):number{
 let ssim=0.0;
 for(let i=0;i<width;i++){const k=4*i,n=k+4;ssim+=ssimEnd1(sum0[k]!+sum0[n]!+sum1[k]!+sum1[n]!,sum0[k+1]!+sum0[n+1]!+sum1[k+1]!+sum1[n+1]!,sum0[k+2]!+sum0[n+2]!+sum1[k+2]!+sum1[n+2]!,sum0[k+3]!+sum0[n+3]!+sum1[k+3]!+sum1[n+3]!);}
 return ssim;
}
/** ssim_db. */
export const ssimDb=(ssim:number,weight:number)=>Math.abs(weight-ssim)>1e-9?10.0*log10(weight/(weight-ssim)):Infinity;
export const ssimGeometry=(inputs:readonly VideoShape[])=>{
 const [main,ref]=inputs;if(!main||!ref||inputs.length!==2)throw new Error('ssim requires two inputs');
 if(main.width!==ref.width||main.height!==ref.height)throw new VideoFilterParseError('Width and height of input videos must be same.',22);
 return {width:main.width,height:main.height};
};
/** One ssim instance: config_input_ref geometry, do_ssim per synchronized frame pair with ssim_plane's slice partition
 * (nb_jobs = FFMIN((planeheight[1] + 3) >> 2, nb_threads), per-job double scores summed in job order), uninit's summary. */
export function createSsimInstance(step:SsimStep,context:VideoJoinContext):VideoSyncInstance{
 ssimGeometry(context.inputs);
 const geometry=metricGeometry(context.inputs[0]!,'ssim'),{components,rgb,map,widths,heights}=geometry,comps=rgb?['R','G','B','A']:['Y','U','V','A'];
 if(components>3)throw new Error(`ssim pixel format ${geometry.pixelFormat} is not implemented`);
 let sum=0;for(let i=0;i<components;i++)sum+=heights[i]!*widths[i]!;
 const coefs=Array.from({length:components},(_,i)=>heights[i]!*widths[i]!/sum);
 const threads=context.filterThreads;if(!Number.isSafeInteger(threads)||threads<1)throw new Error('Invalid ssim filter thread count');
 const jobs=Math.min((((heights[1]??heights[0])!)+3)>>2,threads),sumLength=(context.inputs[0]!.width>>2)+3,temp=[new Int32Array(4*sumLength),new Int32Array(4*sumLength)];
 const stats=step.statsFile===null?null:context.report?.openStats?.(context.instance,step.statsFile);
 warnTimeBases(context,step.frameSync);
 if(step.statsFile!==null&&!stats)throw new Error('ssim stats_file needs a statistics sink, which this execution path does not provide');
 let total=0,frames=0,finished=false;const totals=Array<number>(components).fill(0);
 return {stateBytes:512+8*4*sumLength,
  combine(values:readonly (VideoFrameData|null)[],options):VideoFrameData{
   options.signal?.throwIfAborted();const main=values[0],ref=values[1];if(!main)throw new Error('ssim framesync event without a main frame');
   if(!ref)return main;
   const a=metricPlanes(main,geometry,options.maxFrameBytes,'ssim'),b=metricPlanes(ref,geometry,options.maxFrameBytes,'ssim');frames++;
   const c=Array<number>(components).fill(0),scores=Array.from({length:jobs},()=>Array<number>(components).fill(0));
   for(let job=0;job<jobs;job++)for(let n=0;n<components;n++){
    const width=widths[n]!>>2,height=heights[n]!>>2,start=slicePosition(height,job,jobs),end=slicePosition(height,job+1,jobs),first=Math.max(1,start);
    let z=first-1,ssim=0.0,sum0=temp[0]!,sum1=temp[1]!;
    for(let y=first;y<end;y++){
     for(;z<=y;z++){const swap=sum0;sum0=sum1;sum1=swap;ssim4x4Line(a.planes[n]!,4*z*a.strides[n]!,a.strides[n]!,b.planes[n]!,4*z*b.strides[n]!,b.strides[n]!,sum0,width);}
     ssim+=ssimEndLine(sum0,sum1,width-1);
    }
    scores[job]![n]=ssim;
   }
   let ssimv=0.0;
   for(let i=0;i<components;i++){for(let j=0;j<jobs;j++)c[i]=c[i]!+scores[j]![i]!;c[i]=c[i]!/(((widths[i]!>>2)-1)*((heights[i]!>>2)-1));}
   // ssimv += coefs[i] * c[i] contracts to fmadd for fewer than eight components.
   for(let i=0;i<components;i++){ssimv=fma(coefs[i]!,c[i]!,ssimv);totals[i]=totals[i]!+c[i]!;}
   const metadata:Record<string,unknown>={...main.metadata};
   for(let i=0;i<components;i++)metadata['lavfi.ssim.'+comps[i]]=metadataValue(c[rgb?map[i]!:i]!);
   total+=ssimv;metadata['lavfi.ssim.All']=metadataValue(ssimv);metadata['lavfi.ssim.dB']=metadataValue(ssimDb(ssimv,1.0));
   if(stats){let text=`n:${frames} `;for(let i=0;i<components;i++)text+=`${comps[i]}:${formatFixed(c[rgb?map[i]!:i]!,6)} `;stats(text+`All:${formatFixed(ssimv,6)} (${formatFixed(ssimDb(ssimv,1.0),6)})\n`);}
   return {...main,metadata};
  },
  finish(){
   if(finished)return;finished=true;if(!frames)return;
   let buffer='';for(let i=0;i<components;i++){const n=rgb?map[i]!:i;buffer+=` ${comps[i]}:${formatFixed(totals[n]!/frames,6)} (${formatFixed(ssimDb(totals[n]!,frames),6)})`;}
   context.report?.log?.(context.instance,32,`SSIM${buffer} All:${formatFixed(total/frames,6)} (${formatFixed(ssimDb(total,frames),6)})\n`);
  }};
}
const pads=(token:FilterToken):FilterPads<SsimStep>=>({inputs:2,outputs:1,configuration:parseSsimOptions(token.options)});
/** Timeline (enable=) and runtime commands are refused; the main frame passes with lavfi.ssim.* metadata. */
export const ssimOperator=defineVideoOperator<SsimStep>({name:'ssim',role:'join',paths:['graph','stream','actor','timed'],readsColorProperties:['range'],refusesCommands:true,
 examples:['split,ssim','split[a][b];[a][b]ssim=eof_action=endall','split[a][b];[b]vflip[c];[a][c]ssim=shortest=1'],
 parse:pads,formats:()=>ssimPixelFormats,geometry:(_step,inputs)=>ssimGeometry(inputs),
 frameSyncLayout:step=>frameSyncLayout(step.frameSync),outputFiles:step=>step.statsFile===null?[]:[step.statsFile],syncInstance:(step,context)=>createSsimInstance(step,context),stateful:()=>true});
