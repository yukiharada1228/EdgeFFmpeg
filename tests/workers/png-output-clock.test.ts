import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngClockCases,pngClockWireGroups,pngClockTransportGroups,pngOutputClocks,pngRawClockCases,pngInvalidClocks} from '../helpers/png-output-clock-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-encode-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PngClockCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:'aarch64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PngClockCase[]){for(const row of cases){const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it.skipIf(!hasPngEncoderReferencePin).each(pngClockWireGroups)('matches 27 complete Native PNG output-clock commands on R2 $name',async({options,type,depth})=>{expect(await compare(pngClockCases(options,type,depth))).toBe(27);});
it.skipIf(!hasPngEncoderReferencePin).each(pngClockTransportGroups)('matches 27 Native-equivalent PNG transport clock commands on R2 $name',async({options,type,depth,route,forced})=>{expect(await compare(pngClockCases(options,type,depth,route,forced))).toBe(27);});
it.skipIf(!hasPngEncoderReferencePin).each(pngOutputClocks.map(options=>({options})))('matches nine complete Native RAW to PNG output-clock commands on R2 $options',async({options})=>{expect(await compare(pngRawClockCases(options))).toBe(9);});
for(const codec of ['rawvideo','copy','png'])it.each(['cancel','write-failure','input-change','input-replace'])(`does not publish synchronized PNG ${codec} output on R2 after %s`,async mode=>{
 const row=pngClockCases(['-r','50'],6,8,'auto').find(row=>{const p=JSON.parse(row.name);return p.codec===codec&&p.format==='framecrc'&&p.limit===2;})!,edge=await call(row,mode);
 expect(edge.exitCode).not.toBe(0);expect(edge.data).toBeNull();expect(edge.commits).toBe(0);expect(edge.temporary).toBe(0);expect(edge.aborts).toBe(1);
});

it.skipIf(!hasPngEncoderReferencePin).each(pngInvalidClocks.map(options=>({options})))('matches Native invalid PNG output clock refusal $options on R2',async({options})=>{
 const row=pngClockCases([],6,8).find(row=>{const p=JSON.parse(row.name);return p.codec==='rawvideo'&&p.format==='framecrc'&&p.limit===2;})!;row.after=[...options,...row.after];row.nativeAfter=[...options,...row.nativeAfter];
 const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input:row.bytes,timeout:5000});expect(native.status,String(native.stderr)).toBe(234);
 const edge=await call(row);expect(edge.exitCode).toBe(234);expect(edge.readers).toBe(0);expect(edge.writers).toBe(0);expect(edge.data).toBeNull();expect(edge.temporary).toBe(0);
});
