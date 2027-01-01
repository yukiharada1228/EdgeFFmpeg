// SPDX-License-Identifier: LGPL-2.1-or-later
// Float tables of the AAC decoder computed like the pinned FFmpeg 9.0.2 initialisers: ff_cbrt_tableinit
// (libavcodec/cbrt_tablegen.h, cbrt_tablegen_common.c), aac_tableinit's ff_aac_pow2sf_tab (libavcodec/aactab.c),
// ff_kbd_window_init (libavcodec/kbdwin.c with libavutil/mathematics.c av_bessel_i0) and ff_sine_window_init
// (libavcodec/sinewin_tablegen.h). Each table is compared with the pinned static library by the AAC oracle
// (tests/differential/aac.test.ts). See ../../NOTICE-AAC.

/** ff_cbrt_tab: the float bit patterns of n^(4/3) for n < 8192. */
export const cbrtTab:Uint32Array=(()=>{
 const LUT=1<<13,TMP=LUT/2,tmp=new Float64Array(TMP).fill(1);
 // ff_cbrt_dbl_tableinit: (2 idx + 1)^(4/3) built from the prime-power factors.
 for(let idx=1;idx<45;idx++){
  if(tmp[idx]===1){
   const i=2*idx+1,value=i*Math.cbrt(i);
   for(let k=i;k<LUT;k*=i)for(let j=k>>1;j<TMP;j+=k)tmp[j]=tmp[j]!*value;
  }
 }
 for(let idx=45;idx<TMP;idx++){
  if(tmp[idx]===1){const i=2*idx+1,value=i*Math.cbrt(i);for(let j=idx;j<TMP;j+=i)tmp[j]=tmp[j]!*value;}
 }
 const table=new Uint32Array(LUT),bits=new Float32Array(1),word=new Uint32Array(bits.buffer),cbrt2=2*Math.cbrt(2);
 for(let idx=TMP-1;idx>=0;idx--){
  let value=tmp[idx]!;
  for(let i=2*idx+1;i<LUT;i*=2){bits[0]=value;table[i]=word[0]!;value*=cbrt2;}
 }
 table[0]=0;
 return table;
})();

/** ff_aac_pow2sf_tab[i] = 2^((i - 200) / 4), computed with the float recurrence of aac_tableinit. */
export const pow2sfTab:Float32Array=(()=>{
 const exp2Lut=Float32Array.of(1.00000000000000000000,1.04427378242741384032,1.09050773266525765921,1.13878863475669165370,1.18920711500272106672,1.24185781207348404859,1.29683955465100966593,1.35425554693689272830,1.41421356237309504880,1.47682614593949931139,1.54221082540794082361,1.61049033194925430818,1.68179283050742908606,1.75625216037329948311,1.83400808640934246349,1.91520656139714729387);
 const table=new Float32Array(428);let t1=Math.fround(8.8817841970012523233890533447265625e-16),previous=0;
 for(let i=0;i<428;i++){
  const current=4*(i%4);
  if(current<previous)t1=Math.fround(t1*2);
  table[i]=t1*exp2Lut[current]!;
  previous=current;
 }
 return table;
})();

const P1=[-2.2335582639474375249e+15,-5.5050369673018427753e+14,-3.2940087627407749166e+13,-8.4925101247114157499e+11,-1.1912746104985237192e+10,-1.0313066708737980747e+08,-5.9545626019847898221e+05,-2.4125195876041896775e+03,-7.0935347449210549190e+00,-1.5453977791786851041e-02,-2.5172644670688975051e-05,-3.0517226450451067446e-08,-2.6843448573468483278e-11,-1.5982226675653184646e-14,-5.2487866627945699800e-18];
const Q1=[-2.2335582639474375245e+15,7.8858692566751002988e+12,-1.2207067397808979846e+10,1.0377081058062166144e+07,-4.8527560179962773045e+03,1.0];
const P2=[-2.2210262233306573296e-04,1.3067392038106924055e-02,-4.4700805721174453923e-01,5.5674518371240761397e+00,-2.3517945679239481621e+01,3.1611322818701131207e+01,-9.6090021968656180000e+00];
const Q2=[-5.5194330231005480228e-04,3.2547697594819615062e-02,-1.1151759188741312645e+00,1.3982595353892851542e+01,-6.0228002066743340583e+01,8.5539563258012929600e+01,-3.1446690275135491500e+01,1.0];
/** eval_poly: unfused Horner from the highest coefficient. */
function evalPoly(coefficients:readonly number[],x:number):number{let sum=coefficients[coefficients.length-1]!;for(let i=coefficients.length-2;i>=0;i--){sum*=x;sum+=coefficients[i]!;}return sum;}
/** av_bessel_i0 (both Blair-Edwards intervals). */
export function besselI0(x:number):number{
 if(x===0)return 1;
 x=Math.abs(x);
 if(x<=15){const y=x*x;return evalPoly(P1,y)/evalPoly(Q1,y);}
 const y=1/x-1/15,r=evalPoly(P2,y)/evalPoly(Q2,y);
 return Math.exp(x)/Math.sqrt(x)*r;
}
/** ff_kbd_window_init(window, alpha, n). The scale accumulation's FMADD multiplies by 1 or 2, which is exact. */
export function kbdWindow(alpha:number,n:number):Float32Array{
 const window=new Float32Array(n),temp=new Float64Array(n/2+1),a=Math.fround(alpha)*Math.PI/n,alpha2=4*a*a;
 let sum=0,scale=0;
 for(let i=0;i<=n/2;i++){temp[i]=besselI0(Math.sqrt(i*(n-i)*alpha2));scale+=temp[i]!*(1+(i&&i<n/2?1:0));}
 scale=1/(scale+1);
 let i=0;
 for(;i<=n/2;i++){sum+=temp[i]!;window[i]=Math.sqrt(sum*scale);}
 for(;i<n;i++){sum+=temp[n-i]!;window[i]=Math.sqrt(sum*scale);}
 return window;
}
/**
 * The reference libsystem_m sinf (macOS 26.5, arm64) is not correctly rounded: for these window indices it returns the
 * binary32 neighbour of the correctly rounded sine. Measured with the AAC oracle against the pinned static libavcodec;
 * tests/differential/aac.test.ts checks every window value again.
 */
const SINF_NEIGHBOURS:Readonly<Record<number,readonly (readonly [number,number])[]>>={
 1024:[[57,0x3db4684e],[223,0x3eac1e29],[289,0x3edbf8fd],[309,0x3eea0d1c],[311,0x3eeb727a],[322,0x3ef315c2],[356,0x3f051f75],[375,0x3f0b7046],[441,0x3f206c6b],[446,0x3f21f2ec],[461,0x3f2677b7],[462,0x3f26c40a],[481,0x3f2c5ae8],[482,0x3f2ca530]],
 128:[[15,0x3e419b38],[19,0x3e72b651],[24,0x3e97a117]],
};
/** ff_sine_window_init: sinf((i + 0.5) * (M_PI / (2.0 * n))) with the argument rounded to float. */
export function sineWindow(n:number):Float32Array{
 const window=new Float32Array(n),step=Math.PI/(2*n),bits=new Uint32Array(window.buffer);
 for(let i=0;i<n;i++)window[i]=Math.sin(Math.fround((i+0.5)*step));
 for(const [index,value] of SINF_NEIGHBOURS[n]??[]){
  if(Math.abs(bits[index]!-value)!==1)throw new Error('Unexpected sinf neighbour table');
  bits[index]=value;
 }
 return window;
}
/** ff_aac_kbd_long_1024, ff_aac_kbd_short_128, ff_sine_1024 and ff_sine_128. */
export const kbdLong1024=kbdWindow(4,1024),kbdShort128=kbdWindow(6,128),sine1024=sineWindow(1024),sine128=sineWindow(128);
