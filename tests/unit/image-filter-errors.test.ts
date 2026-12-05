import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it.each(['png','qoi','pbm','bmp'])('rejects %s filter initialization errors before virtual I/O',async codec=>{
 for(const [output,filter,code] of [['rawvideo','scale=bad',234],['rawvideo','hflip=unknown=1',8],['copy','null',234]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','image2pipe','-c:v',codec,'-i','/input','-vf',filter,'-c:v',output,'-f',output==='rawvideo'?'rawvideo':'image2pipe','/output']);expect(result.exitCode).toBe(code);expect(opens).toBe(0);}
});
