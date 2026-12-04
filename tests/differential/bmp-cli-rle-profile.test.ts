import {it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import type {MediaBackendOptions} from '@edge-ffmpeg/avformat';
import {image} from '../helpers/bmp-fixture.js';
import {readBmpRleProfiles,verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();

it('routes public BMP commands through the configured reference row capacity',async()=>{
 const rows=readBmpRleProfiles();
 // All cached Native profiles exercise malformed partial frames, through public CLI dispatch.
 for(const alignment of [8,16,32,64] as const){
  const selected=rows.filter(row=>row.alignment===alignment);
  expect(selected.length).toBeGreaterThan(0);
  for(const row of selected){
   let state=row.seed;const stream:number[]=[];
   for(let i=0;i<31;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;stream.push(state>>>24);}stream.push(0,1);
   const input=image(row.width,4,row.depth,row.top,stream);
   const configurations:MediaBackendOptions[]=[{bmpRleLineAlignment:alignment}];
   if(alignment===16)configurations.push({numericProfile:'darwin-arm64'});
   if(alignment===64)configurations.push({numericProfile:'linux-x64'},{pixelArithmetic:'x86_64'});
   for(const configuration of configurations){
    const parts:Uint8Array[]=[];let committed=false;
    const api=new FFmpeg({backend:createMediaBackend(configuration),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){parts.push(chunk.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}});
    const result=await api.exec(['-f','image2pipe','-c:v','bmp','-i','/input','-frames:v','1','-c:v','rawvideo','-f','rawvideo','/output']);
    expect(result.exitCode,JSON.stringify({row,configuration,result})).toBe(0);expect(committed).toBe(true);
    expect(createHash('sha256').update(Buffer.concat(parts)).digest('hex'),JSON.stringify({row,configuration})).toBe(row.sha256);
   }
  }
 }
});

it('rejects invalid BMP reference profiles during backend construction',()=>{
 expect(()=>createMediaBackend({bmpRleLineAlignment:7 as 8})).toThrow('Invalid BMP RLE alignment profile');
});
