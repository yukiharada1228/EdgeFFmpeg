import {it,expect} from 'vitest';
import {openPbmStream} from '@edge-ffmpeg/containers';
import {pbmCase} from '../helpers/pbm-cases.js';
const options={frameRate:{num:30000n,den:1001n},maxPacketBytes:1024,maxReadBytes:7};
function handle(bytes:Uint8Array){return {size:BigInt(bytes.length),async readAt(at:bigint,length:number){return bytes.subarray(Number(at),Number(at)+Math.min(length,3));}};}
async function collect(bytes:Uint8Array,extra={}){const packets=[];for await(const packet of openPbmStream(handle(bytes),{...options,...extra}))packets.push(packet);return packets;}
it('frames P1 at P outside comments while preserving comments whitespace and EOF bytes',async()=>{
 const first=Buffer.from('P1\n1 1\n1\n# P4 P1 ignored\n '),second=Buffer.from('P1\n1 1\n0\n# final P4 without LF'),packets=await collect(Buffer.concat([first,second]));expect(packets.map(p=>Buffer.from(p.data))).toEqual([first,second]);expect(packets.map(p=>p.pts)).toEqual([0n,1n]);expect(packets[1]!.timeBase).toEqual({num:1001n,den:30000n});
});
it('keeps P4 raster marker bytes independent of ASCII packet boundary scanning',async()=>{
 const ascii=Buffer.from('P1\n1 1\n1\n'),binary=pbmCase(9,9,8).data,packets=await collect(Buffer.concat([ascii,binary,ascii]));expect(packets.map(p=>Buffer.from(p.data))).toEqual([ascii,binary,ascii]);
});
it('accepts exact ASCII packet budget with one boundary-byte lookahead and stops after return',async()=>{
 const first=Buffer.from('P1\n1 1\n1\n'),second=pbmCase(9,9,0).data,input=Buffer.concat([first,second]);let maxEnd=0n;const source=handle(input);
 for await(const packet of openPbmStream({...source,async readAt(at,length){maxEnd=maxEnd>at+BigInt(length)?maxEnd:at+BigInt(length);return source.readAt(at,length);}},{...options,maxPacketBytes:first.length})){expect(Buffer.from(packet.data)).toEqual(first);break;}
 expect(maxEnd).toBe(BigInt(first.length+1));expect((await collect(first,{maxPacketBytes:first.length}))).toHaveLength(1);await expect(collect(first,{maxPacketBytes:first.length-1})).rejects.toThrow('budget');
});
it('bounds long ASCII raster comments and checks cancellation before packet allocation',async()=>{
 const controller=new AbortController(),bytes=Buffer.from('P1\n1 1\n1\n#'+'P'.repeat(100));await expect(collect(bytes,{maxPacketBytes:16})).rejects.toThrow('budget');let reads=0;const source=handle(bytes);const iterable=openPbmStream({...source,async readAt(at,length){reads++;if(at>=8n)controller.abort(new Error('ASCII scan cancelled'));return source.readAt(at,length);}},{...options,signal:controller.signal});await expect((async()=>{for await(const packet of iterable)void packet;})()).rejects.toThrow('ASCII scan cancelled');expect(reads).toBeLessThanOrEqual(9);
});
it('refuses malformed ASCII packet boundaries without resynchronizing or unbounded reads',async()=>{
 const bytes=Buffer.from('P1\n1 1\n1Pbroken');await expect(collect(bytes)).rejects.toThrow();const empty={size:20n,async readAt(){return new Uint8Array();}};await expect((async()=>{for await(const packet of openPbmStream(empty,options))void packet;})()).rejects.toThrow('range read');
});
it('scans long ASCII comments in bounded blocks instead of issuing a read per byte',async()=>{
 const input=Buffer.from('P1\n1 1\n1\n#'+'P'.repeat(10000)+'\n');let reads=0,max=0;const packets=[];
 for await(const packet of openPbmStream({size:BigInt(input.length),async readAt(at,length){reads++;max=Math.max(max,length);return input.subarray(Number(at),Number(at)+length);}},{...options,maxPacketBytes:16384,maxReadBytes:4096}))packets.push(packet);
 expect(reads).toBeLessThan(20);expect(max).toBeLessThanOrEqual(4096);expect(packets.map(packet=>Buffer.from(packet.data))).toEqual([input]);
});
