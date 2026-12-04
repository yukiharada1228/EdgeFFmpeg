import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary='.build/reference/ffmpeg';
it.each(['gray','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'])('matches Native visible monochrome bit expansion to %s',target=>{
 let count=0;
 for(const [width,height]of [[1,1],[3,5],[9,9]])for(const scalar of [false,true]){
  const frame=pngEncoderFrame('monob',width!,height!,false,7),native=spawnSync(binary,['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format','monob','-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',target,'-f','rawvideo','pipe:1'],{input:pngEncoderWire(frame),timeout:5000}),actual=convertVideoFrame(frame,target,{maxFrameBytes:1048576,arithmetic:scalar?'scalar':process.arch==='arm64'?'aarch64':'x86_64'});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(pngEncoderWire(actual))).toEqual(native.stdout);count++;
 }
 expect(count).toBe(6);
});
