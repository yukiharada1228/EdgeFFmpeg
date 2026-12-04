import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {bmpFrameCrcCopyErrors} from '../helpers/bmp-framecrc-copy-errors.js';
import {bmpStreamInfoOrders,bmpStreamInfoInput} from '../helpers/bmp-streaminfo-cases.js';
import {bmpFrameCrcRates,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();let mf:Miniflare;
beforeAll(async()=>{
 const bundle=await build({entryPoints:[new URL('./raw-indexed-color-fixture.ts',import.meta.url).pathname],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
for(const [first,[offset,value]]of bmpFrameCrcCopyErrors.entries())it(`matches Native BMP stream-info transitions through R2 after prefix ${offset}=${value}`,async()=>{
 let comparisons=0;
 for(let second=0;second<bmpFrameCrcCopyErrors.length;second++)for(const order of bmpStreamInfoOrders){
  const input=bmpStreamInfoInput(first,second,order);
  for(const rate of bmpFrameCrcRates)for(const limit of [0,1,3])for(const bitexact of [false,true])for(const scalar of [false,true]){
   const {before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
   const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64'})});
   const edge=await response.json() as {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number};
   const label=JSON.stringify({first,second,order,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(edge.data,label).not.toBeNull();expect(Buffer.from(edge.data!),label).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.aborts).toBe(0);expect(edge.readers).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);comparisons++;
  }
 }
 expect(comparisons).toBe(1296);
 // 1,296 live Native/R2 cases per prefix, including bounded metadata rereads.
},120000);
for(const mode of ['probe-change','probe-replace'])it(`rejects BMP ${mode} during metadata scanning before opening output`,async()=>{
 const input=bmpStreamInfoInput(0,1,'bad-bad-good'),{before,after}=bmpFrameCrcArguments(null,'copy',null,0,true,false);
 const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64',mode})});
 const edge=await response.json() as {exitCode:number;data:number[]|null;temporary:number;commits:number;aborts:number;writers:number};
 expect(edge.exitCode).not.toBe(0);expect(edge.data).toBeNull();expect(edge.temporary).toBe(0);expect(edge.commits).toBe(0);expect(edge.aborts).toBe(0);expect(edge.writers).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
});
