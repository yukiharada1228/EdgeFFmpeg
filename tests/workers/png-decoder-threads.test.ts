import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngDecoderThreadCases,pngAutomaticThreads} from '../helpers/png-decoder-thread-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
let mf:Miniflare,binary='',directory='';
beforeAll(async()=>{binary=verifyPngFilterReference();directory=mkdtempSync(join(tmpdir(),'edge-png-thread-r2-'));const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-decoder-threads-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm','./edge-zlib-metadata.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-decoder-threads-bundle.mjs',contents:bundle.outputFiles[0]!.text},...['zlib','zlib-metadata'].map(name=>({type:'CompiledWasm' as const,path:root+`/edge-${name}.wasm`,contents:Buffer.from(readFileSync(`tests/fixtures/png/${name}-1.2.12.wasm.base64`,'utf8'),'base64')}))],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{try{await mf?.dispose();verifyPngFilterReference();}finally{if(directory)rmSync(directory,{recursive:true,force:true});}});
it.each(pngDecoderThreadCases)('matches Native PNG decoder thread options on R2 $name',async row=>{
 const input=join(directory,'input');writeFileSync(input,row.bytes);const before=['-f','image2pipe','-c:v',row.codec,...row.options],after=[...(row.selection??[]),'-c:v',row.outputCodec,...(row.outputCodec==='rawvideo'?['-pix_fmt','rgb24','-f','rawvideo']:['-f','image2pipe'])],native=spawnSync(binary,['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576}),response=await mf.dispatchFetch('https://threads.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before,after,defaultDecoderThreads:pngAutomaticThreads,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})}),actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number};expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);expect(actual.temporary).toBe(0);if(native.status===0){expect(actual.commits).toBe(1);expect(Buffer.from(actual.data!)).toEqual(native.stdout);}else{expect(actual.commits).toBe(0);expect(actual.data).toBeNull();}
},20000);
