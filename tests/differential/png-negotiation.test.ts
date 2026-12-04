import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngAdditionalInputFormats,pngAdditionalNegotiations,isUnstablePngNegotiation} from '../helpers/png-negotiation-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const arithmetic=referencePixelArithmetic();
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';
it.skipIf(!hasPngEncoderReferencePin).each(pngAdditionalInputFormats)('matches Native PNG default negotiation for %s',async pixel=>{
 for(const row of pngAdditionalNegotiations(pixel)){
  const input=row.bytes,chunks:Uint8Array[]=[];let readers=0,writers=0;const api=new FFmpeg({backend:createMediaBackend({png:{module},pixelArithmetic:arithmetic}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){readers++;return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){writers++;return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync(binary,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
  expect(native.status,row.name+String(native.stderr)).toBe(0);if(arithmetic==='aarch64'&&isUnstablePngNegotiation(row)){expect(edge.exitCode).not.toBe(0);expect(edge.diagnostics.some(d=>d.message.includes('nondeterministic'))).toBe(true);expect(chunks).toEqual([]);expect(readers).toBe(0);expect(writers).toBe(0);continue;}expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)+String(edge.error)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);
 }
});
