import {it,expect} from 'vitest';
import {canConvertPixelFormat,convertVideoFrame,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
const palette=()=>{const bytes=new Uint8Array(1024);bytes.set([10,20,30,40],4);bytes.set([50,60,70,80],8);return bytes;};
const frame=():VideoFrameData=>({width:2,height:2,pixelFormat:'pal8',planes:[new Uint8Array([1,2,99,2,1]),palette()],linesizes:[3,1024],pts:{value:17n,timeBase:{num:1n,den:25n}},metadata:{custom:'kept'}});
it('expands indexed colors with padded rows, alpha and independent output storage',()=>{
 const input=frame(),before=input.planes.map(plane=>plane.slice()),result=convertVideoFrame(input,'rgba',{maxFrameBytes:4096});
 expect(Array.from(result.planes[0]!)).toEqual([30,20,10,40,70,60,50,80,70,60,50,80,30,20,10,40]);
 expect(result.pts).toEqual(input.pts);expect(result.pts).not.toBe(input.pts);expect(result.metadata.custom).toBe('kept');
 expect(input.planes).toEqual(before);result.planes[0]![0]=0;expect(input.planes).toEqual(before);
});
it('preflights palette storage and chroma state without quantizing an output palette',()=>{
 expect(canConvertPixelFormat('pal8','rgba')).toBe(true);expect(canConvertPixelFormat('rgba','pal8')).toBe(false);
 const input=frame();
 expect(()=>convertVideoFrame({...input,planes:[input.planes[0]!,new Uint8Array(1023)]},'rgba',{maxFrameBytes:4096})).toThrow('storage');
 expect(()=>convertVideoFrame(input,'rgba',{maxFrameBytes:1028})).toThrow('aggregate');
 const bytes=pixelConversionStateBytes('pal8','yuv420p',2,2);
 expect(bytes).toBeGreaterThan(0);
 expect(()=>convertVideoFrame(input,'yuv420p',{maxFrameBytes:4096,maxStateBytes:bytes-1})).toThrow('state');
 expect(convertVideoFrame(input,'yuv420p',{maxFrameBytes:4096,maxStateBytes:bytes}).planes).toHaveLength(3);
 const controller=new AbortController();controller.abort(new Error('cancelled palette conversion'));
 expect(()=>convertVideoFrame(input,'rgba',{maxFrameBytes:4096,signal:controller.signal})).toThrow('cancelled palette conversion');
});
