import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngCase} from '../helpers/png-cases.js';
const before=['-f','image2pipe','-c:v','png','-i','/input'],input=pngCase(3,5,8,6,1,0,false,7,false,0).data;
it.each([['-vf','null','-c:v','copy'],['-vf','unknown_filter'],['-s','bad'],['-vf','scale=bad:9']].map(options=>({options,name:options.join(' ')})))('rejects invalid PNG filter request before I/O $name',async({options})=>{
 let readers=0,writers=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){readers++;throw Error('must not read');},async openWrite(){writers++;throw Error('must not write');}}});const result=await api.exec([...before,...options,'-f','rawvideo','/output']);expect(result.exitCode).not.toBe(0);expect(readers).toBe(0);expect(writers).toBe(0);
});
it('rejects oversized PNG filter output before opening an output transaction',async()=>{
 let readers=0,writers=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){readers++;return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){writers++;throw Error('must not write');}}});const result=await api.exec([...before,'-vf','scale=4096:4096','-pix_fmt','rgba','-f','rawvideo','/output']);expect(result.exitCode).not.toBe(0);expect(readers).toBe(1);expect(writers).toBe(0);
});
it('ignores invalid output size during PNG streamcopy and preserves the packet',async()=>{
 const chunks:Uint8Array[]=[];let commits=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){commits++;},async abort(){chunks.length=0;}};}}});const result=await api.exec([...before,'-s','bad','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode).toBe(0);expect(Buffer.concat(chunks)).toEqual(Buffer.from(input));expect(commits).toBe(1);
});
