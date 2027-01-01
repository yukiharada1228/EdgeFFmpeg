// SPDX-License-Identifier: LGPL-2.1-or-later
// Bit and NAL helpers shared by the H.264 and HEVC ports, adapted from the pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8): libavcodec/get_bits.h (the checked bit reader of arm64 builds),
// libavcodec/golomb.c/golomb.h (ff_golomb_vlc_len, ff_ue_golomb_vlc_code, the Exp-Golomb readers),
// libavcodec/h2645_parse.c (ff_h2645_extract_rbsp, get_nalsize) and libavcodec/utils.c avpriv_find_start_code.
// See ../../NOTICE-H264-PARSER-KEY-FRAME and ../../NOTICE-HEVC-PARSER.

const AVERROR_INVALIDDATA=-1094995529;
/** ff_golomb_vlc_len / ff_ue_golomb_vlc_code for the 9-bit windows with five or more leading zeros. */
const UE31_LONG_LEN=[19,17,15,15,13,13,13,13,11,11,11,11,11,11,11,11],UE31_LONG_CODE=[32,32,32,32,32,32,32,32,31,32,32,32,32,32,32,32];
export const av_log2=(value:number)=>value?31-Math.clz32(value):0;

/**
 * GetBitContext with CONFIG_SAFE_BITSTREAM_READER (index clamped to size_in_bits + 8) and the non-cached 32-bit reader of
 * arm64 builds. Bytes past `bytes` read as zero, which is the AV_INPUT_BUFFER_PADDING_SIZE padding; bytes past the NAL but
 * inside `bytes` are what the reference reads there too.
 */
export class BitReader {
  index=0;readonly plus8:number;
  constructor(private readonly bytes:Uint8Array,private readonly base:number,readonly sizeBits:number){this.plus8=sizeBits+8;}
  copy():BitReader{const other=new BitReader(this.bytes,this.base,this.sizeBits);other.index=this.index;return other;}
  private byte(at:number):number{return this.bytes[this.base+at]??0;}
  private rb32(at:number):number{return ((this.byte(at)<<24)|(this.byte(at+1)<<16)|(this.byte(at+2)<<8)|this.byte(at+3))>>>0;}
  /** UPDATE_CACHE + GET_CACHE: AV_RB32 << (index & 7); the low bits are zero, not the next bits. */
  private cache():number{return (this.rb32(this.index>>>3)<<(this.index&7))>>>0;}
  skip(count:number):void{this.index=Math.min(this.plus8,this.index+count);}
  left():number{return this.sizeBits-this.index;}
  /** get_bits for 1 <= count <= 25. */
  bits(count:number):number{const value=this.cache()>>>(32-count);this.skip(count);return value;}
  bit():number{const value=(this.byte(this.index>>>3)>>(7-(this.index&7)))&1;if(this.index<this.plus8)this.index++;return value;}
  showBit():number{return this.cache()>>>31;}
  /** get_bits_long through the 64-bit cache: exactly `count` bits (0..32). */
  long(count:number):number{
    if(!count)return 0;
    let value=0;for(let i=0;i<count;i++){const at=this.index+i;value=value*2+((this.byte(at>>>3)>>(7-(at&7)))&1);}
    this.skip(count);return value>>>0;
  }
  /** get_ue_golomb_long: unsigned. */
  ueLong():number{const log=31-av_log2(this.copy().long(32));this.index=Math.min(this.index+log,this.plus8);return (this.long(log+1)-1)>>>0;}
  seLong():number{const value=this.ueLong(),sign=(value&1)-1;return ((((value>>>1)^sign)+1)|0);}
  /** get_ue_golomb_31, with the table values for codes longer than nine bits. */
  ue31():number{
    const window=this.cache()>>>23;
    if(window<16){this.skip(UE31_LONG_LEN[window]!);return UE31_LONG_CODE[window]!;}
    const zeros=Math.clz32(window)-23,length=2*zeros+1;this.skip(length);return (window>>>(9-length))-1;
  }
  /** get_ue_golomb: AVERROR_INVALIDDATA for codes of thirteen or more leading zeros. */
  ue():number{
    const buf=this.cache();
    if(buf>=1<<27){const zeros=Math.clz32(buf),length=2*zeros+1;this.skip(length);return (buf>>>(32-length))-1;}
    const log=2*av_log2(buf)-31;this.skip(32-log);
    if(log<7)return AVERROR_INVALIDDATA;
    return (buf>>>log)-1;
  }
  /** get_se_golomb. */
  se():number{
    let buf=this.cache();
    if(buf>=1<<27){const zeros=Math.clz32(buf),length=2*zeros+1;this.skip(length);const code=(buf>>>(32-length))-1;return code&1?(code+1)/2:-(code/2);}
    const log=av_log2(buf);this.skip(31-log);buf=this.cache()>>>log;this.skip(32-log);
    const sign=-(buf&1);return (((buf>>>1)^sign)-sign)|0;
  }
}

/** ff_h2645_extract_rbsp with small padding: the escape-free bytes and how many source bytes the NAL used. */
export interface Rbsp {readonly bytes:Uint8Array;readonly base:number;readonly size:number;readonly consumed:number}
export function extractRbsp(source:Uint8Array,start:number,length:number):Rbsp{
  const at=(index:number)=>source[start+index]??0;
  let first=-1;
  for(let i=0;i+2<length;i++)if(at(i)===0&&at(i+1)===0&&(at(i+2)===1||at(i+2)===3)){first=i;break;}
  // No escape before the first start code (or none at all): the NAL is read in place.
  if(first<0)return {bytes:source,base:start,size:length,consumed:length};
  if(at(first+2)===1)return {bytes:source,base:start,size:first,consumed:first};
  const out=new Uint8Array(length);for(let i=0;i<first;i++)out[i]=at(i);
  let si=first,di=first;
  for(;;){
    if(si+2>=length){while(si<length)out[di++]=at(si++);break;}
    if(at(si+2)>3){out[di++]=at(si++);out[di++]=at(si++);}
    else if(at(si)===0&&at(si+1)===0&&at(si+2)!==0){if(at(si+2)===3){out[di++]=0;out[di++]=0;si+=3;continue;}break;}
    else out[di++]=at(si++);
  }
  return {bytes:out,base:0,size:di,consumed:si};
}

/** get_nalsize: the NAL size and the index after the size field, or null where Native breaks the NAL walk. */
export function nalSize(lengthSize:number,buf:Uint8Array,size:number,index:number):{size:number;index:number}|null{
  if(index>=size-lengthSize)return null;
  let value=0;for(let i=0;i<lengthSize;i++)value=((value<<8)|(buf[index++]??0))|0;
  if(value<=0||value>size-index)return null;
  return {size:value,index};
}
/** find_start_code: avpriv_find_start_code from `index` to next_avc + 1, minus one, capped at the buffer size. */
export function findStartCode(buf:Uint8Array,size:number,index:number,nextAvc:number):number{
  const at=(i:number)=>buf[i]??0,end=nextAvc+1;let p=index,state=0xffffffff;
  const done=(value:number)=>Math.min(value-1,size);
  if(p>=end)return done(end);
  for(let i=0;i<3;i++){const tmp=(state<<8)>>>0;state=(tmp+at(p++))>>>0;if(tmp===0x100||p===end)return done(p);}
  while(p<end){
    if(at(p-1)>1)p+=3;else if(at(p-2))p+=2;else if(at(p-3)|(at(p-1)-1))p++;else{p++;break;}
  }
  return done(Math.min(p,end));
}

