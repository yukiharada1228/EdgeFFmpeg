import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {FloatRdft,fmaf,ptwoMap,splitRadixMap,splitRadixTable} from '../../packages/avfilter/src/audio/atempo-rdft.js';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
// The af_atempo RDFT (packages/avfilter/src/audio/atempo-rdft.ts) against digests recorded from the pinned reference's libavutil
// by tools/atempo-probe/rdft-float.c (tests/fixtures/atempo/README.md).
const fixture=JSON.parse(readFileSync(new URL('../fixtures/atempo/rdft-float.json',import.meta.url),'utf8')) as {windows:number[];digests:Record<string,string>};
const digest=(data:ArrayBufferView)=>createHash('sha256').update(new Uint8Array(data.buffer,data.byteOffset,data.byteLength)).digest('hex');
/** The probe's xorshift32 inputs. */
function inputs(w:number){
  let state=(0x9e3779b9^w)>>>0;
  const next=()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state;};
  return (scale:number)=>Math.fround(((next()>>>8)/16777216*2-1)*scale);
}
it('records every window from 64 to 16384 for both codelet profiles',()=>{
  expect(fixture.windows).toEqual([64,128,256,512,1024,2048,4096,8192,16384]);
  expect(Object.keys(fixture.digests)).toHaveLength(fixture.windows.length*12);
});
it.each(fixture.windows)('reproduces the reference Hann window, RDFT tables and split-radix table for window %i',w=>{
  const hann=new Float32Array(w);for(let i=0;i<w;i++)hann[i]=0.5*(1-Math.cos(2*Math.PI*(i/(w-1))));
  expect(digest(hann)).toBe(fixture.digests[`hann-${w}.f32`]);
  expect(digest(new FloatRdft(w,false).table())).toBe(fixture.digests[`exp-fwd-${w}.f32`]);
  expect(digest(new FloatRdft(w,true).table())).toBe(fixture.digests[`exp-inv-${w}.f32`]);
  expect(digest(splitRadixTable(w))).toBe(fixture.digests[`tab-${w}.f32`]);
  expect(digest(splitRadixMap(w,0))).toBe(fixture.digests[`map-fwd-${w}.i32`]);
  expect(digest(splitRadixMap(w,1))).toBe(fixture.digests[`map-inv-${w}.i32`]);
  expect(digest(ptwoMap(w,0))).toBe(fixture.digests[`c-map-fwd-${w}.i32`]);
  expect(digest(ptwoMap(w,1))).toBe(fixture.digests[`c-map-inv-${w}.i32`]);
});
it.each(fixture.windows.flatMap(w=>[[w,false],[w,true]] as const))('matches the reference forward and inverse RDFT bit for bit for window %i (scalar %s)',(w,scalar)=>{
  const prefix=scalar?'c-':'',sample=inputs(w),forward=new FloatRdft(w,false,scalar),inverse=new FloatRdft(w,true,scalar);
  const fwd=new Float32Array(16*(2*w+2)),inv=new Float32Array(16*2*w);
  for(let v=0;v<16;v++){const input=new Float32Array(2*w);for(let i=0;i<2*w;i++)input[i]=sample(v<8?32768:1);forward.forward(fwd.subarray(v*(2*w+2),(v+1)*(2*w+2)),input);}
  for(let v=0;v<16;v++){const input=new Float32Array(2*w+2);for(let i=0;i<2*w+2;i++)input[i]=sample(v<8?32768:1);inverse.backward(inv.subarray(v*2*w,(v+1)*2*w),input);}
  expect(digest(fwd)).toBe(fixture.digests[`${prefix}fwd-${w}.f32`]);
  expect(digest(inv)).toBe(fixture.digests[`${prefix}inv-${w}.f32`]);
},60000);
it('rounds fmaf once, like the exact binary32 fused multiply-add, including double sums on binary32 midpoints',()=>{
  // A naive restatement: the exact BigInt FMA rounded to binary32.
  let state=7;const next=()=>{state=(state*1103515245+12345)>>>0;return state;};
  const f=()=>{const bits=new Uint32Array([next()&0xbfffffff|0x30000000]);return new Float32Array(bits.buffer)[0]!;};
  for(let k=0;k<20000;k++){const a=f(),b=f(),c=k%3?f():-Math.fround(a*b);expect(fmaf(a,b,c),`${a} ${b} ${c}`).toBe(fusedMultiplyAdd(a,b,c,24));}
  // 65281 * 257 = 2^24 + 1, a binary32 midpoint; the addend 2^-30 is a quarter of a double ulp there, so the double sum stays on the
  // midpoint (ties to even: 2^24) while the exact value lies above it (2^24 + 2).
  const a=65281,b=257,c=2**-30;
  expect(fmaf(a,b,c)).toBe(fusedMultiplyAdd(a,b,c,24));expect(fmaf(a,b,c)).toBe(16777218);
  expect(Math.fround(a*b+c)).toBe(16777216);expect(fmaf(a,b,-c)).toBe(16777216);
  expect(fmaf(0,5,-0)).toBe(0);expect(Object.is(fmaf(-0,5,-0),-0)).toBe(true);
  expect(fmaf(Infinity,1,1)).toBe(Infinity);expect(fmaf(2**-70,2**-70,0)).toBe(fusedMultiplyAdd(2**-70,2**-70,0,24));
});
it('refuses sub-transform lengths the NEON routine does not implement',()=>{
  for(const n of [32,96,262144,0.5])expect(()=>new FloatRdft(n,false),String(n)).toThrow(/Unsupported RDFT sub-transform length/);
});
