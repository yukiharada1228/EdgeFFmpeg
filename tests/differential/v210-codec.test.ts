import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {createV210Decoder,decodeR210,decodeV210x,encodeR210,encodeV210,r210PacketBytes,v210PacketBytes} from '@edge-ffmpeg/avcodec';
import {highDepthPixelLayout,pixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket,VideoFrameData} from '@edge-ffmpeg/avutil';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
const options={maxFrameBytes:1<<24},rate={num:25n,den:1n};
function bytes(length:number,seed:number):Uint8Array{let state=seed>>>0||1;return Uint8Array.from({length},()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state&255;});}
function native(args:readonly string[],input:Uint8Array):Buffer{
 const result=spawnSync('.build/reference/ffmpeg',['-v','error','-nostdin',...args],{input,timeout:20000,maxBuffer:1<<26});
 expect(result.status,`${args.join(' ')}: ${String(result.stderr)}`).toBe(0);return result.stdout;
}
function frameFrom(data:Uint8Array,pixelFormat:string,width:number,height:number):VideoFrameData{
 const layout=pixelFormat==='yuv422p'?pixelLayout(pixelFormat,width,height):highDepthPixelLayout(pixelFormat,width,height);
 return {width,height,pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:{value:0n,timeBase:{num:1n,den:25n}},metadata:{}};
}
const packet=(data:Uint8Array):MediaPacket=>({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
const concat=(parts:readonly Uint8Array[])=>Buffer.concat(parts.map(part=>Buffer.from(part.buffer,part.byteOffset,part.byteLength)));
const widths=[...Array.from({length:60},(_,i)=>i+1),94,95,96,97,98,127,128,129,142,143,144,145,146];
const frames=3;
it('encodes v210 from yuv422p10le and yuv422p exactly like Native for every line remainder',()=>{
 let count=0;
 for(const pixelFormat of ['yuv422p10le','yuv422p'])for(const width of widths.filter(width=>width%2===0))for(const height of [1,2,3]){
  const layout=pixelFormat==='yuv422p'?pixelLayout(pixelFormat,width,height):highDepthPixelLayout(pixelFormat,width,height),input=bytes(layout.bytes*frames,width*131+height*7+pixelFormat.length);
  const expected=native(['-f','rawvideo','-pixel_format',pixelFormat,'-video_size',`${width}x${height}`,'-i','pipe:0','-c:v','v210','-f','rawvideo','pipe:1'],input);
  const actual=concat(Array.from({length:frames},(_,i)=>encodeV210(frameFrom(input.subarray(i*layout.bytes,(i+1)*layout.bytes),pixelFormat,width,height),rate,options).data));
  expect(actual.length,`${pixelFormat} ${width}x${height}`).toBe(v210PacketBytes(width,height)*frames);
  expect(actual.equals(expected),`${pixelFormat} ${width}x${height}`).toBe(true);count++;
 }
 expect(count).toBe(2*37*3);
},120000);
it('decodes arbitrary v210 and v210x packets exactly like Native, including odd v210 widths',()=>{
 let count=0;
 for(const format of ['v210','v210x'] as const)for(const width of widths.filter(width=>format==='v210'||width%2===0))for(const height of format==='v210'?[4,5,9]:[1,2,3]){
  const size=v210PacketBytes(width,height),input=bytes(size*frames,width*977+height*31+format.length);
  const expected=native(['-f',format,'-video_size',`${width}x${height}`,'-i','pipe:0','-f','rawvideo','pipe:1'],input);
  const decoder=createV210Decoder({width,height,...options});
  const actual=concat(Array.from({length:frames},(_,i)=>{const data=input.subarray(i*size,(i+1)*size),frame=format==='v210'?decoder.decode(packet(data)):decodeV210x(packet(data),{width,height,...options});return concat(frame.planes);}));
  expect(actual.equals(expected),`${format} ${width}x${height}`).toBe(true);count++;
 }
 expect(count).toBe(73*3+37*3);
},120000);
it('decodes strideless v210 (custom_stride -1) and refuses the undecoded short-frame stride path',()=>{
 let count=0;
 for(const width of widths.filter(width=>width%2===0))for(const height of [1,2,3,4]){
  const size=v210PacketBytes(width,height),input=bytes(size*2,width*37+height);
  const expected=native(['-f','v210','-video_size',`${width}x${height}`,'-custom_stride','-1','-i','pipe:0','-f','rawvideo','pipe:1'],input);
  const decoder=createV210Decoder({width,height,customStride:-1,...options});
  expect(concat([0,1].map(i=>concat(decoder.decode(packet(input.subarray(i*size,(i+1)*size))).planes))).equals(expected),`${width}x${height}`).toBe(true);
  if(height<4)expect(()=>createV210Decoder({width,height,...options}).decode(packet(input.subarray(0,size)))).toThrow(/undecoded/);
  count++;
 }
 expect(count).toBe(37*4);
},120000);
it('detects the broken small-padding v210 strides and applies custom strides like Native',()=>{
 let count=0;
 // rgba64be packets of 2, 4 and 8 pixel lines equal the 6, 12 and 24 pixel aligned v210 strides.
 for(const [width,align]of [[2,6],[4,12],[8,24]] as const)for(const height of [4,5]){
  const size=pixelLayout('rgba64be',width,height).bytes,input=bytes(size*2,width*11+height);expect(size).toBe(Math.ceil(width/align)*align*8/3*height);
  const expected=native(['-f','rawvideo','-pixel_format','rgba64be','-video_size',`${width}x${height}`,'-c:v','v210','-i','pipe:0','-f','rawvideo','pipe:1'],input),warnings:string[]=[];
  const decoder=createV210Decoder({width,height,...options,onWarning:message=>warnings.push(message)});
  expect(concat([0,1].map(i=>concat(decoder.decode(packet(input.subarray(i*size,(i+1)*size))).planes))).equals(expected),`${width}x${height}`).toBe(true);
  expect(warnings).toEqual([`Broken v210 with too small padding (${align*8/3} byte) detected`]);count++;
 }
 for(const [width,stride]of [[10,32],[10,36],[10,50],[12,32],[7,24],[48,128],[48,96]] as const)for(const height of [4,6]){
  const size=v210PacketBytes(width,height),input=bytes(size*2,width*5+stride+height);
  const expected=native(['-f','v210','-video_size',`${width}x${height}`,'-custom_stride',String(stride),'-i','pipe:0','-f','rawvideo','pipe:1'],input);
  const decoder=createV210Decoder({width,height,customStride:stride,...options});
  expect(concat([0,1].map(i=>concat(decoder.decode(packet(input.subarray(i*size,(i+1)*size))).planes))).equals(expected),`${width}x${height}/${stride}`).toBe(true);count++;
 }
 // A custom stride beyond the packet fails every frame (Native: packet too small, decode error rate exit 69).
 expect(()=>createV210Decoder({width:48,height:4,customStride:130,...options}).decode(packet(new Uint8Array(v210PacketBytes(48,4))))).toThrow('packet too small');
 expect(count).toBe(6+14);
},120000);
it('encodes r210 and r10k from unmasked gbrp10le samples exactly like Native',()=>{
 let count=0;
 for(const codec of ['r210','r10k'] as const)for(const width of [...widths,63,64,65])for(const height of [1,2]){
  const layout=highDepthPixelLayout('gbrp10le',width,height),input=bytes(layout.bytes*frames,width*7919+height*3+codec.length);
  const expected=native(['-f','rawvideo','-pixel_format','gbrp10le','-video_size',`${width}x${height}`,'-i','pipe:0','-c:v',codec,'-f','rawvideo','pipe:1'],input);
  const actual=concat(Array.from({length:frames},(_,i)=>encodeR210(frameFrom(input.subarray(i*layout.bytes,(i+1)*layout.bytes),'gbrp10le',width,height),codec,rate,options).data));
  expect(actual.length).toBe(r210PacketBytes(codec,width,height)*frames);
  expect(actual.equals(expected),`${codec} ${width}x${height}`).toBe(true);count++;
 }
 expect(count).toBe(2*76*2);
},120000);
it('decodes r210 and r10k packets exactly like Native through the rawvideo decoder override',()=>{
 let count=0;
 for(const codec of ['r210','r10k'] as const)for(const width of widths.filter(width=>codec==='r10k'||width>=32))for(const height of [1,2]){
  // The rawvideo demuxer sizes packets from its pixel format; the decoder reads only what it needs.
  const pixelFormat=codec==='r10k'||width%64===0?'rgba':'rgba64be',size=pixelLayout(pixelFormat,width,height).bytes,input=bytes(size*frames,width*409+height*5+codec.length);
  expect(size).toBeGreaterThanOrEqual(r210PacketBytes(codec,width,height));
  const expected=native(['-f','rawvideo','-pixel_format',pixelFormat,'-video_size',`${width}x${height}`,'-c:v',codec,'-i','pipe:0','-f','rawvideo','pipe:1'],input);
  const actual=concat(Array.from({length:frames},(_,i)=>concat(decodeR210(packet(input.subarray(i*size,(i+1)*size)),{codec,width,height,...options}).planes)));
  expect(actual.equals(expected),`${codec} ${width}x${height}`).toBe(true);count++;
 }
 expect(count).toBe(73*2+42*2);
},120000);
