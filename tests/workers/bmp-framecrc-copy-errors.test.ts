import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {bmpFrameCrcCopyErrors,bmpFrameCrcCopyErrorInput} from '../helpers/bmp-framecrc-copy-errors.js';
import {bmpFrameCrcRates,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();let mf:Miniflare;
beforeAll(async()=>{
 const bundle=await build({entryPoints:[new URL('./raw-indexed-color-fixture.ts',import.meta.url).pathname],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
for(const [offset,value,kind]of bmpFrameCrcCopyErrors)it(`matches Native BMP framecrc copy probe through R2 after header mutation ${offset}=${value}`,async()=>{
 let comparisons=0;
 for(const rate of bmpFrameCrcRates)for(const limit of [0,1,2])for(const bitexact of [false,true])for(const scalar of [false,true]){
  const input=bmpFrameCrcCopyErrorInput(offset,value,kind),{before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar);
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64'})});
  const result=await response.json() as {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number};
  const label=JSON.stringify({offset,value,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(result.data,label).not.toBeNull();expect(Buffer.from(result.data!),label).toEqual(native.stdout);expect(result.temporary).toBe(0);expect(result.commits).toBe(1);expect(result.aborts).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);comparisons++;
 }
 expect(comparisons).toBe(36);
},30000);
it('matches Native valid BMP framecrc copy through R2 across all source headers',async()=>{
 const {bmpFrameCrcSources,bmpFrameCrcInput}=await import('../helpers/bmp-framecrc-cases.js');let comparisons=0;
 for(const source of bmpFrameCrcSources)for(const width of [1,3])for(const rate of bmpFrameCrcRates)for(const limit of [0,2])for(const bitexact of [false,true])for(const scalar of [false,true]){
  const input=bmpFrameCrcInput(source,width),{before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64'})});
  const result=await response.json() as {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number};
  const label=JSON.stringify({source,width,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(result.data,label).not.toBeNull();expect(Buffer.from(result.data!),label).toEqual(native.stdout);expect(result.temporary).toBe(0);expect(result.commits).toBe(1);expect(result.aborts).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);comparisons++;
 }
 expect(comparisons).toBe(384);
},60000);
