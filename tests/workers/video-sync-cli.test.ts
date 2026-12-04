import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {videoSyncPipelineCases} from '../helpers/video-sync-pipeline-cases.js';
const cases=(source:string)=>videoSyncPipelineCases(source).filter(row=>row.argv[row.argv.lastIndexOf('-f')+1]!=='image2pipe');
import type {VideoCheckpointCliCase} from '../helpers/video-checkpoint-command-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary='.build/reference/ffmpeg';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:VideoCheckpointCliCase,mode?:string):Promise<Result>{const at=row.argv.indexOf('-i'),response=await mf.dispatchFetch('https://video-time-cli.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(row.bytes),before:row.argv.slice(0,at),after:row.argv.slice(at+2,-1),arithmetic:row.options.arithmetic,mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:VideoCheckpointCliCase[],oracle=binary){for(const row of cases){const native=spawnSync(oracle,['-v','error',...row.argv.map(arg=>arg==='/input/media'?'pipe:0':arg==='/output/media'?'pipe:1':arg)],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.data!),row.name).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it.each(['gray','rgb24','rgba','yuv420p','gbrp','monow','rgb8'])('preserves Native synchronized rawvideo CLI on R2 from %s',async source=>{expect(await compare(cases(source))).toBe(60);},60000);
it.each(['cancel','write-failure','input-change','input-replace'])('publishes no synchronized CLI output after %s',async mode=>{const result=await call(cases('gray')[0]!,mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);});
it.each(['late-input-change','late-input-replace'])('refuses publication when the source changes during the last output copy: %s',async mode=>{const base=cases('gray')[0]!,row={...base,argv:[...base.argv.slice(0,-1),'-frames:v','1',base.argv.at(-1)!]},result=await call(row,mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);expect(result.aborts).toBe(1);});
