import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {resizeVideoFrame} from '@edge-ffmpeg/swscale';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {hasPngFilterReference,verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const available=hasPngFilterReference(),binary=available?verifyPngFilterReference():'';
const profiles=[8,9,10,11,12,22,256].flatMap(primary=>[1,4,5,8,13,16,17,18].map(transfer=>({name:`primaries${primary} transfer${transfer}`,primary,transfer})));
function compare(primary:number,transfer:number,format:string,width:number,height:number,source='monob',sourceWidth=7){
 const frame=pngEncoderFrame(source,sourceWidth,5,false,3);frame.metadata={colorPrimaries:primary,colorTransfer:transfer,colorSpace:0,colorRange:2};
 const native=spawnSync(binary,['-v','error','-cpuflags','0','-f','rawvideo','-pixel_format',source,'-video_size',sourceWidth+'x5','-color_primaries',String(primary),'-color_trc',String(transfer),'-i','pipe:0','-frames:v','1','-vf',`scale=${width}:${height}`,'-pix_fmt',format,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:pngEncoderWire(frame),timeout:10000,maxBuffer:1048576});
 expect(native.status,String(native.stderr)).toBe(0);const actual=resizeVideoFrame(frame,width,height,{outputPixelFormat:format,maxFrameBytes:1048576,maxStateBytes:1048576,arithmetic:process.arch==='arm64'?'aarch64':'x86_64'});expect(Buffer.from(pngEncoderWire(actual)),`${primary}/${transfer} ${source} ${format} ${width}x${height}`).toEqual(native.stdout);
}
it.skipIf(!available).each(profiles)('maps monochrome through Native relative colorimetry $name',row=>compare(row.primary,row.transfer,'rgb48be',7,5));
it.skipIf(!available).each(['rgb24','rgb48be','rgba64be','pal8','yuv420p','yuv444p'])('maps monochrome before Native resize and %s output',format=>{for(const source of ['monob','monow'])for(const sourceWidth of [7,8])for(const [width,height]of [[3,3],[9,11]])compare(9,17,format,width!,height!,source,sourceWidth);},60000);
