import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it.each(['rgb0','bgr0','0rgb','0bgr','rgb8','bgr8','rgb4_byte','bgr4_byte'])('matches Native padded or systematic input %s into RGB layouts',source=>{
 let comparisons=0;
 for(const [width,height]of [[3,5],[16,16]])for(const target of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp',...(['rgb0','bgr0','0rgb','0bgr'].includes(source)?['gray']:[])])for(const scalar of [false,true]){
  const frame=pngEncoderFrame(source,width!,height!,false,7);if(['rgb8','bgr8','rgb4_byte','bgr4_byte'].includes(source))for(let y=0;y<height!;y++)for(let x=0;x<width!;x++)frame.planes[0]![y*frame.linesizes[0]!+x]=(y*width!+x)&255;
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',target,'-f','rawvideo','pipe:1'],{input:pngEncoderWire(frame),timeout:5000}),actual=convertVideoFrame(frame,target,{maxFrameBytes:1048576,arithmetic:scalar?'scalar':process.arch==='arm64'?'aarch64':'x86_64'});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(pngEncoderWire(actual)),`${source} ${width}x${height} ${target} scalar${scalar}`).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(['rgb0','bgr0','0rgb','0bgr'].includes(source)?32:28);
});
