import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pbmCopyTimeBasicCases,pbmCopyTimeCases} from '../helpers/pbm-copy-time-cases.js';
pinnedReference();let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;temporary:number;commits:number;maxWrite:number;diagnostics:{code:string;message:string}[]}
beforeAll(async()=>{
 const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-decoder-rate-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PbmCliCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://pbm-decoder-rate.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(rows:PbmCliCase[]){const directory=mkdtempSync(join(tmpdir(),'edge-pbm-rate-r2-')),file=join(directory,'input.pbm');try{for(const row of rows){writeFileSync(file,row.bytes);const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i',file,...row.after,'pipe:1'],{timeout:5000,maxBuffer:2097152});expect(native.error,row.name).toBeUndefined();expect([0,69,183,234],row.name+String(native.stderr)).toContain(native.status);const edge=await call(row);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(native.status);expect(Buffer.from(edge.data??[]),row.name).toEqual(native.stdout);expect(edge.temporary,row.name).toBe(0);expect(edge.maxWrite,row.name).toBeLessThanOrEqual(4096);if(native.stdout.length>0)expect(edge.commits,row.name).toBe(1);}return rows.length;}finally{rmSync(directory,{recursive:true,force:true});}}
it.each(['image2pipe','pbm_pipe'])('matches Native %s streamcopy time selection on R2',async format=>{expect(await compare(pbmCopyTimeBasicCases(format))).toBe(192);},60000);
it.each(['image2pipe','pbm_pipe'].flatMap(format=>['25','30000/1001','7/3','1001'].map(rate=>({format,rate}))))('matches Native $format streamcopy timing at $rate across recovery and muxers on R2',async({format,rate})=>{expect(await compare(pbmCopyTimeCases(format,rate))).toBe(432);},60000);
it.each(['cancel','write-failure','input-change','input-replace','late-input-change','late-input-replace'])('publishes no timed PBM streamcopy output after %s',async mode=>{const row=pbmCopyTimeBasicCases('image2pipe').find(row=>row.before.includes('-0.04'))!;const result=await call(row,mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);});
