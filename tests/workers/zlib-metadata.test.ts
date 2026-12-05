import {decodePng,encodePng} from '@edge-ffmpeg/avcodec';
import {pngCase,pngChunk} from '../helpers/png-cases.js';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {deflateSync,inflateSync} from 'node:zlib';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
const rowBytes=Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'),rowModule=new WebAssembly.Module(rowBytes);
const bytes=Buffer.from(readFileSync('tests/fixtures/png/zlib-metadata-1.2.12.wasm.base64','utf8'),'base64'),pin=JSON.parse(readFileSync('tools/codecs/zlib-metadata/inputs.json','utf8'));let mf:Miniflare;
beforeAll(async()=>{expect(bytes.length).toBe(pin.wasmBytes);expect(createHash('sha256').update(bytes).digest('hex')).toBe(pin.wasmSha256);expect(WebAssembly.Module.imports(new WebAssembly.Module(bytes))).toEqual([]);const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/zlib-metadata-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',external:['./edge-zlib-metadata.wasm','./edge-zlib.wasm'],metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/zlib-metadata-bundle.mjs',contents:bundle.outputFiles[0]!.text},{type:'CompiledWasm',path:root+'/edge-zlib-metadata.wasm',contents:bytes},{type:'CompiledWasm',path:root+'/edge-zlib.wasm',contents:rowBytes}],modulesRoot:root,compatibilityDate:'2026-11-18'}));await mf.ready;},30000);
afterAll(async()=>{await mf?.dispose();});
it.each([-1,0,1,6,9])('runs bounded metadata compression and inflation in workerd at level %s',async level=>{for(const size of [0,1003,4097,65536]){const input=Buffer.from(Uint8Array.from({length:size},(_,i)=>(i*37+(i>>>3)*53)&255)),response=await mf.dispatchFetch('https://metadata.test/',{method:'POST',body:JSON.stringify({encode:1,level,bytes:Array.from(input)})}),encoded=await response.json() as {bytes:number[];status:number;memory:number};expect(encoded.status).toBe(1);expect(encoded.memory).toBe(8388608);expect(inflateSync(Buffer.from(encoded.bytes))).toEqual(input);const next=await mf.dispatchFetch('https://metadata.test/',{method:'POST',body:JSON.stringify({encode:0,level:-1,bytes:Array.from(deflateSync(input))})}),decoded=await next.json() as {bytes:number[];status:number;memory:number};expect(decoded.status).toBe(1);expect(decoded.memory).toBe(8388608);expect(Buffer.from(decoded.bytes)).toEqual(input);}});

it('applies the profile adapter partial-stream policy and releases workerd memory leases',async()=>{
 for(const size of [0,1003,1004,2007,4096,65536]){const input=Buffer.from(Uint8Array.from({length:size},(_,i)=>i&255)),compressed=deflateSync(input);
  for(const cut of [2,compressed.length]){const response=await mf.dispatchFetch('https://metadata.test/',{method:'POST',body:JSON.stringify({profile:true,bytes:Array.from(compressed.subarray(0,cut)),maxOutputBytes:size})}),result=await response.json() as {bytes:number[];error?:string;live:number;peak:number};expect(result.error).toBeUndefined();expect(Buffer.from(result.bytes)).toEqual(cut===2?Buffer.alloc(0):input);expect(result.live).toBe(0);expect(result.peak).toBeLessThanOrEqual(8388608+2*size);}
 }
 const response=await mf.dispatchFetch('https://metadata.test/',{method:'POST',body:JSON.stringify({profile:true,bytes:Array.from(deflateSync(new Uint8Array(4096))),maxOutputBytes:1003})}),result=await response.json() as {error:string;live:number};expect(result.error).toContain('expansion exceeds budget');expect(result.live).toBe(0);
});

it('retains Native partial-stream truncation at the first logical output window in workerd',async()=>{
 const input=Buffer.from(Uint8Array.from({length:1004},(_,i)=>i&255)),compressed=deflateSync(input),response=await mf.dispatchFetch('https://metadata.test/',{method:'POST',body:JSON.stringify({profile:true,bytes:Array.from(compressed.subarray(0,-4)),maxOutputBytes:1004})}),result=await response.json() as {bytes:number[];error?:string;live:number};expect(result.error).toBeUndefined();expect(Buffer.from(result.bytes)).toEqual(input.subarray(0,1003));expect(result.live).toBe(0);
});

it('decodes owned PNG ICC profiles and enforces cumulative frame limits in workerd',async()=>{
 const base=pngCase(3,5,8,2,0,4,false,65536).data,profile=pngChunk('iCCP',Buffer.concat([Buffer.of(255,128,0,0),deflateSync(Buffer.of(1,2,255))])),srgb=pngChunk('sRGB',Buffer.of(0)),cicp=pngChunk('cICP',Buffer.of(9,17,0,0));
 const invoke=async(tags:Uint8Array[],extra={})=>{const response=await mf.dispatchFetch('https://metadata.test/',{method:'POST',body:JSON.stringify({decodePng:true,bytes:Array.from(Buffer.concat([base.subarray(0,33),...tags,base.subarray(33)])),...extra})});return await response.json() as {metadata:{colorPrimaries:number;colorTransfer:number;iccProfile?:{data:number[];name:number[]}};error?:string};};
 const fresh=await invoke([profile,srgb]);expect(fresh.error).toBeUndefined();expect(fresh.metadata.iccProfile).toEqual({data:[1,2,255],name:[255,128]});expect(fresh.metadata.colorPrimaries).toBe(2);expect(fresh.metadata.colorTransfer).toBe(2);
 const suppressed=await invoke([profile,cicp]);expect(suppressed.error).toBeUndefined();expect(suppressed.metadata.iccProfile).toBeUndefined();expect(suppressed.metadata.colorPrimaries).toBe(9);
 expect((await invoke([profile],{maxFrameBytes:49})).error).toContain('budget');expect((await invoke([profile,profile],{maxInflatedBytes:53})).error).toContain('budget');
 expect((await invoke([])).metadata.iccProfile).toBeUndefined();
});

it('reencodes ICC profiles with bounded workerd ownership at every compression level',async()=>{
 const metadataModule=new WebAssembly.Module(bytes),limits={metadataModule,maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:16777216};
 for(const size of [0,3,65535,65536,262144])for(const level of [-1,0,1,6,9]){const base=pngCase(3,5,8,2,0,4,false,65536).data,data=Uint8Array.from({length:size},(_,i)=>(i*37+(i>>>3)*53)&255),profile=pngChunk('iCCP',Buffer.concat([Buffer.from('profile\0'),Buffer.of(0),deflateSync(data)])),input=Buffer.concat([base.subarray(0,33),profile,base.subarray(33)]),response=await mf.dispatchFetch('https://metadata.test/',{method:'POST',body:JSON.stringify({encodePng:true,compressionLevel:level,bytes:Array.from(input)})}),result=await response.json() as {bytes:number[];live:number;peak:number;error?:string};expect(result.error).toBeUndefined();expect(result.live).toBe(0);expect(result.peak).toBeLessThanOrEqual(16777216);const frame=await decodePng({data:input,streamIndex:0,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1},limits),expected=await encodePng(frame,{...limits,module:rowModule,compressionLevel:level,reserveExternalMemory:()=>()=>{}});expect(Buffer.from(result.bytes)).toEqual(Buffer.from(expected.data));}
});
