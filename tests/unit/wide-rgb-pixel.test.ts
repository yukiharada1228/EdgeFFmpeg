import {it,expect} from 'vitest';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {convertVideoFrame,resizeVideoFrame,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
const frame=(format:string):VideoFrameData=>{const row=format==='rgb48be'?12:16,bytes=Uint8Array.from({length:2*row+2},(_,i)=>i*13&255);return {width:2,height:2,pixelFormat:format,planes:[bytes],linesizes:[row+2],pts:{value:9007199254740993n,timeBase:{num:1n,den:25n}},metadata:{sampleAspectRatio:{num:1n,den:1n},custom:'kept'}};};
it.each(['rgb48be','rgba64be'])('owns tight %s rows and exact clocks without retaining source storage',format=>{
 const source=frame(format),row=source.linesizes[0]!-2,expected=Uint8Array.from([...source.planes[0]!.subarray(0,row),...source.planes[0]!.subarray(row+2)]),output=convertVideoFrame(source,format,{maxFrameBytes:4096,maxStateBytes:0});expect(output.linesizes).toEqual([row]);expect(output.planes[0]).toEqual(expected);expect(output.pts).toEqual(source.pts);expect(output.pts).not.toBe(source.pts);source.planes[0]!.fill(0);expect(output.planes[0]).toEqual(expected);
});
it.each(['rgb48be','rgba64be'])('preserves %s display aspect through resize and does not mutate source metadata',format=>{
 const source=frame(format),output=resizeVideoFrame(source,4,3,{maxFrameBytes:4096});expect(output.metadata).toMatchObject({sampleAspectRatio:{num:3n,den:4n},custom:'kept'});expect(source.metadata.sampleAspectRatio).toEqual({num:1n,den:1n});expect(output.width).toBe(4);expect(output.height).toBe(3);expect(output.pixelFormat).toBe(format);
});
it.each(['rgb48be','rgba64be'])('rejects invalid %s storage state geometry and cancellation before output',format=>{
 const source=frame(format),state=pixelResizeStateBytes(format,2,2,7,9,'rgba','scalar');expect(state).toBeGreaterThan(0);expect(()=>pixelResizeStateBytes(format,2147483647,2147483647,7,9,'rgba')).toThrow();expect(()=>resizeVideoFrame(source,7,9,{maxFrameBytes:4096,maxStateBytes:state-1,arithmetic:'scalar',outputPixelFormat:'rgba'})).toThrow('state');expect(()=>convertVideoFrame(source,'gray',{maxFrameBytes:source.planes[0]!.length-1})).toThrow('storage');expect(()=>convertVideoFrame({...source,linesizes:[1]},'gray',{maxFrameBytes:4096})).toThrow('storage');expect(()=>convertVideoFrame({...source,planes:[new Uint8Array(1)]},'gray',{maxFrameBytes:4096})).toThrow('storage');const controller=new AbortController();controller.abort(Error('wide RGB stop'));expect(()=>convertVideoFrame(source,'rgba',{maxFrameBytes:4096,signal:controller.signal})).toThrow('wide RGB stop');
});
