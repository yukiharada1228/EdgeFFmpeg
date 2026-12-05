import {resolve,join} from 'node:path';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngIccCliCases} from '../helpers/png-icc-cli-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
let binary='',root='',mf:Miniflare;
beforeAll(async()=>{binary=verifyPngFilterReference();root=mkdtempSync(join(tmpdir(),'edge-icc-r2-'));const modulesRoot=resolve('tests/workers'),bundle=await build({entryPoints:[modulesRoot+'/png-icc-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm','./edge-zlib-metadata.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports.every(value=>value.external&&['./edge-zlib.wasm','./edge-zlib-metadata.wasm'].includes(value.path))).toBe(true);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:modulesRoot+'/png-icc-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text},...['zlib','zlib-metadata'].map(name=>({type:'CompiledWasm' as const,path:modulesRoot+`/edge-${name}.wasm`,contents:Buffer.from(readFileSync(`tests/fixtures/png/${name}-1.2.12.wasm.base64`,'utf8'),'base64')}))],modulesRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{try{await mf?.dispose();verifyPngFilterReference();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
it.each(pngIccCliCases)('matches Native complete ICC CLI on R2 $row.name $selection',async({row,selection})=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const before=['-cpuflags','0','-threads:v',String(row.threads),'-f','png_pipe',...row.before],after=[...selection,'-c:v','png',...row.after,'-f','image2pipe'],native=spawnSync(binary,['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:15000,maxBuffer:8388608}),response=await mf.dispatchFetch('https://icc.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before,after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;maxWrite:number};expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(actual.temporary).toBe(0);
 if(native.status!==0){expect(actual.exitCode).not.toBe(0);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);return;}expect(actual.exitCode,JSON.stringify(actual.diagnostics)).toBe(0);expect(actual.commits).toBe(1);expect(actual.maxWrite).toBeLessThanOrEqual(4096);expect(Buffer.from(actual.data!)).toEqual(native.stdout);
},30000);

it.each(['missing-metadata','resident-budget','dynamic-cancel','dynamic-write-failure'])('rolls back R2 ICC processing after %s',async mode=>{
 const row=pngIccCliCases.find(value=>value.row.name==='sequence-rotating/t3')!.row,response=await mf.dispatchFetch('https://icc.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before:['-threads:v','3','-f','png_pipe'],after:['-c:v','png','-f','image2pipe'],arithmetic:'scalar',mode,faultWrite:3})}),actual=await response.json() as {exitCode:number;data:number[]|null;temporary:number;commits:number;aborts:number;writers:number};expect(actual.exitCode).not.toBe(0);expect(actual.data).toBeNull();expect(actual.temporary).toBe(0);expect(actual.commits).toBe(0);if(mode.startsWith('dynamic-')){expect(actual.writers).toBe(1);expect(actual.aborts).toBe(1);}
});
