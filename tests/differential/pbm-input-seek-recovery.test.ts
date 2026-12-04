import {pbmSeekDiagnosticRange} from '../helpers/pbm-seek-diagnostics.js';
import {pbmInputSeekRecovery,pbmInputSeekLargeCases,pbmInputSeekTailCases,pbmInputSeekClockCases} from '../helpers/pbm-input-seek-cases.js';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();mkdirSync('.build/pbm-seek',{recursive:true});
async function compare(cases:PbmCliCase[]){for(const row of cases){const input=row.bytes;const file=resolve(`.build/pbm-seek/recovery-input-${process.pid}.pbm`);writeFileSync(file,input);const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync('.build/reference/ffmpeg',['-v','repeat+warning',...row.before,'-i',file,...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect([0,69,183,234],row.name+String(native.stderr)).toContain(native.status);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);expect(actual.diagnostics.filter(x=>x.code==='input-seek-warning').length,row.name).toBe((String(native.stderr).match(/could not seek to position/g)??[]).length);const observed=(String(native.stderr).match(/Error submitting packet to decoder/g)??[]).length,range=pbmSeekDiagnosticRange(row,native.stdout);if(range){for(const count of [observed,actual.diagnostics.filter(x=>x.code==='decode-error').length]){expect(count,row.name).toBeGreaterThanOrEqual(range[0]);expect(count,row.name).toBeLessThanOrEqual(range[1]);}}else expect(actual.diagnostics.filter(x=>x.code==='decode-error').length,row.name).toBe(observed);}return cases.length;}
it.each(['VBW','GAPS','BBBV','B','TRUNC'])('preserves Native seekable PBM %s recovery with time and sync policies',async name=>{expect(await compare(pbmInputSeekRecovery(name))).toBe(720);},60000);
it('preserves Native seek buffering and limited output across multiple source pages',async()=>{expect(await compare(pbmInputSeekLargeCases())).toBe(48);},60000);
it('matches Native decoder stop credits at filter encoder and frame limits',async()=>{expect(await compare(pbmInputSeekTailCases())).toBe(288);},60000);
it.each(['30000/1001','7/3','1000','500001/1000001'])('preserves Native PBM seek and duration clock composition at rate %s',async rate=>{expect(await compare(pbmInputSeekClockCases(rate))).toBe(432);},60000);
