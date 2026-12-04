import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngCase,pngFormats} from '../helpers/png-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
const groups=['auto','png_pipe'].flatMap(route=>pngFormats.flatMap(([type,depth])=>['rawvideo','copy'].map(codec=>({route,type,depth,codec}))));
it.skipIf(!hasPngCliReferencePin).each(groups)('matches 72 Native image2pipe PNG output for $route c$type depth$depth $codec limits and complete framecrc',async({route,type,depth,codec})=>{
 let comparisons=0;
 for(const interlace of [0,1])for(const rate of ['25','30000/1001','1+2'])for(const format of ['rawvideo','framecrc'])for(const limit of [0,2,null])for(const bitexact of [false,true]){
  const rows=[0,1,2].map(f=>pngCase(3,5,depth,type,interlace,f,false,7,false,f).data),input=new Uint8Array(rows.reduce((n,r)=>n+r.length,0));let at=0;for(const row of rows){input.set(row,at);at+=row.length;}
  const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const before=[...(route==='auto'?[]:['-f','png_pipe']),'-framerate',rate],after=[...(limit===null?[]:['-frames:v',String(limit)]),'-c:v',codec,...(bitexact?['-bitexact']:[]),'-f',format],native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-framerate',rate,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000}),edge=await api.exec([...before,'-i','/input',...after,'/output']),label=JSON.stringify({type,depth,interlace,rate,codec,format,limit,bitexact});
  expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(72);
});
