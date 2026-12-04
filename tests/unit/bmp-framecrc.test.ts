import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpColorInput} from '../helpers/bmp-color-cases.js';
it('rejects the BMP framecrc header budget before opening input or output',async()=>{
 let readers=0,writers=0;
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:512,maxBufferBytes:256,maxPendingPackets:1,maxCpuTimeMs:1000},filesystem:{async openRead(){readers++;throw Error('must not open input');},async openWrite(){writers++;throw Error('must not open output');}}});
 const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-f','framecrc','/output']);
 expect(result.exitCode).toBe(1);expect(readers).toBe(0);expect(writers).toBe(0);expect(result.diagnostics.some(row=>row.message.includes('framecrc header exceeds'))).toBe(true);
});
for(const format of ['rawvideo','framecrc'])it(`does not publish zero-frame BMP ${format} after cancellation during output opening`,async()=>{
 const input=bmpColorInput('bgr24',3,3),controller=new AbortController();let commits=0,aborts=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){controller.abort(new Error('cancelled while opening output'));return {async write(){throw Error('must not write after cancellation');},async commit(){commits++;},async abort(){aborts++;}};}}});
 const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-frames:v','0','-f',format,'/output'],{signal:controller.signal});
 expect(result.exitCode).not.toBe(0);expect(result.outputs).toHaveLength(0);expect(commits).toBe(0);expect(aborts).toBe(1);
});
