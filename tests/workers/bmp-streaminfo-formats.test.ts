import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {bmpStreamInfoFormatCases} from '../helpers/bmp-streaminfo-formats.js';
import {bmpFrameCrcRates,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
it('matches 612 Native BMP bitfield and palette probe transitions through R2',async()=>{
 const bundle=await build({entryPoints:['tests/workers/raw-indexed-color-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));
 try{await mf.ready;const cases=bmpStreamInfoFormatCases();expect(cases).toHaveLength(17);let comparisons=0;
  for(const row of cases)for(const rate of bmpFrameCrcRates)for(const limit of [0,1,3])for(const bitexact of [false,true])for(const scalar of [false,true]){
   const {before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.input,timeout:5000});
   const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.input),before,after,arithmetic:'aarch64'})}),edge=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;aborts:number};
   const label=JSON.stringify({name:row.name,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(edge.data,label).not.toBeNull();expect(Buffer.from(edge.data!),label).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.aborts).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);comparisons++;
  }
  expect(comparisons).toBe(612);
 }finally{await mf.dispose();}
},60000);
