import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngCrcCases,pngCrcStream,pngCrcOutputs} from '../helpers/png-cli-crc-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
it.skipIf(!hasPngCliReferencePin).each(pngCrcCases)('matches 24 Native PNG CLI default CRC and copy cases after %s CRC damage',async(type)=>{
 const input=pngCrcStream(type);let comparisons=0;
 for(const {codec,format}of pngCrcOutputs)for(const limit of [0,2,null]){
  const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const before=['-f','image2pipe','-c:v','png'],after=[...(limit===null?[]:['-frames:v',String(limit)]),...(codec===null?[]:['-c:v',codec]),'-bitexact','-f',format],native=spawnSync(binary,['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000}),edge=await api.exec([...before,'-i','/input',...after,'/output']),label=JSON.stringify({type,codec,format,limit});expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(24);
});
