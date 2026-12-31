// SPDX-License-Identifier: LGPL-2.1-or-later
// Option scope of the PNM family image2pipe/*_pipe backend. See ../NOTICE-NETPBM.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {parseVideoFrameRate} from '@edge-ffmpeg/avutil';
import {parseFrameLimit} from '@edge-ffmpeg/cli';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {PnmCodec} from '@edge-ffmpeg/avcodec';
import {parseNativeFloatOption} from './native-float-option.js';
import {parseVideoOutputPixelFormat} from './video-output/pixel-format.js';
import {resolveVideoOutputOptions} from './video-output/option-order.js';
import {videoOptionMatches} from './video-output/stream-option.js';
import {executePnmDecode} from './pnm-decode.js';
import type {PnmOutputCodec} from './pnm-decode.js';
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Decoders/demuxers this backend serves; P1/P4 inputs keep the PBM backend. */
export const pnmFamilyCodecs:readonly Exclude<PnmCodec,'pbm'>[]=Object.freeze(['pgm','ppm','pgmyuv','pam']);
export const pnmPipeFormats:Readonly<Record<string,Exclude<PnmCodec,'pbm'>>>=Object.freeze({pgm_pipe:'pgm',ppm_pipe:'ppm',pgmyuv_pipe:'pgmyuv',pam_pipe:'pam'});
const codecOption=(name:string)=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(name);
const outputCodecs:readonly PnmOutputCodec[]=['rawvideo','pbm','pgm','ppm','pgmyuv','pam'];
const outputFormats=['rawvideo','image2pipe','framecrc','framemd5'] as const;
/** The PNM codec a command's input selects (declared *_pipe, or image2pipe with -c:v), or null. */
export function declaredPnmCodec(options:readonly {name:string;value:string|null}[]):Exclude<PnmCodec,'pbm'>|null{
 const format=options.filter(option=>option.name==='-f').at(-1)?.value??null,codec=options.filter(option=>codecOption(option.name)).at(-1)?.value??null;
 if(format!==null&&Object.hasOwn(pnmPipeFormats,format))return pnmPipeFormats[format]!;
 if(format==='image2pipe'&&codec!==null&&(pnmFamilyCodecs as readonly string[]).includes(codec))return codec as Exclude<PnmCodec,'pbm'>;
 return null;
}
/** Declared or probed finite PNM family decoding with bounded transactional output. */
export function createPnmBackend(arithmetic:PixelArithmetic='aarch64',numericProfile:ExpressionNumericProfile=arithmetic==='x86_64'?'linux-x64':'darwin-arm64'):ExecutionBackend{return {async execute(command,context){
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('PNM stream requires one input and one output');
 const input=command.inputs[0]!,output=command.outputs[0]!;
 for(const file of [input,output])if(!file.url.startsWith('/')||file.url==='/'||/[\\\0]/.test(file.url)||file.url.split('/').some(part=>part==='.'||part==='..'))unsupported('PNM requires absolute virtual paths');
 if(input.url.replace(/\/{2,}/g,'/')===output.url.replace(/\/{2,}/g,'/'))unsupported('PNM input and output paths must differ');
 let overwrite=false,noOverwrite=false,exitOnError=false,maxErrorRate=Math.fround(2/3);
 for(const option of command.global){
  if(option.name==='-max_error_rate')maxErrorRate=parseNativeFloatOption(option.value??'',option.name,numericProfile);
  else if(option.name==='-xerror'||option.name==='-noxerror')exitOnError=option.name==='-xerror';
  else if(option.name==='-y')overwrite=true;else if(option.name==='-n')noOverwrite=true;
  else if(option.name!=='-hide_banner')unsupported('Unsupported PNM global option: '+option.name);
 }
 let inputFormat:string|null=null,inputCodec:string|null=null,rate:Rational={num:25n,den:1n};
 for(const option of input.options){
  if(option.name==='-f')inputFormat=option.value;
  else if(codecOption(option.name))inputCodec=option.value;
  else if(option.name==='-framerate'){try{rate=parseVideoFrameRate(option.value??'',numericProfile);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:234});}}
  else if(option.name!=='-bitexact'&&!(option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??'')))unsupported('Unsupported PNM input option: '+option.name);
 }
 let codec:Exclude<PnmCodec,'pbm'>;
 if(inputFormat==='image2pipe'&&inputCodec!==null&&(pnmFamilyCodecs as readonly string[]).includes(inputCodec))codec=inputCodec as Exclude<PnmCodec,'pbm'>;
 else if(inputFormat!==null&&Object.hasOwn(pnmPipeFormats,inputFormat)&&(inputCodec===null||inputCodec===pnmPipeFormats[inputFormat]))codec=pnmPipeFormats[inputFormat]!;
 else return unsupported('PNM requires declared pgm/ppm/pgmyuv/pam image2pipe or *_pipe input; decoder overrides are not connected');
 let format:string|null=null,outputCodec:string|null=null,pixel:string|null=null,maxFrames:bigint|null=null,bitexact=false,maps=0;
 for(const option of resolveVideoOutputOptions(output.options)){
  if(option.name==='-f')format=option.value;
  else if(codecOption(option.name)){if(option.name==='-vcodec'||videoOptionMatches(option.name))outputCodec=option.value??'';}
  else if(option.name==='-pix_fmt')pixel=option.value;
  else if(['-frames','-frames:v','-frames:v:0','-frames:0','-vframes'].includes(option.name)){try{maxFrames=parseFrameLimit(option.value??'');}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error));}}
  else if(option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))bitexact=true;
  else if(option.name==='-map'){if(++maps>1||!['0','0:0','0:v','0:v:0'].includes(option.value??''))unsupported('Unsupported PNM map');}
  else if(!['-an','-sn','-dn'].includes(option.name))unsupported('Unsupported PNM output option: '+option.name);
 }
 if(!(outputFormats as readonly string[]).includes(format??''))unsupported('PNM output requires explicit rawvideo, image2pipe, framecrc or framemd5 format');
 outputCodec??=format==='image2pipe'?'mjpeg':'rawvideo';
 if(!(outputCodecs as readonly string[]).includes(outputCodec))unsupported('Unsupported PNM output codec: '+outputCodec);
 const request=parseVideoOutputPixelFormat(pixel);
 if(request.disableAutoConvert)unsupported('PNM output with automatic conversion disabled (-pix_fmt +) is not connected');
 const reserve=(format==='framecrc'||format==='framemd5'?1024:0)+65536,available=context.budget.maxResidentBytes-reserve,maxFrameBytes=Math.min(context.budget.maxBufferBytes,Math.floor(available/6)),maxPacketBytes=maxFrameBytes;
 if(maxPacketBytes<64)throw new ExecutionError('resource-budget','PNM packet/header payload exceeds budget');
 return executePnmDecode(context,{codec,input:input.url,output:output.url,format:format as typeof outputFormats[number],outputCodec:outputCodec as PnmOutputCodec,pixelFormat:request.pixelFormat,rate,maxFrames,maxFrameBytes,maxPacketBytes,bitexact,overwrite,noOverwrite,exitOnError,maxErrorRate,arithmetic});
}};}
