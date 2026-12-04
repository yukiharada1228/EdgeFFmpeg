import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngClockCases,pngClockWireGroups,pngClockTransportGroups,pngOutputClocks,pngRawClockCases,pngInvalidClocks} from '../helpers/png-output-clock-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';
const budget={maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8};
async function compare(cases:PngClockCase[]){
 for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({png:{module}}),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
 expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)+String(edge.error)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}
 return cases.length;
}
it.skipIf(!hasPngEncoderReferencePin).each(pngClockWireGroups)('matches 27 complete Native PNG output-clock commands $name',async({options,type,depth})=>{expect(await compare(pngClockCases(options,type,depth))).toBe(27);});
it.skipIf(!hasPngEncoderReferencePin).each(pngClockTransportGroups)('matches 27 Native-equivalent PNG transport clock commands $name',async({options,type,depth,route,forced})=>{expect(await compare(pngClockCases(options,type,depth,route,forced))).toBe(27);});
it.skipIf(!hasPngEncoderReferencePin).each(pngOutputClocks.map(options=>({options})))('matches nine complete Native RAW to PNG output-clock commands $options',async({options})=>{expect(await compare(pngRawClockCases(options))).toBe(9);});

it.skipIf(!hasPngEncoderReferencePin).each(pngInvalidClocks.map(options=>({options})))('matches Native invalid PNG output clock refusal $options',async({options})=>{
 const row=pngClockCases([],6,8).find(row=>{const p=JSON.parse(row.name);return p.codec==='rawvideo'&&p.format==='framecrc'&&p.limit===2;})!;row.after=[...options,...row.after];row.nativeAfter=[...options,...row.nativeAfter];
 const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input:row.bytes,timeout:5000});expect(native.status,String(native.stderr)).toBe(234);
 let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}});const edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(edge.exitCode).toBe(234);expect(opens).toBe(0);
});
