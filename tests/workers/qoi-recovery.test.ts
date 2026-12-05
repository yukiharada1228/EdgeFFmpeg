import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {resolve,join} from 'node:path';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {qoiRecoveryCases} from '../helpers/qoi-recovery-cases.js';
let root='',mf:Miniflare;
beforeAll(async()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-r2-'));const modulesRoot=resolve('tests/workers'),bundle=await build({entryPoints:[modulesRoot+'/raw-video-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports).toHaveLength(0);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:modulesRoot+'/raw-video-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;},30000);
afterAll(async()=>{try{await mf?.dispose();localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});

it.each(qoiRecoveryCases.map((row,caseId)=>({...row,caseId})))('case$caseId matches Native QOI header recovery on R2 $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const before=row.before,after=row.after,native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576}),response=await mf.dispatchFetch('https://icc.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before,after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;maxWrite:number};expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(actual.temporary).toBe(0);
 expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);expect(actual.commits).toBe(row.output===false?0:1);if(row.output===false)expect(actual.data).toBeNull();else expect(Buffer.from(actual.data!)).toEqual(native.stdout);
},20000);


it.each(['write-failure','cancel','commit-failure','source-change','source-replace'].flatMap(mode=>['rawvideo','qoi','copy'].flatMap(codec=>['default','rate0'].flatMap(policy=>['framecrc','image2pipe'].map(format=>({mode,codec,policy,format}))))))('rolls back recovered QOI $codec $policy $format $mode',async({mode,codec,policy,format})=>{
 const row=qoiRecoveryCases.find(row=>row.name===`space/VBV/${codec}/${policy}/${format}`)!;const response=await mf.dispatchFetch('https://qoi-recovery.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before:row.before,after:row.after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode,faultWrite:format==='framecrc'?3:1})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;outputs:string[];data:number[]|null;temporary:number;commits:number;aborts:number};expect(actual.exitCode).not.toBe(0);expect(actual.outputs).toEqual([]);expect(actual.data).toBeNull();expect(actual.temporary).toBe(0);expect(actual.commits).toBe(0);expect(actual.aborts).toBeGreaterThan(0);
});

it.each(['source-change-on-open','source-replace-on-open','cancel-on-open','commit-failure'].flatMap(mode=>['space','channels','width'].flatMap(kind=>['rawvideo','qoi'].flatMap(codec=>['default','rate1'].flatMap(policy=>['framecrc','image2pipe'].map(format=>({mode,kind,codec,policy,format})))))))('rolls back empty QOI error output $kind $codec $policy $format $mode',async({mode,kind,codec,policy,format})=>{const row=qoiRecoveryCases.find(row=>row.name===`${kind}/B/${codec}/${policy}/${format}`)!;const response=await mf.dispatchFetch('https://qoi-empty-recovery.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before:row.before,after:row.after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode})});expect(response.status).toBe(200);const actual=await response.json() as {exitCode:number;outputs:string[];data:number[]|null;temporary:number;commits:number;aborts:number};expect(actual.exitCode).not.toBe(0);expect(actual.outputs).toEqual([]);expect(actual.data).toBeNull();expect(actual.temporary).toBe(0);expect(actual.commits).toBe(0);expect(actual.aborts).toBeGreaterThan(0);});
