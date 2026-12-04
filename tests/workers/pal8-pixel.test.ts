import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {canConvertPixelFormat,canResizePixelFormat} from '@edge-ffmpeg/swscale';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary=resolve('.build/reference/ffmpeg'),formats=['ya8','gray','pal8','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','rgb8','bgr8','rgb4_byte','bgr4_byte','monob','monow'];
const pairs=formats.flatMap(format=>format==='pal8'?[{source:format,destination:format}]:[{source:format,destination:'pal8'},{source:'pal8',destination:format}]).filter(row=>canConvertPixelFormat(row.source,row.destination));
let mf:Miniflare;
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/pal8-pixel-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser'});mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
it.each(pairs.flatMap(row=>(['scalar',referencePixelArithmetic()] as const).map(arithmetic=>({...row,arithmetic}))))('matches complete Native PAL8 $arithmetic conversion and resize on workerd $source to $destination',async({source,destination,arithmetic})=>{
 let count=0;for(const [width,height]of [[5,3],[8,6]])for(const [outWidth,outHeight]of [[width!,height!],[7,9],[2,3]]){
  if((width!==outWidth||height!==outHeight)&&!canResizePixelFormat(source,destination))continue;
  const layout=pixelLayout(source,width!,height!),bytes=Uint8Array.from({length:layout.bytes},(_,i)=>[0,1,127,128,254,255,(i*37+13)&255][i%7]!);
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({source,destination,width,height,outWidth,outHeight,arithmetic,bytes:Array.from(bytes)})}),edge=await response.json() as {data:number[];width:number;height:number;pixelFormat:string};expect(edge).toMatchObject({width:outWidth,height:outHeight,pixelFormat:destination});const actual=Uint8Array.from(edge.data);
  const native=spawnSync(binary,['-v','error',...(arithmetic==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-vf',`scale=${outWidth}:${outHeight}`,'-pix_fmt',destination,'-frames:v','1','-f','rawvideo','pipe:1'],{input:bytes,timeout:5000}),label=`${source}/${destination}/${width}x${height}->${outWidth}x${outHeight}`;
  expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);count++;
 }expect(count).toBeGreaterThan(0);
});
