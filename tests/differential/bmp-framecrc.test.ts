import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {bmpFrameCrcSources,bmpFrameCrcRates,bmpFrameCrcInput,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();const arithmetic=referencePixelArithmetic();
async function compare(input:Uint8Array,before:string[],after:string[],label:string){
 const chunks:Uint8Array[]=[];let commits=0;
 const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});
 const result=await api.exec([...before,'-i','/input',...after,'/output']);
 const native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
 expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(commits,label).toBe(1);expect(Buffer.concat(chunks),label).toEqual(native.stdout);
}
for(const source of bmpFrameCrcSources)for(const scalar of [false,true])for(const rate of bmpFrameCrcRates)it(`matches Native ${source} BMP framecrc at ${rate??'default'} (${scalar?'scalar':'default'})`,async()=>{
 let comparisons=0;
 for(const width of [1,3])for(const codec of ['rawvideo','bmp','copy'] as const)for(const target of codec==='copy'?[null]:[null,...bmpColorTargets])for(const limit of [0,2])for(const bitexact of [false,true]){
  const input=bmpFrameCrcInput(source,width),{before,after}=bmpFrameCrcArguments(rate,codec,target,limit,bitexact,scalar);
  await compare(input,before,after,JSON.stringify({source,width,rate,codec,target,limit,bitexact,scalar}));comparisons++;
 }
 expect(comparisons).toBe(248);
},30000);
for(const source of bmpFrameCrcSources)it(`matches Native default rawvideo encoder for ${source} BMP framecrc`,async()=>{
 let comparisons=0;
 for(const rate of bmpFrameCrcRates)for(const scalar of [false,true])for(const limit of [0,2])for(const bitexact of [false,true]){
  const input=bmpFrameCrcInput(source,3),{before,after}=bmpFrameCrcArguments(rate,null,null,limit,bitexact,scalar);
  await compare(input,before,after,JSON.stringify({source,rate,limit,bitexact,scalar,codec:'implicit'}));comparisons++;
 }
 expect(comparisons).toBe(24);
});
