import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {resolve,join} from 'node:path';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngIccAutomaticCases} from '../helpers/image2pipe-probe-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
let binary='',root='',mf:Miniflare;
beforeAll(async()=>{binary=verifyPngFilterReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-icc-r2-'));const modulesRoot=resolve('tests/workers'),bundle=await build({entryPoints:[modulesRoot+'/png-icc-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm','./edge-zlib-metadata.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports.every(value=>value.external&&['./edge-zlib.wasm','./edge-zlib-metadata.wasm'].includes(value.path))).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:modulesRoot+'/png-icc-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},...['zlib','zlib-metadata'].map(name=>({type:'CompiledWasm' as const,path:modulesRoot+`/edge-${name}.wasm`,contents:Buffer.from(readFileSync(`tests/fixtures/png/${name}-1.2.12.wasm.base64`,'utf8'),'base64')}))],modulesRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{try{await mf?.dispose();verifyPngFilterReference();localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
it.each(pngIccAutomaticCases)('matches Native automatic image2pipe on R2 $row.name $selection',async({row,selection})=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const other=row.name.startsWith('QOI/')||row.name.startsWith('PBM/')||row.name.startsWith('BMP/'),before=['-cpuflags','0',...(other?[]:['-threads:v',String(row.threads)]),'-f','image2pipe',...row.before],after=[...selection,'-c:v','png',...row.after,'-f','image2pipe'],native=spawnSync(other?'.build/reference/ffmpeg':binary,['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:15000,maxBuffer:8388608}),response=await mf.dispatchFetch('https://icc.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before,after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;maxWrite:number};expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(actual.temporary).toBe(0);
 if(row.name==='PBM/variant1'){expect(native.status).not.toBe(0);expect(String(native.stderr)).toContain('no decoder found for: none');expect(actual.exitCode).not.toBe(0);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);return;}
 expect(native.status,String(native.stderr)).toBe(0);expect(actual.exitCode,JSON.stringify(actual.diagnostics)).toBe(0);expect(actual.commits).toBe(1);expect(actual.maxWrite).toBeLessThanOrEqual(4096);expect(Buffer.from(actual.data!)).toEqual(native.stdout);
},30000);

