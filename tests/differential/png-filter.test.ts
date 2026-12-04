import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngFilterCases,pngFilterWireGroups,pngFilterTransportGroups,pngFilterOptions,pngRawFilterCases} from '../helpers/png-filter-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';
const budget={maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8};
async function compare(cases:PngClockCase[]){
 for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({png:{module}}),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
 expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)+String(edge.error)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}
 return cases.length;
}
it.skipIf(!hasPngEncoderReferencePin).each(pngFilterWireGroups)('matches complete Native PNG filter commands $name',async({options,type,depth})=>{expect(await compare(pngFilterCases(options,type,depth))).toBe((options as readonly string[]).includes('-vf')?18:27);},30000);
it.skipIf(!hasPngEncoderReferencePin).each(pngFilterTransportGroups)('matches complete Native-equivalent PNG transport filter commands $name',async({options,type,depth,route,timed})=>{expect(await compare(pngFilterCases(options,type,depth,route,timed))).toBe((options as readonly string[]).includes('-vf')?18:27);},30000);
it.skipIf(!hasPngEncoderReferencePin).each(pngFilterOptions.map(options=>({options})))('matches nine complete Native RAW to PNG filter commands $options',async({options})=>{expect(await compare(pngRawFilterCases(options))).toBe(9);},30000);
