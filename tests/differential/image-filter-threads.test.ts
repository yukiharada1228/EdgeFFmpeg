import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {imageThreadCases} from '../helpers/image-thread-cases.js';
import {pinnedPngEncoderReference,pinnedPngCliReference} from '../helpers/png-reference.js';
import {verifyPngProfile} from '../../tools/png-reference/verify.mjs';
import {readFileSync} from 'node:fs';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
let pngBinary='',pngRawBinary='';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='';
beforeAll(()=>{pngBinary=pinnedPngCliReference();pngRawBinary=pinnedPngEncoderReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-'));});afterAll(()=>{try{verifyPngProfile(process.cwd(),'cli');verifyPngProfile(process.cwd(),'encoder');localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
it.each(imageThreadCases.map((row,caseId)=>({...row,caseId})))('case$caseId matches Native pixel format conversion control $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const before=row.before,after=row.after,native=spawnSync(row.png?(row.name.startsWith('raw/')?pngRawBinary:pngBinary):'.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();const parts:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend({png:{module},pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxPendingPackets:8,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}}),actual=await api.exec([...before,'-i','/input',...after,'/output']);expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);if(native.status===0){expect(committed).toBe(true);expect(Buffer.concat(parts)).toEqual(native.stdout);}else{expect(committed).toBe(false);expect(parts).toHaveLength(0);}
},20000);

