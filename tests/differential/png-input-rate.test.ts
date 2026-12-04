import {pngInputRates} from '../helpers/png-input-rate-cases.js';
import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngCase,pngFormats} from '../helpers/png-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
const groups=['image2pipe','png_pipe','auto'].flatMap(route=>pngInputRates.flatMap(setting=>pngFormats.flatMap(([type,depth])=>['rawvideo','copy'].map(codec=>({route,setting,type,depth,codec})))));
it.skipIf(!hasPngCliReferencePin).each(groups)('matches 24 PNG input rate $setting.name against Native image2pipe output for $route c$type depth$depth $codec limits and complete framecrc',async({route,setting,type,depth,codec})=>{
 let comparisons=0;
 for(const interlace of [0,1])for(const rate of ['25'])for(const format of ['rawvideo','framecrc'])for(const limit of [0,2,null])for(const bitexact of [false,true]){
  const rows=[0,1,2].map(f=>pngCase(3,5,depth,type,interlace,f,false,7,false,f).data),input=new Uint8Array(rows.reduce((n,r)=>n+r.length,0));let at=0;for(const row of rows){input.set(row,at);at+=row.length;}
  const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const before=[...(route==='auto'?[]:route==='png_pipe'?['-f','png_pipe']:['-f','image2pipe','-c:v','png']),'-framerate',rate,...setting.options],after=[...(limit===null?[]:['-frames:v',String(limit)]),'-c:v',codec,...(bitexact?['-bitexact']:[]),'-f',format],native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-framerate',route==='auto'?(codec==='copy'?setting.generic:setting.decoded):'25',...(route==='auto'?[]:setting.options),'-i','pipe:0',...(route==='auto'&&codec==='copy'&&setting.decoded!=='25'?['-r',setting.decoded]:[]),...after,'pipe:1'],{input,timeout:5000}),edge=await api.exec([...before,'-i','/input',...after,'/output']),label=JSON.stringify({type,depth,interlace,rate,codec,format,limit,bitexact});
  expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.concat(chunks),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(24);
});
