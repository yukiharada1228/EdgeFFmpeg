import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngEncoderAliasCliCases,pngEncoderOrderCliCases,pngEncoderCommandFormats,pngEncoderRawCliCases,pngEncoderPngCliCases,pngEncoderHeaderCliCases,pngEncoderNegotiationCliCases} from '../helpers/png-encode-cli-cases.js';
import type {PngEncodeCliCase} from '../helpers/png-encode-cli-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'';
const budget={maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8};
async function compare(cases:PngEncodeCliCase[]){
 for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({png:{module}}),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync(binary,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
 expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)+String(edge.error)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}
 return cases.length;
}
it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderCommandFormats)('matches Native PNG command encoding for raw %s input across limits headers and image2pipe',async pixel=>{expect(await compare(pngEncoderRawCliCases(pixel))).toBe(36);});
it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG to PNG command encoding with all decoded wire formats',async()=>{expect(await compare(pngEncoderPngCliCases())).toBe(40);});
it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderCommandFormats)('matches Native PNG command headers and clipping for %s',async pixel=>{expect(await compare(pngEncoderHeaderCliCases(pixel))).toBe(9);});
it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG command pixel format negotiation and scalar conversion',async()=>{expect(await compare(pngEncoderNegotiationCliCases())).toBe(70);});

it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG codec option dictionary ordering',async()=>{expect(await compare(pngEncoderOrderCliCases())).toBe(9);});

it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG command raw and output option aliases',async()=>{expect(await compare(pngEncoderAliasCliCases())).toBe(3);});

it.skipIf(!hasPngEncoderReferencePin)('matches Native PNG raw encoder input rate overrides and stream selectors',async()=>{
 const cases=pngEncoderRawCliCases('rgb24').filter(row=>row.after.at(-1)==='framecrc');
 const variants=[['-r','7'],['-r:v','30000/1001','-framerate','3'],['-r:a','7'],['-r:v:1','7'],['-r','7','-r:v:0','11']];
 expect(await compare(cases.flatMap(row=>variants.map(options=>({...row,name:row.name+' rate '+options.join(' '),before:[...row.before,...options]}))))).toBe(cases.length*variants.length);
});
