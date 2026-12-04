import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {pngLocoCase,pngLocoGroups} from '../helpers/png-loco-cases.js';
import {hasPngReferencePin,pinnedPngReference} from '../helpers/png-reference.js';
const binary=hasPngReferencePin?pinnedPngReference():'';let mf:Miniflare;
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/png-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
it.skipIf(!hasPngReferencePin).each(pngLocoGroups)('matches Native LOCO PNG $name through owned R2 output',async group=>{
 let count=0;for(const [width,height]of [[1,1],[3,5],[9,9]])for(const filter of [0,1,2,3,4,5]){
 const row=pngLocoCase(width!,height!,group.depth,group.type,group.interlace,filter,group.transparency),response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.data)})}),edge=await response.json() as {exitCode:number;error:unknown;frame:{pixelFormat:string;pts:string};data:number[]|null;maxRead:number;commits:number;aborts:number;temporary:number};
 expect(response.status).toBe(200);expect(edge.exitCode,row.name+String(edge.error)).toBe(0);
 const native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',edge.frame.pixelFormat,'-f','rawvideo','pipe:1'],{input:row.data,timeout:5000});
 expect(native.status,row.name+String(native.stderr)).toBe(0);expect(Buffer.from(edge.data??[]),row.name).toEqual(native.stdout);expect(edge.frame.pts).toBe('11');expect(edge.maxRead).toBeLessThanOrEqual(17);expect(edge.commits).toBe(1);expect(edge.aborts).toBe(0);expect(edge.temporary).toBe(0);count++;
 }expect(count).toBe(18);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
},30000);
it.each(['cancel','budget','change','replace','write-failure'])('does not publish LOCO PNG output after %s',async mode=>{
 const row=pngLocoCase(9,9,16,6,0,5),response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.data),mode})}),edge=await response.json() as {exitCode:number;data:number[]|null;commits:number;temporary:number};expect(edge.exitCode).toBe(1);expect(edge.data).toBeNull();expect(edge.commits).toBe(0);expect(edge.temporary).toBe(0);
});
