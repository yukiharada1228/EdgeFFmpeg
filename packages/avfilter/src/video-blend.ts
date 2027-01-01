// SPDX-License-Identifier: LGPL-2.1-or-later
// Blend modes, parameter setup and plane walk adapted from pinned FFmpeg libavfilter/blend_modes.c (DEPTH 8),
// vf_blend_init.h (ff_blend_init, the copy and normal kernels), blend.h (enum BlendMode) and vf_blend.c (config_params,
// blend_frame, filter_slice). Copyright (c) 2013 Paul B Mahol. See ../NOTICE-BLEND.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export class VideoBlendError extends Error {}
/** enum BlendMode in declaration order: the option value of each mode is its index. */
export const blendModes=Object.freeze(['normal','addition','and','average','burn','darken','difference','grainextract','divide','dodge','exclusion','hardlight','lighten','multiply','negation','or','overlay','phoenix','pinlight','reflect','screen','softlight','subtract','vividlight','xor','hardmix','linearlight','glow','grainmerge','multiply128','heat','freeze','extremity','softdifference','geometric','harmonic','bleach','stain','interpolate','hardoverlay'] as const);
export type BlendMode=typeof blendModes[number];
/** The "mode" unit constants of blend_options, in table order (aliases included). */
export const blendModeConstants:Readonly<Record<string,number>>=Object.freeze(Object.fromEntries(([
 ['addition','addition'],['addition128','grainmerge'],['grainmerge','grainmerge'],['and','and'],['average','average'],['burn','burn'],['darken','darken'],
 ['difference','difference'],['difference128','grainextract'],['grainextract','grainextract'],['divide','divide'],['dodge','dodge'],['exclusion','exclusion'],
 ['extremity','extremity'],['freeze','freeze'],['glow','glow'],['hardlight','hardlight'],['hardmix','hardmix'],['heat','heat'],['lighten','lighten'],
 ['linearlight','linearlight'],['multiply','multiply'],['multiply128','multiply128'],['negation','negation'],['normal','normal'],['or','or'],['overlay','overlay'],
 ['phoenix','phoenix'],['pinlight','pinlight'],['reflect','reflect'],['screen','screen'],['softlight','softlight'],['subtract','subtract'],['vividlight','vividlight'],
 ['xor','xor'],['softdifference','softdifference'],['geometric','geometric'],['harmonic','harmonic'],['bleach','bleach'],['stain','stain'],['interpolate','interpolate'],
 ['hardoverlay','hardoverlay'],
] as const).map(([name,mode])=>[name,blendModes.indexOf(mode)])));
/** One FilterParams after config_params: the mode and the double opacity of a component. */
export interface BlendComponent {readonly mode:BlendMode;readonly opacity:number}
/** The four FilterParams (c0..c3) after all_mode/all_opacity overrides. */
export type BlendComponents=readonly [BlendComponent,BlendComponent,BlendComponent,BlendComponent];
/** Eight-bit planar formats of the vf_blend.c pix_fmts list with frame storage here (yuvj links store their yuv twins). */
export const blendStorageFormats:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv444p','yuva420p','gray','gbrp']);
/** vf_blend.c pix_fmts in declared order, native-endian names. */
export const blendPixelFormats:readonly string[]=Object.freeze(('yuva444p yuva422p yuva420p yuvj444p yuvj440p yuvj422p yuvj420p yuvj411p yuv444p yuv440p yuv422p yuv420p yuv411p yuv410p gbrp gbrap gray '
 +'yuv420p9le yuv422p9le yuv444p9le yuva420p9le yuva422p9le yuva444p9le gbrp9le gray9le yuv420p10le yuv422p10le yuv444p10le yuv440p10le yuva420p10le yuva422p10le yuva444p10le gbrp10le gbrap10le gray10le '
 +'yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuva422p12le yuva444p12le gbrp12le gbrap12le gray12le yuv420p14le yuv422p14le yuv444p14le gbrp14le '
 +'yuv420p16le yuv422p16le yuv444p16le yuva420p16le yuva422p16le yuva444p16le gbrp16le gbrap16le gray16le gbrpf32le gbrapf32le grayf32le').split(' '));
const MAX=255,HALF=128;
/** av_clip_uint8 on an int. */
const clip8=(value:number)=>value<0?0:value>MAX?MAX:value;
/** C int division of non-negative operands. */
const div=(a:number,b:number)=>Math.trunc(a/b);
/** lrintf in the default rounding mode: nearest, ties to even. */
const lrintf=(value:number)=>{const floor=Math.floor(value),fraction=value-floor;return fraction>0.5||fraction===0.5&&floor%2!==0?floor+1:floor;};
const f=Math.fround;
/** cosf((float)(A * M_PI / MAX)) for A = 0..255 as the darwin-arm64 reference build's libsystem_m returns it (float32 bit
 * patterns). That cosf is not correctly rounded (A = 138 differs from the correctly rounded value by one ulp), so the
 * results are recorded from the host libm; tests/differential/video-blend.test.ts compares them with it. */
export const blendHostCosf:Float32Array=new Float32Array(Uint32Array.from(`
 3f800000 3f7ffb07 3f7fec1b 3f7fd33e 3f7fb070 3f7f83b3 3f7f4d08 3f7f0c72 3f7ec1f3 3f7e6d8d 3f7e0f45 3f7da71e 3f7d351c 3f7cb942 3f7c3398 3f7ba420
 3f7b0ae1 3f7a67e2 3f79bb27 3f7904b8 3f78449d 3f777adc 3f76a77d 3f75ca88 3f74e407 3f73f402 3f72fa82 3f71f791 3f70eb3a 3f6fd586 3f6eb680 3f6d8e34
 3f6c5cad 3f6b21f7 3f69de1d 3f68912e 3f673b35 3f65dc40 3f64745d 3f63039a 3f618a04 3f6007aa 3f5e7c9d 3f5ce8ea 3f5b4ca2 3f59a7d4 3f57fa92 3f5644eb
 3f5486f1 3f52c0b5 3f50f248 3f4f1bbd 3f4d3d25 3f4b5695 3f49681e 3f4771d3 3f4573c8 3f436e12 3f4160c4 3f3f4bf1 3f3d2fb0 3f3b0c15 3f38e136 3f36af27
 3f347600 3f3235d6 3f2feebe 3f2da0d1 3f2b4c24 3f28f0d1 3f268eec 3f24268e 3f21b7d0 3f1f42c9 3f1cc792 3f1a4644 3f17bef6 3f1531c4 3f129ec5 3f100614
 3f0d67cb 3f0ac402 3f081ad5 3f056c5f 3f02b8ba 3effffff 3efa849a 3ef4ff76 3eef70d1 3ee9d8de 3ee437d1 3ede8de9 3ed8db58 3ed3205e 3ecd5d30 3ec79203
 3ec1bf19 3ebbe4a4 3eb602e5 3eb01a14 3eaa2a68 3ea43423 3e9e3779 3e9834ac 3e922bf2 3e8c1d8e 3e8609b8 3e7fe152 3e73a54a 3e675fc3 3e5b1146 3e4eba46
 3e425b36 3e35f4a1 3e2986f2 3e1d12b4 3e10985c 3e04185e 3def268b 3dd612ff 3dbcf733 3da3d40e 3d8aaa7c 3d62f72e 3d309072 3cfc45f2 3c9760f4 3bc9d94e
 bbc9d90a bc976123 bcfc45e1 bd309089 bd62f725 bd8aaa78 bda3d40a bdbcf72e bdd6130b bdef2686 be04185c be10985a be1d12b2 be2986f7 be35f49f be425b34
 be4eba44 be5b1144 be675fc9 be73a548 be7fe157 be8609b7 be8c1d8d be922bf5 be9834ab be9e377b bea43422 beaa2a67 beb01a13 beb602e4 bebbe4a6 bec1bf18
 bec79202 becd5d2f bed3205d bed8db5b bede8dec bee437d0 bee9d8dd beef70d3 bef4ff75 befa8499 bf000001 bf02b8b8 bf056c5f bf081ad6 bf0ac404 bf0d67ca
 bf100614 bf129ec6 bf1531c2 bf17bef6 bf1a4644 bf1cc794 bf1f42c8 bf21b7d0 bf24268f bf268eeb bf28f0d0 bf2b4c26 bf2da0d0 bf2feebe bf3235d6 bf347601
 bf36af27 bf38e136 bf3b0c16 bf3d2faf bf3f4bf1 bf4160c4 bf436e11 bf4573c8 bf4771d3 bf49681f bf4b5694 bf4d3d26 bf4f1bbe bf50f247 bf52c0b4 bf5486f1
 bf5644ec bf57fa91 bf59a7d5 bf5b4ca3 bf5ce8ea bf5e7c9d bf6007ab bf618a03 bf630399 bf64745e bf65dc41 bf673b35 bf68912e bf69de1e bf6b21f6 bf6c5cad
 bf6d8e34 bf6eb67f bf6fd585 bf70eb3a bf71f792 bf72fa82 bf73f402 bf74e407 bf75ca88 bf76a77c bf777adc bf78449d bf7904b8 bf79bb27 bf7a67e2 bf7b0ae1
 bf7ba420 bf7c3398 bf7cb942 bf7d351b bf7da71e bf7e0f45 bf7e6d8d bf7ec1f3 bf7f0c72 bf7f4d08 bf7f83b3 bf7fb070 bf7fd33e bf7fec1b bf7ffb07 bf800000
`.trim().split(/\s+/),hex=>Number.parseInt(hex,16)).buffer);
const MULTIPLY=(x:number,a:number,b:number)=>x*div(a*b,MAX);
const SCREEN=(x:number,a:number,b:number)=>MAX-x*div((MAX-a)*(MAX-b),MAX);
const BURN=(a:number,b:number)=>a===0?a:Math.max(0,MAX-div((MAX-b)<<8,a));
const DODGE=(a:number,b:number)=>a===MAX?a:Math.min(MAX,div(b<<8,MAX-a));
/** MDIV for DEPTH 8: 0.125f * (1 << 8). */
const MDIV=32;
/** The EXPR of each fn() in blend_modes.c at DEPTH 8, as the int (or long) value the kernel subtracts top from. */
const expressions:Readonly<Record<Exclude<BlendMode,'normal'>,(A:number,B:number)=>number>>=Object.freeze({
 addition:(A,B)=>Math.min(MAX,A+B),
 grainmerge:(A,B)=>clip8(A+B-HALF),
 multiply:(A,B)=>MULTIPLY(1,A,B),
 // (A - HALF) * B / MDIV + HALF in float, then CLIP's implicit float-to-int truncation.
 multiply128:(A,B)=>clip8(Math.trunc(f(f((A-HALF)*B/MDIV)+HALF))),
 negation:(A,B)=>MAX-Math.abs(MAX-A-B),
 extremity:(A,B)=>Math.abs(MAX-A-B),
 grainextract:(A,B)=>clip8(HALF+A-B),
 screen:(A,B)=>SCREEN(1,A,B),
 overlay:(A,B)=>A<HALF?MULTIPLY(2,A,B):SCREEN(2,A,B),
 hardlight:(A,B)=>B<HALF?MULTIPLY(2,B,A):SCREEN(2,B,A),
 hardmix:(A,B)=>A<MAX-B?0:MAX,
 heat:(A,B)=>A===0?0:MAX-Math.min(div((MAX-B)*(MAX-B),A),MAX),
 freeze:(A,B)=>B===0?0:MAX-Math.min(div((MAX-A)*(MAX-A),B),MAX),
 divide:(A,B)=>clip8(B===0?MAX:div(MAX*A,B)),
 dodge:(A,B)=>DODGE(A,B),
 burn:(A,B)=>BURN(A,B),
 softlight:(A,B)=>clip8(div(A*A,MAX)+2*div(B*div(A*(MAX-A),MAX),MAX)),
 exclusion:(A,B)=>A+B-div(2*A*B,MAX),
 pinlight:(A,B)=>B<HALF?Math.min(A,2*B):Math.max(A,2*(B-HALF)),
 phoenix:(A,B)=>Math.min(A,B)-Math.max(A,B)+MAX,
 reflect:(A,B)=>B===MAX?B:Math.min(MAX,div(A*A,MAX-B)),
 glow:(A,B)=>A===MAX?A:Math.min(MAX,div(B*B,MAX-A)),
 vividlight:(A,B)=>A<HALF?BURN(2*A,B):DODGE(2*(A-HALF),B),
 linearlight:(A,B)=>clip8(B<HALF?B+2*A-MAX:B+2*(A-HALF)),
 softdifference:(A,B)=>clip8(A>B?(B===MAX?0:div((A-B)*MAX,MAX-B)):(B===0?0:div((B-A)*MAX,B))),
 bleach:(A,B)=>(MAX-B)+(MAX-A)-MAX,
 stain:(A,B)=>2*MAX-A-B,
 // A * M_PI / MAX in double, narrowed to float for cosf; the rest float32, then lrintf.
 interpolate:(A,B)=>lrintf(f(f(MAX*f(f(2-blendHostCosf[A]!)-blendHostCosf[B]!))*0.25)),
 hardoverlay:(A,B)=>A===MAX?MAX:Math.min(MAX,div(MAX*B,2*MAX-2*A)*(A>HALF?1:0)+div(2*A*B,MAX)*(A<=HALF?1:0)),
 average:(A,B)=>(A+B)>>1,
 subtract:(A,B)=>Math.max(0,A-B),
 difference:(A,B)=>Math.abs(A-B),
 darken:(A,B)=>Math.min(A,B),
 lighten:(A,B)=>Math.max(A,B),
 and:(A,B)=>A&B,
 or:(A,B)=>A|B,
 xor:(A,B)=>A^B,
 geometric:(A,B)=>lrintf(f(Math.sqrt(A*B))),
 harmonic:(A,B)=>A===0&&B===0?0:div(2*A*B,A+B),
});
/** fmaf(a, b, c) for the contracted multiply-adds of the reference build: exact in binary64 when the sum needs no
 * rounding (then one float32 rounding), else the exact software FMA. */
const fmaf=(a:number,b:number,c:number)=>{
 const p=a*b,s=p+c,bv=s-p,error=(p-(s-bv))+(c-bv);
 return error===0?f(s):fusedMultiplyAdd(a,b,c,24);
};
/** How one plane is produced: a copy of top or bottom, or a 65536-entry table of the truncated float results indexed by
 * top << 8 | bottom. fcvtzu marks the kernels whose 16-pixel vector loop converts with fcvtzu.4s (negative results
 * saturate to 0) while the 4-pixel and scalar tails convert with fcvtzs and keep the low byte. */
export type BlendKernel={readonly kind:'copytop'|'copybottom'}|{readonly kind:'table';readonly table:Int16Array;readonly fcvtzu:boolean};
/**
 * ff_blend_init at depth 8: opacity 0 on a non-normal mode copies top; normal copies top at opacity 1 and bottom at
 * opacity 0, else runs blend_normal_8bit (top * opacity + bottom * (1.f - opacity), contracted to fmadd after the
 * bottom product). Every other mode runs top + (EXPR - top) * opacity with the float opacity, contracted to one fmadd.
 * The float result is converted by truncation; bleach is the only mode whose EXPR goes negative, and only its vector
 * loop saturates (checked in the reference vf_blend.o).
 */
export function blendKernel(component:BlendComponent):BlendKernel{
 const {mode,opacity}=component;
 if(!blendModes.includes(mode)||typeof opacity!=='number'||!(opacity>=0&&opacity<=1))throw new VideoBlendError('Invalid blend component');
 if(opacity===0&&mode!=='normal')return {kind:'copytop'};
 if(mode==='normal'&&opacity===1)return {kind:'copytop'};
 if(mode==='normal'&&opacity===0)return {kind:'copybottom'};
 const op=f(opacity),table=new Int16Array(65536);
 if(mode==='normal'){const rest=f(1-op);for(let A=0;A<256;A++)for(let B=0;B<256;B++)table[A<<8|B]=Math.trunc(fmaf(A,op,f(B*rest)));}
 else{const expr=expressions[mode];for(let A=0;A<256;A++)for(let B=0;B<256;B++)table[A<<8|B]=Math.trunc(fmaf(expr(A,B)-A,op,A));}
 return {kind:'table',table,fcvtzu:mode==='bleach'};
}
/** Resolved per-plane kernels of one configured blend. */
export type BlendKernels=readonly [BlendKernel,BlendKernel,BlendKernel,BlendKernel];
export function blendKernels(components:BlendComponents):BlendKernels{return [blendKernel(components[0]),blendKernel(components[1]),blendKernel(components[2]),blendKernel(components[3])];}
const validate=(frame:VideoFrameData,maxFrameBytes:number)=>{
 const storage=videoStoragePixelFormat(frame.pixelFormat);
 if(!blendStorageFormats.includes(storage))throw new VideoBlendError(`blend in pixel format ${frame.pixelFormat} is not implemented`);
 const layout=pixelLayout(storage,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new VideoBlendError('Blend frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoBlendError('Invalid blend plane count');
 let total=0;
 for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new VideoBlendError('Invalid blend plane stride or storage');
  total+=data.length;}
 if(total>maxFrameBytes)throw new VideoBlendError('Blend input storage exceeds allocation limit');
 if(frame.pts&&(typeof frame.pts.value!=='bigint'||frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new VideoBlendError('Invalid blend timestamp');
 return layout;
};
/** A tight copy of a frame (the passthrough of a framesync event without a bottom frame). */
export function copyBlendFrame(frame:VideoFrameData,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 options.signal?.throwIfAborted();const layout=validate(frame,options.maxFrameBytes),data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries())for(let row=0;row<plane.height;row++){const start=row*frame.linesizes[index]!;data.set(frame.planes[index]!.subarray(start,start+plane.rowBytes),plane.offset+row*plane.rowBytes);}
 return {width:frame.width,height:frame.height,pixelFormat:frame.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/**
 * blend_frame: a fresh output of top's size with top's properties (av_frame_copy_props), every plane of the format
 * (AV_CEIL_RSHIFT chroma sizes on planes 1 and 2) produced by the component kernel of that plane index. Slices split
 * rows only and every row has the plane width, so the result does not depend on the thread count.
 */
export function blendVideoFrames(top:VideoFrameData,bottom:VideoFrameData,kernels:BlendKernels,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 options.signal?.throwIfAborted();
 const layout=validate(top,options.maxFrameBytes),other=validate(bottom,options.maxFrameBytes);
 if(other.pixelFormat!==layout.pixelFormat||bottom.width!==top.width||bottom.height!==top.height)throw new VideoBlendError('blend input frames differ in format or size');
 const data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const kernel=kernels[index]!,T=top.planes[index]!,Bt=bottom.planes[index]!,ts=top.linesizes[index]!,bs=bottom.linesizes[index]!,w=plane.rowBytes,vector=w>=16?w&~15:0;
  for(let y=0;y<plane.height;y++){
   options.signal?.throwIfAborted();const o=plane.offset+y*w,tr=y*ts,br=y*bs;
   if(kernel.kind!=='table'){data.set(kernel.kind==='copytop'?T.subarray(tr,tr+w):Bt.subarray(br,br+w),o);continue;}
   const {table,fcvtzu}=kernel;
   for(let x=0;x<w;x++){const t=table[T[tr+x]!<<8|Bt[br+x]!]!;data[o+x]=fcvtzu&&x<vector&&t<0?0:t&255;}
  }
 }
 return {width:top.width,height:top.height,pixelFormat:top.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:top.pts===null?null:{value:top.pts.value,timeBase:{...top.pts.timeBase}},metadata:{...top.metadata}};
}
