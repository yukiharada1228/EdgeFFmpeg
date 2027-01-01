import type {CodeBook} from './tables.js';
/** libavcodec/get_bits.h with CONFIG_SAFE_BITSTREAM_READER: the index
 * saturates at size + 8 bits and bytes past the supplied view read as zero
 * (the packet padding). `offset` mirrors GetBitContext.buffer arithmetic. */
export class BitReader {
 data:Uint8Array=new Uint8Array(0);offset=0;sizeInBits=0;sizePlus8=0;index=0;valid=false;
 init(data:Uint8Array,offset:number,bitSize:number):void{
  if(bitSize>=0x7fffffff-64*8||bitSize<0||offset<0){this.data=new Uint8Array(0);this.offset=0;this.sizeInBits=0;this.sizePlus8=8;this.index=0;this.valid=false;return;}
  this.data=data;this.offset=offset;this.sizeInBits=bitSize;this.sizePlus8=bitSize+8;this.index=0;this.valid=true;
 }
 copyFrom(other:BitReader):void{this.data=other.data;this.offset=other.offset;this.sizeInBits=other.sizeInBits;this.sizePlus8=other.sizePlus8;this.index=other.index;this.valid=other.valid;}
 private byte(position:number):number{const at=this.offset+position;return at>=0&&at<this.data.length?this.data[at]!:0;}
 get count():number{return this.index;}
 get left():number{return this.sizeInBits-this.index;}
 getBits(n:number):number{
  const index=this.index,at=index>>>3;
  const cache=((this.byte(at)<<24)|(this.byte(at+1)<<16)|(this.byte(at+2)<<8)|this.byte(at+3))>>>0;
  const shifted=(cache*2**(index&7))%4294967296;
  this.index=Math.min(this.sizePlus8,index+n);
  return Math.floor(shifted/2**(32-n));
 }
 getBitsz(n:number):number{return n?this.getBits(n):0;}
 getBits1():number{const index=this.index,result=(this.byte(index>>>3)<<(index&7)&0xff)>>7;if(index<this.sizePlus8)this.index=index+1;return result;}
 skipBits(n:number):void{this.index=Math.min(this.sizePlus8,this.index+n);}
 skipBitsLong(n:number):void{this.index+=Math.min(Math.max(n,-this.index),this.sizePlus8-this.index);}
 align():void{const n=-this.index&7;if(n)this.skipBits(n);}
 /** get_vlc2 over a complete code book: consumes exactly the code length. */
 readCode(book:CodeBook):number{
  const tree=book.tree;let node=0,index=this.index,length=0;
  for(;;){
   const bit=(this.byte(index>>>3)<<(index&7)&0xff)>>7,next=tree[node+bit]!;index++;length++;
   if(next<0){this.index=Math.min(this.sizePlus8,this.index+length);return -1-next;}
   if(next===0)throw new Error('Invalid MP3 Huffman code');
   node=next;
  }
 }
}
