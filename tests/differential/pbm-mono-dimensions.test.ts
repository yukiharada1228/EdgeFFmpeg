import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmDimensionCases} from '../helpers/pbm-dimensions-cases.js';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
async function compare(cases:PbmCliCase[]){for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}return cases.length;}
it.each(['monow','monob'])('matches Native changing PBM dimensions to packed %s output',async target=>{expect(await compare(pbmDimensionCases(target))).toBe(72);},30000);
it('matches Native changing PBM dimensions with P4 re-encoding',async()=>{expect(await compare(pbmDimensionCases('monow').map(row=>({...row,name:row.name+' P4 encoding',after:row.after.map((value,index)=>index===1?'pbm':value)})))).toBe(72);},30000);
