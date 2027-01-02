// SPDX-License-Identifier: LGPL-2.1-or-later
// libavcodec/rle.c adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: ff_rle_count_pixels and
// ff_rle_encode for any pixel size, as the targa and sgi encoders call them. Copyright (c) 2007 Bobby Bingham.
// See ../NOTICE-TARGA and ../NOTICE-SGI.

const samePixel=(data:Uint8Array,a:number,b:number,bpp:number)=>{for(let i=0;i<bpp;i++)if(data[a+i]!==data[b+i])return false;return true;};
/**
 * ff_rle_count_pixels: the length (at most 127 and len) of the run of identical (same) or pairwise different (!same)
 * pixels of bpp bytes at start.
 */
export function rleCountPixels(data:Uint8Array,start:number,len:number,bpp:number,same:boolean):number{
 let count=1;const limit=Math.min(127,len);
 for(let pos=start+bpp;count<limit;pos+=bpp,count++){
  if(same!==samePixel(data,pos-bpp,pos,bpp)){
   if(!same){
    // With bpp 1, 0 1 1 0 is cheaper as one raw block; otherwise the identical pixels are left to the next RLE run.
    if(bpp===1&&count+1<limit&&data[pos]!==data[pos+1])continue;
    count--;
   }
   break;
  }
 }
 return count;
}
/**
 * ff_rle_encode(outbuf, out_size, ptr, bpp, w, add_rep, xor_rep, add_raw, xor_raw) writing into output at outOffset:
 * the bytes written, or -1 when out_size would be exceeded (a repeat needs bpp + 1 bytes, a literal of count pixels
 * more than bpp * count).
 */
export function rleEncode(output:Uint8Array,outOffset:number,outSize:number,data:Uint8Array,start:number,bpp:number,width:number,addRep:number,xorRep:number,addRaw:number,xorRaw:number):number{
 let out=outOffset,ptr=start,count:number;
 const end=outOffset+outSize;
 for(let x=0;x<width;x+=count){
  if((count=rleCountPixels(data,ptr,width-x,bpp,true))>1){
   if(out+bpp+1>end)return -1;
   output[out++]=((count^xorRep)+addRep)&255;
   output.set(data.subarray(ptr,ptr+bpp),out);out+=bpp;
  }else{
   count=rleCountPixels(data,ptr,width-x,bpp,false);
   if(out+bpp*count>=end)return -1;
   output[out++]=((count^xorRaw)+addRaw)&255;
   output.set(data.subarray(ptr,ptr+bpp*count),out);out+=bpp*count;
  }
  ptr+=count*bpp;
 }
 return out-outOffset;
}
