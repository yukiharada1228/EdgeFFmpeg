import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngSeekSpecs,pngSeekCases,pngSeekWireGroups,pngSeekTransportGroups,pngRawSeekCases} from '../helpers/png-seek-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
import {hasPngSeekReference,verifyPngSeekReference} from '../../tools/png-reference/seek.mjs';
const available=hasPngSeekReference(),binary=available?verifyPngSeekReference():'';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-encode-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PngClockCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:'aarch64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PngClockCase[]){const root=mkdtempSync(join(tmpdir(),'edge-png-seek-worker-'));try{for(const row of cases){writeFileSync(join(root,'input'),row.bytes);const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i',join(root,'input'),...row.nativeAfter,'pipe:1'],{timeout:5000,maxBuffer:2097152}),edge=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}finally{rmSync(root,{recursive:true,force:true});}}
it.skipIf(!available).each(pngSeekWireGroups)('matches complete Native file-input PNG seek commands on R2 $name',async({spec,type,depth})=>{expect(await compare(pngSeekCases(spec,type,depth))).toBe(spec.after.includes('-vf')?18:27);},30000);
it.skipIf(!available).each(pngSeekTransportGroups)('matches complete Native indexed PNG seek commands on R2 $name',async({spec,type,depth,route})=>{expect(await compare(pngSeekCases(spec,type,depth,route))).toBe(spec.after.includes('-vf')?18:27);},30000);
it.skipIf(!available).each(pngSeekSpecs)('matches nine Native raw-input PNG seek commands on R2 $name',async spec=>{expect(await compare(pngRawSeekCases(spec))).toBe(9);},30000);
