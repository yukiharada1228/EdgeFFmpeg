import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {canConvertPixelFormat,canResizePixelFormat,convertVideoFrame,resizeVideoFrame} from '@edge-ffmpeg/swscale';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary=resolve('.build/reference/ffmpeg'),formats=['ya8','gray','pal8','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','rgb8','bgr8','rgb4_byte','bgr4_byte','monob','monow'];
const pairs=formats.flatMap(format=>format==='pal8'?[{source:format,destination:format}]:[{source:format,destination:'pal8'},{source:'pal8',destination:format}]).filter(row=>canConvertPixelFormat(row.source,row.destination));
it.each(pairs.flatMap(row=>(['scalar',referencePixelArithmetic()] as const).map(arithmetic=>({...row,arithmetic}))))('matches complete Native PAL8 $arithmetic conversion and resize $source to $destination',({source,destination,arithmetic})=>{
 let count=0;for(const [width,height]of [[5,3],[8,6]])for(const [outWidth,outHeight]of [[width!,height!],[7,9],[2,3]]){
  if((width!==outWidth||height!==outHeight)&&!canResizePixelFormat(source,destination))continue;
  const layout=pixelLayout(source,width!,height!),bytes=Uint8Array.from({length:layout.bytes},(_,i)=>[0,1,127,128,254,255,(i*37+13)&255][i%7]!),packet={streamIndex:0,data:bytes,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1},frame=decodeRawVideo(packet,{width:width!,height:height!,pixelFormat:source},{maxFrameBytes:65536}),options={maxFrameBytes:65536,maxStateBytes:65536,arithmetic,outputPixelFormat:destination};
  const actual=encodeRawVideo(width===outWidth&&height===outHeight?convertVideoFrame(frame,destination,options):resizeVideoFrame(frame,outWidth!,outHeight!,options),{num:25n,den:1n},{maxFrameBytes:65536}).data;
  const native=spawnSync(binary,['-v','error',...(arithmetic==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-vf',`scale=${outWidth}:${outHeight}`,'-pix_fmt',destination,'-frames:v','1','-f','rawvideo','pipe:1'],{input:bytes,timeout:5000}),label=`${source}/${destination}/${width}x${height}->${outWidth}x${outHeight}`;
  expect(native.status,label+String(native.stderr)).toBe(0);expect(Buffer.from(actual),label).toEqual(native.stdout);count++;
 }expect(count).toBeGreaterThan(0);
});
