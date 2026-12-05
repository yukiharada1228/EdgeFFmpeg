import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
const before=['-f','rawvideo','-pixel_format','rgb24','-video_size','3x5'];
function fixture(){let opens=0;return {get opens(){return opens;},api:new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('Reached read');},async openWrite(){opens++;throw Error('Reached write');}}})};}
it('validates rawvideo decoder and output thread options before virtual I/O',async()=>{
 for(const codec of ['rawvideo','pbm','copy'])for(const [option,value,code]of [['-threads','-1',222],['-threads','invalid',234],['-thread_type','1.5',222],['-thread_type','invalid',234]] as const){
  const output=fixture();expect((await output.api.exec([...before,'-i','/input','-c:v',codec,option,value,'-f','framecrc','/output'])).exitCode).toBe(code);expect(output.opens).toBe(0);
  if(codec!=='copy'){const input=fixture();expect((await input.api.exec([...before,option,value,'-i','/input','-c:v',codec,'-f','framecrc','/output'])).exitCode).toBe(code);expect(input.opens).toBe(0);}
 }
});
it('does not allocate count-sized rawvideo decoder or non-frame encoder state',async()=>{
 for(const codec of ['rawvideo','pbm','copy']){const io=fixture(),result=await io.api.exec([...before,'-threads','2147483647','-i','/input','-c:v',codec,'-threads','2147483647','-thread_type','slice','-f','framecrc','/output']);expect(result.exitCode).toBe(1);expect(result.diagnostics.some(value=>value.code==='resource-budget')).toBe(false);expect(io.opens).toBe(1);}
 const limited=fixture();expect((await limited.api.exec([...before,'-i','/input','-c:v','rawvideo','-threads','65','-frames:v','0','-f','framecrc','/output'])).exitCode).toBe(234);expect(limited.opens).toBe(0);
});
it('uses the final selected codec when deciding whether decoder thread errors are warnings',async()=>{
 for(const [codecs,code,opens]of [[['-c:v','copy','-c:v','rawvideo'],222,0],[['-c:v','rawvideo','-c:v','copy'],1,1],[['-c:v:1','copy'],222,0]] as const){const io=fixture(),result=await io.api.exec([...before,'-threads','-1','-i','/input',...codecs,'-f','framecrc','/output']);expect(result.exitCode).toBe(code);expect(io.opens).toBe(opens);}
});
it('preserves Native codec dictionary error precedence before opening rawvideo files',async()=>{
 for(const [options,code]of [[['-threads','-1','-thread_type','invalid'],222],[['-thread_type','invalid','-threads','-1'],234],[['-threads','-1','-thread_type','invalid','-threads','2'],234],[['-thread_type','invalid','-threads','-1','-thread_type','frame'],222]] as const){const io=fixture(),result=await io.api.exec([...before,'-i','/input','-c:v','rawvideo',...options,'-f','framecrc','/output']);expect(result.exitCode).toBe(code);expect(io.opens).toBe(0);}
});
