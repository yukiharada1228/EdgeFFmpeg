import {AudioFilterError} from './descriptor.js';
import {referenceLibmTable} from './reference-libm-table.js';
/** libm entry points the ported audio kernels call. `sincos` is Apple's __sincos_stret (clang merges sin(x) and cos(x) of
 * one argument into it), `exp10` is __exp10 (clang rewrites pow(10.0, x) into it). */
export type ReferenceLibmFunction='sincos'|'pow'|'exp10'|'hypot';
const view=new DataView(new ArrayBuffer(8));
export const doubleHex=(value:number):string=>{view.setFloat64(0,value);return view.getBigUint64(0).toString(16).padStart(16,'0');};
export const hexDouble=(hex:string):number=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
export const referenceLibmKey=(fn:ReferenceLibmFunction,args:readonly number[]):string=>`${fn}(${args.map(doubleHex).join(',')})`;
let table:ReadonlyMap<string,readonly number[]>|null=null;
let recorder:{readonly missing:Set<string>;readonly used:Set<string>;readonly overlay:ReadonlyMap<string,readonly number[]>}|null=null;
const fallback=(fn:ReferenceLibmFunction,args:readonly number[]):readonly number[]=>{
  const [x=0,y=0]=args;
  return fn==='sincos'?[Math.sin(x),Math.cos(x)]:fn==='pow'?[Math.pow(x,y)]:fn==='exp10'?[Math.pow(10,x)]:[Math.hypot(x,y)];
};
/** The result the pinned reference's libm returns for these exact arguments.
 * JavaScript's Math functions are not the reference's libm (neither matches a correctly rounded result on every input), so only
 * results recorded from the reference platform's libm (tools/reference-libm/generate.mjs) are available; any other argument is
 * refused with an AudioFilterError naming the filter.
 */
export function referenceLibm(filter:string,fn:ReferenceLibmFunction,...args:number[]):readonly number[]{
  const key=referenceLibmKey(fn,args);
  table??=new Map(Object.entries(referenceLibmTable).map(([name,values])=>[name,values.map(hexDouble)]));
  recorder?.used.add(key);
  const found=table.get(key)??recorder?.overlay.get(key);
  if(found)return found;
  if(recorder){recorder.missing.add(key);return fallback(fn,args);}
  throw new AudioFilterError(`${filter} requires libm ${key}, which is not tabulated from the reference platform`);
}
/** Generator hook (tools/reference-libm): runs `run` with missing results recorded instead of refused, substituting `overlay`
 * values after the table and JavaScript approximations last. Returns the keys still missing; `used` receives every key looked up. */
export function recordReferenceLibm(run:()=>void,overlay:ReadonlyMap<string,readonly number[]>,used=new Set<string>()):ReadonlySet<string>{
  const missing=new Set<string>();recorder={missing,used,overlay};
  try{run();}finally{recorder=null;}
  return missing;
}
