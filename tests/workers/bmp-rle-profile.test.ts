import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import type {MediaBackendOptions} from '@edge-ffmpeg/avformat';
import {image} from '../helpers/bmp-fixture.js';
import {readBmpRleProfiles,verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();

it('preserves configured Native BMP row profiles in workerd without Node compatibility',async()=>{
 const bundle=await build({entryPoints:['tests/workers/bmp-rle-profile-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));
 try{
  await mf.ready;
  const rows=readBmpRleProfiles().filter(row=>row.seed<=4);
  expect(rows).toHaveLength(192);
  const requests:{bytes:number[];configuration:MediaBackendOptions}[]=[],expected:string[]=[];
  for(const row of rows){
   let state=row.seed;const stream:number[]=[];
   for(let i=0;i<31;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;stream.push(state>>>24);}stream.push(0,1);
   const bytes=Array.from(image(row.width,4,row.depth,row.top,stream));
   const configurations:MediaBackendOptions[]=[{bmpRleLineAlignment:row.alignment,numericProfile:'linux-x64'}];
   if(row.alignment===16)configurations.push({numericProfile:'darwin-arm64'});
   if(row.alignment===64)configurations.push({numericProfile:'linux-x64'},{pixelArithmetic:'x86_64'});
   for(const configuration of configurations){requests.push({bytes,configuration});expected.push(row.sha256);}
  }
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify(requests)});
  expect(response.status).toBe(200);
  const results=await response.json() as {exitCode:number;committed:boolean;sha256:string}[];
  expect(results).toHaveLength(expected.length);
  for(const [index,result]of results.entries())expect(result,JSON.stringify(requests[index]!.configuration)).toEqual({exitCode:0,committed:true,sha256:expected[index]});
 }finally{await mf.dispose();}
},30000);
