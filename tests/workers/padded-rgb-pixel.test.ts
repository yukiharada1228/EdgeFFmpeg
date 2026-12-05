import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {paddedRgbCases} from '../helpers/padded-rgb-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let mf:Miniflare;
beforeAll(async()=>{localReferenceIdentity();const bundle=await build({entryPoints:['tests/workers/ya8-pixel-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();localReferenceIdentity();});
it.each(paddedRgbCases)('matches Native padded RGB on workerd $source/$target/$width/$height/$dw/$dh/$cpu',async row=>{
 const bytes=Uint8Array.from({length:pixelLayout(row.source,row.width,row.height).bytes},(_,i)=>(i*37+29)%256),native=spawnSync('.build/reference/ffmpeg',['-v','error',...(row.cpu==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',row.source,'-video_size',`${row.width}x${row.height}`,'-i','pipe:0','-s',`${row.dw}x${row.dh}`,'-pix_fmt',row.target,'-f','rawvideo','pipe:1'],{input:bytes,timeout:5000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();expect(native.status,String(native.stderr)).toBe(0);const response=await mf.dispatchFetch('https://pixels.test/',{method:'POST',body:JSON.stringify({source:row.source,destination:row.target,width:row.width,height:row.height,outWidth:row.dw,outHeight:row.dh,arithmetic:row.cpu==='scalar'?'scalar':process.arch==='arm64'?'aarch64':'x86_64',bytes:Array.from(bytes)})}),actual=await response.json() as {data:number[];width:number;height:number;pixelFormat:string};expect(actual).toMatchObject({width:row.dw,height:row.dh,pixelFormat:row.target});expect(Buffer.from(actual.data)).toEqual(native.stdout);
});
