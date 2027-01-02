/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/dca_parser.c (dca_find_frame_end, dca_parse, the core part of
 * dca_parse_params) and parser.c (ff_combine_frame, av_parser_parse2 offsets) adaptation: raw DTS byte-stream
 * framing as the raw demuxer's full parser produces it. The 64-bit parser state is kept as two 32-bit halves.
 * See ../../NOTICE-DCA and ../../COPYING.LGPLv2.1.
 */
import {DcaBits} from './bits.js';
import {dcaConvertBitstream,parseDcaCoreHeader,DCA_SYNCWORD_CORE_14B_BE,DCA_SYNCWORD_CORE_14B_LE,DCA_SYNCWORD_CORE_BE,DCA_SYNCWORD_CORE_LE,DCA_SYNCWORD_SUBSTREAM} from './core.js';
import {sampleRates} from './tables.js';
const END_NOT_FOUND=-100,PADDING=64,HEADER_SIZE=18;
const coreMarker=(hi:number,lo:number)=>(((hi&0xffff)<<16)|(lo>>>16))>>>0;
function isCoreMarker(hi:number,lo:number):boolean{
 const marker=coreMarker(hi,lo),low=lo&0xffff;
 return marker===DCA_SYNCWORD_CORE_14B_LE&&(low&0xf0ff)===0xf007||marker===DCA_SYNCWORD_CORE_14B_BE&&(low&0xfff0)===0x07f0
  ||marker===DCA_SYNCWORD_CORE_LE&&(low&0x00fc)===0x00fc||marker===DCA_SYNCWORD_CORE_BE&&(low&0xfc00)===0xfc00;
}
const isExssMarker=(lo:number)=>lo>>>0===DCA_SYNCWORD_SUBSTREAM;
const stateLe=(lo:number)=>(((lo&0xff00ff00)>>>8)|((lo&0x00ff00ff)<<8))>>>0;
const state14=(lo:number)=>(((lo&0x3fff0000)>>>8)|((lo&0x3fff)>>>6))>>>0;
const coreFramesize=(lo:number)=>((lo>>>4)&0x3fff)+1;
const exssFramesize=(hi:number,lo:number)=>hi&0x20?((lo>>>5)&0xfffff)+1:((lo>>>13)&0xffff)+1;
/** The dca_parse_params result for a core packet: the core header's sample count and rate. */
export interface DcaPacketParams {readonly duration:number;readonly sampleRate:number}
/** dca_parse_params for packets that begin with a core frame (any of the four representations); null where Native
 * fails (s->duration = 0). EXSS-first packets need ff_dca_exss_parse and report 'exss'. */
export function dcaPacketParams(buf:Uint8Array):DcaPacketParams|null|'exss'{
 if(buf.length<HEADER_SIZE)return null;
 if(((buf[0]!<<24)|(buf[1]!<<16)|(buf[2]!<<8)|buf[3]!)>>>0===DCA_SYNCWORD_SUBSTREAM)return 'exss';
 const hdr=new Uint8Array(HEADER_SIZE+PADDING),size=dcaConvertBitstream(buf,0,HEADER_SIZE,hdr,HEADER_SIZE);
 if(size<0)return null;
 const {header,error}=parseDcaCoreHeader(new DcaBits(hdr,0,size));
 if(error)return null;
 return {duration:header.npcmblocks*32,sampleRate:sampleRates[header.srCode]!};
}
/** DCAParseContext + ParseContext. push() mirrors parse_packet's av_parser_parse2 loop over one demuxed chunk;
 * flush() its EOF loop. Output packets have the stream's leading junk (startpos) removed. */
export class DcaParser {
 private lastmarker=0;private size=0;private framesize=0;private startpos=0;
 private frameStartFound=0;private hi=0;private lo=0;
 private buffer=new Uint8Array(0);private index=0;private overread=0;private overreadIndex=0;
 private shift(byte:number){this.hi=((this.hi<<8)|(this.lo>>>24))>>>0;this.lo=((this.lo<<8)|byte)>>>0;}
 /** dca_find_frame_end. */
 private findFrameEnd(buf:Uint8Array):number{
  let startFound=this.frameStartFound,size=this.size,i=0;
  if(!startFound){
   for(;i<buf.length;i++){
    size++;this.shift(buf[i]!);
    const exss=isExssMarker(this.lo);
    if((isCoreMarker(this.hi,this.lo)||exss)&&(!this.lastmarker||this.lastmarker===coreMarker(this.hi,this.lo)||this.lastmarker===DCA_SYNCWORD_SUBSTREAM)){
     if(!this.lastmarker)this.startpos=exss?size-4:size-6;
     this.lastmarker=exss?this.lo>>>0:coreMarker(this.hi,this.lo);
     startFound=1;size=0;i++;break;
    }
   }
  }
  if(startFound){
   for(;i<buf.length;i++){
    size++;this.shift(buf[i]!);
    if(startFound===1){
     switch(this.lastmarker){
      case DCA_SYNCWORD_CORE_BE:if(size===2){this.framesize=coreFramesize(this.lo);startFound=2;}break;
      case DCA_SYNCWORD_CORE_LE:if(size===2){this.framesize=coreFramesize(stateLe(this.lo));startFound=4;}break;
      case DCA_SYNCWORD_CORE_14B_BE:if(size===4){this.framesize=coreFramesize(state14(this.lo));startFound=4;}break;
      case DCA_SYNCWORD_CORE_14B_LE:if(size===4){this.framesize=coreFramesize(state14(stateLe(this.lo)));startFound=4;}break;
      default:if(size===6){this.framesize=exssFramesize(this.hi,this.lo);startFound=4;}
     }
     continue;
    }
    if(startFound===2&&isExssMarker(this.lo)&&this.framesize<=size+2){this.framesize=size+2;startFound=3;continue;}
    if(startFound===3){if(size===this.framesize+4){this.framesize+=exssFramesize(this.hi,this.lo);startFound=4;}continue;}
    if(this.framesize>size)continue;
    const exss=isExssMarker(this.lo);
    if((isCoreMarker(this.hi,this.lo)||exss)&&(this.lastmarker===coreMarker(this.hi,this.lo)||this.lastmarker===DCA_SYNCWORD_SUBSTREAM)){
     this.frameStartFound=0;this.hi=this.lo=0xffffffff;this.size=0;
     return exss?i-3:i-5;
    }
   }
  }
  this.frameStartFound=startFound;this.size=size;
  return END_NOT_FOUND;
 }
 private ensure(size:number){if(this.buffer.length<size){const grown=new Uint8Array(Math.max(size,this.buffer.length*2));grown.set(this.buffer.subarray(0,this.index));this.buffer=grown;}}
 /** ff_combine_frame: null means "frame not complete yet" (-1). */
 private combine(next:number,buf:Uint8Array):Uint8Array|null{
  for(;this.overread>0;this.overread--){this.ensure(this.index+1);this.buffer[this.index++]=this.buffer[this.overreadIndex++]!;}
  if(next>buf.length)throw new RangeError('DCA parser frame end beyond chunk');
  if(!buf.length&&next===END_NOT_FOUND)next=0;
  const lastIndex=this.index;
  if(next===END_NOT_FOUND){this.ensure(this.index+buf.length+PADDING);this.buffer.set(buf,this.index);this.buffer.fill(0,this.index+buf.length,this.index+buf.length+PADDING);this.index+=buf.length;return null;}
  const size=this.index+next;this.overreadIndex=size;
  let out:Uint8Array;
  if(this.index){
   this.ensure(this.index+Math.max(0,next)+PADDING);
   if(next>-PADDING){const tail=buf.subarray(0,Math.min(buf.length,next+PADDING));this.buffer.set(tail,this.index);this.buffer.fill(0,this.index+tail.length,this.index+next+PADDING);}
   this.index=0;out=this.buffer.slice(0,size);
  }else out=buf.slice(0,size);
  // The bytes of the next frame's marker that belong to the previous buffer are replayed on the next call, and
  // shifted into state64 (reset to -1 by dca_find_frame_end) so the marker is found again.
  for(;next<0;next++){this.shift(this.buffer[lastIndex+next]!);this.overread++;}
  return out;
 }
 /** dca_parse: the consumed byte count (negatives clamped to 0 by av_parser_parse2) and an output packet. */
 private parse(buf:Uint8Array):{consumed:number;frame:Uint8Array|null}{
  const next=this.findFrameEnd(buf);
  let frame=this.combine(next,buf);
  if(!frame)return {consumed:buf.length,frame:null};
  if(frame.length>this.startpos)frame=frame.subarray(this.startpos);
  this.startpos=0;
  return {consumed:Math.max(0,next),frame:frame.length?frame:null};
 }
 /** One demuxed chunk (raw_packet_size bytes): every packet it completes. */
 push(chunk:Uint8Array):Uint8Array[]{
  const frames:Uint8Array[]=[];let data=chunk;
  while(data.length>0){const {consumed,frame}=this.parse(data);data=data.subarray(consumed);if(frame)frames.push(frame);}
  return frames;
 }
 /** EOF: the buffered remainder as the last packet, if any. */
 flush():Uint8Array[]{
  const frames:Uint8Array[]=[];
  for(;;){const {frame}=this.parse(new Uint8Array(0));if(!frame)break;frames.push(frame);}
  return frames;
 }
}
