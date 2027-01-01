// SPDX-License-Identifier: LGPL-2.1-or-later; see ../../NOTICE-FLAC-ENCODER.
/* Scoped port of pinned FFmpeg 946fcce0 libavcodec/put_bits.h (MSB-first writer), libavutil/crc.c
 * (AV_CRC_8_ATM, AV_CRC_16_ANSI as FLAC uses them) and libavutil/md5.c. */
/** MSB-first bit writer into a caller-sized buffer; overflowing it is an encoder bug. */
export class BitWriter {
 private acc=0;private count=0;private position=0;
 constructor(readonly buffer:Uint8Array){}
 /** put_bits for 0 <= n <= 32; value is taken modulo 2^n. */
 put(n:number,value:number):void{
  if(n>24){this.put(n-16,Math.floor(value/65536)%65536>>>0);this.put(16,value&65535);return;}
  if(n===0)return;
  this.acc=(this.acc<<n)|(value&((1<<n)-1));this.count+=n;
  while(this.count>=8){this.count-=8;if(this.position>=this.buffer.length)throw new RangeError('FLAC frame buffer overflow');this.buffer[this.position++]=(this.acc>>>this.count)&255;}
  this.acc&=(1<<this.count)-1;
 }
 /** put_sbits: low n bits of a signed value. */
 putSigned(n:number,value:number):void{this.put(n,n===32?value>>>0:value&(2**n-1));}
 /** n zero bits. */
 zeros(n:number):void{while(n>24){this.put(24,0);n-=24;}this.put(n,0);}
 /** flush_put_bits: pad the partial byte with zeros. */
 flush():void{if(this.count){this.put(8-this.count,0);}}
 /** put_bytes_output after a flush. */
 get bytes():number{return this.position;}
}
const crc8Table=(()=>{const table=new Uint8Array(256);for(let i=0;i<256;i++){let c=i;for(let k=0;k<8;k++)c=c&128?((c<<1)^7)&255:(c<<1)&255;table[i]=c;}return table;})();
const crc16Table=(()=>{const table=new Uint16Array(256);for(let i=0;i<256;i++){let c=i<<8;for(let k=0;k<8;k++)c=c&32768?((c<<1)^0x8005)&65535:(c<<1)&65535;table[i]=c;}return table;})();
/** av_crc(AV_CRC_8_ATM, 0, ...): polynomial 0x07, MSB first. */
export function crc8(data:Uint8Array,end:number):number{let c=0;for(let i=0;i<end;i++)c=crc8Table[c^data[i]!]!;return c;}
/** av_bswap16(av_crc(AV_CRC_16_ANSI, 0, ...)): the FLAC frame footer, polynomial 0x8005 MSB first. */
export function crc16(data:Uint8Array,end:number):number{let c=0;for(let i=0;i<end;i++)c=((c<<8)&65535)^crc16Table[(c>>>8)^data[i]!]!;return c;}
const md5Shift=[7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21],md5K=Uint32Array.from({length:64},(_,i)=>Math.floor(Math.abs(Math.sin(i+1))*2**32));
/** Incremental av_md5. */
export class Md5 {
 private readonly h=new Uint32Array([0x67452301,0xefcdab89,0x98badcfe,0x10325476]);private readonly block=new Uint8Array(64);private readonly view=new DataView(this.block.buffer);private used=0;private length=0;
 update(data:Uint8Array):void{
  this.length+=data.length;
  for(let offset=0;offset<data.length;){const count=Math.min(64-this.used,data.length-offset);this.block.set(data.subarray(offset,offset+count),this.used);this.used+=count;offset+=count;if(this.used===64){this.compress();this.used=0;}}
 }
 final():Uint8Array{
  const bits=BigInt(this.length)*8n;this.block[this.used++]=0x80;
  if(this.used>56){this.block.fill(0,this.used);this.compress();this.used=0;}
  this.block.fill(0,this.used,56);this.view.setBigUint64(56,bits&0xffffffffffffffffn,true);this.compress();
  const out=new Uint8Array(16),view=new DataView(out.buffer);for(let i=0;i<4;i++)view.setUint32(i*4,this.h[i]!,true);return out;
 }
 private compress():void{
  let a=this.h[0]!,b=this.h[1]!,c=this.h[2]!,d=this.h[3]!;
  for(let i=0;i<64;i++){
   const round=i>>4,f=round===0?(b&c)|(~b&d):round===1?(d&b)|(~d&c):round===2?b^c^d:c^(b|~d),g=round===0?i:round===1?(5*i+1)&15:round===2?(3*i+5)&15:(7*i)&15;
   const sum=(a+f+md5K[i]!+this.view.getUint32(g*4,true))>>>0,shift=md5Shift[round*4+(i&3)]!;
   a=d;d=c;c=b;b=(b+((sum<<shift)|(sum>>>(32-shift))))>>>0;
  }
  this.h[0]=this.h[0]!+a;this.h[1]=this.h[1]!+b;this.h[2]=this.h[2]!+c;this.h[3]=this.h[3]!+d;
 }
}
