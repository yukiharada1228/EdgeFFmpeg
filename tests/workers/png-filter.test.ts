import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngFilterCases,pngFilterWireGroups,pngFilterTransportGroups,pngFilterOptions,pngRawFilterCases} from '../helpers/png-filter-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-encode-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PngClockCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:'aarch64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PngClockCase[]){for(const row of cases){const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it.skipIf(!hasPngEncoderReferencePin).each(pngFilterWireGroups)('matches complete Native PNG filter commands on R2 $name',async({options,type,depth})=>{expect(await compare(pngFilterCases(options,type,depth))).toBe((options as readonly string[]).includes('-vf')?18:27);},30000);
it.skipIf(!hasPngEncoderReferencePin).each(pngFilterTransportGroups)('matches complete Native-equivalent PNG transport filter commands on R2 $name',async({options,type,depth,route,timed})=>{expect(await compare(pngFilterCases(options,type,depth,route,timed))).toBe((options as readonly string[]).includes('-vf')?18:27);},30000);
it.skipIf(!hasPngEncoderReferencePin).each(pngFilterOptions.map(options=>({options})))('matches nine complete Native RAW to PNG filter commands on R2 $options',async({options})=>{expect(await compare(pngRawFilterCases(options))).toBe(9);},30000);

for(const route of ['auto','png_pipe'])for(const codec of ['rawvideo','png'])it.each(['cancel','write-failure','input-change','input-replace'])(`does not publish filtered PNG ${route} ${codec} output on R2 after %s`,async mode=>{
 const row=pngFilterCases(['-vf','format=rgba,scale=7:9'],6,8,route,true).find(row=>{const p=JSON.parse(JSON.parse(row.name).base);return p.codec===codec&&p.format==='framecrc'&&p.limit===2;})!,edge=await call(row,mode);
 expect(edge.exitCode).not.toBe(0);expect(edge.data).toBeNull();expect(edge.commits).toBe(0);expect(edge.temporary).toBe(0);expect(edge.aborts).toBe(1);
});
