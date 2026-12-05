import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngErrorAspectCases} from '../helpers/png-error-aspect-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
let binary='',root='';
beforeAll(()=>{localReferenceIdentity();binary=verifyPngFilterReference();root=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-'));});afterAll(()=>{try{localReferenceIdentity();expect(verifyPngFilterReference()).toBe(binary);}finally{if(root)rmSync(root,{recursive:true,force:true});}});
it.each(pngErrorAspectCases.map((row,caseId)=>({...row,caseId})))('case$caseId matches Native PNG failed-frame aspect state $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const before=row.before,after=row.after,native=spawnSync(binary,['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();const parts:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend({png:{module},pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxPendingPackets:8,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}}),actual=await api.exec([...before,'-i','/input',...after,'/output']);expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);expect(committed).toBe(row.output!==false);expect(actual.outputs).toEqual(row.output===false?[]:['/output']);expect(Buffer.concat(parts)).toEqual(native.stdout);
},20000);

