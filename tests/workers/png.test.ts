import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {pngCase,pngFormats} from '../helpers/png-cases.js';
import {hasPngReferencePin,pinnedPngReference} from '../helpers/png-reference.js';
const binary=hasPngReferencePin?pinnedPngReference():'';
async function worker(){const bundle=await build({entryPoints:['tests/workers/png-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;return mf;}
const groups=pngFormats.flatMap(([type,depth])=>[[1,1],[3,5],[9,9]].flatMap(([width,height])=>[0,1].map(interlace=>({type,depth,width:width!,height:height!,interlace}))));
it.skipIf(!hasPngReferencePin).each(groups)('matches Native PNG c$type depth$depth $width x $height interlace$interlace through bounded R2 reads and transactional output',async({type,depth,width,height,interlace})=>{
 const mf=await worker();try{let comparisons=0;
  for(const filter of [0,1,2,3,4,5])for(const transparency of type===3||type===2||type===0&&depth>1?[false,true]:[false]){
   const row=pngCase(width!,height!,depth,type,interlace,filter,transparency,7),response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.data)})}),edge=await response.json() as {exitCode:number;error:unknown;frame:{width:number;height:number;pixelFormat:string;pts:string};data:number[]|null;maxRead:number;writers:number;commits:number;aborts:number;temporary:number};
   expect(edge.exitCode,row.name+String(edge.error)).toBe(0);const native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',edge.frame.pixelFormat,'-f','rawvideo','pipe:1'],{input:row.data,timeout:5000});
   expect(native.status,row.name+String(native.stderr)).toBe(0);expect(Buffer.from(edge.data??[]),row.name).toEqual(native.stdout);expect(edge.frame.width).toBe(width);expect(edge.frame.height).toBe(height);expect(edge.frame.pts).toBe('11');expect(edge.maxRead).toBeLessThanOrEqual(17);expect(edge.writers).toBe(1);expect(edge.commits).toBe(1);expect(edge.aborts).toBe(0);expect(edge.temporary).toBe(0);comparisons++;
  }
  expect(comparisons).toBe((type===3||type===2||type===0&&depth>1?2:1)*6);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
 }finally{await mf.dispose();}
});
it.each(['cancel','budget','change','replace','write-failure'])('does not publish PNG R2 output after %s',async(mode)=>{
 const mf=await worker();try{const row=pngCase(9,9,8,6,1,5),response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.data),mode})}),edge=await response.json() as {exitCode:number;data:number[]|null;writers:number;commits:number;aborts:number;temporary:number};expect(edge.exitCode).toBe(1);expect(edge.data).toBeNull();expect(edge.commits).toBe(0);expect(edge.writers).toBe(mode==='write-failure'?1:0);expect(edge.aborts).toBe(mode==='write-failure'?1:0);expect(edge.temporary).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);}finally{await mf.dispose();}
});
const paddingGroups=([[0,1],[0,2],[0,4],[3,1],[3,2],[3,4],[3,8]] as const).flatMap(([type,depth])=>[3,9].map(width=>({type,depth,width})));
it.skipIf(!hasPngReferencePin).each(paddingGroups)('matches 4 Native PNG c$type depth$depth width$width packed-row padding outputs through public R2',async({type,depth,width})=>{
 const mf=await worker();try{let comparisons=0;
  for(const interlace of [0,1])for(const filter of [0,5]){
   const row=pngCase(width,7,depth,type,interlace,filter,false,7,true),response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.data)})}),edge=await response.json() as {exitCode:number;error:unknown;frame:{pixelFormat:string};data:number[]|null;commits:number;aborts:number;temporary:number};
   expect(edge.exitCode,row.name+String(edge.error)).toBe(0);const native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',edge.frame.pixelFormat,'-f','rawvideo','pipe:1'],{input:row.data,timeout:5000});expect(native.status,row.name+String(native.stderr)).toBe(0);expect(Buffer.from(edge.data??[]),row.name).toEqual(native.stdout);expect(edge.commits).toBe(1);expect(edge.aborts).toBe(0);expect(edge.temporary).toBe(0);comparisons++;
  }
  expect(comparisons).toBe(4);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
 }finally{await mf.dispose();}
});
