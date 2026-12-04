import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpFrameCrcCopyErrors,bmpFrameCrcCopyErrorInput} from '../helpers/bmp-framecrc-copy-errors.js';
import {bmpFrameCrcRates,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
for(const [offset,value,kind]of bmpFrameCrcCopyErrors)it(`matches Native BMP framecrc copy metadata after header mutation ${offset}=${value}`,async()=>{
 let comparisons=0;
 for(const rate of bmpFrameCrcRates)for(const limit of [0,1,2])for(const bitexact of [false,true])for(const scalar of [false,true]){
  const input=bmpFrameCrcCopyErrorInput(offset,value,kind),chunks:Uint8Array[]=[];
  const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const {before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar),result=await api.exec([...before,'-i','/input',...after,'/output']);
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const label=JSON.stringify({offset,value,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(36);
});
it('matches Native valid BMP framecrc copy across all source headers',async()=>{
 const {bmpFrameCrcSources,bmpFrameCrcInput}=await import('../helpers/bmp-framecrc-cases.js');let comparisons=0;
 for(const source of bmpFrameCrcSources)for(const width of [1,3])for(const rate of bmpFrameCrcRates)for(const limit of [0,2])for(const bitexact of [false,true])for(const scalar of [false,true]){
  const input=bmpFrameCrcInput(source,width),chunks:Uint8Array[]=[];
  const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const {before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar),result=await api.exec([...before,'-i','/input',...after,'/output']),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const label=JSON.stringify({source,width,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(384);
},30000);
