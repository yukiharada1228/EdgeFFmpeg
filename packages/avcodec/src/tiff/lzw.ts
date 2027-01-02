// SPDX-License-Identifier: LGPL-2.1-or-later
// TIFF-mode LZW adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/lzw.c
// (ff_lzw_decode_init/ff_lzw_decode with FF_LZW_TIFF: most-significant-bit-first codes and the early code-width
// change, extra_slot = 1) and libavcodec/lzwenc.c (ff_lzw_encode_init/ff_lzw_encode/ff_lzw_encode_flush with
// FF_LZW_TIFF, big-endian put_bits). lzw.c: Copyright (c) 2003 Fabrice Bellard, (c) 2006 Konstantin Shishkov;
// lzwenc.c: Copyright (c) 2007 Bartlomiej Wolowiec. See ../../NOTICE-TIFF.
const LZW_MAXBITS=12,LZW_SIZTABLE=1<<LZW_MAXBITS;
const MASK=[0x0000,0x0001,0x0003,0x0007,0x000f,0x001f,0x003f,0x007f,0x00ff,0x01ff,0x03ff,0x07ff,0x0fff,0x1fff,0x3fff,0x7fff,0xffff] as const;

/** One LZWState in FF_LZW_TIFF mode; the code tables persist across ff_lzw_decode_init calls as in tiff.c's context. */
export class TiffLzwDecoder {
 private data:Uint8Array=new Uint8Array(0);private at=0;private end=0;
 private bbits=0;private bbuf=0;private cursize=0;private curmask=0;private codesize=0;
 private clearCode=0;private endCode=0;private newcodes=0;private topSlot=0;private slot=0;private fc=-1;private oc=-1;private sp=0;
 // Chains are bounded by the 12-bit table (at most 4096 - 258 + 2 entries); two spare bytes as in the GIF port.
 private readonly stack=new Uint8Array(LZW_SIZTABLE+2);private readonly suffix=new Uint8Array(LZW_SIZTABLE);private readonly prefix=new Uint16Array(LZW_SIZTABLE);
 /** bytestream2_get_byte: zero once the window is exhausted. */
 private byte():number{return this.at<this.end?this.data[this.at++]!:0;}
 /** ff_lzw_decode_init(s, csize, buf, size, FF_LZW_TIFF); false for the -1 of csize outside [1, 11]. */
 init(codeSize:number,data:Uint8Array,offset:number,length:number):boolean{
  if(codeSize<1||codeSize>=LZW_MAXBITS)return false;
  this.data=data;this.at=offset;this.end=offset+Math.max(0,length);this.bbuf=0;this.bbits=0;
  this.codesize=codeSize;this.cursize=codeSize+1;this.curmask=MASK[this.cursize]!;this.topSlot=1<<this.cursize;
  this.clearCode=1<<codeSize;this.endCode=this.clearCode+1;this.slot=this.newcodes=this.clearCode+2;this.oc=this.fc=-1;this.sp=0;
  return true;
 }
 /** lzw_get_code, TIFF branch (unsigned 32-bit bit buffer). */
 private code():number{
  if(this.bbits<this.cursize&&this.end-this.at<=0)return this.endCode;
  while(this.bbits<this.cursize){this.bbuf=((this.bbuf<<8)|this.byte())>>>0;this.bbits+=8;}
  const c=this.bbuf>>>(this.bbits-this.cursize);
  this.bbits-=this.cursize;
  return c&this.curmask;
 }
 /** ff_lzw_decode: writes up to length bytes at output[offset...] and returns the decoded count. */
 decode(output:Uint8Array,offset:number,length:number):number{
  if(this.endCode<0)return 0;
  let l=length,sp=this.sp,oc=this.oc,fc=this.fc,out=offset;const stack=this.stack;
  for(;;){
   while(sp>0){output[out++]=stack[--sp]!;if(--l===0){this.sp=sp;this.oc=oc;this.fc=fc;return length-l;}}
   const c=this.code();
   if(c===this.endCode)break;
   if(c===this.clearCode){this.cursize=this.codesize+1;this.curmask=MASK[this.cursize]!;this.slot=this.newcodes;this.topSlot=1<<this.cursize;fc=oc=-1;continue;}
   let code=c;
   if(code===this.slot&&fc>=0){stack[sp++]=fc;code=oc;}
   else if(code>=this.slot)break;
   while(code>=this.newcodes){stack[sp++]=this.suffix[code]!;code=this.prefix[code]!;}
   stack[sp++]=code;
   if(this.slot<this.topSlot&&oc>=0){this.suffix[this.slot]=code;this.prefix[this.slot++]=oc;}
   fc=code;oc=c;
   // extra_slot = 1 in TIFF mode: the code width grows one code early.
   if(this.slot>=this.topSlot-1&&this.cursize<LZW_MAXBITS){this.topSlot<<=1;this.curmask=MASK[++this.cursize]!;}
  }
  this.endCode=-1;this.sp=sp;this.oc=oc;this.fc=fc;return length-l;
 }
}

const HASH_SIZE=16411,HASH_SHIFT=6,PREFIX_EMPTY=-1,PREFIX_FREE=-2,CLEAR_CODE=256,END_CODE=257;
export class TiffLzwEncodeError extends Error {}
/**
 * One LZWEncodeState in FF_LZW_TIFF mode with maxbits 12: the 16411-entry open-addressed hash table, the code width
 * increase at tabsize >= 1 << bits, the table clear at 4095 codes and most-significant-bit-first codes written into the
 * caller's buffer from `offset` (init_put_bits over the rest of the packet).
 */
export class TiffLzwEncoder {
 private readonly hashPrefix=new Int32Array(HASH_SIZE);private readonly codes=new Int32Array(HASH_SIZE);private readonly suffix=new Uint8Array(HASH_SIZE);
 private tabsize=0;private bits=9;private lastCode=PREFIX_EMPTY;
 private output:Uint8Array=new Uint8Array(0);private start=0;private bufsize=0;private position=0;private acc=0;private pending=0;private outputBytes=0;
 /** ff_lzw_encode_init(s, outbuf, outsize, 12, FF_LZW_TIFF, 0). */
 init(output:Uint8Array,offset:number,size:number):void{
  this.output=output;this.start=offset;this.position=offset;this.bufsize=size;this.acc=0;this.pending=0;this.outputBytes=0;this.lastCode=PREFIX_EMPTY;this.bits=9;
 }
 private emit(value:number):void{
  if(this.position-this.start>=this.bufsize)throw new TiffLzwEncodeError('LZW put_bits buffer too small');
  this.output[this.position++]=value;
 }
 /** put_bits (big endian): the code lands below the bits already queued. */
 private writeCode(value:number):void{
  this.acc=(this.acc<<this.bits)|value;this.pending+=this.bits;
  while(this.pending>=8){this.pending-=8;this.emit((this.acc>>>this.pending)&0xff);}
  this.acc&=(1<<this.pending)-1;
 }
 private static hash(head:number,add:number):number{head^=add<<HASH_SHIFT;if(head>=HASH_SIZE)head-=HASH_SIZE;return head;}
 private static hashNext(head:number,offset:number):number{head-=offset;if(head<0)head+=HASH_SIZE;return head;}
 private static hashOffset(head:number):number{return head?HASH_SIZE-head:1;}
 private findCode(c:number,prefix:number):number{
  let h=TiffLzwEncoder.hash(Math.max(prefix,0),c);const offset=TiffLzwEncoder.hashOffset(h);
  while(this.hashPrefix[h]!==PREFIX_FREE){
   if(this.suffix[h]===c&&this.hashPrefix[h]===prefix)return h;
   h=TiffLzwEncoder.hashNext(h,offset);
  }
  return h;
 }
 private addCode(c:number,prefix:number,slot:number):void{
  this.codes[slot]=this.tabsize;this.suffix[slot]=c;this.hashPrefix[slot]=prefix;
  this.tabsize++;
  if(this.tabsize>=1<<this.bits)this.bits++;
 }
 private clearTable():void{
  this.writeCode(CLEAR_CODE);this.bits=9;
  this.hashPrefix.fill(PREFIX_FREE);
  for(let i=0;i<256;i++){const h=TiffLzwEncoder.hash(0,i);this.codes[h]=i;this.suffix[h]=i;this.hashPrefix[h]=PREFIX_EMPTY;}
  this.tabsize=258;
 }
 /** writtenBytes: put_bytes_count(&pb, 0) minus what was already reported. */
 private writtenBytes():number{const total=this.position-this.start,result=total-this.outputBytes;this.outputBytes+=result;return result;}
 /** ff_lzw_encode: bytes produced, or -1 when the input could overrun the output buffer. */
 encode(input:Uint8Array,offset:number,length:number):number{
  if(length*3>(this.bufsize-this.outputBytes)*2)return -1;
  if(this.lastCode===PREFIX_EMPTY)this.clearTable();
  for(let i=0;i<length;i++){
   const c=input[offset+i]!;let slot=this.findCode(c,this.lastCode);
   if(this.hashPrefix[slot]===PREFIX_FREE){this.writeCode(this.lastCode);this.addCode(c,this.lastCode,slot);slot=TiffLzwEncoder.hash(0,c);}
   this.lastCode=this.codes[slot]!;
   if(this.tabsize>=(1<<LZW_MAXBITS)-1)this.clearTable();
  }
  return this.writtenBytes();
 }
 /** ff_lzw_encode_flush: the pending code, the end code and flush_put_bits (zero padding to a byte). */
 flush():number{
  if(this.lastCode!==-1)this.writeCode(this.lastCode);
  this.writeCode(END_CODE);
  if(this.pending>0){this.emit((this.acc<<(8-this.pending))&0xff);this.pending=0;this.acc=0;}
  this.lastCode=-1;
  return this.writtenBytes();
 }
}
