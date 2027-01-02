// SPDX-License-Identifier: LGPL-2.1-or-later
// The big-endian GetBitContext of the pinned FFmpeg 9.0.2 libavcodec/get_bits.h as the WMA decoder uses it (the
// uncached reader with the checked index: every skip saturates at size_in_bits + 8, and reads past the end see the
// bytes that follow in the caller's buffer, then the zero padding). See ../../NOTICE-WMA.
import type {VlcTable} from './vlc.js';

export class WmaBitReader {
 private buffer:Uint8Array=new Uint8Array(0);private offset=0;
 index=0;sizeInBits=0;private sizePlus8=0;
 /** init_get_bits(gb, buffer + offset, bitSize). Bytes of `buffer` after the window stay readable, as in C. */
 init(buffer:Uint8Array,offset:number,bitSize:number):void{
  if(bitSize<0||bitSize>=2147483647-512)bitSize=0;
  this.buffer=buffer;this.offset=offset;this.index=0;this.sizeInBits=bitSize;this.sizePlus8=bitSize+8;
 }
 private byte(at:number):number{return this.buffer[this.offset+at]??0;}
 /** AV_RB32(buffer + (index >> 3)) << (index & 7): the 32-bit cache UPDATE_CACHE loads. */
 private cache(index:number):number{
  const at=index>>>3;
  return (((this.byte(at)<<24)|(this.byte(at+1)<<16)|(this.byte(at+2)<<8)|this.byte(at+3))<<(index&7))>>>0;
 }
 private advance(n:number):void{this.index=Math.min(this.sizePlus8,this.index+n);}
 /** get_bits(n), 1 <= n <= 25. */
 bits(n:number):number{const value=this.cache(this.index)>>>(32-n);this.advance(n);return value;}
 bit():number{
  const value=(this.byte(this.index>>>3)>>(7-(this.index&7)))&1;
  if(this.index<this.sizePlus8)this.index++;
  return value;
 }
 skip(n:number):void{this.advance(n);}
 left():number{return this.sizeInBits-this.index;}
 align():void{const n=-this.index&7;if(n)this.skip(n);}
 /** get_vlc2(gb, table, bits, max_depth) with GET_VLC's saturating skips. */
 vlc(table:VlcTable,bits:number,maxDepth:number):number{
  let idx=this.cache(this.index)>>>(32-bits),code=table.sym[idx]!,n=table.len[idx]!;
  if(maxDepth>1&&n<0){
   this.advance(bits);
   let nb=-n;
   idx=(this.cache(this.index)>>>(32-nb))+code;code=table.sym[idx]!;n=table.len[idx]!;
   if(maxDepth>2&&n<0){
    this.advance(nb);
    nb=-n;
    idx=(this.cache(this.index)>>>(32-nb))+code;code=table.sym[idx]!;n=table.len[idx]!;
   }
  }
  this.advance(n);
  return code;
 }
}
