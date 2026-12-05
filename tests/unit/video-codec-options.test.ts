import {pngDecoderThreadCount} from '../../packages/avformat/src/png-options.js';
import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {qoiFrame,qoiOptions} from '../helpers/qoi-cases.js';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseVideoThreadType,parseVideoDecoderThreads,parseVideoThreadCount,validateVideoEncoderThreads,resolveVideoCodecOptions} from '../../packages/avformat/src/video-codec-options.js';
it('evaluates decoder thread expressions with Native bounds and ties-to-even rounding',()=>{
 for(const profile of ['darwin-arm64','linux-x64'] as const){for(const [text,wanted]of [['auto',0],['default',1],['min',0],['max',2147483647],['none',0],['1+2',3],['2.5',2],['3.5',4],['0x10',16],['-0.0',0]] as const)expect(parseVideoDecoderThreads(text,profile)).toBe(wanted);for(const text of ['','nan','invalid','-0.1','-1','inf','2147483648'])expect(()=>parseVideoDecoderThreads(text,profile)).toThrow();}
});
it('resolves exact codec dictionary replacement before stream selection',()=>{
 expect(resolveVideoCodecOptions([{name:'-threads',value:'invalid'},{name:'-threads:v',value:'2'},{name:'-threads',value:'3'},{name:'-threads:a',value:'invalid'}],false)).toEqual([{name:'-threads',value:'3'}]);
 expect(resolveVideoCodecOptions([{name:'-threads:v:1',value:'invalid'},{name:'-threads:m:tag',value:'invalid'}],false)).toEqual([]);
 expect(()=>resolveVideoCodecOptions([{name:'-threads:v:no',value:'1'}],false)).toThrow('stream selector');
});
it('bounds QOI worker-state allocation and automatic thread profiles',async()=>{
 let opens=0;for(const count of [0,513]){const api=new FFmpeg({backend:createMediaBackend({qoi:{defaultDecoderThreads:count}}),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}});expect((await api.exec(['-f','qoi_pipe','-i','/input','-c:v','rawvideo','-f','rawvideo','/output'])).exitCode).not.toBe(0);}expect(opens).toBe(0);
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}});expect((await api.exec(['-f','qoi_pipe','-threads','2147483647','-i','/input','-c:v','rawvideo','-f','rawvideo','/output'])).exitCode).not.toBe(0);expect(opens).toBe(0);
});

it('snapshots automatic QOI worker profiles and retains linear state only in the reused slot',async()=>{
 const input=Buffer.concat(Array.from({length:5},(_,i)=>encodeQoi(qoiFrame('rgb24',3,5,'ramp',0,i%2===1),qoiOptions).data));
 for(const threads of [1,16]){const configuration={defaultDecoderThreads:threads},parts:Uint8Array[]=[],backend=createMediaBackend({qoi:configuration});configuration.defaultDecoderThreads=threads===1?16:1;const api=new FFmpeg({backend,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){},async abort(){parts.length=0;}};}}}),result=await api.exec(['-f','qoi_pipe','-threads','auto','-i','/input','-ss','0.08','-c:v','qoi','-f','image2pipe','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(parts)[13]).toBe(threads===1?1:0);}
});

it('uses the shared expression evaluator for PNG and refuses excessive state before I/O',async()=>{
 expect(pngDecoderThreadCount([{name:'-threads',value:'2.5'}],16)).toBe(2);expect(pngDecoderThreadCount([{name:'-threads',value:'3.5'}],16)).toBe(4);expect(pngDecoderThreadCount([{name:'-threads',value:'max'}],16)).toBe(2147483647);expect(pngDecoderThreadCount([{name:'-threads',value:'513'}],16)).toBe(513);expect(pngDecoderThreadCount([{name:'-threads',value:'1.5'}],16)).toBe(2);
 for(const [text,code]of [['2147483647',1],['-1',222],['invalid',234]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','png_pipe','-threads',text,'-i','/input','-c:v','rawvideo','-f','rawvideo','/output']);expect(result.exitCode).toBe(code);expect(opens).toBe(0);}
});

it('resolves encoder thread selectors and validates counts even for copy output',async()=>{
 expect(resolveVideoCodecOptions([{name:'-threads:a',value:'invalid'},{name:'-threads:v:1',value:'invalid'},{name:'-threads',value:'invalid'},{name:'-threads',value:'2.5'}],true)).toEqual([{name:'-threads',value:'2.5'}]);expect(parseVideoThreadCount('2.5','darwin-arm64','encoder')).toBe(2);
 for(const codec of ['png','qoi','pbm'])for(const output of [codec,'copy']){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input');},async openWrite(){opens++;throw Error('output');}}}),result=await api.exec(['-f','image2pipe','-c:v',codec,'-i','/input','-c:v',output,'-threads','-1','-f','image2pipe','/output']);expect(result.exitCode).toBe(222);expect(opens).toBe(0);}
});

it('distinguishes the 64-worker encoder initialization cap from AVOption range validation',()=>{
 for(const codec of ['png','qoi','rawvideo']){expect(validateVideoEncoderThreads('64','darwin-arm64',codec)).toBe(64);expect(()=>validateVideoEncoderThreads('65','darwin-arm64',codec)).toThrow('exceeds 64');}
 for(const codec of ['bmp','pbm','copy'])expect(validateVideoEncoderThreads('max','darwin-arm64',codec)).toBe(2147483647);
});

it('rejects invalid BMP input and output thread values before virtual I/O',async()=>{
 for(const [before,after]of [[['-threads','-1'],[]],[[],['-threads','-1']]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','image2pipe','-c:v','bmp',...before,'-i','/input','-c:v','bmp',...after,'-f','image2pipe','/output']);expect(result.exitCode).toBe(222);expect(opens).toBe(0);}
});

it('validates BMP output seek and synchronization memory before virtual I/O',async()=>{
 for(const [seek,resident,code]of [['invalid',33554432,234],['0.04',65536,1]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:resident,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:1000},filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-ss',seek,'-c:v','bmp','-f','image2pipe','/output']);expect(result.exitCode).toBe(code);expect(opens).toBe(0);}
});

it('rejects malformed or invalid BMP output time limits before virtual I/O',async()=>{
 for(const tail of [['-t','invalid'],['-t','-1'],['-to','0'],['-ss','0.08','-to','0.04']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input',...tail,'-c:v','bmp','-f','image2pipe','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});

it('validates BMP input time ranges before virtual I/O',async()=>{
 for(const tail of [['-t','invalid'],['-t','-1'],['-to','0'],['-ss','0.08','-to','0.04'],['-ss','invalid']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec(['-f','image2pipe','-c:v','bmp',...tail,'-i','/input','-c:v','bmp','-f','image2pipe','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});

it('accounts for BMP timestamp synchronization state before virtual I/O',async()=>{
 for(const flags of [['-copyts'],['-start_at_zero'],['-copyts','-nocopyts']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:65536,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:1000},filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec([...flags,'-f','image2pipe','-c:v','bmp','-i','/input','-c:v','bmp','-f','image2pipe','/output']);expect(result.exitCode).toBe(1);expect(result.diagnostics.some(value=>value.code==='resource-budget')).toBe(true);expect(opens).toBe(0);}
});

it('evaluates thread flags and applies the encoder cap only to frame threading',()=>{
 for(const profile of ['darwin-arm64','linux-x64'] as const){
  for(const [text,value]of [['frame',1],['slice',2],['none',0],['all',4294967295],['default-frame',2],['frame+slice',3],['-frame',2],['4294967295',4294967295]] as const)expect(parseVideoThreadType(text,profile)).toBe(value);
  for(const text of ['nan','+nan','invalid','1.5','4294967296'])expect(()=>parseVideoThreadType(text,profile)).toThrow();
  for(const codec of ['png','qoi','rawvideo'])for(const mask of [0,2])expect(validateVideoEncoderThreads('max',profile,codec,mask)).toBe(2147483647);
 }
 expect(resolveVideoCodecOptions([{name:'-thread_type',value:'slice'},{name:'-thread_type',value:'+frame'}],false)).toEqual([{name:'-thread_type',value:'slice+frame'}]);
 expect(resolveVideoCodecOptions([{name:'-thread_type:v',value:'none'},{name:'-thread_type',value:'+slice'}],false)).toEqual([{name:'-thread_type',value:'+slice'}]);
});
