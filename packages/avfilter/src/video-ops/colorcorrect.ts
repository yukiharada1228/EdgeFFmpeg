// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorcorrect.c. See ../../NOTICE-COLORCORRECT.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterFloatOption} from './options.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {filterThreadProfile} from '../video-filter-threads.js';
import {clipUint8,colorFrame,copyPlane,fma32,validateColorFrame} from './color-adjust.js';
/** AnalyzeMode: MANUAL, AVERAGE, MINMAX, MEDIAN. */
export type ColorcorrectAnalyze=0|1|2|3;
export type ColorcorrectStep={readonly name:'colorcorrect';readonly rl:number;readonly bl:number;readonly rh:number;readonly bh:number;readonly saturation:number;readonly analyze:ColorcorrectAnalyze};
/** The pinned pix_fmts in declared order (native-endian names): planar YUV (with yuvj) and YUVA at every depth. No GBRP, no gray, no packed. */
export const colorcorrectPixelFormats:readonly string[]=Object.freeze('yuv420p yuv422p yuv440p yuv411p yuv444p yuva420p yuva422p yuva444p yuvj444p yuvj440p yuvj422p yuvj420p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv440p10le yuv444p10le yuv444p12le yuv422p12le yuv440p12le yuv420p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colorcorrectPixelFormats.filter(executableFormat));
/** log2_chroma_w and log2_chroma_h of the executable members. */
const chroma:Readonly<Record<string,readonly [number,number]>>=Object.freeze({yuv420p:[1,1],yuv422p:[1,0],yuv444p:[0,0],yuva420p:[1,1]});
const ranges={rl:{min:-1,max:1,defaultValue:0},bl:{min:-1,max:1,defaultValue:0},rh:{min:-1,max:1,defaultValue:0},bh:{min:-1,max:1,defaultValue:0},saturation:{min:-3,max:3,defaultValue:1}} as const;
const analyzeModes={manual:0,average:1,minmax:2,median:3} as const;
/** AV_OPT_TYPE_FLOAT spots and saturation plus the AV_OPT_TYPE_INT analyze mode with its named constants, in declaration order. */
export function parseColorcorrectOptions(options:string|null):ColorcorrectStep{
 const values={rl:0,bl:0,rh:0,bh:0,saturation:1,analyze:0 as ColorcorrectAnalyze};
 for(const option of filterOptions(options,['rl','bl','rh','bh','saturation','analyze'])){
  if(option.key in ranges){const key=option.key as keyof typeof ranges;values[key]=filterFloatOption(option.value,ranges[key],`colorcorrect ${key}`);}
  else if(option.key==='analyze'){
   try{values.analyze=filterIntegerOption(option.value,{min:0,max:3,defaultValue:0,constants:analyzeModes}) as ColorcorrectAnalyze;}
   catch(error){throw new VideoFilterParseError(`Invalid colorcorrect analyze: ${(error as Error).message}`);}
  }else if(option.key==='enable')throw new VideoFilterParseError('Colorcorrect timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported colorcorrect option');
 }
 return Object.freeze({name:'colorcorrect',...values});
}
const f=Math.fround;
/** ff_slice_pos. */
const slicePos=(total:number,job:number,jobs:number)=>Math.floor(total*job/jobs);
type Plane={readonly data:Uint8Array;readonly stride:number};
/** The analysis slices of filter_frame: per-slice [bl,rl,bh,rh] estimates (average_slice8, minmax_slice8, or median_8
 * on one job), accumulated and divided in float32 as the C loop does, then negated into the spots. */
const analyze=(mode:1|2|3,u:Plane,v:Plane,width:number,height:number,jobs:number):readonly [number,number,number,number]=>{
 const imax=f(1/255),results:(readonly [number,number,number,number])[]=[];
 if(mode===3){
  // median_8: 256-bin histograms; the first bin whose running count reaches width*height/2 (int division).
  const uh=new Uint32Array(256),vh=new Uint32Array(256),half=Math.trunc(width*height/2);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){uh[u.data[y*u.stride+x]!]!++;vh[v.data[y*v.stride+x]!]!++;}
  const median=(histogram:Uint32Array)=>{let count=0;for(let i=0;i<256;i++){count+=histogram[i]!;if(count>=half)return i;}return 255;};
  const um=fma32(imax,median(uh),-0.5),vm=fma32(imax,median(vh),-0.5);
  results.push([um,vm,um,vm]);
 }else for(let job=0;job<jobs;job++){
  const start=slicePos(height,job,jobs),end=slicePos(height,job+1,jobs);
  if(mode===1){
   // average_slice8: int sums converted to float, imax*sum/(float)(rows*width) - 0.5f without contraction.
   let su=0,sv=0;for(let y=start;y<end;y++)for(let x=0;x<width;x++){su+=u.data[y*u.stride+x]!;sv+=v.data[y*v.stride+x]!;}
   // int accumulators wrap modulo 2^32 like the C int on very large slices.
   const count=f((end-start)*width),au=f(f(f(imax*f(su|0))/count)-0.5),av=f(f(f(imax*f(sv|0))/count)-0.5);
   results.push([au,av,au,av]);
  }else{
   // minmax_slice8: imax*extreme - 0.5f contracted to fmadd.
   let minU=255,minV=255,maxU=0,maxV=0;
   for(let y=start;y<end;y++)for(let x=0;x<width;x++){const a=u.data[y*u.stride+x]!,b=v.data[y*v.stride+x]!;if(a<minU)minU=a;if(b<minV)minV=b;if(a>maxU)maxU=a;if(b>maxV)maxV=b;}
   results.push([fma32(imax,minU,-0.5),fma32(imax,minV,-0.5),fma32(imax,maxU,-0.5),fma32(imax,maxV,-0.5)]);
  }
 }
 const sums=[0,0,0,0];for(const result of results)for(let i=0;i<4;i++)sums[i]=f(sums[i]!+result[i]!);
 const count=results.length;return [-f(sums[0]!/count),-f(sums[1]!/count),-f(sums[2]!/count),-f(sums[3]!/count)];
};
/** filter_frame of vf_colorcorrect.c over the writable frame: optional analysis sets bl/rl/bh/rh, then colorcorrect_slice8
 * rewrites both chroma planes from the co-sited luma sample; luma and alpha pass unchanged. Native slices the analysis
 * over min(chroma height, filter threads) jobs (median always one), which changes average/minmax results, so the
 * captured filterThreads profile selects the same job count. */
export function colorcorrectVideoFrame(frame:VideoFrameData,step:ColorcorrectStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {rl,bl,rh,bh,saturation}=step;
 if(![rl,bl,rh,bh,saturation].every(Number.isFinite)||[rl,bl,rh,bh].some(v=>v<-1||v>1)||saturation<-3||saturation>3||![0,1,2,3].includes(step.analyze))throw new Error('Invalid colorcorrect settings');
 const threads=filterThreadProfile(options.filterThreads);
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),shift=chroma[layout.pixelFormat];
 if(!executable.includes(layout.pixelFormat)||!shift)throw new Error('Colorcorrect pixel format is not supported');
 validateColorFrame(frame,layout,maxFrameBytes,'Colorcorrect');
 const out=new Uint8Array(layout.bytes);for(let index=0;index<layout.planes.length;index++)copyPlane(frame,layout,index,out);
 const lumaPlane=layout.planes[0]!,uPlane=layout.planes[1]!,vPlane=layout.planes[2]!,width=uPlane.width,height=uPlane.height;
 const u={data:out.subarray(uPlane.offset,uPlane.offset+uPlane.bytes),stride:uPlane.rowBytes},v={data:out.subarray(vPlane.offset,vPlane.offset+vPlane.bytes),stride:vPlane.rowBytes};
 let spots={bl,rl,bh,rh};
 if(step.analyze){const [b0,r0,b1,r1]=analyze(step.analyze,u,v,width,height,step.analyze===3?1:Math.min(height,threads));spots={bl:b0,rl:r0,bh:b1,rh:r1};}
 const imax=f(1/255),bd=f(spots.bh-spots.bl),rd=f(spots.rh-spots.rl),cw=1<<shift[0],ch=1<<shift[1];
 for(let y=0;y<height;y++){signal?.throwIfAborted();
  const lumaRow=lumaPlane.offset+y*ch*lumaPlane.rowBytes;
  for(let x=0;x<width;x++){
   // PROCESS(): y*imax, u/v*imax - .5f (fmadd), nu = saturation*((u + y*bd) + bl) with the inner term contracted.
   const yv=f(out[lumaRow+x*cw]!*imax),uv=fma32(u.data[y*u.stride+x]!,imax,-0.5),vv=fma32(v.data[y*v.stride+x]!,imax,-0.5);
   const nu=f(saturation*f(fma32(yv,bd,uv)+spots.bl)),nv=f(saturation*f(fma32(yv,rd,vv)+spots.rl));
   u.data[y*u.stride+x]=clipUint8(f(f(nu+0.5)*255));v.data[y*v.stride+x]=clipUint8(f(f(nv+0.5)*255));
  }}
 return colorFrame(frame,layout,out);
}
/** enable= timelines are refused; native declares TIMELINE_GENERIC with process_command, and runtime commands are refused. */
export const colorcorrectOperator=defineVideoOperator<ColorcorrectStep>({name:'colorcorrect',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=yuv420p,colorcorrect','format=yuv444p,colorcorrect=rl=0.2:bh=-0.3:saturation=1.5','format=yuva420p,colorcorrect=analyze=median'],
 parse:(token:FilterToken)=>singlePad(parseColorcorrectOptions(token.options)),
 formats:()=>colorcorrectPixelFormats,
 frame:(frame,step,options)=>colorcorrectVideoFrame(frame,step,options)});
