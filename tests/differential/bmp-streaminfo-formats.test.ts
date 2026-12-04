import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpStreamInfoFormatCases} from '../helpers/bmp-streaminfo-formats.js';
import {bmpFrameCrcRates,bmpFrameCrcArguments} from '../helpers/bmp-framecrc-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
verifyBmpReference();
it('matches Native BMP stream-info completion for 612 bitfield and palette cases',async()=>{
 const cases=bmpStreamInfoFormatCases();expect(cases).toHaveLength(17);let comparisons=0;
 for(const row of cases)for(const rate of bmpFrameCrcRates)for(const limit of [0,1,3])for(const bitexact of [false,true])for(const scalar of [false,true]){
  const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(row.input.length),async readAt(at,length){return row.input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const {before,after}=bmpFrameCrcArguments(rate,'copy',null,limit,bitexact,scalar),edge=await api.exec([...before,'-i','/input',...after,'/output']),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.input,timeout:5000});
  const label=JSON.stringify({name:row.name,rate,limit,bitexact,scalar});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(612);
},30000);
