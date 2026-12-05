import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {qoiNativeCommand} from '../helpers/qoi-native.js';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {imageDecoderThreadCases} from '../helpers/image-decoder-thread-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let mf:Miniflare;
beforeAll(async()=>{localReferenceIdentity();const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-icc-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm','./edge-zlib-metadata.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/image-decoder-threads-bundle.mjs',contents:bundle.outputFiles[0]!.text},...['zlib','zlib-metadata'].map(name=>({type:'CompiledWasm' as const,path:root+`/edge-${name}.wasm`,contents:Buffer.from(readFileSync(`tests/fixtures/png/${name}-1.2.12.wasm.base64`,'utf8'),'base64')}))],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{await mf?.dispose();localReferenceIdentity();});
it.each(imageDecoderThreadCases)('matches Native decoder threads and QOI slot metadata on R2 $name',async row=>{
 const before=['-f','image2pipe','-c:v',row.codec,...row.options],after=[...(row.selection??[]),'-c:v',row.outputCodec,...(row.outputCodec==='rawvideo'?['-pix_fmt','rgb24','-f','rawvideo']:['-f','image2pipe'])],native=qoiNativeCommand({name:row.name,bytes:row.bytes,before,after,nativeFile:row.options.includes('-ss')}),response=await mf.dispatchFetch('https://threads.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before,after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})}),actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number};expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);expect(actual.temporary).toBe(0);if(native.status===0){expect(actual.commits).toBe(1);expect(Buffer.from(actual.data!)).toEqual(native.stdout);}else{expect(actual.commits).toBe(0);expect(actual.data).toBeNull();}
},20000);
