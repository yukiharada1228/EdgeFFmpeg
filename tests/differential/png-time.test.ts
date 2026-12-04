import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngTimeCases,pngTimeWireGroups,pngTimeTransportGroups,pngTimeOptions,pngRawTimeCases,pngInvalidTimeCases} from '../helpers/png-time-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';
const budget={maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8};
async function compare(cases:PngClockCase[]){
 for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({png:{module}}),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
 expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)+String(edge.error)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}
 return cases.length;
}
it.skipIf(!hasPngEncoderReferencePin).each(pngTimeWireGroups)('matches 27 complete Native PNG time-selection commands $name',async({options,type,depth})=>{expect(await compare(pngTimeCases(options,type,depth))).toBe(27);});
it.skipIf(!hasPngEncoderReferencePin).each(pngTimeTransportGroups)('matches 27 Native-equivalent PNG transport time commands $name',async({options,type,depth,route,forced})=>{expect(await compare(pngTimeCases(options,type,depth,route,forced))).toBe(27);});
it.skipIf(!hasPngEncoderReferencePin).each(pngTimeOptions.map(options=>({options,name:JSON.stringify(options)})))('matches nine complete Native RAW to PNG time-selection commands $name',async({options})=>{expect(await compare(pngRawTimeCases(options))).toBe(9);});


it.skipIf(!hasPngEncoderReferencePin).each(pngInvalidTimeCases)('matches Native invalid PNG time refusal $name',async({row,route})=>{
 const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i','pipe:0',...row.nativeAfter,'pipe:1'],{input:row.bytes,timeout:5000});expect(native.status,String(native.stderr)).toBe(234);
 let readers=0,writers=0;const api=new FFmpeg({backend:createMediaBackend({png:{module}}),filesystem:{async openRead(){readers++;return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){writers++;throw Error('output opened');}}});const edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(edge.exitCode).toBe(234);expect(readers).toBe(route==='auto'?1:0);expect(writers).toBe(0);
});
