import {it,expect,vi} from 'vitest';
import {deflateSync,inflateSync} from 'node:zlib';
import {decodePng,PngError} from '@edge-ffmpeg/avcodec';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {pngCase,pngChunk,joinPngChunks} from '../helpers/png-cases.js';
const options={maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304};
const packet=(data:Uint8Array)=>({streamIndex:0,data,pts:9007199254740993n,dts:9007199254740993n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
function replaceScanlines(data:Uint8Array,change:(bytes:Uint8Array)=>Uint8Array):Uint8Array{
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength),kept:Uint8Array[]=[],compressed:Uint8Array[]=[];
 for(let at=8;at<data.length;){const length=view.getUint32(at),end=at+12+length,type=String.fromCharCode(...data.subarray(at+4,at+8));if(type==='IDAT')compressed.push(data.subarray(at+8,end-4));else if(type!=='IEND')kept.push(data.subarray(at,end));at=end;}
 const raw=inflateSync(Buffer.concat(compressed));return joinPngChunks([...kept,pngChunk('IDAT',deflateSync(change(raw))),pngChunk('IEND',new Uint8Array())]);
}
it('decodes Adam7 PNG into owned pixels with exact bigint timestamps',async()=>{
 const input=Buffer.from(pngCase(3,5,8,6,1,5).data),source=packet(input),pending=decodePng(source,options);input.fill(0);source.pts=0n;source.timeBase.num=0n;const frame=await pending;
 expect(frame.pixelFormat).toBe('rgba');expect(frame.linesizes).toEqual([12]);expect(Array.from(frame.planes[0]!.subarray(0,4))).toEqual([13,60,107,154]);expect(frame.pts).toEqual({value:9007199254740993n,timeBase:{num:1n,den:25n}});expect(frame.planes[0]!.buffer).not.toBe(input.buffer);
});
it('rejects PNG resource plans before starting decompression',async()=>{
 const input=pngCase(9,9,16,6,1,4).data,spy=vi.spyOn(globalThis,'DecompressionStream');
 try{for(const limits of [{maxFrameBytes:1},{maxInflatedBytes:1},{maxResidentBytes:65536}])await expect(decodePng(packet(input),{...options,...limits})).rejects.toThrow(/budget/);expect(spy).not.toHaveBeenCalled();}finally{spy.mockRestore();}
});
it('bounds PNG CRC framing scanline filters and decompressed extents',async()=>{
 const original=pngCase(3,5,8,2,0,4).data,crc=original.slice();crc[crc.length-1]=crc[crc.length-1]!^1;
 for(const input of [original.subarray(0,original.length-1),crc,replaceScanlines(original,b=>b.subarray(1)),replaceScanlines(original,b=>{const extra=new Uint8Array(b.length+1);extra.set(b);return extra;}),replaceScanlines(original,b=>{b[0]=5;return b;})])await expect(decodePng(packet(input),options)).rejects.toBeInstanceOf(PngError);
 const unchecked=await decodePng(packet(crc),{...options,verifyCrc:false});expect(Array.from(unchecked.planes[0]!.subarray(0,3))).toEqual([13,60,107]);
 await expect(decodePng(packet(original),{...options,maxChunks:1})).rejects.toThrow(/chunk budget/);
 await expect(decodePng(packet(original),{...options,maxDecompressionChunkBytes:1})).rejects.toThrow(/chunk budget/);
});
it('observes PNG cancellation before and during asynchronous inflation',async()=>{
 const input=pngCase(33,33,8,6,1,5).data,reason=new Error('stop PNG'),before=new AbortController();before.abort(reason);
 await expect(decodePng(packet(input),{...options,signal:before.signal})).rejects.toBe(reason);
 const during=new AbortController(),pending=decodePng(packet(input),{...options,signal:during.signal});queueMicrotask(()=>during.abort(reason));await expect(pending).rejects.toBe(reason);
});
it('describes PNG high-depth wire layouts without truncating sample bytes',()=>{
 for(const [format,components]of [['gray16be',2],['ya8',2],['ya16be',4],['rgb48be',6],['rgba64be',8]] as const)expect(pixelLayout(format,3,5)).toMatchObject({bytes:3*5*components,planes:[{rowBytes:3*components,bytes:3*5*components}]});
});
