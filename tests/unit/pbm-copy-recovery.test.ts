import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmCase} from '../helpers/pbm-cases.js';
const budget={maxResidentBytes:33554432,maxBufferBytes:65536,maxCpuTimeMs:1000,maxPendingPackets:8};
it('copies short invalid EOF packets and preserves Native metadata through replay',async()=>{
 for(const [tail,count]of [['x',2],['xxx',1]] as const){const image=pbmCase(9,9,0).data,input=Buffer.concat([image,Buffer.from(tail)]),chunks:Uint8Array[]=[];let commits=0,opens=0;const api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){opens++;return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});const result=await api.exec(['-f','pbm_pipe','-i','/input','-c:v','copy','-bitexact','-f','framecrc','/output']);expect(result.exitCode).toBe(0);expect(Buffer.concat(chunks).toString().split('\n').filter(line=>line.startsWith('0,'))).toHaveLength(count);expect(opens).toBe(1);expect(commits).toBe(1);}
});
it('rejects raw copy without known dimensions before output creation with Native exit status',async()=>{
 let writers=0;const input=Buffer.from('xxx'),api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){writers++;throw Error('opened');}}});const result=await api.exec(['-f','pbm_pipe','-i','/input','-c:v','copy','-f','rawvideo','/output']);expect(result.exitCode).toBe(234);expect(writers).toBe(0);
});
it('surfaces recovered PBM copy cleanup failure without reporting published output',async()=>{
 const input=Buffer.concat([pbmCase(9,9,0).data,Buffer.from('x')]);let commits=0,aborts=0;const api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){throw Error('copy write failure');},async commit(){commits++;},async abort(){aborts++;throw Error('copy cleanup failure');}};}}});const result=await api.exec(['-f','pbm_pipe','-i','/input','-c:v','copy','-f','framecrc','/output']);expect(result.exitCode).not.toBe(0);expect(result.outputs).toEqual([]);expect(result.error instanceof Error?result.error.message:'').toContain('cleanup');expect(commits).toBe(0);expect(aborts).toBe(1);
});
