import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngEncoderAliasCliCases,pngEncoderOrderCliCases,pngEncoderCommandFormats,pngEncoderRawCliCases,pngEncoderPngCliCases,pngEncoderHeaderCliCases,pngEncoderNegotiationCliCases} from '../helpers/png-encode-cli-cases.js';
import type {PngEncodeCliCase} from '../helpers/png-encode-cli-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-encode-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PngEncodeCliCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:'aarch64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PngEncodeCliCase[]){for(const row of cases){const native=spawnSync(binary,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderCommandFormats)('matches Native PNG command encoding for raw %s on R2',async pixel=>{expect(await compare(pngEncoderRawCliCases(pixel))).toBe(36);});
it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG to PNG command encoding on R2',async()=>{expect(await compare(pngEncoderPngCliCases())).toBe(40);});
it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderCommandFormats)('matches Native PNG command headers and clipping for %s on R2',async pixel=>{expect(await compare(pngEncoderHeaderCliCases(pixel))).toBe(9);});
it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG command pixel format negotiation on R2',async()=>{expect(await compare(pngEncoderNegotiationCliCases())).toBe(70);});
it.each(['cancel','write-failure','input-change','input-replace','missing-module','resident-budget'])('does not publish failed PNG command output on R2: %s',async mode=>{const row=pngEncoderRawCliCases('rgba').find(row=>row.after.includes('image2pipe')&&row.after.includes('2'))!,result=await call(row,mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);if(mode==='missing-module'||mode==='resident-budget'){expect(result.readers).toBe(0);expect(result.writers).toBe(0);}});

it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG codec option dictionary ordering on R2',async()=>{expect(await compare(pngEncoderOrderCliCases())).toBe(9);});

it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG command raw and output option aliases on R2',async()=>{expect(await compare(pngEncoderAliasCliCases())).toBe(3);});

it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG raw encoder input rate overrides and stream selectors on R2',async()=>{
 const cases=pngEncoderRawCliCases('rgb24').filter(row=>row.after.at(-1)==='framecrc');
 const variants=[['-r','7'],['-r:v','30000/1001','-framerate','3'],['-r:a','7'],['-r:v:1','7'],['-r','7','-r:v:0','11']];
 expect(await compare(cases.flatMap(row=>variants.map(options=>({...row,name:row.name+' rate '+options.join(' '),before:[...row.before,...options]}))))).toBe(cases.length*variants.length);
});
