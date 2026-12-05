import {it,expect} from 'vitest';
import {probeBmpHeader} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpFrameCrcCopyErrorInput} from '../helpers/bmp-framecrc-copy-errors.js';
import {bmpStreamInfoInput} from '../helpers/bmp-streaminfo-cases.js';
const packet=(data:Uint8Array)=>({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
it('distinguishes preserved, reset and established BMP decoder metadata',()=>{
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(26,0,2)),{maxPacketBytes:4096})).toEqual({width:0,height:0,dimensionsUpdated:false,pixelFormatKnown:false});
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(18,0,4)),{maxPacketBytes:4096})).toEqual({width:0,height:0,dimensionsUpdated:true,pixelFormatKnown:false});
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(28,0,2)),{maxPacketBytes:4096})).toEqual({width:3,height:3,dimensionsUpdated:true,pixelFormatKnown:false});
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(30,3,4)),{maxPacketBytes:4096})).toEqual({width:3,height:3,dimensionsUpdated:true,pixelFormatKnown:true});
});
it('does not scan metadata beyond parser lookahead once the first BMP parameters are complete',async()=>{
 const input=bmpStreamInfoInput(0,1,'good-bad-bad'),length=new DataView(input.buffer).getUint32(2,true),lookahead=length+18;let maxEnd=0,commits=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,size){const end=Math.min(Number(at)+size,lookahead);if(Number(at)>=lookahead)throw Error('unnecessary metadata read');maxEnd=Math.max(maxEnd,end);return input.subarray(Number(at),end);}};},async openWrite(){return {async write(){},async commit(){commits++;},async abort(){}};}}});
 const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-c:v','copy','-frames:v','0','-f','framecrc','/output']);
 expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(commits).toBe(1);expect(maxEnd).toBe(lookahead);
});
it('cancels BMP prefix metadata probing before provisioning output',async()=>{
 const input=bmpStreamInfoInput(0,1,'bad-bad-good'),length=new DataView(input.buffer).getUint32(2,true),controller=new AbortController();let writers=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,size){if(at>=BigInt(length))controller.abort(new Error('cancelled prefix probe'));return input.subarray(Number(at),Number(at)+Math.min(size,17));}};},async openWrite(){writers++;throw Error('must not open output');}}});
 const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-c:v','copy','-f','framecrc','/output'],{signal:controller.signal});
 expect(result.exitCode).not.toBe(0);expect(result.outputs).toHaveLength(0);expect(writers).toBe(0);
});
