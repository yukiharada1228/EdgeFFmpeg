// SPDX-License-Identifier: LGPL-2.1-or-later
// Animated GIF muxer adapted from pinned libavformat/gif.c (gif_init, gif_parse_packet,
// gif_get_delay, gif_write_packet, gif_write_trailer) and libavcodec/gif.h.
// Copyright (c) 2000 Fabrice Bellard. See ../NOTICE-GIF.

/** gif_init: avpriv_set_pts_info(st, 64, 1, 100). */
export const gifMuxerTimeBase=Object.freeze({num:1n,den:100n});
export class GifMuxError extends Error {constructor(message:string,readonly exitCode:number){super(message);}}
export interface GifMuxerOptions {
 /** loop: -1 no NETSCAPE extension, 0 infinite, else the repeat count (default 0). */
 readonly loop:number;
 /** final_delay: centiseconds after the last frame, -1 for the packet-derived delay (default -1). */
 readonly finalDelay:number;
}
/** One packet as the muxer receives it, in gifMuxerTimeBase. */
export interface GifMuxPacket {readonly data:Uint8Array;readonly pts:bigint|null;readonly duration:bigint}
const trailer=0x3b,extensionIntroducer=0x21,gceLabel=0xf9,appLabel=0xff;
const netscape=[...'NETSCAPE2.0'].map(character=>character.charCodeAt(0));
/** av_clip_uint16 of the int argument the int64 difference is narrowed to. */
const clipUint16=(value:bigint)=>{const narrowed=Number(BigInt.asIntN(32,value));return narrowed<0?0:narrowed>65535?65535:narrowed;};
/** gif_parse_packet: the offset of the GCE delay field (after the extension label and block size), or 0. */
export function gifDelayOffset(data:Uint8Array):number{
 let at=0;const left=()=>data.length-at,get=()=>at<data.length?data[at++]!:0;
 while(left()>0){
  let x=get();
  if(x!==extensionIntroducer)return 0;
  x=get();
  while(x!==gceLabel&&left()>0){const block=get();if(!block)break;at=Math.min(data.length,at+block);}
  if(x===gceLabel)return at+2;
 }
 return 0;
}
/**
 * ff_gif_muxer state: one packet is held back so its GCE delay can come from the next packet's pts
 * (or, at the trailer, final_delay or the held packet's duration).
 */
export class GifMuxer {
 private readonly loop:number;private readonly lastDelay:number;
 private duration=0;private position=0;private haveEnd=false;private previous:GifMuxPacket|null=null;
 constructor(options:GifMuxerOptions){
  for(const [name,value]of [['loop',options.loop],['final_delay',options.finalDelay]] as const)if(!Number.isSafeInteger(value)||value<-1||value>65535)throw new GifMuxError(`Value for parameter '${name}' out of range [-1 - 65535]`,222);
  this.loop=options.loop;this.lastDelay=options.finalDelay;
 }
 private delay(previous:GifMuxPacket,next:GifMuxPacket|null):number{
  if(next&&next.pts!==null&&previous.pts!==null)this.duration=clipUint16(next.pts-previous.pts);
  else if(!next&&this.lastDelay>=0)this.duration=this.lastDelay;
  else if(previous.duration)this.duration=Number(BigInt.asIntN(32,previous.duration));
  return this.duration;
 }
 /** gif_write_packet: the bytes this packet releases (the previous packet's), in write order. */
 write(next:GifMuxPacket|null):Uint8Array{
  const pkt=this.previous;
  if(!pkt){if(next)this.previous={...next};return new Uint8Array(0);}
  const parts:Uint8Array[]=[],out=(bytes:Uint8Array)=>{parts.push(bytes);},push=(...bytes:number[])=>{parts.push(Uint8Array.from(bytes));},data=pkt.data;
  const le16=(value:number)=>{push(value&255,(value>>8)&255);};
  if(data.length>0)this.haveEnd=data[data.length-1]===trailer;
  if(this.position===0){
   let off=13;
   if(data.length<13)throw new GifMuxError('Invalid GIF packet',234);
   if(data[10]!&0x80)off+=3*(1<<((data[10]!&0x07)+1));
   if(data.length<off+2)throw new GifMuxError('Invalid GIF packet',234);
   out(data.subarray(0,off));
   if(data[off]===extensionIntroducer&&data[off+1]===appLabel)off+=19;
   if(data.length<=off)throw new GifMuxError('Invalid GIF packet',234);
   if(this.loop>=0){push(extensionIntroducer,appLabel,0x0b,...netscape,0x03,0x01);le16(this.loop&0xffff);push(0x00);}
   const rest=data.subarray(off),delayAt=gifDelayOffset(rest);
   if(delayAt>0&&delayAt<rest.length-2){out(rest.subarray(0,delayAt));le16(this.delay(pkt,next));out(rest.subarray(delayAt+2));}
   else out(rest);
  }else{
   const delayAt=gifDelayOffset(data);
   if(delayAt>0&&delayAt<data.length-2){out(data.subarray(0,delayAt));le16(this.delay(pkt,next));out(data.subarray(delayAt+2));}
   else out(data);
  }
  const length=parts.reduce((sum,part)=>sum+part.length,0),result=new Uint8Array(length);let at=0;
  for(const part of parts){result.set(part,at);at+=part.length;}
  this.position+=length;
  this.previous=next?{...next}:null;
  return result;
 }
 /** gif_write_trailer: AVERROR(EINVAL) without any packet, else the held packet and the trailer byte. */
 finish():Uint8Array{
  if(!this.previous)throw new GifMuxError('Error writing trailer: Invalid argument',234);
  const last=this.write(null),result=new Uint8Array(last.length+(this.haveEnd?0:1));
  result.set(last);if(!this.haveEnd)result[last.length]=trailer;
  return result;
 }
}
