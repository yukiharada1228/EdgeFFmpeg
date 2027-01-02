import {expect,it} from 'vitest';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {fma,fmaf,fms} from '../../packages/avfilter/src/audio/native-arithmetic.js';
import {recordReferenceLibm,referenceLibm,referenceLibmKey,hexDouble} from '../../packages/avfilter/src/audio/reference-libm.js';
import {referenceLibmTable} from '../../packages/avfilter/src/audio/reference-libm-table.js';
import {referenceLibmDomain} from '../../packages/avfilter/src/audio/reference-libm-domain.js';
/** xorshift64 doubles with random exponents, so products and sums span cancellation, equal magnitudes and wide gaps. */
function* randomTriples(count:number):Generator<[number,number,number]>{
  let state=0x9e3779b97f4a7c15n;const view=new DataView(new ArrayBuffer(8));
  const next=()=>{state^=(state<<13n)&0xffffffffffffffffn;state^=state>>7n;state^=(state<<17n)&0xffffffffffffffffn;return state;};
  const value=(spread:number)=>{view.setBigUint64(0,next());const mantissa=view.getFloat64(0);if(!Number.isFinite(mantissa)||mantissa===0)return 1;const exponent=Number(next()%BigInt(2*spread+1))-spread;return Math.sign(mantissa)*(1+Math.abs(mantissa)%1)*2**exponent;};
  for(let i=0;i<count;i++){const a=value(i%3===0?8:60),b=value(i%3===0?8:60);yield [a,b,i%5===0?-a*b*(1+2**-Number(next()%60n)):value(i%2===0?8:120)];}
}
it('computes one correctly rounded binary64 multiply-add on every operand class, as the BigInt reference does',()=>{
  let checked=0;
  for(const [a,b,c]of randomTriples(120000)){
    const expected=fusedMultiplyAdd(a,b,c,53);
    expect(Object.is(fma(a,b,c),expected),`${a} ${b} ${c}`).toBe(true);expect(Object.is(fms(a,b,c),fusedMultiplyAdd(-a,b,c,53))).toBe(true);checked++;
  }
  // Exact and near-exact cancellation, signed zeros, the normal/subnormal boundary, the overflow edge and the emulation band limits.
  const edges:[number,number,number][]=[[1,1,-1],[0.1,10,-1],[1+2**-52,1-2**-52,-1],[3,1/3,-1],[0,5,-0],[-0,5,-0],[0,-5,0],[2**-1022,0.5,0],[2**-1000,2**-30,2**-1060],
    [2**-900,2**-100,-(2**-1000)],[2**900,2**100,1],[2**512,2**511,-(2**1023)],[1.7976931348623157e308,1,1e292],[2**-537,2**-537,2**-1074],[5e-324,1,-5e-324],[2**450,2**450,-(2**900)]];
  for(const [a,b,c]of edges){expect(Object.is(fma(a,b,c),fusedMultiplyAdd(a,b,c,53)),`${a} ${b} ${c}`).toBe(true);checked++;}
  // Non-finite operands follow IEEE multiply and add.
  expect(fma(Infinity,0,1)).toBeNaN();expect(fma(Infinity,2,-1)).toBe(Infinity);expect(fma(1,1,NaN)).toBeNaN();expect(fma(-Infinity,1,Infinity)).toBeNaN();
  // A double rounding the unfused form cannot avoid: (1 + 2^-27)^2 - 1.
  const x=1+2**-27;expect(fma(x,x,-1)).toBe(2**-26+2**-54);expect(x*x-1).toBe(2**-26);
  expect(checked).toBe(120000+edges.length);
});
it('computes binary32 fused multiply-add with one rounding to float32',()=>{
  const f=Math.fround;let checked=0;
  for(const [a,b,c]of randomTriples(20000)){const x=f(a%4),y=f(b%4),z=f(c%16);if(!Number.isFinite(x*y+z))continue;expect(Object.is(fmaf(x,y,z),fusedMultiplyAdd(x,y,z,24))).toBe(true);checked++;}
  expect(fmaf(f(1+2**-12),f(1+2**-12),-1)).toBe(f(2**-11+2**-24));expect(checked).toBeGreaterThan(19000);
  expect(fmaf(Infinity,1,1)).toBe(Infinity);
});
it('tabulates exactly the libm results the supported option domain needs and refuses every other argument',()=>{
  const used=new Set<string>(),missing=recordReferenceLibm(referenceLibmDomain,new Map(),used);
  expect([...missing]).toEqual([]);
  expect([...used].sort()).toEqual(Object.keys(referenceLibmTable).sort());
  expect(Object.keys(referenceLibmTable).length).toBe(1012);
  // Identities every libm meets, as recorded from the reference: sincos(0), exp10(0), pow(x, 5) at 0 and 1.
  expect(referenceLibm('t','sincos',0)).toEqual([0,1]);expect(referenceLibm('t','exp10',0)).toEqual([1]);expect(referenceLibm('t','pow',1,5)).toEqual([1]);expect(referenceLibm('t','pow',0,5)).toEqual([0]);
  expect(referenceLibmKey('hypot',[1,-2])).toBe('hypot(3ff0000000000000,c000000000000000)');expect(hexDouble('3ff8000000000000')).toBe(1.5);
  expect(()=>referenceLibm('stereotools','sincos',0.5)).toThrow('stereotools requires libm sincos(3fe0000000000000), which is not tabulated from the reference platform');
  // Recording substitutes approximations for missing keys and reports them, without consulting anything for tabulated ones.
  const probe=new Set<string>();
  expect([...recordReferenceLibm(()=>{referenceLibm('t','pow',0.5,5);referenceLibm('t','hypot',3,4);},new Map([['hypot(4008000000000000,4010000000000000)',[5]]]),probe)]).toEqual([]);
  expect([...recordReferenceLibm(()=>{expect(referenceLibm('t','pow',0.123,5)[0]).toBe(Math.pow(0.123,5));},new Map())]).toEqual(['pow(3fbf7ced916872b0,4014000000000000)']);
  expect(probe.size).toBe(2);
});
