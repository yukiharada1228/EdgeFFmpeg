// SPDX-License-Identifier: LGPL-2.1-or-later
// Multi-level VLC lookup tables built like the pinned FFmpeg 9.0.2 libavcodec/vlc.c: ff_vlc_init_sparse (vlc_init with
// code/length tables; long codes sorted by code, then the short ones) and ff_vlc_init_from_lengths (canonical codes from
// lengths in table order, symbols plus an offset), both through build_table with its subtable layout. Entries no code
// reaches keep length 0 and symbol -1, which is what get_vlc2 returns for an invalid code. See ../../NOTICE-WMA.

export interface VlcTable {readonly sym:Int32Array;readonly len:Int32Array}
interface Code {bits:number;code:number;symbol:number}

class Builder {
 sym:number[]=[];len:number[]=[];
 private alloc(size:number):number{const index=this.sym.length;for(let i=0;i<size;i++){this.sym.push(0);this.len.push(0);}return index;}
 build(tableBits:number,codes:Code[],start:number,count:number):number{
  const size=1<<tableBits,base=this.alloc(size);
  for(let i=start;i<start+count;i++){
   let n=codes[i]!.bits;const code=codes[i]!.code,symbol=codes[i]!.symbol;
   if(n<=tableBits){
    let j=code>>>(32-tableBits);const nb=1<<(tableBits-n);
    for(let k=0;k<nb;k++){
     const bits=this.len[base+j]!,old=this.sym[base+j]!;
     if((bits||old)&&(bits!==n||old!==symbol))throw new RangeError('incorrect codes');
     this.len[base+j]=n;this.sym[base+j]=symbol;j++;
    }
   }else{
    n-=tableBits;
    const prefix=code>>>(32-tableBits);
    let subtableBits=n,k=i+1;
    codes[i]!.bits=n;codes[i]!.code=(code<<tableBits)>>>0;
    for(;k<start+count;k++){
     const m=codes[k]!.bits-tableBits;
     if(m<=0)break;
     const other=codes[k]!.code;
     if(other>>>(32-tableBits)!==prefix)break;
     codes[k]!.bits=m;codes[k]!.code=(other<<tableBits)>>>0;
     subtableBits=Math.max(subtableBits,m);
    }
    subtableBits=Math.min(subtableBits,tableBits);
    this.len[base+prefix]=-subtableBits;
    const index=this.build(subtableBits,codes,i,k-i);
    this.sym[base+prefix]=index;
    i=k-1;
   }
  }
  for(let i=0;i<size;i++)if(this.len[base+i]===0)this.sym[base+i]=-1;
  return base;
 }
 table():VlcTable{return Object.freeze({sym:Int32Array.from(this.sym),len:Int32Array.from(this.len)});}
}

/** vlc_init(vlc, nbBits, n, bits, 1, 1, codes, 4, 4, 0): symbols are the table indices. */
export function vlcFromCodes(nbBits:number,lengths:ArrayLike<number>,values:ArrayLike<number>):VlcTable{
 const long:Code[]=[],short:Code[]=[];
 for(let i=0;i<lengths.length;i++){
  const len=lengths[i]!;
  if(!len)continue;
  if(len>3*nbBits||len>32)throw new RangeError('Too long VLC');
  const value=values[i]!;
  if(value>=2**len)throw new RangeError('Invalid VLC code');
  const entry={bits:len,code:len===32?value>>>0:(value*2**(32-len))>>>0,symbol:i};
  (len>nbBits?long:short).push(entry);
 }
 // AV_QSORT by code >> 1 (codes are distinct).
 long.sort((a,b)=>(a.code>>>1)-(b.code>>>1));
 const codes=[...long,...short],builder=new Builder();
 builder.build(nbBits,codes,0,codes.length);
 return builder.table();
}

/** ff_vlc_init_from_lengths(vlc, nbBits, n, lens, 2, symbols, 2, 1, offset, 0). */
export function vlcFromLengths(nbBits:number,lengths:ArrayLike<number>,symbols:ArrayLike<number>,offset:number):VlcTable{
 const codes:Code[]=[],max=Math.min(32,3*nbBits);let code=0;
 for(let i=0;i<lengths.length;i++){
  const len=lengths[i]!;
  if(len<=0)throw new RangeError('Unsupported VLC length');
  codes.push({bits:len,code:code>>>0,symbol:symbols[i]!+offset});
  if(len>max||code%2**(32-len)!==0)throw new RangeError('Invalid VLC');
  code+=2**(32-len);
  if(code>2**32)throw new RangeError('Overdetermined VLC tree');
 }
 const builder=new Builder();
 builder.build(nbBits,codes,0,codes.length);
 return builder.table();
}
