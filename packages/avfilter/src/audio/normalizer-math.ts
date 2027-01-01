/* Reference-platform libm and FMA arithmetic for dynaudnorm and speechnorm.
 *
 * The pinned Native reference (darwin-arm64, Apple clang -O3, default -ffp-contract=on) calls libsystem_m's erf and exp
 * and contracts every `a*b + c` written inside one C expression to a fused multiply-add. These helpers reproduce that
 * object code bit for bit:
 *  - fma()/fmaf(): exact fused multiply-add with a single round-to-nearest-even (Boldo-Melquiond emulation through
 *    round-to-odd, with the exact BigInt implementation as the fallback outside the safe exponent range);
 *  - referenceExp(): the table-driven libsystem_m exp (128-entry 2^(j/128) table, factorised degree-5 polynomial, integer
 *    exponent insertion and the subnormal tail), transcribed instruction by instruction from the reference library;
 *  - referenceErf(): libsystem_m erf, which is W. J. Cody's rational Chebyshev CALERF (Math. Comp. 23, 1969) in three
 *    ranges split at 0.46875 and 4, with exp(-ysq*ysq)*exp(-del) scaling, evaluated without contraction;
 *  - lrint(): frintx + fcvtzs (round half even, saturating to int64), which is how the reference inlines lrint/llrint.
 * A C transcription of both matched the reference library on 2e7 random arguments each, and these functions (with fma/fmaf) matched it on 2e6.
 */
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
const f64=new Float64Array(1),u32=new Uint32Array(f64.buffer),little=new Uint8Array(new Uint16Array([1]).buffer)[0]===1,LO=little?0:1,HI=little?1:0;
const SPLIT=134217729;
/** RN(a*b+c) with one rounding (C fma on a contracting compiler). Finite operands only. */
export function fma(a:number,b:number,c:number):number {
  const p=a*b,ap=Math.abs(p),aa=Math.abs(a),ab=Math.abs(b);
  if(a===0||b===0)return p+c;
  if(!(ap<=2**900&&ap>=2**-900&&aa<=2**900&&aa>=2**-900&&ab<=2**900&&ab>=2**-900&&Math.abs(c)<=2**1000))return fusedMultiplyAdd(a,b,c,53);
  let t=SPLIT*a;const ah=t-(t-a),al=a-ah;t=SPLIT*b;const bh=t-(t-b),bl=b-bh;
  const e=((ah*bh-p)+ah*bl+al*bh)+al*bl;
  const s=c+p,bv=s-c,tl=(c-(s-bv))+(p-bv);
  return s+roundToOdd(tl,e);
}
/** RO(x+y): the round-to-nearest sum, moved to its odd-significand neighbour when inexact and even. */
function roundToOdd(x:number,y:number):number {
  const w=x+y,bv=w-x,err=(x-(w-bv))+(y-bv);
  if(err===0)return w;
  f64[0]=w;
  if((u32[LO]!&1)!==0)return w;
  if((err>0)===(w>0)){u32[LO]=(u32[LO]!+1)>>>0;if(u32[LO]===0)u32[HI]=(u32[HI]!+1)>>>0;}
  else{if(u32[LO]===0)u32[HI]=(u32[HI]!-1)>>>0;u32[LO]=(u32[LO]!-1)>>>0;}
  return f64[0]!;
}
/** fmaf(a,b,c) on float operands: the product is exact in double, so round-to-odd then float rounding is a single rounding. */
export function fmaf(a:number,b:number,c:number):number {return Math.fround(roundToOdd(a*b,c));}
/** frintx + fcvtzs: round half to even in the default mode, saturating to the int64 range. */
export function lrint(x:number):number {
  if(Number.isNaN(x))return 0;
  const r=x-Math.floor(x)===0.5?2*Math.round(x/2):Math.round(x);
  // INT64_MAX is returned as 2^63: every comparison between saturated and exact results keeps its outcome.
  if(r>=2**63)return 2**63;
  if(r<-(2**63))return -(2**63);
  return r;
}
const EXP_SCALE=184.66496523378731,EXP_SCALE_LO=2.6054750388391722e-15;
const EXP_C16=990.16811169307914,EXP_C17=-68.92659198669341,EXP_C18=344055.62182684173,EXP_C19=404678.88273443305,EXP_C20=3.8893434066489891e-14;
/** (2^(j/128) as stored, RN(j - 128*log2(stored))) for j = 0..127, as IEEE bit patterns. */
const EXP_TABLE:Float64Array=(()=>{
 const rows=[
 '3ff000000000000000000000000000003ff0163da9fb33353d13a4bc88ab6f0b',
 '3ff02c9a3e7780603d25448c4f3a3faa3ff04315e86e7f843d20cea8d139df85',
 '3ff059b0d31585743d04ca556a1b2fa83ff0706b29ddf6dd3d2173b2871f2217',
 '3ff0874518759bc83cd87a10f84f53b73ff09e3ecac6f3833d0801b99f4f5b18',
 '3ff0b5586cf9890f3d1106d9ba2534013ff0cc922b7247f73d06269675ff4e35',
 '3ff0e3ec32d3d1a23cb62d2d983e68443ff0fb66affed31a3d24935522e05558',
 '3ff11301d0125b503d1bdebf5fb679593ff12abdc06c31cb3d25245852cc8960',
 '3ff1429aaea92ddf3d1df748a567f8da3ff15a98c8a58e513cf846f8d141b1d0',
 '3ff172b83c7d517a3d224349c9dfc2053ff18af9388c8de93d1ee14f25e66832',
 '3ff1a35beb6fcb753d03dd2c819e09083ff1bbe084045cd33d192b6b9f4c306a',
 '3ff1d4873168b9aa3d136c3949dfc34e3ff1ed5022fcd91c3d1db25aa6565c95',
 '3ff2063b88628cd63d03118ae698d2063ff21f49917ddc963cf7c551db68456f',
 '3ff2387a6e7562383d1045c6a6d3eecb3ff251ce4fb2a63f3d00db2bd14acf32',
 '3ff26b4565e27cdd3cf77bf4b6a482143ff284dfe1f563803d177f3dc394bd27',
 '3ff29e9df51fdee13cfb5d8e0885ab1b3ff2b87fd0dad98f3d2390730108bc38',
 '3ff2d285a6e4030b3d03a1fee8c9225c3ff2ecafa93e2f563ce5b2c9eff60911',
 '3ff306fe0a31b7153cfbd9046b69ea243ff32170fc4cd8313d000e3e54fb7d75',
 '3ff33c08b26416ff3d06fc3180aac6833ff356c55f929ff03d1e07c0017dfc4a',
 '3ff371a7373aa9ca3d18cb357ddac3013ff38cae6d05d8653d13ba556658c94d',
 '3ff3a7db34e59ff63d212ee4dbdbae863ff3c32dc313a8e43d1345c8212d2278',
 '3ff3dea64c1234223cff31b9fb32e2e43ff3fa4504ac801b3d17378cb7144a8a',
 '3ff4160a21f72e293d21d4e28014ce073ff431f5d950a8963d1f7ec78b0a541a',
 '3ff44e086061892d3cbbf96ee8afb9fb3ff46a41ed1d00573d10283b91b051a3',
 '3ff486a2b5c13cd03ce637bd8150db7d3ff4a32af0d7d3de3d0cd9f521d33a36',
 '3ff4bfdad5362a273cf04715f70da2373ff4dcb299fddd0d3d0b942d586961a7',
 '3ff4f9b2769d2ca63d17d36cccde36a53ff516daa2cf66413d1a6a7e10f26745',
 '3ff5342b569d4f813d1e59e8ae6a99de3ff551a4ca5d920e3d1ab0010b956f3f',
 '3ff56f4736b527da3d0bb5c29f573dd83ff58d12d497c7fd3cf3e81d7478cc39',
 '3ff5ab07dd4854293d07a560f05eeddb3ff5c9268a5946b73cadfa723ae1bf17',
 '3ff5e76f15ad21483d0d2407ce0f64333ff605e1b976dc083d171eb321c101b5',
 '3ff6247eb03a55843d172ffea320da873ff6434634ccc31f3d19d919a952ca95',
 '3ff66238825522243d12b620c0998aac3ff68155d44ca9733cd0a350f225390e',
 '3ff6a09e667f3bcc3d126e8d1ea7de883ff6c012750bdabe3d1e1e012931967d',
 '3ff6dfb23c651a2e3d1e8b028d2e51bb3ff6ff7df95194833d1a098f71bcc9b0',
 '3ff71f75e8ec5f733d1b984227e443e33ff73f9a48a581733d17807bd5e512c0',
 '3ff75feb564267c83d17a16a40378bdb3ff780694fde5d3f3d07f77c42eaf147',
 '3ff7a11473eb01863d1a5b034b27b2443ff7c1ed0130c1323d0e308095c8fab2',
 '3ff7e2f336cf4e623cdfa03bd08bcda33ff80427543e1a113d15df63c009a845',
 '3ff82589994cce123d10964d359847c93ff8471a4623c7ac3d18857d98c4418d',
 '3ff868d99b4492ec3d0e78c3e7b184a03ff88ac7d98a66993d080f72957b0484',
 '3ff8ace5422aa0db3d056f6cd720fba33ff8cf3216b5448b3d1bd0cf46f2f2b2',
 '3ff8f1ae991577363cf42bc69235780f3ff9145b0b91ffc53d0f715c3d56cd59',
 '3ff93737b0cdc5e43d1bf4d1acf902db3ff95a44cbc8520e3d1a991ae1b50822',
 '3ff97d829fde4e4f3d0f9bcff58b04aa3ff9a0f170ca07b93d14f656fe0ffb05',
 '3ff9c49182a3f0903ce984806660caa63ff9e86319e323233ce582eb35cac3f3',
 '3ffa0c667b5de5643d13c8ba7b0b13983ffa309bec4a2d333d038e88295250ef',
 '3ffa5503b23e255c3d0e84e556f025f43ffa799e1330b3583d083bde4707301a',
 '3ffa9e6b5579fdbf3cfd72d3f1e40a933ffac36bbfd3f3793d14cacf4c4b05e2',
 '3ffae89f995ad3ad3d0445b6038d70183ffb0e07298db6653d0ed34583749cd0',
 '3ffb33a2b84f15fa3d1a2c7497c166703ffb59728de559393d0e0244cd9df3b7',
 '3ffb7f76f2fb5e463d189f65d4b960703ffba5b030a106493d0b9006b1da3a39',
 '3ffbcc1e904bc1d23cee4bb29d39c3a33ffbf2c25bd71e083d0b4338a23cfc57',
 '3ffc199bdd85529c3cec08f260a0042a3ffc40ab5fffd07a3d0647d6355e9b74',
 '3ffc67f12e57d14b3cfe1e92a1c04f0d3ffc8f6d9406e7b53cdc920234dbf34d',
 '3ffcb720dcef90693ce0e49a8304ef1f3ffcdf0b555dc3f93d139e87e388d84e',
 '3ffd072d4a07897b3d0c0ae7070a6c513ffd2f87080d89f13d0b7531d7fbf731',
 '3ffd5818dcfba4873cedc682d68358e23ffd80e316c983973d1256cea656ebcd',
 '3ffda9e603db32853d05e519170917783ffdd321f301b4603cfd2ec7bfc90fd9',
 '3ffdfc97337b9b5e3d11d72cedf8d91c3ffe264614f5a1283d0ed88162f63e73',
 '3ffe502ee78b3ff63cede1319abb2ae23ffe7a51fbc74c833cfc86cfb6cd46e4',
 '3ffea4afa2a490d93d0926f89159b0a13ffecf482d8e67f03d0a89ed8a4d4206',
 '3ffefa1bee615a273d063124664aaf803fff252b376bba973cfd19790d732ab4',
 '3fff50765b6e45403d0309e68da0499f3fff7bfdad9cbe133d091ff9e4e92cf9',
 '3fffa7c1819e90d83cf0fa4931906b803fffd3c22b8f71f13ccb71923d729650',
 ];
 const table=new Float64Array(256),view=new DataView(table.buffer);
 rows.join('').match(/.{16}/g)!.forEach((bits,index)=>view.setBigUint64(index*8,BigInt(`0x${bits}`),little));
 return table;
})();
/** libsystem_m exp: x*128/ln2 split into k and a fraction f, f plus the table and argument residuals through the factorised polynomial, then 2^(k>>7) inserted into the exponent field. */
export function referenceExp(x:number):number {
  f64[0]=x;const top=u32[HI]!;
  // Unsigned bits >= 709.78 (large, negative, inf, nan) leave the main path unless they are negatives above -745.25.
  if(x>=709.78271289338409||Number.isNaN(x)||top>=0x80000000&&!(x>-745.25)){
    if(!(x<0))return x*1.7976931348623157e308;
    return 0;
  }
  const d1=x*EXP_SCALE,k=Math.floor(d1),f=d1-k;
  const e=fma(-x,EXP_SCALE,d1),r=fma(x,EXP_SCALE_LO,-e);
  const j=(k&127)*2,hi=EXP_TABLE[j]!,lo=EXP_TABLE[j+1]!;
  const a16=f+EXP_C16,l=lo+r,a17=f+EXP_C17,fp=f+l;
  const a18=fma(fp,a16,EXP_C18),a19=fma(fp,a17,EXP_C19);
  const p=fp*EXP_C20*a18*a19,exponent=k>>7;
  if(exponent+0x3fe>=0){
    f64[0]=fma(p,hi,hi);u32[HI]=(u32[HI]!+exponent*0x100000)>>>0;return f64[0]!;
  }
  f64[0]=hi;u32[HI]=(u32[HI]!+(exponent+0x3fe)*0x100000)>>>0;const d0=f64[0]!;
  const s=d0+1;let t=s-1;t=d0-t;t=fma(d0,p,t);
  return ((s+t)-1)*2.2250738585072014e-308;
}
const ERF_A=[3.1611237438705655,113.86415415105016,377.48523768530202,3209.3775891384694,0.18577770618460315];
const ERF_B=[23.601290952344122,244.02463793444417,1282.6165260773723,2844.2368334391708];
const ERF_C=[0.56418849698867013,8.8831497943883768,66.119190637141628,298.63513819740012,881.95222124176905,1712.0476126340707,2051.0783778260716,1230.3393547979972,2.1531153547440383e-08];
const ERF_D=[15.744926110709835,117.6939508913125,537.18110186200988,1621.3895745666903,3290.7992357334597,4362.6190901432474,3439.3676741437216,1230.3393548037495];
const ERF_P=[0.30532663496123236,0.36034489994980445,0.12578172611122926,0.016083785148742275,0.00065874916152983782,0.016315387137302097];
const ERF_Q=[2.5685201922898222,1.8729528499234604,0.52790510295142845,0.060518341312441319,0.0023352049762686918];
/** libsystem_m erf (Cody CALERF, jint=0): every product and sum rounded separately, the sign restored last. */
export function referenceErf(x:number):number {
  if(Number.isNaN(x))return x+x;
  if(x===Infinity)return 1;
  if(x===-Infinity)return -1;
  if(x===0)return x;
  const y=Math.abs(x);let r:number;
  if(y<=0.46875){
    if(y<=1.11e-16)r=(y*ERF_A[3]!)/ERF_B[3]!;
    else{
      const ysq=x*x;let num=ysq*ERF_A[4]!,den=ysq;
      for(let i=0;i<3;i++){num=(num+ERF_A[i]!)*ysq;den=(den+ERF_B[i]!)*ysq;}
      r=((num+ERF_A[3]!)*y)/(den+ERF_B[3]!);
    }
  }else{
    let q:number;
    if(y<=4){
      let num=y*ERF_C[8]!,den=y;
      for(let i=0;i<7;i++){num=(num+ERF_C[i]!)*y;den=(den+ERF_D[i]!)*y;}
      q=(num+ERF_C[7]!)/(den+ERF_D[7]!);
    }else{
      if(y>=27.2)return x<0?-1:1;
      const ysq=1/(x*x);let num=ysq*ERF_P[5]!,den=ysq;
      for(let i=0;i<4;i++){num=(num+ERF_P[i]!)*ysq;den=(den+ERF_Q[i]!)*ysq;}
      q=(0.56418958354775628-(ysq*(num+ERF_P[4]!))/(ERF_Q[4]!+den))/y;
    }
    const ys=Math.trunc(y*16)*0.0625,low=y-ys,high=y+ys;
    r=(0.5-referenceExp(-(ys*ys))*referenceExp(-(high*low))*q)+0.5;
  }
  return x<0?-r:r;
}
/** C fmin/fmax (fminnm/fmaxnm): a NaN operand yields the other operand. */
export const fmin=(a:number,b:number):number=>Number.isNaN(a)?b:Number.isNaN(b)?a:Math.min(a,b);
export const fmax=(a:number,b:number):number=>Number.isNaN(a)?b:Number.isNaN(b)?a:Math.max(a,b);
