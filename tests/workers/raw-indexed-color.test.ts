import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {indexedColorSources,indexedColorSelections,rawIndexedColorInput} from '../helpers/raw-indexed-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();let mf:Miniflare;
beforeAll(async()=>{
 const bundle=await build({entryPoints:[new URL('./raw-indexed-color-fixture.ts',import.meta.url).pathname],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
for(const source of indexedColorSources)for(const scalar of [false,true])it(`matches Native ${source} raw conversion, framecrc and time selection through R2 (${scalar?'scalar':'default'})`,async()=>{
 let comparisons=0;
 for(const width of [3,8,17])for(const target of bmpColorTargets)for(const selection of indexedColorSelections)for(const muxer of ['rawvideo','framecrc']){
  const input=rawIndexedColorInput(source,width,3),before=[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x3`,'-framerate','30000/1001',...selection.before],after=['-pix_fmt',target,...selection.after,'-c:v','rawvideo','-bitexact','-f',muxer];
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic})});
  const result=await response.json() as {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;maxWrite:number;commits:number;aborts:number;readers:number};
  const label=JSON.stringify({source,width,target,selection:selection.name,muxer,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);
  expect(result.data,label).not.toBeNull();expect(Buffer.from(result.data!),label).toEqual(native.stdout);expect(result.temporary).toBe(0);expect(result.maxWrite).toBeLessThanOrEqual(7);expect(result.commits).toBe(1);expect(result.aborts).toBe(0);expect(result.readers).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);comparisons++;
 }
 expect(comparisons).toBe(420);
 // 420 live Native/R2 cases per test, including per-frame palettes and short reads/writes.
},120000);
for(const mode of ['cancel','write-failure','input-change','input-replace'])it(`aborts raw indexed color publication after ${mode}`,async()=>{
 const input=rawIndexedColorInput('pal8',8,3),before=['-f','rawvideo','-pixel_format','pal8','-video_size','8x3','-framerate','30000/1001'],after=['-pix_fmt','rgba','-frames:v','2','-c:v','rawvideo','-bitexact','-f','rawvideo'];
 const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic,mode})});
 const result=await response.json() as {exitCode:number;outputs:string[];data:number[]|null;temporary:number;commits:number;aborts:number};
 expect(result.exitCode).not.toBe(0);expect(result.outputs).toHaveLength(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);expect(result.aborts).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
});
