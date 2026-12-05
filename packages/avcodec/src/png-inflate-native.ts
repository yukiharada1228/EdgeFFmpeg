// Native zlib boundary behavior adapts zlib 1.2.12 inflate.c/inftrees.c.
// Modified TypeScript implementation; see NOTICE-PNG and COPYING.zlib.
/** Bounded RFC 1950/1951 decoding for Native PNG packet semantics.
 * A complete visible raster is mandatory, even when the stream ends early.
 * Working storage is a 32 KiB history and small canonical Huffman tables. */
export class PngInflateDataError extends Error {}
class ShortInput extends Error {}
const bad=(message:string):never=>{throw new PngInflateDataError(message);};
class Bits {
 private range=0;private offset=0;private value=0;private available=0;
 constructor(private data:Uint8Array,private ranges:readonly {offset:number;length:number}[]){}
 read(count:number):number{while(this.available<count){while(this.range<this.ranges.length&&this.offset===this.ranges[this.range]!.length){this.range++;this.offset=0;}if(this.range===this.ranges.length)throw new ShortInput();const r=this.ranges[this.range]!;this.value|=this.data[r.offset+this.offset++]!<<this.available;this.available+=8;}const result=this.value&((1<<count)-1);this.value>>>=count;this.available-=count;return result;}
 align(){this.read(this.available&7);}
}
interface Tree {counts:Uint16Array;codes:Uint16Array;starts:Uint16Array;symbols:Uint16Array;max:number}
function tree(lengths:Uint8Array,kind:'codes'|'literal'|'distance'):Tree{
 const counts=new Uint16Array(16),codes=new Uint16Array(16),starts=new Uint16Array(16);let max=0;
 for(const n of lengths){if(n>15)bad('Invalid DEFLATE code length');if(n){counts[n]=counts[n]!+1;max=Math.max(max,n);}}
 let left=1,code=0,start=0;for(let n=1;n<=15;n++){left=2*left-counts[n]!;if(left<0)bad('Oversubscribed DEFLATE tree');code=(code+counts[n-1]!)<<1;codes[n]=code;starts[n]=start;start+=counts[n]!;}
 if(max>0&&left>0&&(kind==='codes'||max>1))bad('Incomplete DEFLATE tree');
 const symbols=new Uint16Array(start),positions=starts.slice();for(let symbol=0;symbol<lengths.length;symbol++){const n=lengths[symbol]!;if(n){symbols[positions[n]!]=symbol;positions[n]=positions[n]!+1;}}
 return {counts,codes,starts,symbols,max};
}
function symbol(bits:Bits,t:Tree):number{if(!t.max){bits.read(1);return bad('Invalid DEFLATE symbol');}let code=0;for(let n=1;n<=t.max;n++){code=(code<<1)|bits.read(1);const index=code-t.codes[n]!;if(index>=0&&index<t.counts[n]!)return t.symbols[t.starts[n]!+index]!;}return bad('Invalid DEFLATE symbol');}
// RFC code-length order, spelled explicitly to keep table review straightforward.
const lengthOrder=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
const lengthBase=[3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258],lengthExtra=[0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const distanceBase=[1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577],distanceExtra=[0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
function tables(bits:Bits,fixed:boolean):[Tree,Tree]{
 if(fixed){const lit=new Uint8Array(288);lit.fill(8,0,144);lit.fill(9,144,256);lit.fill(7,256,280);lit.fill(8,280);return [tree(lit,'literal'),tree(new Uint8Array(32).fill(5),'distance')];}
 const literals=bits.read(5)+257,distances=bits.read(5)+1,count=bits.read(4)+4;if(literals>286||distances>30)bad('Invalid DEFLATE table count');
 const codes=new Uint8Array(19);for(let i=0;i<count;i++)codes[lengthOrder[i]!]=bits.read(3);const codeTree=tree(codes,'codes'),lengths=new Uint8Array(literals+distances);let at=0;
 while(at<lengths.length){// zlib CODELENS consumes an empty table's one-bit zero entries before checking the end code.
  let value=0;if(codeTree.max)value=symbol(bits,codeTree);else bits.read(1);if(value<16){lengths[at++]=value;continue;}let repeated=0,n=0;if(value===16){n=3+bits.read(2);if(!at)bad('DEFLATE repeat has no predecessor');repeated=lengths[at-1]!;}else if(value===17)n=3+bits.read(3);else if(value===18)n=11+bits.read(7);else bad('Invalid DEFLATE repeat');if(n>lengths.length-at)bad('DEFLATE repeat exceeds table');lengths.fill(repeated,at,at+n);at+=n;}
 if(!lengths[256])bad('Missing DEFLATE end code');return [tree(lengths.subarray(0,literals),'literal'),tree(lengths.subarray(literals),'distance')];
}
export function inflatePngNative(data:Uint8Array,ranges:readonly {offset:number;length:number}[],expected:number,maxInflatedBytes:number,signal?:AbortSignal):Uint8Array{
 signal?.throwIfAborted();const bits=new Bits(data,ranges),output=new Uint8Array(expected),history=new Uint8Array(32768);let written=0,a=1,b=0;
 const put=(value:number)=>{if((written&4095)===0)signal?.throwIfAborted();if(written>=maxInflatedBytes)throw new Error('PNG inflation exceeds decoded byte budget');if(written<expected)output[written]=value;history[written&32767]=value;written++;a+=value;b+=a;if(written%5552===0){a%=65521;b%=65521;}};
 try{
  const cmf=bits.read(8),flg=bits.read(8);if((cmf&15)!==8||(cmf>>>4)>7||(cmf*256+flg)%31)bad('Invalid zlib header');if(flg&32){for(let i=0;i<4;i++)bits.read(8);bad('PNG zlib dictionary is unavailable');}
  let final=0;do{signal?.throwIfAborted();final=bits.read(1);const kind=bits.read(2);if(kind===3)bad('Reserved DEFLATE block type');if(kind===0){bits.align();const count=bits.read(16),complement=bits.read(16);if((count^complement)!==65535)bad('Invalid stored DEFLATE length');for(let i=0;i<count;i++)put(bits.read(8));}
   else{const [lit,dist]=tables(bits,kind===1);for(;;){const value=symbol(bits,lit);if(value<256){put(value);continue;}if(value===256)break;if(value>285)bad('Invalid DEFLATE length symbol');const slot=value-257,length=lengthBase[slot]!+bits.read(lengthExtra[slot]!),distanceSymbol=symbol(bits,dist);if(distanceSymbol>29)bad('Invalid DEFLATE distance symbol');const distance=distanceBase[distanceSymbol]!+bits.read(distanceExtra[distanceSymbol]!);if(distance>written||distance>32768)bad('Invalid DEFLATE history distance');for(let i=0;i<length;i++)put(history[(written-distance)&32767]!);}}
  }while(!final);
  bits.align();let checksum=0;for(let i=0;i<4;i++)checksum=(checksum*256+bits.read(8))>>>0;if(checksum!==(((b%65521)*65536+(a%65521))>>>0))bad('Invalid zlib checksum');
 }catch(error){signal?.throwIfAborted();if(!(error instanceof ShortInput))throw error;}
 if(written<expected)throw new Error('Truncated PNG scanline data');signal?.throwIfAborted();return output;
}
