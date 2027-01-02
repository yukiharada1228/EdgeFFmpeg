// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_cas.c and the AV_OPT_TYPE_FLAGS path of libavutil/opt.c. See ../../NOTICE-CAS.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterFloatOption} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {clipUint8,colorFrame,copyPlane,fma32,validateColorFrame} from './color-adjust.js';
export type CasStep={readonly name:'cas';readonly strength:number;readonly planes:number};
/** The pinned pix_fmts in declared order (native-endian names): gray, planar YUV (with yuvj), GBRP, YUVA and GBRAP at every depth. */
export const casPixelFormats:readonly string[]=Object.freeze('gray gray9le gray10le gray12le gray14le gray16le yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuvj420p yuvj422p yuvj440p yuvj444p yuvj411p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv420p16le yuv422p16le yuv444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le yuva420p yuva422p yuva444p yuva444p9le yuva444p10le yuva444p12le yuva444p16le yuva422p9le yuva422p10le yuva422p12le yuva422p16le yuva420p9le yuva420p10le yuva420p16le gbrap gbrap10le gbrap12le gbrap16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(casPixelFormats.filter(executableFormat));
/** AV_OPT_TYPE_FLAGS without a unit (set_string_number): '+'/'-' split terms, each evaluated as an expression with the
 * default/max/min/none/all constants and folded into the current value by OR, AND NOT or replacement; write_number then
 * rejects values outside [-1.5, 0xFFFFFFFF+0.5] or with a fractional part (llrint(d*256)&255), skips the declared
 * [0,15] range and stores llrint(d) into the int. */
function planeFlags(value:string,current:number):number{
 const constants=Float64Array.from([7,15,0,0,-1]),names=['default','max','min','none','all'];
 const rint=(x:number)=>{const r=Math.round(x);return r-x===0.5&&r%2!==0?r-1:r;};
 const int64=(x:number)=>BigInt(Math.trunc(Math.max(Math.min(x,9.2e18),-9.2e18)));
 let rest=value;
 for(;;){
  let command='';if(rest[0]==='+'||rest[0]==='-'){command=rest[0];rest=rest.slice(1);}
  let length=0;while(length<255&&length<rest.length&&rest[length]!=='+'&&rest[length]!=='-')length++;
  let d:number;
  try{d=compileExpression(length?rest.slice(0,length):rest,{numericProfile:'linux-x64',constants:names})(constants);}
  catch(error){throw new VideoFilterParseError(`Invalid cas planes: ${(error as Error).message}`);}
  if(Number.isNaN(d))throw new VideoFilterParseError('Invalid cas planes: nan result');
  const intnum=BigInt(current>>>0);
  if(command==='+')d=Number(intnum|int64(d));else if(command==='-')d=Number(intnum&~int64(d));
  if(d< -1.5||d>0xffffffff+0.5||(rint(d*256)&255)!==0)throw new VideoFilterParseError('Invalid cas planes: not a valid set of 32bit integer flags');
  current=Number(BigInt.asIntN(32,BigInt(rint(d))));
  rest=rest.slice(length);
  if(!length||!rest)return current;
 }
}
export function parseCasOptions(options:string|null):CasStep{
 let strength=0,planes=7;
 for(const option of filterOptions(options,['strength','planes'])){
  if(option.key==='strength')strength=filterFloatOption(option.value,{min:0,max:1,defaultValue:0},'cas strength');
  else if(option.key==='planes')planes=planeFlags(option.value,planes);
  else if(option.key==='enable')throw new VideoFilterParseError('Cas timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported cas option');
 }
 return Object.freeze({name:'cas',strength,planes});
}
const f=Math.fround;
/** 4.01f - 16.f, folded by the compiler. */
const SPAN=f(f(4.01)-16);
/** cas_slice8 of vf_cas.c per selected plane (unselected planes are copied): the 3x3 clamped-edge cross and ring
 * minimum/maximum give amp = sqrtf(av_clipf(FFMIN(mn,511-mx)/(float)mx,0,1)) (0/0 clips to 0 through fmaxnm), weight =
 * amp/strength with strength = -lerpf(16,4.01f,s), and the output ((b+d+f+h)*weight + e)/(1 + 4*weight) with both
 * multiply-adds contracted to fmadd by the reference build. */
export function casVideoFrame(frame:VideoFrameData,step:CasStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 if(!Number.isFinite(step.strength)||step.strength<0||step.strength>1||!Number.isInteger(step.planes))throw new Error('Invalid cas settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!executable.includes(layout.pixelFormat))throw new Error('Cas pixel format is not supported');
 validateColorFrame(frame,layout,maxFrameBytes,'Cas');
 const strength=-fma32(step.strength,SPAN,16),out=new Uint8Array(layout.bytes);
 for(const [p,plane]of layout.planes.entries()){
  if(!((1<<p)&step.planes)){copyPlane(frame,layout,p,out);continue;}
  const src=frame.planes[p]!,stride=frame.linesizes[p]!,w=plane.width,h=plane.height,w1=w-1,h1=h-1;
  for(let y=0;y<h;y++){signal?.throwIfAborted();
   const r0=Math.max(y-1,0)*stride,r1=y*stride,r2=Math.min(y+1,h1)*stride,o=plane.offset+y*plane.rowBytes;
   for(let x=0;x<w;x++){
    const x0=Math.max(x-1,0),x1=Math.min(x+1,w1);
    const a=src[r0+x0]!,b=src[r0+x]!,c=src[r0+x1]!,d=src[r1+x0]!,e=src[r1+x]!,g=src[r2+x0]!,hh=src[r2+x]!,i=src[r2+x1]!,ff=src[r1+x1]!;
    const mnCross=Math.min(d,e,ff,b,hh),mxCross=Math.max(d,e,ff,b,hh);
    const mn=mnCross+Math.min(mnCross,a,c,g,i),mx=mxCross+Math.max(mxCross,a,c,g,i);
    const ratio=f(Math.min(mn,511-mx)/mx),amp=f(Math.sqrt(ratio>0?(ratio>1?1:ratio):0)),weight=f(amp/strength);
    out[o+x]=clipUint8(f(fma32(b+d+ff+hh,weight,e)/fma32(weight,4,1)));
   }}
 }
 return colorFrame(frame,layout,out);
}
/** enable= timelines are refused; native declares TIMELINE_GENERIC with process_command, and runtime commands are refused. */
export const casOperator=defineVideoOperator<CasStep>({name:'cas',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['cas','cas=strength=0.7','format=yuv420p,cas=0.4:planes=1'],
 parse:(token:FilterToken)=>singlePad(parseCasOptions(token.options)),
 formats:()=>casPixelFormats,
 frame:(frame,step,options)=>casVideoFrame(frame,step,options)});
