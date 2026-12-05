import {beforeAll,afterAll,expect,it} from 'vitest';
import {build} from 'esbuild';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import source from '../../compat/behavior-specs/flac-max-time/cases.json' with {type:'json'};
const wasm=readFileSync('.build/codecs/flac/edge-flac.wasm');
const input=Buffer.from(source.rows[0]!.input,'base64'),sentinel=Buffer.from('previous complete output');
const hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
let mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>;
beforeAll(async()=>{
 expect(hash(input)).toBe(source.rows[0]!.inputSha256);expect(hash(wasm)).toBe(source.wasmSha256);
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/flac-backend-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-flac.wasm'],metafile:true});
 for(const file of Object.keys(bundle.metafile!.inputs)){expect(file.startsWith('node:')).toBe(false);expect(file.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/flac-copy-timestamps-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:workerRoot+'/edge-flac.wasm',contents:wasm}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',compatibilityFlags:[],r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
});
afterAll(async()=>{if(mf)await mf.dispose();});
for(const format of ['wav','framecrc'])for(const mode of ['cancel-write','write-failure','output-budget','source-change-after-write'])it(`preserves previous R2 ${format} output on ${mode} with decoded copyts and start_at_zero`,async()=>{
 await bucket.put('source/input.flac',input);await bucket.put('output/result.raw',sentinel);
 const args=['-y','-copyts','-start_at_zero','-ss',mode==='write-failure'?'0':'0.008','-i','/input/input.flac','-vn','-map_metadata','-1','-c:a','pcm_s16le','-f',format,'/output/result.raw'];
 const response=await mf.dispatchFetch('https://flac-copy.test/?mode='+mode+'&args='+encodeURIComponent(JSON.stringify(args)));expect(response.status).toBe(200);const result=await response.json() as {exitCode:number;opens:number;aborts:number;sourceChanges:number};expect(result).toMatchObject({sha256:hash(sentinel),outputs:[],opens:1,stages:0,multipartLive:0});expect(result.exitCode).not.toBe(0);expect(result.aborts).toBeGreaterThan(0);if(mode==='source-change-after-write')expect(result.sourceChanges).toBe(1);
 expect(Buffer.from(await (await bucket.get('output/result.raw'))!.arrayBuffer())).toEqual(sentinel);
});
