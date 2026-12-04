import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pbmCase,pbmSizes,pbmNumericCases} from '../helpers/pbm-cases.js';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();let mf:Miniflare;
interface Result {error?:string;data:number[]|null;packets:{pts:string;bytes:number}[];reads:number;commits:number;aborts:number;temporary:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(bytes:Uint8Array,action:string,extra={}){const response=await mf.dispatchFetch('https://pbm.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(bytes),action,...extra})});expect(response.status).toBe(200);return await response.json() as Result;}
it.each(pbmSizes)('matches Native P1/P4 PBM %ix%i decoding and P4 encoding on R2',async(width,height)=>{
 for(let variant=0;variant<10;variant++){const row=pbmCase(width,height,variant),native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt','monow','-f','rawvideo','pipe:1'],{input:row.data,timeout:5000}),actual=await call(row.data,'decode');expect(native.status,row.name+String(native.stderr)).toBe(0);expect(actual.error).toBeUndefined();expect(Buffer.from(actual.data!)).toEqual(native.stdout);expect(actual.commits).toBe(1);expect(actual.temporary).toBe(0);}
 const bytes=pngEncoderWire(pngEncoderFrame('monow',width,height,false,7)),native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','rawvideo','-pixel_format','monow','-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-c:v','pbm','-f','image2pipe','pipe:1'],{input:bytes,timeout:5000}),actual=await call(bytes,'encode',{width,height});expect(native.status,String(native.stderr)).toBe(0);expect(actual.error).toBeUndefined();expect(Buffer.from(actual.data!)).toEqual(native.stdout);expect(actual.temporary).toBe(0);
});
it('matches Native binary PBM concatenation through R2 ranges and one committed output',async()=>{
 const rows=[0,1,3,7,8,9].map(v=>pbmCase(9,9,v).data),input=Buffer.concat(rows),native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-i','pipe:0','-c:v','copy','-f','image2pipe','pipe:1'],{input,timeout:5000}),actual=await call(input,'stream');expect(native.status,String(native.stderr)).toBe(0);expect(actual.error).toBeUndefined();expect(Buffer.from(actual.data!)).toEqual(native.stdout);expect(actual.packets).toEqual(rows.map((row,i)=>({pts:String(i),bytes:row.length})));expect(actual.commits).toBe(1);expect(actual.temporary).toBe(0);
});
it.each(['cancel','write-failure','change','replace','budget','header-budget'])('publishes no PBM output after %s',async mode=>{const result=await call(pbmCase(9,9,1).data,'decode',{mode});expect(result.error).toBeTruthy();expect(result.data).toBeNull();expect(result.commits).toBe(0);expect(result.temporary).toBe(0);});

it('matches Native PBM numeric narrowing and token limits through R2',async()=>{
 for(const row of pbmNumericCases()){
  const native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt','monow','-f','rawvideo','pipe:1'],{input:row.data,timeout:5000}),actual=await call(row.data,'decode');expect(native.status,row.name+String(native.stderr)).toBe(0);expect(actual.error).toBeUndefined();expect(Buffer.from(actual.data!)).toEqual(native.stdout);expect(actual.temporary).toBe(0);
 }
});
