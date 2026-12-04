import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pbmCliTargets,pbmCliCases,pbmCliEncodingCases,pbmCliCopyCases} from '../helpers/pbm-cli-cases.js';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary='.build/reference/ffmpeg';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PbmCliCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://pbm-cli.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PbmCliCase[],oracle=binary){for(const row of cases){const native=spawnSync(oracle,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it.each(pbmCliTargets)('matches Native PBM image2pipe to %s raw and framecrc commands on R2',async target=>{expect(await compare(pbmCliCases(target))).toBe(32);});
it('matches Native PBM encoding packet checksums and frame limits on R2',async()=>{expect(await compare(pbmCliEncodingCases())).toBe(96);});
it('matches Native PBM copy output formats bitexact and frame limits on R2',async()=>{expect(await compare(pbmCliCopyCases())).toBe(24);});
it.each(['cancel','write-failure','input-change','input-replace'])('publishes no PBM CLI output after %s',async mode=>{const result=await call(pbmCliCases('yuv420p').find(row=>row.name.includes('16x16')&&row.name.includes('scalartrue'))!,mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);});
