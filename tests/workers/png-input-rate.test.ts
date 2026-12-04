import {pngInputRates} from '../helpers/png-input-rate-cases.js';
import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {pngCase,pngFormats} from '../helpers/png-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
async function worker(){const bundle=await build({entryPoints:['tests/workers/raw-indexed-color-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;return mf;}
function stream(depth:number,type:number,interlace:number){const rows=[0,1,2].map(seed=>pngCase(3,5,depth,type,interlace,seed,false,7,false,seed).data),input=new Uint8Array(rows.reduce((n,r)=>n+r.length,0));let at=0;for(const row of rows){input.set(row,at);at+=row.length;}return input;}
const groups=['image2pipe','png_pipe','auto'].flatMap(route=>pngInputRates.flatMap(setting=>pngFormats.flatMap(([type,depth])=>['rawvideo','copy'].flatMap(codec=>[0,1].flatMap(interlace=>['25'].map(rate=>({route,setting,type,depth,codec,interlace,rate})))))));
it.skipIf(!hasPngCliReferencePin).each(groups)('matches 12 PNG input rate $setting.name against Native image2pipe output for $route c$type depth$depth $codec interlace$interlace rate$rate commands through public R2',async({route,setting,type,depth,codec,interlace,rate})=>{
 const mf=await worker();try{let comparisons=0;
  for(const format of ['rawvideo','framecrc'])for(const limit of [0,2,null])for(const bitexact of [false,true]){
   const input=stream(depth,type,interlace),before=[...(route==='auto'?[]:route==='png_pipe'?['-f','png_pipe']:['-f','image2pipe','-c:v','png']),'-framerate',rate,...setting.options],after=[...(limit===null?[]:['-frames:v',String(limit)]),'-c:v',codec,...(bitexact?['-bitexact']:[]),'-f',format],native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-framerate',route==='auto'?(codec==='copy'?setting.generic:setting.decoded):'25',...(route==='auto'?[]:setting.options),'-i','pipe:0',...(route==='auto'&&codec==='copy'&&setting.decoded!=='25'?['-r',setting.decoded]:[]),...after,'pipe:1'],{input,timeout:5000});
   const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64'})}),edge=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;commits:number;aborts:number;temporary:number;maxWrite:number},label=JSON.stringify({type,depth,codec,interlace,rate,format,limit,bitexact});
   expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(edge.data,label).not.toBeNull();expect(Buffer.from(edge.data!),label).toEqual(native.stdout);expect(edge.commits,label).toBe(1);expect(edge.aborts,label).toBe(0);expect(edge.temporary,label).toBe(0);expect(edge.maxWrite,label).toBeLessThanOrEqual(7);comparisons++;
  }
  expect(comparisons).toBe(12);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
 }finally{await mf.dispose();}
});
