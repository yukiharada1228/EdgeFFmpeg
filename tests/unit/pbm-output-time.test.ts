import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
it('rejects invalid PBM output time selections before opening input or output',async()=>{
 for(const options of [['-ss','1','-to','0'],['-ss','1','-to','1'],['-t','-1'],['-ss','nonsense']]){
  let reads=0,writes=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){reads++;throw new Error('unexpected input open');},async openWrite(){writes++;throw new Error('unexpected output open');}}});
  const result=await api.exec(['-f','image2pipe','-c:v','pbm','-i','/input','-c:v','rawvideo',...options,'-f','rawvideo','/output']);expect(result.exitCode).not.toBe(0);expect(reads).toBe(0);expect(writes).toBe(0);
 }
});
