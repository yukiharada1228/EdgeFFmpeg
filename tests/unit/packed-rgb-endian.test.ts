import {it,expect} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {convertVideoFrame,pixelConversionStateBytes,resizeVideoFrame,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
const limits={maxFrameBytes:1048576,maxStateBytes:1048576};
it('exchanges all 65536 packed words in either direction while preserving unused bits and ownership',()=>{
 for(const base of ['rgb555','rgb565','rgb444']){
  const bytes=Uint8Array.from({length:131072},(_,i)=>i%2?i>>>9:(i>>>1)&255),frame:VideoFrameData={width:256,height:256,pixelFormat:base+'le',planes:[bytes],linesizes:[512],pts:null,metadata:{}};
  expect(pixelLayout(base+'be',256,256).bytes).toBe(bytes.length);expect(pixelConversionStateBytes(base+'le',base+'be',256,256)).toBe(0);
  const be=convertVideoFrame(frame,base+'be',{...limits,maxStateBytes:0}),back=convertVideoFrame(be,base+'le',{...limits,maxStateBytes:0});expect(back.planes[0]).toEqual(bytes);expect(be.planes[0]).not.toBe(bytes);for(let i=0;i<bytes.length;i+=2){if(be.planes[0]![i]!==bytes[i+1]||be.planes[0]![i+1]!==bytes[i])throw Error('Incorrect endian exchange');}
  back.planes[0]![0]=255;expect(bytes[0]).toBe(0);
 }
});
it('exchanges padded rows without carrying padding and polls cancellation before touching source bytes',()=>{
 const bytes=Uint8Array.from([255,255,0,128,99,99,17,240,52,18,88,88]),frame:VideoFrameData={width:2,height:2,pixelFormat:'rgb555be',planes:[bytes],linesizes:[6],pts:null,metadata:{}};
 expect(convertVideoFrame(frame,'rgb555le',limits).planes[0]).toEqual(Uint8Array.from([255,255,128,0,240,17,18,52]));
 const abort=new AbortController();abort.abort();let touched=false;expect(()=>convertVideoFrame({...frame,get planes():Uint8Array[]{touched=true;throw Error('source touched');}},'rgb555le',{...limits,signal:abort.signal})).toThrow();expect(touched).toBe(false);
});
it('bounds big-endian packed scaling state and preserves owned identity storage',()=>{
 const bytes=Uint8Array.from({length:30},(_,i)=>(i*73+17)&255),frame:VideoFrameData={width:3,height:5,pixelFormat:'rgb444be',planes:[bytes],linesizes:[6],pts:null,metadata:{}},state=pixelResizeStateBytes('rgb444be',3,5,7,9,'rgb565be');
 expect(state).toBeGreaterThan(0);expect(()=>resizeVideoFrame(frame,7,9,{...limits,outputPixelFormat:'rgb565be',maxStateBytes:state-1})).toThrow('state');expect(bytes).toEqual(Uint8Array.from({length:30},(_,i)=>(i*73+17)&255));
 const result=resizeVideoFrame(frame,3,5,{...limits,maxStateBytes:0});expect(result.planes[0]).toEqual(bytes);expect(result.planes[0]).not.toBe(bytes);
});
