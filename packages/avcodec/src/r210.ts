// SPDX-License-Identifier: LGPL-2.1-or-later
// r210/r10k packing adapted from pinned libavcodec/r210dec.c and r210enc.c.
// AVRP and the codec-tag variants (r10x, DpxE little-endian R10k) are not
// ported. See NOTICE-R210 for upstream provenance and the scoped subset.
import {highDepthPixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {V210Error,checkPlanarFrame,packedBudget,packetTime,planarFrame} from './v210.js';
import type {PackedVideoCodecOptions} from './v210.js';
export type R210Codec='r210'|'r10k';
/** FFALIGN(width, r10k ? 1 : 64): r210 lines are padded to 64 pixels. */
export function r210AlignedWidth(codec:R210Codec,width:number):number{
 if(codec!=='r210'&&codec!=='r10k')throw new V210Error(`Unsupported RGB 10-bit codec: ${String(codec)}`);
 if(!Number.isSafeInteger(width)||width<1)throw new V210Error('Invalid RGB 10-bit width');
 return codec==='r10k'?width:Math.ceil(width/64)*64;
}
export function r210PacketBytes(codec:R210Codec,width:number,height:number):number{
 if(!Number.isSafeInteger(height)||height<1)throw new V210Error('Invalid RGB 10-bit height');
 return 4*r210AlignedWidth(codec,width)*height;
}
export interface R210DecodeOptions extends PackedVideoCodecOptions {readonly codec:R210Codec;readonly width:number;readonly height:number}
/** Big-endian words; r210 holds B,G,R at bits 0/10/20 and r10k at 2/12/22. Output is gbrp10le (G,B,R planes). */
export function decodeR210(packet:MediaPacket,options:R210DecodeOptions):VideoFrameData{
 const {codec,width,height}=options,aligned=r210AlignedWidth(codec,width),layout=highDepthPixelLayout('gbrp10le',width,height);
 packedBudget(layout.bytes,options,codec);
 if(!(packet.data instanceof Uint8Array)||packet.timeBase.num<=0n||packet.timeBase.den<=0n)throw new V210Error(`Invalid ${codec} packet`);
 if(packet.data.length<4*aligned*height)throw new V210Error('packet too small');
 const samples=new Uint16Array(layout.bytes/2),plane=width*height,view=new DataView(packet.data.buffer,packet.data.byteOffset,packet.data.byteLength),r210=codec==='r210';
 let src=0;
 for(let h=0;h<height;h++){
  if((h&63)===0)options.signal?.throwIfAborted();
  for(let w=0,index=h*width;w<width;w++,index++){
   const pixel=view.getUint32(src,false);src+=4;
   samples[index]=r210?pixel>>>10&0x3ff:pixel>>>12&0x3ff;
   samples[plane+index]=r210?pixel&0x3ff:pixel>>>2&0x3ff;
   samples[2*plane+index]=r210?pixel>>>20&0x3ff:pixel>>>22&0x3ff;
  }
  src+=4*(aligned-width);
 }
 return planarFrame(samples,layout,packet);
}
/** gbrp10le samples are shifted without masking, as the C encoder does: values
 * above 1023 spill into neighbouring fields modulo 2^32. Padding is zero. */
export function encodeR210(frame:VideoFrameData,codec:R210Codec,frameRate:Rational,options:PackedVideoCodecOptions):MediaPacket{
 if(frame.pixelFormat!=='gbrp10le')throw new V210Error(`${codec} encoder does not support pixel format ${frame.pixelFormat}`);
 const aligned=r210AlignedWidth(codec,frame.width),layout=highDepthPixelLayout('gbrp10le',frame.width,frame.height);
 checkPlanarFrame(frame,layout.planes,options,codec);
 const bytes=4*aligned*layout.height;packedBudget(bytes,options,codec);
 const {pts,timeBase}=packetTime(frame,frameRate),data=new Uint8Array(bytes),view=new DataView(data.buffer),[g,b,r]=frame.planes as [Uint8Array,Uint8Array,Uint8Array],r210=codec==='r210';
 let dst=0;
 for(let h=0;h<layout.height;h++){
  if((h&63)===0)options.signal?.throwIfAborted();
  let gi=h*frame.linesizes[0]!,bi=h*frame.linesizes[1]!,ri=h*frame.linesizes[2]!;
  for(let w=0;w<layout.width;w++,gi+=2,bi+=2,ri+=2){
   const red=r[ri]!|r[ri+1]!<<8,green=g[gi]!|g[gi+1]!<<8,blue=b[bi]!|b[bi+1]!<<8;
   view.setUint32(dst,(r210?red<<20|green<<10|blue:red<<22|green<<12|blue<<2)>>>0,false);dst+=4;
  }
  dst+=4*(aligned-layout.width);
 }
 return {streamIndex:0,data,pts,dts:pts,duration:1n,timeBase,flags:1};
}
