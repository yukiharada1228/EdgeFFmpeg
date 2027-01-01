// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared core of the detection filters adapted from pinned FFmpeg libavfilter/vf_blackdetect.c, vf_freezedetect.c,
// vf_scdet.c and scene_sad.c: option values, the scene SAD, plane geometry and the pass-through activation.
// See ../NOTICE-BLACKDETECT, ../NOTICE-FREEZEDETECT and ../NOTICE-SCDET.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import {scanTrimOptions,trimOptionValue} from './trim-options.js';
import {nativeBoolOption,nativeOptionError,optionRefusal,unknownOption} from './video-ops/native-option-values.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './video-ops/descriptor.js';
/** AV_LOG_INFO: the only level these filters print at the CLI's default verbosity. */
export const AV_LOG_INFO=32;
export type DetectOptionKind='double'|'bool'|'duration';
/** One AVOption row: name, the field it writes (aliases share one), type, range and default. */
export interface DetectOption {readonly name:string;readonly field:string;readonly kind:DetectOptionKind;readonly min:number;readonly max:number;readonly defaultValue:number}
const generic=['threads','thread_type','extra_hw_frames'];
const applying=(filter:string,name:string,reason:string)=>`Error applying option '${name}' to filter '${filter}': ${reason}`;
/** AV_OPT_TYPE_DOUBLE through set_string_number: av_expr_parse_and_eval with default/max/min/none/all (NaN is EINVAL),
 * then write_number's range check (ERANGE, status 222). */
function doubleValue(filter:string,option:DetectOption,text:string):number{
 const constants={default:option.defaultValue,max:option.max,min:option.min,none:0,all:-1};let value:number;
 try{value=compileExpression(text,{numericProfile:'linux-x64',constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}
 catch{throw nativeOptionError(`Unable to parse "${option.name}" option value "${text}": `+applying(filter,option.name,'Invalid argument'),234);}
 if(Number.isNaN(value))throw nativeOptionError(`Unable to parse "${option.name}" option value "${text}": `+applying(filter,option.name,'Invalid argument'),234);
 if(value<option.min||value>option.max)throw nativeOptionError(applying(filter,option.name,'Result too large'),222);
 return value;
}
const durationFailures=(filter:string,text:string)=>({duration:(name:string)=>nativeOptionError(`Unable to parse "${name}" option value "${text}" as duration: `+applying(filter,name,'Invalid argument'),234),
 emptyInteger:(name:string)=>nativeOptionError(applying(filter,name,'Invalid argument'),234),nonLiteral:(name:string)=>nativeOptionError(applying(filter,name,'Invalid argument'),234),
 inexact:(name:string)=>nativeOptionError(applying(filter,name,'Invalid argument'),234),range:(name:string)=>nativeOptionError(applying(filter,name,'Result too large'),222)});
/**
 * ff_filter_opt_parse for a detection filter: positional values follow the AVOption order without the aliases that share
 * the previous option's offset, then key=value pairs with last-wins overrides; each value is applied as it is read, so the
 * first failing option wins. enable= fails with AVERROR_PATCHWELCOME (none of these filters supports timelines) after
 * every option is applied; quoting and the generic threads/thread_type/extra_hw_frames options are refused.
 */
export function parseDetectOptions(filter:string,args:string|null,table:readonly DetectOption[]):Readonly<Record<string,number|bigint|boolean>>{
 const values:Record<string,number|bigint|boolean>={};
 for(const option of table)values[option.field]??=option.kind==='bool'?option.defaultValue!==0:option.kind==='duration'?BigInt(option.defaultValue):option.defaultValue;
 if(args===null)return Object.freeze(values);
 if(/['\\]/.test(args))throw optionRefusal(`Quoted or escaped ${filter} options are not implemented`);
 const shorthand=table.filter((option,index)=>index===0||table[index-1]!.field!==option.field).map(option=>option.name);
 let enable=false;
 for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>nativeOptionError(`No option name near '${rest}'`,234)})){
  if(name==='enable'){enable=true;continue;}
  const option=table.find(candidate=>candidate.name===name);
  if(!option){if(generic.includes(name))throw optionRefusal(`${filter} generic option ${name} is not implemented`);throw unknownOption(filter,name);}
  if(option.kind==='double')values[option.field]=doubleValue(filter,option,value);
  else if(option.kind==='bool'){try{values[option.field]=nativeBoolOption(filter,name,value);}catch{throw nativeOptionError(`Unable to parse "${name}" option value "${value}" as boolean: `+applying(filter,name,'Invalid argument'),234);}}
  else values[option.field]=trimOptionValue(name,'duration',value,BigInt(option.min),durationFailures(filter,value));
 }
 if(enable)throw nativeOptionError(`Timeline ('enable' option) not supported with filter '${filter}'`,176);
 return Object.freeze(values);
}
/** The pass-through output clock: config_props is the default, so the output link keeps the input time base and rate. */
export function detectClock(filter:string,input:VideoRateClock):VideoRateClock{
 if(!(input.timeBase.num>0n&&input.timeBase.den>0n))throw optionRefusal(`${filter} on a link with an invalid time base is not implemented`);
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/** ff_scene_sad_c: the uint64 sum of absolute byte differences over width bytes of height rows. */
export function sceneSad(a:Uint8Array,aStride:number,b:Uint8Array,bStride:number,width:number,height:number):number{
 let sum=0;
 for(let y=0;y<height;y++){const ra=y*aStride,rb=y*bStride;for(let x=0;x<width;x++){const d=a[ra+x]!-b[rb+x]!;sum+=d<0?-d:d;}}
 return sum;
}
/** log2_chroma_h of the eight-bit formats with frame storage (pixdesc). */
const chromaShift:Readonly<Record<string,number>>={yuv420p:1,nv12:1,nv21:1,yuva420p:1};
/**
 * config_input's plane geometry: width[plane] = av_image_get_linesize(format, w, plane) (bytes at depth 8, 0 for a plane
 * the format does not have) and height[plane] = h >> log2_chroma_h for planes 1 and 2 (rounded down), h otherwise.
 */
export function sadGeometry(format:string,width:number,height:number):{readonly widths:readonly number[];readonly heights:readonly number[]}{
 const layout=pixelLayout(format,width,height),shift=chromaShift[layout.pixelFormat]??0;
 const widths=[0,1,2,3].map(plane=>layout.planes[plane]?.rowBytes??0),heights=[0,1,2,3].map(plane=>plane===1||plane===2?height>>shift:height);
 return Object.freeze({widths:Object.freeze(widths),heights:Object.freeze(heights)});
}
/** Validates a frame against its layout and the allocation bound; returns it. */
export function checkedDetectFrame(filter:string,frame:VideoFrameData,maxFrameBytes:number|undefined,formats:readonly string[]):VideoFrameData{
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!formats.includes(layout.pixelFormat))throw new VideoFilterParseError(`${filter} pixel format ${frame.pixelFormat} is not implemented`,1,'unsupported-filter');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error(`Invalid ${filter} plane count`);
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index];if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(data.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error(`Invalid ${filter} plane stride or storage`);resident+=BigInt(data.length);}
 if(maxFrameBytes!==undefined&&(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||resident>BigInt(maxFrameBytes)))throw new Error(`${filter} input plane storage exceeds allocation limit`);
 return frame;
}
/** What the filter does with one consumed frame: pass it on (with metadata set in av_dict_set order) or drop it. */
export interface DetectDecision {readonly pass:boolean;readonly metadata:Readonly<Record<string,string>>|null}
export interface DetectFilter<F> {
 /** One consumed frame, owned by the filter: it keeps it (as a reference frame) or hands it to release. */
 frame(held:BufferedFrame<F>):DetectDecision;
 held():Iterable<BufferedFrame<F>>;
 /** uninit's log work, run once when the instance is disposed. */
 uninit?():void;
}
/**
 * The activate of a metadata-only filter (vf_freezedetect.c and vf_scdet.c activate, vf_blackdetect.c under the default
 * activate): consume one frame and pass it on, or drop it and keep consuming; once no frame is queued the input status
 * passes through with the link's current pts (the status timestamp, else the last consumed frame's).
 */
export function createDetectConverter<F>(name:string,outputClock:VideoRateClock,options:VideoRateConverterOptions<F>,scalarBytes:number,build:(release:(frame:BufferedFrame<F>)=>void)=>DetectFilter<F>):VideoRateConverter<F>{
 if(!options.video)throw new Error(`${name} converter needs the pixel data of pushed frames`);
 let filter:DetectFilter<F>|undefined,uninitDone=false;
 const converter:BufferedRateConverter<F>=createBufferedRateConverter<F>(name,options,scalarBytes,release=>{
  const built=build(release);filter=built;let status:number|null=null,current:bigint|null=null;
  return {
   held:()=>built.held(),
   step(input,wanted):VideoRateActivation<F>{
    if(status===null)for(let held=input.take();held;held=input.take()){
     if(held.pts!==NOPTS)current=held.pts;
     const decision=built.frame(held);
     if(decision.pass)return {kind:'frame',output:{frame:held.frame,pts:held.pts,duration:null,...(decision.metadata?{metadata:decision.metadata}:{})}};
    }
    if(status===null){const acknowledged=input.acknowledge();if(acknowledged){status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;}}
    if(status===null)return wanted?{kind:'request'}:{kind:'not-ready'};
    return {kind:'status',status,pts:current};
   }
  };
 });
 const uninit=()=>{if(uninitDone)return;uninitDone=true;filter?.uninit?.();};
 return {
  outputClock,
  get stateBytes(){return converter.stateBytes;},get retainedFrames(){return converter.retainedFrames;},ignoresInputErrors:true,
  activate:(port,wanted)=>converter.activate(port,wanted),push:(frame,pts)=>converter.push(frame,pts),end:statusPts=>converter.end(statusPts),
  dispose(){try{uninit();}finally{converter.dispose();}}
 };
}
