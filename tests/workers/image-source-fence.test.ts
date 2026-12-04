import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {imageSourceFenceCases} from '../helpers/image-source-fence-cases.js';
import type {ImageFenceCase} from '../helpers/image-source-fence-cases.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {hasPngCliReferencePin,hasPngEncoderReferencePin,pinnedPngCliReference,pinnedPngEncoderReference} from '../helpers/png-reference.js';
pinnedReference();const arithmetic=referencePixelArithmetic();let mf:Miniflare;interface Result {exitCode:number;data:number[]|null;commits:number;aborts:number;temporary:number;fenceReads:number;replaced:boolean;diagnostics:unknown}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/image-source-fence-fixture.ts'],bundle:true,write:false,platform:'browser',format:'esm',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/image-source-fence-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:ImageFenceCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://image-fence.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic,mode})});expect(response.status).toBe(200);return await response.json() as Result;}
const cases=imageSourceFenceCases();
it.each(cases.flatMap(row=>['late-input-change','late-input-replace','fence-read-failure','fence-short-read','fence-cancel'].map(mode=>({row,mode}))))('rejects $row.name publication after $mode with no staging residue',async({row,mode})=>{const result=await call(row,mode);expect(result.exitCode,JSON.stringify(result.diagnostics)).not.toBe(0);expect(result.data).toBeNull();expect(result.commits).toBe(0);expect(result.aborts).toBe(1);expect(result.temporary).toBe(0);expect(result.fenceReads).toBe(1);if(mode.startsWith('late-'))expect(result.replaced).toBe(true);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);});
for(const row of cases){const available=row.reference==='canonical'||row.reference==='png-cli'&&hasPngCliReferencePin||row.reference==='png-encoder'&&hasPngEncoderReferencePin;
 it.skipIf(!available)(`retains Native ${row.name} bytes with a final image source fence`,async()=>{const binary=row.reference==='canonical'?resolve('.build/reference/ffmpeg'):row.reference==='png-cli'?pinnedPngCliReference():pinnedPngEncoderReference(),native=spawnSync(binary,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152});expect(native.status,String(native.stderr)).toBe(0);const result=await call(row);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(result.data??[])).toEqual(native.stdout);expect(result.commits).toBe(1);expect(result.aborts).toBe(0);expect(result.temporary).toBe(0);expect(result.fenceReads).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);});
}
