import {it,expect} from 'vitest';
import {convertVideoFrame,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import {paddedYuvFrame} from '../helpers/padded-yuv-cases.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
it('ignores all unused byte values in each padded RGB packing for YUV and opaque alpha',()=>{
 for(const source of ['rgb0','bgr0','0rgb','0bgr']){
  const frame=paddedYuvFrame(source,16,16,7),reference=pngEncoderWire(convertVideoFrame(frame,'yuva420p',{maxFrameBytes:65536,maxStateBytes:65536})),offset=source.startsWith('0')?0:3;
  for(let y=0;y<16;y++)for(let x=0;x<16;x++)frame.planes[0]![y*frame.linesizes[0]!+x*4+offset]=(y*16+x)&255;
  const converted=convertVideoFrame(frame,'yuva420p',{maxFrameBytes:65536,maxStateBytes:65536});expect(pngEncoderWire(converted)).toEqual(reference);expect(Array.from(converted.planes[3]!)).toEqual(new Array(256).fill(255));expect(converted.pts).toEqual(frame.pts);expect(converted.pts).not.toBe(frame.pts);expect(converted.planes[0]!.buffer).not.toBe(frame.planes[0]!.buffer);
 }
});
it('bounds padded RGB chroma state and checks cancellation before allocation',()=>{
 const frame=paddedYuvFrame('bgr0',16,16,7),state=pixelConversionStateBytes('bgr0','yuv420p',16,16);expect(state).toBeGreaterThan(0);
 expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536,maxStateBytes:state-1})).toThrow('state');expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:1,maxStateBytes:state})).toThrow('frame');
 const controller=new AbortController(),reason=new Error('stop padded YUV');controller.abort(reason);expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536,signal:controller.signal})).toThrow(reason);
});
