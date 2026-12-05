import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it('validates BMP decoder and known-demuxer input rates before virtual I/O',async()=>{
 for(const format of ['image2pipe','bmp_pipe'])for(const options of [['-r','0'],['-r:a','invalid'],['-r:v:1','0']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f',format,'-c:v','bmp',...options,'-i','/input','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});
