// SPDX-License-Identifier: LGPL-2.1-or-later
// AV_QSORT is adapted from pinned FFmpeg libavutil/qsort.h. libcQsort restates the reference host's C library
// qsort (the FreeBSD-derived introsort of Apple Libc stdlib/FreeBSD/qsort.c with its heapsort fallback) so that
// comparator ties keep the element order the pinned darwin-arm64 binary produces. See ../NOTICE-PALETTE.
export type Comparator<T>=(a:T,b:T)=>number;
const swap=<T>(array:T[],i:number,j:number)=>{const t=array[i]!;array[i]=array[j]!;array[j]=t;};
/** AV_QSORT(p, num, type, cmp) on array[start .. start+num-1], element moves as the macro does them. */
export function avQsort<T>(array:T[],start:number,num:number,cmp:Comparator<T>):void{
 const stack:[number,number][]=[[start,start+num-1]];
 while(stack.length){
  let [low,end]=stack.pop()!;
  while(low<end){
   if(low<end-1){
    let checksort=false,right=end-2,left=low+1,mid=low+((end-low)>>1);
    if(cmp(array[low]!,array[end]!)>0){if(cmp(array[end]!,array[mid]!)>0)swap(array,low,mid);else swap(array,low,end);}
    else if(cmp(array[low]!,array[mid]!)>0)swap(array,low,mid);else checksort=true;
    if(cmp(array[mid]!,array[end]!)>0){swap(array,mid,end);checksort=false;}
    if(low===end-2)break;
    swap(array,end-1,mid);
    while(left<=right){
     while(left<=right&&cmp(array[left]!,array[end-1]!)<0)left++;
     while(left<=right&&cmp(array[right]!,array[end-1]!)>0)right--;
     if(left<=right){swap(array,left,right);left++;right--;}
    }
    swap(array,end-1,left);
    if(checksort&&(mid===left-1||mid===left)){
     mid=low;while(mid<end&&cmp(array[mid]!,array[mid+1]!)<=0)mid++;
     if(mid===end)break;
    }
    if(end-left<left-low){stack.push([low,right]);low=left+1;}
    else{stack.push([left+1,end]);end=right;}
   }else{if(cmp(array[low]!,array[end]!)>0)swap(array,low,end);break;}
  }
 }
}
/** flsl: index of the most significant set bit, 1-based; 0 for 0. */
const fls=(value:number)=>value?32-Math.clz32(value):0;
/** heapsort(3) of the same C library (stdlib/FreeBSD/heapsort.c): CREATE then SELECT with the one-based index arithmetic. */
export function libcHeapsort<T>(array:T[],base:number,nmemb:number,cmp:Comparator<T>):void{
 if(nmemb<=1)return;
 // One-based addressing: element k lives at array[base+k-1].
 const at=(k:number)=>array[base+k-1]!,set=(k:number,v:T)=>{array[base+k-1]=v;};
 // CREATE(initval, ...): sift the parent down while a larger child exists.
 const create=(initval:number)=>{
  for(let par_i=initval,child_i=par_i*2;child_i<=nmemb;par_i=child_i,child_i=par_i*2){
   if(child_i<nmemb&&cmp(at(child_i),at(child_i+1))<0)child_i++;
   if(cmp(at(child_i),at(par_i))<=0)break;
   const tmp=at(par_i);set(par_i,at(child_i));set(child_i,tmp);
  }
 };
 for(let l=Math.floor(nmemb/2)+1;--l;)create(l);
 // SELECT: while (nmemb > 1) { k = tmp of the root slot ... }
 while(nmemb>1){
  const k=at(nmemb);set(nmemb,at(1));--nmemb;
  // SELECT(par_i, child_i, nmemb, par, child, size, k, count, tmp1, tmp2)
  let par_i=1,child_i:number;
  for(;(child_i=par_i*2)<=nmemb;par_i=child_i){
   if(child_i<nmemb&&cmp(at(child_i),at(child_i+1))<0)child_i++;
   set(par_i,at(child_i));
  }
  for(;;){
   child_i=par_i;par_i=Math.floor(child_i/2);
   if(child_i===1||cmp(k,at(par_i))<0){set(child_i,k);break;}
   set(child_i,at(par_i));
  }
 }
}
/** _isort: insertion sort that gives up (returning false) after swapLimit swaps when swapLimit is nonzero. */
function isort<T>(array:T[],a:number,n:number,cmp:Comparator<T>,swapLimit:number):boolean{
 let count=0;
 for(let pm=a+1;pm<a+n;pm++)for(let pl=pm;pl>a&&cmp(array[pl-1]!,array[pl]!)>0;pl--){swap(array,pl,pl-1);if(swapLimit&&++count>swapLimit)return false;}
 return true;
}
const med3=<T>(array:T[],a:number,b:number,c:number,cmp:Comparator<T>)=>cmp(array[a]!,array[b]!)<0?(cmp(array[b]!,array[c]!)<0?b:(cmp(array[a]!,array[c]!)<0?c:a)):(cmp(array[b]!,array[c]!)>0?b:(cmp(array[a]!,array[c]!)<0?a:c));
const vecswap=<T>(array:T[],a:number,b:number,n:number)=>{for(let i=0;i<n;i++)swap(array,a+i,b+i);};
function introsort<T>(array:T[],a:number,n:number,cmp:Comparator<T>,depthLimit:number):void{
 for(;;){
  if(depthLimit--<=0){libcHeapsort(array,a,n,cmp);return;}
  let swapped=false;
  if(n<=7){isort(array,a,n,cmp,0);return;}
  let pm=a+(n>>>1);
  {
   let pl=a,pn=a+n-1;
   if(n>40){const d=n>>>3;pl=med3(array,pl,pl+d,pl+2*d,cmp);pm=med3(array,pm-d,pm,pm+d,cmp);pn=med3(array,pn-2*d,pn-d,pn,cmp);}
   pm=med3(array,pl,pm,pn,cmp);
  }
  swap(array,a,pm);
  let pa=a+1,pb=a+1,pc=a+n-1,pd=a+n-1;
  for(;;){
   let r:number;
   while(pb<=pc&&(r=cmp(array[pb]!,array[a]!))<=0){if(r===0){swapped=true;swap(array,pa,pb);pa++;}pb++;}
   while(pb<=pc&&(r=cmp(array[pc]!,array[a]!))>=0){if(r===0){swapped=true;swap(array,pc,pd);pd--;}pc--;}
   if(pb>pc)break;
   swap(array,pb,pc);swapped=true;pb++;pc--;
  }
  const pn=a+n;
  let d1=Math.min(pa-a,pb-pa);vecswap(array,a,pb-d1,d1);
  d1=Math.min(pd-pc,pn-pd-1);vecswap(array,pb,pn-d1,d1);
  // No swap in the partition pass: a bounded insertion sort; on overflow the partition bounds computed above are kept.
  if(!swapped&&isort(array,a,n,cmp,1+(n>>>2)))return;
  d1=pb-pa;const d2=pd-pc;
  if(d1<=d2){
   if(d1>1)introsort(array,a,d1,cmp,depthLimit);
   if(d2>1){a=pn-d2;n=d2;continue;}
  }else{
   if(d2>1)introsort(array,pn-d2,d2,cmp,depthLimit);
   if(d1>1){n=d1;continue;}
  }
  return;
 }
}
/** qsort(3) of the reference host on array[start .. start+n-1]. */
export function libcQsort<T>(array:T[],start:number,n:number,cmp:Comparator<T>):void{if(n>1)introsort(array,start,n,cmp,2*(fls(n)-1));}
