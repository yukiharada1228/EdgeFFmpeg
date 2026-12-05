import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngSbitCases,pngSbitGroups} from '../helpers/png-sbit-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number;writes:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-encode-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PngClockCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:'aarch64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
const groups=pngSbitGroups.filter(g=>g.spec==='geometry'&&g.options.length===0);
for(const g of groups)for(const codec of ['rawvideo','png'])it.each(['dynamic-cancel','dynamic-write-failure','dynamic-input-change','dynamic-input-replace'])(`preserves R2 output after third-frame PNG significant metadata ${g.name} ${codec} %s`,async mode=>{const row=pngSbitCases(g).find(r=>r.after.includes(codec)&&r.after.includes('image2pipe')&&!r.after.includes('-frames:v'))!,edge=await call(row,mode);expect(edge.exitCode).not.toBe(0);expect(edge.data).toBeNull();expect(edge.temporary).toBe(0);expect(edge.commits).toBe(0);expect(edge.aborts).toBe(1);expect(edge.writes).toBeGreaterThanOrEqual(3);});
