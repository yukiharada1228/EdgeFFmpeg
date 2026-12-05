import {iccCheckpointCases as rows} from '../helpers/png-icc-checkpoint-cases.js';
import {resolve} from 'node:path';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readFileSync} from 'node:fs';
import {colorCheckpointSplits} from '../helpers/png-icc-checkpoint.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
let binary='';const arithmetic=process.arch==='arm64'?'aarch64':'x86_64';
let mf:Miniflare,persist:string,contents:string;
async function start(){const root=resolve('tests/workers');mf=new Miniflare(convertV4MiniflareOptions({name:'png-icc-filter-checkpoint',modules:[{type:'ESModule',path:root+'/png-icc-filter-checkpoint-bundle.mjs',contents},...['zlib','zlib-metadata'].map(name=>({type:'CompiledWasm' as const,path:root+`/edge-${name}.wasm`,contents:Buffer.from(readFileSync(`tests/fixtures/png/${name}-1.2.12.wasm.base64`,'utf8'),'base64')}))],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET'],resourcePersistencePath:persist}));await mf.ready;}
async function call(row:typeof rows[number],phase:string){const response=await mf.dispatchFetch('https://checkpoint.test/'+phase,{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),filter:row.filter,arithmetic,threads:row.threads})});return {status:response.status,result:await response.json() as {prepared?:boolean;error?:string;outputs:number[][];frames:string;splits:number[]}};}
beforeAll(async()=>{binary=verifyPngFilterReference();persist=await mkdtemp(resolve(tmpdir(),'edge-icc-filter-state-'));const bundle=await build({entryPoints:[resolve('tests/workers/png-icc-checkpoint-fixture.ts')],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm','./edge-zlib-metadata.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(value=>value.external&&['./edge-zlib.wasm','./edge-zlib-metadata.wasm'].includes(value.path))).toBe(true);contents=bundle.outputFiles[0]!.text;await start();for(const row of rows){const first=await call(row,'prepare');expect(first.status,JSON.stringify(first.result)).toBe(200);expect(first.result.prepared).toBe(true);expect(first.result.frames).toBe('35');}await mf.dispose();await start();},120000);
afterAll(async()=>{await mf?.dispose();verifyPngFilterReference();if(persist)await rm(persist,{recursive:true,force:true});});
it.each(rows)('resumes complete Native ICC PNG bytes from R2 after workerd restart $name',async row=>{const native=spawnSync(binary,['-v','error','-cpuflags','0','-threads:v',String(row.threads),'-f','image2pipe','-c:v','png','-i','pipe:0','-vf',row.filter,'-c:v','png','-f','image2pipe','pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);const resumed=await call(row,'resume');expect(resumed.status,JSON.stringify(resumed.result)).toBe(200);expect(resumed.result.frames).toBe('35');expect(resumed.result.splits).toEqual(colorCheckpointSplits);for(const bytes of resumed.result.outputs)expect(Buffer.from(bytes),row.name).toEqual(native.stdout);},60000);

it('rejects a corrupted ICC handoff after restart without returning resumed output',async()=>{const row=rows[0]!;expect((await call(row,'corrupt-state')).status).toBe(200);const rejected=await call(row,'resume');expect(rejected.status).toBe(400);expect(rejected.result.error).toBe('Handoff digest mismatch');expect(rejected.result.outputs).toBeUndefined();});
