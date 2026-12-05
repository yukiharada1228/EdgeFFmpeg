import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {threadApiCases} from '../helpers/filter-thread-cases.js';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const arithmetic=referencePixelArithmetic();let mf:Miniflare;
beforeAll(async()=>{localReferenceIdentity();const bundle=await build({entryPoints:[resolve('tests/workers/filter-threads-api-fixture.ts')],bundle:true,write:false,platform:'browser',format:'esm',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('node:')||name.startsWith('.build/')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports).toHaveLength(0);mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-18'}));await mf.ready;},30000);
afterAll(async()=>{await mf?.dispose();localReferenceIdentity();});
it.each(threadApiCases)('matches Native threaded API on workerd $name',async row=>{
 const one=pngEncoderWire(pngEncoderFrame(row.source,row.width,row.height)),bytes=Uint8Array.from([...one,...one]),native=spawnSync('.build/reference/ffmpeg',['-v','error','-filter_threads',String(row.threads),...(row.scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',row.source,'-video_size',`${row.width}x${row.height}`,'-i','pipe:0','-vf',row.description??'null','-c:v','rawvideo','-pix_fmt',row.target,'-f','rawvideo','pipe:1'],{input:bytes,timeout:10000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);const response=await mf.dispatchFetch('https://thread-api.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(bytes),arithmetic:row.scalar?'scalar':arithmetic})});expect(response.status).toBe(200);expect(Buffer.from(await response.arrayBuffer())).toEqual(native.stdout);
},20000);
