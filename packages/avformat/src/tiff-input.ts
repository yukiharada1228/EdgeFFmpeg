// SPDX-License-Identifier: LGPL-2.1-or-later
// TIFF input routing, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the tiff_pipe demuxer of
// libavformat/img2dec.c, declared with -f tiff_pipe or chosen by av_probe_input_format for an undeclared input whose
// head tiff_probe claims ("II*\0" or "MM\0*", AVPROBE_SCORE_EXTENSION + 1, above image2's AVPROBE_SCORE_EXTENSION for
// an opened .tif/.tiff file). The pictures decode through libavcodec/tiff.c (@edge-ffmpeg/avcodec createTiffDecoder)
// on the image2 input pipeline. See ../NOTICE-TIFF-PIPE.
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {BmpOptions} from '@edge-ffmpeg/avcodec';
import {tiffProbeScore} from '@edge-ffmpeg/avcodec';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {createImage2InputBackend} from './image2-input.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Leading bytes of the formats whose own routes probe them (PNG, RIFF, GIF, BMP, QOI, JPEG, netpbm, FLAC, ID3, Ogg, EBML, IVF, YUV4MPEG2). */
const OTHER_SIGNATURES:readonly (readonly number[])[]=[[0x89,0x50,0x4e,0x47],[0x52,0x49,0x46,0x46],[0x47,0x49,0x46,0x38],[0x42,0x4d],[0x71,0x6f,0x69,0x66],[0xff,0xd8],...[1,2,3,4,5,6,7].map(n=>[0x50,0x30+n]),[0x66,0x4c,0x61,0x43],[0x49,0x44,0x33],[0x4f,0x67,0x67,0x53],[0x1a,0x45,0xdf,0xa3],[0x44,0x4b,0x49,0x46],[0x59,0x55,0x56,0x34]];
export interface TiffInputOptions {
 readonly arithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;readonly bmpRleLineAlignment:NonNullable<BmpOptions['rleLineAlignment']>;
 /** An input the dispatcher already opened (the generic magic probe); otherwise only .tif/.tiff names are opened and probed. */
 readonly accepted?:ReadHandle;
}

/** One TIFF input: -f tiff_pipe, or an undeclared input whose first bytes tiff_probe claims. Returns null otherwise. */
export async function routeTiffInput(command:ParsedCommand,context:BackendContext,options:TiffInputOptions):Promise<readonly string[]|null>{
 if(command.inputs.length!==1)return null;
 const input=command.inputs[0]!,format=input.options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
 if(format==='tiff_pipe')return run(command,context,options,undefined);
 if(format!==undefined||!input.url.startsWith('/')||input.url==='/')return null;
 // Other names are probed later from the dispatcher's accepted reader, so no route opens an input twice.
 if(!options.accepted&&!/\.tiff?$/i.test(input.url))return null;
 context.signal.throwIfAborted();
 let source:ReadHandle;
 if(options.accepted)source=options.accepted;
 else{
  let opened:ReadHandle;
  try{opened=await context.filesystem.openRead(input.url);}catch{return null;}
  const probeRead=opened.probeRead?.bind(opened);source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
 }
 const head=source.size>=4n?await source.readAt(0n,4,context.signal):new Uint8Array(0);
 if(!tiffProbeScore(head)){
  // Native opens a .tif/.tiff name whose content no probe claims as image2 (AVPROBE_SCORE_EXTENSION) with the tiff
  // decoder; which other demuxer probe might outrank that for arbitrary bytes is not modelled. Content with another
  // known signature goes on to its own route.
  if(options.accepted||OTHER_SIGNATURES.some(signature=>signature.every((byte,index)=>head[index]===byte)))return null;
  return unsupported('A .tif/.tiff input whose content tiff_probe does not claim (Native would try image2 with the tiff decoder or another demuxer) is not implemented; declare -f image2 to decode it with the tiff decoder');
 }
 return run(command,context,options,source);
}

async function run(command:ParsedCommand,context:BackendContext,options:TiffInputOptions,accepted:ReadHandle|undefined):Promise<readonly string[]>{
 if(command.outputs.length!==1)unsupported('tiff_pipe input is implemented for one output only');
 const output=command.outputs[0]!;
 if(!output.url.startsWith('/')||output.url==='/')unsupported('tiff_pipe input requires an absolute virtual output path');
 const {arithmetic,numericProfile,bmpRleLineAlignment}=options;
 return createImage2InputBackend({arithmetic,numericProfile,bmpRleLineAlignment,tiffPipe:accepted?{accepted}:{}}).execute(command,context);
}
