import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {monowGroups,monowCases,monowIdentityCases} from '../helpers/monow-cases.js';
import type {PngEncodeCliCase} from '../helpers/png-encode-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary='.build/reference/ffmpeg';
const budget={maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8};
async function compare(cases:PngEncodeCliCase[]){
 for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync(binary,['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
 expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)+String(edge.error)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}
 return cases.length;
}
it.each(monowGroups)('matches Native white-zero monochrome $source to $target raw and framecrc commands',async({source,target})=>{expect(await compare(monowCases(source,target))).toBe(48);});

it('matches Native white-zero monochrome raw and framecrc identity without repacking unused bits',async()=>{expect(await compare(monowIdentityCases())).toBe(48);});
