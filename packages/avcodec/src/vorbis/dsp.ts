// SPDX-License-Identifier: LGPL-2.1-or-later
// The vector kernels the Vorbis decoder calls on the pinned darwin-arm64 reference: libavcodec/aarch64/vorbisdsp_neon.S
// (ff_vorbis_inverse_coupling_neon) and libavutil/aarch64/float_dsp_neon.S (ff_vector_fmul_neon). The inverse MDCT and
// ff_vector_fmul_window_neon are shared with the AAC decoder (../aac/dsp.ts). See ../../NOTICE-VORBIS.

const f32=new Float32Array(1),u32=new Uint32Array(f32.buffer);
const bits=(value:number)=>{f32[0]=value;return u32[0]!;};
const fromBits=(value:number)=>{u32[0]=value>>>0;return f32[0]!;};

/**
 * ff_vorbis_inverse_coupling_neon on `len` (a multiple of 4) floats from mag[magAt] and ang[angAt]. Per lane:
 * le = ang <= 0 (cmle, false for NaN); a = ang with its sign bit flipped by mag's sign bit (eor with mag & 0x80000000);
 * mag' = mag + (le ? a : +0) and ang' = mag - (le ? +0 : a). This differs from vorbis_inverse_coupling_c for zero
 * magnitudes, which is why it is modelled bitwise.
 */
export function inverseCoupling(mag:Float32Array,magAt:number,ang:Float32Array,angAt:number,len:number):void{
 for(let i=0;i<len;i++){
  const m=mag[magAt+i]!,g=ang[angAt+i]!,le=g<=0,a=fromBits(bits(g)^(bits(m)&0x80000000));
  mag[magAt+i]=m+(le?a:0);
  ang[angAt+i]=m-(le?0:a);
 }
}

/** ff_vector_fmul_neon: dst[i] = src0[i] * src1[i], one binary32 rounding per lane. */
export function vectorFmul(dst:Float32Array,dstAt:number,src0:Float32Array,src0At:number,src1:Float32Array,src1At:number,len:number):void{
 for(let i=0;i<len;i++)dst[dstAt+i]=src0[src0At+i]!*src1[src1At+i]!;
}
