import {resizeVideoFrame} from '@edge-ffmpeg/swscale';
import {expect,it} from 'vitest';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseVideoOutputPixelFormat} from '../../packages/avformat/src/video-output/pixel-format.js';
it('disables inserted converters while allowing an explicitly declared scaler',()=>{
 expect(()=>compileVideoFilterChain('null').plan('rgb24',3,5,{outputPixelFormat:'gray',disableAutoConvert:true})).toThrow('Automatic video conversion is disabled');
 expect(()=>compileVideoFilterChain('hflip').plan('monow',3,5,{disableAutoConvert:true})).toThrow('Automatic video conversion is disabled');
 const plan=compileVideoFilterChain('scale=7:9,format=gray').plan('rgb24',3,5,{disableAutoConvert:true});try{expect([plan.width,plan.height,plan.pixelFormat]).toEqual([7,9,'gray']);}finally{plan.dispose();}
});
it('binds checkpoint state to the conversion policy while retaining default-policy compatibility',()=>{
 const compiler=compileVideoFilterChain('scale=7:9'),normal=compiler.plan('rgb24',3,5),explicit=compiler.plan('rgb24',3,5,{disableAutoConvert:false}),strict=compiler.plan('rgb24',3,5,{disableAutoConvert:true});try{const limits={maxStateBytes:65536,maxCheckpointBytes:65536};normal.apply({width:3,height:5,pixelFormat:'rgb24',planes:[new Uint8Array(45)],linesizes:[9],pts:null,metadata:{}},{maxFrameBytes:65536,maxStateBytes:65536});const checkpoint=normal.checkpoint(limits);expect(()=>explicit.restore(checkpoint,limits)).not.toThrow();expect(()=>strict.restore(checkpoint,limits)).toThrow();}finally{normal.dispose();explicit.dispose();strict.dispose();}
});
it('parses the bare-plus policy independently of output pixel selection',()=>{
 expect(parseVideoOutputPixelFormat('+')).toEqual({pixelFormat:null,disableAutoConvert:true});expect(parseVideoOutputPixelFormat('+Y8')).toEqual({pixelFormat:'gray',disableAutoConvert:true});expect(parseVideoOutputPixelFormat('rgb24')).toEqual({pixelFormat:'rgb24',disableAutoConvert:false});expect(()=>parseVideoOutputPixelFormat('+invalid')).toThrow();
});
it('refuses unavailable rawvideo conversion before I/O and ignores copy pixel strings',async()=>{
 for(const [options,code,opens]of [[['-c:v','rawvideo','-pix_fmt','+gray'],234,0],[['-c:v','rawvideo','-pix_fmt','+gray','-s','7x9'],1,1],[['-c:v','copy','-pix_fmt','+invalid'],1,1]] as const){let reads=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){reads++;throw Error('Reached input');},async openWrite(){throw Error('Unexpected output');}}}),result=await api.exec(['-f','rawvideo','-pixel_format','rgb24','-video_size','3x5','-i','/input',...options,'-f','framecrc','/output']);expect(result.exitCode).toBe(code);expect(reads).toBe(opens);}
});

it('bounds systematic-palette resize state without modifying caller pixels',()=>{
 const pixels=Uint8Array.from({length:15},(_,i)=>(i*73+17)&255),before=pixels.slice(),frame={width:3,height:5,pixelFormat:'bgr4_byte',planes:[pixels],linesizes:[3],pts:null,metadata:{}};
 expect(()=>resizeVideoFrame(frame,7,9,{outputPixelFormat:'rgb24',maxFrameBytes:1024,maxStateBytes:1})).toThrow('allocation limit');expect(pixels).toEqual(before);
});
