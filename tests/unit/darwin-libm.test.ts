import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {darwinExp,darwinLog,fma} from '../../packages/avfilter/src/audio/darwin-libm.js';
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
const toHex=(value:number)=>{view.setFloat64(0,value);return view.getBigUint64(0).toString(16).padStart(16,'0');};
const fixture=JSON.parse(readFileSync(new URL('../fixtures/darwin-libm/exp-log.json',import.meta.url),'utf8')) as {exp:[string,string][];log:[string,string][]};
it('reproduces libsystem_m exp() and log() bit for bit on the recorded reference-host values, where V8 Math differs',()=>{
  expect(fixture.exp.length).toBeGreaterThan(2000);expect(fixture.log.length).toBeGreaterThan(1000);
  let mathExp=0,mathLog=0;
  for(const [input,result]of fixture.exp){const x=fromHex(input);expect(toHex(darwinExp(x)),`exp ${input}`).toBe(result);if(toHex(Math.exp(x))!==result)mathExp++;}
  for(const [input,result]of fixture.log){const x=fromHex(input);expect(toHex(darwinLog(x)),`log ${input}`).toBe(result);if(toHex(Math.log(x))!==result)mathLog++;}
  // The fixture is selected for disagreements: V8's fdlibm results are not a substitute.
  expect(mathExp).toBeGreaterThan(900);expect(mathLog).toBeGreaterThan(300);
});
it('follows the reference special paths: overflow, underflow, zero, negatives, infinities and subnormal arguments',()=>{
  expect(darwinExp(Infinity)).toBe(Infinity);expect(darwinExp(-Infinity)).toBe(0);expect(darwinExp(Number.NaN)).toBeNaN();
  expect(darwinExp(709.79)).toBe(Infinity);expect(darwinExp(-745.25)).toBe(0);expect(Object.is(darwinExp(-1000),0)).toBe(true);
  expect(darwinExp(0)).toBe(1);expect(darwinExp(-0)).toBe(1);expect(darwinExp(-745.2)).toBe(0);expect(darwinExp(-745.1)).toBe(5e-324);expect(darwinExp(-744.44)).toBe(5e-324);
  // t = x*128/ln2 rounds up to 2^17 just below the bound: scale 1024 on a value below 1, still finite.
  expect(toHex(darwinExp(fromHex('40862e42fefa39ef')))).toBe('7fefffffffffff2a');
  expect(darwinLog(0)).toBe(-Infinity);expect(darwinLog(-0)).toBe(-Infinity);expect(darwinLog(-1)).toBeNaN();expect(darwinLog(Infinity)).toBe(Infinity);expect(darwinLog(Number.NaN)).toBeNaN();
  expect(darwinLog(1)).toBe(0);expect(darwinLog(5e-324)).toBe(-744.4400719213812);expect(darwinLog(Number.MAX_VALUE)).toBe(709.782712893384);
});
/** Exact BigInt check of the generated tables against their defining formulas (darwin-libm.ts module comment). */
it('carries tables equal to their defining formulas: T[j] = RD(2^(j/128)) and inv[j] = RN(1/(1+j/128)) to 21 bits',async()=>{
  const source=readFileSync(new URL('../../packages/avfilter/src/audio/darwin-libm.ts',import.meta.url),'utf8');
  const block=(name:string)=>source.slice(source.indexOf(`const ${name}=hexTable([`)).split(']);')[0]!.match(/[0-9a-f]{16}/g)!.map(fromHex);
  const exp=block('EXP_TABLE'),log=block('LOG_TABLE');expect(exp).toHaveLength(256);expect(log).toHaveLength(387);
  for(let j=0;j<128;j++){
    const T=exp[j*2]!,mantissa=BigInt(T*2**52),bound=1n<<BigInt(j+52*128);
    // 2^(j/128) lies in [T, T + 2^-52): mantissa^128 <= 2^(j+52*128) < (mantissa+1)^128.
    expect(mantissa**128n<=bound&&(mantissa+1n)**128n>bound,`T[${j}]`).toBe(true);
    // D[j] = 128*log2(2^(j/128)/T[j]) lies in [0, 128/ln2 * 2^-52 / T[j]) because T[j] rounds down.
    expect(exp[j*2+1]!>=0&&exp[j*2+1]!<128/Math.LN2*2**-52/T,`D[${j}]`).toBe(true);
  }
  for(let j=0;j<129;j++){
    const inv=log[j*3]!,head=log[j*3+1]!,tail=log[j*3+2]!,c=128+j;
    // inv = N*2^-(20+e) with |inv - 128/c| <= half an ulp of the 21-bit grid.
    const exponent=Math.floor(Math.log2(inv)),N=BigInt(inv*2**(20-exponent)),scale=BigInt(2**(20-exponent));
    expect(Number.isInteger(inv*2**(20-exponent)),`inv[${j}] grid`).toBe(true);
    const error=N*BigInt(c)-128n*scale;expect(2n*(error<0n?-error:error)<=BigInt(c),`inv[${j}] nearest`).toBe(true);
    expect(Math.abs(head+tail-(-Math.log(inv)-(j>=64?Math.LN2:0)))).toBeLessThan(2e-16);
    expect(Number.isInteger(head*2**(20-Math.floor(Math.log2(Math.abs(head||1))))),`hi[${j}] grid`).toBe(true);
  }
});
it('fuses a*b+c with one rounding, matching the exact BigInt FMA on random, cancelling and extreme operands',()=>{
  let seed=7;const random=()=>{seed=(seed*1103515245+12345)%2147483648;return seed/2147483648;};
  const check=(a:number,b:number,c:number)=>{const expected=Number.isFinite(a)&&Number.isFinite(b)&&Number.isFinite(c)?fusedMultiplyAdd(a,b,c,53):a*b+c;expect(Object.is(fma(a,b,c),expected),`${a}*${b}+${c}`).toBe(true);};
  for(let i=0;i<50000;i++){
    const a=(random()-0.5)*2**Math.floor(random()*120-60),b=(random()-0.5)*2**Math.floor(random()*120-60);
    check(a,b,i%3===0?-a*b*(1+(random()-0.5)*2**-Math.floor(random()*60)):(random()-0.5)*2**Math.floor(random()*120-60));
  }
  // Signed zeros, exact cancellation, infinities, NaN, overflow of the product with a finite result, and subnormal ranges take the exact path.
  for(const [a,b,c]of [[0,5,-0],[-0,5,-0],[0,-5,0],[3,0.5,-1.5],[1,1,-1],[Infinity,0,1],[Infinity,2,-Infinity],[Number.NaN,1,1],[2**1000,2**30,-Number.MAX_VALUE],[2**-600,2**-600,0],[2**-1074,0.5,0],[1e-300,1e-10,1e-320],[2**600,2**500,1],[1.5,2**-1060,2**-1074]] as const)check(a,b,c);
});
