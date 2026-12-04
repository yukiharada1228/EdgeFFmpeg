import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {encodeBmp} from '@edge-ffmpeg/avcodec';
import {packedRgbFormats,packedRgbFrame} from '../helpers/packed-rgb-cases.js';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();let mf:Miniflare;
beforeAll(async()=>{
 const bundle=await build({entryPoints:[new URL('./bmp-color-fixture.ts',import.meta.url).pathname],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
for(const format of packedRgbFormats)for(const scalar of [false,true])it(`matches Native ${format} BMP color conversion through R2 (${scalar?'scalar':'default'})`,async()=>{
 const packet=encodeBmp(packedRgbFrame(format,3,3),{maxFrameBytes:65536,maxPacketBytes:65536}).data,input=Buffer.concat([packet,packet]);let comparisons=0;
 for(const target of bmpColorTargets)for(const codec of ['rawvideo','bmp'])for(const limit of [0,2]){
  const options=[...(scalar?['-cpuflags','0']:[]),'-pix_fmt',target,'-frames:v',String(limit),'-c:v',codec,'-f',codec==='bmp'?'image2pipe':'rawvideo'];
  const native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','bmp','-i','pipe:0',...options,'pipe:1'],{input,timeout:5000});
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),options,arithmetic})});
  const result=await response.json() as {exitCode:number;data:number[]|null;diagnostics:unknown;temporary:number;maxWrite:number;commits:number;aborts:number;readers:number};
  const label=JSON.stringify({format,target,codec,limit,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(result.data,label).not.toBeNull();expect(Buffer.from(result.data!),label).toEqual(native.stdout);
  expect(result.temporary).toBe(0);expect(result.maxWrite).toBeLessThanOrEqual(7);expect(result.commits).toBe(1);expect(result.aborts).toBe(0);expect(result.readers).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);comparisons++;
 }
 expect(comparisons).toBe(56);
},60000);
