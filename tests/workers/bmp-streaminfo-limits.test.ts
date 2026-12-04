import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {bmpStreamInfoLimitCases} from '../helpers/bmp-streaminfo-limits.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
it('matches 54 Native BMP stream-info limits through bounded R2 reads',async()=>{
 const bundle=await build({entryPoints:['tests/workers/bmp-streaminfo-limits-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));
 try{await mf.ready;const bucket=await mf.getR2Bucket('MEDIA_BUCKET'),cases=bmpStreamInfoLimitCases();expect(cases).toHaveLength(54);
  for(const [index,row]of cases.entries()){
   const prefix=`probe-limit-${index}/`;await bucket.put(prefix+'input/source',row.input);
   try{
    const before=['-f','image2pipe','-c:v','bmp','-framerate',row.rate],after=['-c:v','copy','-frames:v','0','-bitexact','-f','framecrc'],native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.input,timeout:5000});
    const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({prefix,rate:row.rate})}),edge=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;furthest:string;maxRead:number;temporary:number};
    expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(edge.data,row.name).not.toBeNull();expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.maxRead).toBeLessThanOrEqual(65536);expect(edge.temporary).toBe(0);if(row.byteLimit!==undefined)expect(BigInt(edge.furthest),row.name).toBeLessThanOrEqual(BigInt(row.byteLimit));
   }finally{for(const object of (await bucket.list({prefix})).objects)await bucket.delete(object.key);}
  }
  expect((await bucket.list()).objects).toHaveLength(0);
 }finally{await mf.dispose();}
},30000);
