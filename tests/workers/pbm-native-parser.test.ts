import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pbmRecoveryCases} from '../helpers/pbm-recovery-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();let mf:Miniflare;
interface Result {error?:string;data:number[]|null;packets:{pts:string;bytes:number;sum:number}[];reads:number;commits:number;aborts:number;temporary:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-native-parser-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(bytes:Uint8Array,action:string,extra={}){const response=await mf.dispatchFetch('https://pbm.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(bytes),action,...extra})});expect(response.status).toBe(200);return await response.json() as Result;}
it('matches Native PBM recovery packets checksums and complete copied bytes on R2',async()=>{
 for(const row of pbmRecoveryCases()){
  const run=(format:string)=>spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-i','pipe:0','-c:v','copy','-bitexact','-f',format,'pipe:1'],{input:row.bytes,timeout:5000}),native=run('framecrc'),copy=run('image2pipe'),actual=await call(row.bytes,'stream');
  expect(native.status,row.name+String(native.stderr)).toBe(0);expect(copy.status,row.name+String(copy.stderr)).toBe(0);expect(actual.error,row.name).toBeUndefined();const expected=String(native.stdout).split('\n').filter(line=>line.startsWith('0,')).map(line=>{const fields=line.split(',').map(x=>x.trim());return {pts:fields[2],bytes:Number(fields[4]),sum:Number(fields[5])};});expect(actual.packets,row.name).toEqual(expected);expect(Buffer.from(actual.data!),row.name).toEqual(copy.stdout);expect(actual.commits).toBe(1);expect(actual.temporary).toBe(0);
 }
});
it.each(['cancel','write-failure','change','replace','budget','header-budget'])('publishes no native PBM parser output after %s',async mode=>{const bytes=pbmRecoveryCases().find(row=>row.name==='binary boundary 8192')!.bytes,result=await call(bytes,'stream',{mode});expect(result.error).toBeTruthy();expect(result.data).toBeNull();expect(result.commits).toBe(0);expect(result.temporary).toBe(0);});
