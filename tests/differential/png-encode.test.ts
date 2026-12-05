import {pngReservedColorCases,pngReservedColorInput} from '../helpers/png-reserved-color.js';
import {pngColorPrimaries,pngColorTransfers,pngColorFormatCases,pngColorArgs} from '../helpers/png-color-cases.js';
import {pngEncoderHeaderCases} from '../helpers/png-encode-options.js';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {encodePng} from '@edge-ffmpeg/avcodec';
import {pngEncoderFormats,pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'',module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches complete Native PNG encoding for %s across levels predictors and Adam7',async format=>{
 let comparisons=0,live=0;const reserveExternalMemory=(size:number)=>{live+=size;return()=>{live-=size;};};
 for(const [width,height]of [[1,1],[3,5],[9,9],[257,9]])for(const alpha of format==='pal8'?[false,true]:[false])for(const interlace of [false,true])for(const prediction of [0,1,2,3,4,5] as const)for(const level of [-1,0,9]){
  const frame=pngEncoderFrame(format,width!,height!,alpha,7),actual=await encodePng(frame,{module,maxFrameBytes:1048576,maxPacketBytes:1048576,compressionLevel:level,prediction,interlace,reserveExternalMemory}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-c:v','png','-pred',String(prediction),'-compression_level',String(level),...(interlace?['-flags','+ildct']:[]),'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(actual.data),`${format} ${width}x${height} a${alpha} i${interlace} p${prediction} l${level}`).toEqual(native.stdout);expect(live).toBe(0);comparisons++;
 }
 expect(comparisons).toBe(format==='pal8'?288:144);
},30000);

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s physical headers aspect significance and compression clipping',async format=>{
 for(const row of pngEncoderHeaderCases){
  const frame=pngEncoderFrame(format,9,9,true),actual=await encodePng(frame,{module,maxFrameBytes:1048576,maxPacketBytes:1048576,reserveExternalMemory:()=>()=>{},...row.options}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size','9x9','-i','pipe:0','-frames:v','1','-c:v','png',...row.args,'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(actual.data),format+' '+row.name).toEqual(native.stdout);
 }
});

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s linear transfer metadata without changing samples',async format=>{
 for(const interlace of [false,true])for(const level of [-1,0,9]){
  const frame=pngEncoderFrame(format,9,9,true),actual=await encodePng({...frame,metadata:{colorTransfer:'linear'}},{module,maxFrameBytes:1048576,maxPacketBytes:1048576,compressionLevel:level,interlace,reserveExternalMemory:()=>()=>{}}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size','9x9','-color_trc','linear','-i','pipe:0','-frames:v','1','-c:v','png','-compression_level',String(level),...(interlace?['-flags','+ildct']:[]),'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(actual.data),format+' '+interlace+' '+level).toEqual(native.stdout);
 }
});

it.skipIf(!hasPngEncoderReferencePin).each(pngColorPrimaries)('matches Native PNG color tags for primaries %s',async colorPrimaries=>{
 for(const colorTransfer of pngColorTransfers)for(const colorRange of [0,1,2]){
  const metadata={colorPrimaries,colorTransfer,colorRange};const frame=pngEncoderFrame('rgb24',3,5),actual=await encodePng({...frame,metadata},{module,maxFrameBytes:1048576,maxPacketBytes:1048576,reserveExternalMemory:()=>()=>{}}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format','rgb24','-video_size','3x5',...pngColorArgs(metadata),'-i','pipe:0','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(actual.data),JSON.stringify(metadata)).toEqual(native.stdout);
 }
},60000);

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s color tags with Adam7 and palette alpha',async format=>{
 for(const metadata of pngColorFormatCases)for(const interlace of [false,true]){
  const frame=pngEncoderFrame(format,9,9,true),actual=await encodePng({...frame,metadata},{module,maxFrameBytes:1048576,maxPacketBytes:1048576,interlace,prediction:5,compressionLevel:9,dpi:72,bitsPerRawSample:4,reserveExternalMemory:()=>()=>{}}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',format,'-video_size','9x9',...pngColorArgs(metadata),'-i','pipe:0','-frames:v','1','-c:v','png','-pred','5','-compression_level','9','-dpi','72','-bits_per_raw_sample','4',...(interlace?['-flags','+ildct']:[]),'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000,maxBuffer:2097152});
  expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(actual.data),JSON.stringify(metadata)).toEqual(native.stdout);
 }
},60000);

it.skipIf(!hasPngEncoderReferencePin).each(pngEncoderFormats)('matches Native PNG %s reserved color frame enums from cICP decoding',async format=>{
 for(const metadata of pngReservedColorCases){const frame=pngEncoderFrame(format,9,9,true),input=await pngReservedColorInput(frame,module,metadata),actual=await encodePng({...frame,metadata},{module,maxFrameBytes:1048576,maxPacketBytes:1048576,reserveExternalMemory:()=>()=>{}}),native=spawnSync(binary,['-v','error','-threads:v','1','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-pix_fmt',format,'-c:v','png','-f','image2pipe','pipe:1'],{input,timeout:5000,maxBuffer:2097152});expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(actual.data),format+' '+JSON.stringify(metadata)).toEqual(native.stdout);}
});
