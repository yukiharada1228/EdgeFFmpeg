import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();
// When no picture decodes, the CLI configures its filter graph at EOF from the parameters avformat_find_stream_info
// left in the stream (the size and pix_fmt a failed packet set in the codec context) and the framecrc/framemd5 muxer
// writes its header; without them the output Native has opened stays empty.
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-image2-failed-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget:{maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000}});
const put=(name:string,data:Uint8Array|string)=>writeFileSync(join(root,name),data);
let serial=0;
/** Runs one command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output='out',global:readonly string[]=[]):Promise<void>{
  const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${global.join(' ')} ${args.join(' ')}`;
  mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
  const inputs=(base:string)=>args.map((arg,index)=>args[index-1]==='-i'?join(base,arg):arg);
  const run=spawnSync(native,['-v','error','-nostdin','-y','-filter_threads','1',...global,...inputs(root),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
  const result:ExecResult=await api.exec(['-y','-filter_threads','1',...global,...inputs('/'),`/port/${id}/${output}`]);
  const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
  expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
  for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** A BITMAPINFOHEADER BMP whose pixel data is `pixels` (possibly shorter than the picture). */
function bmp(width:number,height:number,depth:number,pixels:number,options:{compression?:number;masks?:readonly number[];palette?:number}={}):Buffer{
  const extra=(options.masks?.length??0)*4+(options.palette??0)*4,offset=54+extra,data=Buffer.alloc(offset+pixels);
  data.write('BM',0,'latin1');data.writeUInt32LE(data.length,2);data.writeUInt32LE(offset,10);data.writeUInt32LE(40,14);
  data.writeInt32LE(width,18);data.writeInt32LE(height,22);data.writeUInt16LE(1,26);data.writeUInt16LE(depth,28);data.writeUInt32LE(options.compression??0,30);
  options.masks?.forEach((mask,index)=>data.writeUInt32LE(mask,54+index*4));
  for(let i=0;i<pixels;i++)data[offset+i]=(i*37)&255;
  return data;
}
/** A GIF89a header with a logical screen and no global palette, followed by `rest`. */
const gif=(width:number,height:number,aspect:number,rest:string)=>{const head=Buffer.alloc(13);head.write('GIF89a',0,'latin1');head.writeUInt16LE(width,6);head.writeUInt16LE(height,8);head[12]=aspect;return Buffer.concat([head,Buffer.from(rest,'latin1')]);};

it('writes the framemd5/framecrc header from the size and pix_fmt a rejected PNM header left',async()=>{
  put('bad.ppm','P6\n4 4\n255\nabc');put('bad.pgm','P5\n4 4\n255\nab');put('bad16.pgm','P5\n6 2\n1000\nab');put('yuv.pgm','P5\n4 6\n255\nab');
  put('bad.pam','P7\nWIDTH 4\nHEIGHT 2\nDEPTH 3\nMAXVAL 255\nTUPLTYPE RGB\nENDHDR\nab');put('bad.pbm','P4\n16 4\na');
  put('ascii.pgm','P2\n2 2\n255\n1 2 3 300\n');put('nosize.ppm','P6\n0 4\n255\nabc');put('magic.ppm','P9\n4 4\n255\n');
  for(const name of ['bad.ppm','bad.pgm','bad16.pgm','bad.pam','bad.pbm','ascii.pgm','nosize.ppm','magic.ppm'])await compare(['-f','image2','-i',name,'-f','framemd5']);
  await compare(['-f','image2','-c:v','pgmyuv','-i','yuv.pgm','-f','framemd5']);
  await compare(['-f','image2','-i','bad.pam','-f','framecrc']);
  await compare(['-f','image2','-i','bad.ppm','-f','rawvideo']);
  await compare(['-f','image2','-i','bad.ppm','-f','framemd5'],'out',['-xerror']);
  await compare(['-f','image2','-i','bad.ppm','-f','framemd5'],'out',['-max_error_rate','1']);
  await compare(['-f','image2','-i','bad.ppm','-bitexact','-f','framecrc']);
  // avformat_find_stream_info stops decoding at the first packet that completes the parameters.
  put('seq001.ppm','P6\n4 4\n255\nabc');put('seq002.ppm','P6\n8 2\n255\nabc');
  put('late001.ppm','P9\n');put('late002.ppm','P6\n6 2\n255\nabc');put('late003.ppm','P6\n2 2\n255\nabc');
  await compare(['-i','seq%03d.ppm','-f','framemd5']);
  await compare(['-i','late%03d.ppm','-f','framemd5']);
},300000);

it('writes the header from the size and pix_fmt bmp_decode_frame set before a truncated raster',async()=>{
  put('bgr24.bmp',bmp(16,16,24,46));put('rgb565.bmp',bmp(16,8,16,30,{compression:3,masks:[0xf800,0x07e0,0x001f]}));
  put('rgb555.bmp',bmp(16,8,16,30));put('bgra.bmp',bmp(5,3,32,10));put('xbgr.bmp',bmp(5,3,32,10,{compression:3,masks:[0xff000000,0xff0000,0xff00]}));
  put('mono.bmp',bmp(16,8,1,3,{palette:2}));put('gray.bmp',bmp(7,5,8,4));put('pal8.bmp',bmp(7,5,8,4,{palette:256}));
  put('masks.bmp',bmp(16,8,16,30,{compression:3,masks:[1,2,3]}));put('nopalette.bmp',bmp(16,8,4,30));put('zero.bmp',bmp(0,8,24,30));
  for(const name of ['bgr24.bmp','rgb565.bmp','rgb555.bmp','bgra.bmp','xbgr.bmp','mono.bmp','gray.bmp','pal8.bmp','masks.bmp','nopalette.bmp','zero.bmp'])await compare(['-f','image2','-i',name,'-f','framemd5']);
  await compare(['-f','image2','-i','rgb565.bmp','-f','framecrc']);
  await compare(['-f','image2','-i','bgr24.bmp','-f','rawvideo']);
  await compare(['-f','image2','-i','bgr24.bmp','-f','framemd5'],'out',['-xerror']);
  put('bmp001.bmp',bmp(0,8,24,30));put('bmp002.bmp',bmp(12,4,24,10));put('bmp003.bmp',bmp(16,16,24,46));
  await compare(['-i','bmp%03d.bmp','-f','framemd5']);
  // A pixel format failure after ff_set_dimensions: the next packet completes the parameters with its own pix_fmt.
  put('mask001.bmp',bmp(16,8,16,30,{compression:3,masks:[1,2,3]}));put('mask002.bmp',bmp(12,4,24,10));
  await compare(['-i','mask%03d.bmp','-f','framemd5']);
},300000);

it('writes the header from the GIF screen size and aspect ratio of a failed keyframe',async()=>{
  put('junk.gif',gif(6,4,0,'\x21\xf9junkjunk'));put('aspect.gif',gif(6,4,49,'X'));put('wide.gif',gif(6,4,200,'X'));put('empty.gif',gif(0,4,0,'X'));
  for(const name of ['junk.gif','aspect.gif','wide.gif','empty.gif'])await compare(['-f','image2','-c:v','gif','-i',name,'-f','framemd5']);
  await compare(['-f','image2','-c:v','gif','-i','aspect.gif','-f','framecrc']);
  await compare(['-f','image2','-c:v','gif','-i','aspect.gif','-f','framemd5'],'out',['-xerror']);
},300000);

it('leaves the output empty for QOI rejections, which fail before the parameters are complete',async()=>{
  const qoi=(width:number,height:number,channels:number,space:number)=>{const data=Buffer.alloc(22);data.write('qoif',0,'latin1');data.writeUInt32BE(width,4);data.writeUInt32BE(height,8);data[12]=channels;data[13]=space;return data;};
  put('channels.qoi',qoi(4,4,5,0));put('space.qoi',qoi(4,4,3,7));put('short.qoi',Buffer.from('qoif'));
  for(const name of ['channels.qoi','space.qoi','short.qoi'])await compare(['-f','image2','-i',name,'-f','framemd5']);
  await compare(['-f','image2','-i','channels.qoi','-f','framemd5'],'out',['-xerror']);
},300000);
