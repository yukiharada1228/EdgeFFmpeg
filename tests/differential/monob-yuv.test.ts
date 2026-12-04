import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {convertVideoFrame,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
import {monobYuvGroups,monobYuvFrame,monobPatterns} from '../helpers/monob-yuv-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it.each(monobYuvGroups)('matches Native monochrome $source to $target with exact endpoint luma and neutral chroma',({source,target})=>{
 let count=0;for(const [width,height]of [[1,1],[3,5],[9,9],[16,16]])for(const scalar of [false,true])for(const pattern of monobPatterns){
  const frame=monobYuvFrame(source,width!,height!,7,pattern),arithmetic=scalar?'scalar':process.arch==='arm64'?'aarch64':'x86_64',state=pixelConversionStateBytes(source,target,width!,height!,arithmetic),actual=convertVideoFrame(frame,target,{maxFrameBytes:1048576,maxStateBytes:state,arithmetic}),native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',target,'-f','rawvideo','pipe:1'],{input:pngEncoderWire(frame),timeout:5000});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(pngEncoderWire(actual)),`${source} ${target} ${width}x${height} scalar${scalar}`).toEqual(native.stdout);count++;
 }expect(count).toBe(24);
});
