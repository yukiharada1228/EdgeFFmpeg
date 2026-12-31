import {expect,it,vi} from 'vitest';
import type * as Avutil from '@edge-ffmpeg/avutil';
// staticValue compiles each expression again without the per-frame variables. When that compile fails for a reason other
// than a variable of the text (no reachable input does today, so the evaluator is stubbed to fail it), the refusal must not
// name a variable the text does not contain.
vi.mock('@edge-ffmpeg/avutil',async importOriginal=>{
 const actual=await importOriginal<typeof Avutil>();
 return {...actual,compileExpression:(text:string,options:Parameters<typeof actual.compileExpression>[1])=>{
  if(text==='2*3'&&options.constants?.length===0)throw new Error('Stubbed evaluator failure');
  return actual.compileExpression(text,options);
 }};
});
const {parseHueOptions}=await import('../../packages/avfilter/src/video-ops/hue.js');
it('refuses a variable-free compile failure without naming a per-frame variable',()=>{
 let error:{message:string;exitCode:number}|undefined;
 try{parseHueOptions('h=2*3');}catch(caught){error=caught as {message:string;exitCode:number};}
 expect(error?.exitCode).toBe(1);expect(error?.message).toContain('Stubbed evaluator failure');expect(error?.message).not.toMatch(/per-frame variable '/);
 // A real variable is still named.
 expect(()=>parseHueOptions('h=t*2')).toThrow("per-frame variable 't'");
 expect(parseHueOptions('h=2*4').hue).toBe(Math.fround(Math.fround(8)*Math.PI/180));
});
