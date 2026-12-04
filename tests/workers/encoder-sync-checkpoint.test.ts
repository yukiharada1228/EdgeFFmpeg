import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {encoderSyncCases} from '../helpers/encoder-sync-checkpoint-cases.js';
import type {EncoderSyncCase} from '../helpers/encoder-sync-checkpoint-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
const rows=encoderSyncCases(),directory=mkdtempSync(join(tmpdir(),'edge-encoder-sync-')),expected=new Map<number,unknown>();let mf:Miniflare,start:()=>Miniflare;
type Result={outputs?:unknown[];prepared?:boolean;states?:number;error?:string;commits:number;published?:number;temporary:number};
async function call(phase:string,rows:EncoderSyncCase[],mode?:string){const response=await mf.dispatchFetch('https://sync.test'+phase,{method:'POST',body:JSON.stringify({rows,mode})});expect(response.status).toBe(200);return await response.json() as Result[];}
beforeAll(async()=>{pinnedReference();const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/encoder-sync-checkpoint-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const file of Object.keys(bundle.metafile!.inputs))expect(file.startsWith('node:')).toBe(false);start=()=>new Miniflare(convertV4MiniflareOptions({name:'encoder-sync-checkpoint-test',modules:[{type:'ESModule',path:root+'/encoder-sync-checkpoint-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',resourcePersistencePath:join(directory,'persist'),r2Buckets:['MEDIA_BUCKET']}));mf=start();await mf.ready;
 for(const row of rows)expected.set(row.id,JSON.parse(execFileSync('.build/oracles/video-sync-checkpoint/sync-oracle',[row.mode,row.target.join('/'),row.source.join('/'),row.start,row.points.map((p,i)=>p+':'+row.durations[i]!+(row.clocks?.[i]?'@'+row.clocks[i]!.join('/'):'')).join(',')],{encoding:'utf8',timeout:3000})));writeFileSync('.build/encoder-sync-checkpoint/native-results.json',JSON.stringify([...expected]));writeFileSync('.build/encoder-sync-checkpoint/native-cases.json',JSON.stringify(rows));
 for(let offset=0;offset<rows.length;offset+=8){const batch=rows.slice(offset,offset+8),prepared=await call('/first',batch);prepared.forEach((result,index)=>expect(result).toEqual({prepared:true,states:batch[index]!.points.length+1}));}
 await mf.dispose();mf=start();await mf.ready;
},180000);
afterAll(async()=>{await mf?.dispose();rmSync(directory,{recursive:true,force:true});});
it.each(['cfr','vscfr','vfr','passthrough'])('restores Native %s synchronization from every persisted R2 boundary in a fresh runtime',async mode=>{const selected=rows.filter(row=>row.mode===mode);let checked=0;for(let offset=0;offset<selected.length;offset+=8){const batch=selected.slice(offset,offset+8),values=await call('/resume',batch);values.forEach((value,index)=>{const row=batch[index]!;expect(value.error,JSON.stringify(row)).toBeUndefined();expect(value.commits).toBe(row.points.length+1);expect(value.temporary).toBe(0);expect(value.outputs).toEqual(Array.from({length:row.points.length+1},()=>expected.get(row.id)));checked++;});}expect(checked).toBe(444);},180000);
it.each(['identity','prefix-size','prefix-content','state-digest','state-checksum','configuration','position','budget','cancel','write-failure','input-change','input-replace'])('publishes no resumed encoder synchronization after %s',async mode=>{const row={...rows.find(row=>row.mode==='cfr'&&row.points.join(',')==='0,1,2,3'&&row.durations[0]==='1')!,id:10000+['identity','prefix-size','prefix-content','state-digest','state-checksum','configuration','position','budget','cancel','write-failure','input-change','input-replace'].indexOf(mode)};expect((await call('/first',[row]))[0]!.prepared).toBe(true);const result=(await call('/resume',[row],mode))[0]!;expect(result.error).toBeTruthy();expect(result.commits).toBe(0);expect(result.published).toBe(0);expect(result.temporary).toBe(0);});
