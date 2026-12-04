import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it.each([['-to','0'],['-ss','1','-to','1'],['-t','-1'],['-ss','invalid']].map(options=>({name:options.join(' '),options})))('refuses invalid PBM streamcopy time options $name before I/O',async({options})=>{
 for(const input of [false,true]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('unexpected input open');},async openWrite(){opens++;throw Error('unexpected output open');}}}),result=await api.exec(['-f','pbm_pipe',...(input?options:[]),'-i','/input','-c:v','copy',...(!input?options:[]),'-f','framecrc','/output']);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);}
});
