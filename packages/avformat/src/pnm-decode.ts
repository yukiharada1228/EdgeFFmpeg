// SPDX-License-Identifier: LGPL-2.1-or-later
// Decoded PNM family (pgm/ppm/pgmyuv/pam and P1/P4 frames inside them) to
// rawvideo, image2pipe, framecrc and framemd5 outputs. Decoder error policy
// follows fftools/ffmpeg_dec.c (max_error_rate, -xerror); timestamps follow
// the image2pipe demuxer clock and ffmpeg_enc.c CFR/VFR synchronisation.
// See ../NOTICE-NETPBM.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {PnmError,PnmUnsupportedError,PnmEncoderInputError,decodePnm,encodePnm,encodePbm,pnmPlaneLayout,pnmEncoderPixelFormats} from '@edge-ffmpeg/avcodec';
import type {PnmCodec} from '@edge-ffmpeg/avcodec';
import {openPnmStream,PnmStreamUnsupportedError,frameCrcChecksum,ffmpegReferenceMuxerSoftware,frameHashListing} from '@edge-ffmpeg/containers';
import {canConvertPixelFormat,convertVideoFrame,createPixelDitherState,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {chooseVideoPixelFormat} from '@edge-ffmpeg/avfilter';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';
import {createVideoEncoderSync} from './video-output/sync.js';
import {describeVideoOutput} from './video-output/yuv4mpeg-output.js';
import {fencePbmSource} from './pbm-source-fence.js';
import {claimGifOutput,gifDitheredFormats,gifEncoderPixelFormat,GifOutputWriter} from './gif-output.js';
export type PnmOutputCodec='rawvideo'|PnmCodec;
export interface PnmDecodeOptions {
 readonly codec:PnmCodec;readonly input:string;readonly output:string;
 readonly format:'rawvideo'|'image2pipe'|'framecrc'|'framemd5';readonly outputCodec:PnmOutputCodec;
 /** Explicit -pix_fmt (already resolved), or null for the decoded/negotiated format. */
 readonly pixelFormat:string|null;
 readonly rate:Rational;readonly maxFrames:bigint|null;readonly maxFrameBytes:number;readonly maxPacketBytes:number;
 readonly bitexact:boolean;readonly overwrite:boolean;readonly noOverwrite:boolean;readonly exitOnError:boolean;readonly maxErrorRate:number;
 readonly arithmetic:PixelArithmetic;
}
export class PnmDecodeFailure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]=[]){super(code,message,{exitCode});}}
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Byte-swap pairs swscale converts losslessly (IS_DIFFERENT_ENDIANESS unscaled bswap). */
const swapPairs:Readonly<Record<string,string>>={gray16le:'gray16be',gray16be:'gray16le',ya16le:'ya16be',ya16be:'ya16le',rgb48le:'rgb48be',rgb48be:'rgb48le',rgba64le:'rgba64be',rgba64be:'rgba64le',yuv420p16le:'yuv420p16be',yuv420p16be:'yuv420p16le'};
const swscaleFormat=(format:string)=>{try{pixelLayout(format,1,1);return true;}catch{return false;}};
/** The format the output stream carries: -pix_fmt, else pick_format over the encoder list, else the decoded format. */
export function pnmOutputPixelFormat(decoded:string,codec:PnmOutputCodec,requested:string|null):string{
 if(codec==='rawvideo')return requested??decoded;
 const list=pnmEncoderPixelFormats[codec];
 const target=requested??decoded;
 return list.includes(target)?target:chooseVideoPixelFormat(target,list);
}
/** Converts decoded frames to the output format: identity, lossless endian swaps, or this repository's swscale conversions. */
function converter(from:string,to:string,width:number,height:number,options:PnmDecodeOptions){
 if(from===to)return (frame:VideoFrameData)=>frame;
 if(swapPairs[from]===to)return (frame:VideoFrameData):VideoFrameData=>({...frame,pixelFormat:to,planes:frame.planes.map(plane=>{const out=new Uint8Array(plane.length);for(let i=0;i+1<plane.length;i+=2){out[i]=plane[i+1]!;out[i+1]=plane[i]!;}return out;})});
 if(!swscaleFormat(from)||!swscaleFormat(to)||!canConvertPixelFormat(from,to))unsupported(`PNM pixel conversion from ${from} to ${to} is not implemented`);
 const stateBytes=pixelConversionStateBytes(from,to,width,height,options.arithmetic);
 if(stateBytes>options.maxFrameBytes||pixelLayout(to,width,height).bytes>options.maxFrameBytes)throw new ExecutionError('resource-budget','PNM pixel conversion exceeds budget');
 // One output scaler serves the stream: low-color error diffusion carries its rows from frame to frame.
 const ditherState=gifDitheredFormats.includes(to)?createPixelDitherState(width,{maxStateBytes:Math.max(stateBytes,1)}):undefined;
 return (frame:VideoFrameData)=>convertVideoFrame(frame,to,{maxFrameBytes:options.maxFrameBytes,maxStateBytes:stateBytes,arithmetic:options.arithmetic,...(ditherState?{ditherState}:{})});
}
/** av_image_copy_to_buffer(..., align 1): the rawvideo encoder payload. */
function tightBytes(frame:VideoFrameData):Uint8Array{
 const layout=pnmPlaneLayout(frame.pixelFormat,frame.width,frame.height),data=new Uint8Array(layout.reduce((sum,plane)=>sum+plane.rowBytes*plane.rows,0));let at=0;
 layout.forEach((plane,index)=>{const source=frame.planes[index]!,stride=frame.linesizes[index]!;for(let row=0;row<plane.rows;row++){data.set(source.subarray(row*stride,row*stride+plane.rowBytes),at);at+=plane.rowBytes;}});
 return data;
}
const lowColorFormats:readonly string[]=['rgb8','bgr8','rgb4_byte','bgr4_byte','pal8'];
/** av_image_copy_to_buffer by pixelLayout: the index (or gray) plane row by row, then a pal8 palette. */
function packedFrameBytes(frame:VideoFrameData):Uint8Array{
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),data=new Uint8Array(layout.bytes);
 layout.planes.forEach((plane,index)=>{const source=frame.planes[index]!,stride=frame.linesizes[index]!;for(let row=0;row<plane.height;row++)data.set(source.subarray(row*stride,row*stride+plane.rowBytes),plane.offset+row*plane.rowBytes);});
 return data;
}
export async function executePnmDecode(context:BackendContext,options:PnmDecodeOptions):Promise<readonly string[]>{
 const {signal}=context,opened=await context.filesystem.openRead(options.input),source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened)});
 if(source.size===0n)throw new ExecutionError('invalid-arguments','Output file does not contain any stream',{exitCode:234});
 const stream=openPnmStream(source,{codec:options.codec,frameRate:options.rate,maxPacketBytes:options.maxPacketBytes,maxReadBytes:context.budget.maxBufferBytes,signal}),iterator=stream[Symbol.asyncIterator]();
 const limits={maxFrameBytes:options.maxFrameBytes,maxPacketBytes:options.maxPacketBytes,signal};
 let decoded=0,errors=0,failedOnError=false;
 const decodeNext=async():Promise<VideoFrameData|null>=>{for(;;){
  signal.throwIfAborted();let next;
  try{next=await iterator.next();}catch(error){if(error instanceof PnmStreamUnsupportedError)unsupported(error.message);throw error;}
  if(next.done)return null;
  try{const frame=decodePnm(next.value,options.codec,limits);decoded++;return frame;}
  catch(error){signal.throwIfAborted();if(error instanceof PnmUnsupportedError)unsupported(error.message);if(!(error instanceof PnmError)||error.message.includes('budget'))throw error;errors++;context.reportDiagnostic?.({code:'decode-error',message:'Error submitting packet to decoder: Invalid data found when processing input'});if(options.exitOnError){failedOnError=true;return null;}}
 }};
 const timeBase={num:options.rate.den,den:options.rate.num},codecId=options.outputCodec,text=new TextEncoder();
 // GIF output (rewritten to rawvideo by prepareGifOutput): the gif muxer selects VSYNC_VFR.
 const gif=claimGifOutput(context,options.output);
 let gifWriter:GifOutputWriter|null=null;
 let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined,sync:ReturnType<typeof createVideoEncoderSync<Uint8Array>>|undefined;
 try{
  const first=await decodeNext();
  if(failedOnError)throw new PnmDecodeFailure('invalid-data','Error processing PNM packet in decoder',183);
  // Without a decoded frame the encoder opens from the stream parameters the
  // parser context accumulated (find_stream_info), as native does.
  const parameters=stream.parameters;
  if(!first&&parameters.pixelFormat===null)throw new PnmDecodeFailure('invalid-data','Cannot determine PNM format after EOF',Math.fround(errors/(decoded+errors||1))>options.maxErrorRate?69:183);
  if(!first&&(!parameters.width||!parameters.height))throw new PnmDecodeFailure('invalid-data','Invalid PNM filter dimensions',Math.fround(errors/(decoded+errors||1))>options.maxErrorRate?69:234);
  if(!first&&parameters.pixelFormat!.endsWith('f32le'))unsupported('PFM/PHM float map stream parameters are not implemented');
  const width=first?.width??parameters.width,height=first?.height??parameters.height,decodedFormat=first?.pixelFormat??parameters.pixelFormat!;
  const outputFormat=gif?gifEncoderPixelFormat(gif,decodedFormat):pnmOutputPixelFormat(decodedFormat,codecId,options.pixelFormat);
  if(codecId!=='rawvideo'&&!pnmEncoderPixelFormats[codecId].includes(outputFormat))unsupported(`The ${codecId} encoder cannot take ${outputFormat}`);
  const convert=first?converter(decodedFormat,outputFormat,width,height,options):(frame:VideoFrameData)=>frame;
  if(first&&codecId==='pgmyuv'&&outputFormat==='yuv420p'&&(width&1||height&1))throw new ExecutionError('invalid-arguments','pgmyuv needs even width and height',{exitCode:234});
  const encode=(frame:VideoFrameData):Uint8Array=>{
   const converted=convert(frame);
   // The low-color conversion targets (and the gif encoder's formats) are not PNM layouts: pack them by pixelLayout.
   if(gif||codecId==='rawvideo'&&lowColorFormats.includes(converted.pixelFormat))return packedFrameBytes(converted);
   if(codecId==='rawvideo')return tightBytes(converted);
   if(codecId==='pbm')return encodePbm(converted,limits).data;
   try{return encodePnm(converted,codecId,limits).data;}catch(error){if(error instanceof PnmEncoderInputError)throw new ExecutionError('invalid-arguments',error.message,{exitCode:234});throw error;}
  };
  const listing=options.format==='framemd5'?frameHashListing('md5'):null;
  sync=createVideoEncoderSync<Uint8Array>({mode:gif||options.format==='framecrc'||options.format==='framemd5'?'vfr':'vscfr',timeBase});
  if(gif){gifWriter=new GifOutputWriter(gif,{width,height,pixelFormat:outputFormat,sampleAspectRatio:{num:0n,den:1n}});gifWriter.assertBudget(context.budget,2*pnmPlaneLayout(decodedFormat,width,height).reduce((sum,plane)=>sum+plane.rowBytes*plane.rows,0)+2*gifWriter.frameBytes);}
  // pgmyuv headers set AVCOL_RANGE_MPEG on the decoder and parser contexts.
  describeVideoOutput(context,options.output,{width,height,pixelFormat:outputFormat,timeBase,sampleAspectRatio:{num:0n,den:1n},configured:first!==null,...(options.codec==='pgmyuv'?{colorRange:1}:{})});
  await assertOutputPolicy(context,options.output,options.overwrite,options.noOverwrite);
  group=await openOutputGroup(context.filesystem,[options.output],options.overwrite,signal);const writer=group.writers[0]!;
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=context.budget.maxBufferBytes){signal.throwIfAborted();await writer.write(data.subarray(at,at+context.budget.maxBufferBytes));signal.throwIfAborted();}};
  let headerWritten=false,count=0n,frameEnded=false;
  const header=async()=>{
   if(headerWritten)return;headerWritten=true;
   if(options.format!=='framecrc'&&options.format!=='framemd5')return;
   let lines=listing?listing.preamble:'';
   if(!options.bitexact)lines+='#software: '+ffmpegReferenceMuxerSoftware+'\n';
   lines+=`#tb 0: ${timeBase.num}/${timeBase.den}\n#media_type 0: video\n#codec_id 0: ${codecId}\n#dimensions 0: ${width}x${height}\n#sar 0: 0/1\n`;
   if(listing)lines+=listing.columns;
   await write(text.encode(lines));
  };
  const emit=async(runs:ReturnType<NonNullable<typeof sync>['push']>)=>{
   for(const run of runs)for(let i=0n;i<run.count;i++){
    if(frameEnded)return;await header();const data=run.payload,stamp=run.firstPts+i;
    if(options.format==='framecrc'||options.format==='framemd5'){
     let sum:string;if(listing){const row=listing.row();row.update(data,signal);sum=row.finish(1);}else sum='0x'+frameCrcChecksum(data,signal).toString(16).padStart(8,'0');
     const ts=String(stamp).padStart(10);await write(text.encode(`0, ${ts}, ${ts}, ${String(run.duration).padStart(8)}, ${String(data.length).padStart(8)}, ${sum}\n`));
    }else if(gifWriter)await write(gifWriter.push(data,stamp,run.duration,timeBase,options.rate,signal));
    else await write(data);
    count++;if(options.maxFrames!==null&&count>=options.maxFrames)frameEnded=true;
   }
  };
  if(options.maxFrames===0n)frameEnded=true;
  let frame=first;
  while(frame&&!frameEnded){
   if(frame.width!==width||frame.height!==height||frame.pixelFormat!==decodedFormat)unsupported('PNM streams that change dimensions or pixel format mid-stream are not implemented');
   const pts=frame.pts??{value:BigInt(decoded-1),timeBase};
   await emit(sync.push({payload:encode(frame),pts,duration:1n}));
   if(frameEnded)break;
   frame=await decodeNext();if(failedOnError)break;
  }
  if(!frameEnded)await emit(sync.finish());
  await header();
  if(gifWriter)await write(gifWriter.finish());
  const excessive=Math.fround(errors/(decoded+errors||1))>options.maxErrorRate,exit=failedOnError?183:excessive?69:0;
  await fencePbmSource(source,signal);await writer.commit();await group.commit();
  if(exit)throw new PnmDecodeFailure(failedOnError?'invalid-data':'decode-error-rate',failedOnError?'Error processing PNM packet in decoder':'PNM decode error rate exceeds maximum',exit,[options.output]);
  return [options.output];
 }catch(error){
  if(error instanceof PnmDecodeFailure&&error.publishedOutputs.length)throw error;if(error instanceof OutputGroupError)throw error;
  if(group)try{await group.abort(error);}catch(cleanup){throw new OutputGroupError('PNM decode cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }finally{try{sync?.dispose();}finally{await iterator.return?.();}}
}
