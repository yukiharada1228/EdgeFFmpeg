import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {pngCrcCases,pngCrcStream,pngCrcOutputs} from '../helpers/png-cli-crc-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
it.skipIf(!hasPngCliReferencePin).each(pngCrcCases)('matches 24 Native PNG CLI CRC/copy outputs after %s damage through R2',async(type)=>{
 const bundle=await build({entryPoints:['tests/workers/raw-indexed-color-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));
 try{await mf.ready;const input=pngCrcStream(type);let comparisons=0;
  for(const {codec,format}of pngCrcOutputs)for(const limit of [0,2,null]){
   const before=['-f','image2pipe','-c:v','png'],after=[...(limit===null?[]:['-frames:v',String(limit)]),...(codec===null?[]:['-c:v',codec]),'-bitexact','-f',format],native=spawnSync(binary,['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
   const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64'})}),edge=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;commits:number;aborts:number;temporary:number},label=JSON.stringify({type,codec,format,limit});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(edge.data,label).not.toBeNull();expect(Buffer.from(edge.data!),label).toEqual(native.stdout);expect(edge.commits).toBe(1);expect(edge.aborts).toBe(0);expect(edge.temporary).toBe(0);comparisons++;
  }
  expect(comparisons).toBe(24);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
 }finally{await mf.dispose();}
});
