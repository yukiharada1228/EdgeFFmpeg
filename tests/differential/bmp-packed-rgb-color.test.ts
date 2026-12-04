import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {encodeBmp} from '@edge-ffmpeg/avcodec';
import {packedRgbFormats,packedRgbFrame} from '../helpers/packed-rgb-cases.js';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();
for(const format of packedRgbFormats)for(const scalar of [false,true])it(`matches Native ${format} BMP input color conversion (${scalar?'scalar':'default'})`,async()=>{
 let comparisons=0;
 for(const width of [1,2,3,8,17,32,257])for(const height of [1,3])for(const target of bmpColorTargets)for(const codec of ['rawvideo','bmp']){
  const input=encodeBmp(packedRgbFrame(format,width,height),{maxFrameBytes:65536,maxPacketBytes:65536}).data,parts:Uint8Array[]=[];let committed=false;
  const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){parts.push(chunk.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}});
  const prefix=scalar?['-cpuflags','0']:[],options=['-frames:v','1','-pix_fmt',target,'-c:v',codec,'-f',codec==='bmp'?'image2pipe':'rawvideo'];
  const result=await api.exec([...prefix,'-f','image2pipe','-c:v','bmp','-i','/input',...options,'/output']);
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...prefix,'-f','image2pipe','-c:v','bmp','-i','pipe:0',...options,'pipe:1'],{input,timeout:5000});
  const label=JSON.stringify({format,width,height,target,codec,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(committed,label).toBe(true);expect(Buffer.concat(parts),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(392);
},30000);
