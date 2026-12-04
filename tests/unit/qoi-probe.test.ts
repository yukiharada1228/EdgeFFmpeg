import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {probeQoiInput} from '../../packages/avformat/src/qoi-probe.js';
import {qoiFrame,qoiOptions} from '../helpers/qoi-cases.js';
const signal=new AbortController().signal;
function handle(data:Uint8Array){return {size:BigInt(data.length),async readAt(at:bigint,length:number){return data.subarray(Number(at),Number(at)+length);}};}
function header(){return Uint8Array.of(113,111,105,102,0,0,0,1,0,0,0,1,3,0);}
it('recognizes both QOI channel and transfer flags with unsigned nonzero dimensions',async()=>{
 for(const channels of [3,4])for(const color of [0,1])for(const dimension of [1,0xffffffff]){const bytes=header();new DataView(bytes.buffer).setUint32(4,dimension);bytes[12]=channels;bytes[13]=color;let reads=0;const source=handle(bytes);expect(await probeQoiInput({...source,async readAt(at,length){reads++;expect(length).toBe(1);return source.readAt(at,length);}},signal)).toBe(true);expect(reads).toBe(14);}
});
it('rejects truncated headers, wrong magic, zero dimensions and invalid flags',async()=>{
 const good=header();for(let size=0;size<14;size++)expect(await probeQoiInput(handle(good.subarray(0,size)),signal)).toBe(false);
 for(const [at,value] of [[0,0],[3,0],[7,0],[11,0],[12,2],[12,5],[13,2]]){const bytes=header();bytes[at!]=value!;expect(await probeQoiInput(handle(bytes),signal)).toBe(false);}
});
it('rejects invalid provider sizes and reads',async()=>{
 for(const size of [-1n,1n<<63n])await expect(probeQoiInput({...handle(header()),size},signal)).rejects.toThrow('size');
 for(const bytes of [new Uint8Array(),new Uint8Array(2)])await expect(probeQoiInput({size:14n,async readAt(){return bytes;}},signal)).rejects.toThrow('probe read');
});
it('cancels a stalled provider and observes its late rejection',async()=>{
 const controller=new AbortController();let rejectLate:(error:Error)=>void=()=>{};
 const result=probeQoiInput({size:14n,readAt(){controller.abort(new Error('stop QOI probe'));return new Promise((_,reject)=>{rejectLate=reject;});}},controller.signal);
 await expect(result).rejects.toThrow('stop QOI probe');rejectLate(new Error('late read'));await Promise.resolve();
});
it('keeps one accepted source and captured capabilities when automatically probing QOI',async()=>{
 const bytes=encodeQoi(qoiFrame('rgba',3,2,'palette'),qoiOptions).data,chunks:Uint8Array[]=[];let opens=0,commits=0;
 const source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){source.size=0n;source.readAt=async()=>{throw Error('mutated reader');};return bytes.subarray(Number(at),Number(at)+length);}};
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){expect(++opens).toBe(1);return source;},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});
 const result=await api.exec(['-i','/unrelated.bin','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes));expect(commits).toBe(1);
});
