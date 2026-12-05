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
const profiles=[[],['-ss','0'],['-ss','0.000001','-t','0.01'],['-ss','-0.004','-t','0.01'],['-t','0.01'],['-t','0.01'],['-ar','16000','-t','0.01'],['-af','volume=0.5'],['-af','apad=pad_len=8','-t','0.01'],['-af','asetnsamples=n=64:p=1','-t','0.01'],['-frames:a','1'],['-af','aformat=sample_fmts=s16','-ar','16000','-t','0.01'],['-ac','1'],['-ss','0.004','-t','0.01'],['-af','aformat=sample_fmts=s16','-ar','11025','-t','0.01']] as const;
const flags=[['-copyts'],['-copyts','-start_at_zero'],['-start_at_zero'],['-copyts','-nocopyts'],['-nocopyts','-copyts','-start_at_zero','-nostart_at_zero'],[]] as const;
const variants=[...[17,257,4097].flatMap(samples=>[false,true].map(unknown=>({samples,padding:0,unknown,bits:16,id:`n${samples}/pad0/${unknown?'unknown':'known'}`}))),...[false,true].map(unknown=>({samples:4097,padding:0,unknown,bits:16,id:`n4097/pad0/${unknown?'unknown':'known'}/origin192`}))];
variants.push(...[false,true].flatMap(unknown=>['','/origin192'].map(suffix=>({samples:4097,padding:0,unknown,bits:24,id:`24/n4097/pad0/${unknown?'unknown':'known'}${suffix}`}))));
const cases=variants.flatMap(variant=>[null,'-0.008','0.000063','0.008','0.024','0.5','1'].flatMap((seek,s)=>profiles.flatMap((profile,p)=>{
 if(p===13&&s>=4)return [];
 if(variant.bits===24&&(![0,2,3,6].includes(s)||![0,4,6,10,11,14].includes(p)))return [];
 if(variant.samples!==4097&&![0,1,4].includes(p))return [];
 return flags.flatMap((flag,f)=>{
 if(variant.bits===24&&![0,1,5].includes(f))return [];
 const format=p===6||p===11||p===14?'wav':['s16le','wav','aiff','au','framecrc'][(p+s+f)%5]!;
 const args=['-cpuflags','0','-y',...flag,...(seek===null?[]:['-ss',seek]),...(p===5?['-t','0']:p===6?['-t','0.02']:p===13?['-to','0.02']:[]),'-i','/in.flac','-map_metadata','-1',...profile,'-c:a',['aiff','au'].includes(format)?'pcm_s16be':'pcm_s16le','-f',format,'/out'];
 return [{id:`${variant.id}/seek${seek??'absent'}/profile${p}/flags${f}/${format}`,variant,args,p,s}];
 });
})));
const sources=new Map<string,Buffer>();
const expected=new Map<string,Buffer>(),statuses=new Map<string,number>();let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;
beforeAll(async()=>{
 pinnedReference();identity=hash(readFileSync('.build/reference/ffmpeg'));root=mkdtempSync(join(tmpdir(),'edge-flac-input-seek-'));
 expect(hash(wasm)).toBe(source.wasmSha256);expect(hash(input)).toBe(source.rows[0]!.inputSha256);
 for(const samples of [17,257,4097])for(const padding of [0,8192]){
  const pcm=Buffer.alloc(samples*4);for(let i=0;i<samples;i++){pcm.writeInt16LE((i*173%65536)-32768,i*4);pcm.writeInt16LE((i*79%65536)-32768,i*4+2);}writeFileSync(join(root,'source.raw'),pcm);
  const encoded=spawnSync(resolve('.build/reference/ffmpeg'),['-nostdin','-v','error','-y','-f','s16le','-ar','8000','-ac','2','-i',join(root,'source.raw'),'-c:a','flac','-frame_size','192','-metadata_header_padding',String(padding),join(root,'encoded.flac')],{encoding:'utf8',timeout:10000,maxBuffer:1048576});expect(encoded.status,encoded.stderr).toBe(0);const data=readFileSync(join(root,'encoded.flac'));for(const unknown of [false,true]){const copy=Buffer.from(data);if(unknown)copy.writeBigUInt64BE(copy.readBigUInt64BE(18)&~((1n<<36n)-1n),18);sources.set(`n${samples}/pad${padding}/${unknown?'unknown':'known'}`,copy);}
 }
 const wide=Buffer.alloc(4097*8);for(let i=0;i<4097;i++){wide.writeInt32LE((((i*173)%65536)-32768)*65536,i*8);wide.writeInt32LE((((i*79)%65536)-32768)*65536,i*8+4);}writeFileSync(join(root,'source.raw'),wide);
 const encodedWide=spawnSync(resolve('.build/reference/ffmpeg'),['-nostdin','-v','error','-y','-f','s32le','-ar','8000','-ac','2','-i',join(root,'source.raw'),'-c:a','flac','-frame_size','192','-metadata_header_padding','0',join(root,'encoded.flac')],{encoding:'utf8',timeout:10000,maxBuffer:1048576});expect(encodedWide.status,encodedWide.stderr).toBe(0);for(const unknown of [false,true]){const copy=Buffer.from(readFileSync(join(root,'encoded.flac')));if(unknown)copy.writeBigUInt64BE(copy.readBigUInt64BE(18)&~((1n<<36n)-1n),18);sources.set(`24/n4097/pad0/${unknown?'unknown':'known'}`,copy);}
 for(const bits of [16,24])for(const unknown of [false,true]){
  const prefix=bits===24?'24/':'';writeFileSync(join(root,'original.flac'),sources.get(prefix+'n4097/pad0/known')!);
  const run=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-y','-ss','0.024','-i',join(root,'original.flac'),'-c:a','copy',join(root,'shifted.flac')],{encoding:'utf8',timeout:10000,maxBuffer:1048576});expect(run.status,run.stderr).toBe(0);
  const data=readFileSync(join(root,'shifted.flac'));if(unknown)data.writeBigUInt64BE(data.readBigUInt64BE(18)&~((1n<<36n)-1n),18);sources.set(`${prefix}n4097/pad0/${unknown?'unknown':'known'}/origin192`,data);
 }rmSync(join(root,'original.flac'));rmSync(join(root,'shifted.flac'));
 rmSync(join(root,'source.raw'));rmSync(join(root,'encoded.flac'));
 for(const row of cases){
  writeFileSync(join(root,'in.flac'),sources.get(row.variant.id)!);
  const args=row.args.map(arg=>arg==='/in.flac'?join(root,'in.flac'):arg==='/out'?join(root,'out'):arg);
  rmSync(join(root,'out'),{force:true});
  const run=spawnSync(resolve('.build/reference/ffmpeg'),['-nostdin','-hide_banner','-loglevel','error',...args],{encoding:'utf8',timeout:10000,maxBuffer:1048576});
  expect(run.error,row.id).toBeUndefined();expect(run.signal).toBeNull();const invalid=false;expect(run.status,`${row.id}: ${run.stderr}`).toBe(invalid?234:0);statuses.set(row.id,run.status!);if(!invalid)expected.set(row.id,readFileSync(join(root,'out')));else expect(readdirSync(root)).toEqual(['in.flac']);
 }
 const workerRoot=resolve('tests/workers');const bundle=await build({entryPoints:[workerRoot+'/flac-backend-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-flac.wasm'],metafile:true});
 for(const path of Object.keys(bundle.metafile!.inputs)){expect(path.startsWith('node:')).toBe(false);expect(path.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/flac-output-seek-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:workerRoot+'/edge-flac.wasm',contents:wasm}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',compatibilityFlags:[],r2Buckets:['MEDIA_BUCKET']}));
 await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');await bucket.put('source/input.flac',input);
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(pinnedReference().ffmpeg).toBe(identity);});
for(const row of cases){
 it(`Node decoded timestamps ${row.id}`,async()=>{
  const data=sources.get(row.variant.id)!;const chunks:Uint8Array[]=[];let published:Buffer|undefined,opens=0,commits=0,aborts=0;
  const ffmpeg=new FFmpeg({backend:createMediaBackend({flac:{module}}),budget,filesystem:{async openRead(){return {size:BigInt(data.length),async readAt(at,length){return data.subarray(Number(at),Number(at)+Math.min(7,length));}};},async openWrite(){opens++;return {async write(bytes){expect(published).toBeUndefined();chunks.push(bytes.slice());},async commit(){commits++;published=Buffer.concat(chunks);},async abort(){aborts++;chunks.length=0;}};}}});
  const result=await ffmpeg.exec(row.args);if(statuses.get(row.id)!==0){expect(result.exitCode).not.toBe(0);expect(result.diagnostics[0]?.code).toBe('invalid-time');expect(opens).toBe(0);return;}expect(result, row.id).toMatchObject({exitCode:0,outputs:['/out'],diagnostics:[]});expect(published).toEqual(expected.get(row.id));expect({opens,commits,aborts}).toEqual({opens:1,commits:1,aborts:0});
 });
 it(`R2 decoded timestamps ${row.id}`,async()=>{
  await bucket.put('source/input.flac',sources.get(row.variant.id)!);await bucket.delete('output/result.raw');const args=row.args.map(arg=>arg==='/in.flac'?'/input/input.flac':arg==='/out'?'/output/result.raw':arg);
  const response=await mf.dispatchFetch('https://flac-seek.test/?args='+encodeURIComponent(JSON.stringify(args)));expect(response.status).toBe(200);
  const result=await response.json() as {exitCode:number;diagnostics:{code:string}[]};if(statuses.get(row.id)!==0){expect(result.exitCode).not.toBe(0);expect(result.diagnostics[0]?.code).toBe('invalid-time');expect(await bucket.get('output/result.raw')).toBeNull();return;}expect(result,row.id).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,stages:0,multipartLive:0});
  const object=await bucket.get('output/result.raw');expect(object).not.toBeNull();expect(Buffer.from(await object!.arrayBuffer())).toEqual(expected.get(row.id));
 });
 if(row.s===3&&row.p===1&&row.id.includes("/flags0/"))it(`launcher decoded timestamps ${row.id}`,()=>{
  writeFileSync(join(root,'in.flac'),sources.get(row.variant.id)!);const run=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',root,'--flac-wasm',resolve('.build/codecs/flac/edge-flac.wasm'),'--',...row.args],{encoding:'utf8',timeout:20000,maxBuffer:1048576});expect(run.error).toBeUndefined();expect(run.status,run.stderr).toBe(0);expect(JSON.parse(run.stdout)).toMatchObject({exitCode:0,outputs:['/out'],diagnostics:[]});expect(readFileSync(join(root,'out'))).toEqual(expected.get(row.id));expect(readdirSync(root).sort()).toEqual(['in.flac','out']);
 },30000);
}
