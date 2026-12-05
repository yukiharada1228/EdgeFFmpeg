import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpColorInput} from '../helpers/bmp-color-cases.js';

it('rejects oversized converted frames before opening an output',async()=>{
 // BMP payload and bgr24 frame fit 512 bytes; a 16x9 RGBA frame needs 576.
 // Leave room for the default output synchronizer while bounding each buffer.
 const input=bmpColorInput('bgr24',16,9);let opens=0;
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:131072,maxBufferBytes:512,maxPendingPackets:1,maxCpuTimeMs:1000},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){opens++;throw Error('must not open output');}}});
 const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-pix_fmt','rgba','-f','rawvideo','/output']);
 expect(result.exitCode).toBe(1);expect(opens).toBe(0);expect(result.diagnostics.some(row=>row.message.includes('converted frame exceeds allocation'))).toBe(true);
});

for(const mode of ['complete','cancel','write-failure'] as const)it(`converts multiple BMP packets with transactional ${mode} handling`,async()=>{
 const packet=bmpColorInput('pal8',3,3),input=new Uint8Array(packet.length*2);input.set(packet);input.set(packet,packet.length);
 const controller=new AbortController(),parts:Uint8Array[]=[];let commits=0,aborts=0,writes=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){writes++;if(mode==='write-failure')throw Error('injected converted write failure');parts.push(chunk.slice());if(mode==='cancel')controller.abort(new Error('injected converted cancellation'));},async commit(){commits++;},async abort(){aborts++;parts.length=0;}};}}});
 const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-pix_fmt','rgba','-frames:v','2','-f','rawvideo','/output'],{signal:controller.signal});
 expect(writes).toBeGreaterThan(0);
 if(mode==='complete'){
  expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(commits).toBe(1);expect(aborts).toBe(0);
  const bytes=parts.flatMap(part=>Array.from(part));expect(bytes).toHaveLength(72);expect(bytes.slice(0,36)).toEqual(bytes.slice(36));
 }else{
  expect(result.exitCode).not.toBe(0);expect(commits).toBe(0);expect(aborts).toBe(1);expect(parts).toHaveLength(0);expect(result.outputs).toHaveLength(0);
 }
});
