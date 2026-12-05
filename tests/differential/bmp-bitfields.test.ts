import {bmpDecodeErrorNative} from '../helpers/bmp-decode-error-native.js';
import {pngAutomaticThreads} from '../helpers/png-decoder-thread-cases.js';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpBitfieldCases} from '../helpers/bmp-bitfield-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));let binary='',root='';
beforeAll(()=>{binary=verifyPngFilterReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-image-aspect-'));});afterAll(()=>{try{verifyPngFilterReference();localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
it.each(bmpBitfieldCases.map((row,caseId)=>({...row,caseId})))('case$caseId matches Native image pixel format control $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const before=row.before,after=row.after,native=bmpDecodeErrorNative(row.codec==='png'?binary:'.build/reference/ffmpeg',before,input,after,join(root,`native-${row.caseId}`),row.name);expect(native.error).toBeUndefined();expect(native.signal).toBeNull();const parts:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend({png:{module,defaultDecoderThreads:pngAutomaticThreads},pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxPendingPackets:8,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}}),actual=await api.exec([...before,'-i','/input',...after,'/output']);expect(native.samples.map(sample=>sample.status),JSON.stringify(actual.diagnostics)).toContain(actual.exitCode);const matched=native.samples.find(sample=>sample.status===actual.exitCode)!;native.stdout=matched.stdout;native.status=matched.status;native.published=matched.published;expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);if(native.published){expect(committed).toBe(true);expect(Buffer.concat(parts),row.after.includes('framecrc')?JSON.stringify({actual:Buffer.concat(parts).toString(),native:native.stdout.toString()}):undefined).toEqual(native.stdout);}else{expect(committed).toBe(false);expect(parts).toHaveLength(0);}
},20000);
