/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/get_bits.h adaptation: the checked
 * big-endian reader (index clamped to size_in_bits + 8, reads may look at the
 * bytes that follow in the owning buffer). See ../../NOTICE-AC3.
 */
export class BitReader {
 index=0;
 private buffer:Uint8Array;private start=0;private sizePlus8=0;
 constructor(buffer:Uint8Array,start:number,bytes:number,bits=bytes*8){this.buffer=buffer;this.reset(buffer,start,bytes,bits);}
 /** init_get_bits(buffer + start, bits); bytes only documents the owner's valid extent. */
 reset(buffer:Uint8Array,start:number,bytes:number,bits=bytes*8):void{this.buffer=buffer;this.start=start;this.index=0;this.sizePlus8=bits+8;}
 get sizeInBits():number{return this.sizePlus8-8;}
 private byte(at:number):number{return this.buffer[this.start+at]??0;}
 /** AV_RB32(buffer + (index >> 3)) << (index & 7) >> (32 - n), for n <= 25. */
 private peek(n:number):number{const at=this.index>>3,word=((this.byte(at)<<24)|(this.byte(at+1)<<16)|(this.byte(at+2)<<8)|this.byte(at+3))>>>0;return ((word<<(this.index&7))>>>0)>>>(32-n);}
 private skipCounter(n:number){this.index=Math.min(this.sizePlus8,this.index+n);}
 bits(n:number):number{const value=this.peek(n);this.skipCounter(n);return value;}
 sbits(n:number):number{const at=this.index>>3,word=((this.byte(at)<<24)|(this.byte(at+1)<<16)|(this.byte(at+2)<<8)|this.byte(at+3))|0;const value=(word<<(this.index&7))>>(32-n);this.skipCounter(n);return value;}
 bit():number{const value=(this.byte(this.index>>3)<<(this.index&7)&0xff)>>7;if(this.index<this.sizePlus8)this.index++;return value;}
 skip(n:number):void{this.skipCounter(n);}
 skipLong(n:number):void{this.index+=Math.max(-this.index,Math.min(n,this.sizePlus8-this.index));}
 /** show_bits_long(n), 16 < n <= 32: the 64-bit cache view, without consuming. */
 showLong(n:number):number{const saved=this.index,high=this.peek(16);this.index+=16;const low=this.peek(n-16);this.index=saved;return high*2**(n-16)+low;}
}
