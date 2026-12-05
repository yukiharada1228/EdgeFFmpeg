import {it,expect,beforeAll,afterAll} from 'vitest';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {deflateSync,inflateSync} from 'node:zlib';
import {PngMetadataInflater} from '../../packages/avcodec/src/png-metadata.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
import {pngCase,pngChunk} from '../helpers/png-cases.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-metadata-1.2.12.wasm.base64','utf8'),'base64'));
let binary='',root='';
beforeAll(()=>{binary=verifyPngFilterReference();root=mkdtempSync(join(tmpdir(),'edge-icc-inflate-'));});
afterAll(()=>{try{verifyPngFilterReference();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const cases=[1003,1004,2007,2008,4096,65536].flatMap(size=>[0,1].flatMap(pattern=>{const input=Uint8Array.from({length:size},(_,i)=>pattern?i&255:(i*37+(i>>>3)*53)&255),compressed=deflateSync(input);return [0,1,2,3,4,5,8,12,Math.floor(compressed.length/2),compressed.length-4,compressed.length-1,compressed.length].map(cut=>({name:`${size}/${pattern}/${cut}`,compressed:compressed.subarray(0,cut)}));}));
it.each(cases)('matches actual Native recovered ICC bytes at $name',({compressed})=>{
 const png=pngCase(3,5,8,2,0,4,false,65536).data,chunk=pngChunk('iCCP',Buffer.concat([Buffer.from('profile\0'),Buffer.of(0),compressed])),input=join(root,'input');writeFileSync(input,Buffer.concat([png.subarray(0,33),chunk,png.subarray(33)]));
 const native=spawnSync(binary,['-v','error','-cpuflags','0','-threads:v','1','-f','png_pipe','-i',input,'-c:v','png','-f','image2pipe','pipe:1'],{timeout:15000,maxBuffer:4194304});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();
 let live=0;const decoder=new PngMetadataInflater({module,reserveExternalMemory:bytes=>{live+=bytes;return ()=>{live-=bytes;};}});
 try{
  if(native.status!==0){expect(()=>decoder.inflate(compressed,1048576)).toThrow();return;}
  let expected=Buffer.alloc(0);for(let at=8;at<native.stdout.length;){const size=native.stdout.readUInt32BE(at);if(native.stdout.subarray(at+4,at+8).toString()==='iCCP'){const body=native.stdout.subarray(at+8,at+8+size);expected=inflateSync(body.subarray(body.indexOf(0)+2));}at+=size+12;}
  const result=decoder.inflate(compressed,1048576);try{expect(Buffer.from(result.data)).toEqual(expected);}finally{result.release();}
 }finally{decoder.close();expect(live).toBe(0);}
},20000);
