import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {canResizePixelFormat} from '@edge-ffmpeg/swscale';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary=resolve('.build/reference/ffmpeg');
const pairs=['ya8','gray16be','ya16be','rgb48be','rgba64be'].flatMap(source=>['pal8','rgb8','bgr8','rgb4_byte','bgr4_byte'].map(destination=>({source,destination})));
let mf:Miniflare;
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/wide-low-color-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser'});mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
it.each(pairs.flatMap(row=>(['scalar',referencePixelArithmetic()] as const).map(arithmetic=>({...row,arithmetic,mode:arithmetic==='scalar'?'scalar':'default'}))))('matches complete Native wide low-color $mode conversion and resize on workerd $source to $destination',async({source,destination,arithmetic})=>{
 expect(canResizePixelFormat(source,destination)).toBe(true);let count=0;for(const [width,height]of [[1,1],[2,2],[3,5],[4,4],[6,4],[9,7],[5,3],[8,6],[17,9],[32,8],[33,17]])for(const [outWidth,outHeight]of [[width!,height!],[7,9],[2,3],[7,6]]){
  const layout=pixelLayout(source,width!,height!),bytes=Uint8Array.from({length:layout.bytes},(_,i)=>{const n=i>>1,value=[0,1,127,128,255,256,257,511,32767,32768,65280,65534,65535,(n*113+13)&65535][n%14]!;return i%2?value&255:value>>8;});
  const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({source,destination,width,height,outWidth,outHeight,arithmetic,bytes:Array.from(bytes)})}),edge=await response.json() as {data:number[];width:number;height:number;pixelFormat:string};expect(edge).toMatchObject({width:outWidth,height:outHeight,pixelFormat:destination});const actual=Uint8Array.from(edge.data);
  const native=spawnSync(binary,['-v','error',...(arithmetic==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-vf',`scale=${outWidth}:${outHeight}`,'-pix_fmt',destination,'-frames:v','1','-f','rawvideo','pipe:1'],{input:bytes,timeout:5000}),label=`${source}/${destination}/${width}x${height}->${outWidth}x${outHeight}`;
  expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);count++;
 }expect(count).toBe(44);
});
