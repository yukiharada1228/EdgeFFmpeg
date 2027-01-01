// SPDX-License-Identifier: LGPL-2.1-or-later
// The VP8 boolean (range) decoder, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/vpx_rac.h, vpx_rac.c (ff_vpx_init_range_decoder, vpx_rac_renorm, vpx_rac_get_prob, vpx_rac_is_end) and
// vp89_rac.h (vp89_rac_get, vp89_rac_get_uint, vp89_rac_get_tree). The aarch64 build uses these C paths.
// Reads follow the C pointer arithmetic over the whole packet: a partition's last 16-bit refill may read the first byte
// of the next partition or of the zeroed AV_INPUT_BUFFER_PADDING_SIZE tail, exactly like bytestream_get_be16.
// See ../../NOTICE-VP8-DECODER.

/** ff_vpx_norm_shift: the renormalisation shift for each range value. */
const NORM_SHIFT=new Uint8Array(256);
for(let i=0;i<256;i++)NORM_SHIFT[i]=i===0?8:7-Math.floor(Math.log2(i));

export class Vp8RangeCoder{
  high=255;
  /** Stored negated like the C field (negative values count the buffered bits). */
  bits=-16;
  codeWord=0;
  endReached=0;
  pos=0;
  end=0;
  constructor(readonly buffer:Uint8Array){}

  /** ff_vpx_init_range_decoder on buffer[start, start+size); false for an empty partition (AVERROR_INVALIDDATA). */
  init(start:number,size:number):boolean{
    this.high=255;this.bits=-16;this.pos=start;this.end=start+size;this.endReached=0;
    if(size<1)return false;
    const b=this.buffer;
    this.codeWord=((b[start]??0)<<16|(b[start+1]??0)<<8|(b[start+2]??0))>>>0;
    this.pos=start+3;
    return true;
  }

  copyFrom(other:Vp8RangeCoder):void{
    this.high=other.high;this.bits=other.bits;this.codeWord=other.codeWord;this.endReached=other.endReached;this.pos=other.pos;this.end=other.end;
  }

  /** vpx_rac_is_end: counts checks made after the data ran out; more than ten is an error. */
  isEnd():boolean{
    if(this.end<=this.pos&&this.bits>=0)this.endReached++;
    return this.endReached>10;
  }

  /** vpx_rac_renorm: returns the renormalised code word (the caller stores it back). */
  renorm():number{
    const shift=NORM_SHIFT[this.high]!;
    let bits=this.bits,codeWord=this.codeWord;
    this.high<<=shift;
    codeWord=(codeWord<<shift)>>>0;
    bits+=shift;
    if(bits>=0&&this.pos<this.end){
      const b=this.buffer,p=this.pos;
      codeWord=(codeWord|(((b[p]??0)<<8|(b[p+1]??0))<<bits))>>>0;
      this.pos=p+2;
      bits-=16;
    }
    this.bits=bits;
    return codeWord;
  }

  /** vpx_rac_get_prob (and the identical branchy variant). */
  getProb(prob:number):number{
    const codeWord=this.renorm();
    const low=1+(((this.high-1)*prob)>>8);
    const lowShift=(low<<16)>>>0;
    if(codeWord>=lowShift){this.high-=low;this.codeWord=(codeWord-lowShift)>>>0;return 1;}
    this.high=low;this.codeWord=codeWord;return 0;
  }

  /** vp89_rac_get: an equiprobable bit through vpx_rac_get_prob(c, 128). */
  get():number{return this.getProb(128);}

  /** vp89_rac_get_uint: bits most significant first. */
  getUint(bits:number):number{
    let value=0;
    while(bits--)value=(value<<1)|this.getProb(128);
    return value;
  }

  /** vp89_rac_get_tree over a tree of [left,right] entries (leaves are negated). */
  getTree(tree:readonly (readonly [number,number])[],probs:ArrayLike<number>,offset=0):number{
    let i=0;
    do{i=tree[i]![this.getProb(probs[offset+i]!)]!;}while(i>0);
    return -i;
  }
}

/** vp8_rac_get_sint: a flag, a magnitude of `bits` bits, then a sign. */
export function racGetSint(c:Vp8RangeCoder,bits:number):number{
  if(!c.get())return 0;
  const v=c.getUint(bits);
  return c.get()?-v:v;
}

/** vp8_rac_get_nn: a 7-bit probability, never zero. */
export function racGetNn(c:Vp8RangeCoder):number{
  const v=c.getUint(7)<<1;
  return v+(v?0:1);
}
