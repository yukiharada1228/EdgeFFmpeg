// SPDX-License-Identifier: LGPL-2.1-or-later
// Routes TTA input (tta_probe or -f tta) and TTA output (-f tta or .tta) to the dedicated TTA backends. See NOTICE-TTA.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {hasTtaId3v2,openTta,probeTta} from '@edge-ffmpeg/containers';
import {executeTtaDecode} from './tta-decode.js';
import {executeTtaCopy,executeTtaEncode,targetsMatroska,targetsTta} from './tta-encode.js';
import {ttaExecutionError} from './tta-frames.js';
const codecOption=(name:string)=>/^-(c|codec)(?::(?:a(?::0)?|0))?$/.test(name)||name==='-acodec';
async function head(source:ReadHandle,signal:AbortSignal,maxReadBytes:number):Promise<Uint8Array>{
 const length=Number(source.size<22n?source.size:22n),out=new Uint8Array(length);let at=0;
 while(at<length){signal.throwIfAborted();const requested=Math.min(length-at,maxReadBytes),chunk=await source.readAt(BigInt(at),requested,signal);signal.throwIfAborted();if(!(chunk instanceof Uint8Array)||!chunk.length||chunk.length>requested)throw new ExecutionError('invalid-data','Invalid TTA probe read');out.set(chunk,at);at+=chunk.length;}
 return out;
}
/** `bitBufferBits` is the reference build's PutBitContext width (64 for the linux-x64 profile). A failed tta_probe still selects the demuxer by the .tta extension (AVPROBE_SCORE_EXTENSION), as for a TTA1
 * header with format 0 or 3. Returns null when neither the input nor the output is TTA. `accepted` is the source handle already opened by
 * the dispatcher's probes for an undeclared input, reused rather than reopened. */
export async function routeTta(command:ParsedCommand,context:BackendContext,accepted?:ReadHandle,bitBufferBits:32|64=32):Promise<readonly string[]|null>{
 if(command.inputs.length!==1||command.outputs.length!==1)return null;
 const input=command.inputs[0]!,output=command.outputs[0]!,declared=input.options.filter(option=>option.name==='-f').at(-1)?.value;
 if(!input.url.startsWith('/')||input.url==='/')return null;
 const signal=context.signal,maxReadBytes=Math.max(1,Math.min(65536,context.budget.maxBufferBytes));
 let handle=accepted,tta=false;
 if(declared==='tta'){tta=true;signal.throwIfAborted();handle??=await context.filesystem.openRead(input.url);}
 else if(declared===undefined&&handle){const bytes=await head(handle,signal,maxReadBytes);tta=probeTta(bytes)||/\.tta$/i.test(input.url)&&(hasTtaId3v2(bytes)||bytes.length>=4&&bytes[0]===0x54&&bytes[1]===0x54&&bytes[2]===0x41&&bytes[3]===0x31);}
 if(tta){
  const source:ReadHandle=Object.freeze({size:handle!.size,readAt:handle!.readAt.bind(handle)});
  let info;
  try{info=(await openTta(source,{maxReadBytes,maxTableBytes:context.budget.maxResidentBytes,signal})).info;}catch(error){throw ttaExecutionError(error);}
  const codec=output.options.filter(option=>codecOption(option.name)).at(-1)?.value;
  if(codec==='copy')return executeTtaCopy(command,context,source,info);
  if(targetsTta(output))return executeTtaEncode(command,context,source,info,bitBufferBits);
  if(targetsMatroska(output))throw new ExecutionError('unsupported-command','TTA output into Matroska is not supported (no Matroska muxer)');
  return executeTtaDecode(command,context,source,info);
 }
 if(targetsTta(output))return executeTtaEncode(command,context,handle,undefined,bitBufferBits);
 return null;
}
