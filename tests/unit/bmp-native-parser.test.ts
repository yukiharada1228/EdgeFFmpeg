import {it,expect} from 'vitest';
import {openBmpStream} from '@edge-ffmpeg/containers';
import {bmpColorInput} from '../helpers/bmp-color-cases.js';
const rate={num:25n,den:1n},frame=bmpColorInput('bgr24',1,1);
it('captures native BMP options and preserves independent packet ownership with bounded short reads',async()=>{
 const bytes=Uint8Array.from(Buffer.concat([frame,frame])),calls:number[]=[],options={parserMode:'native' as const,frameRate:{...rate},maxReadBytes:7,maxPacketBytes:128,maxFrames:2},input={size:BigInt(bytes.length),async readAt(at:bigint,length:number){calls.push(length);return bytes.subarray(Number(at),Number(at)+Math.min(3,length));}},stream=openBmpStream(input,options);options.maxPacketBytes=18;options.maxReadBytes=1;options.frameRate.num=50n;input.readAt=async()=>{throw Error('replacement must not run');};expect(calls).toHaveLength(0);
 const packets=[];for await(const packet of stream)packets.push(packet);expect(packets).toHaveLength(2);expect(packets[0]!.timeBase).toEqual({num:1n,den:25n});expect(calls.every(length=>length<=7)).toBe(true);packets[1]!.data.fill(0);expect(packets[0]!.data).toEqual(frame);
});
it('stops native BMP range reads after cancellation or the frame budget gate',async()=>{
 const bytes=Uint8Array.from(Buffer.concat([frame,frame]));let reads=0;const source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){reads++;return bytes.subarray(Number(at),Number(at)+length);}},controller=new AbortController(),base={parserMode:'native' as const,frameRate:rate,maxReadBytes:7,maxPacketBytes:128,maxFrames:1},limited=openBmpStream(source,base)[Symbol.asyncIterator]();await limited.next();const before=reads;await expect(limited.next()).rejects.toThrow('frame budget');expect(reads).toBe(before);
 const cancelled=openBmpStream(source,{...base,maxFrames:2,signal:controller.signal})[Symbol.asyncIterator]();await cancelled.next();const current=reads;controller.abort();await expect(cancelled.next()).rejects.toThrow();expect(reads).toBe(current);
});
it('rejects oversized native BMP parser ranges before allocating an output packet',async()=>{
 const bytes=Uint8Array.from(Buffer.concat([Buffer.alloc(1000,65),frame]));let reads=0;const stream=openBmpStream({size:BigInt(bytes.length),async readAt(at,length){reads++;return bytes.subarray(Number(at),Number(at)+length);}},{parserMode:'native',frameRate:rate,maxReadBytes:1,maxPacketBytes:32,maxFrames:10})[Symbol.asyncIterator]();await expect(stream.next()).rejects.toThrow('budget');expect(reads).toBeLessThanOrEqual(51);
});
it('validates native BMP mode admission before media I/O',()=>{
 const input={size:0n,async readAt(){throw Error('must not read');}},base={frameRate:rate,maxReadBytes:1,maxPacketBytes:32,maxFrames:1};expect(()=>openBmpStream(input,{...base,parserMode:'invalid' as 'native'})).toThrow('parser mode');expect(()=>openBmpStream(input,{...base,parserPacketMode:'whole-file'})).toThrow('requires native');expect(()=>openBmpStream(input,{...base,parserMode:'native',parserPacketMode:'invalid' as 'chunks'})).toThrow('packet mode');
});
it('keeps whole-file semantic input paged when the file is larger than a packet budget',async()=>{
 const big=bmpColorInput('bgr24',128,16),bytes=Uint8Array.from(Buffer.concat([big,big]));expect(bytes.length).toBeGreaterThan(7000);let largest=0;const packets=[];for await(const packet of openBmpStream({size:BigInt(bytes.length),async readAt(at,length){largest=Math.max(largest,length);return bytes.subarray(Number(at),Number(at)+Math.min(length,31));}},{parserMode:'native',parserPacketMode:'whole-file',frameRate:rate,maxReadBytes:100,maxPacketBytes:7000,maxFrames:2}))packets.push(packet);expect(largest).toBeLessThanOrEqual(100);expect(packets.map(packet=>packet.data)).toEqual([big,big]);
});
