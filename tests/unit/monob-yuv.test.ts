import {it,expect} from 'vitest';
import {convertVideoFrame,pixelConversionStateBytes,canConvertPixelFormat} from '@edge-ffmpeg/swscale';
import {monobYuvFrame} from '../helpers/monob-yuv-cases.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
it('preserves Native monochrome endpoint luma rather than applying gray range conversion',()=>{
 const frame={width:3,height:1,pixelFormat:'monob',planes:[Uint8Array.of(0xa0)],linesizes:[1],pts:{value:9007199254740993n,timeBase:{num:1n,den:25n}},metadata:{}};
 const result=convertVideoFrame(frame,'yuva420p',{maxFrameBytes:1024,maxStateBytes:0});expect(Array.from(pngEncoderWire(result))).toEqual([255,0,255,128,128,128,128,255,255,255]);expect(result.pts).toEqual(frame.pts);expect(result.pts).not.toBe(frame.pts);expect(result.planes[0]!.buffer).not.toBe(frame.planes[0]!.buffer);expect(pixelConversionStateBytes('monob','yuva420p',3,1,'aarch64',frame.metadata)).toBe(0);
});
it('ignores unused monochrome tail bits and padded row storage for every YUV layout',()=>{
 for(const target of ['yuv444p','yuv422p','yuv420p','yuva420p','nv12','nv21']){
  const frame=monobYuvFrame('monob',9,9,7),expected=pngEncoderWire(convertVideoFrame(frame,target,{maxFrameBytes:65536}));
  for(let y=0;y<9;y++){frame.planes[0]![y*frame.linesizes[0]!+1]=frame.planes[0]![y*frame.linesizes[0]!+1]!^127;frame.planes[0]!.fill(0xff,y*frame.linesizes[0]!+2,(y+1)*frame.linesizes[0]!);}
  expect(pngEncoderWire(convertVideoFrame(frame,target,{maxFrameBytes:65536}))).toEqual(expected);expect(canConvertPixelFormat('gray','monob')).toBe(true);
 }
});
it('enforces monochrome frame storage budgets and cancellation before output allocation',()=>{
 const frame=monobYuvFrame('monob',9,9),controller=new AbortController(),reason=new Error('stop mono YUV');controller.abort(reason);expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536,signal:controller.signal})).toThrow(reason);expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:20})).toThrow('frame');frame.linesizes[0]=1;expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536})).toThrow('stride');
});
