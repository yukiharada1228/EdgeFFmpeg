// SPDX-License-Identifier: LGPL-2.1-or-later
// Ogg page CRC (libavutil/crc.c AV_CRC_32_IEEE as oggenc.c/oggdec.c use it), libavcodec/xiph.c
// avpriv_split_xiph_headers and libavcodec/utils.c av_xiphlacing, from pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8). See ../../NOTICE-OGG.

const CRC_TABLE=(()=>{const table=new Uint32Array(256);for(let i=0;i<256;i++){let c=i<<24;for(let j=0;j<8;j++)c=c&0x80000000?(c<<1)^0x04c11db7:c<<1;table[i]=c>>>0;}return table;})();
/** CRC-32 with polynomial 0x04C11DB7, MSB first, no reflection or final xor: the checksum of an Ogg page (initial 0). */
export function oggCrc(data:Uint8Array,crc=0,start=0,end=data.length):number{
  let value=crc>>>0;
  for(let i=start;i<end;i++)value=((value<<8)^CRC_TABLE[((value>>>24)^data[i]!)&255]!)>>>0;
  return value;
}

/** avpriv_split_xiph_headers: the three header packets of Vorbis (first header size 30) or Theora (42) extradata. */
export function splitXiphHeaders(extradata:Uint8Array,firstHeaderSize:number):[Uint8Array,Uint8Array,Uint8Array]|null{
  const size=extradata.length;
  if(size>=6&&((extradata[0]!<<8)|extradata[1]!)===firstHeaderSize){
    let at=0,overall=6;const out:Uint8Array[]=[];
    for(let i=0;i<3;i++){
      // AV_RB16 reads inside the padded buffer; a length field past the data is read as zero padding.
      const length=((extradata[at]??0)<<8)|(extradata[at+1]??0);at+=2;
      if(overall>size-length)return null;
      out.push(extradata.subarray(at,at+length));at+=length;overall+=length;
    }
    return out as [Uint8Array,Uint8Array,Uint8Array];
  }
  if(size>=3&&size<0x7fffffff-0x1ff&&extradata[0]===2){
    let overall=3,at=1;const lengths=[0,0];
    for(let i=0;i<2;i++,at++){
      for(;overall<size&&extradata[at]===0xff;at++){lengths[i]!+=0xff;overall+=0xff+1;}
      lengths[i]!+=extradata[at]??0;overall+=extradata[at]??0;
      if(overall>size)return null;
    }
    const third=size-overall,first=at,second=first+lengths[0]!,last=second+lengths[1]!;
    return [extradata.subarray(first,second),extradata.subarray(second,last),extradata.subarray(last,last+third)];
  }
  return null;
}

/** av_xiphlacing: the lacing bytes of one length. */
export function xiphLacing(value:number):number[]{
  const out:number[]=[];
  while(value>=0xff){out.push(0xff);value-=0xff;}
  out.push(value);
  return out;
}
