import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {bmpFrameCrcSources,bmpFrameCrcRates,bmpFrameCrcInput,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();const arithmetic=referencePixelArithmetic();let mf:Miniflare;
beforeAll(async()=>{
 const bundle=await build({entryPoints:[new URL('./raw-indexed-color-fixture.ts',import.meta.url).pathname],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
async function compare(input:Uint8Array,before:string[],after:string[],label:string){
 const native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
 const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic})});
 const result=await response.json() as {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;maxWrite:number;commits:number;aborts:number;readers:number};
 expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(result.data,label).not.toBeNull();expect(Buffer.from(result.data!),label).toEqual(native.stdout);
 expect(result.temporary).toBe(0);expect(result.maxWrite).toBeLessThanOrEqual(7);expect(result.commits).toBe(1);expect(result.aborts).toBe(0);expect(result.readers).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
}
for(const source of bmpFrameCrcSources)for(const scalar of [false,true])for(const rate of bmpFrameCrcRates)it(`matches Native ${source} BMP framecrc through R2 at ${rate??'default'} (${scalar?'scalar':'default'})`,async()=>{
 let comparisons=0;
 for(const width of [1,3])for(const codec of ['rawvideo','bmp','copy'] as const)for(const target of codec==='copy'?[null]:[null,...bmpColorTargets])for(const limit of [0,2])for(const bitexact of [false,true]){
  const input=bmpFrameCrcInput(source,width),{before,after}=bmpFrameCrcArguments(rate,codec,target,limit,bitexact,scalar);
  await compare(input,before,after,JSON.stringify({source,width,rate,codec,target,limit,bitexact,scalar}));comparisons++;
 }
 expect(comparisons).toBe(248);
},120000);
for(const source of bmpFrameCrcSources)it(`matches Native default rawvideo encoder for ${source} BMP framecrc through R2`,async()=>{
 let comparisons=0;
 for(const rate of bmpFrameCrcRates)for(const scalar of [false,true])for(const limit of [0,2])for(const bitexact of [false,true]){
  const input=bmpFrameCrcInput(source,3),{before,after}=bmpFrameCrcArguments(rate,null,null,limit,bitexact,scalar);
  await compare(input,before,after,JSON.stringify({source,rate,limit,bitexact,scalar,codec:'implicit'}));comparisons++;
 }
 expect(comparisons).toBe(24);
},30000);
for(const codec of ['rawvideo','bmp','copy'] as const)for(const mode of ['cancel','write-failure','input-change','input-replace'])it(`aborts BMP ${codec} framecrc publication after ${mode}`,async()=>{
 const input=bmpFrameCrcInput('pal8',3),{before,after}=bmpFrameCrcArguments(null,codec,null,2,true,false);
 const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic,mode})});
 const result=await response.json() as {exitCode:number;outputs:string[];data:number[]|null;temporary:number;commits:number;aborts:number};
 expect(result.exitCode).not.toBe(0);expect(result.outputs).toHaveLength(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);expect(result.aborts).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
});
