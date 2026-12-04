import {pbmOutputTimeCases,pbmOutputTimeRecovery} from '../helpers/pbm-output-time-cases.js';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
async function compare(cases:PbmCliCase[]){for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync('.build/reference/ffmpeg',['-v','repeat+error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect([0,69,183,234],row.name+String(native.stderr)).toContain(native.status);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);if(row.name.includes('limitnull'))expect(actual.diagnostics.filter(x=>x.code==='decode-error').length,row.name).toBe((String(native.stderr).match(/Error submitting packet to decoder/g)??[]).length);}return cases.length;}
it.each(['monow','rgb8','pbm'])('matches Native PBM output time selection and filter history through %s',async target=>{expect(await compare(pbmOutputTimeCases(target))).toBe(90);},60000);
it.each(['30000/1001','7/3','1000','500001/1000001'])('matches Native PBM output time boundaries at rate %s',async rate=>{for(const target of ['monow','rgb8','pbm'])expect(await compare(pbmOutputTimeCases(target,rate))).toBe(90);},60000);
it.each(['VBW','GAPS','BBBV','B','TRUNC'])('preserves Native PBM %s recovery with output trimming',async name=>{expect(await compare(pbmOutputTimeRecovery(name))).toBe(48);},60000);
