import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {bmpOutputDurationCases} from '../helpers/bmp-thread-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let mf:Miniflare;
beforeAll(async()=>{localReferenceIdentity();const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-icc-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm','./edge-zlib-metadata.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/image-decoder-threads-bundle.mjs',contents:bundle.outputFiles[0]!.text},...['zlib','zlib-metadata'].map(name=>({type:'CompiledWasm' as const,path:root+`/edge-${name}.wasm`,contents:Buffer.from(readFileSync(`tests/fixtures/png/${name}-1.2.12.wasm.base64`,'utf8'),'base64')}))],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{await mf?.dispose();localReferenceIdentity();});
it.each(bmpOutputDurationCases)('matches Native BMP output duration on R2 $name',async row=>{
 const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:1048576}),response=await mf.dispatchFetch('https://threads.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before:row.before,after:row.after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})}),actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number};expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);expect(actual.temporary).toBe(0);if(native.status===0){expect(actual.commits).toBe(1);expect(Buffer.from(actual.data!)).toEqual(native.stdout);}else{expect(actual.commits).toBe(0);expect(actual.data).toBeNull();}
},20000);

it.each(['dynamic-cancel','dynamic-write-failure','dynamic-input-change','dynamic-input-replace'])('rolls back duration-limited BMP output after %s',async mode=>{
 const row=bmpOutputDurationCases.find(value=>value.name==='seek/25/0.06/bmp/wire/limitnull/-t/100')!,response=await mf.dispatchFetch('https://duration.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before:row.before,after:row.after,arithmetic:'scalar',mode,faultWrite:3})}),actual=await response.json() as {exitCode:number;data:number[]|null;temporary:number;commits:number;aborts:number;writers:number};expect(actual.exitCode).not.toBe(0);expect(actual.data).toBeNull();expect(actual.temporary).toBe(0);expect(actual.commits).toBe(0);expect(actual.writers).toBe(1);expect(actual.aborts).toBe(1);
});
