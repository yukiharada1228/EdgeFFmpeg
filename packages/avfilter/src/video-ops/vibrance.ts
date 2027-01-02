// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_vibrance.c. See ../../NOTICE-VIBRANCE.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterBoolean,filterFloatOption} from './options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {clipUint8,colorFrame,fma32,packedRgbaMaps,validateColorFrame} from './color-adjust.js';
export type VibranceStep={readonly name:'vibrance';readonly intensity:number;readonly rbal:number;readonly gbal:number;readonly bbal:number;readonly rlum:number;readonly glum:number;readonly blum:number;readonly alternate:boolean};
/** The pinned pix_fmts in declared order (native-endian names): packed RGB/RGBA at 8/16/64-bit, the padded-RGB formats and
 * the GBRP/GBRAP family at 8-16 bits. No YUV, no gray, no float. */
export const vibrancePixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 gbrp gbrap gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap10le gbrap12le gbrap16le rgb48le bgr48le rgba64le bgra64le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(vibrancePixelFormats.filter(executableFormat));
const f=Math.fround;
/** AV_OPT_TYPE_FLOAT defaults and ranges of vibrance_options; the luma defaults are stored as float32. */
const ranges={intensity:{min:-2,max:2,defaultValue:0},rbal:{min:-10,max:10,defaultValue:1},gbal:{min:-10,max:10,defaultValue:1},bbal:{min:-10,max:10,defaultValue:1},rlum:{min:0,max:1,defaultValue:0.212656},glum:{min:0,max:1,defaultValue:0.715158},blum:{min:0,max:1,defaultValue:0.072186}} as const;
const order=['intensity','rbal','gbal','bbal','rlum','glum','blum','alternate'] as const;
export function parseVibranceOptions(options:string|null):VibranceStep{
 const values={intensity:0,rbal:1,gbal:1,bbal:1,rlum:f(0.212656),glum:f(0.715158),blum:f(0.072186),alternate:false};
 for(const option of filterOptions(options,[...order])){
  if(option.key==='alternate'){try{values.alternate=filterBoolean(option.value);}catch(error){throw new VideoFilterParseError(`Invalid vibrance alternate: ${(error as Error).message}`);}}
  else if(option.key in ranges){const key=option.key as keyof typeof ranges;values[key]=filterFloatOption(option.value,ranges[key],`vibrance ${key}`);}
  else if(option.key==='enable')throw new VideoFilterParseError('Vibrance timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported vibrance option');
 }
 return Object.freeze({name:'vibrance',...values});
}
const SCALE=f(1/255);
/** The per-frame constants of vibrance_slice8/8p: balance-weighted intensities and the negated alternate*FFSIGN factors
 * (the reference build folds `1.f - s*sat` into fmadd(-s, sat, 1), which is the same single rounding). */
const constants=(step:VibranceStep)=>{
 const alternate=step.alternate?1:-1,gi=f(step.intensity*step.gbal),bi=f(step.intensity*step.bbal),ri=f(step.intensity*step.rbal);
 const sign=(value:number)=>value>0?1:-1;
 return {gi,bi,ri,sg:alternate*sign(gi),sb:alternate*sign(bi),sr:alternate*sign(ri),gc:step.glum,bc:step.blum,rc:step.rlum};
};
type Constants=ReturnType<typeof constants>;
/** One pixel of vibrance_slice8 on 0..255 samples, every operation float32 with the reference fmadd contractions:
 * luma = fma(b,bc,fma(g,gc,r*rc)), c = fma(i,fma(-s,sat,1),1), out = fma(x-luma,c,luma), then av_clip_uint8(out*255). */
const pixel=(R:number,G:number,B:number,k:Constants,out:Uint8Array,ro:number,go:number,bo:number)=>{
 const g=f(G*SCALE),b=f(B*SCALE),r=f(R*SCALE);
 const maxColor=Math.max(r,g,b),minColor=Math.min(r,g,b),saturation=f(maxColor-minColor);
 const luma=fma32(b,k.bc,fma32(g,k.gc,f(r*k.rc)));
 const cg=fma32(k.gi,fma32(-k.sg,saturation,1),1),cb=fma32(k.bi,fma32(-k.sb,saturation,1),1),cr=fma32(k.ri,fma32(-k.sr,saturation,1),1);
 out[go]=clipUint8(f(fma32(f(g-luma),cg,luma)*255));
 out[bo]=clipUint8(f(fma32(f(b-luma),cb,luma)*255));
 out[ro]=clipUint8(f(fma32(f(r-luma),cr,luma)*255));
};
export function vibranceVideoFrame(frame:VideoFrameData,step:VibranceStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const values=[step.intensity,step.rbal,step.gbal,step.bbal,step.rlum,step.glum,step.blum];
 if(!values.every(Number.isFinite)||Math.abs(step.intensity)>2||[step.rbal,step.gbal,step.bbal].some(v=>Math.abs(v)>10)||[step.rlum,step.glum,step.blum].some(v=>v<0||v>1)||typeof step.alternate!=='boolean')throw new Error('Invalid vibrance settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),packed=packedRgbaMaps[layout.pixelFormat];
 if(!executable.includes(layout.pixelFormat)||(!packed&&layout.pixelFormat!=='gbrp'))throw new Error('Vibrance pixel format is not supported');
 validateColorFrame(frame,layout,maxFrameBytes,'Vibrance');
 const k=constants(step),out=new Uint8Array(layout.bytes);
 if(!packed){
  // vibrance_slice8 on GBRP: data[0]=G, data[1]=B, data[2]=R.
  const [green,blue,red]=layout.planes as readonly [typeof layout.planes[0],typeof layout.planes[0],typeof layout.planes[0]];
  const gi=frame.planes[0]!,bi=frame.planes[1]!,ri=frame.planes[2]!,gs=frame.linesizes[0]!,bs=frame.linesizes[1]!,rs=frame.linesizes[2]!;
  for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
   for(let x=0;x<frame.width;x++)pixel(ri[y*rs+x]!,gi[y*gs+x]!,bi[y*bs+x]!,k,out,red.offset+y*red.rowBytes+x,green.offset+y*green.rowBytes+x,blue.offset+y*blue.rowBytes+x);
  }
  return colorFrame(frame,layout,out);
 }
 // vibrance_slice8p: rgba_map offsets; alpha is copied (the in-place case leaves it untouched, which is the same bytes).
 const [ro,go,bo,ao]=packed,plane=layout.planes[0]!,input=frame.planes[0]!,stride=frame.linesizes[0]!,bytes=plane.rowBytes/frame.width;
 for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
  for(let x=0;x<frame.width;x++){
   const s=y*stride+x*bytes,o=y*plane.rowBytes+x*bytes;
   pixel(input[s+ro]!,input[s+go]!,input[s+bo]!,k,out,o+ro,o+go,o+bo);
   if(ao>=0)out[o+ao]=input[s+ao]!;
  }}
 return colorFrame(frame,layout,out);
}
/** enable= timelines are refused; native declares TIMELINE_GENERIC with process_command, and runtime commands are refused. */
export const vibranceOperator=defineVideoOperator<VibranceStep>({name:'vibrance',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['vibrance','vibrance=intensity=0.5:rbal=2','format=gbrp,vibrance=-1:alternate=1'],
 parse:(token:FilterToken)=>singlePad(parseVibranceOptions(token.options)),
 formats:()=>vibrancePixelFormats,
 frame:(frame,step,options)=>vibranceVideoFrame(frame,step,options)});
