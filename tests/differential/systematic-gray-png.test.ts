import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {systematicInputFormats,systematicGrayPngCases} from '../helpers/systematic-yuv-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';
it.skipIf(!hasPngEncoderReferencePin).each(systematicInputFormats)('matches Native systematic %s gray PNG commands',async pixel=>{
 for(const row of systematicGrayPngCases(pixel)){
  const input=row.bytes,chunks:Uint8Array[]=[];const api=new FFmpeg({backend:createMediaBackend({png:{module}}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync(binary,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
  expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)+String(edge.error)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);
 }
});
