import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {lowColorSources,lowColorTargets,lowColorCliCases,pbmHflipCases,pbmLowColorCases} from '../helpers/low-color-cli-cases.js';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
async function compare(cases:PbmCliCase[]){for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}return cases.length;}
it.each(lowColorSources)('matches Native three-frame low-color raw CLI from %s',async source=>{expect(await compare(lowColorCliCases(source))).toBe(64);});
it('matches Native automatic PBM monochrome horizontal flipping',async()=>{expect(await compare(pbmHflipCases())).toBe(96);});
it.each(lowColorTargets)('matches Native changing PBM low-color output %s',async target=>{expect(await compare(pbmLowColorCases(target))).toBe(8);});
