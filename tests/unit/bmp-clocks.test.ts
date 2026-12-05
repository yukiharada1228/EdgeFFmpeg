import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it('rejects invalid BMP output clocks before media I/O',async()=>{
 for(const codec of ['bmp','rawvideo','copy'])for(const options of codec==='copy'?[['-r','0']]:[['-r','0'],['-fps_mode','invalid'],['-enc_time_base','invalid']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','bmp_pipe','-i','/input','-c:v',codec,...options,'-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});
it('reserves BMP output clock payload before media I/O',async()=>{
 let opens=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:65536,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:1000},filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','bmp_pipe','-i','/input','-c:v','bmp','-r','50','-f','image2pipe','/output']);expect(result.exitCode).toBe(1);expect(result.diagnostics.some(value=>value.code==='resource-budget')).toBe(true);expect(opens).toBe(0);
});
