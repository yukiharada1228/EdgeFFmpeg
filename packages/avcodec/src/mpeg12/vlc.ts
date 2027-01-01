// SPDX-License-Identifier: LGPL-2.1-or-later
// The MPEG-1/2 video decoding VLCs of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8), adapted from
// libavcodec/mpeg12.c (mpeg12_init_vlcs, ff_init_2d_vlc_rl, table_mb_ptype/table_mb_btype with ptype2mb_type and
// btype2mb_type) over the mpeg12data.c code tables, and the unchecked big-endian bit reader of libavcodec/get_bits.h
// (get_bits, show_bits, get_xbits, get_sbits, skip_1stop_8data_bits) reading the zero padding past the buffer end.
// Every table is flattened to one lookup indexed by the next `bits` bits: entry = symbol << 5 | length, length 0 marks a
// code the multi-level ff_vlc tables reject (get_vlc2 returns -1). Copyright (c) 2000-2004 Fabrice Bellard,
// Michael Niedermayer. See ../../NOTICE-MPEG12-DECODER.
import {dcChromaBits,dcChromaCode,dcLumBits,dcLumCode,mbAddrIncrTable,mbMotionVectorTable,mbPatTable,mpeg12Level,mpeg12Run,MPEG12_RL_NB_ELEMS,mpeg1VlcTable,mpeg2VlcTable} from './tables.js';

/** GetBitContext over a byte range; reads past the end see zero bytes, like the AV_INPUT_BUFFER_PADDING_SIZE padding. */
export class BitReader {
 pos=0;
 readonly sizeBits:number;
 constructor(readonly data:Uint8Array,readonly start=0,readonly end=data.length){this.sizeBits=(end-start)*8;}
 private byte(index:number):number{const at=this.start+index;return at<this.end?this.data[at]!:0;}
 /** The 32 bits from the current position (AV_RB32 << (index & 7) with the following byte filling the low bits). */
 cache():number{
  const p=this.pos>>>3,s=this.pos&7;
  let v=((this.byte(p)<<24)|(this.byte(p+1)<<16)|(this.byte(p+2)<<8)|this.byte(p+3))>>>0;
  if(s)v=((v<<s)|(this.byte(p+4)>>>(8-s)))>>>0;
  return v;
 }
 peek(n:number):number{return n===0?0:this.cache()>>>(32-n);}
 /** show_sbits: the next n bits as a signed n-bit value. */
 peekSigned(n:number):number{return (this.cache()|0)>>(32-n);}
 read(n:number):number{const v=this.peek(n);this.pos+=n;return v;}
 read1():number{return this.read(1);}
 skip(n:number):void{this.pos+=n;}
 left():number{return this.sizeBits-this.pos;}
 /** get_xbits: n bits, negative (value - (2^n - 1)) when the first bit is 0. */
 readXbits(n:number):number{const v=this.read(n);return v>>>(n-1)?v:v-((1<<n)-1);}
 /** get_sbits: n bits as a signed value. */
 readSigned(n:number):number{const v=this.peekSigned(n);this.pos+=n;return v;}
 align():void{this.pos=(this.pos+7)&~7;}
 /** skip_1stop_8data_bits: false where Native returns AVERROR_INVALIDDATA. */
 skip1Stop8Data():boolean{
  if(this.left()<=0)return false;
  while(this.read1()){this.skip(8);if(this.left()<=0)return false;}
  return true;
 }
}

/** A flattened VLC: decode() returns the symbol, or -1 for an invalid code (the bits are then left unconsumed). */
export class FlatVlc {
 private readonly table:Int32Array;
 constructor(readonly bits:number,codes:ArrayLike<number>,lengths:ArrayLike<number>,symbols?:ArrayLike<number>){
  this.table=new Int32Array(1<<bits);
  for(let i=0;i<lengths.length;i++){
   const len=lengths[i]!;if(!len)continue;
   const sym=symbols?symbols[i]!:i,first=codes[i]!<<(bits-len),count=1<<(bits-len);
   for(let k=0;k<count;k++)this.table[first+k]=(sym<<5)|len;
  }
 }
 decode(reader:BitReader):number{
  const entry=this.table[reader.peek(this.bits)]!,len=entry&31;
  if(!len)return -1;
  reader.skip(len);
  return entry>>5;
 }
}
const pairs=(flat:ArrayLike<number>,codeFirst:boolean)=>{
 const n=flat.length>>1,codes=new Uint32Array(n),lengths=new Uint8Array(n);
 for(let i=0;i<n;i++){codes[i]=flat[2*i+(codeFirst?0:1)]!;lengths[i]=flat[2*i+(codeFirst?1:0)]!;}
 return {codes,lengths};
};
export const MB_TYPE_INTRA=1,MB_TYPE_16x16=1<<3,MB_TYPE_16x8=1<<4,MB_TYPE_INTERLACED=1<<7,MB_TYPE_ZERO_MV=1<<9,MB_TYPE_CBP=1<<10,MB_TYPE_QUANT=1<<11,MB_TYPE_FORWARD_MV=1<<12,MB_TYPE_BACKWARD_MV=1<<13,MB_TYPE_BIDIR_MV=MB_TYPE_FORWARD_MV|MB_TYPE_BACKWARD_MV,MB_TYPE_SKIP=1<<17;
/** table_mb_ptype [code, length] and ptype2mb_type. */
const tableMbPtype=Uint8Array.of(3,5,1,2,1,3,1,1,1,6,1,5,2,5);
const ptype2mbType=Int32Array.of(MB_TYPE_INTRA,MB_TYPE_FORWARD_MV|MB_TYPE_CBP|MB_TYPE_ZERO_MV|MB_TYPE_16x16,MB_TYPE_FORWARD_MV,MB_TYPE_FORWARD_MV|MB_TYPE_CBP,MB_TYPE_QUANT|MB_TYPE_INTRA,MB_TYPE_QUANT|MB_TYPE_FORWARD_MV|MB_TYPE_CBP|MB_TYPE_ZERO_MV|MB_TYPE_16x16,MB_TYPE_QUANT|MB_TYPE_FORWARD_MV|MB_TYPE_CBP);
/** table_mb_btype [code, length] and btype2mb_type. */
const tableMbBtype=Uint8Array.of(3,5,2,3,3,3,2,4,3,4,2,2,3,2,1,6,2,6,3,6,2,5);
const btype2mbType=Int32Array.of(MB_TYPE_INTRA,MB_TYPE_BACKWARD_MV,MB_TYPE_BACKWARD_MV|MB_TYPE_CBP,MB_TYPE_FORWARD_MV,MB_TYPE_FORWARD_MV|MB_TYPE_CBP,MB_TYPE_BIDIR_MV,MB_TYPE_BIDIR_MV|MB_TYPE_CBP,MB_TYPE_QUANT|MB_TYPE_INTRA,MB_TYPE_QUANT|MB_TYPE_BACKWARD_MV|MB_TYPE_CBP,MB_TYPE_QUANT|MB_TYPE_FORWARD_MV|MB_TYPE_CBP,MB_TYPE_QUANT|MB_TYPE_BIDIR_MV|MB_TYPE_CBP);

export const dcLumVlc=new FlatVlc(9,dcLumCode,dcLumBits);
export const dcChromaVlc=new FlatVlc(10,dcChromaCode,dcChromaBits);
const mv=pairs(mbMotionVectorTable,true),incr=pairs(mbAddrIncrTable,true),pat=pairs(mbPatTable,true),pt=pairs(tableMbPtype,true),bt=pairs(tableMbBtype,true);
export const mvVlc=new FlatVlc(11,mv.codes,mv.lengths);
export const mbIncrVlc=new FlatVlc(11,incr.codes,incr.lengths);
export const mbPatVlc=new FlatVlc(9,pat.codes,pat.lengths);
export const mbPtypeVlc=new FlatVlc(6,pt.codes,pt.lengths,ptype2mbType);
export const mbBtypeVlc=new FlatVlc(6,bt.codes,bt.lengths,btype2mbType);

/** RL_VLC_ELEM as ff_init_2d_vlc_rl fills it: level 0 with run 65 is the escape, level 127 the end of block, run 65 with level 64 (MAX_LEVEL) an illegal code. */
export class RlVlc {
 private readonly table:Int32Array;
 constructor(flat:ArrayLike<number>){
  const {codes,lengths}=pairs(flat,true);
  this.table=new Int32Array(1<<16);
  // Illegal codes: len 0 in the multi-level table, run 65 / level MAX_LEVEL; the reader skips nothing for them.
  this.table.fill((65<<16)|(64<<5)|0);
  for(let i=0;i<lengths.length;i++){
   const len=lengths[i]!;let run:number,level:number;
   if(i===MPEG12_RL_NB_ELEMS){run=65;level=0;}
   else if(i===MPEG12_RL_NB_ELEMS+1){run=0;level=127;}
   else{run=mpeg12Run[i]!+1;level=mpeg12Level[i]!;}
   const first=codes[i]!<<(16-len),count=1<<(16-len);
   for(let k=0;k<count;k++)this.table[first+k]=(run<<16)|(level<<5)|len;
  }
 }
 /** GET_RL_VLC: consumes the code's bits and returns the entry (rlRun, rlLevel). */
 decode(reader:BitReader):number{
  const entry=this.table[reader.peek(16)]!;
  reader.skip(entry&31);
  return entry;
 }
}
export const rlRun=(entry:number)=>entry>>>16,rlLevel=(entry:number)=>(entry>>5)&2047;
export const mpeg1RlVlc=new RlVlc(mpeg1VlcTable);
export const mpeg2RlVlc=new RlVlc(mpeg2VlcTable);
