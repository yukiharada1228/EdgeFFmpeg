import {it,expect} from 'vitest';
import {resizeVideoFrame,pixelResizeStateBytes,canResizePixelFormat} from '@edge-ffmpeg/swscale';
import {monowFrame} from '../helpers/monow-cases.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
it('resizes packed monochrome endpoints to gray RGB YUV neutral chroma and opaque alpha',()=>{
 for(const source of ['monow','monob'])for(const pattern of ['white','black']){const frame=monowFrame(source,3,5,7),expected=pattern==='white'?255:0;for(let y=0;y<5;y++)frame.planes[0]![y*frame.linesizes[0]!]=source==='monow'?255-expected:expected;
  for(const target of ['gray','rgb24','rgba','yuv444p','yuva420p']){const out=resizeVideoFrame(frame,9,9,{outputPixelFormat:target,maxFrameBytes:65536});if(target==='gray'||target==='yuv444p'||target==='yuva420p')expect([...out.planes[0]!].every(x=>x===expected)).toBe(true);if(target==='rgba')for(let i=0;i<out.planes[0]!.length;i+=4)expect([...out.planes[0]!.subarray(i,i+4)]).toEqual([expected,expected,expected,255]);if(target.includes('yuv')){expect([...out.planes[1]!].every(x=>x===128)).toBe(true);expect([...out.planes[2]!].every(x=>x===128)).toBe(true);}}
 }
});
it('ignores packed tail bits and row padding while owning resized planes clocks and metadata',()=>{
 const frame=monowFrame('monow',9,9,7),first=resizeVideoFrame(frame,3,5,{outputPixelFormat:'rgb24',maxFrameBytes:65536}),copy=pngEncoderWire(first).slice();for(let y=0;y<9;y++){frame.planes[0]![y*frame.linesizes[0]!+1]=frame.planes[0]![y*frame.linesizes[0]!+1]!^127;frame.planes[0]!.fill(0,y*frame.linesizes[0]!+2,(y+1)*frame.linesizes[0]!);}expect(pngEncoderWire(resizeVideoFrame(frame,3,5,{outputPixelFormat:'rgb24',maxFrameBytes:65536}))).toEqual(copy);frame.planes[0]!.fill(0);frame.metadata.tag='changed';expect(first.metadata).toEqual({});(frame.pts!.timeBase as {num:bigint}).num=1n;expect(pngEncoderWire(first)).toEqual(copy);expect(first.pts).toEqual({value:9007199254740993n,timeBase:{num:1001n,den:30000n}});
});
it('preflights monochrome resize frames states storage cancellation and packed output support',()=>{
 const frame=monowFrame('monow',9,9,7),state=pixelResizeStateBytes('monow',9,9,3,5,'rgb24','aarch64',frame.metadata);expect(state).toBeGreaterThan(0);expect(canResizePixelFormat('monow','rgb24')).toBe(true);expect(canResizePixelFormat('monow','monow')).toBe(true);expect(()=>resizeVideoFrame(frame,3,5,{outputPixelFormat:'rgb24',maxFrameBytes:1})).toThrow();expect(()=>resizeVideoFrame(frame,3,5,{outputPixelFormat:'rgb24',maxFrameBytes:65536,maxStateBytes:state-1})).toThrow('state');const controller=new AbortController();controller.abort(new Error('stop resize'));expect(()=>resizeVideoFrame(frame,3,5,{outputPixelFormat:'rgb24',maxFrameBytes:65536,signal:controller.signal})).toThrow('stop resize');frame.linesizes[0]=1;expect(()=>resizeVideoFrame(frame,3,5,{outputPixelFormat:'rgb24',maxFrameBytes:65536})).toThrow('storage');
});
