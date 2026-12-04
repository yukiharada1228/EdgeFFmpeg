import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpStreamInfoLimitCases} from '../helpers/bmp-streaminfo-limits.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
it('matches 54 Native BMP stream-info byte and rounded analysis-duration boundaries',async()=>{
 const cases=bmpStreamInfoLimitCases();expect(cases).toHaveLength(54);
 for(const row of cases){
  const chunks:Uint8Array[]=[];let furthest=0n;
  const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:64000000,maxBufferBytes:6000000,maxPendingPackets:1,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(row.input.length),async readAt(at,length){const data=row.input.subarray(Number(at),Number(at)+Math.min(length,65536));furthest=at+BigInt(data.length)>furthest?at+BigInt(data.length):furthest;return data;}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const before=['-f','image2pipe','-c:v','bmp','-framerate',row.rate],after=['-c:v','copy','-frames:v','0','-bitexact','-f','framecrc'],edge=await api.exec([...before,'-i','/input',...after,'/output']),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.input,timeout:5000});
  expect(native.status,row.name+String(native.stderr)).toBe(0);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);if(row.byteLimit!==undefined)expect(furthest,row.name).toBeLessThanOrEqual(BigInt(row.byteLimit));
 }
});
