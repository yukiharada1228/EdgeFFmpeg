import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import {encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {packedRgbFormats,packedRgbFrame} from '../helpers/packed-rgb-endian-input-cases.js';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();
for(const format of packedRgbFormats)for(const scalar of [false,true]){
 it(`matches Native ${format} input conversion across odd and even widths (${scalar?'scalar':'default'})`,()=>{
  let comparisons=0;
  for(const width of [1,2,3,8,17,32,257])for(const height of [1,3])for(const target of bmpColorTargets){
   const frame=packedRgbFrame(format,width,height),output=convertVideoFrame(frame,target,{maxFrameBytes:65536,arithmetic:scalar?'scalar':arithmetic}),actual=encodeRawVideo(output,{num:25n,den:1n},{maxFrameBytes:65536}).data;
   const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-pix_fmt',target,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:frame.planes[0]!,timeout:5000});
   const label=JSON.stringify({format,width,height,target,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);comparisons++;
  }
  expect(comparisons).toBe(196);
 },30000);
 it(`matches Native ${format} conversion for all 65536 input words (${scalar?'scalar':'default'})`,()=>{
  const frame=packedRgbFrame(format,256,256,true);let comparisons=0;
  for(const target of bmpColorTargets){
   const output=convertVideoFrame(frame,target,{maxFrameBytes:1048576,arithmetic:scalar?'scalar':arithmetic}),actual=encodeRawVideo(output,{num:25n,den:1n},{maxFrameBytes:1048576}).data;
   const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',format,'-video_size','256x256','-i','pipe:0','-frames:v','1','-pix_fmt',target,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:frame.planes[0]!,timeout:5000});
   const label=JSON.stringify({format,target,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);comparisons++;
  }
  expect(comparisons).toBe(14);
 },30000);
}
