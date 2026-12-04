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
let mf:Miniflare;
beforeAll(async()=>{const output=await build({entryPoints:['tests/workers/wide-rgb-output-fixture.ts'],bundle:true,format:'esm',platform:'browser',write:false});mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:output.outputFiles[0]!.text,compatibilityDate:'2025-01-01'}));});
afterAll(async()=>{await mf?.dispose();});
const pairs=['gray','ya8','monow','monob','gray16be','ya16be','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','pal8','rgb48be','rgba64be'].flatMap(source=>['rgb48be','rgba64be'].map(destination=>({source,destination})));
it.each(pairs.flatMap(row=>(['scalar',referencePixelArithmetic()] as const).map(arithmetic=>({...row,arithmetic,mode:arithmetic==='scalar'?'scalar':'default'}))))('matches complete Native wide RGB-output $mode conversion and resize on workerd $source to $destination',async({source,destination,arithmetic})=>{
 expect(canResizePixelFormat(source,destination)).toBe(true);let count=0;for(const [width,height]of [[1,1],[2,2],[3,5],[4,4],[6,4],[9,7],[5,3],[8,6],[17,9],[32,8],[33,17]])for(const [outWidth,outHeight]of [[width!,height!],[7,9],[2,3],[7,6]]){
  const layout=pixelLayout(source,width!,height!),bytes=Uint8Array.from({length:layout.bytes},(_,i)=>{const n=i>>1,value=[0,1,127,128,255,256,257,511,32767,32768,65280,65534,65535,(n*113+13)&65535][n%14]!;return ['gray16be','ya16be','rgb48be','rgba64be'].includes(source)?i%2?value&255:value>>8:(i*71+(i>>3)*13)&255;});
  const response=await mf.dispatchFetch('https://worker.invalid/',{method:'POST',body:JSON.stringify({source,destination,arithmetic,width,height,outWidth,outHeight,bytes:Array.from(bytes)})}),result=await response.json() as {data:number[]};const actual=Uint8Array.from(result.data);
  const native=spawnSync(binary,['-v','error',...(arithmetic==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-vf',`scale=${outWidth}:${outHeight}`,'-pix_fmt',destination,'-frames:v','1','-f','rawvideo','pipe:1'],{input:bytes,timeout:5000}),label=`${source}/${destination}/${width}x${height}->${outWidth}x${outHeight}`;
  expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);count++;
 }expect(count).toBe(44);
});
