import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {pngColorSources,pngColorTargets,pngColorStream} from '../helpers/png-cli-color-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
const groups=pngColorSources.flatMap(row=>[false,true].flatMap(scalar=>[0,1].flatMap(interlace=>pngColorTargets.map(target=>({...row,scalar,interlace,target})))));
it.skipIf(!hasPngCliReferencePin).each(groups)('matches 2 Native PNG $name scalar$scalar interlace$interlace target$target conversions through public R2',async(row)=>{const {scalar,interlace,target}=row;
 const bundle=await build({entryPoints:['tests/workers/raw-indexed-color-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));
 try{await mf.ready;let comparisons=0;
  for(const format of ['rawvideo','framecrc']){
   const input=pngColorStream(row,interlace),before=[...(scalar?['-cpuflags','0']:[]),'-f','image2pipe','-c:v','png','-framerate','30000/1001'],after=['-frames:v','2','-c:v','rawvideo','-pix_fmt',target,'-bitexact','-f',format],native=spawnSync(binary,['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
   const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64'})}),edge=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;commits:number;aborts:number;temporary:number},label=JSON.stringify({name:row.name,interlace,target,scalar,format});
   expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(edge.data,label).not.toBeNull();expect(Buffer.from(edge.data!),label).toEqual(native.stdout);if(row.transparency&&target==='rgba'&&format==='rawvideo')expect(edge.data!.some((value,index)=>index%4===3&&value===0),label+' includes actual transparent pixels').toBe(true);expect(edge.commits,label).toBe(1);expect(edge.aborts,label).toBe(0);expect(edge.temporary,label).toBe(0);comparisons++;
  }
  expect(comparisons).toBe(2);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
 }finally{await mf.dispose();}
});
