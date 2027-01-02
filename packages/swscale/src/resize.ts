import {assertPackedSourceProfile,isPackedRgb,packedRgbSource,packedRgbGeometry,renderPackedRgb} from './packed-rgb.js';
import {isPaletteInput} from './palette.js';
import {monoColorTarget,needsMonoColorMapping} from './mono-color.js';
import {monoMappedStateBytes,resizeMappedMonochrome} from './mapped-mono.js';
import {validateScalerColors} from './color-format.js';
import {isWideRgb,canResizeWideRgb,wideRgbStateBytes,resizeWideRgb} from './wide-rgb.js';
import {canResizeGray16,gray16StateBytes,resizeGray16} from './gray16.js';
import {pixelDitherConfiguration,serializePixelDitherState,restorePixelDitherState,disposePixelDitherState,pixelDitherStateFrames} from './pixel-dither-state.js';
import type {PixelDitherConfiguration} from './pixel-dither-state.js';
import {lowColorFormats,lowColorSources,lowColorGeometry,pixelDitherStateBytes,createPixelDitherState,renderLowColor,validatePixelDitherState} from './low-color.js';
import type {PixelDitherState} from './low-color.js';
import {monochromeOutputFormats,monochromeInputFormats,monochromeChromaHeight,renderMonochromeOutput} from './monochrome-output.js';
import {scaleSampleAspectRatio,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {convertedColorMetadata,sourceRangeMetadata} from './inverse-coefficients.js';
import {PackedYuvConversionError,canConvertPackedYuv422,convertPackedYuv422Frame,involvesPackedYuv422,packedYuvConversionStateBytes} from './packed-yuv422.js';
import type {PackedYuvScaler} from './packed-yuv422.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// Row arithmetic adapted from FFmpeg libswscale/swscale.c and output.c at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8.
// Copyright (C) 2001-2011 Michael Niedermayer <michaelni@gmx.at>
// Copyright (C) 2001-2012 Michael Niedermayer <michaelni@gmx.at>
// See ../NOTICE and ../LICENSES/LGPL-2.1-or-later.txt.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {convertVideoFrame,pixelConversionStateBytes} from './convert.js';
import type {PixelArithmetic} from './inverse.js';
import {inverseResizePlan,renderInverseResize} from './inverse-resize.js';
import {componentResizeSamples,renderComponentResize} from './component-resize.js';
import {isRgbResizeFormat,rgbResizeRowBytes,renderRgbResize} from './rgb-resize.js';
import {bicubicAxis,bicubicAxisBound} from './chroma-filter.js';
import type {ChromaAxis} from './chroma-filter.js';
export class PixelResizeError extends Error {}
export interface PixelResizeOptions {readonly scaler?:PackedYuvScaler;readonly filterThreads?:number;readonly maxFrameBytes:number;readonly ditherState?:PixelDitherState;readonly maxStateBytes?:number;readonly signal?:AbortSignal;readonly outputPixelFormat?:string;readonly arithmetic?:PixelArithmetic}
export function canResizePixelFormat(format:string,destination:string=videoStoragePixelFormat(format)):boolean{if(involvesPackedYuv422(videoStoragePixelFormat(format),destination))return canConvertPackedYuv422(videoStoragePixelFormat(format),destination);if(isPackedRgb(destination))return packedRgbSource(format);if(isPackedRgb(format))return destination!=='pal8'&&isRgbResizeFormat(destination);if(canResizeWideRgb(format,destination))return true;if(canResizeGray16(format,destination))return true;if(isWideRgb(format)&&!lowColorFormats.includes(destination as 'rgb8')&&!monochromeOutputFormats.includes(destination as 'monow'))return canResizeWideRgb(format,destination);if((format==='gray16be'||format==='ya16be')&&!lowColorFormats.includes(destination as 'rgb8')&&!monochromeOutputFormats.includes(destination as 'monow'))return canResizeGray16(format,destination);
 if(monochromeOutputFormats.includes(destination as 'monow'))return monochromeInputFormats.includes(videoStoragePixelFormat(format) as 'gray');
 if(lowColorFormats.includes(destination as 'rgb8'))return lowColorSources.includes((format==='gray8'?'gray':videoStoragePixelFormat(format)) as 'gray');
 const supported=(name:string,input=false)=>isRgbResizeFormat(videoStoragePixelFormat(name),input)||['gray','gray8','ya8','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21'].includes(videoStoragePixelFormat(name));
 return videoStoragePixelFormat(destination)===destination&&(supported(format,true)||['monow','monob'].includes(format))&&(supported(destination)||monochromeOutputFormats.includes(destination as 'monow')&&monochromeInputFormats.includes(format as 'gray'));
}
const axisKey=(one:number,src:number,dst:number)=>`${one}/${src}/${dst}`;
function resizePlan(pixelFormat:string,sw:number,sh:number,dw:number,dh:number,outputPixelFormat:string=videoStoragePixelFormat(pixelFormat),arithmetic:PixelArithmetic='aarch64'){
 const input=pixelLayout(videoStoragePixelFormat(pixelFormat),sw,sh),output=pixelLayout(outputPixelFormat,dw,dh);
 if(!canResizePixelFormat(input.pixelFormat,output.pixelFormat))throw new PixelResizeError('Unsupported resize pixel format');
 const axes=new Map<string,{src:number;dst:number;one:number;bytes:number}>();let rowWidth=0;
 const packed=isPackedRgb(output.pixelFormat),low=lowColorFormats.includes(output.pixelFormat as 'rgb8'),mono=monochromeOutputFormats.includes(output.pixelFormat as 'monow'),inverse=!packed&&!low&&!mono&&isRgbResizeFormat(output.pixelFormat)&&!isRgbResizeFormat(input.pixelFormat,true)&&!['gray','ya8','monow','monob'].includes(input.pixelFormat)?inverseResizePlan(input,output):null,rgb=!packed&&isRgbResizeFormat(input.pixelFormat,true)&&isRgbResizeFormat(output.pixelFormat),samples=packed||low||mono||rgb||inverse?[]:componentResizeSamples(input,output);
 const addAxis=(src:number,dst:number,one:number)=>{const key=axisKey(one,src,dst);if(!axes.has(key))axes.set(key,{src,dst,one,bytes:bicubicAxisBound(src,dst,one,arithmetic==='scalar'?1:undefined).bytes});};
 if(packed){assertPackedSourceProfile(input.pixelFormat,output.pixelFormat,sw,sh,dw,dh,arithmetic);const chroma=packedRgbGeometry(sw,dw,input.pixelFormat,sh);addAxis(sw,dw,16384);addAxis(sh,dh,4096);addAxis(chroma.sw,chroma.cw,16384);addAxis(chroma.sh,dh,4096);}
 else if(low){const chroma=lowColorGeometry(input.pixelFormat,sw,sh,dw);addAxis(sw,dw,16384);addAxis(sh,dh,4096);addAxis(chroma.sw,chroma.cw,16384);addAxis(chroma.sh,dh,4096);}
 else if(mono){addAxis(sw,dw,16384);addAxis(sh,dh,4096);addAxis(monochromeChromaHeight(input.pixelFormat,sh),dh,4096);}
 else if(inverse){for(const [src,dst,one]of inverse.axes)addAxis(src,dst,one);}
 else if(rgb){
  const chromaWidth=!isPaletteInput(input.pixelFormat)&&sw%2===0&&dw<=sw/2?sw/2:sw;
  addAxis(sw,dw,16384);addAxis(chromaWidth,dw,16384);addAxis(sh,dh,4096);
 }else for(const sample of samples){
  if(sample.constant!==null)continue;const target=output.planes[sample.target.plane]!;
  addAxis(sample.width,target.width,16384);addAxis(sample.height,target.height,4096);
  if(sample.height!==target.height)rowWidth=Math.max(rowWidth,target.width);
 }
 const bytes=[...axes.values()].reduce((sum,axis)=>sum+BigInt(axis.bytes),BigInt(packed?0:low?pixelDitherStateBytes(dw):inverse?inverse.rowBytes:rgb&&(sw!==dw||sh!==dh)?rgbResizeRowBytes(input.pixelFormat,dw,output.pixelFormat):4*rowWidth));
 if(bytes>BigInt(Number.MAX_SAFE_INTEGER))throw new PixelResizeError('Resize state exceeds safe size');
 return {input,output,axes,rowWidth,inverse,rgb,mono,low,packed,samples,bytes:Number(bytes)};
}
/** Shared axes and bounded accumulation rows, before pixel access or typed allocations. */
export function pixelResizeStateBytes(pixelFormat:string,sw:number,sh:number,dw:number,dh:number,outputPixelFormat:string=videoStoragePixelFormat(pixelFormat),arithmetic:PixelArithmetic='aarch64',metadata?:VideoFrameData['metadata'],scaler:PackedYuvScaler='bicubic'):number{if(involvesPackedYuv422(videoStoragePixelFormat(pixelFormat),outputPixelFormat)){try{return packedYuvConversionStateBytes(videoStoragePixelFormat(pixelFormat),outputPixelFormat,sw,sh,dw,dh,scaler,arithmetic);}catch(error){if(error instanceof PackedYuvConversionError)throw new PixelResizeError(error.message);throw error;}}if(monoColorTarget(pixelFormat,outputPixelFormat)&&(!metadata||![1,2,4,5,6,7].includes(Number(metadata.colorPrimaries??2))))return monoMappedStateBytes(sw,sh,dw,dh,outputPixelFormat,arithmetic);if(canResizeWideRgb(pixelFormat,outputPixelFormat))return wideRgbStateBytes(pixelFormat,sw,sh,dw,dh,outputPixelFormat,arithmetic);if(canResizeGray16(pixelFormat,outputPixelFormat)){pixelLayout(pixelFormat==='gray8'?'gray':pixelFormat,sw,sh);pixelLayout(outputPixelFormat,dw,dh);return gray16StateBytes(sw,sh,dw,dh,arithmetic);}if(isWideRgb(pixelFormat)&&!isPackedRgb(outputPixelFormat)&&!lowColorFormats.includes(outputPixelFormat as 'rgb8')&&!monochromeOutputFormats.includes(outputPixelFormat as 'monow'))return wideRgbStateBytes(pixelFormat,sw,sh,dw,dh,outputPixelFormat,arithmetic);if((pixelFormat==='gray16be'||pixelFormat==='ya16be')&&!isPackedRgb(outputPixelFormat)&&!lowColorFormats.includes(outputPixelFormat as 'rgb8')&&!monochromeOutputFormats.includes(outputPixelFormat as 'monow')){if(!canResizeGray16(pixelFormat,outputPixelFormat))throw new PixelResizeError('Unsupported gray16 target');pixelLayout(pixelFormat,sw,sh);pixelLayout(outputPixelFormat,dw,dh);return gray16StateBytes(sw,sh,dw,dh,arithmetic);}
 if(!['aarch64','scalar','x86_64'].includes(arithmetic))throw new PixelResizeError('Invalid pixel arithmetic profile');
 if(sw===dw&&sh===dh&&pixelFormat===outputPixelFormat&&(lowColorFormats.includes(outputPixelFormat as 'rgb8')||isPackedRgb(outputPixelFormat))){pixelLayout(videoStoragePixelFormat(pixelFormat),sw,sh);return 0;}
 if(!monochromeOutputFormats.includes(outputPixelFormat as 'monow')&&sw===dw&&sh===dh&&pixelLayout(videoStoragePixelFormat(pixelFormat),sw,sh).pixelFormat!==pixelLayout(outputPixelFormat,dw,dh).pixelFormat)return pixelConversionStateBytes(pixelFormat,outputPixelFormat,sw,sh,arithmetic);
 return resizePlan(pixelFormat,sw,sh,dw,dh,outputPixelFormat,arithmetic).bytes;
}
/** Fixed-default bicubic 8-bit resize with owned tight output and shared row workspace. */
export function resizeVideoFrame(frame:VideoFrameData,width:number,height:number,options:PixelResizeOptions):VideoFrameData{
 if(involvesPackedYuv422(videoStoragePixelFormat(frame.pixelFormat),options.outputPixelFormat??frame.pixelFormat)){try{return convertPackedYuv422Frame(frame,width,height,options.outputPixelFormat??frame.pixelFormat,options);}catch(error){if(error instanceof PackedYuvConversionError)throw new PixelResizeError(error.message);throw error;}}
 validateScalerColors(frame,options.outputPixelFormat??frame.pixelFormat,width,height);
 if(needsMonoColorMapping(frame,options.outputPixelFormat??frame.pixelFormat))return resizeMappedMonochrome(frame,width,height,{...options,outputPixelFormat:options.outputPixelFormat??frame.pixelFormat});
 if(canResizeWideRgb(frame.pixelFormat,options.outputPixelFormat??frame.pixelFormat))return resizeWideRgb(frame,width,height,options);
 if(canResizeGray16(frame.pixelFormat,options.outputPixelFormat??frame.pixelFormat))return resizeGray16(frame,width,height,options);
 if(isWideRgb(frame.pixelFormat)&&!isPackedRgb(options.outputPixelFormat??frame.pixelFormat)&&!lowColorFormats.includes((options.outputPixelFormat??frame.pixelFormat) as 'rgb8')&&!monochromeOutputFormats.includes((options.outputPixelFormat??frame.pixelFormat) as 'monow'))return resizeWideRgb(frame,width,height,options);
 if((frame.pixelFormat==='gray16be'||frame.pixelFormat==='ya16be')&&!isPackedRgb(options.outputPixelFormat??frame.pixelFormat)&&!lowColorFormats.includes((options.outputPixelFormat??frame.pixelFormat) as 'rgb8')&&!monochromeOutputFormats.includes((options.outputPixelFormat??frame.pixelFormat) as 'monow'))return resizeGray16(frame,width,height,options);
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 if(options.arithmetic!==undefined&&!['aarch64','scalar','x86_64'].includes(options.arithmetic))throw new PixelResizeError('Invalid pixel arithmetic profile');
 const outputFormat=options.outputPixelFormat??videoStoragePixelFormat(frame.pixelFormat),sourceMetadata=sourceRangeMetadata(frame.metadata,frame.pixelFormat),numericFrame=sourceMetadata===frame.metadata?frame:{...frame,metadata:sourceMetadata};
 if(frame.width===width&&frame.height===height&&frame.pixelFormat===outputFormat&&(lowColorFormats.includes(outputFormat as 'rgb8')||isPackedRgb(outputFormat)))return convertVideoFrame(frame,outputFormat,options);
 if(!monochromeOutputFormats.includes(outputFormat as 'monow')&&frame.width===width&&frame.height===height&&pixelLayout(videoStoragePixelFormat(frame.pixelFormat),width,height).pixelFormat!==pixelLayout(outputFormat,width,height).pixelFormat)return convertVideoFrame(frame,outputFormat,options);
 const plan=resizePlan(frame.pixelFormat,frame.width,frame.height,width,height,outputFormat,options.arithmetic),{input,output}=plan;
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||input.bytes>maxFrameBytes||output.bytes>maxFrameBytes)throw new PixelResizeError('Resize frame exceeds allocation limit');
 if(frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length)throw new PixelResizeError('Invalid resize plane count');
 let resident=0n;
 for(const [index,p]of input.planes.entries()){
  const plane=frame.planes[index],stride=frame.linesizes[index];
  if(!(plane instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<p.rowBytes||stride!>2147483647||plane.length<stride!*(p.height-1)+p.rowBytes)throw new PixelResizeError('Invalid resize plane stride or storage');
  resident+=BigInt(plane.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new PixelResizeError('Resize input plane storage exceeds frame allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new PixelResizeError('Invalid resize timestamp time base');
 const stateBytes=plan.bytes,maxStateBytes=options.maxStateBytes??maxFrameBytes;
 if(!Number.isSafeInteger(maxStateBytes)||maxStateBytes<0||stateBytes>maxStateBytes)throw new PixelResizeError('Resize state exceeds allocation limit');
 const axes=new Map<string,ChromaAxis|null>();
 for(const [key,axis]of plan.axes)axes.set(key,bicubicAxis(axis.src,axis.dst,axis.one,maxStateBytes,signal,options.arithmetic==='scalar'?1:undefined));
 const getAxis=(one:number,src:number,dst:number)=>{const axis=axes.get(axisKey(one,src,dst));if(axis===undefined)throw new PixelResizeError('Missing resize axis');return axis;};
 validatePixelDitherState(options.ditherState,output.width);
 const data=plan.packed?renderPackedRgb(numericFrame,output,getAxis,signal,options.arithmetic,undefined,options.filterThreads):plan.low?renderLowColor({...numericFrame,pixelFormat:input.pixelFormat},output,getAxis,options.ditherState,signal,options.arithmetic??'aarch64'):plan.mono?renderMonochromeOutput(numericFrame,output,getAxis,signal,options.arithmetic??'aarch64'):plan.inverse?renderInverseResize(numericFrame,input,output,plan.inverse,getAxis,options.arithmetic??'aarch64',signal):plan.rgb?renderRgbResize(numericFrame,output,getAxis,signal):renderComponentResize(numericFrame,output,plan.samples,plan.rowWidth,getAxis,signal);
 const metadata=convertedColorMetadata(sourceMetadata,isRgbResizeFormat(input.pixelFormat,true)||isWideRgb(input.pixelFormat),isRgbResizeFormat(output.pixelFormat)||plan.low||plan.packed,['gray','ya8','gray16be','ya16be','monow','monob'].includes(output.pixelFormat),width!==frame.width||height!==frame.height||input.pixelFormat!==output.pixelFormat);if(metadata.sampleAspectRatio!==undefined&&(width!==frame.width||height!==frame.height))metadata.sampleAspectRatio=scaleSampleAspectRatio(metadata.sampleAspectRatio as Rational,frame.width,frame.height,width,height);
 return {width,height,pixelFormat:output.pixelFormat,planes:output.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:output.planes.map(p=>p.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata};
}

export interface PixelResizeCheckpointLimits {readonly maxStateBytes:number;readonly maxCheckpointBytes?:number;readonly signal?:AbortSignal;readonly expectedFrames?:bigint}
export interface PixelResizeContext {
 (frame:VideoFrameData,width:number,height:number,options:PixelResizeOptions):VideoFrameData;
 readonly frames:bigint;
 checkpoint(options:PixelResizeCheckpointLimits):Uint8Array;
 restore(bytes:Uint8Array,expected:PixelDitherConfiguration,options:PixelResizeCheckpointLimits):void;
 dispose():void;
}
/** One sequential scaler instance. Snapshots expose only initialized dither state;
 * geometry/profile changes reset normal contexts, while the first restored call
 * must match the saved configuration. Failed contexts must be discarded. */
export function createPixelResizeContext():PixelResizeContext{
 let state:PixelDitherState|undefined,signature='',used=false,restored=false,busy=false,failed=false,disposed=false;
 const active=()=>{if(disposed||failed||busy)throw new PixelResizeError('Resize context is disposed, failed or busy');};
 const execute=(frame:VideoFrameData,width:number,height:number,options:PixelResizeOptions):VideoFrameData=>{
  active();options.signal?.throwIfAborted();const target=options.outputPixelFormat??videoStoragePixelFormat(frame.pixelFormat),low=lowColorFormats.includes(target as 'rgb8')&&(target!==frame.pixelFormat||width!==frame.width||height!==frame.height);
  let key='';if(low){const numeric={...frame,pixelFormat:videoStoragePixelFormat(frame.pixelFormat),metadata:sourceRangeMetadata(frame.metadata,frame.pixelFormat)};key=JSON.stringify(pixelDitherConfiguration(numeric,{width,height,pixelFormat:target},options.arithmetic??'aarch64'));}
  if(restored&&key!==signature)throw new PixelResizeError('Restored resize context configuration mismatch');
  busy=true;try{
   if(low){if(key!==signature){const required=pixelResizeStateBytes(frame.pixelFormat,frame.width,frame.height,width,height,target,options.arithmetic),available=options.maxStateBytes??options.maxFrameBytes;if(!Number.isSafeInteger(available)||available<required)throw new PixelResizeError('Resize context exceeds state budget');if(state)disposePixelDitherState(state);state=createPixelDitherState(width,{maxStateBytes:available});signature=key;}
    const result=resizeVideoFrame(frame,width,height,{...options,ditherState:state!});used=true;restored=false;return result;
   }
   const result=resizeVideoFrame(frame,width,height,options);used=true;return result;
  }catch(error){failed=true;throw error;}finally{busy=false;}
 };
 return Object.freeze(Object.defineProperties(execute,{
  frames:{get(){active();return state?pixelDitherStateFrames(state):0n;}},
  checkpoint:{value(options:PixelResizeCheckpointLimits){active();if(!state)throw new PixelResizeError('Resize context has no initialized dither state');busy=true;try{return serializePixelDitherState(state,options);}finally{busy=false;}}},
  restore:{value(bytes:Uint8Array,expected:PixelDitherConfiguration,options:PixelResizeCheckpointLimits){active();if(used||state)throw new PixelResizeError('Only a fresh resize context can restore');busy=true;try{const wanted=Object.freeze({...expected}),key=JSON.stringify(pixelDitherConfiguration({pixelFormat:wanted.sourcePixelFormat,width:wanted.sourceWidth,height:wanted.sourceHeight,metadata:{colorRange:wanted.colorRange,colorSpace:wanted.colorSpace,colorPrimaries:wanted.colorPrimaries,colorTransfer:wanted.colorTransfer}},{width:wanted.width,height:wanted.height,pixelFormat:wanted.pixelFormat},wanted.arithmetic)),accepted=restorePixelDitherState(bytes,wanted,options);state=accepted;signature=key;restored=true;}finally{busy=false;}}},
  dispose:{value(){if(busy)throw new PixelResizeError('Resize context is busy');if(state)disposePixelDitherState(state);state=undefined;disposed=true;}},
 })) as PixelResizeContext;
}
