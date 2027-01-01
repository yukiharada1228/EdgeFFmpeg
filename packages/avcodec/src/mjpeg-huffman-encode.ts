// SPDX-License-Identifier: LGPL-2.1-or-later
// Optimal JPEG Huffman tables as libavcodec/mjpegenc_huffman.c builds them (ff_mjpeg_encode_huffman_close
// and the package-merge mjpegenc_huffman_compute_bits, with the unstable AV_QSORT of libavutil/qsort.h whose
// tie order decides which equally frequent symbols get which lengths), and ff_mjpeg_build_huffman_codes of
// libavcodec/mjpegenc_common.c. See ../NOTICE-MJPEG.
interface PTable {value:number;prob:number}
/** AV_QSORT over prob (compare_by_prob: a.prob - b.prob), element for element. */
export function avQsortByProb(table:PTable[]):void{
 const cmp=(a:number,b:number)=>table[a]!.prob-table[b]!.prob;
 const swap=(a:number,b:number)=>{const t=table[a]!;table[a]=table[b]!;table[b]=t;};
 const stack:[number,number][]=[[0,table.length-1]];
 while(stack.length){
  let [start,end]=stack.pop()!;
  while(start<end){
   if(start<end-1){
    let checksort=0,right=end-2,left=start+1,mid=start+((end-start)>>1);
    if(cmp(start,end)>0){if(cmp(end,mid)>0)swap(start,mid);else swap(start,end);}
    else{if(cmp(start,mid)>0)swap(start,mid);else checksort=1;}
    if(cmp(mid,end)>0){swap(mid,end);checksort=0;}
    if(start===end-2)break;
    swap(end-1,mid);
    while(left<=right){
     while(left<=right&&cmp(left,end-1)<0)left++;
     while(left<=right&&cmp(right,end-1)>0)right--;
     if(left<=right){swap(left,right);left++;right--;}
    }
    swap(end-1,left);
    if(checksort&&(mid===left-1||mid===left)){
     mid=start;
     while(mid<end&&cmp(mid,mid+1)<=0)mid++;
     if(mid===end)break;
    }
    if(end-left<left-start){stack.push([start,right]);start=left+1;}
    else{stack.push([left+1,end]);end=right;}
   }else{
    if(cmp(start,end)>0)swap(start,end);
    break;
   }
  }
 }
}
interface MergeList {nitems:number;itemIdx:number[];probability:number[];items:number[]}
/** mjpegenc_huffman_compute_bits: sorts the table and returns counts[0..maxLength] of the code lengths over symbols 0..255. */
function computeBits(table:PTable[],maxLength:number):Uint8Array{
 const size=table.length;
 let to:MergeList={nitems:0,itemIdx:[0],probability:[],items:[]},from:MergeList={nitems:0,itemIdx:[0],probability:[],items:[]};
 avQsortByProb(table);
 let i=0;
 for(let times=0;times<=maxLength;times++){
  to.nitems=0;to.itemIdx=[0];to.probability=[];to.items=[];
  let j=0;
  if(times<maxLength)i=0;
  while(i<size||j+1<from.nitems){
   to.nitems++;
   to.itemIdx[to.nitems]=to.itemIdx[to.nitems-1]!;
   if(i<size&&(j+1>=from.nitems||table[i]!.prob<from.probability[j]!+from.probability[j+1]!)){
    to.items[to.itemIdx[to.nitems]!++]=table[i]!.value;
    to.probability[to.nitems-1]=table[i]!.prob;
    i++;
   }else{
    for(let k=from.itemIdx[j]!;k<from.itemIdx[j+2]!;k++)to.items[to.itemIdx[to.nitems]!++]=from.items[k]!;
    to.probability[to.nitems-1]=from.probability[j]!+from.probability[j+1]!;
    j+=2;
   }
  }
  const temp=to;to=from;from=temp;
 }
 const min=size-1<from.nitems?size-1:from.nitems,nbits=new Int32Array(257);
 for(let k=0;k<from.itemIdx[min]!;k++)nbits[from.items[k]!]!++;
 const counts=new Uint8Array(maxLength+1);
 for(let symbol=0;symbol<256;symbol++)counts[nbits[symbol]!]!++;
 return counts;
}
/** ff_mjpeg_encode_huffman_close: bits[1..16] and the values ordered by decreasing frequency. */
export function optimalHuffmanTable(counts:ArrayLike<number>):{readonly bits:Uint8Array;readonly values:Uint8Array}{
 const table:PTable[]=[];
 for(let value=0;value<256;value++)if(counts[value])table.push({value,prob:counts[value]!});
 const nval=table.length;
 table.push({value:256,prob:0});
 const bits=computeBits(table,16),values=new Uint8Array(nval);
 for(let k=0;k<nval;k++)values[k]=table[nval-k]!.value;
 return {bits,values};
}
/** ff_mjpeg_build_huffman_codes: code length and canonical code per symbol. */
export function buildHuffmanCodes(bits:ArrayLike<number>,values:ArrayLike<number>):{readonly size:Uint8Array;readonly code:Uint16Array}{
 const size=new Uint8Array(256),code=new Uint16Array(256);let k=0,next=0;
 for(let length=1;length<=16;length++){
  const count=bits[length]??0;
  for(let j=0;j<count;j++){const symbol=values[k++]!;size[symbol]=length;code[symbol]=next;next++;}
  next<<=1;
 }
 return {size,code};
}
