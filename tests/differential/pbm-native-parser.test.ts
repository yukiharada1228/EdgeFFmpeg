import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {openPbmStream,frameCrcChecksum} from '@edge-ffmpeg/containers';
import {pbmRecoveryCases} from '../helpers/pbm-recovery-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it.each([1,17,4096])('matches Native PBM recovery packet bytes and clocks with physical reads %i',async read=>{
 for(const row of pbmRecoveryCases()){
  const packets=[];for await(const p of openPbmStream({size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+Math.min(length,read));}},{parserMode:'native',frameRate:{num:25n,den:1n},maxReadBytes:4096,maxPacketBytes:65536}))packets.push(p);
  const run=(format:string)=>spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-i','pipe:0','-c:v','copy','-bitexact','-f',format,'pipe:1'],{input:row.bytes,timeout:5000}),native=run('framecrc');expect(native.status,row.name+String(native.stderr)).toBe(0);const expected=String(native.stdout).split('\n').filter(line=>line.startsWith('0,')).map(line=>line.split(',').slice(1).map(x=>Number(x.trim())));
  expect(packets.map(p=>[Number(p.dts),Number(p.pts),Number(p.duration),p.data.length,frameCrcChecksum(p.data)]),row.name).toEqual(expected);
  const copy=run('image2pipe');expect(copy.status,row.name+String(copy.stderr)).toBe(0);expect(Buffer.concat(packets.map(p=>p.data)),row.name).toEqual(copy.stdout);

 }
},30000);
