import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpFrameCrcCopyErrors} from '../helpers/bmp-framecrc-copy-errors.js';
import {bmpStreamInfoOrders,bmpStreamInfoInput} from '../helpers/bmp-streaminfo-cases.js';
import {bmpFrameCrcRates,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
for(const [first,[offset,value]]of bmpFrameCrcCopyErrors.entries())it(`matches Native BMP stream-info transitions after prefix ${offset}=${value}`,async()=>{
 let comparisons=0;
 for(let second=0;second<bmpFrameCrcCopyErrors.length;second++)for(const order of bmpStreamInfoOrders){
  const input=bmpStreamInfoInput(first,second,order);
  for(const rate of bmpFrameCrcRates)for(const limit of [0,1,3])for(const bitexact of [false,true])for(const scalar of [false,true]){
   const chunks:Uint8Array[]=[];let commits=0;
   const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});
   const {before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar),edge=await api.exec([...before,'-i','/input',...after,'/output']),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
   const label=JSON.stringify({first,second,order,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(commits).toBe(1);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
  }
 }
 expect(comparisons).toBe(1296);
},60000);
