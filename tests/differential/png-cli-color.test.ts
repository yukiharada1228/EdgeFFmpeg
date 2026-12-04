import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngColorSources,pngColorTargets,pngColorStream} from '../helpers/png-cli-color-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
const groups=pngColorSources.flatMap(row=>[false,true].map(scalar=>({...row,scalar})));
it.skipIf(!hasPngCliReferencePin).each(groups)('matches 56 Native PNG $name scalar$scalar color conversions through public commands',async(row)=>{const scalar=row.scalar;
 let comparisons=0;
 for(const interlace of [0,1])for(const target of pngColorTargets)for(const format of ['rawvideo','framecrc']){
  const input=pngColorStream(row,interlace),chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){chunks.push(chunk.slice());},async commit(){},async abort(){chunks.length=0;}};}}});
  const before=[...(scalar?['-cpuflags','0']:[]),'-f','image2pipe','-c:v','png','-framerate','30000/1001'],after=['-frames:v','2','-c:v','rawvideo','-pix_fmt',target,'-bitexact','-f',format],native=spawnSync(binary,['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000}),edge=await api.exec([...before,'-i','/input',...after,'/output']),label=JSON.stringify({name:row.name,interlace,target,scalar,format});
  expect(native.status,label+String(native.stderr)).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);const actual=Buffer.concat(chunks);expect(actual,label).toEqual(native.stdout);if(row.transparency&&target==='rgba'&&format==='rawvideo')expect(Array.from(actual).some((value,index)=>index%4===3&&value===0),label+' includes actual transparent pixels').toBe(true);comparisons++;
 }
 expect(comparisons).toBe(56);
});
