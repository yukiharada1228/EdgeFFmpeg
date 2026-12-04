import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngPhysicalCompositionCases,pngPhysicalCompositionGroups} from '../helpers/png-phys-cases.js';
import type {PngClockCase} from '../helpers/png-output-clock-cases.js';
import {hasPngSeekReference,verifyPngSeekReference} from '../../tools/png-reference/seek.mjs';
const available=hasPngSeekReference(),binary=available?verifyPngSeekReference():'',module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
const budget={maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8};
async function compare(cases:PngClockCase[]){const root=mkdtempSync(join(tmpdir(),'edge-png-seek-'));try{for(const row of cases){writeFileSync(join(root,'input'),row.bytes);const native=spawnSync(binary,['-v','error',...row.nativeBefore,'-i',join(root,'input'),...row.nativeAfter,'pipe:1'],{timeout:5000,maxBuffer:2097152}),chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({png:{module}}),budget,filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}return cases.length;}finally{rmSync(root,{recursive:true,force:true});}}
it.skipIf(!available).each(pngPhysicalCompositionGroups)('matches complete Native PNG physical-aspect transport/time commands $name',async pair=>{expect(await compare(pngPhysicalCompositionCases(pair))).toBe(pair.profile.encoderOnly?9:pair.options.includes('-vf' as never)?18:27);},30000);
