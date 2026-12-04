import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {expect,it,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();let mf:Miniflare;
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/shuffleplanes-packed.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
it('matches Native packed monochrome and low-color shuffleplanes storage on workerd/R2',async()=>{
 let count=0;for(const source of ['monow','monob','bgr8','bgr4_byte','rgb8','rgb4_byte'])for(const [width,height]of [[1,1],[5,3],[6,4],[17,9]] as const){const bytes=Uint8Array.from({length:pixelLayout(source,width,height).bytes},(_,i)=>(i*37+width*13+height)&255),before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-vf','shuffleplanes=0:0:0:0','-c:v','rawvideo','-pix_fmt',source,'-bitexact','-f','rawvideo'],native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:bytes,timeout:5000,maxBuffer:2097152});expect(native.status,source+String(native.stderr)).toBe(0);const response=await mf.dispatchFetch('https://shuffleplanes-packed.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(bytes),before,after,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'})});expect(response.status).toBe(200);const result=await response.json() as {exitCode:number;data:number[];temporary:number;commits:number;maxWrite:number;diagnostics:unknown};expect(result.exitCode,source+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(result.data),source).toEqual(native.stdout);expect(result.temporary).toBe(0);expect(result.commits).toBe(1);expect(result.maxWrite).toBeLessThanOrEqual(4096);count++;}expect(count).toBe(24);
},60000);
