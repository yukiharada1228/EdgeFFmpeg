// SPDX-License-Identifier: LGPL-2.1-or-later
// Length/code table construction adapted from pinned libavcodec/huffman.c
// (ff_huff_gen_len_table), huffyuv.c (ff_huffyuv_generate_bits_table),
// huffyuvenc.c (store_table) and huffyuvdec.c (read_len_table). See NOTICE-HUFFYUV.

export class HuffyuvError extends Error {
 constructor(readonly code:'invalid-data'|'unsupported'|'invalid-arguments'|'resource-budget',message:string,readonly exitCode=code==='invalid-arguments'?234:code==='invalid-data'?183:1){super(message);}
}

/** Heap element: val is an exact integer below 2^53 (Infinity stands for INT64_MAX). */
interface HeapElement {val:number;name:number}
function heapSift(heap:HeapElement[],start:number,size:number):void{
 let root=start;
 while(root*2+1<size){
  let child=root*2+1;
  if(child<size-1&&heap[child]!.val>heap[child+1]!.val)child++;
  if(heap[root]!.val>heap[child]!.val){const swap=heap[root]!;heap[root]=heap[child]!;heap[child]=swap;root=child;}
  else break;
 }
}

/**
 * ff_huff_gen_len_table with skip0=0: every symbol receives a code. Retries
 * with a doubled offset until every length is below 32. Values are stats<<14
 * plus the offset; the sum of all of them must stay exact in a double.
 */
export function huffGenLenTable(stats:ArrayLike<number>,size:number):Uint8Array{
 const dst=new Uint8Array(size).fill(255);
 let total=0;for(let i=0;i<size;i++){const value=stats[i]!;if(!Number.isSafeInteger(value)||value<0)throw new HuffyuvError('resource-budget','HuffYUV statistics are outside the exact range');total+=value;}
 const heap:HeapElement[]=new Array(size),up=new Int32Array(2*size),len=new Uint8Array(2*size);
 for(let offset=1;;offset*=2){
  if(total*16384+offset*size>Number.MAX_SAFE_INTEGER)throw new HuffyuvError('resource-budget','HuffYUV statistics are outside the exact range');
  for(let i=0;i<size;i++)heap[i]={name:i,val:stats[i]!*16384+offset};
  for(let i=(size>>1)-1;i>=0;i--)heapSift(heap,i,size);
  for(let next=size;next<size*2-1;next++){
   const min1v=heap[0]!.val;
   up[heap[0]!.name]=next;heap[0]!.val=Infinity;heapSift(heap,0,size);
   up[heap[0]!.name]=next;heap[0]!.name=next;heap[0]!.val+=min1v;heapSift(heap,0,size);
  }
  len[2*size-2]=0;
  for(let i=2*size-3;i>=size;i--)len[i]=len[up[i]!]!+1;
  let i=0;
  for(;i<size;i++){dst[i]=len[up[i]!]!+1;if(dst[i]!>=32)break;}
  if(i===size)break;
 }
 return dst;
}

/** ff_huffyuv_generate_bits_table: canonical codes, longer lengths numerically smaller. */
export function generateBitsTable(len:Uint8Array,size:number):Uint32Array{
 const lens=new Array<number>(33).fill(0),codes=new Array<number>(33).fill(0),dst=new Uint32Array(size);
 for(let i=0;i<size;i++)lens[len[i]!]!++;
 codes[32]=0;
 for(let i=32;i>0;i--){
  if(((lens[i]!+codes[i]!)&1)!==0)throw new HuffyuvError('invalid-data','Error generating huffman table');
  codes[i-1]=(lens[i]!+codes[i]!)>>>1;
 }
 for(let i=0;i<size;i++)if(len[i])dst[i]=codes[len[i]!]!++;
 // The parity check alone admits oversubscribed sets that ff_vlc_init rejects.
 for(let i=0;i<size;i++)if(len[i]&&dst[i]!>=2**len[i]!)throw new HuffyuvError('invalid-data','Error generating huffman table');
 return dst;
}

/** store_table: run-length coded lengths; runs above seven use an explicit count byte. */
export function storeTable(len:Uint8Array,size:number,out:number[]):void{
 for(let i=0;i<size;){
  const val=len[i]!;let repeat=0;
  for(;i<size&&len[i]===val&&repeat<255;i++)repeat++;
  if(!(val<32&&val>0&&repeat<256&&repeat>0))throw new HuffyuvError('invalid-data','Invalid HuffYUV length table');
  if(repeat>7)out.push(val,repeat);else out.push(val|(repeat<<5));
 }
}

/** read_len_table over a bounded byte reader; returns the position after the table. */
export function readLenTable(dst:Uint8Array,src:Uint8Array,start:number,end:number,size:number):number{
 let at=start;
 for(let i=0;i<size;){
  if(end-at<=0)throw new HuffyuvError('invalid-data','Error reading huffman table');
  let repeat=src[at]!>>5;const val=src[at++]!&31;
  if(repeat===0){if(end-at<=0)throw new HuffyuvError('invalid-data','Error reading huffman table');repeat=src[at++]!;}
  if(i+repeat>size)throw new HuffyuvError('invalid-data','Error reading huffman table');
  while(repeat--)dst[i++]=val;
 }
 return at;
}

/** Bit-exact decoding table for one length/code set: a primary lookup plus a canonical fallback. */
export interface HuffmanDecodeTable {readonly primaryBits:number;readonly primary:Int32Array;readonly first:Int32Array;readonly count:Int32Array;readonly offset:Int32Array;readonly symbols:Uint16Array;readonly maxLength:number}
export function buildDecodeTable(len:Uint8Array,bits:Uint32Array,size:number):HuffmanDecodeTable{
 const primaryBits=12,primary=new Int32Array(1<<primaryBits).fill(-1),count=new Int32Array(33),first=new Int32Array(33).fill(-1),offset=new Int32Array(33);
 let maxLength=0;
 for(let i=0;i<size;i++){const l=len[i]!;if(!l)continue;count[l]!++;if(l>maxLength)maxLength=l;}
 // Within a length, generateBitsTable assigns consecutive codes in symbol order.
 const order:number[][]=Array.from({length:33},()=>[]);
 for(let i=0;i<size;i++){const l=len[i]!;if(l)order[l]!.push(i);}
 const symbols=new Uint16Array(size);let at=0;
 for(let l=1;l<=32;l++){offset[l]=at;if(order[l]!.length)first[l]=bits[order[l]![0]!]!;for(const symbol of order[l]!)symbols[at++]=symbol;}
 for(let i=0;i<size;i++){
  const l=len[i]!;if(!l||l>primaryBits)continue;
  const base=bits[i]!<<(primaryBits-l),span=1<<(primaryBits-l);
  for(let k=0;k<span;k++)primary[base+k]=(i<<5)|l;
 }
 return {primaryBits,primary,first,count,offset,symbols,maxLength};
}

/** MSB-first reader over the byte-swapped bitstream with zeroed padding, as av_fast_padded_malloc provides. */
export class HuffyuvBitReader {
 position:number;
 readonly limit:number;
 constructor(private readonly buffer:Uint8Array,startByte:number,endByte:number,private readonly paddedEnd:number){this.position=startByte*8;this.limit=endByte*8;}
 bitsLeft():number{return this.limit-this.position;}
 private byte(index:number):number{
  if(index<this.buffer.length)return this.buffer[index]!;
  if(index<this.paddedEnd)return 0;
  throw new HuffyuvError('unsupported','HuffYUV bitstream overread beyond the zeroed packet padding is not supported');
 }
 peek(n:number):number{
  const index=this.position>>>3,shift=this.position&7;
  const word=((this.byte(index)<<24)|(this.byte(index+1)<<16)|(this.byte(index+2)<<8)|this.byte(index+3))>>>0;
  return ((word<<shift)>>>0)>>>(32-n);
 }
 skip(n:number):void{this.position+=n;}
 read(n:number):number{const value=this.peek(n);this.position+=n;return value;}
 decode(table:HuffmanDecodeTable):number{
  const entry=table.primary[this.peek(table.primaryBits)]!;
  if(entry>=0){this.position+=entry&31;return entry>>>5;}
  let code=0;
  for(let l=1;l<=table.maxLength;l++){
   code=code*2+this.read(1);
   if(table.count[l]!>0){const index=code-table.first[l]!;if(index>=0&&index<table.count[l]!)return table.symbols[table.offset[l]!+index]!;}
  }
  throw new HuffyuvError('unsupported','Invalid HuffYUV code: corrupt bitstream recovery is not supported');
 }
}
