import {it,expect} from 'vitest';
import {canConvertPixelFormat,convertVideoFrame,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import {packedRgbFormats} from '../helpers/packed-rgb-cases.js';
for(const format of packedRgbFormats)it(`preserves ${format} channel expansion, padded rows and input ownership`,()=>{
 const red=format==='rgb565le'?0xf800:format==='rgb555le'?0x7c00:0xf00,blue=format==='rgb444le'?15:31;
 const storage=new Uint8Array(11),data=storage.subarray(1);data.set([255,255,0,0,99,99,red&255,red>>8,blue&255,blue>>8]);
 const frame={width:2,height:2,pixelFormat:format,planes:[data],linesizes:[6],pts:{value:17n,timeBase:{num:1n,den:25n}},metadata:{}},before=data.slice();
 const packed=convertVideoFrame(frame,'bgr24',{maxFrameBytes:4096}),maximum=format==='rgb444le'?240:255;
 expect(Array.from(packed.planes[0]!)).toEqual([maximum,maximum,maximum,0,0,0,0,0,maximum,maximum,0,0]);
 const planar=convertVideoFrame(frame,'gbrp',{maxFrameBytes:4096}),rb=format==='rgb444le'?240:248,g=format==='rgb565le'?252:rb;
 expect(planar.planes.map(plane=>Array.from(plane))).toEqual([[g,0,0,0],[rb,0,0,rb],[rb,0,rb,0]]);
 expect(packed.pts).toEqual(frame.pts);expect(packed.pts).not.toBe(frame.pts);expect(data).toEqual(before);packed.planes[0]!.fill(0);expect(data).toEqual(before);
 expect(canConvertPixelFormat(format,'rgba')).toBe(true);expect(canConvertPixelFormat('rgba',format)).toBe(false);
 expect(()=>convertVideoFrame({...frame,planes:[data.subarray(1)]},'rgba',{maxFrameBytes:4096})).toThrow('storage');
 const state=pixelConversionStateBytes(format,'yuv420p',2,2);expect(state).toBeGreaterThan(0);expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:4096,maxStateBytes:state-1})).toThrow('state');
});
