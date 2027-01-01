/** Planar float to interleaved signed 16-bit conversion as swri_audio_convert
 * runs it for one frame on the pinned darwin-arm64 reference (libswresample
 * audioconvert.c and aarch64/audio_convert_neon.S, LGPL-2.1-or-later).
 *
 * 'aarch64': the first len & ~15 samples go through NEON: FCVTZS #31 (truncate
 * and saturate to Q31), then SRI #16 (floor to Q15) for two channels, or
 * SQRSHRN #16 (round and saturate) for one. More than two channels take
 * swri_oldapi_conv_fltp_to_s16_nch_neon, which converts groups of four, two
 * and one channel with the same FCVTZS #31 and SRI #16 (or the high halfword
 * of the Q31 lane), so every channel floors like the stereo routine. The
 * remaining samples use the C lrintf path. 'scalar' (-cpuflags 0) is C only.
 * Frame boundaries therefore matter: call once per decoded frame. */
export type FloatToS16Profile='aarch64'|'scalar';
const q31=(x:number)=>{const v=Math.trunc(x*2147483648);return v>2147483647?2147483647:v< -2147483648?-2147483648:v;};
function lrintClip(x:number):number{
 const v=x*32768,low=Math.floor(v),fraction=v-low;
 const r=fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;
 return r>32767?32767:r< -32768?-32768:r;
}
export function convertFloatPlanarToS16(planes:readonly Float32Array[],samples:number,profile:FloatToS16Profile):Int16Array{
 const channels=planes.length,out=new Int16Array(samples*channels);
 if(profile!=='aarch64'&&profile!=='scalar')throw new RangeError('Invalid float-to-s16 profile');
 const simd=profile==='aarch64'?samples&~15:0;
 for(let c=0;c<channels;c++){
  const plane=planes[c]!;
  if(plane.length<samples)throw new RangeError('Short float plane');
  for(let i=0;i<samples;i++){
   const x=plane[i]!;let v:number;
   if(i<simd)v=channels>1?Math.floor(q31(x)/65536):Math.min(32767,Math.max(-32768,Math.floor((q31(x)+32768)/65536)));
   else v=lrintClip(x);
   out[i*channels+c]=v;
  }
 }
 return out;
}
