import {pbmCopyProbeCases,pbmCopyRecoveryCases} from '../helpers/pbm-copy-probe-cases.js';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
async function compare(cases:PbmCliCase[]){for(const row of cases){const input=row.bytes,chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){},async abort(){chunks.length=0;}};}}}),native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input,timeout:5000,maxBuffer:2097152}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect([0,234],row.name+String(native.stderr)).toContain(native.status);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);}return cases.length;}
it('matches Native malformed PBM CLI packet copy and complete framecrc stream headers',async()=>{const rows=pbmCopyRecoveryCases().flatMap(row=>['framecrc','image2pipe','rawvideo'].map(format=>({...row,before:['-f','image2pipe','-c:v','pbm'],after:['-c:v','copy','-bitexact','-f',format]})));expect(await compare(rows)).toBe(219);});

it('matches Native PBM copy metadata time and semantic-block lookahead limits',async()=>{expect(await compare(pbmCopyProbeCases())).toBe(40);},30000);
it('matches Native PBM copy metadata byte-budget boundary without retaining the probe prefix',async()=>{
 for(const count of [9,10,11]){const rows:Uint8Array[]=[];for(let i=0;i<count;i++)rows.push(Buffer.from('P4\n4096 1024\n'),Buffer.alloc(524288));rows.push(Buffer.from('P4\n9 9\n'),Buffer.alloc(18));expect(await compare([{name:'PBM metadata byte cap '+count,bytes:Buffer.concat(rows),before:['-f','pbm_pipe'],after:['-c:v','copy','-frames:v','0','-bitexact','-f','framecrc']}])).toBe(1);}
},30000);
