import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {convertVideoFrame,pixelConversionStateBytes,resizeVideoFrame,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
it('preflights BMP packet padding and header before opening media handles',async()=>{
 let reads=0,writes=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:1048576,maxBufferBytes:64,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){reads++;throw Error('input opened');},async openWrite(){writes++;throw Error('output opened');}}});
 const result=await api.exec(['-f','rawvideo','-pixel_format','rgb24','-video_size','3x1','-i','/input','-c:v','bmp','-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(result.diagnostics.some(d=>d.code==='resource-budget'&&d.message.includes('BMP encoded packet'))).toBe(true);expect(reads).toBe(0);expect(writes).toBe(0);
});
it('reserves encoded BMP packets and synchronization state before source acquisition',async()=>{
 let reads=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:65540,maxBufferBytes:4096,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){reads++;throw Error('input opened');},async openWrite(){throw Error('output opened');}}});
 const result=await api.exec(['-f','rawvideo','-pixel_format','gray','-video_size','1x1','-i','/input','-c:v','bmp','-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(result.diagnostics.some(d=>d.code==='resource-budget')).toBe(true);expect(reads).toBe(0);
});
it('bounds fused chroma axes for YUV to packed RGB before allocating output',()=>{
 const y=Uint8Array.from({length:15},(_,i)=>i*17),u=Uint8Array.from([0,32,64,128,192,255]),v=u.slice().reverse(),frame={width:3,height:5,pixelFormat:'yuv420p',planes:[y,u,v],linesizes:[3,2,2],pts:null,metadata:{}},before=y.slice(),state=pixelConversionStateBytes('yuv420p','rgb565le',3,5);
 expect(state).toBeGreaterThan(0);expect(()=>convertVideoFrame(frame,'rgb565le',{maxFrameBytes:4096,maxStateBytes:state-1})).toThrow('state');expect(y).toEqual(before);const output=convertVideoFrame(frame,'rgb565le',{maxFrameBytes:4096,maxStateBytes:state});expect(output.planes[0]).toHaveLength(30);expect(output.planes[0]!.buffer).not.toBe(y.buffer);
 const resizedState=pixelResizeStateBytes('yuv420p',3,5,7,9,'bgr444be');expect(()=>resizeVideoFrame(frame,7,9,{outputPixelFormat:'bgr444be',maxFrameBytes:4096,maxStateBytes:resizedState-1})).toThrow('state');
});
it('reserves and renders mapped monochrome to packed RGB without a full expanded source',()=>{
 const frame={width:3,height:5,pixelFormat:'monob',planes:[Uint8Array.from([0,255,85,170,240])],linesizes:[1],pts:null,metadata:{colorPrimaries:9}},state=pixelConversionStateBytes('monob','rgb565le',3,5,'scalar',frame.metadata);
 expect(state).toBeGreaterThanOrEqual(32768);expect(()=>convertVideoFrame(frame,'rgb565le',{maxFrameBytes:65536,maxStateBytes:state-1,arithmetic:'scalar'})).toThrow('state');expect(convertVideoFrame(frame,'rgb565le',{maxFrameBytes:65536,maxStateBytes:state,arithmetic:'scalar'}).planes[0]).toHaveLength(30);
});
