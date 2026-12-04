import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {encodeQoi,decodeQoi} from '@edge-ffmpeg/avcodec';
import {qoiOptions,qoiFrame,qoiVisible,qoiPacket,qoiPatterns} from '../helpers/qoi-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])it.each(qoiPatterns)(`matches Native QOI ${pixel} linear${linear} packets and decoded pixels for %s`,pattern=>{
 let count=0;for(const [width,height]of [[1,1],[3,5],[61,1],[62,1],[63,2],[127,3]])for(const padding of [0,7]){
  const frame=qoiFrame(pixel,width!,height!,pattern,padding,linear),visible=qoiVisible(frame),encoded=encodeQoi(frame,qoiOptions),native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','rawvideo','-pixel_format',pixel,'-s',`${width}x${height}`,...(linear?['-color_trc','linear']:[]),'-i','pipe:0','-frames:v','1','-c:v','qoi','-f','image2pipe','pipe:1'],{input:visible,timeout:5000,maxBuffer:2097152}),label=JSON.stringify({pixel,width,height,pattern,padding,linear});
  expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(encoded.data),label).toEqual(native.stdout);
  const decoded=decodeQoi(qoiPacket(native.stdout),qoiOptions),raw=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','qoi','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',pixel,'-f','rawvideo','pipe:1'],{input:native.stdout,timeout:5000,maxBuffer:2097152});
  expect(raw.status,label+String(raw.stderr)).toBe(0);expect(Buffer.from(decoded.planes[0]!),label).toEqual(raw.stdout);expect(decoded.planes[0]!,label).toEqual(visible);expect(decoded.metadata).toEqual(frame.metadata);count++;
 }expect(count).toBe(12);
});
