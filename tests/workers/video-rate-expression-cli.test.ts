import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {videoRateExpressionCliCases} from '../helpers/video-rate-expression-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
it.each([1,4,18,48])('matches 72 Native expression video-rate clocks through public R2 with %i input frames',async(inputFrames)=>{
 const bundle=await build({entryPoints:['tests/workers/raw-indexed-color-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));
 try{await mf.ready;let comparisons=0;
  for(const rate of videoRateExpressionCliCases)for(const codec of ['rawvideo','copy'])for(const format of ['rawvideo','framecrc']){
  const input=Uint8Array.from({length:27*inputFrames},(_,i)=>(i*37+29)&255);
   const before=['-f','rawvideo','-pixel_format','bgr24','-video_size','3x3','-framerate',rate],after=['-frames:v','2','-c:v',codec,...(codec==='rawvideo'?['-pix_fmt','rgba']:[]),'-bitexact','-f',format],native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
   const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,arithmetic:'aarch64'})}),edge=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;aborts:number};
   const label=JSON.stringify({inputFrames,rate,codec,format});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(edge.data,label).not.toBeNull();expect(Buffer.from(edge.data!),label).toEqual(native.stdout);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(1);expect(edge.aborts).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);comparisons++;
  }
  expect(comparisons).toBe(72);
 }finally{await mf.dispose();}
});
