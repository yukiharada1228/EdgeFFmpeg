import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngCase} from '../helpers/png-cases.js';
async function worker(){const bundle=await build({entryPoints:['tests/workers/raw-indexed-color-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;return mf;}
function stream(depth:number,type:number,interlace:number){const rows=[0,1,2].map(seed=>pngCase(3,5,depth,type,interlace,seed,false,7,false,seed).data),input=new Uint8Array(rows.reduce((n,r)=>n+r.length,0));let at=0;for(const row of rows){input.set(row,at);at+=row.length;}return input;}
for(const route of ['auto','png_pipe'])for(const codec of ['rawvideo','copy'])it.each(['cancel','write-failure','input-change','input-replace'])(`does not publish PNG rate7 ${route} CLI ${codec} output after %s`,async(mode)=>{
 const mf=await worker();try{const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(stream(8,6,1)),before:[...(route==='auto'?[]:['-f','png_pipe']),'-r','7'],after:['-frames:v','2','-c:v',codec,'-bitexact','-f','framecrc'],arithmetic:'aarch64',mode})}),edge=await response.json() as {exitCode:number;data:number[]|null;commits:number;aborts:number;temporary:number};expect(edge.exitCode).not.toBe(0);expect(edge.data).toBeNull();expect(edge.commits).toBe(0);expect(edge.aborts).toBe(1);expect(edge.temporary).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);}finally{await mf.dispose();}
});
