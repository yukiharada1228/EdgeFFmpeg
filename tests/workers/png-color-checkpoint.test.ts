import {resolve} from 'node:path';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngColorSequenceCases} from '../helpers/png-color-decode-cases.js';
import {colorCheckpointFilters,colorCheckpointSplits} from '../helpers/png-color-checkpoint.js';
import {hasPngFilterReference,verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const available=hasPngFilterReference(),binary=available?verifyPngFilterReference():'',arithmetic=process.arch==='arm64'?'aarch64':'x86_64',rows=pngColorSequenceCases.filter(row=>row.threads===1).flatMap(row=>colorCheckpointFilters.map(filter=>({...row,filter,name:row.name+' '+filter})));
let mf:Miniflare,persist:string,contents:string;
async function start(){const root=resolve('tests/workers');mf=new Miniflare(convertV4MiniflareOptions({name:'png-color-filter-checkpoint',modules:[{type:'ESModule',path:root+'/png-color-filter-checkpoint-bundle.mjs',contents}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET'],resourcePersistencePath:persist}));await mf.ready;}
async function call(row:typeof rows[number],phase:string){const response=await mf.dispatchFetch('https://checkpoint.test/'+phase,{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),filter:row.filter,arithmetic})});return {status:response.status,result:await response.json() as {prepared?:boolean;error?:string;outputs:number[][];frames:string;splits:number[]}};}
beforeAll(async()=>{if(!available)return;persist=await mkdtemp(resolve(tmpdir(),'edge-color-filter-state-'));const bundle=await build({entryPoints:[resolve('tests/workers/png-color-checkpoint-fixture.ts')],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);contents=bundle.outputFiles[0]!.text;await start();for(const row of rows){const first=await call(row,'prepare');expect(first.status,JSON.stringify(first.result)).toBe(200);expect(first.result.prepared).toBe(true);expect(first.result.frames).toBe('35');}await mf.dispose();await start();},120000);
afterAll(async()=>{await mf?.dispose();if(persist)await rm(persist,{recursive:true,force:true});});
it.skipIf(!available).each(rows)('resumes Native color changes from R2 after workerd restart $name',async row=>{const native=spawnSync(binary,['-v','error','-cpuflags','0','-threads:v','1','-f','image2pipe','-c:v','png','-i','pipe:0','-vf',row.filter,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);const resumed=await call(row,'resume');expect(resumed.status,JSON.stringify(resumed.result)).toBe(200);expect(resumed.result.frames).toBe('35');expect(resumed.result.splits).toEqual(colorCheckpointSplits);for(const bytes of resumed.result.outputs)expect(Buffer.from(bytes),row.name).toEqual(native.stdout);},60000);
