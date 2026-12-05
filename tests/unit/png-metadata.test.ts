import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {deflateSync} from 'node:zlib';
import {PngMetadataInflater} from '../../packages/avcodec/src/png-metadata.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-metadata-1.2.12.wasm.base64','utf8'),'base64'));
function ledger(limit=64*1024*1024){let live=0,peak=0;return {get live(){return live;},get peak(){return peak;},reserve:(bytes:number)=>{if(live+bytes>limit)throw Error('resident budget');live+=bytes;peak=Math.max(peak,live);let owned=true;return ()=>{if(!owned)throw Error('duplicate release');owned=false;live-=bytes;};}};}
it('owns bounded independent profiles across the Native output-window boundaries',()=>{
 const budget=ledger(),decoder=new PngMetadataInflater({module,reserveExternalMemory:budget.reserve});
 for(const size of [0,1,1002,1003,1004,2006,2007,2008,4015,4096,65536,1048577]){
  const data=Uint8Array.from({length:size},(_,i)=>(i*37+(i>>>3)*53)&255),encoded=deflateSync(data,{level:size>1048576?0:6}),result=decoder.inflate(encoded,size);
  expect(result.data).toEqual(data);expect(budget.live).toBe(8388608+size);result.release();result.release();expect(budget.live).toBe(8388608);
 }
 const retained=decoder.inflate(deflateSync(Uint8Array.of(1,2,3)),3);decoder.close();decoder.close();expect(budget.live).toBe(3);expect(retained.data).toEqual(Uint8Array.of(1,2,3));retained.release();expect(budget.live).toBe(0);expect(()=>decoder.inflate(new Uint8Array(),0)).toThrow('closed');
});
it('accepts empty and unfinished streams while rejecting checksum and dictionary errors',()=>{
 const budget=ledger(),decoder=new PngMetadataInflater({module,reserveExternalMemory:budget.reserve});
 try{
  for(const bytes of [new Uint8Array(),Uint8Array.of(0x78),Uint8Array.of(0x78,0x9c)]){const result=decoder.inflate(bytes,0);expect(result.data.length).toBe(0);result.release();}
  const data=Uint8Array.from({length:65536},(_,i)=>i&255),encoded=deflateSync(data),partial=decoder.inflate(encoded.subarray(0,-4),data.length);expect(partial.data).toEqual(data);partial.release();
  const corrupt=new Uint8Array(encoded);corrupt[corrupt.length-1]=corrupt[corrupt.length-1]!^1;expect(()=>decoder.inflate(corrupt,data.length)).toThrow('decompression');
  expect(()=>decoder.inflate(deflateSync(data,{dictionary:Buffer.of(1,2,3)}),data.length)).toThrow('decompression');
  const trailing=new Uint8Array(encoded.length+3);trailing.set(encoded);trailing.set([7,8,9],encoded.length);const result=decoder.inflate(trailing,data.length);expect(result.data).toEqual(data);result.release();expect(budget.live).toBe(8388608);
 }finally{decoder.close();}expect(budget.live).toBe(0);
});
it('rolls back output leases on expansion and resident budget failures',()=>{
 const data=new Uint8Array(65536),encoded=deflateSync(data),budget=ledger(8388608+70000),decoder=new PngMetadataInflater({module,reserveExternalMemory:budget.reserve});
 try{expect(()=>decoder.inflate(encoded,1003)).toThrow('expansion exceeds budget');expect(budget.live).toBe(8388608);expect(()=>decoder.inflate(encoded,data.length)).toThrow('resident budget');expect(budget.live).toBe(8388608);const result=decoder.inflate(deflateSync(Buffer.of(42)),1);expect(Array.from(result.data)).toEqual([42]);result.release();}finally{decoder.close();}expect(budget.live).toBe(0);
});
it('releases the module lease on ABI failure and checks cancellation before allocation',()=>{
 const budget=ledger(),controller=new AbortController();controller.abort(new Error('stop'));expect(()=>new PngMetadataInflater({module,reserveExternalMemory:budget.reserve,signal:controller.signal})).toThrow('stop');expect(budget.live).toBe(0);
 const empty=new WebAssembly.Module(Uint8Array.of(0,97,115,109,1,0,0,0));expect(()=>new PngMetadataInflater({module:empty,reserveExternalMemory:budget.reserve})).toThrow();expect(budget.live).toBe(0);
});

it('rolls back an in-flight output when the owner aborts between physical steps',()=>{
 const budget=ledger(),controller=new AbortController();let calls=0;
 const decoder=new PngMetadataInflater({module,signal:controller.signal,reserveExternalMemory:bytes=>{const release=budget.reserve(bytes);if(++calls===2)controller.abort(new Error('cancel profile'));return release;}});
 try{expect(()=>decoder.inflate(deflateSync(new Uint8Array(65536)),65536)).toThrow('cancel profile');expect(budget.live).toBe(8388608);}finally{decoder.close();}expect(budget.live).toBe(0);
});
