import {pngReservedColorCases,pngReservedColorInput} from '../helpers/png-reserved-color.js';
import {pngColorPrimaries,pngColorTransfers,pngColorFormatCases,pngColorArgs} from '../helpers/png-color-cases.js';
import {pngEncoderHeaderCases} from '../helpers/png-encode-options.js';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pngEncoderFormats,pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';let mf:Miniflare;
interface Result {error?:string;data:number[]|null;live:number;peak:number;reads:number;commits:number;aborts:number;temporary:number}
beforeAll(async()=>{
 const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/png-encode-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['./edge-zlib.wasm'],metafile:true});
 for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);
 for(const entry of Object.values(bundle.metafile!.outputs))expect(entry.imports.every(i=>i.external&&i.path==='./edge-zlib.wasm')).toBe(true);
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/png-encode-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
async function call(format:string,width:number,height:number,alpha:boolean,interlace:boolean,prediction:number,level:number,mode?:string,headers?:unknown){
 const frame=pngEncoderFrame(format,width,height,alpha),bytes=pngEncoderWire(frame),response=await mf.dispatchFetch('https://png.test/',{method:'POST',body:JSON.stringify({format,width,height,bytes:Array.from(bytes),interlace,prediction,level,mode,headers})});expect(response.status).toBe(200);return {frame,result:await response.json() as Result};
}
it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches complete Native PNG %s encoding through R2/workerd',async format=>{
 let comparisons=0;
 for(const [width,height]of [[1,1],[3,5],[9,9],[257,9]])for(const alpha of format==='pal8'?[false,true]:[false])for(const interlace of [false,true])for(const prediction of [0,1,2,3,4,5])for(const level of [-1,0,9]){
  const {frame,result}=await call(format,width!,height!,alpha,interlace,prediction,level),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-c:v','png','-pred',String(prediction),'-compression_level',String(level),...(interlace?['-flags','+ildct']:[]),'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(result.error).toBeUndefined();expect(Buffer.from(result.data!),`${format} ${width}x${height} a${alpha} i${interlace} p${prediction} l${level}`).toEqual(native.stdout);expect(result.live).toBe(0);expect(result.peak).toBeLessThan(16777216);expect(result.commits).toBe(1);expect(result.temporary).toBe(0);comparisons++;
 }
 expect(comparisons).toBe(format==='pal8'?288:144);
},60000);
it.each(['memory-budget','packet-budget','cancel','write-failure','change','replace'])('does not publish failed PNG encoding on R2: %s',async mode=>{
 const {result}=await call('rgba',257,9,false,true,5,0,mode);expect(result.error).toBeTruthy();expect(result.data).toBeNull();expect(result.live).toBe(0);expect(result.commits).toBe(0);expect(result.temporary).toBe(0);expect(result.aborts).toBe(mode==='write-failure'?1:0);
});

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s physical headers aspect significance and compression clipping on R2',async format=>{
 for(const row of pngEncoderHeaderCases){
  const headers=JSON.parse(JSON.stringify(row.options,(_,value)=>typeof value==='bigint'?String(value):value));
  const {frame,result}=await call(format,9,9,true,false,4,-1,undefined,headers),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size','9x9','-i','pipe:0','-frames:v','1','-c:v','png',...row.args,'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(result.error).toBeUndefined();expect(Buffer.from(result.data!),format+' '+row.name).toEqual(native.stdout);expect(result.live).toBe(0);expect(result.commits).toBe(1);expect(result.temporary).toBe(0);
 }
});

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s linear transfer metadata through R2',async format=>{
 for(const interlace of [false,true])for(const level of [-1,0,9]){
  const {frame,result}=await call(format,9,9,true,interlace,4,level,undefined,{colorTransfer:'linear'}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size','9x9','-color_trc','linear','-i','pipe:0','-frames:v','1','-c:v','png','-compression_level',String(level),...(interlace?['-flags','+ildct']:[]),'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(result.error).toBeUndefined();expect(Buffer.from(result.data!),format+' '+interlace+' '+level).toEqual(native.stdout);expect(result.live).toBe(0);expect(result.commits).toBe(1);expect(result.temporary).toBe(0);
 }
});

it.skipIf(!hasPngEncoderReferencePin).each(pngColorPrimaries)('matches Native PNG color tags for primaries %s through R2',async colorPrimaries=>{
 for(const colorTransfer of pngColorTransfers)for(const colorRange of [0,1,2]){
  const metadata={colorPrimaries,colorTransfer,colorRange};const {frame,result}=await call('rgb24',3,5,false,false,4,-1,undefined,metadata),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format','rgb24','-video_size','3x5',...pngColorArgs(metadata),'-i','pipe:0','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(result.error).toBeUndefined();expect(Buffer.from(result.data!),JSON.stringify(metadata)).toEqual(native.stdout);expect(result.live).toBe(0);expect(result.commits).toBe(1);expect(result.temporary).toBe(0);
 }
},60000);

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s color tags with Adam7 and palette alpha through R2',async format=>{
 for(const metadata of pngColorFormatCases)for(const interlace of [false,true]){
  const {frame,result}=await call(format,9,9,true,interlace,5,9,undefined,{...metadata,dpi:72,bitsPerRawSample:4}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size','9x9',...pngColorArgs(metadata),'-i','pipe:0','-frames:v','1','-c:v','png','-pred','5','-compression_level','9','-dpi','72','-bits_per_raw_sample','4',...(interlace?['-flags','+ildct']:[]),'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(result.error).toBeUndefined();expect(Buffer.from(result.data!),JSON.stringify(metadata)).toEqual(native.stdout);expect(result.live).toBe(0);expect(result.commits).toBe(1);expect(result.temporary).toBe(0);
 }
},60000);

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s reserved color frame enums through R2',async format=>{
 const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
 for(const metadata of pngReservedColorCases){const {frame,result}=await call(format,9,9,true,false,4,-1,undefined,metadata),input=await pngReservedColorInput(frame,module,metadata),native=spawnSync(binary,['-v','error','-threads:v','1','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-pix_fmt',format,'-c:v','png','-f','image2pipe','pipe:1'],{input,timeout:5000,maxBuffer:2097152});expect(native.status,String(native.stderr)).toBe(0);expect(result.error).toBeUndefined();expect(Buffer.from(result.data!),format+' '+JSON.stringify(metadata)).toEqual(native.stdout);expect(result.live).toBe(0);expect(result.commits).toBe(1);expect(result.temporary).toBe(0);}
});
