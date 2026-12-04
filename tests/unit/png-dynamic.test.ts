import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngCase} from '../helpers/png-cases.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),before=['-f','image2pipe','-c:v','png','-i','/input'],after=['-c:v','rawvideo','-f','rawvideo','/output'],budget={maxResidentBytes:1048576,maxBufferBytes:65536,maxCpuTimeMs:10000,maxPendingPackets:8};
for(const kind of ['filter-state','decoded-frame'])it(`aborts changing PNG output when the later ${kind} exceeds its budget`,async()=>{
 const first=pngCase(3,5,8,0,0,0,false,1024).data,next=kind==='filter-state'?pngCase(12000,1,8,0,0,0,false,1024).data:pngCase(512,512,8,0,0,0,false,1024).data,input=Buffer.concat([first,first,next]);let commits=0,aborts=0,writes=0;const chunks:Uint8Array[]=[];
 const api=new FFmpeg({budget,backend:createMediaBackend({png:{module}}),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(17,length));}};},async openWrite(){return {async write(bytes){writes++;chunks.push(bytes.slice());},async commit(){commits++;},async abort(){aborts++;chunks.length=0;}};}}});
 const result=await api.exec([...before,...after]);expect(result.exitCode).not.toBe(0);expect(writes).toBe(2);expect(commits).toBe(0);expect(aborts).toBe(1);expect(chunks).toHaveLength(0);expect(String(result.error)).toContain(kind==='filter-state'?'PNG filter exceeds frame or state budget':'PNG decoded payload exceeds budget');
});
it('honors cancellation while reading the next PNG format after two output frames',async()=>{
 const first=pngCase(3,5,8,0,0,0,false,1024).data,next=pngCase(7,9,16,6,1,0,false,1024).data,input=Buffer.concat([first,first,next]),controller=new AbortController();let writes=0,commits=0,aborts=0;
 const api=new FFmpeg({budget,backend:createMediaBackend({png:{module}}),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){if(writes===2&&at>=BigInt(first.length*2))controller.abort(Error('dynamic read stop'));return input.subarray(Number(at),Number(at)+Math.min(17,length));}};},async openWrite(){return {async write(){writes++;},async commit(){commits++;},async abort(){aborts++;}};}}});
 const result=await api.exec([...before,...after],{signal:controller.signal});expect(result.exitCode).not.toBe(0);expect(String(result.error)).toContain('dynamic read stop');expect(writes).toBe(2);expect(commits).toBe(0);expect(aborts).toBe(1);
});
it('reports cleanup failure after rejecting a later PNG reconfiguration',async()=>{
 const first=pngCase(3,5,8,0,0,0,false,1024).data,input=Buffer.concat([first,first,pngCase(12000,1,8,0,0,0,false,1024).data]);let commits=0,aborts=0;
 const api=new FFmpeg({budget,backend:createMediaBackend({png:{module}}),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(17,length));}};},async openWrite(){return {async write(){},async commit(){commits++;},async abort(){aborts++;throw Error('dynamic cleanup failure');}};}}});
 const result=await api.exec([...before,...after]);expect(result.exitCode).not.toBe(0);expect(result.error).toMatchObject({code:'output-publication-failed',message:'PNG output cleanup failed',cleanupErrors:[expect.objectContaining({cleanupErrors:[expect.objectContaining({message:'dynamic cleanup failure'})]})]});expect(commits).toBe(0);expect(aborts).toBe(1);
});
