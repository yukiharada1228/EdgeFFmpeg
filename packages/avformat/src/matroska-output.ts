// SPDX-License-Identifier: LGPL-2.1-or-later
// Matroska output routes of the scoped pinned FFmpeg 9.0.2 libavformat/matroskaenc.c: rawvideo encoding, H.264 stream copy
// from MP4 and FLAC stream copy. Stream parameters follow fftools/ffmpeg_mux_init.c and the native demuxers; see
// packages/containers/NOTICE-MATROSKA.
import {ExecutionError} from '@edge-ffmpeg/core';
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import {createMatroskaClock,muxMatroska} from '@edge-ffmpeg/containers';
import type {MatroskaTrack} from '@edge-ffmpeg/containers';
import {webmOutputFormat} from './webm-output.js';

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** Whole-output residency of muxMatroska: a quarter of the resident budget (growth doubles its buffer). */
export function matroskaOutputBytes(maxResidentBytes:number):number{return Math.max(1024,Math.floor(maxResidentBytes/4));}
/**
 * -f matroska, or no -f and a .mkv path (av_guess_format). .mka selects the separate matroska audio muxer. The routes
 * asking here (rawvideo, concat) have no WebM codec, so a webm output is refused.
 */
export function matroskaOutputFormat(format:string|null|undefined,url:string):boolean{
 if(webmOutputFormat(format,url))unsupported('WebM output of this route is not implemented (WebM is written by stream copy of VP8/VP9/Opus/Vorbis from Ogg and Matroska/WebM inputs and from WebVTT/SRT/ASS subtitles)');
 return format==='matroska'||(format===null||format===undefined)&&/\.mkv$/i.test(url);
}
/** One output that resolves to the matroska muxer (a webm output is not one: see webmOutputRequested). */
export function matroskaOutputRequested(command:{readonly outputs:readonly {readonly url:string;readonly options:readonly {readonly name:string;readonly value:string|null}[]}[]}):boolean{
 const output=command.outputs[0];if(command.outputs.length!==1||!output)return false;
 const format=output.options.filter(option=>option.name==='-f').at(-1)?.value??null;
 return !webmOutputFormat(format,output.url)&&matroskaOutputFormat(format,output.url);
}
/** The route-independent refusal for an undeclared input, before the input is opened and probed. */
export function preflightMatroskaOutput(command:{readonly outputs:readonly {readonly options:readonly {readonly name:string;readonly value:string|null}[]}[]}):void{
 requireMatroskaBitexact(command.outputs[0]?.options.some(option=>option.name==='-bitexact'||option.name==='-fflags'&&['bitexact','+bitexact'].includes(option.value??''))??false);
}
export function requireMatroskaBitexact(bitexact:boolean,webm=false):void{
 if(!bitexact)unsupported(webm?'WebM output requires -bitexact or -fflags +bitexact: native TrackUID values are random otherwise':'Matroska output requires -bitexact or -fflags +bitexact: native SegmentUID and TrackUID values are random otherwise');
}

/**
 * Raw video encodings the reference muxes natively as V_UNCOMPRESSED: avcodec_pix_fmt_to_codec_tag values present in
 * ff_codec_bmp_tags, with the color range and space the pinned filter graph assigns to the encoder (observed
 * "gray(pc, progressive)", "rgba(pc, gbr/unknown/unknown, progressive)"). Other formats (rgb24, yuv444p, ...) fail
 * natively with "Raw RGB is not supported Natively in Matroska".
 */
const RAW_VIDEO:Readonly<Record<string,{readonly tag:string;readonly range?:number;readonly matrix?:number}>>={
 yuv420p:{tag:'I420'},yuv422p:{tag:'Y42B'},gray:{tag:'Y800',range:2},nv12:{tag:'NV12'},nv21:{tag:'NV21'},rgba:{tag:'RGBA',range:2,matrix:0}
};
export function assertMatroskaRawVideo(pixelFormat:string):void{
 if(!Object.hasOwn(RAW_VIDEO,pixelFormat))unsupported(`Matroska rawvideo output supports ${Object.keys(RAW_VIDEO).join(', ')}; native refuses or stores ${pixelFormat} differently`);
}
/** The V_UNCOMPRESSED track of an encoded rawvideo stream (frameRate null writes no DefaultDuration). */
export function matroskaRawVideoTrack(options:{readonly pixelFormat:string;readonly width:number;readonly height:number;readonly frameRate:Rational|null}):MatroskaTrack{
 const entry=RAW_VIDEO[options.pixelFormat];if(!entry)return unsupported(`Matroska rawvideo output does not support ${options.pixelFormat}`);
 return {type:'video',codecId:'V_UNCOMPRESSED',codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:options.frameRate?{num:options.frameRate.den,den:options.frameRate.num}:null,
  video:{width:options.width,height:options.height,fieldOrder:'progressive',colourSpace:new TextEncoder().encode(entry.tag),colour:{...(entry.range===undefined?{}:{range:entry.range}),...(entry.matrix===undefined?{}:{matrix:entry.matrix})}},tags:[['encoder','Lavc rawvideo']]};
}
export async function muxMatroskaRawVideo(destination:WriteHandle,packets:AsyncIterable<MediaPacket>,options:{readonly pixelFormat:string;readonly width:number;readonly height:number;readonly frameRate:Rational;readonly maxResidentBytes:number;readonly maxWriteBytes:number;readonly signal:AbortSignal}):Promise<void>{
 const entry=RAW_VIDEO[options.pixelFormat];
 if(!entry){const error=new ExecutionError('unsupported-command',`Matroska rawvideo output does not support ${options.pixelFormat}`);await destination.abort(error);throw error;}
 const colourSpace=new TextEncoder().encode(entry.tag),clock=createMatroskaClock(1);
 const track:MatroskaTrack={type:'video',codecId:'V_UNCOMPRESSED',codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:{num:options.frameRate.den,den:options.frameRate.num},
  video:{width:options.width,height:options.height,fieldOrder:'progressive',colourSpace,colour:{...(entry.range===undefined?{}:{range:entry.range}),...(entry.matrix===undefined?{}:{matrix:entry.matrix})}},tags:[['encoder','Lavc rawvideo']]};
 async function* timed(){for await(const packet of packets)yield clock.packet(0,{pts:packet.pts,dts:packet.dts,duration:packet.duration,timeBase:packet.timeBase,keyframe:(packet.flags&1)!==0,data:packet.data},'video',false);}
 await muxMatroska(destination,[track],timed(),{globalTags:[],maxOutputBytes:matroskaOutputBytes(options.maxResidentBytes),maxWriteBytes:options.maxWriteBytes,signal:options.signal});
}
