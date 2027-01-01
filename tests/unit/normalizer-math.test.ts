import {expect,it} from 'vitest';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {fma,fmaf,fmax,fmin,lrint,referenceErf,referenceExp} from '../../packages/avfilter/src/audio/normalizer-math.js';
const bits=(value:number)=>{const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);return view.getBigUint64(0).toString(16).padStart(16,'0');};
const fromBits=(hex:string)=>{const view=new DataView(new ArrayBuffer(8));view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
/** (argument, result) bit patterns printed by the reference platform's libsystem_m (darwin-arm64) for every branch: main and subnormal exp paths,
 * the overflow/underflow thresholds, and the three erf ranges with their boundaries. */
const exps=[['0000000000000000','3ff0000000000000'],['8000000000000000','3ff0000000000000'],['3ff0000000000000','4005bf0a8b145769'],['bff0000000000000','3fd78b56362cef38'],['3fe0000000000000','3ffa61298e1e069c'],['bfe0000000000000','3fe368b2fc6f960a'],['01a56e1fc2f8f359','3ff0000000000000'],['bbc79ca10c924223','3ff0000000000000'],['400c000000000000','40408ec721396bdb'],['c00c000000000000','3f9eec1018e4ff66'],['4024800000000000','40db9ea2aed2a0f1'],['c024800000000000','3f02899a7a835446'],['4059066666666666','48f5508d07df81bb'],['c059066666666666','36e805628c2e465c'],['4085e00000000000','7f0d945df4f8ec8e'],['40862e3d70a3d70a','7fefe9ce5c4c52b4'],['c085e00000000000','00d14f2b0fb9307f'],['c086240000000000','000e6cf6d08897ac'],['c086826666666666','000000071844d2b6'],['c087473333333333','0000000000000001'],['c08749999999999a','0000000000000000'],['c0874a0000000000','0000000000000000'],['c087500000000000','0000000000000000'],['4086300000000000','7ff0000000000000'],['c012000000000000','3f86c0504695c417'],['bfb0000000000000','3fee0fabfbc702a4'],['bf70000000000000','3fefe00ffaabffbc'],['befcd5f99c38b04b','3fefffc65440bf87']] as const;
const erfs=[['0000000000000000','0000000000000000'],['8000000000000000','8000000000000000'],['3c670ef54646d497','3c6a04c66303711f'],['bc670ef54646d497','bc6a04c66303711f'],['3c9ffe5ab7e8ad5e','3ca20ce9a17d967a'],['3cacd2b297d889bc','3cb042fbfde226b3'],['3fb999999999999a','3fbcca5ea24fb334'],['bfb999999999999a','bfbcca5ea24fb334'],['3fd3333333333333','3fd50838881dea0e'],['3fde000000000000','3fdf86faa9428f9c'],['3fde000000000001','3fdf86faa9428f9c'],['3fe0000000000000','3fe0a7ef5c18edd2'],['bfe6666666666666','bfe5b08c21171646'],['3ff0000000000000','3feaf767a741088a'],['3ff8000000000000','3feeea5557137ae0'],['4004000000000000','3feffcaa8f4c9bea'],['c00f333333333333','bfefffffed523094'],['4010000000000000','3feffffff7b91176'],['4010000000000001','3feffffff7b91176'],['4014000000000000','3fefffffffffc9e8'],['c019333333333333','bff0000000000000'],['4024000000000000','3ff0000000000000'],['4034000000000000','3ff0000000000000'],['403b19999999999a','3ff0000000000000'],['403b333333333333','3ff0000000000000'],['c03e000000000000','bff0000000000000'],['3fec5bf891b4ef6b','3fe946ee638e52d9'],['00003ae8249c7a23','000042781e84b272']] as const;
it('reproduces libsystem_m exp and erf bit for bit on every branch, and their special values',()=>{
  for(const [x,y]of exps)expect(bits(referenceExp(fromBits(x))),`exp ${x}`).toBe(y);
  for(const [x,y]of erfs)expect(bits(referenceErf(fromBits(x))),`erf ${x}`).toBe(y);
  expect(referenceExp(-Infinity)).toBe(0);expect(referenceExp(Infinity)).toBe(Infinity);expect(referenceExp(Number.NaN)).toBeNaN();
  expect(referenceErf(Infinity)).toBe(1);expect(referenceErf(-Infinity)).toBe(-1);expect(referenceErf(Number.NaN)).toBeNaN();
  // erf is odd and monotonic over the ranges the normalizers use.
  let previous=-1;
  for(let x=-6;x<=6;x+=0.001953125){const value=referenceErf(x);expect(referenceErf(-x)).toBe(-value);expect(value).toBeGreaterThanOrEqual(previous);previous=value;}
});
it('computes fma and fmaf with one rounding, matching the exact BigInt implementation',()=>{
  let seed=12345;const next=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed/2**32;};
  for(let i=0;i<20000;i++){
    const a=(next()*2-1)*2**Math.floor(next()*120-60),b=(next()*2-1)*2**Math.floor(next()*120-60);
    const c=i%3===0?-(a*b)*(1+(next()-0.5)*2**-40):(next()*2-1)*2**Math.floor(next()*140-70);
    expect(fma(a,b,c),`${a} ${b} ${c}`).toBe(fusedMultiplyAdd(a,b,c,53));
    const fa=Math.fround(a*2**-Math.floor(Math.log2(Math.abs(a)||1))),fb=Math.fround(b*2**-Math.floor(Math.log2(Math.abs(b)||1))),fc=i%2?Math.fround(-(fa*fb)*(1+(next()-0.5)*2**-18)):Math.fround(c*2**-Math.floor(Math.log2(Math.abs(c)||1)));
    expect(fmaf(fa,fb,fc),`${fa} ${fb} ${fc}`).toBe(fusedMultiplyAdd(fa,fb,fc,24));
  }
  // Outside the fast path's exponent window the exact implementation is used directly; zero products keep C's signed-zero sum.
  expect(fma(2**600,2**400*(1+2**-52),-(2**1000))).toBe(fusedMultiplyAdd(2**600,2**400*(1+2**-52),-(2**1000),53));expect(fma(2**600,2**400*(1+2**-52),-(2**1000))).toBe(2**948);
  expect(fma(2**-600,2**-500,1)).toBe(1);expect(Object.is(fma(0,-1,-0),-0)).toBe(true);expect(Object.is(fma(0,1,-0),0)).toBe(true);
  // A double-rounding case: RN(RN53(p + c)) differs from the single float rounding fmaf performs.
  expect(fmaf(1+2**-23,1+2**-23,-1)).toBe(fusedMultiplyAdd(1+2**-23,1+2**-23,-1,24));
});
it('rounds like frintx + fcvtzs and keeps C fmin/fmax NaN rules',()=>{
  expect([0.5,1.5,2.5,-0.5,-1.5,-2.5,2.4999999999999996,1e18].map(lrint)).toEqual([0,2,2,-0,-2,-2,2,1e18]);
  expect(lrint(2**63)).toBe(2**63);expect(lrint(1e300)).toBe(2**63);expect(lrint(-1e300)).toBe(-(2**63));expect(lrint(Number.NaN)).toBe(0);
  expect(lrint(44100*(500/1000))).toBe(22050);
  expect(fmin(Number.NaN,2)).toBe(2);expect(fmin(2,Number.NaN)).toBe(2);expect(fmax(Number.NaN,-3)).toBe(-3);expect(fmax(1,2)).toBe(2);expect(Object.is(fmin(-0,0),-0)).toBe(true);
});
