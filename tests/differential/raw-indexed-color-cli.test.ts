import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpColorTargets} from '../helpers/bmp-color-cases.js';
import {indexedColorSources,indexedColorSelections,rawIndexedColorInput} from '../helpers/raw-indexed-color-cases.js';
import {verifyBmpReference} from '../helpers/bmp-corpus.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
verifyBmpReference();
const arithmetic=referencePixelArithmetic();
for(const source of indexedColorSources)for(const scalar of [false,true])it(`matches Native ${source} raw input conversion, framecrc and time selection (${scalar?'scalar':'default'})`,async()=>{
 let comparisons=0;
 for(const width of [3,8,17])for(const target of bmpColorTargets)for(const selection of indexedColorSelections)for(const muxer of ['rawvideo','framecrc']){
  const input=rawIndexedColorInput(source,width,3),parts:Uint8Array[]=[];let commits=0;
  const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(chunk){parts.push(chunk.slice());},async commit(){commits++;},async abort(){parts.length=0;}};}}});
  const before=[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x3`,'-framerate','30000/1001',...selection.before],after=['-pix_fmt',target,...selection.after,'-c:v','rawvideo','-bitexact','-f',muxer];
  const result=await api.exec([...before,'-i','/input',...after,'/output']);
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input,timeout:5000});
  const label=JSON.stringify({source,width,target,selection:selection.name,muxer,scalar});
  expect(native.status,label+String(native.stderr)).toBe(0);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(commits,label).toBe(1);expect(Buffer.concat(parts),label).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(420);
},30000);
