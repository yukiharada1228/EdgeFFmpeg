import fs from 'node:fs';
import assert from 'node:assert/strict';
import {inflateSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const bytes=fs.readFileSync(process.argv[2]);
const module=new WebAssembly.Module(bytes);
assert.deepEqual(WebAssembly.Module.imports(module),[]);
const api=new WebAssembly.Instance(module).exports;
api._initialize();
assert.equal(api.edge_zlib_abi(),1);
assert.equal(api.memory.buffer.byteLength,8388608);
let cases=0;const outputs=[];
for(const level of [-1,0,1,2,3,4,5,6,7,8,9]) for(const rowSize of [1,17,4095,4096,4097,65536]) {
 const input=Buffer.alloc(rowSize*5);let state=123456789;
 for(let i=0;i<input.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;input[i]=i%7?state>>>24:0;}
 const ctx=api.edge_zlib_create(level,rowSize);assert.ok(ctx);
 const chunks=[];
 const drain=()=>{const count=api.edge_zlib_produced(ctx);assert.ok(count<=4096);if(count)chunks.push(Buffer.from(new Uint8Array(api.memory.buffer,api.edge_zlib_output(ctx),count)));};
 try {
  for(let row=0;row<5;row++){
   new Uint8Array(api.memory.buffer,api.edge_zlib_input(ctx),rowSize).set(input.subarray(row*rowSize,(row+1)*rowSize));
   assert.equal(api.edge_zlib_begin(ctx,rowSize,0),0);
   do {assert.equal(api.edge_zlib_step(ctx),0);drain();}while(api.edge_zlib_remaining(ctx));
  }
  assert.equal(api.edge_zlib_begin(ctx,0,1),0);
  let result;let steps=0;
  do {result=api.edge_zlib_step(ctx);assert.ok(result===0||result===1);drain();assert.ok(++steps<1000);}while(result!==1);
  const compressed=Buffer.concat(chunks);
  assert.deepEqual(inflateSync(compressed),input);
  const oracle=spawnSync(process.argv[3],[String(level),String(rowSize)],{input,maxBuffer:2097152});
  assert.equal(oracle.status,0);
  assert.ok(compressed.equals(oracle.stdout),`Pinned native mismatch: level=${level}, row=${rowSize}`);
  assert.equal(api.edge_zlib_begin(ctx,0,1),-2);
  outputs.push({level,rowSize,bytes:oracle.stdout.length,sha256:createHash('sha256').update(oracle.stdout).digest('hex')});
  cases++;
 } finally {api.edge_zlib_destroy(ctx);}
}
assert.equal(api.edge_zlib_create(10,1),0);
assert.equal(api.edge_zlib_create(1,0),0);
assert.equal(api.edge_zlib_create(1,1048577),0);
console.log(JSON.stringify({cases,memoryBytes:api.memory.buffer.byteLength,imports:[],pngEncoderVerified:false}));

if(process.argv[4])fs.writeFileSync(process.argv[4],JSON.stringify({zlib:'1.2.12',outputs},null,2)+'\n');
