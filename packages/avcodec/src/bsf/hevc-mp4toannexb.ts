// SPDX-License-Identifier: LGPL-2.1-or-later
// The hevc_mp4toannexb bitstream filter of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8):
// libavcodec/bsf/hevc_mp4toannexb.c (hevc_extradata_to_annexb, hevc_mp4toannexb_init, hevc_mp4toannexb_filter) with the
// libavcodec/bytestream.h reads it uses, plus the raw hevc muxer's check_bitstream (libavformat/rawenc.c
// hevc_check_bitstream) that inserts it. See ../../NOTICE-HEVC-MP4TOANNEXB.

const MIN_HEVCC_LENGTH=23,NAL_BLA_W_LP=16,NAL_RSV_IRAP_VCL23=23,NAL_VPS=32,NAL_PPS=34,NAL_SEI_PREFIX=39,NAL_SEI_SUFFIX=40;

/** AVERROR_INVALIDDATA from the filter (or a budget refusal); `message` is the av_log text when the filter logs one. */
export class HevcBitstreamFilterError extends Error {
  constructor(message:string,readonly code:'invalid-data'|'resource-limit'='invalid-data'){super(message);this.name='HevcBitstreamFilterError';}
}

/** hevc_check_bitstream: the filter is added when the first packet is at least five bytes and starts with no start code. */
export function hevcNeedsMp4ToAnnexB(firstPacket:Uint8Array):boolean{
  if(firstPacket.length<5)return false;
  const rb32=((firstPacket[0]!<<24)|(firstPacket[1]!<<16)|(firstPacket[2]!<<8)|firstPacket[3]!)>>>0,rb24=(firstPacket[0]!<<16)|(firstPacket[1]!<<8)|firstPacket[2]!;
  return rb32!==1&&rb24!==1;
}
export interface HevcMp4ToAnnexBOptions {
  /** Largest filtered packet (or extradata) this instance may allocate. */
  readonly maxOutputBytes:number;
}

/** GetByteContext: reads past the end return zero and leave the position at the end. */
class ByteReader {
  pos=0;
  constructor(private readonly data:Uint8Array){}
  left(){return this.data.length-this.pos;}
  skip(n:number){this.pos=Math.min(this.data.length,this.pos+n);}
  byte(){return this.pos<this.data.length?this.data[this.pos++]!:0;}
  be16(){if(this.left()<2){this.pos=this.data.length;return 0;}const v=(this.data[this.pos]!<<8)|this.data[this.pos+1]!;this.pos+=2;return v;}
  peek(){return this.pos<this.data.length?this.data[this.pos]!:0;}
  take(n:number){const out=this.data.subarray(this.pos,this.pos+n);this.pos+=n;return out;}
}

/**
 * One hevc_mp4toannexb instance (HEVCBSFContext). Construction is hevc_mp4toannexb_init on the stream extradata; filter()
 * is one av_bsf_send_packet/av_bsf_receive_packet round. A thrown HevcBitstreamFilterError is the AVERROR_INVALIDDATA the
 * filter returns for that packet.
 */
export class HevcMp4ToAnnexB {
  #lengthSize=0;
  #extradataParsed=false;
  #extradata=new Uint8Array(0);
  readonly #maxOutputBytes:number;
  /** av_log warnings in emission order ("No parameter sets in the extradata"). */
  readonly warnings:string[]=[];

  constructor(extradata:Uint8Array|null,options:HevcMp4ToAnnexBOptions){
    if(!Number.isSafeInteger(options.maxOutputBytes)||options.maxOutputBytes<1)throw new RangeError('Invalid hevc_mp4toannexb output budget');
    this.#maxOutputBytes=options.maxOutputBytes;
    const extra=extradata??new Uint8Array(0);
    const rb24=extra.length>=3?(extra[0]!<<16)|(extra[1]!<<8)|extra[2]!:-1,rb32=extra.length>=4?(((extra[0]!<<24)|(extra[1]!<<16)|(extra[2]!<<8)|extra[3]!)>>>0):-1;
    // "The input looks like it is Annex B already": packets pass through untouched and par_out keeps the input extradata
    // (av_bsf_init's avcodec_parameters_copy before init).
    if(extra.length<MIN_HEVCC_LENGTH||rb24===1||rb32===1){this.#extradata=extra.slice();return;}
    this.#lengthSize=this.#extradataToAnnexB(extra);
    this.#extradataParsed=true;
  }
  /** par_out->extradata: the Annex B parameter sets, or a copy of the input extradata when the filter left it alone. */
  get outputExtradata():Uint8Array{return this.#extradata;}
  get lengthSize():number{return this.#lengthSize;}

  #extradataToAnnexB(extra:Uint8Array):number{
    const gb=new ByteReader(extra),chunks:Uint8Array[]=[];let total=0;
    gb.skip(21);
    const lengthSize=(gb.byte()&3)+1,arrays=gb.byte();
    for(let i=0;i<arrays;i++){
      const type=gb.byte()&0x3f,count=gb.be16();
      if(!(type===NAL_VPS||type===33||type===NAL_PPS||type===NAL_SEI_PREFIX||type===NAL_SEI_SUFFIX))throw new HevcBitstreamFilterError(`Invalid NAL unit type in extradata: ${type}`);
      for(let j=0;j<count;j++){
        const length=gb.be16();
        if(!length||length>gb.left())throw new HevcBitstreamFilterError('Invalid NAL unit size in extradata');
        total+=4+length;if(total>this.#maxOutputBytes)throw new HevcBitstreamFilterError('hevc_mp4toannexb extradata exceeds the output budget','resource-limit');
        chunks.push(Uint8Array.of(0,0,0,1),gb.take(length));
      }
    }
    const out=new Uint8Array(total);let at=0;for(const chunk of chunks){out.set(chunk,at);at+=chunk.length;}
    this.#extradata=out;
    if(!total)this.warnings.push('No parameter sets in the extradata');
    return lengthSize;
  }

  /** hevc_mp4toannexb_filter for one packet. */
  filter(packet:Uint8Array):Uint8Array{
    if(!this.#extradataParsed)return packet;
    const walk=(visit:(type:number,start:number,size:number)=>boolean)=>{
      const gb=new ByteReader(packet);
      while(gb.left()){
        if(gb.left()<this.#lengthSize)throw new HevcBitstreamFilterError('Truncated NAL unit size');
        let size=0;for(let i=0;i<this.#lengthSize;i++)size=((size*256)+gb.byte())>>>0;
        if(size<2||size>gb.left())throw new HevcBitstreamFilterError('Invalid NAL unit size');
        const type=(gb.peek()>>1)&0x3f,start=gb.pos;gb.skip(size);
        if(!visit(type,start,size))return;
      }
    };
    let gotIrap=false,gotPs=false;
    walk(type=>{gotIrap||=type>=NAL_BLA_W_LP&&type<=NAL_RSV_IRAP_VCL23;gotPs||=type>=NAL_VPS&&type<=NAL_PPS;return !gotIrap;});
    const seenIrapPs=gotIrap&&gotPs;gotIrap=false;gotPs=false;
    const chunks:Uint8Array[]=[];let total=0;
    walk((type,start,size)=>{
      const isIrap=type>=NAL_BLA_W_LP&&type<=NAL_RSV_IRAP_VCL23,isPs=type>=NAL_VPS&&type<=NAL_PPS&&seenIrapPs;
      const add=(isPs||isIrap)&&!gotPs&&!gotIrap;
      gotIrap||=isIrap;gotPs||=isPs;
      total+=4+size+(add?this.#extradata.length:0);
      if(total>this.#maxOutputBytes)throw new HevcBitstreamFilterError('hevc_mp4toannexb packet exceeds the output budget','resource-limit');
      if(add)chunks.push(this.#extradata);
      chunks.push(Uint8Array.of(0,0,0,1),packet.subarray(start,start+size));
      return true;
    });
    const out=new Uint8Array(total);let at=0;for(const chunk of chunks){out.set(chunk,at);at+=chunk.length;}
    return out;
  }
}
