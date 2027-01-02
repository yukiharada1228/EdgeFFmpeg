// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of libavformat/asfdec_f.c asf_get_packet, asf_read_frame_header, asf_parse_packet and asf_read_packet
// (pinned FFmpeg 946fcce0). See NOTICE-ASF.
import {AsfError} from './io.js';
import type {AsfIo} from './io.js';
import type {AsfHeader,AsfPayloadExtension} from './header.js';
/** One packet as asf_read_packet returns it: dts from the send-order timestamps (pts only with the 0x2A extension, refused). */
export interface AsfRawPacket {readonly streamIndex:number;readonly data:Uint8Array;readonly pts:bigint|null;readonly dts:bigint|null;readonly key:boolean;readonly pos:bigint}
export interface AsfPacketReaderOptions {readonly maxPacketBytes:number;readonly signal?:AbortSignal}
const FRAME_HEADER_SIZE=6,u32=(value:number)=>value>>>0,i32=(value:number)=>value|0;
interface StreamState {
  data:Uint8Array|null;size:number;pts:bigint|null;dts:bigint|null;key:boolean;streamIndex:number;pos:bigint;
  fragOffset:number;packetObjSize:number;pktClean:boolean;payloads:readonly AsfPayloadExtension[];
}
/** asf_read_packet over a data object. discard(i) mirrors AVStream.discard >= AVDISCARD_ALL for stream i. */
export class AsfPacketReader {
  private packetSizeLeft=0;private packetFlags=0;private packetProperty=0;private packetTimestamp=0;private packetSegsizetype=0;private packetSegments=0;
  private packetReplicSize=0;private packetKeyFrame=0;private packetPadsize=0;private packetFragOffset=0;private packetFragSize=0;
  private packetFragTimestamp:bigint|null=0n;private packetMultiSize=0;private packetTimeDelta=0;private packetTimeStart=0n;private packetPos=0n;
  private streamIndex=-1;private current:StreamState|null=null;private usesStdEcc=0;
  private readonly streams=new Map<number,StreamState>();
  private readonly discarded=new Set<number>();
  private ended=false;
  constructor(private readonly io:AsfIo,private readonly header:AsfHeader,private readonly options:AsfPacketReaderOptions){
    for(const [id,state] of header.streamStates){
      for(const payload of state.payloadExtensions)if(payload.type===0x2a||payload.type===0x54)throw new AsfError('unsupported',`ASF payload extension systems of type 0x${payload.type.toString(16)} are not implemented`);
      this.streams.set(id,{data:null,size:0,pts:null,dts:null,key:false,streamIndex:-1,pos:0n,fragOffset:0,packetObjSize:0,pktClean:false,payloads:state.payloadExtensions});
    }
    io.seek(header.dataOffset);
  }
  setDiscard(streamIndex:number,discard:boolean):void{if(discard)this.discarded.add(streamIndex);else this.discarded.delete(streamIndex);}
  private stream(id:number):StreamState{let s=this.streams.get(id);if(!s){s={data:null,size:0,pts:null,dts:null,key:false,streamIndex:-1,pos:0n,fragOffset:0,packetObjSize:0,pktClean:false,payloads:[]};this.streams.set(id,s);}return s;}
  private async twoBits(bits:number,fallback:number,rsize:{value:number}):Promise<number>{
    switch(bits&3){
    case 3:rsize.value+=4;return this.io.rl32();
    case 2:rsize.value+=2;return this.io.rl16();
    case 1:rsize.value++;return this.io.r8();
    default:return fallback;
    }
  }
  /** asf_get_packet: false where native returns an error (ignored by asf_read_packet). */
  private async getPacket():Promise<boolean>{
    const io=this.io,rsize={value:8};let c:number,d=0,e=0;
    if(this.usesStdEcc>0){
      let off=32768;c=-1;d=-1;e=-1;
      while(off-->0){c=d;d=e;e=await io.r8();if(c===0x82&&!d&&!e)break;}
      if((c&0x8f)===0x82){
        if(d||e)return false;
        c=await io.r8();d=await io.r8();rsize.value+=3;
      }else if(!io.eof)io.skip(-1);
    }else{
      c=await io.r8();
      if(c&0x80){
        rsize.value++;
        if(!(c&0x60)){d=await io.r8();e=await io.r8();io.skip((c&0xf)-2);rsize.value+=c&0xf;}
        if(!this.usesStdEcc)this.usesStdEcc=c===0x82&&!d&&!e?1:-1;
        c=await io.r8();
      }else this.usesStdEcc=-1;
      d=await io.r8();
    }
    this.packetFlags=c;this.packetProperty=d;
    const packetLength=u32(await this.twoBits(this.packetFlags>>5,u32(this.header.maxPacketSize),rsize));
    let padsize=u32(await this.twoBits(this.packetFlags>>1,0,rsize));
    padsize=u32(await this.twoBits(this.packetFlags>>3,0,rsize));
    if(!packetLength||packetLength>=2**29)return false;
    if(padsize>=packetLength)return false;
    this.packetTimestamp=await io.rl32();
    await io.rl16();
    if(this.packetFlags&1){this.packetSegsizetype=await io.r8();rsize.value++;this.packetSegments=this.packetSegsizetype&0x3f;}
    else{this.packetSegments=1;this.packetSegsizetype=0x80;}
    if(u32(rsize.value)>packetLength-padsize){this.packetSizeLeft=0;return false;}
    this.packetSizeLeft=i32(packetLength-padsize-rsize.value);
    if(packetLength<this.header.minPacketSize)padsize=u32(padsize+this.header.minPacketSize-packetLength);
    this.packetPadsize=i32(padsize);
    return true;
  }
  /** asf_read_frame_header: false on AVERROR_INVALIDDATA. */
  private async frameHeader():Promise<boolean>{
    const io=this.io,rsize={value:1},num=await io.r8();
    this.packetSegments--;
    this.packetKeyFrame=num>>7;
    this.streamIndex=this.header.streamIndexById.get(num&0x7f)??-1;
    const st=this.stream(num&0x7f);
    await this.twoBits(this.packetProperty>>4,0,rsize);
    this.packetFragOffset=u32(await this.twoBits(this.packetProperty>>2,0,rsize));
    this.packetReplicSize=i32(await this.twoBits(this.packetProperty,0,rsize));
    if(rsize.value+this.packetReplicSize>this.packetSizeLeft)return false;
    if(this.packetReplicSize>=8){
      const end=io.pos+BigInt(this.packetReplicSize);
      st.packetObjSize=i32(await io.rl32());
      if(st.packetObjSize>=1<<24||st.packetObjSize<0){st.packetObjSize=0;return false;}
      this.packetFragTimestamp=BigInt(await io.rl32());
      for(const p of st.payloads){
        let size=p.size;
        if(size===0xffff)size=await io.rl16();
        const payend=io.pos+BigInt(size);
        if(payend>end)break;
        io.seek(payend);
      }
      io.seek(end);
      rsize.value+=this.packetReplicSize;
    }else if(this.packetReplicSize===1){
      this.packetTimeStart=BigInt(this.packetFragOffset);this.packetFragOffset=0;this.packetFragTimestamp=BigInt(this.packetTimestamp);
      this.packetTimeDelta=await io.r8();rsize.value++;
    }else if(this.packetReplicSize!==0)return false;
    if(this.packetFlags&1){
      this.packetFragSize=u32(await this.twoBits(this.packetSegsizetype>>6,0,rsize));
      if(rsize.value>this.packetSizeLeft)return false;
      if(this.packetFragSize>u32(this.packetSizeLeft-rsize.value)){
        if(this.packetFragSize>u32(this.packetSizeLeft-rsize.value+this.packetPadsize))return false;
        const diff=i32(this.packetFragSize-(this.packetSizeLeft-rsize.value));
        this.packetSizeLeft+=diff;this.packetPadsize-=diff;
      }
    }else this.packetFragSize=u32(this.packetSizeLeft-rsize.value);
    if(this.packetReplicSize===1){
      this.packetMultiSize=i32(this.packetFragSize);
      if(this.packetMultiSize>this.packetSizeLeft)return false;
    }
    this.packetSizeLeft-=rsize.value;
    return true;
  }
  /** asf_parse_packet: a packet, null for AVERROR_EOF, or 'more' (1) when the next ASF packet must be loaded. */
  private async parsePacket():Promise<AsfRawPacket|null|'more'>{
    const io=this.io;
    for(;;){
      this.options.signal?.throwIfAborted();
      if(io.eof)return null;
      if(this.packetSizeLeft<FRAME_HEADER_SIZE||this.packetSegments<1&&this.packetTimeStart===0n){
        const ret=this.packetSizeLeft+this.packetPadsize;
        io.skip(ret);
        this.packetPos=io.pos;
        if(this.packetPos-this.header.dataObjectOffset>=this.header.dataObjectSize!)return null;
        return 'more';
      }
      if(this.packetTimeStart===0n){
        if(!await this.frameHeader()){this.packetTimeStart=0n;this.packetSegments=0;continue;}
        if(this.streamIndex<0||this.discarded.has(this.streamIndex)){
          this.packetTimeStart=0n;
          io.skip(this.packetFragSize);
          this.packetSizeLeft=i32(this.packetSizeLeft-this.packetFragSize);
          continue;
        }
        const stream=this.header.streams[this.streamIndex]!;
        this.current=this.stream(stream.id);
      }
      const st=this.current!;
      if(!st.fragOffset&&this.packetFragOffset){
        io.skip(this.packetFragSize);
        this.packetSizeLeft=i32(this.packetSizeLeft-this.packetFragSize);
        continue;
      }
      if(this.packetReplicSize===1){
        this.packetFragTimestamp=this.packetTimeStart;
        this.packetTimeStart+=BigInt(this.packetTimeDelta);
        st.packetObjSize=this.packetFragSize=await io.r8();
        this.packetSizeLeft--;this.packetMultiSize--;
        if(this.packetMultiSize<st.packetObjSize){
          this.packetTimeStart=0n;
          io.skip(this.packetMultiSize);
          this.packetSizeLeft-=this.packetMultiSize;
          continue;
        }
        this.packetMultiSize-=st.packetObjSize;
      }
      if(st.size!==st.packetObjSize||u32(st.fragOffset+this.packetFragSize)>u32(st.size)){
        if(st.data)st.fragOffset=0;
        if(st.packetObjSize>this.options.maxPacketBytes)throw new AsfError('resource-limit','ASF packet exceeds the packet budget');
        st.data=new Uint8Array(st.packetObjSize);st.size=st.packetObjSize;st.pts=null;st.dts=null;st.key=false;
        if(this.packetFragTimestamp!==null)st.dts=BigInt.asIntN(64,this.packetFragTimestamp-BigInt(this.header.preroll));
        st.streamIndex=this.streamIndex;st.pos=this.packetPos;st.pktClean=false;
        if(this.header.streams[this.streamIndex]!.type==='audio')this.packetKeyFrame=1;
        if(this.packetKeyFrame)st.key=true;
      }
      this.packetSizeLeft=i32(this.packetSizeLeft-this.packetFragSize);
      if(this.packetSizeLeft<0)continue;
      if(this.packetFragOffset>=u32(st.size)||this.packetFragSize>u32(st.size-this.packetFragOffset))continue;
      if(this.packetFragOffset!==st.fragOffset&&!st.pktClean){st.data!.fill(0,st.fragOffset,st.size);st.pktClean=true;}
      const chunk=await io.read(this.packetFragSize),read=chunk.length;
      st.data!.set(chunk,this.packetFragOffset);
      if(read!==this.packetFragSize){
        // avio_read returns AVERROR_EOF when nothing was read; otherwise av_shrink_packet keeps the partial payload.
        if(read===0)return null;
        st.size=this.packetFragOffset+read;
      }
      st.fragOffset+=read;
      if(st.fragOffset===st.size){
        st.fragOffset=0;
        const packet:AsfRawPacket={streamIndex:st.streamIndex,data:st.size===st.data!.length?st.data!:st.data!.slice(0,st.size),pts:st.pts,dts:st.dts,key:st.key,pos:st.pos};
        st.data=null;st.size=0;
        return packet;
      }
    }
  }
  /** asf_read_packet: null at end of the data object. */
  async next():Promise<AsfRawPacket|null>{
    if(this.ended)return null;
    for(;;){
      const result=await this.parsePacket();
      if(result===null){this.ended=true;return null;}
      if(result!=='more')return result;
      await this.getPacket();
      this.packetTimeStart=0n;
    }
  }
}
