import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const binary=resolve('.build/reference/ffmpeg');
const groups=['ya8','gray16be','ya16be','rgb48be','rgba64be'].flatMap(source=>['pal8','rgb8','bgr8','rgb4_byte','bgr4_byte'].flatMap(destination=>(['scalar',referencePixelArithmetic()] as const).flatMap(arithmetic=>[false,true].map(down=>({source,destination,arithmetic,down})))));
let mf:Miniflare;
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/wide-low-checkpoint-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser'});mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
it.each(groups.map(row=>({...row,mode:row.arithmetic==='scalar'?'scalar':'default'})))('preserves Native wide low-color error diffusion across workerd checkpoint $source $destination $mode down$down',async({source,destination,arithmetic,down})=>{
 const width=down?8:5,height=down?6:3,outWidth=down?2:7,outHeight=down?3:9,layout=pixelLayout(source,width,height),frames=[0,1,2,3].map(seed=>{const data=Uint8Array.from({length:layout.bytes},(_,i)=>(i*37+seed*61+(i%7?0:128))&255);return decodeRawVideo({streamIndex:0,data,pts:BigInt(seed),dts:BigInt(seed),duration:1n,timeBase:{num:1n,den:25n},flags:1},{width,height,pixelFormat:source},{maxFrameBytes:65536});}),wire=(frame:typeof frames[number])=>encodeRawVideo(frame,{num:25n,den:1n},{maxFrameBytes:65536}).data,native=spawnSync(binary,['-v','error',...(arithmetic==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-vf',`scale=${outWidth}:${outHeight}`,'-pix_fmt',destination,'-frames:v','4','-f','rawvideo','pipe:1'],{input:Buffer.concat(frames.map(wire)),timeout:5000});expect(native.status,String(native.stderr)).toBe(0);
 for(const cut of [1,2,3]){const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({source,destination,arithmetic,width,height,outWidth,outHeight,bytes:frames.map(frame=>Array.from(wire(frame))),cut})});expect(response.status).toBe(200);const edge=await response.json() as {data:number[];frames:string};expect(Buffer.from(edge.data),'cut'+cut).toEqual(native.stdout);expect(edge.frames).toBe('4');}
});
