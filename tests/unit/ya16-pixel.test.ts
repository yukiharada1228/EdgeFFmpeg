import {it,expect} from 'vitest';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {convertVideoFrame,resizeVideoFrame,pixelResizeStateBytes} from '@edge-ffmpeg/swscale';
const frame=():VideoFrameData=>({width:2,height:2,pixelFormat:'ya16be',planes:[Uint8Array.of(0,1,127,128,255,254,255,255,99,99,127,128,0,1,255,255,255,254)],linesizes:[10],pts:{value:9007199254740993n,timeBase:{num:1n,den:25n}},metadata:{sampleAspectRatio:{num:1n,den:1n},custom:'kept'}});
it('owns tight ya16 output from padded source rows and preserves exact timestamps',()=>{
 const source=frame(),output=convertVideoFrame(source,'ya16be',{maxFrameBytes:4096,maxStateBytes:0});expect(output.linesizes).toEqual([8]);expect(output.planes[0]).toEqual(Uint8Array.of(0,1,127,128,255,254,255,255,127,128,0,1,255,255,255,254));expect(output.pts).toEqual(source.pts);expect(output.pts).not.toBe(source.pts);source.planes[0]!.fill(0);expect(output.planes[0]).toEqual(Uint8Array.of(0,1,127,128,255,254,255,255,127,128,0,1,255,255,255,254));
});
it('preserves ya16 display aspect through resize without mutating source metadata',()=>{
 const source=frame(),output=resizeVideoFrame(source,4,3,{maxFrameBytes:4096,outputPixelFormat:'rgba'});expect(output.metadata).toMatchObject({sampleAspectRatio:{num:3n,den:4n},custom:'kept'});expect(source.metadata.sampleAspectRatio).toEqual({num:1n,den:1n});expect(output.planes).toHaveLength(1);expect(output.linesizes).toEqual([16]);
});
it('rejects ya16 storage state budgets and cancellation before producing output',()=>{
 const source=frame(),state=pixelResizeStateBytes('ya16be',2,2,7,9,'rgba','scalar');expect(state).toBeGreaterThan(0);expect(()=>pixelResizeStateBytes('ya16be',2147483647,2147483647,7,9,'rgba')).toThrow();expect(()=>resizeVideoFrame(source,7,9,{maxFrameBytes:4096,maxStateBytes:state-1,arithmetic:'scalar',outputPixelFormat:'rgba'})).toThrow('state');expect(()=>convertVideoFrame(source,'gray',{maxFrameBytes:17})).toThrow('storage');expect(()=>convertVideoFrame({...source,linesizes:[7]},'gray',{maxFrameBytes:4096})).toThrow('storage');expect(()=>convertVideoFrame({...source,planes:[new Uint8Array(17)]},'gray',{maxFrameBytes:4096})).toThrow('storage');const controller=new AbortController();controller.abort(Error('ya16 stop'));expect(()=>convertVideoFrame(source,'rgba',{maxFrameBytes:4096,signal:controller.signal})).toThrow('ya16 stop');
});
