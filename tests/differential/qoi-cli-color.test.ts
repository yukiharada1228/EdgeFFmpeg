import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {qoiCliStream} from '../helpers/qoi-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic();
async function compare(bytes:Uint8Array,before:string[],after:string[],label:string){const native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:bytes,timeout:5000,maxBuffer:2097152}),chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(part){chunks.push(new Uint8Array(part));},async commit(){},async abort(){chunks.length=0;}};}}}),actual=await api.exec([...before,'-i','/input',...after,'/output']);expect(native.status,label+String(native.stderr)).toBe(0);expect(actual.exitCode,label+JSON.stringify(actual.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);}
it.each(['rgb24','rgba','bgr24','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gray','gbrp','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','rgb555le','rgb565le','rgb444le','rgb8','bgr8','rgb4_byte','bgr4_byte','pal8','monob'])('matches Native QOI raw %s encoder negotiation and explicit output formats',async pixel=>{
 let count=0;for(const scalar of [false,true])for(const size of [3,9])for(const target of [null,'rgb24','rgba','bgra','gray'])for(const alpha of pixel==='pal8'?[false,true]:[false]){const frame=pngEncoderFrame(pixel,size,5,alpha),input=pngEncoderWire(frame),before=[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',pixel,'-s',`${size}x5`],after=['-c:v','qoi',...(target?['-pix_fmt',target]:[]),'-frames:v','1','-bitexact','-f','image2pipe'];await compare(input,before,after,JSON.stringify({pixel,scalar,size,target,alpha}));count++;}expect(count).toBe(pixel==='pal8'?40:20);
});
it.each(['rgb24','rgba'])('matches Native decoded QOI %s conversion into all bounded 8-bit layouts',async pixel=>{
 let count=0;for(const scalar of [false,true])for(const target of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','gray','yuv420p','yuva420p','yuv422p','yuv444p','nv12','nv21'])for(const format of ['rawvideo','framecrc']){const input=qoiCliStream(pixel as 'rgb24'|'rgba'),before=[...(scalar?['-cpuflags','0']:[]),'-f','image2pipe','-c:v','qoi'],after=['-c:v','rawvideo','-pix_fmt',target,'-bitexact','-f',format];await compare(input,before,after,JSON.stringify({pixel,scalar,target,format}));count++;}expect(count).toBe(56);
});
