import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpFrameCrcInput} from '../helpers/bmp-framecrc-cases.js';
import {videoRateExpressionCliCases} from '../helpers/video-rate-expression-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
it.each(['rawvideo','bmp','copy'] as const)('matches 72 Native expression-rate BMP %s outputs',async(codec)=>{
 let comparisons=0;
 for(const rate of videoRateExpressionCliCases)for(const limit of [0,2])for(const bitexact of [false,true]){
  const input=bmpFrameCrcInput('bgr24',3);
  const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const before=['-f','image2pipe','-c:v','bmp','-framerate',rate],after=['-frames:v',String(limit),'-c:v',codec,...(codec==='rawvideo'?['-pix_fmt','rgba']:[]),...(bitexact?['-bitexact']:[]),'-f','framecrc'],edge=await api.exec([...before,'-i','/input',...after,'/output']),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const label=JSON.stringify({rate,codec,limit,bitexact});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(72);
});
