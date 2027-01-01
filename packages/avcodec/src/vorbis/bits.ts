// SPDX-License-Identifier: LGPL-2.1-or-later
// The little-endian bit reader (libavcodec/get_bits.h with BITSTREAM_READER_LE, the checked reader whose index stops at
// size_in_bits + 8) and the VLC tables (libavcodec/vlc.c ff_vlc_init_sparse and build_table with VLC_INIT_LE, read by
// get_vlc2 with max_depth 3) the pinned FFmpeg 9.0.2 Vorbis decoder uses. See ../../NOTICE-VORBIS.

/**
 * A GetBitContext over `size` bytes of `backing`. Bits past `size` read the backing bytes that follow (the rest of the
 * extradata for a header, as the reference reads them) and zeros past the backing (the zeroed input padding).
 */
export class LeBitReader {
 index=0;
 readonly sizeInBits:number;private readonly sizePlus8:number;
 constructor(private readonly backing:Uint8Array,size=backing.length){this.sizeInBits=size*8;this.sizePlus8=this.sizeInBits+8;}
 private bit(position:number):number{const byte=position>>3;return byte<this.backing.length?(this.backing[byte]!>>(position&7))&1:0;}
 /** SHOW_UBITS: the next n (<= 25) bits, the first read in the least significant position. */
 show(n:number):number{
  if(!n)return 0;
  const at=this.index>>3,data=this.backing,length=data.length;
  const word=((at<length?data[at]!:0)|(at+1<length?data[at+1]!<<8:0)|(at+2<length?data[at+2]!<<16:0)|(at+3<length?data[at+3]!<<24:0))>>>(this.index&7);
  return n===32?word>>>0:(word&((1<<n)-1))>>>0;
 }
 /** SKIP_COUNTER of the checked reader. */
 skip(n:number):void{this.index=Math.min(this.sizePlus8,this.index+n);}
 /** get_bits(n) for n <= 25. */
 bits(n:number):number{const value=this.show(n);this.skip(n);return value;}
 /** get_bits1. */
 bit1():number{const value=this.bit(this.index);if(this.index<this.sizePlus8)this.index++;return value;}
 /** get_bits_long(n) for n <= 32 (the little-endian reader splits reads above 25 bits at 16). */
 bitsLong(n:number):number{
  if(!n)return 0;
  if(n<=25)return this.bits(n);
  const low=this.bits(16);
  return (low+this.bits(n-16)*65536)>>>0;
 }
 /** get_bits_left. */
 get left():number{return this.sizeInBits-this.index;}
}

const bitswap32=(value:number)=>{let out=0;for(let i=0;i<32;i++)if(value&(1<<i))out|=1<<(31-i);return out>>>0;};

/** A VLC table of ff_vlc_init_sparse: int16 symbols and lengths (VLCElem), subtables appended after the root table. */
export interface VorbisVlc {readonly bits:number;readonly sym:Int16Array;readonly len:Int16Array}
export class VlcInitError extends Error {}
interface Code {bits:number;code:number;symbol:number}

/**
 * vlc_init(&vlc, nb_bits, entries, lens, 1, 1, codes, 4, 4, VLC_INIT_LE): codes longer than nb_bits first (sorted by
 * compare_vlcspec), then the short ones in entry order; lengths of zero are skipped. Throws where vlc_init fails.
 */
export function initVlc(nbBits:number,lens:Uint8Array,codes:Uint32Array,entries:number):VorbisVlc{
 const buf:Code[]=[];
 const copy=(condition:(len:number)=>boolean)=>{
  for(let i=0;i<entries;i++){
   const len=lens[i]!;
   if(!condition(len))continue;
   if(len>3*nbBits||len>32)throw new VlcInitError(`Too long VLC (${len}) in vlc_init`);
   const code=codes[i]!;
   if(code>=2**len)throw new VlcInitError(`Invalid code ${code.toString(16)} for ${i} in vlc_init`);
   buf.push({bits:len,code:bitswap32(code),symbol:i});
  }
 };
 copy(len=>len>nbBits);
 buf.sort((a,b)=>(a.code>>>1)-(b.code>>>1));
 copy(len=>len>0&&len<=nbBits);
 let sym=new Int16Array(0),len=new Int16Array(0),size=0;
 const alloc=(count:number)=>{
  const index=size;size+=count;
  if(size>sym.length){const grownSym=new Int16Array(Math.max(size,sym.length*2)),grownLen=new Int16Array(grownSym.length);grownSym.set(sym);grownLen.set(len);sym=grownSym;len=grownLen;}
  return index;
 };
 const build=(tableBits:number,start:number,count:number):number=>{
  if(tableBits>30)throw new VlcInitError('VLC table bits out of range');
  const tableSize=1<<tableBits,tableIndex=alloc(tableSize);
  for(let i=start;i<start+count;i++){
   const entry=buf[i]!;let n=entry.bits;const code=entry.code,symbol=entry.symbol;
   if(n<=tableBits){
    let j=bitswap32(code);const fill=1<<(tableBits-n),inc=1<<n;
    for(let k=0;k<fill;k++){
     const bits=len[tableIndex+j]!,oldsym=sym[tableIndex+j]!;
     if((bits||oldsym)&&(bits!==n||oldsym!==symbol))throw new VlcInitError('incorrect codes');
     len[tableIndex+j]=n;sym[tableIndex+j]=symbol;j+=inc;
    }
   }else{
    n-=tableBits;
    const prefix=code>>>(32-tableBits);let subtableBits=n;
    entry.bits=n;entry.code=(code<<tableBits)>>>0;
    let k=i+1;
    for(;k<start+count;k++){
     const other=buf[k]!;const m=other.bits-tableBits;
     if(m<=0)break;
     if(other.code>>>(32-tableBits)!==prefix)break;
     other.bits=m;other.code=(other.code<<tableBits)>>>0;
     subtableBits=Math.max(subtableBits,m);
    }
    subtableBits=Math.min(subtableBits,tableBits);
    const j=bitswap32(prefix)>>>(32-tableBits);
    len[tableIndex+j]=-subtableBits;
    const index=build(subtableBits,i,k-i);
    sym[tableIndex+j]=index;
    if(sym[tableIndex+j]!==index)throw new VlcInitError('strange codes');
    i=k-1;
   }
  }
  for(let i=0;i<tableSize;i++)if(len[tableIndex+i]===0)sym[tableIndex+i]=-1;
  return tableIndex;
 };
 build(nbBits,0,buf.length);
 return {bits:nbBits,sym:sym.slice(0,size),len:len.slice(0,size)};
}

/** get_vlc2(gb, table, bits, 3): the symbol (negative for an unused code) with the reference's bit consumption. */
export function getVlc(reader:LeBitReader,vlc:VorbisVlc):number{
 let index=reader.show(vlc.bits),code=vlc.sym[index]!,n=vlc.len[index]!;
 if(n<0){
  reader.skip(vlc.bits);
  let nbBits=-n;
  index=reader.show(nbBits)+code;code=vlc.sym[index]!;n=vlc.len[index]!;
  if(n<0){
   reader.skip(nbBits);
   nbBits=-n;
   index=reader.show(nbBits)+code;code=vlc.sym[index]!;n=vlc.len[index]!;
  }
 }
 reader.skip(n);
 return code;
}
