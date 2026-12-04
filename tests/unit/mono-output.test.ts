import {it,expect} from 'vitest';
import {convertVideoFrame,resizeVideoFrame,canConvertPixelFormat,pixelConversionStateBytes,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
it('matches the Native ordered mono dither matrix including nonvisible byte tails and polarity',()=>{
 const frame={width:3,height:8,pixelFormat:'gray',planes:[new Uint8Array(24).fill(128)],linesizes:[3],pts:null,metadata:{}};const black=convertVideoFrame(frame,'monob',{maxFrameBytes:4096}),white=convertVideoFrame(frame,'monow',{maxFrameBytes:4096});expect([...black.planes[0]!]).toEqual([0xaa,0x55,0xaa,0x55,0xab,0x55,0xaa,0x55]);expect([...white.planes[0]!]).toEqual([...black.planes[0]!].map(x=>x^255));
});
it('preserves complete packed identity bytes with owned planes and exact clocks',()=>{
 for(const format of ['monow','monob']){const frame=pngEncoderFrame(format,9,9,false,7),wire=pngEncoderWire(frame),converted=convertVideoFrame(frame,format,{maxFrameBytes:4096,maxStateBytes:0}),resized=resizeVideoFrame(frame,9,9,{outputPixelFormat:format,maxFrameBytes:4096,maxStateBytes:0});frame.planes[0]!.fill(0);expect(pngEncoderWire(converted)).toEqual(wire);expect(pngEncoderWire(resized)).toEqual(wire);expect(converted.pts).toEqual({value:9007199254740993n,timeBase:{num:1001n,den:30000n}});expect(converted.pts).not.toBe(frame.pts);}
});
it('uses canonical tight source rows for legacy YUV mono tails independently of input padding',()=>{
 const padded=pngEncoderFrame('yuv420p',3,8,false,7),first=convertVideoFrame(padded,'monob',{maxFrameBytes:4096});for(let i=0;i<padded.planes.length;i++){const width=i===0?3:2,height=i===0?8:4;for(let y=0;y<height;y++)padded.planes[i]!.fill(0,y*padded.linesizes[i]!+width,(y+1)*padded.linesizes[i]!);}expect(pngEncoderWire(convertVideoFrame(padded,'monob',{maxFrameBytes:4096}))).toEqual(pngEncoderWire(first));
});
it('preflights mono output frame state storage abort and unsupported source formats',()=>{
 const frame=pngEncoderFrame('nv12',9,9,false,7),state=pixelConversionStateBytes('nv12','monow',9,9);expect(state).toBeGreaterThan(0);expect(canConvertPixelFormat('gray','monow')).toBe(true);expect(canConvertPixelFormat('pal8','monow')).toBe(false);expect(()=>convertVideoFrame(frame,'monow',{maxFrameBytes:1})).toThrow();expect(()=>convertVideoFrame(frame,'monow',{maxFrameBytes:4096,maxStateBytes:state-1})).toThrow('state');expect(pixelResizeStateBytes('gray',9,9,3,5,'monob')).toBeGreaterThan(0);const controller=new AbortController();controller.abort(new Error('mono stop'));expect(()=>convertVideoFrame(frame,'monow',{maxFrameBytes:4096,signal:controller.signal})).toThrow('mono stop');frame.linesizes[0]=1;expect(()=>convertVideoFrame(frame,'monow',{maxFrameBytes:4096})).toThrow('storage');
});
