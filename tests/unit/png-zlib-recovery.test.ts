import {it,expect} from 'vitest';
import {decodePng,PngDataError,pngZlibHeaderRejected} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {zlibPacket,pngBadZlib} from '../helpers/png-zlib-recovery-cases.js';
import {pngChunk,joinPngChunks} from '../helpers/png-cases.js';
const options={maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304},packet=(data:Uint8Array)=>({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
it.each(Object.keys(pngBadZlib))('exposes typed owned zlib rejection and parameter-only description %s',async kind=>{
 const data=zlibPacket(kind,0,true,true);expect(pngZlibHeaderRejected(data)).toBe(true);let failure:unknown;try{await decodePng(packet(data),options);}catch(error){failure=error;}expect(failure).toBeInstanceOf(PngDataError);expect((failure as PngDataError).frameParameters).toMatchObject({width:3,height:2,pixelFormat:'rgba'});expect((failure as PngDataError).frameParameters).not.toHaveProperty('planes');
});
it.each(Object.keys(pngBadZlib))('enforces resource and cancellation guards before compressed-data rejection %s',async kind=>{
 const data=zlibPacket(kind),controller=new AbortController();controller.abort(new Error('stop-zlib'));
 await expect(decodePng(packet(data),{...options,signal:controller.signal})).rejects.toThrow('stop-zlib');
 for(const limits of [{maxFrameBytes:1},{maxPacketBytes:1},{maxInflatedBytes:1},{maxResidentBytes:1}]){let failure:unknown;try{await decodePng(packet(data),{...options,...limits});}catch(error){failure=error;}expect(failure).toBeInstanceOf(Error);expect(failure).not.toBeInstanceOf(PngDataError);}
});
it.each(Object.keys(pngBadZlib))('rolls back staged PNG output when zlib failure also exceeds raster budget %s',async kind=>{
 const good=zlibPacket('V'),bad=zlibPacket(kind);new DataView(bad.buffer).setUint32(16,1024);new DataView(bad.buffer).setUint32(20,1024);const bytes=Uint8Array.from([...good,...bad]);let writes=0,commits=0,aborts=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxPendingPackets:8,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,n){return bytes.slice(Number(at),Number(at)+n);}};},async openWrite(){return {async write(){writes++;},async commit(){commits++;},async abort(){aborts++;}};}}}),result=await api.exec(['-f','image2pipe','-c:v','png','-i','/input','-c:v','rawvideo','-f','framecrc','/output']);expect(result.exitCode).toBe(1);expect(result.outputs).toEqual([]);expect(writes).toBeGreaterThan(0);expect(commits).toBe(0);expect(aborts).toBeGreaterThan(0);expect(result.diagnostics.some(d=>d.code==='decode-error')).toBe(false);
});
it.each(['short','dictionary','critical','ancillary','end','good'])('leaves unproven zlib %s input outside the definite rejection classifier',kind=>{
 const good=zlibPacket('V'),bad=zlibPacket('check'),header=pngChunk('IHDR',bad.slice(16,29)),idat=pngChunk('IDAT',Uint8Array.from(kind==='dictionary'?[120,32]:[120])),end=pngChunk('IEND',new Uint8Array());const data=kind==='good'?good:kind==='critical'||kind==='ancillary'?joinPngChunks([header,pngChunk(kind==='critical'?'WHAT':'tEXt',new Uint8Array()),pngChunk('IDAT',Uint8Array.from(pngBadZlib.check)),end]):kind==='end'?bad.slice(0,-12):joinPngChunks([header,idat,end]);expect(pngZlibHeaderRejected(data)).toBe(false);
});
