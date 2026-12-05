import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpFilterCases} from '../helpers/bmp-filter-cases.js';
it('rejects invalid BMP filters and copy/filter conflicts before virtual I/O',async()=>{
 for(const [tail,exit] of [[['-vf','scale=bad'],234],[['-vf','hflip=unknown=1'],8],[['-vf','null','-c:v','copy'],234]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','bmp_pipe','-i','/input','-c:v','bmp',...tail,'-f','image2pipe','/output']);expect(result.exitCode).toBe(exit);expect(opens).toBe(0);}
});
it('refuses BMP filter frame/state allocations before opening an output writer',async()=>{
 const bytes=bmpFilterCases[0]!.bytes;let writers=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:4096,maxBufferBytes:1024,maxPendingPackets:8,maxCpuTimeMs:1000},filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){writers++;throw Error('write');}}}),result=await api.exec(['-f','bmp_pipe','-i','/input','-vf','scale=1000:1000','-c:v','bmp','-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(result.diagnostics.some(value=>value.code==='resource-budget')).toBe(true);expect(writers).toBe(0);
});
