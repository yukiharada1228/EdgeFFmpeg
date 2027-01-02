// SPDX-License-Identifier: LGPL-2.1-or-later
// The webp_pipe demuxer adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavformat/img2dec.c
// (webp_probe, the pipe branch of ff_img_read_header and ff_img_read_packet: 4096-byte reads with AVSTREAM_PARSE_FULL),
// libavcodec/webp_parser.c (webp_parse) over libavcodec/parser.c (ff_combine_frame, the av_parser_parse2 return
// value) and the libavformat/demux.c parse_packet loop with its EOF flush; compute_pkt_fields numbers the parsed
// packets 0, 1, 2... in 1/framerate with duration 1. See ../NOTICE-WEBP-PIPE.
import type {Rational} from '@edge-ffmpeg/avutil';
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {Image2Packet} from './image2-demux.js';

const END_NOT_FOUND=-100,PADDING=64,READ_SIZE=4096;
const MASK64=(1n<<64n)-1n;
const RIFF=0x52494646n,WEBP=0x57454250n;
export class WebpPipeError extends Error {}

/** ParseContext and WebPParseContext with ff_combine_frame and webp_parse, literally (offsets into the buffers). */
export class WebpParser{
  private buffer=new Uint8Array(0);
  private index=0;private lastIndex=0;private overread=0;private overreadIndex=0;
  private state64=0n;private frameStartFound=0;
  private fsize=0;private remainingSize=0;
  constructor(private readonly maxBufferBytes:number){}

  private reserve(bytes:number):void{
    if(bytes>this.maxBufferBytes)throw new WebpPipeError(`webp_pipe parser buffer (${bytes} bytes) exceeds the packet budget`);
    if(bytes<=this.buffer.length)return;
    const grown=new Uint8Array(Math.min(Math.max(bytes,this.buffer.length*2),this.maxBufferBytes));grown.set(this.buffer);this.buffer=grown;
  }
  /** ff_combine_frame: returns null while the frame continues (END_NOT_FOUND), else the frame bytes. */
  private combine(next:number,buf:Uint8Array,bufStart:number,bufSize:number):Uint8Array|null{
    for(;this.overread>0;this.overread--)this.buffer[this.index++]=this.buffer[this.overreadIndex++]!;
    if(!bufSize&&next===END_NOT_FOUND)next=0;
    this.lastIndex=this.index;
    if(next===END_NOT_FOUND){
      this.reserve(bufSize+this.index+PADDING);
      this.buffer.set(buf.subarray(bufStart,bufStart+bufSize),this.index);
      this.buffer.fill(0,this.index+bufSize,this.index+bufSize+PADDING);
      this.index+=bufSize;
      return null;
    }
    const outSize=this.index+next;this.overreadIndex=outSize;
    let out:Uint8Array,outStart:number;
    if(this.index){
      this.reserve(next+this.index+PADDING);
      if(next>-PADDING){
        // memcpy of next + AV_INPUT_BUFFER_PADDING_SIZE bytes: past the demuxed data are its zero padding bytes.
        const copy=new Uint8Array(next+PADDING);copy.set(buf.subarray(bufStart,Math.min(buf.length,bufStart+next+PADDING)));
        this.buffer.set(copy,this.index);
      }
      this.index=0;out=this.buffer;outStart=0;
    }else{out=buf;outStart=bufStart;}
    const frame=out.slice(outStart,outStart+outSize);
    if(next<-8){this.overread+=-8-next;next=-8;}
    for(;next<0;next++){
      this.state64=((this.state64<<8n)|BigInt(this.buffer[this.lastIndex+next]!))&MASK64;
      this.overread++;
    }
    return frame;
  }
  /**
   * webp_parse over buf[bufStart, bufStart + bufSize) (bufSize 0 flushes at EOF). Returns the parser's return value
   * (av_parser_parse2 consumes max(0, it) bytes) and the completed frame, if any.
   */
  parse(buf:Uint8Array,bufStart:number,bufSize:number):{readonly consumed:number;readonly frame:Uint8Array|null}{
    let state=this.state64,next=END_NOT_FOUND,i=0;
    restart:for(;;){
      if(this.frameStartFound<=8){
        for(;i<bufSize;i++){
          state=((state<<8n)|BigInt(buf[bufStart+i]!))&MASK64;
          if(this.frameStartFound===0){
            if(state>>32n===RIFF){
              // av_bswap32 of the low 32 state bits: the RIFF size field read little-endian.
              const low=Number(state&0xffffffffn),fsize=(((low&0xff)<<24)|((low&0xff00)<<8)|((low>>>8)&0xff00)|(low>>>24))>>>0;
              this.fsize=fsize;
              if(fsize>15&&fsize<=0xffffffff-10){this.frameStartFound=1;this.fsize=fsize+8;}
            }
          }else if(this.frameStartFound===8){
            if(state>>32n!==WEBP){this.frameStartFound=0;continue;}
            this.frameStartFound++;
            this.remainingSize=(this.fsize+i-15)>>>0;
            if(this.index+i>15){next=i-15;state=0n;break;}
            this.state64=0n;
            continue restart;
          }else if(this.frameStartFound)this.frameStartFound++;
        }
        this.state64=state;
      }else if(this.remainingSize){
        i=Math.min(this.remainingSize,bufSize);
        this.remainingSize-=i;
        if(this.remainingSize)break restart;
        this.frameStartFound=0;
        continue restart;
      }
      break;
    }
    const frame=this.combine(next,buf,bufStart,bufSize);
    if(frame===null)return {consumed:bufSize,frame:null};
    if(next!==END_NOT_FOUND&&next<0)this.frameStartFound=Math.max(this.frameStartFound-i-1,0);
    else this.frameStartFound=0;
    return {consumed:next,frame};
  }
}

export interface WebpPipeOptions {
  /** -framerate (default 25/1); the stream time base is its inverse. */
  readonly frameRate:Rational;
  /** Largest parsed packet (and parser buffer) held in memory. */
  readonly maxPacketBytes:number;
  readonly maxReadBytes:number;
  readonly signal:AbortSignal;
}
/**
 * The webp_pipe packets of one input: 4096-byte reads through the webp parser, then the EOF flush. Packets are key
 * flagged with pts = dts = their index and duration 1 in 1/framerate.
 */
export async function* webpPipePackets(url:string,input:ReadHandle,options:WebpPipeOptions):AsyncGenerator<Image2Packet,void,undefined>{
  const {signal}=options,size=input.size;
  if(typeof size!=='bigint'||size<0n)throw new WebpPipeError('Invalid webp_pipe input size');
  if(options.frameRate.num<=0n||options.frameRate.den<=0n)throw new RangeError('Invalid webp_pipe frame rate');
  const timeBase=Object.freeze({num:options.frameRate.den,den:options.frameRate.num});
  const parser=new WebpParser(options.maxPacketBytes+READ_SIZE+2*PADDING);
  let position=0n,pts=0n;
  const emit=(frame:Uint8Array):Image2Packet=>{const packet=Object.freeze({streamIndex:0,data:frame,pts,dts:pts,duration:1n,timeBase,flags:1,filename:url,number:Number(pts)});pts++;return packet;};
  while(position<size){
    signal.throwIfAborted();
    const length=Number(size-position<BigInt(READ_SIZE)?size-position:BigInt(READ_SIZE));
    const chunk=new Uint8Array(length+PADDING);
    for(let filled=0;filled<length;){
      const part=await input.readAt(position+BigInt(filled),Math.min(options.maxReadBytes,length-filled),signal);
      if(!(part instanceof Uint8Array)||!part.length||part.length>length-filled)throw new WebpPipeError('Invalid webp_pipe read');
      chunk.set(part,filled);filled+=part.length;
    }
    position+=BigInt(length);
    // parse_packet: parse until the packet is consumed, emitting every completed frame.
    let at=0,left=length;
    while(left>0){
      const {consumed,frame}=parser.parse(chunk,at,left);
      const used=Math.max(0,consumed);at+=used;left-=used;
      if(frame&&frame.length){if(frame.length>options.maxPacketBytes)throw new WebpPipeError('webp_pipe packet exceeds the packet budget');yield emit(frame);}
    }
  }
  // The EOF flush: parse_packet with an empty packet while the parser keeps returning output.
  for(let got=true;got;){
    signal.throwIfAborted();
    const {frame}=parser.parse(new Uint8Array(PADDING),0,0);
    got=!!frame&&frame.length>0;
    if(got){if(frame!.length>options.maxPacketBytes)throw new WebpPipeError('webp_pipe packet exceeds the packet budget');yield emit(frame!);}
  }
}
