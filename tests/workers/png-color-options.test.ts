import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {rows} from '../../tools/differential-runner/png-color-options/fixtures.mjs';
import {hasPngFilterReference,verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const available=hasPngFilterReference(),binary=available?verifyPngFilterReference():'';let mf:Miniflare;
beforeAll(async()=>{if(!available)return;const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-color-options-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{await mf?.dispose();});
it.skipIf(!available).each(rows)('matches Native PNG codec color options on R2 $id',async row=>{
 const before=['-cpuflags','0','-threads:v','1',...(row.kind==='raw'?['-f','rawvideo','-pixel_format','rgb24','-video_size','3x5']:['-f','png_pipe','-c:v','png']),...row.before],after=['-frames:v','1','-c:v','png',...row.after,'-f','image2pipe'],native=spawnSync(binary,['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576}),response=await mf.dispatchFetch('https://color.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before,after,arithmetic:'scalar'})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;maxWrite:number};expect(native.error,row.name).toBeUndefined();expect(native.signal,row.name).toBeNull();expect(actual.exitCode,row.name+' '+JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);expect(actual.temporary).toBe(0);
 if(native.status===0){expect(Buffer.from(actual.data!),row.name).toEqual(native.stdout);expect(actual.commits).toBe(1);expect(actual.maxWrite).toBeLessThanOrEqual(4096);}else{expect(actual.data).toBeNull();expect(actual.commits).toBe(0);}
});
