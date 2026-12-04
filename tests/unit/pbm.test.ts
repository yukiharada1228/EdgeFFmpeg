import {it,expect} from 'vitest';
import {decodePbm,encodePbm,inspectPbmHeader,PbmHeaderParser} from '@edge-ffmpeg/avcodec';
import {openPbmStream} from '@edge-ffmpeg/containers';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pbmCase} from '../helpers/pbm-cases.js';
const limits={maxFrameBytes:1048576,maxPacketBytes:1048576},packet=(data:Uint8Array)=>({streamIndex:0,data,pts:9007199254740993n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1});
it('parses PBM tokens incrementally with bounded comments numeric prefixes and one final delimiter',()=>{
 const bytes=Buffer.from('P4\t# comment 123\n+9suffix 3rows\r\n'),parser=new PbmHeaderParser();let result;for(const byte of bytes){result=parser.push(byte);if(result)break;}expect(result).toEqual({type:4,width:9,height:3,rowBytes:2,frameBytes:6,headerBytes:bytes.length-1});expect(()=>new PbmHeaderParser(0)).toThrow('budget');expect(()=>inspectPbmHeader(Buffer.from('P4\n# long\n1 1\n'),{maxHeaderBytes:5})).toThrow('budget');
});
it('owns PBM pixels and exact clocks while preserving P4 tail bits and P1 digit parity',()=>{
 const source=packet(pbmCase(9,9,0).data),frame=decodePbm(source,limits),copy=pngEncoderWire(frame).slice();source.data.fill(0);source.timeBase.num=0n;source.pts=0n;expect(pngEncoderWire(frame)).toEqual(copy);expect(frame.pts).toEqual({value:9007199254740993n,timeBase:{num:1n,den:25n}});
 const ascii=decodePbm(packet(Buffer.from('P1\n3 1\n239')),limits);expect(Array.from(ascii.planes[0]!)).toEqual([0x60]);const encoded=encodePbm(ascii,limits);expect(Buffer.from(encoded.data.subarray(0,7)).toString()).toBe('P4\n3 1\n');expect(encoded.data.at(-1)).toBe(0x60);
});
it('enforces PBM header packet frame storage and abort preflight',()=>{
 const bytes=pbmCase(9,9,0).data;
 for(const data of [Buffer.from('P4\n0 1\nx'),Buffer.from('P4\n1 1'),Buffer.from('P1\n9 9\n1'),bytes.subarray(0,bytes.length-1)])expect(()=>decodePbm(packet(data),limits)).toThrow();
 for(const extra of [{maxPacketBytes:1},{maxFrameBytes:1},{maxHeaderBytes:1}])expect(()=>decodePbm(packet(bytes),{...limits,...extra})).toThrow('budget');
 const frame=pngEncoderFrame('monow',9,9,false,7);for(const extra of [{maxPacketBytes:1},{maxFrameBytes:1},{maxHeaderBytes:1}])expect(()=>encodePbm(frame,{...limits,...extra})).toThrow();frame.linesizes[0]=1;expect(()=>encodePbm(frame,limits)).toThrow('storage');
 const controller=new AbortController(),reason=new Error('stop PBM');controller.abort(reason);expect(()=>decodePbm(packet(bytes),{...limits,signal:controller.signal})).toThrow(reason);
});
it('frames concatenated P4 with bounded reads exact clocks and no next image read after return',async()=>{
 const rows=[pbmCase(3,5,0).data,pbmCase(9,9,1).data],input=Buffer.concat(rows);let maxEnd=0n;
 const handle={size:BigInt(input.length),async readAt(at:bigint,length:number){maxEnd=maxEnd>at+BigInt(length)?maxEnd:at+BigInt(length);return input.subarray(Number(at),Number(at)+Math.min(length,3));}},options={frameRate:{num:30000n,den:1001n},maxPacketBytes:1048576,maxReadBytes:7};
 for await(const row of openPbmStream(handle,options)){expect(Buffer.from(row.data)).toEqual(rows[0]);expect(row.timeBase).toEqual({num:1001n,den:30000n});break;}expect(maxEnd).toBe(BigInt(rows[0]!.length));
 const collected=[];for await(const row of openPbmStream(handle,options))collected.push(row);expect(collected.map(x=>x.pts)).toEqual([0n,1n]);expect(collected.map(x=>Buffer.from(x.data))).toEqual(rows);
});
it('refuses PBM stream truncation and binary or ASCII packet/count budget overflow',async()=>{
 const collect=async(data:Uint8Array,extra={})=>{for await(const row of openPbmStream({size:BigInt(data.length),async readAt(at,length){return data.subarray(Number(at),Number(at)+length);}},{frameRate:{num:25n,den:1n},maxPacketBytes:1048576,maxReadBytes:7,...extra}))void row;};
 const row=pbmCase(9,9,0).data;await expect(collect(row.subarray(0,row.length-1))).rejects.toThrow('raster');await expect(collect(pbmCase(3,5,4).data,{maxPacketBytes:10})).rejects.toThrow('budget');await expect(collect(row,{maxPacketBytes:5})).rejects.toThrow('budget');await expect(collect(Buffer.concat([row,row]),{maxFrames:1})).rejects.toThrow('count');
});
