/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libswresample/audioconvert.c (swri_audio_convert)
 * and libswresample/aarch64/audio_convert_{init.c,neon.S} adaptation: planar
 * binary32 to packed s16 as Native arm64 converts it by default. The first
 * len & ~15 samples take the NEON path (fcvtzs #31, then a rounding saturating
 * narrow for one channel or the high halfword for two or more); the rest use
 * av_clip_int16(lrintf(x * 32768)). See ../NOTICE-AC3.
 */
/** fcvtzs Wd, Sn, #31: truncate x*2^31 toward zero, saturating; NaN is 0. */
function fcvtzs31(x:number):number{
 if(Number.isNaN(x))return 0;
 const v=Math.trunc(x*2147483648);
 return v>2147483647?2147483647:v< -2147483648?-2147483648:v;
}
function lrintClip16(x:number):number{
 const y=Math.fround(x*32768);
 if(Number.isNaN(y))return 0;
 const low=Math.floor(y),fraction=y-low,rounded=fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;
 return rounded>32767?32767:rounded< -32768?-32768:rounded;
}
/** planes: one Float32Array per channel (samples each); returns interleaved little-endian s16. */
export function convertFltpToS16Neon(planes:readonly Float32Array[],samples:number):Uint8Array{
 const channels=planes.length;
 if(!Number.isSafeInteger(samples)||samples<0||channels<1||planes.some(plane=>plane.length<samples))throw new RangeError('Invalid planar float input');
 const out=new Uint8Array(samples*channels*2),view=new DataView(out.buffer),simd=samples&~15;
 for(let c=0;c<channels;c++){
  const plane=planes[c]!;
  for(let i=0;i<samples;i++){
   let value:number;
   if(i<simd){
    const t=fcvtzs31(plane[i]!);
    if(channels===1){const r=Math.floor((t+32768)/65536);value=r>32767?32767:r;}
    else value=Math.floor(t/65536);
   }else value=lrintClip16(plane[i]!);
   view.setInt16((i*channels+c)*2,value,true);
  }
 }
 return out;
}
/** Planar to packed binary32 (a copy in any cpuflags profile). */
export function interleaveFltp(planes:readonly Float32Array[],samples:number):Uint8Array{
 const channels=planes.length,out=new Uint8Array(samples*channels*4),view=new DataView(out.buffer);
 for(let c=0;c<channels;c++){const plane=planes[c]!;for(let i=0;i<samples;i++)view.setFloat32((i*channels+c)*4,plane[i]!,true);}
 return out;
}
