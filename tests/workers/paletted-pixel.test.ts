import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {bmpColorTargets,palettedColorFrame} from '../helpers/bmp-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();
it('matches 420 Native palette conversion digests in workerd without Node compatibility',async()=>{
 const bundle=await build({entryPoints:[new URL('./paletted-pixel-fixture.ts',import.meta.url).pathname],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));
 try{
  await mf.ready;
  const frames=[...[1,2,3,8,17,32].flatMap(width=>[1,3].map(height=>palettedColorFrame(width,height))),...[0,37,65535].map(seed=>palettedColorFrame(257,31,seed))];
  const rows=[],expected:string[]=[];
  for(const frame of frames)for(const target of bmpColorTargets)for(const scalar of [false,true]){
   const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format','pal8','-video_size',`${frame.width}x${frame.height}`,'-i','pipe:0','-frames:v','1','-pix_fmt',target,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:Buffer.concat(frame.planes),timeout:5000});
   expect(native.status,String(native.stderr)).toBe(0);
   rows.push({width:frame.width,height:frame.height,target,arithmetic:scalar?'scalar':arithmetic,indices:Array.from(frame.planes[0]!),palette:Array.from(frame.planes[1]!)});
   expected.push(createHash('sha256').update(native.stdout).digest('hex'));
  }
  expect(rows).toHaveLength(420);
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify(rows)});expect(response.status).toBe(200);
  expect(await response.json()).toEqual(expected);
 }finally{await mf.dispose();}
},30000);
