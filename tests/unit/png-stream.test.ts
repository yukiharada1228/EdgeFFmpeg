import {it,expect} from 'vitest';
import {openPngStream,PngStreamError} from '@edge-ffmpeg/containers';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngCase} from '../helpers/png-cases.js';
const options={frameRate:{num:30000n,den:1001n},maxPacketBytes:65536,maxReadBytes:7};
const rows=[0,1,2].map(seed=>pngCase(3,5,8,6,1,seed,false,7,false,seed).data),input=Uint8Array.from(Buffer.concat(rows));
it('frames concatenated PNG packets with bounded reads and exact clocks',async()=>{
 let maximum=0;const packets=[];
 for await(const packet of openPngStream({size:BigInt(input.length),async readAt(at,length){maximum=Math.max(maximum,length);return input.subarray(Number(at),Number(at)+Math.min(length,3));}},options))packets.push(packet);
 expect(maximum).toBeLessThanOrEqual(7);expect(packets).toHaveLength(3);for(let i=0;i<3;i++){expect(packets[i]!.data).toEqual(rows[i]);expect(packets[i]!.pts).toBe(BigInt(i));expect(packets[i]!.timeBase).toEqual({num:1001n,den:30000n});expect(packets[i]!.data.buffer).not.toBe(input.buffer);}
});
it('stops PNG framing before reading an unrequested next image',async()=>{
 const length=rows[0]!.length;let furthest=0;const iterator=openPngStream({size:BigInt(input.length),async readAt(at,size){if(at>=BigInt(length))throw Error('must not read next PNG');furthest=Math.max(furthest,Number(at)+size);return input.subarray(Number(at),Number(at)+size);}},options)[Symbol.asyncIterator]();
 expect((await iterator.next()).value?.data).toEqual(rows[0]);await iterator.return?.();expect(furthest).toBe(length);
});
it('bounds PNG framing before packet allocation and rejects truncated tails',async()=>{
 let reads=0;const source={size:BigInt(input.length),async readAt(at:bigint,length:number){reads++;return input.subarray(Number(at),Number(at)+length);}};
 const iterator=openPngStream(source,{...options,maxPacketBytes:20})[Symbol.asyncIterator]();await expect(iterator.next()).rejects.toBeInstanceOf(PngStreamError);expect(reads).toBeLessThan(8);
 const tail=input.subarray(0,input.length-1),truncated=openPngStream({size:BigInt(tail.length),async readAt(at,length){return tail.subarray(Number(at),Number(at)+length);}},options)[Symbol.asyncIterator]();await truncated.next();await truncated.next();await expect(truncated.next()).rejects.toBeInstanceOf(PngStreamError);
});
it('cancels PNG framing during bounded reads',async()=>{
 const controller=new AbortController(),reason=new Error('stop PNG framing');let reads=0;
 const iterator=openPngStream({size:BigInt(input.length),async readAt(at,length){if(++reads===3)controller.abort(reason);return input.subarray(Number(at),Number(at)+length);}}, {...options,signal:controller.signal})[Symbol.asyncIterator]();await expect(iterator.next()).rejects.toBe(reason);
});
it('rejects PNG decoder CLI budgets and path aliases before opening files',async()=>{
 let readers=0,writers=0;const files={async openRead(){readers++;throw Error('must not read');},async openWrite(){writers++;throw Error('must not write');}};
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:files,budget:{maxResidentBytes:1024,maxBufferBytes:256,maxPendingPackets:1,maxCpuTimeMs:1000}}),before=['-f','image2pipe','-c:v','png','-i'];
 const result=await api.exec([...before,'/input','-f','rawvideo','/output']);expect(result.diagnostics.at(-1)?.code).toBe('resource-budget');
 const wide=new FFmpeg({backend:createMediaBackend(),filesystem:files});
 for(const path of ['/input/../input','/input\\bad'])expect((await wide.exec([...before,path,'-f','rawvideo','/output'])).exitCode).not.toBe(0);
 expect((await wide.exec([...before,'/input','-f','rawvideo','/input'])).exitCode).not.toBe(0);
 expect(readers).toBe(0);expect(writers).toBe(0);
});
