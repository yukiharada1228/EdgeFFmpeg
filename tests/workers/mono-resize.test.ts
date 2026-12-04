import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {monowTargets} from '../helpers/monow-cases.js';
import {monoResizeCases} from '../helpers/mono-resize-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();let mf:Miniflare;
interface Result {error?:string;data:number[]|null;pts?:string;reads:number;commits:number;aborts:number;temporary:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/mono-resize-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:ReturnType<typeof monoResizeCases>[number],mode?:string){const response=await mf.dispatchFetch('https://resize.test/',{method:'POST',body:JSON.stringify({...row,frame:undefined,bytes:Array.from(row.bytes),arithmetic:row.scalar?'scalar':process.arch==='arm64'?'aarch64':'x86_64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
it.each(monowTargets)('matches Native packed monochrome bicubic input to %s on R2',async target=>{
 for(const row of monoResizeCases(target)){const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(row.scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',row.source,'-video_size',`${row.sw}x${row.sh}`,'-i','pipe:0','-vf',`scale=${row.dw}:${row.dh}`,'-c:v','rawvideo','-pix_fmt',row.target,'-f','rawvideo','pipe:1'],{input:row.bytes,timeout:5000}),actual=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(actual.error,row.name).toBeUndefined();expect(Buffer.from(actual.data!),row.name).toEqual(native.stdout);expect(actual.pts).toBe('9007199254740993');expect(actual.commits).toBe(1);expect(actual.temporary).toBe(0);}
});
it.each(['cancel','write-failure','change','replace','budget','state-budget'])('publishes no monochrome resize after %s',async mode=>{const result=await call(monoResizeCases('rgb24')[0]!,mode);expect(result.error).toBeTruthy();expect(result.data).toBeNull();expect(result.commits).toBe(0);expect(result.temporary).toBe(0);});
