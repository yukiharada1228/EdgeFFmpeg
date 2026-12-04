import {it,expect} from 'vitest';
import {openQoiStream,QoiStreamError} from '@edge-ffmpeg/containers';
import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {qoiOptions,qoiFrame} from '../helpers/qoi-cases.js';
const packets=[encodeQoi(qoiFrame('rgba',3,5,'random'),qoiOptions).data,encodeQoi(qoiFrame('rgb24',63,2,'black'),qoiOptions).data],bytes=Uint8Array.from(packets.flatMap(p=>Array.from(p))),options={frameRate:{num:30000n,den:1001n},maxPacketBytes:1048576,maxReadBytes:7};
it('frames owned QOI packets across every short range-read boundary with exact clocks and no eager reads',async()=>{
 for(const short of [1,2,3,7,8,17]){let reads=0,maxRead=0;const stream=openQoiStream({size:BigInt(bytes.length),async readAt(at,length){reads++;maxRead=Math.max(maxRead,length);return bytes.subarray(Number(at),Number(at)+Math.min(length,short));}},options);expect(reads).toBe(0);const actual=[];for await(const packet of stream)actual.push(packet);expect(actual.map(p=>p.data)).toEqual(packets);expect(actual.map(p=>[p.pts,p.dts,p.duration,p.timeBase])).toEqual([[0n,0n,1n,{num:1001n,den:30000n}],[1n,1n,1n,{num:1001n,den:30000n}]]);expect(actual.every(p=>p.flags===1&&p.streamIndex===0&&p.data.buffer!==bytes.buffer)).toBe(true);expect(maxRead).toBeLessThanOrEqual(7);}
});
it('retains the rolling QOI parser state after a marker and emits a remaining EOF tail',async()=>{
 const input=Uint8Array.from([1,1,0,0,0,0,0,0,0,1,2,3]),result=[];for await(const packet of openQoiStream({size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}},{...options,maxReadBytes:2}))result.push(Array.from(packet.data));expect(result).toEqual([[1],[1,0,0,0,0,0,0,0,1],[2,3]]);
});
it('enforces QOI packet and frame limits without requesting bytes outside a source',async()=>{
 for(const limits of [{maxPacketBytes:packets[0]!.length-1},{maxFrames:1}]){const consume=async()=>{for await(const packet of openQoiStream({size:BigInt(bytes.length),async readAt(at,length){expect(at).toBeGreaterThanOrEqual(0n);expect(at+BigInt(length)).toBeLessThanOrEqual(BigInt(bytes.length));return bytes.subarray(Number(at),Number(at)+length);}},{...options,...limits}))void packet;};await expect(consume()).rejects.toThrow(QoiStreamError);}
 const empty=[];for await(const packet of openQoiStream({size:0n,async readAt(){throw Error('empty read');}},options))empty.push(packet);expect(empty).toEqual([]);
});
it('rejects invalid limits clocks read responses and cancellation observed after a range read',async()=>{
 const source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){return bytes.subarray(Number(at),Number(at)+length);}};
 for(const limit of [{maxReadBytes:0},{maxPacketBytes:NaN},{maxFrames:0},{frameRate:{num:0n,den:1n}}])expect(()=>openQoiStream(source,{...options,...limit})).toThrow();
 for(const value of [new Uint8Array(0),new Uint8Array(8),null]){const iterator=openQoiStream({...source,async readAt(){return value as Uint8Array;}},options)[Symbol.asyncIterator]();await expect(iterator.next()).rejects.toThrow(QoiStreamError);}
 const controller=new AbortController(),iterator=openQoiStream({...source,async readAt(at,length){controller.abort(new Error('qoi-source-cancel'));return source.readAt(at,length);}},{...options,signal:controller.signal})[Symbol.asyncIterator]();await expect(iterator.next()).rejects.toThrow('qoi-source-cancel');
});
