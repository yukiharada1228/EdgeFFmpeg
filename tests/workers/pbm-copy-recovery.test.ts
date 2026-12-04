import {pbmCopyProbeCases,pbmCopyRecoveryCases} from '../helpers/pbm-copy-probe-cases.js';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary='.build/reference/ffmpeg';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PbmCliCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://pbm-cli.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PbmCliCase[],oracle=binary){for(const row of cases){const native=spawnSync(oracle,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect([0,234],row.name+String(native.stderr)).toContain(native.status);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(native.status);expect(Buffer.from(edge.data??[]),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(native.status===0?1:0);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it('matches Native malformed PBM CLI packet copy and stream headers on R2',async()=>{const rows=pbmCopyRecoveryCases().flatMap(row=>['framecrc','image2pipe','rawvideo'].map(format=>({...row,before:['-f','image2pipe','-c:v','pbm'],after:['-c:v','copy','-bitexact','-f',format]})));expect(await compare(rows)).toBe(219);},30000);
it.each(['cancel','write-failure','input-change','input-replace'])('publishes no recovered PBM copy after %s',async mode=>{const source=pbmCopyRecoveryCases().find(row=>row.name==='binary boundary 8192')!,result=await call({...source,before:['-f','image2pipe','-c:v','pbm'],after:['-c:v','copy','-f','framecrc']},mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);});

it('matches Native PBM copy metadata time and semantic-block lookahead limits on R2',async()=>{expect(await compare(pbmCopyProbeCases())).toBe(40);},30000);
