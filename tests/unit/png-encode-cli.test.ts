import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngEncoderOption,pngSampleAspect,resolvePngEncoderOptions} from '../../packages/avformat/src/png-options.js';
import type {PngCommandEncoderOptions} from '../../packages/avformat/src/png-options.js';
import {convertVideoFrame,canConvertPixelFormat} from '@edge-ffmpeg/swscale';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
it('resolves PNG prediction names stream scopes flags and display aspect in option order',()=>{
 const state:PngCommandEncoderOptions={};for(const [index,name]of ['none','sub','up','avg','paeth','mixed'].entries()){expect(pngEncoderOption({name:'-pred:v:0',value:name},state)).toBe(true);expect(state.prediction).toBe(index);}
 for(const value of ['+ildct','-ildct','ildct+bitexact','bitexact']){pngEncoderOption({name:'-flags:v',value},state);expect(state.interlace).toBe(value==='-ildct'||value==='bitexact'?false:true);}
 pngEncoderOption({name:'-aspect',value:'4:3'},state);expect(pngSampleAspect(state,3,5)).toEqual({num:20n,den:9n});expect(pngSampleAspect(state,0,0)).toEqual({num:0n,den:0n});
 for(const option of [{name:'-pred:v:1',value:'none'},{name:'-pred',value:'6'},{name:'-dpi',value:'65537'},{name:'-flags',value:'+unknown'},{name:'-aspect',value:'0:1'}])expect(()=>pngEncoderOption(option,{})).toThrow();
});
it('rejects missing PNG module invalid scope and insufficient resident budget before I/O',async()=>{
 for(const [configuration,after,maxResidentBytes]of [[false,[],33554432],[true,['-pred:v:1','none'],33554432],[true,[],4194304]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(configuration?{png:{module}}:{}),budget:{maxResidentBytes,maxBufferBytes:65536,maxCpuTimeMs:1000,maxPendingPackets:8},filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}});const result=await api.exec(['-f','rawvideo','-video_size','3x5','-pixel_format','rgb24','-i','/input','-c:v','png',...after,'-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);}
});
it('stops PNG raw input reads at the requested frame and snapshots backend configuration',async()=>{
 const configuration={module},original=module,input=new Uint8Array(3*3*5*3);let reads=0,commits=0;
 const backend=createMediaBackend({png:configuration});configuration.module=new WebAssembly.Module(Uint8Array.from([0,97,115,109,1,0,0,0]));expect(configuration.module).not.toBe(original);
 const api=new FFmpeg({backend,budget:{maxResidentBytes:33554432,maxBufferBytes:65536,maxCpuTimeMs:1000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){reads++;expect(at).toBe(0n);expect(length).toBe(reads===1?45:1);return input.subarray(0,length);}};},async openWrite(){return {async write(){},async commit(){commits++;},async abort(){}};}}});const result=await api.exec(['-f','rawvideo','-video_size','3x5','-pixel_format','rgb24','-i','/input','-c:v','png','-frames:v','1','-f','image2pipe','/output']);expect(result.exitCode).toBe(0);expect(reads).toBe(2);expect(commits).toBe(1);
});
it('expands only visible monochrome bits from padded rows into owned gray and alpha pixels',()=>{
 const source={width:3,height:2,pixelFormat:'monob',planes:[Uint8Array.from([0xbf,123,0x5f,234])],linesizes:[2],pts:null,metadata:{}};
 expect(Array.from(convertVideoFrame(source,'gray',{maxFrameBytes:1024}).planes[0]!)).toEqual([255,0,255,0,255,0]);expect(Array.from(convertVideoFrame(source,'rgba',{maxFrameBytes:1024}).planes[0]!.subarray(0,8))).toEqual([255,255,255,255,0,0,0,255]);expect(canConvertPixelFormat('gray','monob')).toBe(true);
});

it('resolves codec dictionaries before validating replaced values and applying flags',()=>{
 const options=resolvePngEncoderOptions([{name:'-pred',value:'invalid'},{name:'-pred',value:'up'},{name:'-flags:v',value:'+ildct'},{name:'-flags',value:'+bitexact'}]),state:PngCommandEncoderOptions={};for(const option of options)pngEncoderOption(option,state);expect(state.prediction).toBe(2);expect(state.interlace).toBe(false);
 const same=resolvePngEncoderOptions([{name:'-flags',value:'+ildct'},{name:'-flags',value:'+bitexact'}]);expect(same).toEqual([{name:'-flags',value:'+ildct+bitexact'}]);
});
