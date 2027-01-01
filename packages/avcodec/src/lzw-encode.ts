// SPDX-License-Identifier: LGPL-2.1-or-later
// GIF-mode, little-endian LZW compression adapted from pinned libavcodec/lzwenc.c
// (ff_lzw_encode_init, ff_lzw_encode, ff_lzw_encode_flush) and the put_bits_le
// writer of put_bits.h. Copyright (c) 2007 Bartlomiej Wolowiec. See NOTICE-GIF.

const maxBits=12,hashSize=16411,hashShift=6,prefixEmpty=-1,prefixFree=-2;
export class LzwEncodeError extends Error {}
/**
 * One LZW encoder: the 16411-entry open-addressed hash table of lzwenc.c with its
 * hash/hashNext/hashOffset probing, the GIF variant's late code-width increase
 * (tabsize >= (1 << bits) + 1) and the table clear at 4095 codes. Codes are
 * written least-significant bit first into a fixed output buffer, as put_bits_le does.
 */
export class LzwEncoder {
 private readonly hashPrefix=new Int32Array(hashSize);
 private readonly code=new Int32Array(hashSize);
 private readonly suffix=new Uint8Array(hashSize);
 private tabsize=0;private bits=9;private readonly maxcode=1<<maxBits;
 private lastCode=prefixEmpty;
 private output:Uint8Array=new Uint8Array(0);private bufsize=0;
 private position=0;private bitBuffer=0;private bitCount=0;private outputBytes=0;
 /** ff_lzw_encode_init(s, outbuf, outsize, 12, FF_LZW_GIF, 1). */
 init(output:Uint8Array):void{
  this.output=output;this.bufsize=output.length;this.position=0;this.bitBuffer=0;this.bitCount=0;
  this.outputBytes=0;this.lastCode=prefixEmpty;this.bits=9;
 }
 /** writeCode with put_bits_le: the value lands above the bits already queued. */
 private writeCode(value:number):void{
  this.bitBuffer+=value*2**this.bitCount;this.bitCount+=this.bits;
  while(this.bitCount>=8){this.emitByte(this.bitBuffer%256);this.bitBuffer=Math.floor(this.bitBuffer/256);this.bitCount-=8;}
 }
 private emitByte(value:number):void{
  if(this.position>=this.bufsize)throw new LzwEncodeError('LZW output buffer overflow');
  this.output[this.position++]=value;
 }
 private static hash(head:number,add:number):number{head^=add<<hashShift;if(head>=hashSize)head-=hashSize;return head;}
 private static hashNext(head:number,offset:number):number{head-=offset;if(head<0)head+=hashSize;return head;}
 private static hashOffset(head:number):number{return head?hashSize-head:1;}
 private findCode(c:number,prefix:number):number{
  let h=LzwEncoder.hash(Math.max(prefix,0),c);const offset=LzwEncoder.hashOffset(h);
  while(this.hashPrefix[h]!==prefixFree){
   if(this.suffix[h]===c&&this.hashPrefix[h]===prefix)return h;
   h=LzwEncoder.hashNext(h,offset);
  }
  return h;
 }
 private addCode(c:number,prefix:number,slot:number):void{
  this.code[slot]=this.tabsize;this.suffix[slot]=c;this.hashPrefix[slot]=prefix;
  this.tabsize++;
  if(this.tabsize>=(1<<this.bits)+1)this.bits++;
 }
 private clearTable():void{
  this.writeCode(256);this.bits=9;
  this.hashPrefix.fill(prefixFree);
  for(let i=0;i<256;i++){const h=LzwEncoder.hash(0,i);this.code[h]=i;this.suffix[h]=i;this.hashPrefix[h]=prefixEmpty;}
  this.tabsize=258;
 }
 /** put_bytes_count(&pb, 0) minus what was already reported: whole bytes, queued or stored. */
 private writtenBytes():number{const total=this.position+Math.floor(this.bitCount/8),result=total-this.outputBytes;this.outputBytes+=result;return result;}
 /** ff_lzw_encode: the number of bytes produced, or -1 when the input could overrun the output buffer. */
 encode(input:Uint8Array,offset:number,length:number):number{
  if(length*3>(this.bufsize-this.outputBytes)*2)return -1;
  if(this.lastCode===prefixEmpty)this.clearTable();
  for(let i=0;i<length;i++){
   const c=input[offset+i]!;let slot=this.findCode(c,this.lastCode);
   if(this.hashPrefix[slot]===prefixFree){
    this.writeCode(this.lastCode);this.addCode(c,this.lastCode,slot);slot=LzwEncoder.hash(0,c);
   }
   this.lastCode=this.code[slot]!;
   if(this.tabsize>=this.maxcode-1)this.clearTable();
  }
  return this.writtenBytes();
 }
 /** ff_lzw_encode_flush: the pending code, the end code, GIF's extra zero bit and the byte flush. */
 flush():number{
  if(this.lastCode!==-1)this.writeCode(this.lastCode);
  this.writeCode(257);
  this.bitCount+=1;
  while(this.bitCount>0){this.emitByte(this.bitBuffer%256);this.bitBuffer=Math.floor(this.bitBuffer/256);this.bitCount=Math.max(0,this.bitCount-8);}
  this.lastCode=-1;
  return this.writtenBytes();
 }
}
