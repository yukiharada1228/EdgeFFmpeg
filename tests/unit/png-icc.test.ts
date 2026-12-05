import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {deflateSync} from 'node:zlib';
import {decodePng,inspectPngColor,encodePng} from '@edge-ffmpeg/avcodec';
import type {PngIccProfile} from '@edge-ffmpeg/avcodec';
import {pngCase,pngChunk} from '../helpers/png-cases.js';
const metadataModule=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-metadata-1.2.12.wasm.base64','utf8'),'base64'));
const limits={metadataModule,maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:16777216};
const packet=(data:Uint8Array)=>({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
const profile=(data:Uint8Array,name=Buffer.from('profile'))=>pngChunk('iCCP',Buffer.concat([name,Buffer.of(0,0),deflateSync(data)]));
const png=(before:Uint8Array[],after:Uint8Array[]=[])=>{const base=pngCase(3,5,8,2,0,4,false,65536).data;return Buffer.concat([base.subarray(0,33),...before,base.subarray(33,-12),...after,base.subarray(-12)]);};
const word=(n:number)=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;},gamma=pngChunk('gAMA',word(100000)),srgb=pngChunk('sRGB',Buffer.of(0));
it('returns opaque ICC bytes and raw keyword independently owned from the input',async()=>{
 const data=Buffer.of(0,1,255,4),name=Buffer.of(255,128,1),input=png([profile(data,name)]),pending=decodePng(packet(input),limits);input.fill(0);const frame=await pending,icc=frame.metadata.iccProfile as PngIccProfile;expect(icc.data).toEqual(new Uint8Array(data));expect(icc.name).toEqual(new Uint8Array(name));expect(frame.metadata.colorPrimaries).toBe(2);expect(frame.metadata.colorTransfer).toBe(2);
 const next=await decodePng(packet(png([])),limits);expect(next.metadata.iccProfile).toBeUndefined();expect(icc.data).toEqual(new Uint8Array(data));
});
it('distinguishes stream-probe color hints from actual ICC priority and late gamma',async()=>{
 const input=png([profile(Buffer.of(1)),srgb,gamma]),inspection=inspectPngColor(input,{maxPacketBytes:1048576});expect(inspection.metadata.colorPrimaries).toBe(1);expect(inspection.metadata.colorTransfer).toBe(13);
 const fresh=await decodePng(packet(input),limits);expect(fresh.metadata).toMatchObject({colorPrimaries:2,colorTransfer:2,colorRange:2});expect(fresh.metadata.gamma).toBeUndefined();
 const seeded=await decodePng(packet(input),{...limits,colorState:{colorPrimaries:9,colorTransfer:16,gamma:0}});expect(seeded.metadata).toMatchObject({colorPrimaries:9,colorTransfer:16});
 const late=await decodePng(packet(png([profile(Buffer.of(1)),gamma],[gamma])),limits);expect(late.metadata.gamma).toBe('100000/100000');
 const empty=await decodePng(packet(png([profile(Buffer.alloc(0)),srgb,gamma])),limits);expect((empty.metadata.iccProfile as PngIccProfile).data.length).toBe(0);expect(empty.metadata.colorPrimaries).toBe(2);expect(empty.metadata.gamma).toBeUndefined();
});
it('uses the last early profile and gives cICP priority while validating late chunks',async()=>{
 const input=png([profile(Buffer.of(1)),profile(Buffer.of(2,3))],[profile(Buffer.of(4))]),frame=await decodePng(packet(input),limits);expect(Array.from((frame.metadata.iccProfile as PngIccProfile).data)).toEqual([2,3]);
 const late=await decodePng(packet(png([],[profile(Buffer.of(4))])),limits);expect(late.metadata.iccProfile).toBeUndefined();
 const cicp=await decodePng(packet(png([profile(Buffer.of(1)),pngChunk('cICP',Buffer.of(9,17,0,0))])),limits);expect(cicp.metadata.iccProfile).toBeUndefined();expect(cicp.metadata).toMatchObject({colorPrimaries:9,colorTransfer:17,colorRange:1});
 await expect(decodePng(packet(png([pngChunk('cICP',Buffer.of(9,17,0,0))],[pngChunk('iCCP',Buffer.of(0,1))])),limits)).rejects.toThrow('compression method');
});
it('bounds names, all-profile expansion, retained frame data and transient resident bytes',async()=>{
 const data=new Uint8Array(256),input=png([profile(data)]);
 const {metadataModule:omitted,...withoutModule}=limits;void omitted;await expect(decodePng(packet(input),withoutModule)).rejects.toThrow('module is required');
 await expect(decodePng(packet(input),{...limits,maxFrameBytes:45+256+6})).rejects.toThrow('expansion exceeds budget');
 await expect(decodePng(packet(png([profile(data),profile(data)])),{...limits,maxInflatedBytes:48+511})).rejects.toThrow('expansion exceeds budget');
 await expect(decodePng(packet(input),{...limits,maxResidentBytes:8388608})).rejects.toThrow('resident memory');
 const valid=await decodePng(packet(png([profile(data,Buffer.alloc(79,65))])),limits);expect((valid.metadata.iccProfile as PngIccProfile).name.length).toBe(79);
 await expect(decodePng(packet(png([profile(data,Buffer.alloc(80,65))])),limits)).rejects.toThrow('keyword');
 for(const body of [Buffer.alloc(0),Buffer.of(0),Buffer.of(0,0)]){const empty=await decodePng(packet(png([pngChunk('iCCP',body)])),limits);expect((empty.metadata.iccProfile as PngIccProfile).data.length).toBe(0);}
});

const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
it('snapshots borrowed ICC metadata before encoding suspends and releases all leases',async()=>{
 const frame=await decodePng(packet(png([profile(Buffer.of(1,2,3))])),limits),icc=frame.metadata.iccProfile as PngIccProfile;let live=0;const reserve=(bytes:number)=>{live+=bytes;return ()=>{live-=bytes;};};
 const expected=await encodePng(frame,{...limits,module,maxPacketBytes:1048576,reserveExternalMemory:reserve}),pending=encodePng(frame,{...limits,module,maxPacketBytes:1048576,reserveExternalMemory:reserve});icc.data.fill(0);icc.name.fill(0);frame.metadata={};const result=await pending;expect(result.data).toEqual(expected.data);expect(live).toBe(0);
});
it('validates encoder ICC metadata and enforces packet, frame and resident budgets',async()=>{
 const frame=await decodePng(packet(png([profile(Buffer.of(1,2,3))])),limits),base={module,metadataModule,maxFrameBytes:1048576,maxPacketBytes:1048576,reserveExternalMemory:()=>()=>{}};
 const {metadataModule:omitted,...withoutMetadata}=base;void omitted;await expect(encodePng(frame,withoutMetadata)).rejects.toThrow('module is required');
 await expect(encodePng(frame,{...base,maxFrameBytes:54})).rejects.toThrow('frame exceeds budget');await expect(encodePng(frame,{...base,maxPacketBytes:32})).rejects.toThrow('packet exceeds budget');
 for(const value of [null,{}, {data:[1],name:Buffer.of(1)},{data:Buffer.of(1),name:'name'}])await expect(encodePng({...frame,metadata:{iccProfile:value}},base)).rejects.toThrow('ICC');
 let live=0;await expect(encodePng(frame,{...base,reserveExternalMemory:bytes=>{if(bytes>8388608)throw Error('resident cap');live+=bytes;return ()=>{live-=bytes;};}})).rejects.toThrow('resident cap');expect(live).toBe(0);
 for(const level of [0,6]){const controller=new AbortController(),pending=encodePng(frame,{...base,compressionLevel:level,signal:controller.signal,reserveExternalMemory:bytes=>{live+=bytes;return ()=>{live-=bytes;};}});controller.abort(new Error('stop encode'));await expect(pending).rejects.toThrow('stop encode');expect(live).toBe(0);}
 const unnamed=await encodePng({...frame,metadata:{iccProfile:{data:Buffer.of(42)}}},base),decoded=await decodePng(unnamed,limits);expect(Buffer.from((decoded.metadata.iccProfile as PngIccProfile).name).toString()).toBe('icc');
});

it('normalizes empty, missing, terminated and oversized encoder ICC keywords',async()=>{
 const frame=await decodePng(packet(png([])),limits);
 for(const [name,expected] of [[Buffer.alloc(0),Buffer.from('icc')],[Buffer.alloc(100,65),Buffer.alloc(79,65)],[Buffer.from('first\0second'),Buffer.from('first')]] as const){const encoded=await encodePng({...frame,metadata:{iccProfile:{data:Buffer.of(42),name}}},{...limits,module,reserveExternalMemory:()=>()=>{}}),decoded=await decodePng(encoded,limits);expect(Buffer.from((decoded.metadata.iccProfile as PngIccProfile).name)).toEqual(expected);}
});
