import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it.each(['0','-1','0/0','not-a-rate'])('refuses invalid PBM input rate %s before opening files',async rate=>{
 for(const option of ['-r','-r:v:0','-r:a']){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('unexpected input open');},async openWrite(){opens++;throw Error('unexpected output open');}}}),result=await api.exec(['-f','pbm_pipe',option,rate,'-i','/input','-c:v','rawvideo','-f','framecrc','/output']);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);}
});
