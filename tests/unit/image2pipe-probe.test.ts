import {probeBmpInput} from '../../packages/avformat/src/bmp-probe.js';
import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {encodeQoi,encodeBmp} from '@edge-ffmpeg/avcodec';
import {pngCase} from '../helpers/png-cases.js';
import {qoiFrame,qoiOptions} from '../helpers/qoi-cases.js';
import {pbmCase} from '../helpers/pbm-cases.js';
const cases=[{name:'PNG',bytes:pngCase(3,5,8,2,0,4).data},{name:'QOI',bytes:encodeQoi(qoiFrame('rgb24',3,5,'ramp'),qoiOptions).data},{name:'PBM',bytes:pbmCase(3,5,0).data},{name:'BMP',bytes:encodeBmp({...qoiFrame('rgb24',3,5,'ramp'),pixelFormat:'bgr24'},qoiOptions).data}];
it.each(cases)('detects $name without reopening or following mutated read capabilities',async({bytes})=>{
 let opens=0,commits=0;const parts:Uint8Array[]=[],source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){source.size=0n;source.readAt=async()=>{throw Error('reader replaced');};return bytes.subarray(Number(at),Number(at)+length);}},api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){expect(++opens).toBe(1);return source;},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){commits++;},async abort(){parts.length=0;}};}}});
 const result=await api.exec(['-f','image2pipe','-i','/input','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(commits).toBe(1);expect(Buffer.concat(parts)).toEqual(Buffer.from(bytes));
});
it('does not replace an explicitly selected decoder after seeing another image signature',async()=>{
 const bytes=cases[1]!.bytes;let commits=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){},async commit(){commits++;},async abort(){}};}}});const result=await api.exec(['-f','image2pipe','-c:v','png','-i','/input','-c:v','rawvideo','-f','rawvideo','/output']);expect(result.exitCode).not.toBe(0);expect(commits).toBe(0);
});
it('cancels a stalled automatic image probe before opening a writer',async()=>{
 const controller=new AbortController();let writers=0,rejectLate:(error:Error)=>void=()=>{};const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:8n,readAt(){controller.abort(new Error('stop image probe'));return new Promise<Uint8Array>((_,reject)=>{rejectLate=reject;});}};},async openWrite(){writers++;throw Error('writer opened');}}});const result=await api.exec(['-f','image2pipe','-i','/input','-c:v','copy','-f','image2pipe','/output'],{signal:controller.signal});rejectLate(new Error('late read'));await Promise.resolve();expect(result.exitCode).not.toBe(0);expect(writers).toBe(0);
});
it('keeps automatic probe path validation ahead of virtual I/O',async()=>{
 for(const [input,output]of [['/same','//same'],['relative','/output'],['/input','relative']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read opened');},async openWrite(){opens++;throw Error('writer opened');}}});const result=await api.exec(['-f','image2pipe','-i',input!,'-c:v','copy','-f','image2pipe',output!]);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);}
});

it('bounds BMP signature probing to six individual bytes and validates header sizes',async()=>{
 for(const size of [11,12,40,255,256]){const bytes=new Uint8Array(18);bytes.set([66,77]);new DataView(bytes.buffer).setUint32(14,size,true);const positions:bigint[]=[];const accepted=await probeBmpInput({size:18n,async readAt(at,length){positions.push(at);expect(length).toBe(1);return bytes.subarray(Number(at),Number(at)+length);}},new AbortController().signal);expect(accepted).toBe(size>=12&&size<=255);expect(positions).toEqual([0n,1n,14n,15n,16n,17n]);}
 for(const length of [0,2])await expect(probeBmpInput({size:18n,async readAt(){return new Uint8Array(length);}},new AbortController().signal)).rejects.toThrow('probe read');
});
it.each([0,1,14,15,16,17])('cancels a stalled BMP probe at byte %s and consumes late rejection',async position=>{
 const bytes=new Uint8Array(18);bytes.set([66,77]);new DataView(bytes.buffer).setUint32(14,40,true);const controller=new AbortController();let rejectLate:(error:Error)=>void=()=>{};
 const pending=probeBmpInput({size:18n,readAt(at,length){if(Number(at)===position){controller.abort(new Error('stop BMP probe'));return new Promise((_,reject)=>{rejectLate=reject;});}return Promise.resolve(bytes.subarray(Number(at),Number(at)+length));}},controller.signal);await expect(pending).rejects.toThrow('stop BMP probe');rejectLate(new Error('late BMP read'));await Promise.resolve();
});
