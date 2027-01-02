// SPDX-License-Identifier: LGPL-2.1-or-later
// image2 output for the declared rawvideo backends: av_guess_format/av_guess_codec selection of the image2
// muxer and its encoder (libavformat/format.c, img2.c), the VideoMuxData AVOptions of img2enc.c, the
// fftools/ffmpeg_mux_init.c of_open overwrite check for AVFMT_NOFILE image2 outputs, and img2enc.c
// write_packet: one file per packet, opened, written and closed in turn. See ../NOTICE-IMAGE2.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,VirtualFileSystem,WriteHandle,WriteOptions} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {image2CodecForPath,image2FileName,image2MaxPatternWidth,image2NextNumber,image2NumberTest,image2PatternWidth,image2SelectedByPath,image2ShadowedExtensions} from '@edge-ffmpeg/containers';
import {parseAvOptionInt} from './video-codec-options.js';
import {assertOutputPolicy} from './output-policy.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const formatOf=(file:ParsedCommand['outputs'][number])=>file.options.filter(option=>option.name==='-f').at(-1)?.value;
/** -f image2, or a path av_guess_format maps to image2 without -f. */
export function isImage2Output(file:ParsedCommand['outputs'][number]):boolean{const declared=formatOf(file);return declared==='image2'||declared===undefined&&image2SelectedByPath(file.url);}
const codecName=(name:string)=>name==='-vcodec'||/^-(c|codec)(?::v(?::0)?|:0)?$/.test(name);
/** Encoders this port writes into image2 files, all present in the pinned reference build. */
export const image2Encoders:readonly string[]=Object.freeze(['bmp','mjpeg','pam','pbm','pgm','pgmyuv','ppm','qoi','tiff','targa','sgi','sunrast','pcx','dpx']);
/** img2enc.c muxoptions. */
const muxerOptions=new Set(['-update','-start_number','-strftime','-frame_pts','-atomic_writing','-protocol_opts']);
export interface Image2Request {
 readonly url:string;readonly codec:string;readonly update:boolean;readonly framePts:boolean;readonly startNumber:number;
 /** An invalid muxer AVOption value: native fails in avformat_write_header, after the overwrite check and before any file. */
 readonly failure?:ExecutionError;
}
const invalidBoolean=(name:string,text:string)=>new ExecutionError('invalid-arguments',`Unable to parse "${name}" option value "${text}" as boolean`,{exitCode:234});
/** av_tolower: ASCII only. */
const asciiLowerCode=(code:number)=>code>=65&&code<=90?code+32:code;
/** av_strncasecmp (or strncmp without folding) == 0: at most length characters, stopping at a common end (NUL compares as 0). */
function prefixEqual(a:string,b:string,length:number,fold:boolean):boolean{
 const code=(text:string,at:number)=>at<text.length?fold?asciiLowerCode(text.charCodeAt(at)):text.charCodeAt(at):0;
 for(let at=0;at<length;at++){
  const left=code(a,at),right=code(b,at);
  if(left!==right)return false;
  if(left===0)return true;
 }
 return true;
}
/**
 * av_match_name (libavutil/avstring.c) literally: each comma-separated entry is compared over
 * FFMAX(entry length, name length) characters of the remaining list, so a name containing commas can match
 * across entries ("y,yes" matches "true,y,yes,..."), plus the "ALL" wildcard and '-' negation.
 */
export function avMatchName(name:string,names:string):boolean{
 let at=0;
 while(at<names.length){
  const negate=names[at]==='-';
  let end=names.indexOf(',',at);if(end<0)end=names.length;
  at+=negate?1:0;
  const length=Math.max(end-at,name.length),entry=names.slice(at);
  if(prefixEqual(name,entry,length,true)||prefixEqual('ALL',entry,Math.max(3,end-at),false))return !negate;
  at=end+(end<names.length?1:0);
 }
 return false;
}
/** set_string_bool for a [0, 1] AV_OPT_TYPE_BOOL. */
export function parseBoolean(name:string,text:string):boolean{
 let value:number;
 if(text==='auto')value=-1;
 else if(avMatchName(text,'true,y,yes,enable,enabled,on'))value=1;
 else if(avMatchName(text,'false,n,no,disable,disabled,off'))value=0;
 else{const scanned=/^[ \t\n\v\f\r]*([+-]?\d+)$/.exec(text);if(text==='')value=0;else if(!scanned)throw invalidBoolean(name,text);else value=Number(scanned[1]);}
 if(value<0||value>1)throw invalidBoolean(name,text);
 return value===1;
}
/**
 * Selects the image2 output of a one-input, one-output command and rewrites it to the image2pipe form the
 * rawvideo and QOI backends encode for; the attached session turns their packets into one file each.
 */
export function prepareImage2Output(command:ParsedCommand,profile:ExpressionNumericProfile,options:{readonly decodedJpegInput?:boolean}={}):{readonly command:ParsedCommand;readonly request:Image2Request}|null{
 // A `.avif` name without -f is the avif muxer (movenc.c), listed before image2: refused, not written as image2.
 for(const file of command.outputs){
  const dot=file.url.lastIndexOf('.'),extension=dot<0?'':file.url.slice(dot+1).replace(/[A-Z]/g,letter=>letter.toLowerCase());
  if(formatOf(file)===undefined&&image2ShadowedExtensions.includes(extension)&&!image2SelectedByPath(file.url))unsupported(`The ${extension} muxer (chosen for a .${extension} output name without -f) is not implemented; use -f image2 to write an image file under that name`);
 }
 if(!command.outputs.some(isImage2Output))return null;
 if(command.outputs.length!==1||command.inputs.length!==1)unsupported('image2 output currently requires one input and one output');
 if(command.global.some(option=>['-filter_complex','-lavfi'].includes(option.name)))unsupported('image2 output from -filter_complex graphs is not implemented');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 if(!options.decodedJpegInput&&input.options.filter(option=>option.name==='-f').at(-1)?.value!=='rawvideo')unsupported('image2 output is implemented for declared rawvideo input (-f rawvideo) and decoded JPEG input only');
 let codec:string|null=null,update=false,framePts=false,startNumber=1,failure:ExecutionError|undefined;const retained:Option[]=[];
 const record=(parse:()=>void)=>{try{parse();}catch(error){if(!(error instanceof ExecutionError))throw error;failure??=error;}};
 for(const option of output.options){
  if(codecName(option.name)){codec=option.value??'';continue;}
  if(muxerOptions.has(option.name)){
   const text=option.value??'';
   if(option.name==='-protocol_opts')unsupported('image2 -protocol_opts is not implemented');
   if(option.name==='-update')record(()=>{update=parseBoolean('update',text);});
   else if(option.name==='-frame_pts')record(()=>{framePts=parseBoolean('frame_pts',text);});
   else if(option.name==='-start_number')record(()=>{startNumber=parseAvOptionInt(text,{default:1,max:2147483647,min:0,none:0,all:-1},0,2147483647,profile,'start_number');});
   else{let enabled=false;record(()=>{enabled=parseBoolean(option.name.slice(1),text);});if(enabled)unsupported(option.name==='-strftime'?'image2 -strftime file names are not implemented':'image2 -atomic_writing is not implemented');}
   continue;
  }
  retained.push(option.name==='-f'?{name:'-f',value:'image2pipe'}:{...option});
 }
 // av_guess_codec: the image2 tag of the file name, else the muxer's mjpeg default.
 codec??=image2CodecForPath(output.url)??'mjpeg';
 if(codec==='copy')unsupported('image2 stream copy is not implemented');
 if(codec==='rawvideo')unsupported('image2 rawvideo output (including split_planes for .y) is not implemented');
 if(codec==='png')unsupported(`image2 output with the png encoder is not implemented (the pinned reference build has no png encoder); implemented: ${image2Encoders.join(', ')}`);
 if(!image2Encoders.includes(codec))unsupported(`image2 output with the ${codec} encoder is not implemented; implemented: ${image2Encoders.join(', ')}`);
 if(image2PatternWidth(output.url)>image2MaxPatternWidth)unsupported(`image2 sequence pattern widths above ${image2MaxPatternWidth} are not implemented`);
 if(!retained.some(option=>option.name==='-f'))retained.push({name:'-f',value:'image2pipe'});
 retained.push({name:'-c:v',value:codec});
 const request:Image2Request=Object.freeze({url:output.url,codec,update,framePts,startNumber,...(failure?{failure}:{})});
 return Object.freeze({command:{global:command.global,inputs:command.inputs,outputs:[{url:output.url,options:retained}]},request});
}
interface Session {readonly request:Image2Request;claimed:boolean}
const sessions=new WeakMap<VirtualFileSystem['openWrite'],Session>();
/** Context whose filesystem refuses the image2 URL unless a backend claimed the sequence; other paths pass through. */
export function attachImage2Output(context:BackendContext,request:Image2Request):BackendContext{
 const filesystem=context.filesystem,session:Session={request,claimed:false};
 const openWrite=(path:string,options?:WriteOptions):Promise<WriteHandle>=>{
  if(path===request.url&&!session.claimed)return Promise.reject(new ExecutionError('unsupported-command','image2 output is not implemented for this input or execution path'));
  return filesystem.openWrite(path,options);
 };
 sessions.set(openWrite,session);
 return {...context,filesystem:Object.freeze({...filesystem,openWrite})};
}
/** The image2 session of this output, claimed by the backend that writes it. */
export function claimImage2Output(context:BackendContext,url:string):Image2Request|null{
 const session=sessions.get(context.filesystem.openWrite);if(!session||session.request.url!==url)return null;
 session.claimed=true;return session.request;
}
/** A failure after some images were written: native leaves them in place. */
export class Image2SequenceFailure extends ExecutionError {
 constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[],cause?:unknown){super(code,message,{exitCode});if(cause!==undefined)this.cause=cause;}
}
export interface Image2Sequence {
 /** Writes one encoded image to its own file (pts in the stream time base, for -frame_pts). */
 write(data:Uint8Array,pts:bigint):Promise<void>;
 /** Published file names, first publication order, without repeats (-update rewrites one name). */
 readonly outputs:readonly string[];
 /** Rethrows a failure raised after publication with the images written so far. */
 published(error:unknown):never;
}
/**
 * of_open's overwrite check for image2 (only a URL without a numbered pattern is checked, as one file) and
 * write_header's muxer option failure, then a writer that publishes every packet as its own file.
 */
export async function openImage2Sequence(context:BackendContext,request:Image2Request,policy:{readonly overwrite:boolean;readonly noOverwrite:boolean}):Promise<Image2Sequence>{
 if(!image2NumberTest(request.url))await assertOutputPolicy(context,request.url,policy.overwrite,policy.noOverwrite);
 if(request.failure)throw request.failure;
 const outputs:string[]=[],seen=new Set<string>(),filesystem=context.filesystem,chunk=context.budget.maxBufferBytes;let number=request.startNumber;
 const published:(error:unknown)=>never=error=>{
  if(error instanceof Image2SequenceFailure||outputs.length===0)throw error;
  const code=error instanceof ExecutionError?error.code:'execution-failed',exitCode=error instanceof ExecutionError?error.exitCode:1;
  throw new Image2SequenceFailure(code,error instanceof Error?error.message:String(error),exitCode,[...outputs],error);
 };
 return Object.freeze({
  outputs,published,
  async write(data:Uint8Array,pts:bigint){
   context.signal.throwIfAborted();
   const name=image2FileName(request.url,request,number,pts);
   if(!name.ok)return published(new ExecutionError('invalid-arguments',name.message,{exitCode:234}));
   const target=name.name;
   if(name.warning){
    context.reportDiagnostic?.({code:'image2-warning',message:`The specified filename '${request.url}' does not contain an image sequence pattern or a pattern is invalid.`});
    context.reportDiagnostic?.({code:'image2-warning',message:'Use a pattern such as %03d for an image sequence or use the -update option (with -frames:v 1 if needed) to write a single image.'});
   }
   // io_open with AVIO_FLAG_WRITE truncates: every image file is written regardless of -n.
   let handle:WriteHandle|null=null;
   const record=()=>{if(!seen.has(target)){seen.add(target);outputs.push(target);}};
   try{
    handle=await filesystem.openWrite(target,{overwrite:true});
    for(let at=0;at<data.length;at+=chunk){context.signal.throwIfAborted();await handle.write(data.subarray(at,at+chunk));}
    context.signal.throwIfAborted();await handle.commit();
   }catch(error){
    // A commit that reports publication (storage adapters mark it) leaves the file in place; anything else is aborted.
    if(typeof error==='object'&&error!==null&&'published' in error&&error.published===true)record();
    else if(handle)try{await handle.abort(error);}catch{/* the write error is reported */}
    published(error);
   }
   record();
   number=image2NextNumber(number);
  }
 });
}
