// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_normalize.c. See ../../NOTICE-NORMALIZE.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameInstance,VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {applyingError,genericFilterOptions,nativeColorOption,nativeFloatOption,nativeIntOption,nativeOptionError,optionRefusal} from './native-options.js';
export type NormalizeStep={readonly name:'normalize';readonly blackpt:readonly [number,number,number];readonly whitept:readonly [number,number,number];readonly smoothing:number;readonly independence:number;readonly strength:number};
/** The pinned pixel_fmts in declared order (native-endian names). */
export const normalizePixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 argb rgba abgr bgra 0rgb rgb0 0bgr bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le'.split(' '));
/** The members with frame storage here: the six eight-bit packed layouts and gbrp. */
export const normalizeExecutableFormats:readonly string[]=Object.freeze(normalizePixelFormats.filter(executableFormat));
/** ff_fill_rgba_map byte offsets (R, G, B, A) and av_get_padded_bits_per_pixel >> 3 of the packed eight-bit layouts. */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1,3],bgr24:[2,1,0,-1,3],rgba:[0,1,2,3,4],bgra:[2,1,0,3,4],argb:[1,2,3,0,4],abgr:[3,2,1,0,4]});
const INT_MAX=2147483647;
/** normalize_options in declaration order, which is also the shorthand order; options apply in order, later values win. */
export function parseNormalizeOptions(options:string|null):NormalizeStep{
 let blackpt:readonly number[]=[0,0,0],whitept:readonly number[]=[255,255,255],smoothing=0,independence=1,strength=1;
 for(const option of filterOptions(options,['blackpt','whitept','smoothing','independence','strength'],rest=>nativeOptionError(`No option name near '${rest}'`,234))){
  switch(option.key){
   case 'blackpt':blackpt=nativeColorOption('normalize','blackpt',option.value).slice(0,3);break;
   case 'whitept':whitept=nativeColorOption('normalize','whitept',option.value).slice(0,3);break;
   case 'smoothing':smoothing=nativeIntOption('normalize','smoothing',option.value,{min:0,max:Math.trunc(INT_MAX/8),defaultValue:0});break;
   case 'independence':independence=nativeFloatOption('normalize','independence',option.value,{min:0,max:1,defaultValue:1});break;
   case 'strength':strength=nativeFloatOption('normalize','strength',option.value,{min:0,max:1,defaultValue:1});break;
   case 'enable':throw optionRefusal('Normalize timeline expressions are not implemented');
   default:if(genericFilterOptions.includes(option.key))throw optionRefusal(`normalize generic option ${option.key} is not implemented`);throw applyingError('normalize',option.key,'Option not found');
  }
 }
 return Object.freeze({name:'normalize',blackpt:Object.freeze([...blackpt]) as unknown as readonly [number,number,number],whitept:Object.freeze([...whitept]) as unknown as readonly [number,number,number],smoothing,independence,strength});
}
const f=Math.fround;
/** (int) of a float on the arm64 reference (fcvtzs): truncation toward zero, saturating at the int32 range, NaN to 0. */
const toInt=(value:number)=>Number.isNaN(value)?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
/** av_clip_uintp2_c(a, 8). */
const clip8=(a:number)=>a&~255?(~a>>31)&255:a;
/** Per-instance state: the six history rings, their uint64 sums, frame_num and the three lookup tables. */
export interface NormalizeState {readonly stateBytes:number;frame(frame:VideoFrameData,options:VideoFrameOptions):VideoFrameData}
/** Scalar state besides the history rings and the 3x256 uint16 lookup tables. */
const scalarBytes=128;
export function createNormalizeState(step:NormalizeStep):NormalizeState{
 const historyLen=step.smoothing+1,historyBytes=historyLen*6*2,stateBytes=scalarBytes+historyBytes+3*256*2;
 // config_input: sblackpt/swhitept at depth 8 are scale(1) * pt + (pt & 1).
 const sblackpt=step.blackpt.map(value=>value+(value&1)),swhitept=step.whitept.map(value=>value+(value&1));
 let history:Uint16Array[]|null=null;const sums={min:[0,0,0],max:[0,0,0]};let frameNum=0;
 const lut=[new Uint16Array(256),new Uint16Array(256),new Uint16Array(256)];
 return {stateBytes,frame(frame,options){
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),packed=packedMaps[layout.pixelFormat],planar=layout.pixelFormat==='gbrp';
  if(!packed&&!planar)throw new Error(`Normalize pixel format ${frame.pixelFormat} is not supported`);
  validate(frame,layout,maxFrameBytes);
  if(!history){
   const budget=options.maxStateBytes??maxFrameBytes;
   if(!Number.isSafeInteger(budget)||stateBytes>budget)throw new Error('Normalize smoothing history exceeds state limit');
   history=Array.from({length:6},()=>new Uint16Array(historyLen));
  }
  const width=frame.width,height=frame.height;
  // find_min_max / find_min_max_planar: channel order R, G, B; GBRP data[0] is G, data[1] is B, data[2] is R.
  const channel=planar?[{data:frame.planes[2]!,stride:frame.linesizes[2]!,offset:0,step:1},{data:frame.planes[0]!,stride:frame.linesizes[0]!,offset:0,step:1},{data:frame.planes[1]!,stride:frame.linesizes[1]!,offset:0,step:1}]
   :[0,1,2].map(c=>({data:frame.planes[0]!,stride:frame.linesizes[0]!,offset:packed![c]!,step:packed![4]}));
  const minIn=[0,0,0],maxIn=[0,0,0];
  for(let c=0;c<3;c++){
   const {data,stride,offset,step:pixelStep}=channel[c]!;let low=data[offset]!,high=low;
   for(let y=0;y<height;y++){let index=y*stride+offset;for(let x=0;x<width;x++,index+=pixelStep){const value=data[index]!;if(value<low)low=value;if(value>high)high=value;}}
   minIn[c]=low;maxIn[c]=high;
  }
  // History push: history_sum is uint64, the smoothed values are history_sum / (float)num_history_vals in float32.
  const historyIndex=frameNum%historyLen;let count=frameNum+1;
  if(frameNum>=historyLen){for(let c=0;c<3;c++){sums.min[c]!-=history[c*2]![historyIndex]!;sums.max[c]!-=history[c*2+1]![historyIndex]!;}count=historyLen;}
  const minSmoothed=[0,0,0],maxSmoothed=[0,0,0],divisor=f(count);
  for(let c=0;c<3;c++){
   history[c*2]![historyIndex]=minIn[c]!;sums.min[c]!+=minIn[c]!;minSmoothed[c]=f(f(sums.min[c]!)/divisor);
   history[c*2+1]![historyIndex]=maxIn[c]!;sums.max[c]!+=maxIn[c]!;maxSmoothed[c]=f(f(sums.max[c]!)/divisor);
  }
  // FFMIN3/FFMAX3 as the reference compiles them: min = a > b ? b : a, then against c; max = a > b ? a : b, then against c.
  let rgbMin=minSmoothed[0]!>minSmoothed[1]!?minSmoothed[1]!:minSmoothed[0]!;rgbMin=rgbMin>minSmoothed[2]!?minSmoothed[2]!:rgbMin;
  let rgbMax=maxSmoothed[0]!>maxSmoothed[1]!?maxSmoothed[0]!:maxSmoothed[1]!;rgbMax=rgbMax>maxSmoothed[2]!?rgbMax:maxSmoothed[2]!;
  // The reference build contracts each "a*x + b*(1-x)" into fmadd(a, x, round(b*(1-x))) (verified in vf_normalize.o).
  const inverseIndependence=f(1-step.independence),inverseStrength=f(1-step.strength);
  const linkedMin=f(rgbMin*inverseIndependence),linkedMax=f(inverseIndependence*rgbMax);
  for(let c=0;c<3;c++){
   const low=fusedMultiplyAdd(minSmoothed[c]!,step.independence,linkedMin,24),high=fusedMultiplyAdd(maxSmoothed[c]!,step.independence,linkedMax,24);
   const outLow=fusedMultiplyAdd(sblackpt[c]!,step.strength,f(inverseStrength*minIn[c]!),24),outHigh=fusedMultiplyAdd(swhitept[c]!,step.strength,f(inverseStrength*maxIn[c]!),24);
   const table=lut[c]!;
   if(low===high){const value=toInt(outLow)&65535;for(let v=minIn[c]!;v<=maxIn[c]!;v++)table[v]=value;}
   else{
    const scale=f(f(outHigh-outLow)/f(high-low));
    // out_val = (in_val - min.smoothed) * scale + min.out + 0.5f: fmadd then a separate add, truncated by fcvtzs.
    for(let v=minIn[c]!;v<=maxIn[c]!;v++)table[v]=clip8(toInt(f(fusedMultiplyAdd(f(v-low),scale,outLow,24)+0.5)));
   }
  }
  const out=new Uint8Array(layout.bytes);
  if(planar){
   // process_planar: out G, B, R planes from lut[1], lut[2], lut[0].
   const planes=[[1,0],[2,1],[0,2]] as const;
   for(const [c,p]of planes){const plane=layout.planes[p]!,input=frame.planes[p]!,stride=frame.linesizes[p]!,table=lut[c]!;
    for(let y=0;y<height;y++){signal?.throwIfAborted();for(let x=0;x<width;x++)out[plane.offset+y*plane.rowBytes+x]=table[input[y*stride+x]!]!;}}
  }else{
   const [ro,go,bo,ao,pixelStep]=packed!,input=frame.planes[0]!,stride=frame.linesizes[0]!,rowBytes=layout.planes[0]!.rowBytes;
   for(let y=0;y<height;y++){signal?.throwIfAborted();
    for(let x=0;x<width;x++){const s=y*stride+x*pixelStep,o=y*rowBytes+x*pixelStep;
     out[o+ro]=lut[0]![input[s+ro]!]!;out[o+go]=lut[1]![input[s+go]!]!;out[o+bo]=lut[2]![input[s+bo]!]!;
     if(ao>=0)out[o+ao]=input[s+ao]!;
    }}
  }
  frameNum++;
  return {width,height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
 }};
}
function validate(frame:VideoFrameData,layout:ReturnType<typeof pixelLayout>,maxFrameBytes:number){
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Normalize frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid normalize plane count');
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||BigInt(input.length)<BigInt(stride)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid normalize plane stride or storage');
  if(input.length>maxFrameBytes)throw new Error('Normalize input plane storage exceeds allocation limit');
 }
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid normalize timestamp time base');
}
/**
 * Actor and timed paths. One state per instance keeps the smoothing history across the frames of its input link; every
 * frame builds the lookup tables from the (smoothed) channel ranges and maps a copy. enable= (TIMELINE_INTERNAL) and
 * runtime commands are refused.
 */
export const normalizeOperator=defineVideoOperator<never,NormalizeStep>({name:'normalize',role:'frame',paths:['actor','timed'],refusesCommands:true,
 examples:['normalize','normalize=blackpt=red:whitept=cyan:smoothing=2','format=gbrp,normalize=independence=0.5:strength=0.7'],
 parseTimed:token=>singlePad(parseNormalizeOptions(token.options)),
 formats:()=>normalizePixelFormats,
 instance:(step):VideoFrameInstance=>createNormalizeState(step),
 stateful:()=>true});
