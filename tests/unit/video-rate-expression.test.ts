import {it,expect} from 'vitest';
import {parseVideoFrameRate} from '@edge-ffmpeg/avutil';
import {planComplexVideo} from '../../packages/avformat/src/complex-video-plan.js';
import {planMultiVideo} from '../../packages/avformat/src/multi-video-plan.js';
import {planTimedVideoCommand} from '../../packages/avformat/src/actor-video/command-plan.js';
import {parseVideoOutputOptions} from '../../packages/avformat/src/video-output/output-options.js';
const expression='bitand(1e99,31)+1',budget={maxResidentBytes:1048576,maxBufferBytes:4096,maxPendingPackets:32,maxCpuTimeMs:1000};
const argv=(rateOption:string)=>['-f','rawvideo','-pixel_format','gray','-video_size','3x3',rateOption,expression,'-i','/input','-filter_complex','[0:v]null[x]','-map','[x]','-frames:v','2','-c:v','rawvideo','-bitexact','-f','framecrc','/output'];
it('keeps fresh video-rate expression state across calls and the INT_MAX retry',()=>{
 const text='if(eq(ld(0),0),st(0,1e-7),1)';
 for(let i=0;i<3;i++)expect(parseVideoFrameRate(text)).toEqual({num:1n,den:10000000n});
});
it('bounds video-rate expression parsing and evaluation without Native execution',()=>{
 for(const text of ['1\0+2','1'.repeat(129),'while(1,1)'])expect(()=>parseVideoFrameRate(text)).toThrow();
 expect(()=>parseVideoFrameRate('25','invalid' as 'linux-x64')).toThrow(/profile/);
});
it('propagates explicit reference profiles through graph input forced and output rate planning',()=>{
 for(const profile of ['darwin-arm64','linux-x64'] as const){
  const rate={num:profile==='darwin-arm64'?32n:1n,den:1n};
  expect(parseVideoFrameRate(expression,profile)).toEqual(rate);
  expect(planComplexVideo(argv('-framerate'),budget,'aarch64',profile).parameters.frameRate).toEqual(rate);
  for(const option of ['-framerate','-r']){
   expect(planMultiVideo(argv(option),budget,'aarch64',profile).sources[0]!.parameters.frameRate).toEqual(rate);
   expect(planTimedVideoCommand(argv(option),budget,'aarch64',profile).sources[0]!.parameters.frameRate).toEqual(rate);
  }
  expect(parseVideoOutputOptions([{name:'-r',value:expression}],'framecrc',{numericProfile:profile}).outputFrameRate).toEqual(rate);
  expect(parseVideoOutputOptions([{name:'-fpsmax',value:expression}],'framecrc',{numericProfile:profile}).outputMaxFrameRate).toEqual(rate);
 }
});
