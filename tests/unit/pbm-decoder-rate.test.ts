import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it.each(['0','-1','1/0','not-a-rate'])('rejects PBM decoder rate %s before opening input or output',async rate=>{
 let reads=0,writes=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){reads++;throw Error('Unexpected input open');},async openWrite(){writes++;throw Error('Unexpected output open');}}});
 const result=await api.exec(['-f','image2pipe','-c:v','pbm','-r',rate,'-i','/input','-c:v','rawvideo','-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(result.outputs).toEqual([]);expect(reads).toBe(0);expect(writes).toBe(0);
});
it('rejects contradictory PBM streamcopy output clocks before I/O',async()=>{
 let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('Unexpected input open');},async openWrite(){opens++;throw Error('Unexpected output open');}}});const result=await api.exec(['-f','pbm_pipe','-r','10','-i','/input','-c:v','copy','-r','10','-fpsmax','50','-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(result.outputs).toEqual([]);expect(opens).toBe(0);
});
