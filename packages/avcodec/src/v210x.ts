// SPDX-License-Identifier: LGPL-2.1-or-later
// v210x decoding adapted from pinned libavcodec/v210x.c (decoder only).
// See NOTICE-V210 for upstream provenance and the scoped subset.
import {highDepthPixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket,VideoFrameData} from '@edge-ffmpeg/avutil';
import {V210Error,packedBudget,packedWordReader,planarFrame} from './v210.js';
import type {PackedVideoCodecOptions} from './v210.js';
/** decode_init(): v210x refuses odd widths with EINVAL. */
export function v210xDecoderInitError(width:number):string|null{return width&1?'v210x needs even width':null;}
export interface V210xDecodeOptions extends PackedVideoCodecOptions {readonly width:number;readonly height:number;readonly onWarning?:(message:string)=>void}
/**
 * Big-endian words carry three 10-bit samples at bits 22, 12 and 2; they are
 * stored left-justified (& 0xFFC0) in yuv422p16le. Lines are contiguous: the
 * sample phase continues across line ends exactly as the C pointer walk.
 */
export function decodeV210x(packet:MediaPacket,options:V210xDecodeOptions):VideoFrameData{
 const {width,height}=options,layout=highDepthPixelLayout('yuv422p16le',width,height);
 const initError=v210xDecoderInitError(width);if(initError)throw new V210Error(initError);
 packedBudget(layout.bytes,options,'v210x');
 if(!(packet.data instanceof Uint8Array)||packet.timeBase.num<=0n||packet.timeBase.den<=0n)throw new V210Error('Invalid v210x packet');
 const minimum=Math.trunc(width*height*8/3);
 if(packet.data.length<minimum)throw new V210Error('Packet too small');
 if(packet.data.length>minimum)options.onWarning?.('(Probably) padded data');
 const samples=new Uint16Array(layout.bytes/2),ydst=samples.subarray(0,width*height),udst=samples.subarray(ydst.length,ydst.length+width*height/2),vdst=samples.subarray(ydst.length+udst.length);
 const read=packedWordReader(packet.data,false,'v210x');
 let src=0,yi=0,ui=0,vi=0,yend=width,row=0;
 const next=()=>{const value=read(src);src+=4;return value;};
 // Tight planes: the C linesize adjustments are zero and only yend advances.
 const lineEnd=()=>{if(yi>=yend){yend=yi+width;if(++row>=height)return true;if((row&63)===0)options.signal?.throwIfAborted();}return false;};
 for(;;){
  let v=next();
  udst[ui++]=v>>>16&0xffc0;ydst[yi++]=v>>>6&0xffc0;vdst[vi++]=v<<4&0xffc0;
  v=next();ydst[yi++]=v>>>16&0xffc0;
  if(lineEnd())break;
  udst[ui++]=v>>>6&0xffc0;ydst[yi++]=v<<4&0xffc0;
  v=next();vdst[vi++]=v>>>16&0xffc0;ydst[yi++]=v>>>6&0xffc0;
  if(lineEnd())break;
  udst[ui++]=v<<4&0xffc0;
  v=next();ydst[yi++]=v>>>16&0xffc0;vdst[vi++]=v>>>6&0xffc0;ydst[yi++]=v<<4&0xffc0;
  if(lineEnd())break;
 }
 return planarFrame(samples,layout,packet);
}
