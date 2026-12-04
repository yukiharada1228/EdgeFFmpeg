import {it,expect} from 'vitest';
import {openPbmStream} from '@edge-ffmpeg/containers';
import {pbmCase} from '../helpers/pbm-cases.js';
const options={parserMode:'native' as const,frameRate:{num:25n,den:1n},maxReadBytes:17,maxPacketBytes:65536};
const source=(data:Uint8Array)=>({size:BigInt(data.length),async readAt(at:bigint,length:number){return data.subarray(Number(at),Number(at)+length);}});
async function collect(bytes:Uint8Array,extra={}){const rows=[];for await(const packet of openPbmStream(source(bytes),{...options,...extra}))rows.push(packet);return rows;}
it('preserves invalid packet prefixes and short EOF tails instead of deleting arbitrary bytes',async()=>{
 const image=pbmCase(9,9,0).data,bytes=Buffer.concat([image,Buffer.from('xx'),image,Buffer.from('P')]),rows=await collect(bytes);expect(rows.map(p=>Buffer.from(p.data))).toEqual([image,Buffer.concat([Buffer.from('xx'),image]),Buffer.from('P')]);expect(rows.map(p=>p.pts)).toEqual([0n,1n,2n]);expect(await collect(Buffer.concat([image,Buffer.from('xxx')]))).toHaveLength(1);
});
it('flushes truncated binary packets at EOF without pretending they are decodable frames',async()=>{
 const image=pbmCase(9,9,0).data.subarray(0,10);expect((await collect(image)).map(p=>Buffer.from(p.data))).toEqual([image]);await expect(collect(image,{parserMode:'strict'})).rejects.toThrow('raster');
});
it('bounds native parser packets buffered data header state and emitted frame count',async()=>{
 const bytes=pbmCase(9,9,0).data;await expect(collect(bytes,{maxPacketBytes:8})).rejects.toThrow('budget');await expect(collect(bytes,{maxHeaderBytes:5})).rejects.toThrow('budget');await expect(collect(Buffer.concat([bytes,bytes]),{maxFrames:1})).rejects.toThrow('count');await expect(collect(bytes,{parserMode:'unknown'})).rejects.toThrow('mode');await expect(collect(Buffer.from('P5\n1 1\n255\nX'))).rejects.toThrow('Other PNM');
});
it('owns emitted packet storage across consumer mutation and EOF overread drains',async()=>{
 const first=Buffer.from('P1\n1 1\n1\n#'+'x'.repeat(4090)+'\n'),last=pbmCase(1,1,0).data,iterator=openPbmStream(source(Buffer.concat([first,last])),options)[Symbol.asyncIterator]();const a=await iterator.next();expect(a.done).toBe(false);a.value!.data.fill(0);const b=await iterator.next();expect(Buffer.from(b.value!.data)).toEqual(last);expect((await iterator.next()).done).toBe(true);
});
it('checks cancellation invalid reads and bounded semantic lookahead before producing packets',async()=>{
 const controller=new AbortController(),bytes=pbmCase(1,8192,0).data;let reads=0;const iterable=openPbmStream({size:BigInt(bytes.length),async readAt(at,length){reads++;controller.abort(new Error('stop parser'));return bytes.subarray(Number(at),Number(at)+length);}},{...options,signal:controller.signal});await expect((async()=>{for await(const p of iterable)void p;})()).rejects.toThrow('stop parser');expect(reads).toBe(1);
 const invalid=openPbmStream({size:100n,async readAt(){return new Uint8Array();}},options);await expect((async()=>{for await(const p of invalid)void p;})()).rejects.toThrow('range read');
});
