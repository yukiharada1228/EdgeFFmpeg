import {pngAutomaticThreads} from '../helpers/png-decoder-thread-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {resolve,join} from 'node:path';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {qoiDynamicCases} from '../helpers/qoi-dynamic-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
let binary='',root='',mf:Miniflare;
beforeAll(async()=>{binary=verifyPngFilterReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-icc-r2-'));const modulesRoot=resolve('tests/workers'),bundle=await build({entryPoints:[modulesRoot+'/png-icc-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm','./edge-zlib-metadata.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports.every(value=>value.external&&['./edge-zlib.wasm','./edge-zlib-metadata.wasm'].includes(value.path))).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:modulesRoot+'/png-icc-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},...['zlib','zlib-metadata'].map(name=>({type:'CompiledWasm' as const,path:modulesRoot+`/edge-${name}.wasm`,contents:Buffer.from(readFileSync(`tests/fixtures/png/${name}-1.2.12.wasm.base64`,'utf8'),'base64')}))],modulesRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{try{await mf?.dispose();verifyPngFilterReference();localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
it.each(qoiDynamicCases.map((row,caseId)=>({...row,caseId})))('case$caseId matches Native image pixel control on R2 $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const before=row.before,after=row.after,native=spawnSync(row.codec==='png'?binary:'.build/reference/ffmpeg',['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576}),response=await mf.dispatchFetch('https://icc.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before,after,decoderThreads:pngAutomaticThreads,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;maxWrite:number};expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(actual.temporary).toBe(0);
 expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);if(native.status===0){expect(actual.commits).toBe(1);expect(Buffer.from(actual.data!)).toEqual(native.stdout);}else{expect(actual.commits).toBe(0);expect(actual.data).toBeNull();}
},20000);
it.each(['dynamic-write-failure','dynamic-cancel'].flatMap(mode=>['qoi','rawvideo'].flatMap(codec=>['framecrc','image2pipe'].map(format=>({mode,codec,format})))))('rolls back changed QOI output $codec $format $mode',async({mode,codec,format})=>{
 const row=qoiDynamicCases.find(row=>row.name===`rgb24/rgba/true/${codec}/2/${format}`)!;const response=await mf.dispatchFetch('https://dynamic.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before:row.before,after:row.after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode,faultWrite:format==='framecrc'?5:3})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;data:number[]|null;temporary:number;commits:number;aborts:number};expect(actual.exitCode).not.toBe(0);expect(actual.data).toBeNull();expect(actual.temporary).toBe(0);expect(actual.commits).toBe(0);expect(actual.aborts).toBeGreaterThan(0);
});
