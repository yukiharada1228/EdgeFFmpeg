import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {qoiOptions,qoiFrame,qoiVisible,qoiPatterns} from '../helpers/qoi-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();let mf:Miniflare;
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/qoi-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports).toHaveLength(0);mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
interface Result {encoded:number[];decoded:number[];width:number;height:number;pixelFormat:string;pts:string;timeBase:{num:string;den:string};metadata:unknown;error?:string}
for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])it.each(qoiPatterns)(`matches Native QOI ${pixel} linear${linear} packet and pixels in workerd for %s`,async pattern=>{
 let count=0;for(const [width,height]of [[1,1],[3,5],[61,1],[62,1],[63,2],[127,3]])for(const padding of [0,7]){
  const frame=qoiFrame(pixel,width!,height!,pattern,padding,linear),visible=qoiVisible(frame),label=JSON.stringify({pixel,width,height,pattern,padding,linear}),native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','rawvideo','-pixel_format',pixel,'-s',`${width}x${height}`,...(linear?['-color_trc','linear']:[]),'-i','pipe:0','-frames:v','1','-c:v','qoi','-f','image2pipe','pipe:1'],{input:visible,timeout:5000,maxBuffer:2097152});expect(native.status,label+String(native.stderr)).toBe(0);
  const raw=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','qoi','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',pixel,'-f','rawvideo','pipe:1'],{input:native.stdout,timeout:5000,maxBuffer:2097152});expect(raw.status,label+String(raw.stderr)).toBe(0);
  const response=await mf.dispatchFetch('https://qoi.test/',{method:'POST',body:JSON.stringify({width:frame.width,height:frame.height,pixelFormat:frame.pixelFormat,planes:frame.planes.map(p=>Array.from(p)),linesizes:frame.linesizes,metadata:frame.metadata,encoded:Array.from(native.stdout),...qoiOptions})}),actual=await response.json() as Result;
  expect(response.status).toBe(200);expect(actual.error,label).toBeUndefined();expect(Buffer.from(actual.encoded),label).toEqual(native.stdout);expect(Buffer.from(actual.decoded),label).toEqual(raw.stdout);expect(actual.decoded,label).toEqual(Array.from(visible));expect(actual).toMatchObject({width,height,pixelFormat:pixel,pts:'17',timeBase:{num:'1001',den:'30000'},metadata:frame.metadata});count++;
 }expect(count).toBe(12);
});
it.each(['frame','packet','resident','cancel'])('rejects QOI %s exhaustion inside actual workerd',async mode=>{
 const frame=qoiFrame('rgba',3,5,'random'),response=await mf.dispatchFetch('https://qoi.test/',{method:'POST',body:JSON.stringify({width:frame.width,height:frame.height,pixelFormat:frame.pixelFormat,planes:frame.planes.map(p=>Array.from(p)),linesizes:frame.linesizes,metadata:frame.metadata,encoded:[],...qoiOptions,...(mode==='cancel'?{cancel:true}:mode==='frame'?{maxFrameBytes:1}:mode==='packet'?{maxPacketBytes:1}:{maxResidentBytes:1})})}),actual=await response.json() as Result;expect(actual.error).toContain(mode==='cancel'?'cancel-qoi':'budget');expect(actual.encoded).toBeUndefined();expect(actual.decoded).toBeUndefined();
});
