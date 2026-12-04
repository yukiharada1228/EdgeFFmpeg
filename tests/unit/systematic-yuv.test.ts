import {it,expect} from 'vitest';
import {convertVideoFrame,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import {systematicYuvFrame} from '../helpers/systematic-yuv-cases.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
it('uses unclipped systematic colors for YUV tables and keeps opaque alpha independently of RGB word carry',()=>{
 const frame={width:2,height:2,pixelFormat:'rgb4_byte',planes:[Uint8Array.from([255,255,7,255,255])],linesizes:[3],pts:{value:9007199254740993n,timeBase:{num:1n,den:25n}},metadata:{}};
 const converted=convertVideoFrame(frame,'yuva420p',{maxFrameBytes:65536,maxStateBytes:65536});
 expect(Array.from(pngEncoderWire(converted))).toEqual([255,255,255,255,0,255,255,255,255,255]);expect(converted.pts).toEqual(frame.pts);expect(converted.pts).not.toBe(frame.pts);expect(converted.planes[0]!.buffer).not.toBe(frame.planes[0]!.buffer);
});
it('bounds systematic chroma state separately from input and output frames',()=>{
 const frame=systematicYuvFrame('rgb8',16,16,7),state=pixelConversionStateBytes('rgb8','yuv420p',16,16);
 expect(state).toBeGreaterThan(0);expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536,maxStateBytes:state-1})).toThrow('state');expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:100,maxStateBytes:state})).toThrow('frame');expect(pngEncoderWire(convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536,maxStateBytes:state})).length).toBe(384);
});
it('checks cancellation and input storage before systematic palette expansion',()=>{
 const frame=systematicYuvFrame('bgr4_byte',3,5),controller=new AbortController(),reason=new Error('stop palette');controller.abort(reason);expect(()=>convertVideoFrame(frame,'gray',{maxFrameBytes:65536,signal:controller.signal})).toThrow(reason);
 frame.linesizes[0]=1;expect(()=>convertVideoFrame(frame,'gray',{maxFrameBytes:65536})).toThrow('stride');
});
