/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/get_bits.h (the default safe big-endian reader: the bit index saturates at
 * size_in_bits + 8, bytes past the buffer read as the zero input padding), vlc.c (ff_vlc_init_from_lengths and
 * build_table, the multi-level tables get_vlc2 walks) and dcahuff.c (ff_dca_init_vlcs, core VLCs only) adaptation.
 * See ../../NOTICE-DCA and ../../COPYING.LGPLv2.1.
 */
import {bitalloc12VlcBits,bitallocMaxbits,bitallocOffsets,bitallocSizes,quantIndexGroupSize,vlcSrcTables} from './tables.js';

/** GetBitContext over data[start, end) with the safe reader's saturating index. */
export class DcaBits {
 pos=0;
 readonly sizeBits:number;
 constructor(readonly data:Uint8Array,readonly start=0,readonly end=data.length){this.sizeBits=(end-start)*8;}
 private byte(index:number):number{const at=this.start+index;return index>=0&&at<this.end?this.data[at]!:0;}
 /** The 32 bits from the current index. */
 private cache():number{
  const p=this.pos>>>3,s=this.pos&7;
  let v=((this.byte(p)<<24)|(this.byte(p+1)<<16)|(this.byte(p+2)<<8)|this.byte(p+3))>>>0;
  if(s)v=((v<<s)|(this.byte(p+4)>>>(8-s)))>>>0;
  return v;
 }
 private advance(n:number){this.pos=Math.min(this.pos+n,this.sizeBits+8);}
 peek(n:number):number{return n===0?0:this.cache()>>>(32-n);}
 /** get_bits / get_bits_long (n <= 32). */
 read(n:number):number{const v=this.peek(n);this.advance(n);return v;}
 read1():number{return this.read(1);}
 /** get_sbits (n <= 25 here). */
 readSigned(n:number):number{const v=(this.cache()|0)>>(32-n);this.advance(n);return v;}
 skip(n:number):void{this.advance(n);}
 /** skip_bits_long: the index moves by n clipped to [0, size_in_bits + 8]. */
 skipLong(n:number):void{this.pos+=Math.max(-this.pos,Math.min(n,this.sizeBits+8-this.pos));}
 count():number{return this.pos;}
 left():number{return this.sizeBits-this.pos;}
 /** ff_dca_seek_bits: false (Native -1) for a position behind the index or beyond the buffer. */
 seek(p:number):boolean{if(p<this.pos||p>this.sizeBits)return false;this.skipLong(p-this.pos);return true;}
 /** SKIP_BITS with the table's length (negative lengths move back, as the macro does). */
 move(n:number):void{if(n>=0)this.advance(n);else this.pos=Math.max(0,this.pos+n);}
}

/** A VLC as ff_vlc_init_from_lengths builds it: parallel sym/len arrays, subtables appended after the root table. */
export class DcaVlc {
 readonly sym:Int32Array;readonly len:Int32Array;
 constructor(readonly bits:number,lengths:ArrayLike<number>,symbols:ArrayLike<number>,offset:number){
  const codes:{bits:number;code:number;symbol:number}[]=[];let code=0;
  const lenMax=Math.min(32,3*bits);
  for(let i=0;i<lengths.length;i++){
   const len=lengths[i]!;if(len<=0)throw new Error('DCA VLC: unexpected length');
   codes.push({bits:len,code,symbol:symbols[i]!+offset});
   if(len>lenMax||code%2**(32-len))throw new Error('DCA VLC: invalid code lengths');
   code+=2**(32-len);
   if(code>2**32)throw new Error('DCA VLC: overdetermined code');
  }
  const sym:number[]=[],len:number[]=[];
  const build=(nb:number,list:{bits:number;code:number;symbol:number}[]):number=>{
   const size=1<<nb,base=sym.length;
   for(let i=0;i<size;i++){sym.push(0);len.push(0);}
   for(let i=0;i<list.length;i++){
    const entry=list[i]!;let n=entry.bits;const c=entry.code;
    if(n<=nb){
     let j=Math.floor(c/2**(32-nb));const count=1<<(nb-n);
     for(let k=0;k<count;k++,j++){
      if((len[base+j]||sym[base+j])&&(len[base+j]!==n||sym[base+j]!==entry.symbol))throw new Error('DCA VLC: incorrect codes');
      len[base+j]=n;sym[base+j]=entry.symbol;
     }
    }else{
     n-=nb;
     const prefix=Math.floor(c/2**(32-nb)),sub=[{bits:n,code:(c*2**nb)%2**32,symbol:entry.symbol}];let subBits=n,k=i+1;
     for(;k<list.length;k++){
      const other=list[k]!,m=other.bits-nb;
      if(m<=0||Math.floor(other.code/2**(32-nb))!==prefix)break;
      sub.push({bits:m,code:(other.code*2**nb)%2**32,symbol:other.symbol});subBits=Math.max(subBits,m);
     }
     subBits=Math.min(subBits,nb);
     len[base+prefix]=-subBits;
     sym[base+prefix]=build(subBits,sub);
     i=k-1;
    }
   }
   for(let i=0;i<size;i++)if(len[base+i]===0)sym[base+i]=-1;
   return base;
  };
  build(bits,codes);
  this.sym=Int32Array.from(sym);this.len=Int32Array.from(len);
 }
 /** get_vlc2(gb, table, bits, maxDepth). */
 decode(gb:DcaBits,maxDepth:number):number{
  let index=gb.peek(this.bits),code=this.sym[index]!,n=this.len[index]!;
  if(maxDepth>1&&n<0){
   gb.skip(this.bits);
   index=gb.peek(-n)+code;code=this.sym[index]!;n=this.len[index]!;
  }
  gb.move(n);
  return code;
 }
}
/** ff_dca_vlc_quant_index[10][7], ff_dca_vlc_bit_allocation[5], ff_dca_vlc_scale_factor[5], ff_dca_vlc_transition_mode[4]. */
export interface DcaVlcs {readonly quantIndex:readonly (readonly DcaVlc[])[];readonly bitAllocation:readonly DcaVlc[];readonly scaleFactor:readonly DcaVlc[];readonly transitionMode:readonly DcaVlc[]}
let vlcs:DcaVlcs|null=null;
/** ff_dca_init_vlcs (core part), built once. */
export function dcaVlcs():DcaVlcs{
 if(vlcs)return vlcs;
 let at=0;
 const next=(bits:number,count:number,offset:number)=>{
  const lengths:number[]=[],symbols:number[]=[];
  for(let i=0;i<count;i++){symbols.push(vlcSrcTables[2*(at+i)]!);lengths.push(vlcSrcTables[2*(at+i)+1]!);}
  at+=count;return new DcaVlc(bits,lengths,symbols,offset);
 };
 const quantIndex:DcaVlc[][]=[];
 for(let i=0;i<10;i++){const row:DcaVlc[]=[];for(let j=0;j<quantIndexGroupSize[i]!;j++)row.push(next(bitallocMaxbits[i*7+j]!,bitallocSizes[i]!,bitallocOffsets[i]!));quantIndex.push(row);}
 const bitAllocation=Array.from({length:5},(_,i)=>next(bitalloc12VlcBits[i]!,12,1));
 const scaleFactor=Array.from({length:5},()=>next(9,129,-64));
 const transitionMode=Array.from({length:4},()=>next(3,4,0));
 if(at*2!==vlcSrcTables.length)throw new Error('DCA VLC source table size mismatch');
 vlcs=Object.freeze({quantIndex,bitAllocation,scaleFactor,transitionMode});
 return vlcs;
}
/** One canonical code of a DCA VLC: the decoded symbol (offset applied), its code bits and length. */
export interface DcaVlcCode {readonly symbol:number;readonly code:number;readonly length:number}
/** The codes ff_vlc_init_from_lengths assigns to the core VLCs (same order as dcaVlcs()), for writers and tests. */
export function dcaVlcCodes():{quantIndex:DcaVlcCode[][][];bitAllocation:DcaVlcCode[][];scaleFactor:DcaVlcCode[][];transitionMode:DcaVlcCode[][]}{
 let at=0;
 const next=(count:number,offset:number)=>{
  const out:DcaVlcCode[]=[];let code=0;
  for(let i=0;i<count;i++){const length=vlcSrcTables[2*(at+i)+1]!;out.push({symbol:vlcSrcTables[2*(at+i)]!+offset,code:Math.floor(code/2**(32-length)),length});code+=2**(32-length);}
  at+=count;return out;
 };
 const quantIndex:DcaVlcCode[][][]=[];
 for(let i=0;i<10;i++){const row:DcaVlcCode[][]=[];for(let j=0;j<quantIndexGroupSize[i]!;j++)row.push(next(bitallocSizes[i]!,bitallocOffsets[i]!));quantIndex.push(row);}
 const bitAllocation=Array.from({length:5},()=>next(12,1)),scaleFactor=Array.from({length:5},()=>next(129,-64)),transitionMode=Array.from({length:4},()=>next(4,0));
 return {quantIndex,bitAllocation,scaleFactor,transitionMode};
}
