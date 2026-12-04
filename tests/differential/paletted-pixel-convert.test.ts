import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import {encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {bmpColorTargets,palettedColorFrame} from '../helpers/bmp-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();
for(const scalar of [false,true])it(`matches Native palette colors, alpha and pre-filter quantization (${scalar?'scalar':'default'})`,()=>{
 let comparisons=0;
 for(const width of [1,2,3,8,17,32])for(const height of [1,3])for(const target of bmpColorTargets){
  const frame=palettedColorFrame(width,height),converted=convertVideoFrame(frame,target,{maxFrameBytes:65536,arithmetic:scalar?'scalar':arithmetic}),actual=encodeRawVideo(converted,{num:25n,den:1n},{maxFrameBytes:65536}).data;
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format','pal8','-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-pix_fmt',target,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:Buffer.concat(frame.planes),timeout:5000});
  const label=JSON.stringify({width,height,target,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(168);
},30000);
for(const scalar of [false,true])it(`matches Native full index ramps and deterministic random palettes (${scalar?'scalar':'default'})`,()=>{
 let comparisons=0;
 for(const seed of [0,37,65535])for(const target of bmpColorTargets){
  const frame=palettedColorFrame(257,31,seed),converted=convertVideoFrame(frame,target,{maxFrameBytes:65536,arithmetic:scalar?'scalar':arithmetic}),actual=encodeRawVideo(converted,{num:25n,den:1n},{maxFrameBytes:65536}).data;
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format','pal8','-video_size','257x31','-i','pipe:0','-frames:v','1','-pix_fmt',target,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:Buffer.concat(frame.planes),timeout:5000});
  const label=JSON.stringify({seed,target,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(42);
},30000);
