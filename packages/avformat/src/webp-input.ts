// SPDX-License-Identifier: LGPL-2.1-or-later
// WebP input routing, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the webp_pipe demuxer of
// libavformat/img2dec.c (declared with -f webp_pipe, or chosen by av_probe_input_format for an undeclared input whose
// head webp_probe claims with AVPROBE_SCORE_MAX - 1) and the webp_anim demuxer of libavformat/webp_anim_dec.c, whose
// probe (a first VP8X chunk with the animation flag, AVPROBE_SCORE_MAX) wins for animated files and which is refused
// here. The pictures decode through libavcodec/webp.c (@edge-ffmpeg/avcodec decodeWebp) on the image2 input pipeline.
// See ../NOTICE-WEBP-PIPE.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {BmpOptions} from '@edge-ffmpeg/avcodec';
import {webpAnimProbeScore,webpProbeScore} from '@edge-ffmpeg/avcodec';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {createImage2InputBackend} from './image2-input.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const ANIMATED='Animated WebP input (the webp_anim demuxer and decoder) is not implemented; still WebP pictures decode through webp_pipe';
export interface WebpInputOptions {
  readonly arithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;readonly bmpRleLineAlignment:NonNullable<BmpOptions['rleLineAlignment']>;
  /** An input the dispatcher already opened (the generic magic probe); otherwise only .webp names are opened and probed. */
  readonly accepted?:ReadHandle;
}

/**
 * One WebP input: -f webp_pipe, -f webp_anim (refused), or an undeclared input whose first bytes the webp probes claim.
 * Returns null for every other command.
 */
export async function routeWebpInput(command:ParsedCommand,context:BackendContext,options:WebpInputOptions):Promise<readonly string[]|null>{
  if(command.inputs.length!==1)return null;
  const input=command.inputs[0]!,format=input.options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
  if(format==='webp_anim')unsupported(ANIMATED);
  if(format==='webp_pipe')return run(command,context,options,undefined);
  if(format!==undefined||!input.url.startsWith('/')||input.url==='/')return null;
  // Other names are probed later from the dispatcher's accepted reader, so no route opens an input twice.
  if(!options.accepted&&!/\.webp$/i.test(input.url))return null;
  context.signal.throwIfAborted();
  let source:ReadHandle;
  if(options.accepted)source=options.accepted;
  else{
    let opened:ReadHandle;
    try{opened=await context.filesystem.openRead(input.url);}catch{return null;}
    const probeRead=opened.probeRead?.bind(opened);source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
  }
  const head=source.size>=12n?await source.readAt(0n,Number(source.size<32n?source.size:32n),context.signal):new Uint8Array(0);
  if(webpAnimProbeScore(head))unsupported(ANIMATED);
  if(!webpProbeScore(head))return null;
  return run(command,context,options,source);
}

async function run(command:ParsedCommand,context:BackendContext,options:WebpInputOptions,accepted:ReadHandle|undefined):Promise<readonly string[]>{
  if(command.outputs.length!==1)unsupported('webp_pipe input is implemented for one output only');
  const output=command.outputs[0]!;
  if(!output.url.startsWith('/')||output.url==='/')unsupported('webp_pipe input requires an absolute virtual output path');
  const {arithmetic,numericProfile,bmpRleLineAlignment}=options;
  return createImage2InputBackend({arithmetic,numericProfile,bmpRleLineAlignment,webpPipe:accepted?{accepted}:{}}).execute(command,context);
}
