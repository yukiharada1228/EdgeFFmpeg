import {it,expect} from 'vitest';
import {parseArgv} from '@edge-ffmpeg/cli';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseNativeFloatOption} from '../../packages/avformat/src/native-float-option.js';
import {pbmCase} from '../helpers/pbm-cases.js';
it('classifies max_error_rate globally across input and output positions',()=>{
 const command=parseArgv(['-max_error_rate','0.5','-f','pbm_pipe','-i','/input','-max_error_rate','nan','-c:v','rawvideo','/output','-max_error_rate','1']);expect(command.global.map(x=>x.value)).toEqual(['0.5','nan','1']);expect(command.inputs[0]!.options).toEqual([{name:'-f',value:'pbm_pipe'}]);
});
it('parses bounded Native float32 thresholds signed zero suffixes infinity and NaN',()=>{
 const parse=(s:string)=>parseNativeFloatOption(s,'-max_error_rate','darwin-arm64');expect(parse('0.66666665')).toBeLessThan(Math.fround(2/3));expect(parse('0.66666666')).toBe(Math.fround(2/3));expect(Object.is(parse('-0'),-0)).toBe(true);expect(parse('512mi')).toBe(0.5);expect(parse('0.0625B')).toBe(0.5);expect(parse('+0x1p-1')).toBe(0.5);expect(parse('inf')).toBe(Infinity);expect(parse('-Infinity')).toBe(-Infinity);expect(Number.isNaN(parse('NaN(foo)'))).toBe(true);expect(parse('')).toBe(0);for(const value of ['0.5 ',' ','PI','1/2','0x1p-1','x'.repeat(257),'1\0'])expect(()=>parse(value)).toThrow();
});
it('rejects every invalid rate occurrence before explicit or implicit input I/O',async()=>{
 for(const before of [[],['-f','pbm_pipe']])for(const flags of [['-max_error_rate','PI'],['-max_error_rate','PI','-max_error_rate','1']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('opened');},async openWrite(){opens++;throw Error('opened');}}});const result=await api.exec([...flags,...before,'-i','/input','-c:v','rawvideo','-f','rawvideo','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});
it('uses the final valid rate and reports published output when a negative threshold fails',async()=>{
 const input=pbmCase(9,9,0).data;for(const [flags,status]of [[['-max_error_rate','-1','-max_error_rate','1'],0],[['-max_error_rate','1','-max_error_rate','-1'],69]] as const){let commits=0,aborts=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){},async commit(){commits++;},async abort(){aborts++;}};}}});const result=await api.exec([...flags,'-f','pbm_pipe','-i','/input','-c:v','rawvideo','-f','rawvideo','/output']);expect(result.exitCode).toBe(status);expect(result.outputs).toEqual(['/output']);expect(commits).toBe(1);expect(aborts).toBe(0);}
});
