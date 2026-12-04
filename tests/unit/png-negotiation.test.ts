import {it,expect} from 'vitest';
import {convertVideoFrame,canConvertPixelFormat} from '@edge-ffmpeg/swscale';
import {pngEncoderPixelFormat} from '../../packages/avformat/src/png-options.js';
it('selects PNG RGB or alpha storage for declared YUV padded and systematic input',()=>{
 for(const source of ['rgb0','bgr0','0rgb','0bgr','rgb555le','rgb565le','rgb444le','gbrp','yuv420p','yuv422p','yuv444p','nv12','nv21','rgb8','bgr8','rgb4_byte','bgr4_byte'])expect(pngEncoderPixelFormat(source)).toBe('rgb24');expect(pngEncoderPixelFormat('yuva420p')).toBe('rgba');
});
it('ignores unused packed input bytes and synthesizes opaque alpha with padded strides',()=>{
 const frame={width:1,height:2,pixelFormat:'0rgb',planes:[Uint8Array.from([7,12,34,56,99,88,98,76,54])],linesizes:[5],pts:null,metadata:{}};
 const converted=convertVideoFrame(frame,'rgba',{maxFrameBytes:1024});expect(Array.from(converted.planes[0]!)).toEqual([12,34,56,255,98,76,54,255]);expect(converted.planes[0]!.buffer).not.toBe(frame.planes[0]!.buffer);
});
it('preserves destination word carry for high systematic indices alongside supported output quantization',()=>{
 const frame={width:1,height:1,pixelFormat:'rgb4_byte',planes:[Uint8Array.of(255)],linesizes:[1],pts:null,metadata:{}};
 expect(Array.from(convertVideoFrame(frame,'rgb24',{maxFrameBytes:1024}).planes[0]!)).toEqual([225,29,0]);
 expect(canConvertPixelFormat('rgba','rgb4_byte')).toBe(true);expect(canConvertPixelFormat('rgb4_byte','gray')).toBe(true);expect(Array.from(convertVideoFrame(frame,'gray',{maxFrameBytes:1024}).planes[0]!)).toEqual([255]);expect(canConvertPixelFormat('rgb0','yuv420p')).toBe(true);
});
