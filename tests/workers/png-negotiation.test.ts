import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngAdditionalInputFormats,pngAdditionalNegotiations,isUnstablePngNegotiation,pngPackingInputFormats,pngPackingRawCases} from '../helpers/png-negotiation-cases.js';
import type {PngEncodeCliCase} from '../helpers/png-encode-cli-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const arithmetic=referencePixelArithmetic();
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-encode-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PngEncodeCliCase,mode?:string,pixelArithmetic:PixelArithmetic=arithmetic):Promise<Result>{const response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:pixelArithmetic,mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PngEncodeCliCase[]){for(const row of cases){const native=spawnSync(binary,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);if(arithmetic==='aarch64'&&isUnstablePngNegotiation(row)){expect(edge.exitCode).not.toBe(0);expect(JSON.stringify(edge.diagnostics)).toContain('nondeterministic');expect(edge.data).toBeNull();expect(edge.readers).toBe(0);expect(edge.writers).toBe(0);continue;}expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it.skipIf(!hasPngEncoderReferencePin).each(pngAdditionalInputFormats)('matches Native PNG default negotiation for %s on R2',async pixel=>{expect(await compare(pngAdditionalNegotiations(pixel))).toBe(12);});
it.each(['nv12','nv21'])('refuses the declared aarch64 unstable PNG conversion before opening R2-backed virtual files: %s',async pixel=>{
 const row=pngAdditionalNegotiations(pixel).find(isUnstablePngNegotiation)!,edge=await call(row,undefined,'aarch64');expect(edge.exitCode).not.toBe(0);expect(JSON.stringify(edge.diagnostics)).toContain('nondeterministic');expect(edge.data).toBeNull();expect(edge.readers).toBe(0);expect(edge.writers).toBe(0);expect(edge.temporary).toBe(0);
});

it.skipIf(!hasPngEncoderReferencePin).each(pngPackingInputFormats)('matches Native padded or systematic %s RGB layouts through R2 raw commands',async pixel=>{expect(await compare(pngPackingRawCases(pixel))).toBe(14);});
