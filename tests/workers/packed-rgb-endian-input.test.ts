import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {packedRgbFormats,packedRgbFrame} from '../helpers/packed-rgb-endian-input-cases.js';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();let mf:Miniflare;
beforeAll(async()=>{
 const bundle=await build({entryPoints:[new URL('./packed-rgb-fixture.ts',import.meta.url).pathname],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
for(const format of packedRgbFormats)for(const scalar of [false,true])it(`matches workerd ${format} conversion for all 65536 input words (${scalar?'scalar':'default'})`,async()=>{
 const frame=packedRgbFrame(format,256,256,true),expected:string[]=[];
 for(const target of bmpColorTargets){
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',format,'-video_size','256x256','-i','pipe:0','-frames:v','1','-pix_fmt',target,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:frame.planes[0]!,timeout:5000});
  expect(native.status,String(native.stderr)).toBe(0);expected.push(createHash('sha256').update(native.stdout).digest('hex'));
 }
 const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({width:256,height:256,format,data:Array.from(frame.planes[0]!),targets:bmpColorTargets,arithmetic:scalar?'scalar':arithmetic})});
 expect(response.status).toBe(200);expect(await response.json()).toEqual(expected);expect(expected).toHaveLength(14);
},30000);
