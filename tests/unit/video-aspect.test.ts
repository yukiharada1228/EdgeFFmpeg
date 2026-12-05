import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseVideoDisplayAspect,videoSampleAspect} from '../../packages/avformat/src/video-output/aspect.js';
import {resolveVideoOutputOptions} from '../../packages/avformat/src/video-output/option-order.js';
it('uses Native bounded display ratios before sample geometry and encoder validation',()=>{
 for(const profile of ['darwin-arm64','linux-x64'] as const){
  expect(parseVideoDisplayAspect('1.77777777778',profile)).toEqual({num:16n,den:9n});
  expect(parseVideoDisplayAspect('9'.repeat(10000)+':'+'9'.repeat(10000),profile)).toEqual({num:1n,den:1n});
  expect(parseVideoDisplayAspect('300:1',profile)).toEqual({num:255n,den:1n});
  expect(parseVideoDisplayAspect('4294967297:1',profile)).toEqual({num:1n,den:1n});
  for(const value of ['0:1','1:0','invalid','NaN','4:3 '])expect(()=>parseVideoDisplayAspect(value,profile)).toThrow();
 }
 const display={num:4n,den:3n};expect(videoSampleAspect(display,3,5)).toEqual({num:20n,den:9n});expect(videoSampleAspect(display,0,0,true)).toEqual({num:0n,den:0n});expect(videoSampleAspect(display,0,0)).toEqual({num:0n,den:1n});
 expect(videoSampleAspect({num:255n,den:1n},3,5)).toEqual({num:0n,den:1n});expect(videoSampleAspect({num:255n,den:1n},3,5,true)).toEqual({num:425n,den:1n});
});
it('selects the last matching aspect before evaluating its value',()=>{
 expect(resolveVideoOutputOptions([{name:'-aspect:v',value:'invalid'},{name:'-aspect',value:'4:3'},{name:'-aspect:a',value:'invalid'},{name:'-aspect:v:1',value:'invalid'},{name:'-aspect:m:missing',value:'invalid'}])).toEqual([{name:'-aspect',value:'4:3'}]);
 expect(()=>resolveVideoOutputOptions([{name:'-aspect:v:no',value:'4:3'}])).toThrow('selector');
});
it('rejects invalid image output aspect before virtual file access',async()=>{
 const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
 for(const codec of ['png','qoi','pbm','bmp'])for(const output of [codec,'rawvideo','copy']){let opens=0;const api=new FFmpeg({backend:createMediaBackend({png:{module}}),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','image2pipe','-c:v',codec,'-i','/input','-c:v',output,'-aspect','invalid','-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});

it('rejects invalid rawvideo aspect before input and output access',async()=>{
 for(const codec of ['rawvideo','copy','pbm']){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','rawvideo','-pixel_format','rgb24','-video_size','3x5','-i','/input','-c:v',codec,'-aspect','invalid','-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});
