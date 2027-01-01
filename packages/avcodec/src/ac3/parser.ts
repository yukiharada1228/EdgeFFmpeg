/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/aac_ac3_parser.c (ff_aac_ac3_parse),
 * ac3_parser.c (ac3_sync), parser.c (ff_combine_frame, av_parser_parse2
 * offsets) adaptation: raw AC-3 byte-stream framing as the raw demuxer's full
 * parser produces it. See ../../NOTICE-AC3 and ../../COPYING.LGPLv2.1.
 */
import {BitReader} from './bits.js';
import {ac3HeaderFrame,crc16Ansi,findAc3Syncword,parseAc3Header,EAC3_FRAME_TYPE_AC3_CONVERT,EAC3_FRAME_TYPE_DEPENDENT} from './header.js';
const END_NOT_FOUND=-100,HEADER_SIZE=7,PADDING=64;
export interface Ac3SyncInfo {readonly frameSize:number;readonly bitstreamId:number}
/** ac3_sync on the last eight stream bytes (oldest first). */
export function ac3Sync(last8:Uint8Array):{frameSize:number;newFrameStart:boolean;needNextHeader:boolean;bitstreamId:number}|null{
 // ff_ac3_parse_header fails on the sync word first; skip the copy for other positions.
 if(!(last8[1]===0x0b&&last8[2]===0x77)&&!(last8[1]===0x77&&last8[2]===0x0b))return null;
 const tmp=new Uint8Array(8+PADDING);tmp.set(last8);
 if(tmp[1]===0x77&&tmp[2]===0x0b){[tmp[1],tmp[2]]=[tmp[2]!,tmp[1]!];[tmp[3],tmp[4]]=[tmp[4]!,tmp[3]!];[tmp[5],tmp[6]]=[tmp[6]!,tmp[5]!];}
 const hdr=parseAc3Header(new BitReader(tmp,8-HEADER_SIZE,HEADER_SIZE,54));
 if(typeof hdr==='string')return null;
 const newFrameStart=hdr.frameType!==EAC3_FRAME_TYPE_DEPENDENT;
 return {frameSize:hdr.frameSize,newFrameStart,needNextHeader:newFrameStart||hdr.frameType!==EAC3_FRAME_TYPE_AC3_CONVERT,bitstreamId:hdr.bitstreamId};
}
/** ParseContext + AACAC3ParseContext. push() mirrors parse_packet's
 * av_parser_parse2 loop over one demuxed chunk; flush() its EOF loop. */
export class Ac3Parser {
 private remainingSize=0;private needNextHeader=0;private readonly last8=new Uint8Array(8);
 private buffer=new Uint8Array(0);private index=0;private lastIndex=0;private overread=0;private overreadIndex=0;
 private resetState(){this.last8.fill(0);}
 private shiftState(byte:number){this.last8.copyWithin(0,1);this.last8[7]=byte;}
 private ensure(size:number){if(this.buffer.length<size){const grown=new Uint8Array(Math.max(size,this.buffer.length*2));grown.set(this.buffer.subarray(0,this.index));this.buffer=grown;}}
 /** ff_combine_frame: null means "frame not complete yet" (-1). */
 private combine(next:number,buf:Uint8Array):Uint8Array|null{
  for(;this.overread>0;this.overread--){this.ensure(this.index+1);this.buffer[this.index++]=this.buffer[this.overreadIndex++]!;}
  if(next>buf.length)throw new RangeError('AC-3 parser frame end beyond chunk');
  if(!buf.length&&next===END_NOT_FOUND)next=0;
  this.lastIndex=this.index;
  if(next===END_NOT_FOUND){this.ensure(this.index+buf.length+PADDING);this.buffer.set(buf,this.index);this.buffer.fill(0,this.index+buf.length,this.index+buf.length+PADDING);this.index+=buf.length;return null;}
  const size=this.index+next;this.overreadIndex=size;
  let out:Uint8Array;
  if(this.index){
   this.ensure(this.index+Math.max(0,next)+PADDING);
   if(next>-PADDING){const tail=buf.subarray(0,Math.min(buf.length,next+PADDING));this.buffer.set(tail,this.index);this.buffer.fill(0,this.index+tail.length,this.index+next+PADDING);}
   this.index=0;out=this.buffer.slice(0,size);
  }else out=buf.slice(0,size);
  if(next< -8){this.overread+=-8-next;next=-8;}
  for(;next<0;next++)this.overread++;
  return out;
 }
 /** ff_aac_ac3_parse: returns the consumed byte count (av_parser_parse2 clamps negatives to 0) and an output frame. */
 private parse(buf:Uint8Array):{consumed:number;frame:Uint8Array|null}{
  let i=END_NOT_FOUND;
  for(;;){
   i=END_NOT_FOUND;
   if(this.remainingSize<=buf.length){
    if(this.remainingSize&&!this.needNextHeader){i=this.remainingSize;this.remainingSize=0;}
    else{
     let sync:ReturnType<typeof ac3Sync>=null;
     for(i=this.remainingSize;i<buf.length;i++){
      this.shiftState(buf[i]!);
      if((sync=ac3Sync(this.last8)))break;
     }
     if(!sync)i=END_NOT_FOUND;
     else{
      this.needNextHeader=sync.needNextHeader?1:0;this.resetState();i-=HEADER_SIZE-1;this.remainingSize=sync.frameSize;
      if(!sync.newFrameStart||this.index+i<=0){this.remainingSize+=i;continue;}
      else if(i<0)this.remainingSize+=i;
     }
    }
   }
   break;
  }
  const frame=this.combine(i,buf);
  if(!frame){this.remainingSize-=Math.min(this.remainingSize,buf.length);return {consumed:buf.length,frame:null};}
  return {consumed:Math.max(0,i),frame:frame.length?frame:null};
 }
 /** One demuxed chunk (raw_packet_size bytes): every frame it completes. */
 push(chunk:Uint8Array):Uint8Array[]{
  const frames:Uint8Array[]=[];let data=chunk;
  while(data.length>0){const {consumed,frame}=this.parse(data);data=data.subarray(consumed);if(frame)frames.push(frame);}
  return frames;
 }
 /** EOF: the buffered remainder as the last frame, if any. */
 flush():Uint8Array[]{
  const frames:Uint8Array[]=[];
  for(;;){const {frame}=this.parse(new Uint8Array(0));if(!frame)break;frames.push(frame);}
  return frames;
 }
}
/** The got_frame block of ff_aac_ac3_parse: the sample rate a parser output packet
 * exports to the stream and the parser duration (num_blocks * 256) it sets, both from the
 * packet's last frame header when that frame passes the CRC, or null. */
export function ac3PacketTiming(packet:Uint8Array):{readonly sampleRate:number;readonly samples:number}|null{
 const offset=findAc3Syncword(packet,0,packet.length);if(offset<0)return null;
 let at=offset;
 while(at<packet.length){
  const size=packet.length-at,head=packet.subarray(at,at+Math.min(size,32)),hdr=ac3HeaderFrame(head);
  if(!hdr||hdr.frameSize>size)return null;
  if(size>hdr.frameSize){at+=hdr.frameSize;continue;}
  if(crc16Ansi(packet,at+2,at+hdr.frameSize))return null;
  const full=parseAc3Header(new BitReader(packet,at,Math.min(size,32)));
  return typeof full==='string'?null:{sampleRate:full.sampleRate,samples:full.numBlocks*256};
 }
 return null;
}
/** The sample rate part of ac3PacketTiming. */
export function ac3PacketSampleRate(packet:Uint8Array):number|null{return ac3PacketTiming(packet)?.sampleRate??null;}
