// SPDX-License-Identifier: LGPL-2.1-or-later
// GIF-mode LZW decoding ported from pinned FFmpeg libavcodec/lzw.c
// (Fabrice Bellard, Konstantin Shishkov). See NOTICE-GIF for provenance.
// The TIFF bit order is not ported: only ff_lzw_decode_init(..., FF_LZW_GIF).
const LZW_MAXBITS=12,LZW_SIZTABLE=1<<LZW_MAXBITS;
const MASK=[0x0000,0x0001,0x0003,0x0007,0x000f,0x001f,0x003f,0x007f,0x00ff,0x01ff,0x03ff,0x07ff,0x0fff,0x1fff,0x3fff,0x7fff,0xffff] as const;
/** One reusable LZWState, as gifdec.c keeps for the decoder's lifetime. */
export class GifLzwDecoder {
 private data:Uint8Array=new Uint8Array(0);private start=0;private end=0;private at=0;
 private bbits=0;private bbuf=0;private cursize=0;private curmask=0;private codesize=0;
 private clearCode=0;private endCode=0;private newcodes=0;private topSlot=0;private slot=0;private fc=-1;private oc=-1;private sp=0;private bs=0;
 // Two spare stack bytes keep a malformed-chain overrun inside the typed array.
 private readonly stack=new Uint8Array(LZW_SIZTABLE+2);private readonly suffix=new Uint8Array(LZW_SIZTABLE);private readonly prefix=new Uint16Array(LZW_SIZTABLE);
 /** bytestream2_get_byte: zero without advancing once the window is exhausted. */
 private byte():number{return this.at<this.end?this.data[this.at++]!:0;}
 /** ff_lzw_decode_init; false mirrors its -1 return for csize outside [1,11]. */
 init(codeSize:number,data:Uint8Array,offset:number,length:number):boolean{
  if(codeSize<1||codeSize>=LZW_MAXBITS)return false;
  this.data=data;this.start=offset;this.end=offset+Math.max(0,length);this.at=offset;this.bbuf=0;this.bbits=0;this.bs=0;
  this.codesize=codeSize;this.cursize=codeSize+1;this.curmask=MASK[this.cursize]!;this.topSlot=1<<this.cursize;this.clearCode=1<<codeSize;this.endCode=this.clearCode+1;this.slot=this.newcodes=this.clearCode+2;this.oc=this.fc=-1;this.sp=0;
  return true;
 }
 private code():number{
  if(this.bbits<this.cursize&&this.end-this.at<=0)return this.endCode;
  while(this.bbits<this.cursize){if(!this.bs)this.bs=this.byte();this.bbuf=(this.bbuf|(this.byte()<<this.bbits))>>>0;this.bbits+=8;this.bs--;}
  const c=this.bbuf;this.bbuf=this.bbuf>>>this.cursize;this.bbits-=this.cursize;return c&this.curmask;
 }
 /** ff_lzw_decode: fills up to length indices and returns the decoded count. */
 decode(output:Uint8Array,length:number):number{
  if(this.endCode<0)return 0;
  let l=length,sp=this.sp,oc=this.oc,fc=this.fc,out=0;const stack=this.stack;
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
   if(this.slot>=this.topSlot&&this.cursize<LZW_MAXBITS){this.topSlot<<=1;this.curmask=MASK[++this.cursize]!;}
  }
  this.endCode=-1;this.sp=sp;this.oc=oc;this.fc=fc;return length-l;
 }
 /** ff_lzw_decode_tail (GIF): skip remaining sub-blocks; returns bytes consumed since init. */
 tail():number{
  while(this.bs>0&&this.end-this.at>0){this.at=Math.min(this.end,this.at+this.bs);this.bs=this.byte();}
  return this.at-this.start;
 }
}
