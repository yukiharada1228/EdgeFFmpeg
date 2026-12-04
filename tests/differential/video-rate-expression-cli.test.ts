import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {videoRateExpressionCliCases} from '../helpers/video-rate-expression-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
it.each([1,4,18,48])('matches 72 Native expression video-rate clocks through rawvideo encode and copy with %i input frames',async(inputFrames)=>{
 let comparisons=0;
 for(const rate of videoRateExpressionCliCases)for(const codec of ['rawvideo','copy'])for(const format of ['rawvideo','framecrc']){
  const input=Uint8Array.from({length:27*inputFrames},(_,i)=>(i*37+29)&255);
  const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const before=['-f','rawvideo','-pixel_format','bgr24','-video_size','3x3','-framerate',rate],after=['-frames:v','2','-c:v',codec,...(codec==='rawvideo'?['-pix_fmt','rgba']:[]),'-bitexact','-f',format],edge=await api.exec([...before,'-i','/input',...after,'/output']),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const label=JSON.stringify({inputFrames,rate,codec,format});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(72);
});
