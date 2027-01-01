// SPDX-License-Identifier: LGPL-2.1-or-later
// The h264_mp4toannexb bitstream filter of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8):
// libavcodec/bsf/h264_mp4toannexb.c (init, h264_extradata_to_annexb, h264_mp4toannexb_filter_ps,
// h264_mp4toannexb_save_ps, count_or_copy, filter and flush), plus the raw h264 muxer's check_bitstream
// (libavformat/rawenc.c h264_check_bitstream) that inserts it. See ../../NOTICE-H264-MP4TOANNEXB.

/** AV_INPUT_BUFFER_PADDING_SIZE: reads past the end of extradata or a packet see these zero bytes. */
const PADDING=64;
const NAL_SLICE=1,NAL_IDR_SLICE=5,NAL_SEI=6,NAL_SPS=7,NAL_PPS=8,SEI_TYPE_BUFFERING_PERIOD=0;
const START_CODE=Uint8Array.of(0,0,0,1);

/** AVERROR_INVALIDDATA from the filter; `message` is the av_log text when the filter logs one. */
export class H264BitstreamFilterError extends Error {
  constructor(message:string,readonly code:'invalid-data'|'resource-limit'='invalid-data'){super(message);this.name='H264BitstreamFilterError';}
}

/**
 * h264_check_bitstream: the muxer adds h264_mp4toannexb when the first packet it sees is at least five bytes long and starts
 * with neither a four- nor a three-byte start code. The decision is taken once, on that first packet.
 */
export function h264NeedsMp4ToAnnexB(firstPacket:Uint8Array):boolean{
  if(firstPacket.length<5)return false;
  const rb32=((firstPacket[0]!<<24)|(firstPacket[1]!<<16)|(firstPacket[2]!<<8)|firstPacket[3]!)>>>0,rb24=(firstPacket[0]!<<16)|(firstPacket[1]!<<8)|firstPacket[2]!;
  return rb32!==1&&rb24!==1;
}

export interface H264Mp4ToAnnexBOptions {
  /** Largest filtered packet (or extradata) this instance may allocate. */
  readonly maxOutputBytes:number;
}

/** Concatenation of byte chunks whose total is already known. */
function concat(chunks:readonly Uint8Array[],total:number):Uint8Array{const out=new Uint8Array(total);let at=0;for(const chunk of chunks){out.set(chunk,at);at+=chunk.length;}return out;}
/** A byte of `data`, or the zero padding after it. */
const at=(data:Uint8Array,index:number)=>index<data.length?data[index]!:0;

/**
 * One h264_mp4toannexb instance (H264BSFContext). Construction is h264_mp4toannexb_init on the stream extradata; filter()
 * is one av_bsf_send_packet/av_bsf_receive_packet round. A thrown H264BitstreamFilterError is the AVERROR_INVALIDDATA the
 * filter returns for that packet: parameter sets saved by filter_ps before the failure persist, the IDR state does not.
 */
export class H264Mp4ToAnnexB {
  #sps:Uint8Array=new Uint8Array(0);
  #pps:Uint8Array=new Uint8Array(0);
  #lengthSize=0;
  #newIdr=false;
  #idrSpsSeen=false;
  #idrPpsSeen=false;
  #extradataParsed=false;
  #outputExtradata:Uint8Array|null=null;
  readonly #maxOutputBytes:number;
  /** av_log warnings in emission order (missing SPS/PPS); the filter continues after each. */
  readonly warnings:string[]=[];

  constructor(extradata:Uint8Array|null,options:H264Mp4ToAnnexBOptions){
    if(!Number.isSafeInteger(options.maxOutputBytes)||options.maxOutputBytes<1)throw new RangeError('Invalid h264_mp4toannexb output budget');
    this.#maxOutputBytes=options.maxOutputBytes;
    const extra=extradata??new Uint8Array(0),size=extra.length;
    if(!size||size>=3&&extra[0]===0&&extra[1]===0&&extra[2]===1||size>=4&&extra[0]===0&&extra[1]===0&&extra[2]===0&&extra[3]===1){
      // "The input looks like it is Annex B already": packets pass through untouched.
      this.#outputExtradata=size?new Uint8Array(extra):null;
      return;
    }
    this.#outputExtradata=this.#extradataToAnnexB(extra);
  }

  /** False when init found no AVCC extradata: every packet passes through unchanged. */
  get converting():boolean{return this.#extradataParsed;}
  /** par_out->extradata: the Annex B parameter sets, or the input extradata when it passes through. */
  get outputExtradata():Uint8Array|null{return this.#outputExtradata?new Uint8Array(this.#outputExtradata):null;}
  /** The NAL length size of the last parsed AVCC record (0 before any). */
  get lengthSize():number{return this.#lengthSize;}

  /** h264_extradata_to_annexb: rebuilds SPS/PPS with start codes from an AVCDecoderConfigurationRecord. */
  #extradataToAnnexB(extradata:Uint8Array):Uint8Array{
    const size=extradata.length;
    if(size<7)throw new H264BitstreamFilterError(`Invalid extradata size: ${size}`);
    const data=new Uint8Array(size+PADDING);data.set(extradata);
    let p=4;
    const lengthSize=(data[p++]!&3)+1;
    let unitNb=data[p++]!&0x1f,spsDone=0,total=0,ppsOffset=0,jump=unitNb===0;
    const chunks:Uint8Array[]=[];
    for(;;){
      if(!jump){
        // while (unit_nb--)
        if(unitNb===0)break;
        unitNb--;
        const unitSize=(data[p]!<<8)|data[p+1]!;p+=2;
        total+=unitSize+4;
        if(size-p<unitSize+(spsDone?0:1))throw new H264BitstreamFilterError('Global extradata truncated, corrupted stream or invalid MP4/AVCC bitstream');
        if(total>this.#maxOutputBytes)throw new H264BitstreamFilterError('h264_mp4toannexb extradata exceeds the allocation budget','resource-limit');
        chunks.push(START_CODE,data.slice(p,p+unitSize));p+=unitSize;
      }
      jump=false;
      // pps: the PPS count follows the last SPS (or the zero SPS count).
      if(unitNb===0&&spsDone++===0){unitNb=data[p++]!;ppsOffset=total;}
    }
    const out=concat(chunks,total);
    if(ppsOffset)this.#sps=out.slice(0,ppsOffset);
    else this.warnings.push('Warning: SPS NALU missing or invalid. The resulting stream may not play.');
    if(ppsOffset<total)this.#pps=out.slice(ppsOffset,total);
    else this.warnings.push('Warning: PPS NALU missing or invalid. The resulting stream may not play.');
    this.#lengthSize=lengthSize;
    this.#newIdr=true;this.#idrSpsSeen=false;this.#idrPpsSeen=false;this.#extradataParsed=true;
    return out;
  }

  /** The NAL size prefix at `offset`, reading the zero padding past the end of the packet. */
  #nalSize(packet:Uint8Array,offset:number):number{let size=0;for(let i=0;i<this.#lengthSize;i++)size=size*256+at(packet,offset+i);return size;}

  /** h264_mp4toannexb_filter_ps: in-band SPS/PPS replace the saved sets (several in one packet are concatenated). */
  #filterPs(packet:Uint8Array):void{
    let buf=0,spsCount=0,ppsCount=0;const end=packet.length;
    do{
      const nalSize=this.#nalSize(packet,buf);buf+=this.#lengthSize;
      if(nalSize>end-buf)throw new H264BitstreamFilterError('Invalid h264_mp4toannexb NAL size');
      if(!nalSize)continue;
      const type=packet[buf]!&0x1f,nal=packet.subarray(buf,buf+nalSize);
      if(type===NAL_SPS){this.#sps=spsCount?concat([this.#sps,START_CODE,nal],this.#sps.length+4+nalSize):concat([START_CODE,nal],4+nalSize);spsCount++;}
      else if(type===NAL_PPS){this.#pps=ppsCount?concat([this.#pps,START_CODE,nal],this.#pps.length+4+nalSize):concat([START_CODE,nal],4+nalSize);ppsCount++;}
      buf+=nalSize;
    }while(buf<end);
  }

  /**
   * h264_mp4toannexb_filter for one packet. `newExtradata` is AV_PKT_DATA_NEW_EXTRADATA side data; an AVCC record there is
   * parsed first. Returns the Annex B packet (the input itself when no extradata was parsed).
   */
  filter(packet:Uint8Array,newExtradata?:Uint8Array):Uint8Array{
    if(newExtradata&&newExtradata.length&&newExtradata[0]===1)this.#extradataToAnnexB(newExtradata);
    if(!this.#extradataParsed)return packet;
    this.#filterPs(packet);
    let buf=0,newIdr=this.#newIdr,spsSeen=this.#idrSpsSeen,ppsSeen=this.#idrPpsSeen,outSize=0;
    const end=packet.length,chunks:Uint8Array[]=[];
    // LOG_ONCE: each warning is logged once per packet, and only when the packet succeeds.
    const warnOnce=new Set<string>(),warn=(message:string)=>warnOnce.add(message);
    // count_or_copy: out-of-band sets carry their start codes; in-band sets and the first unit get four bytes, others three.
    const emit=(data:Uint8Array,ps:-1|0|1)=>{
      const startCode=ps===-1?0:ps===1||outSize===0?4:3;
      if(startCode===4)chunks.push(START_CODE);else if(startCode===3)chunks.push(START_CODE.subarray(1));
      chunks.push(data);outSize+=startCode+data.length;
      if(outSize>this.#maxOutputBytes)throw new H264BitstreamFilterError('h264_mp4toannexb packet exceeds the allocation budget','resource-limit');
    };
    do{
      const nalSize=this.#nalSize(packet,buf);buf+=this.#lengthSize;
      if(nalSize>end-buf)throw new H264BitstreamFilterError('Invalid h264_mp4toannexb NAL size');
      if(!nalSize)continue;
      const type=packet[buf]!&0x1f;
      if(type===NAL_SPS){spsSeen=newIdr=true;}
      else if(type===NAL_PPS){
        ppsSeen=newIdr=true;
        // If SPS has not been seen yet, prepend the AVCC one to PPS.
        if(!spsSeen){
          if(!this.#sps.length)warn('SPS not present in the stream, nor in AVCC, stream may be unreadable');
          else{emit(this.#sps,-1);spsSeen=true;}
        }
      }
      // A new IDR picture following an IDR picture: first_mb_in_slice 0 (the top bit of the byte after the header).
      if(!newIdr&&type===NAL_IDR_SLICE&&(at(packet,buf+1)&0x80))newIdr=true;
      // A buffering period SEI without a corresponding SPS/PPS gets the saved sets first.
      if(type===NAL_SEI&&at(packet,buf+1)===SEI_TYPE_BUFFERING_PERIOD&&!spsSeen&&!ppsSeen){
        if(this.#sps.length){emit(this.#sps,-1);spsSeen=true;}
        if(this.#pps.length){emit(this.#pps,-1);ppsSeen=true;}
      }
      // Prepend to the first type 5 NAL unit of an IDR picture when no SPS/PPS is present already.
      if(newIdr&&type===NAL_IDR_SLICE&&!spsSeen&&!ppsSeen){
        if(this.#sps.length)emit(this.#sps,-1);
        if(this.#pps.length)emit(this.#pps,-1);
        newIdr=false;
      }else if(newIdr&&type===NAL_IDR_SLICE&&spsSeen&&!ppsSeen){
        // Only the SPS was seen: insert the PPS as well.
        if(!this.#pps.length)warn('PPS not present in the stream, nor in AVCC, stream may be unreadable');
        else emit(this.#pps,-1);
      }
      emit(packet.subarray(buf,buf+nalSize),type===NAL_SPS||type===NAL_PPS?1:0);
      if(type===NAL_SLICE){newIdr=true;spsSeen=false;ppsSeen=false;}
      buf+=nalSize;
    }while(buf<end);
    this.#newIdr=newIdr;this.#idrSpsSeen=spsSeen;this.#idrPpsSeen=ppsSeen;
    this.warnings.push(...warnOnce);
    return concat(chunks,outSize);
  }

  /** h264_mp4toannexb_flush (av_bsf_flush). */
  flush():void{this.#idrSpsSeen=false;this.#idrPpsSeen=false;this.#newIdr=this.#extradataParsed;}
}
