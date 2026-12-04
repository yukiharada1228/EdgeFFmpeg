import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it('bounds rawvideo inferred-rate state before opening input or output',async()=>{
 let readers=0,writers=0;
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:1024,maxBufferBytes:256,maxPendingPackets:1,maxCpuTimeMs:1000},filesystem:{async openRead(){readers++;throw Error('must not open input');},async openWrite(){writers++;throw Error('must not open output');}}});
 const result=await api.exec(['-f','rawvideo','-pixel_format','gray','-video_size','1x1','-framerate','1','-i','/input','-c:v','rawvideo','-f','framecrc','/output']);
 expect(result.exitCode).not.toBe(0);expect(result.diagnostics.at(-1)?.code).toBe('resource-budget');expect(readers).toBe(0);expect(writers).toBe(0);expect(result.outputs).toHaveLength(0);
});
