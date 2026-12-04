import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pbmInputRateCases} from '../helpers/pbm-input-rate-cases.js';
pinnedReference();mkdirSync('.build/pbm-rate-characterization',{recursive:true});const binary='.build/reference/ffmpeg';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:{code:string;message:string}[];temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PbmCliCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://pbm-cli.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PbmCliCase[]){for(const row of cases){const file=resolve(`.build/pbm-rate-characterization/worker-${process.pid}.pbm`);writeFileSync(file,row.bytes);const native=spawnSync(binary,['-v','error',...row.before,'-i',file,...row.after,'pipe:1'],{timeout:5000,maxBuffer:2097152}),edge=await call(row);expect([0,69,183,234],row.name+String(native.stderr)).toContain(native.status);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(native.status);expect(Buffer.from(edge.data??[]).toString('hex'),row.name).toEqual(native.stdout.toString('hex'));expect(edge.temporary,row.name).toBe(0);if(native.status===0||native.status===69)expect(edge.commits,row.name).toBe(1);else expect(edge.commits,row.name).toBeLessThanOrEqual(1);expect(edge.maxWrite,row.name).toBeLessThanOrEqual(4096);}return cases.length;}
it.each(['V','GAPS','BBBV','B','TRUNC'])('preserves Native PBM forced decoder clocks and demux precedence for %s on R2',async name=>{expect(await compare(pbmInputRateCases(name))).toBe(1296);},60000);
it.each(['cancel','write-failure','input-change','input-replace','late-input-change','late-input-replace'])('publishes no forced-clock PBM output after %s',async mode=>{const row=pbmInputRateCases('GAPS')[0]!,result=await call(row,mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);});
