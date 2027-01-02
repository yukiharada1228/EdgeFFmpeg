import {it,expect} from 'vitest';
import {probeBmpHeader} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpFrameCrcCopyErrorInput} from '../helpers/bmp-framecrc-copy-errors.js';
import {bmpStreamInfoInput} from '../helpers/bmp-streaminfo-cases.js';
const packet=(data:Uint8Array)=>({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
it('distinguishes preserved, reset and established BMP decoder metadata',()=>{
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(26,0,2)),{maxPacketBytes:4096})).toEqual({width:0,height:0,dimensionsUpdated:false,pixelFormatKnown:false,pixelFormat:null});
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(18,0,4)),{maxPacketBytes:4096})).toEqual({width:0,height:0,dimensionsUpdated:true,pixelFormatKnown:false,pixelFormat:null});
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(28,0,2)),{maxPacketBytes:4096})).toEqual({width:3,height:3,dimensionsUpdated:true,pixelFormatKnown:false,pixelFormat:null});
 expect(probeBmpHeader(packet(bmpFrameCrcCopyErrorInput(30,3,4)),{maxPacketBytes:4096})).toEqual({width:3,height:3,dimensionsUpdated:true,pixelFormatKnown:true,pixelFormat:'bgr24'});
});
it('names the pix_fmt bmp_decode_frame assigns for each depth, compression, mask set and palette',()=>{
 /** A BITMAPINFOHEADER (or V4 with alpha mask) header with masks and an optional palette, no pixel data needed. */
 const header=(depth:number,compression:number,masks:readonly number[]=[],alpha=0,palette=0)=>{
  const size=alpha?108:40,offset=14+size+palette*4,data=new Uint8Array(offset+64),view=new DataView(data.buffer);
  data[0]=0x42;data[1]=0x4d;view.setUint32(2,data.length,true);view.setUint32(10,offset,true);view.setUint32(14,size,true);
  view.setInt32(18,4,true);view.setInt32(22,2,true);view.setUint16(26,1,true);view.setUint16(28,depth,true);view.setUint32(30,compression,true);
  masks.forEach((mask,index)=>view.setUint32(54+index*4,mask,true));if(alpha)view.setUint32(66,alpha,true);
  return packet(data);
 };
 // bmp.c's switch, restated case by case.
 const cases:[Parameters<typeof header>,string|null][]=[
  [[24,0],'bgr24'],[[32,0],'bgra'],[[16,0],'rgb555le'],[[8,0],'gray'],[[8,0,[],0,256],'pal8'],[[4,0,[],0,16],'pal8'],[[1,0,[],0,2],'pal8'],[[4,0],null],
  [[32,3,[0xff000000,0xff0000,0xff00]],'0bgr'],[[32,3,[0xff000000,0xff0000,0xff00],0xff],'abgr'],[[32,3,[0xff0000,0xff00,0xff]],'bgr0'],[[32,3,[0xff0000,0xff00,0xff],1],'bgra'],
  [[32,3,[0xff00,0xff0000,0xff000000]],'0rgb'],[[32,3,[0xff00,0xff0000,0xff000000],1],'argb'],[[32,3,[0xff,0xff00,0xff0000]],'rgb0'],[[32,3,[0xff,0xff00,0xff0000],1],'rgba'],
  [[32,3,[1,2,3]],null],[[16,3,[0xf800,0x07e0,0x001f]],'rgb565le'],[[16,3,[0x7c00,0x03e0,0x001f]],'rgb555le'],[[16,3,[0x0f00,0x00f0,0x000f]],'rgb444le'],[[16,3,[1,2,3]],null],[[16,1],null],
 ];
 for(const [args,format] of cases){const probe=probeBmpHeader(header(...args),{maxPacketBytes:4096});expect(probe.pixelFormat,JSON.stringify(args)).toBe(format);expect(probe.pixelFormatKnown,JSON.stringify(args)).toBe(format!==null);expect([probe.width,probe.height]).toEqual([4,2]);}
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
