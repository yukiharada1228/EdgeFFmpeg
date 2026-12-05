// Native is an independent development oracle; no production fallback.
import {readFileSync,writeFileSync,mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {beforeAll,afterAll,expect,it} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
import source from '../../compat/behavior-specs/flac-max-time/cases.json' with {type:'json'};
const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const input=Buffer.from(source.rows[0]!.input,'base64'),wasm=readFileSync('.build/codecs/flac/edge-flac.wasm'),module=new WebAssembly.Module(wasm);
const budget={maxResidentBytes:33554432,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:60000};
const profiles=[[],['-af','anull'],['-af','volume=0.5'],['-af','apad=pad_len=8'],['-af','asetnsamples=n=64:p=1'],['-ar','16000'],['-ac','1']] as const;
const times=[[],['-t','0'],['-t','0.000001'],['-t','0.000063'],['-t','0.000187'],['-t','0.000188'],['-t','0.01'],['-to','0.01'],['-to','-0.000001'],['-t','0.01','-to','-1']] as const;
const cases=profiles.flatMap((profile,p)=>['-0.000001','-0.000062','-0.000063','-0.008','-0.1'].flatMap((seek,s)=>times.map((time,t)=>{
 const format=p===5?'wav':['s16le','wav','aiff','au','framecrc'][(p+s+t)%5]!;
 const args=['-cpuflags','0','-y','-i','/in.flac','-map_metadata','-1','-ss',seek,...profile,...time,'-c:a',['aiff','au'].includes(format)?'pcm_s16be':'pcm_s16le','-f',format,'/out'];
 return {id:`profile${p}/seek${seek}/time${t}/${format}`,args,p,s,t};
}))).flatMap(row=>[false,true].map(unknown=>({...row,id:row.id+(unknown?'/unknown':'/known'),unknown})));
const unknownInput=Buffer.from(input);unknownInput.writeBigUInt64BE(unknownInput.readBigUInt64BE(18)&~((1n<<36n)-1n),18);
const expected=new Map<string,Buffer>(),statuses=new Map<string,number>();let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;
beforeAll(async()=>{
 pinnedReference();identity=hash(readFileSync('.build/reference/ffmpeg'));root=mkdtempSync(join(tmpdir(),'edge-flac-output-seek-'));writeFileSync(join(root,'in.flac'),input);
 expect(hash(wasm)).toBe(source.wasmSha256);expect(hash(input)).toBe(source.rows[0]!.inputSha256);
 for(const row of cases){
  writeFileSync(join(root,'in.flac'),row.unknown?unknownInput:input);
  const args=row.args.map(arg=>arg==='/in.flac'?join(root,'in.flac'):arg==='/out'?join(root,'out'):arg);
  rmSync(join(root,'out'),{force:true});
  const run=spawnSync(resolve('.build/reference/ffmpeg'),['-nostdin','-hide_banner','-loglevel','error',...args],{encoding:'utf8',timeout:10000,maxBuffer:1048576});
  expect(run.error,row.id).toBeUndefined();expect(run.signal).toBeNull();const invalid=row.s===0&&row.args.includes('-to')&&row.args.includes('-0.000001')&&row.t===8;expect(run.status,`${row.id}: ${run.stderr}`).toBe(invalid?234:0);statuses.set(row.id,run.status!);if(!invalid)expected.set(row.id,readFileSync(join(root,'out')));else expect(readdirSync(root)).toEqual(['in.flac']);
 }
 const workerRoot=resolve('tests/workers');const bundle=await build({entryPoints:[workerRoot+'/flac-backend-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-flac.wasm'],metafile:true});
 for(const path of Object.keys(bundle.metafile!.inputs)){expect(path.startsWith('node:')).toBe(false);expect(path.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/flac-output-seek-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:workerRoot+'/edge-flac.wasm',contents:wasm}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',compatibilityFlags:[],r2Buckets:['MEDIA_BUCKET']}));
 await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');await bucket.put('source/input.flac',input);
},120000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(pinnedReference().ffmpeg).toBe(identity);});
for(const row of cases){
 it(`Node negative output seek ${row.id}`,async()=>{
  const data=row.unknown?unknownInput:input;const chunks:Uint8Array[]=[];let published:Buffer|undefined,opens=0,commits=0,aborts=0;
  const ffmpeg=new FFmpeg({backend:createMediaBackend({flac:{module}}),budget,filesystem:{async openRead(){return {size:BigInt(data.length),async readAt(at,length){return data.subarray(Number(at),Number(at)+Math.min(7,length));}};},async openWrite(){opens++;return {async write(bytes){expect(published).toBeUndefined();chunks.push(bytes.slice());},async commit(){commits++;published=Buffer.concat(chunks);},async abort(){aborts++;chunks.length=0;}};}}});
  const result=await ffmpeg.exec(row.args);if(statuses.get(row.id)!==0){expect(result.exitCode).not.toBe(0);expect(result.diagnostics[0]?.code).toBe('invalid-time');expect(opens).toBe(0);return;}expect(result, row.id).toMatchObject({exitCode:0,outputs:['/out'],diagnostics:[]});expect(published).toEqual(expected.get(row.id));expect({opens,commits,aborts}).toEqual({opens:1,commits:1,aborts:0});
 });
 it(`R2 negative output seek ${row.id}`,async()=>{
  await bucket.put('source/input.flac',row.unknown?unknownInput:input);await bucket.delete('output/result.raw');const args=row.args.map(arg=>arg==='/in.flac'?'/input/input.flac':arg==='/out'?'/output/result.raw':arg);
  const response=await mf.dispatchFetch('https://flac-seek.test/?args='+encodeURIComponent(JSON.stringify(args)));expect(response.status).toBe(200);
  const result=await response.json() as {exitCode:number;diagnostics:{code:string}[]};if(statuses.get(row.id)!==0){expect(result.exitCode).not.toBe(0);expect(result.diagnostics[0]?.code).toBe('invalid-time');expect(await bucket.get('output/result.raw')).toBeNull();return;}expect(result,row.id).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,stages:0,multipartLive:0});
  const object=await bucket.get('output/result.raw');expect(object).not.toBeNull();expect(Buffer.from(await object!.arrayBuffer())).toEqual(expected.get(row.id));
 });
 if(row.s===3&&row.t===6)it(`launcher negative output seek ${row.id}`,()=>{
  writeFileSync(join(root,'in.flac'),row.unknown?unknownInput:input);const run=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',root,'--flac-wasm',resolve('.build/codecs/flac/edge-flac.wasm'),'--',...row.args],{encoding:'utf8',timeout:20000,maxBuffer:1048576});expect(run.error).toBeUndefined();expect(run.status,run.stderr).toBe(0);expect(JSON.parse(run.stdout)).toMatchObject({exitCode:0,outputs:['/out'],diagnostics:[]});expect(readFileSync(join(root,'out'))).toEqual(expected.get(row.id));expect(readdirSync(root).sort()).toEqual(['in.flac','out']);
 },30000);
}
for(const mode of ['cancel-write','write-failure','output-budget'])it(`negative output seek preserves previous R2 output on ${mode}`,async()=>{
 const row=cases.find(row=>row.p===3&&row.s===3&&row.t===7)!;const sentinel=Buffer.from('previous complete output');await bucket.put('source/input.flac',input);await bucket.put('output/result.raw',sentinel);
 const args=row.args.map(arg=>arg==='/in.flac'?'/input/input.flac':arg==='/out'?'/output/result.raw':arg);
 const response=await mf.dispatchFetch('https://flac-seek.test/?mode='+mode+'&args='+encodeURIComponent(JSON.stringify(args)));const result=await response.json();expect(result).toMatchObject({sha256:hash(sentinel),outputs:[],stages:0,multipartLive:0});expect((result as {exitCode:number}).exitCode).not.toBe(0);
});
