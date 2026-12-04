import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {inflateSync} from 'node:zlib';
import {describe,it,expect} from 'vitest';
import {deflatePngRows} from '../../packages/avcodec/src/png-deflate.js';
const moduleBytes=Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64');
expect(createHash('sha256').update(moduleBytes).digest('hex')).toBe('1c62eb5a387a0a20c4562ebc8a6a5727b0eb025bd5949448f8b1375ea59452aa');
const module=new WebAssembly.Module(moduleBytes);
function budget(){let live=0,releases=0;return {reserve:(size:number)=>{live+=size;return()=>{live-=size;releases++;};},get live(){return live;},get releases(){return releases;}};}
describe('PNG deflate ownership',()=>{
 it('matches all 66 pinned native row-stream outputs through the TypeScript adapter',async()=>{
  const oracle=JSON.parse(readFileSync('tests/fixtures/png/deflate-native.json','utf8')) as {outputs:{level:number;rowSize:number;bytes:number;sha256:string}[]};
  expect(oracle.outputs).toHaveLength(66);
  for(const expected of oracle.outputs){
   const input=new Uint8Array(expected.rowSize*5);let state=123456789;
   for(let i=0;i<input.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;input[i]=i%7?state>>>24:0;}
   const rows=Array.from({length:5},(_,i)=>input.subarray(i*expected.rowSize,(i+1)*expected.rowSize)),b=budget(),chunks:Uint8Array[]=[];
   for await(const chunk of deflatePngRows(rows,{module,rowBytes:expected.rowSize,level:expected.level,reserveExternalMemory:b.reserve}))chunks.push(chunk);
   const compressed=Buffer.concat(chunks);
   expect(compressed.length).toBe(expected.bytes);expect(createHash('sha256').update(compressed).digest('hex')).toBe(expected.sha256);
   expect(inflateSync(compressed)).toEqual(Buffer.from(input));expect(b.live).toBe(0);expect(b.releases).toBe(1);
  }
 });
 it('streams independent owned chunks and releases the fixed memory lease',async()=>{
  const b=budget(),rows=Array.from({length:10},(_,i)=>new Uint8Array(4097).fill(i)),chunks:Uint8Array[]=[];
  for await(const chunk of deflatePngRows(rows,{module,rowBytes:4097,level:0,reserveExternalMemory:b.reserve})){expect(b.live).toBeGreaterThan(8388608);chunks.push(chunk);}
  expect(inflateSync(Buffer.concat(chunks))).toEqual(Buffer.concat(rows));expect(b.live).toBe(0);expect(b.releases).toBe(1);
 });
 it('releases on early consumer return and generator input failure',async()=>{
  const b=budget();for await(const chunk of deflatePngRows([new Uint8Array(65536)],{module,rowBytes:65536,level:0,reserveExternalMemory:b.reserve})){expect(chunk.length).toBe(4096);break;}
  expect(b.live).toBe(0);expect(b.releases).toBe(1);
  function* broken(){yield new Uint8Array(1);throw new Error('source failed');}
  await expect(async()=>{for await(const chunk of deflatePngRows(broken(),{module,rowBytes:1,reserveExternalMemory:b.reserve}))void chunk;}).rejects.toThrow('source failed');expect(b.live).toBe(0);expect(b.releases).toBe(2);
 });
 it('rejects a module with unexpected imports and returns its lease',async()=>{
  const b=budget(),foreign=new WebAssembly.Module(Uint8Array.from([0,97,115,109,1,0,0,0,1,4,1,96,0,0,2,7,1,1,120,1,121,0,0]));
  await expect(async()=>{for await(const chunk of deflatePngRows([],{module:foreign,rowBytes:1,reserveExternalMemory:b.reserve}))void chunk;}).rejects.toThrow('unexpected imports');expect(b.live).toBe(0);expect(b.releases).toBe(1);
 });
 it('observes cancellation between chunks and releases memory',async()=>{
  const b=budget(),controller=new AbortController();
  await expect(async()=>{for await(const chunk of deflatePngRows([new Uint8Array(65536)],{module,rowBytes:65536,level:0,reserveExternalMemory:b.reserve,signal:controller.signal})){expect(chunk.length).toBe(4096);controller.abort(new Error('cancelled'));}}).rejects.toThrow('cancelled');expect(b.live).toBe(0);expect(b.releases).toBe(1);
 });
 it('rejects oversized rows and respects budget refusal before allocation',async()=>{
  const b=budget();
  await expect(async()=>{for await(const chunk of deflatePngRows([new Uint8Array(3)],{module,rowBytes:2,reserveExternalMemory:b.reserve}))void chunk;}).rejects.toThrow('row exceeds');
  expect(b.live).toBe(0);expect(b.releases).toBe(1);
  await expect(async()=>{for await(const chunk of deflatePngRows([],{module,rowBytes:1,reserveExternalMemory:()=>{throw new Error('budget refused');}}))void chunk;}).rejects.toThrow('budget refused');
 });

});
