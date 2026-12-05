import {it,expect} from 'vitest';
import {convertVideoFrame,pixelConversionStateBytes,resizeVideoFrame,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
const limits={maxFrameBytes:65536,maxStateBytes:65536};
it('preserves packed RGB unused bits through same-format conversion and identity resizing',()=>{
 const bytes=Uint8Array.from([255,255,0,128,17,240]),frame:VideoFrameData={width:3,height:1,pixelFormat:'rgb555le',planes:[bytes],linesizes:[6],pts:null,metadata:{}};
 expect(()=>pixelResizeStateBytes('rgb555le',0,1,0,1)).toThrow();expect(pixelConversionStateBytes('rgb555le','rgb555le',3,1)).toBe(0);expect(pixelResizeStateBytes('rgb555le',3,1,3,1)).toBe(0);
 const copied=convertVideoFrame(frame,'rgb555le',{...limits,maxStateBytes:0}),resized=resizeVideoFrame(frame,3,1,{...limits,maxStateBytes:0});expect(copied.planes[0]).toEqual(bytes);expect(resized.planes[0]).toEqual(bytes);copied.planes[0]![0]=0;expect(bytes[0]).toBe(255);expect(resized.planes[0]![0]).toBe(255);
});
it('bounds unscaled packed RGB chroma filtering before output allocation and preserves caller bytes on refusal',()=>{
 const bytes=Uint8Array.from({length:45},(_,i)=>(i*37+29)&255),snapshot=bytes.slice(),frame:VideoFrameData={width:3,height:5,pixelFormat:'rgb24',planes:[bytes],linesizes:[9],pts:null,metadata:{}},state=pixelConversionStateBytes('rgb24','rgb565le',3,5);expect(state).toBeGreaterThan(0);expect(()=>convertVideoFrame(frame,'rgb565le',{...limits,maxStateBytes:state-1})).toThrow('state');expect(bytes).toEqual(snapshot);expect(convertVideoFrame(frame,'rgb565le',{...limits,maxStateBytes:state}).planes[0]).toHaveLength(30);
});
it('rejects fused packed-RGB to palette resizing before touching source planes',()=>{
 const frame={width:3,height:5,pixelFormat:'rgb565le',get planes():Uint8Array[]{throw Error('must not inspect planes');},linesizes:[6],pts:null,metadata:{}};expect(()=>resizeVideoFrame(frame,7,9,{...limits,outputPixelFormat:'pal8'})).toThrow('Unsupported resize pixel format');
});
