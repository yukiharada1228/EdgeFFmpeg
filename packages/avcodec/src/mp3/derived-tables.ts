// Runtime-initialized tables of the pinned FFmpeg 9.0.2 MPEG audio decoder:
// mpegaudiodec_common_tablegen.h (table_4_3), mpegaudio_tablegen.h (expval),
// mpegaudiodec_template.c decode_init_static (is_table_lsf), mpegaudiodsp.c
// mpadsp_init_tabs (mdct windows) and mpegaudiodsp_template.c mpa_synth_init.
// LGPL-2.1-or-later. libm calls go through the reference-host shims below.
import {mpaEnwindow} from './tables.js';
import {referenceCbrt,referenceCos,referenceExp2,referenceSin} from './reference-libm.js';

const IMDCT_SCALAR=1.759,FRAC_BITS=23,TABLE_4_3_SIZE=(8191+16)*4,MDCT_BUF_SIZE=40;
const exp2Lut=[1.00000000000000000000,1.18920711500272106672,Math.SQRT2,1.68179283050742908606];
function frexp(value:number):[number,number]{
 if(value===0||!Number.isFinite(value))return [value,0];
 let exponent=Math.max(-1073,Math.floor(Math.log2(Math.abs(value))))+1,mantissa=value*2**-exponent;
 while(Math.abs(mantissa)<0.5){mantissa*=2;exponent--;}
 while(Math.abs(mantissa)>=1){mantissa/=2;exponent++;}
 return [mantissa,exponent];
}
/** llrint under the default nearest-even mode. */
export function llrint(value:number):number{
 const low=Math.floor(value),fraction=value-low;
 return fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;
}
export interface Mp3DerivedTables {
 readonly table43Value:Uint32Array;readonly table43Exp:Int8Array;
 readonly expvalFloat:Float32Array;readonly expvalFixed:Uint32Array;
 readonly mdctWinFloat:readonly Float32Array[];readonly mdctWinFixed:readonly Int32Array[];
 readonly synthWindowFloat:Float32Array;readonly synthWindowFixed:Int32Array;
 readonly isTableLsfFloat:readonly (readonly Float32Array[])[];readonly isTableLsfFixed:readonly (readonly Int32Array[])[];
}
let cached:Mp3DerivedTables|undefined;
export function mp3DerivedTables():Mp3DerivedTables{
 if(cached)return cached;
 const table43Value=new Uint32Array(TABLE_4_3_SIZE),table43Exp=new Int8Array(TABLE_4_3_SIZE);
 let pow43=0;
 for(let i=1;i<TABLE_4_3_SIZE;i++){
  const value=Math.floor(i/4);
  if((i&3)===0)pow43=value/IMDCT_SCALAR*referenceCbrt(value);
  const [fm,e0]=frexp(pow43*exp2Lut[i&3]!),m=llrint(fm*2**31),e=e0+FRAC_BITS-31+5-100;
  table43Value[i]=m;table43Exp[i]=-e;
 }
 const expvalFloat=new Float32Array(512*16),expvalFixed=new Uint32Array(512*16),pow43Lut=Array.from({length:16},(_,i)=>i*referenceCbrt(i));
 let base=2.11758236813575084767080625169910490512847900390625e-22;
 for(let exponent=0;exponent<512;exponent++){
  if(exponent&&(exponent&3)===0)base*=2;
  const scale=base*exp2Lut[exponent&3]!/IMDCT_SCALAR;
  for(let value=0;value<16;value++){const v=pow43Lut[value]!*scale;expvalFixed[exponent*16+value]=v<0xFFFFFFFF?llrint(v):0xFFFFFFFF;expvalFloat[exponent*16+value]=v;}
 }
 const mdctWinFloat=Array.from({length:8},()=>new Float32Array(MDCT_BUF_SIZE)),mdctWinFixed=Array.from({length:8},()=>new Int32Array(MDCT_BUF_SIZE));
 for(let i=0;i<36;i++)for(let j=0;j<4;j++){
  if(j===2&&i%3!==1)continue;
  let d=referenceSin(Math.PI*(i+0.5)/36.0);
  if(j===1){if(i>=30)d=0;else if(i>=24)d=referenceSin(Math.PI*(i-18+0.5)/12.0);else if(i>=18)d=1;}
  else if(j===3){if(i<6)d=0;else if(i<12)d=referenceSin(Math.PI*(i-6+0.5)/12.0);else if(i<18)d=1;}
  d*=0.5*IMDCT_SCALAR/referenceCos(Math.PI*(2*i+19)/72);
  const idx=j===2?Math.floor(i/3):i<18?i:i+(MDCT_BUF_SIZE/2-18);
  mdctWinFloat[j]![idx]=d/32;mdctWinFixed[j]![idx]=Math.trunc(d/32*2**32+0.5);
 }
 for(let j=0;j<4;j++)for(let i=0;i<MDCT_BUF_SIZE;i+=2){
  mdctWinFloat[j+4]![i]=mdctWinFloat[j]![i]!;mdctWinFloat[j+4]![i+1]=-mdctWinFloat[j]![i+1]!;
  mdctWinFixed[j+4]![i]=mdctWinFixed[j]![i]!;mdctWinFixed[j+4]![i+1]=-mdctWinFixed[j]![i+1]!;
 }
 const synthWindowFloat=new Float32Array(768),synthWindowFixed=new Int32Array(768);
 for(const [window,scale] of [[synthWindowFloat,1/2**(16+FRAC_BITS)],[synthWindowFixed,1]] as const){
  for(let i=0;i<257;i++){
   const raw=mpaEnwindow[i]!;
   let v=window===synthWindowFloat?Math.fround(raw*scale):raw;
   window[i]=v;if((i&63)!==0)v=-v;if(i!==0)window[512-i]=v;
  }
  for(let i=0;i<8;i++)for(let j=0;j<16;j++)window[512+16*i+j]=window[64*i+32-j]!;
  for(let i=0;i<8;i++)for(let j=0;j<16;j++)window[512+128+16*i+j]=window[64*i+48-j]!;
 }
 const isTableLsfFloat=[0,1].map(()=>[new Float32Array(16),new Float32Array(16)]),isTableLsfFixed=[0,1].map(()=>[new Int32Array(16),new Int32Array(16)]);
 for(let i=0;i<16;i++)for(let j=0;j<2;j++){
  const e=-(j+1)*((i+1)>>1),value=referenceExp2(e/4.0),k=i&1;
  isTableLsfFloat[j]![k^1]![i]=value;isTableLsfFloat[j]![k]![i]=1;
  isTableLsfFixed[j]![k^1]![i]=Math.trunc(value*(1<<23)+0.5);isTableLsfFixed[j]![k]![i]=1<<23;
 }
 cached=Object.freeze({table43Value,table43Exp,expvalFloat,expvalFixed,mdctWinFloat,mdctWinFixed,synthWindowFloat,synthWindowFixed,isTableLsfFloat,isTableLsfFixed});
 return cached;
}
