import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpThreadCases} from '../helpers/bmp-thread-cases.js';
const bytes=bmpThreadCases[0]!.bytes;
it('retains the accepted BMP reader during automatic probing and indexed replay',async()=>{
 let opens=0,commits=0;const parts:Uint8Array[]=[],source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){source.size=0n;source.readAt=async()=>{throw Error('reader replaced');};return bytes.subarray(Number(at),Number(at)+length);}},api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){expect(++opens).toBe(1);return source;},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){commits++;},async abort(){parts.length=0;}};}}});
 const result=await api.exec(['-ss','0','-i','/input','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(commits).toBe(1);expect(Buffer.concat(parts)).toEqual(Buffer.from(bytes));expect(result.diagnostics.some(value=>value.code==='input-seek-warning')).toBe(false);
});
it.each(['bmp_pipe','image2pipe'])('reports the different index availability of %s',async format=>{
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){},async commit(){},async abort(){}};}}});
 const result=await api.exec(['-f',format,'-c:v','bmp','-ss','0','-i','/input','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode).toBe(0);expect(result.diagnostics.some(value=>value.code==='input-seek-warning')).toBe(format==='image2pipe');
});
