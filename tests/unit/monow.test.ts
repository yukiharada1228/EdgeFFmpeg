import {it,expect} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {convertVideoFrame,canConvertPixelFormat,pixelConversionStateBytes} from '@edge-ffmpeg/swscale';
import {monowFrame} from '../helpers/monow-cases.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
it('models white-zero monochrome wire storage and preserves exact raw bytes and clocks',()=>{
 expect(pixelLayout('monow',9,9)).toMatchObject({bytes:18,planes:[{rowBytes:2,bytes:18}]});
 const data=Uint8Array.from({length:18},(_,i)=>i*13),original=data.slice(),packet={streamIndex:0,data,pts:9007199254740993n,dts:9007199254740993n,duration:1n,timeBase:{num:1n,den:25n},flags:1};
 const decoded=decodeRawVideo(packet,{width:9,height:9,pixelFormat:'monow'},{maxFrameBytes:1024});data.fill(0);const result=encodeRawVideo(decoded,{num:25n,den:1n},{maxFrameBytes:1024});expect(result.data).toEqual(original);expect(result.pts).toBe(9007199254740993n);expect(decoded.pts?.timeBase).toEqual({num:1n,den:25n});
});
it('inverts visible bits into RGB and preserves monochrome endpoint luma with neutral chroma',()=>{
 const frame={width:3,height:1,pixelFormat:'monow',planes:[Uint8Array.of(0xa0)],linesizes:[1],pts:null,metadata:{}};
 expect(Array.from(pngEncoderWire(convertVideoFrame(frame,'gray',{maxFrameBytes:1024})))).toEqual([0,255,0]);expect(Array.from(pngEncoderWire(convertVideoFrame(frame,'rgba',{maxFrameBytes:1024})))).toEqual([0,0,0,255,255,255,255,255,0,0,0,255]);
 expect(Array.from(pngEncoderWire(convertVideoFrame(frame,'yuva420p',{maxFrameBytes:1024,maxStateBytes:0})))).toEqual([0,255,0,128,128,128,128,255,255,255]);expect(pixelConversionStateBytes('monow','yuv420p',3,1,'aarch64',frame.metadata)).toBe(0);expect(canConvertPixelFormat('gray','monow')).toBe(true);
});
it('ignores nonvisible white-zero tail bits and padded rows while owning output',()=>{
 const frame=monowFrame('monow',9,9,7),expected=pngEncoderWire(convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536}));
 for(let y=0;y<9;y++){const at=y*frame.linesizes[0]!;frame.planes[0]![at+1]=frame.planes[0]![at+1]!^127;frame.planes[0]!.fill(0xff,at+2,at+frame.linesizes[0]!);}
 const output=convertVideoFrame(frame,'yuv420p',{maxFrameBytes:65536});expect(pngEncoderWire(output)).toEqual(expected);expect(output.planes[0]!.buffer).not.toBe(frame.planes[0]!.buffer);expect(output.pts).toEqual(frame.pts);expect(output.pts).not.toBe(frame.pts);
});
it('rejects white-zero monochrome budgets malformed storage and cancellation before allocation',()=>{
 const frame=monowFrame('monow',9,9),controller=new AbortController(),reason=new Error('stop monow');controller.abort(reason);expect(()=>convertVideoFrame(frame,'gray',{maxFrameBytes:65536,signal:controller.signal})).toThrow(reason);expect(()=>convertVideoFrame(frame,'yuv420p',{maxFrameBytes:20})).toThrow('frame');frame.linesizes[0]=1;expect(()=>convertVideoFrame(frame,'gray',{maxFrameBytes:65536})).toThrow('stride');
});
