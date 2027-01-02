// SPDX-License-Identifier: LGPL-2.1-or-later
// Targa, SGI, Sun Raster, PCX and DPX input routing, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the sgi_pipe, sunrast_pipe, pcx_pipe and dpx_pipe demuxers of
// libavformat/img2dec.c, declared with -f or chosen by av_probe_input_format for an undeclared input whose head
// sgi_probe, sunrast_probe, pcx_probe or dpx_probe claims in the first PROBE_BUF_MIN bytes (AVPROBE_SCORE_EXTENSION + 1,
// above image2's AVPROBE_SCORE_EXTENSION for an opened file with an image extension), and the image2 demuxer for an
// opened .tga file (targa has no probe) or a .pcx file whose pcx_probe score drops to AVPROBE_SCORE_EXTENSION / 4
// (img_read_header then takes the codec from the first image pipe probe that claims the head). The pictures decode
// through targa.c, sgidec.c, sunrast.c, pcx.c and dpx.c on the image2 input pipeline. See ../NOTICE-IMAGE-PIPES.
import type {BackendContext,ReadHandle} from '@edge-ffmpeg/core';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {BmpOptions} from '@edge-ffmpeg/avcodec';
import {tiffProbeScore} from '@edge-ffmpeg/avcodec';
import {image2CodecForPath,imagePipeProbeScore,pcxProbeScore} from '@edge-ffmpeg/containers';
import type {ImagePipeCodec} from '@edge-ffmpeg/containers';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {createImage2InputBackend} from './image2-input.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
// demuxer_list order (dpx_pipe first); their magics never overlap.
const PIPES:readonly ImagePipeCodec[]=['dpx','pcx','sgi','sunrast'];
/** PROBE_BUF_MIN: the first probe reads 2048 bytes (dpx_probe needs 0x304 + 8 of them; the others at most 128). */
const PROBE_BYTES=2048n;
/** Leading bytes of the formats whose own routes probe them (PNG, RIFF, GIF, BMP, QOI, JPEG, netpbm, FLAC, ID3, Ogg, EBML, IVF, YUV4MPEG2, TIFF). */
const OTHER_SIGNATURES:readonly (readonly number[])[]=[[0x89,0x50,0x4e,0x47],[0x52,0x49,0x46,0x46],[0x47,0x49,0x46,0x38],[0x42,0x4d],[0x71,0x6f,0x69,0x66],[0xff,0xd8],...[1,2,3,4,5,6,7].map(n=>[0x50,0x30+n]),[0x66,0x4c,0x61,0x43],[0x49,0x44,0x33],[0x4f,0x67,0x67,0x53],[0x1a,0x45,0xdf,0xa3],[0x44,0x4b,0x49,0x46],[0x59,0x55,0x56,0x34],[0x49,0x49,0x2a,0x00],[0x4d,0x4d,0x00,0x2a]];
const rb16=(b:Uint8Array,at:number)=>((b[at]??0)<<8)|(b[at+1]??0);
/** gem_probe (img2dec.c), the one other image pipe probe a plausible Targa header can satisfy. */
function gemProbeScore(b:Uint8Array):number{
 if(!(rb16(b,0)>=1&&rb16(b,0)<=3&&rb16(b,2)>=8&&rb16(b,2)<=779&&rb16(b,4)>0&&rb16(b,4)<=32&&rb16(b,6)>0&&rb16(b,6)<=8&&rb16(b,8)&&rb16(b,10)&&rb16(b,12)&&rb16(b,14)))return 0;
 const tag=String.fromCharCode(...b.subarray(16,20));
 return ['STTT','TIMG','XIMG'].includes(tag)?51:12;
}
/** A header targa.c decodes: colormap type 0/1, image type 1/2/3 (9/10/11 with RLE), 8/15/16/24/32 bits per pixel. */
const plausibleTarga=(b:Uint8Array)=>b.length>=18&&b[1]!<=1&&[1,2,3].includes(b[2]!&~8)&&[8,15,16,24,32].includes(b[16]!);
export interface ImageCodecInputOptions {
 readonly arithmetic:PixelArithmetic;readonly numericProfile:ExpressionNumericProfile;readonly bmpRleLineAlignment:NonNullable<BmpOptions['rleLineAlignment']>;
 /** An input the dispatcher already opened (the generic magic probe); otherwise only image names are opened and probed. */
 readonly accepted?:ReadHandle;
}
const NAMED:readonly string[]=['targa','sgi','sunrast','pcx','dpx'];

/**
 * One Targa/SGI/Sun Raster/PCX/DPX input: -f sgi_pipe/sunrast_pipe/pcx_pipe/dpx_pipe, or an undeclared input whose head one of the
 * pipe probes claims, or an undeclared .tga (or low-scoring .pcx) file read by the image2 demuxer. Returns null otherwise.
 */
export async function routeImageCodecInput(command:ParsedCommand,context:BackendContext,options:ImageCodecInputOptions):Promise<readonly string[]|null>{
 if(command.inputs.length!==1)return null;
 const input=command.inputs[0]!,format=input.options.filter(option=>option.name==='-f').at(-1)?.value??undefined;
 const declared=PIPES.find(codec=>format===`${codec}_pipe`);
 if(declared)return runPipe(command,context,options,declared,undefined);
 if(format!==undefined||!input.url.startsWith('/')||input.url==='/')return null;
 const named=image2CodecForPath(input.url);
 // Other names are probed later from the dispatcher's accepted reader, so no route opens an input twice.
 if(!options.accepted&&(named===null||!NAMED.includes(named)))return null;
 context.signal.throwIfAborted();
 let source:ReadHandle;
 if(options.accepted)source=options.accepted;
 else{
  let opened:ReadHandle;
  try{opened=await context.filesystem.openRead(input.url);}catch{return null;}
  const probeRead=opened.probeRead?.bind(opened);source=Object.freeze({size:opened.size,readAt:opened.readAt.bind(opened),...(probeRead?{probeRead}:{})});
 }
 // The first probe buffer: 2048 bytes, or the whole input when it is shorter.
 const head=await probeHead(source,context.budget.maxBufferBytes,context.signal);
 for(const codec of PIPES)if(imagePipeProbeScore(codec,head)>50)return runPipe(command,context,options,codec,source);
 if(options.accepted)return null;
 if(OTHER_SIGNATURES.some(signature=>signature.every((byte,index)=>head[index]===byte))||tiffProbeScore(head.subarray(0,4)))return null;
 const image2=(codec:string)=>{
  // img_read_probe gives AVPROBE_SCORE_EXTENSION to the opened file; image2 reads it whole as one packet.
  const rewritten={...command,inputs:[{...input,options:[{name:'-f',value:'image2'},{name:'-pattern_type',value:'none'},...(input.options.some(option=>/^-((c|codec)(:v(:0)?|:0)?|vcodec)$/.test(option.name))?[]:[{name:'-c:v',value:codec}]),...input.options]}]};
  const {arithmetic,numericProfile,bmpRleLineAlignment}=options,fs=context.filesystem;
  return createImage2InputBackend({arithmetic,numericProfile,bmpRleLineAlignment}).execute(rewritten,{...context,filesystem:{...fs,openRead:url=>url===input.url?Promise.resolve(source):fs.openRead(url)}});
 };
 // pcx_probe's AVPROBE_SCORE_EXTENSION / 4 (a reserved header byte set) loses to image2, whose own head probe then picks
 // pcx (the earlier image pipe probes cannot claim a head starting with 0x0a).
 if(pcxProbeScore(head)>0)return image2('pcx');
 if(named==='targa'){
  if(!plausibleTarga(head))return unsupported('A .tga input whose header targa.c would not decode as an image (Native would probe it with the other demuxers and image pipe probes) is not implemented; declare -f image2 to decode it with the targa decoder');
  if(gemProbeScore(head)>0)return unsupported('A .tga input whose header gem_probe also claims (Native would decode it with the gem decoder) is not implemented');
  return image2('targa');
 }
 return unsupported(`A .${input.url.slice(input.url.lastIndexOf('.')+1)} input whose content ${named}_probe does not claim (Native would try image2 with the ${named} decoder or another demuxer) is not implemented; declare -f image2 to decode it with the ${named} decoder`);
}

async function runPipe(command:ParsedCommand,context:BackendContext,options:ImageCodecInputOptions,codec:ImagePipeCodec,accepted:ReadHandle|undefined):Promise<readonly string[]>{
 if(command.outputs.length!==1)unsupported(`${codec}_pipe input is implemented for one output only`);
 const output=command.outputs[0]!;
 if(!output.url.startsWith('/')||output.url==='/')unsupported(`${codec}_pipe input requires an absolute virtual output path`);
 const {arithmetic,numericProfile,bmpRleLineAlignment}=options;
 return createImage2InputBackend({arithmetic,numericProfile,bmpRleLineAlignment,imagePipe:accepted?{codec,accepted}:{codec}}).execute(command,context);
}
/** The pipe demuxer (dpx_pipe, sgi_pipe, sunrast_pipe, pcx_pipe) whose probe claims an opened input above image2's score, or null. */
export async function probeImageCodecPipe(source:ReadHandle,signal:AbortSignal,maxReadBytes=Number(PROBE_BYTES)):Promise<ImagePipeCodec|null>{
 const head=await probeHead(source,maxReadBytes,signal);
 return PIPES.find(codec=>imagePipeProbeScore(codec,head)>50)??null;
}
/** The first PROBE_BUF_MIN bytes (or the whole shorter input), read in chunks of at most maxReadBytes. */
async function probeHead(source:ReadHandle,maxReadBytes:number,signal:AbortSignal):Promise<Uint8Array>{
 const length=Number(source.size<PROBE_BYTES?source.size:PROBE_BYTES),head=new Uint8Array(Math.max(length,0));
 for(let filled=0;filled<length;){
  signal.throwIfAborted();
  const part=await source.readAt(BigInt(filled),Math.min(Math.max(1,maxReadBytes),length-filled),signal);
  if(!(part instanceof Uint8Array)||!part.length||part.length>length-filled)throw new ExecutionError('invalid-data','Invalid image probe read');
  head.set(part,filled);filled+=part.length;
 }
 return head;
}
