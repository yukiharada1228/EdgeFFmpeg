// SPDX-License-Identifier: LGPL-2.1-or-later
// Header/palette/filter behavior adapted from pinned pngenc.c. See NOTICE-PNG.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket,VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {PngError} from './png.js';
import {deflatePngRows} from './png-deflate.js';
import {pngEncodeRows} from './png-encode-rows.js';
import {deflatePngMetadata} from './png-metadata.js';
import {pngCrc32} from './png-crc.js';
import {pngColorChunks} from './png-color.js';
export interface PngEncodeOptions {
 /** Trusted, build-pinned zlib module from tools/codecs/zlib. */
 readonly module:WebAssembly.Module;/** Pinned ancillary reactor, required for nonempty ICC. */readonly metadataModule?:WebAssembly.Module;readonly reserveExternalMemory:(bytes:number)=>(()=>void);
 readonly maxFrameBytes:number;readonly maxPacketBytes:number;readonly signal?:AbortSignal;
 readonly compressionLevel?:number;readonly prediction?:0|1|2|3|4|5;readonly interlace?:boolean;
 readonly sampleAspectRatio?:Rational;readonly dpi?:number;readonly dpm?:number;readonly bitsPerRawSample?:number;
}
const formats:Record<string,readonly [number,number,number]>={gray:[8,0,8],gray8:[8,0,8],gray16be:[16,0,16],ya8:[8,4,16],ya16be:[16,4,32],rgb24:[8,2,24],rgb48be:[16,2,48],rgba:[8,6,32],rgba64be:[16,6,64],pal8:[8,3,8],monob:[1,0,1]};
const invalid=(message:string):never=>{throw new PngError(message);};
/** One owned PNG packet; borrowed input is snapshotted before asynchronous work.
 * Sample aspect and significant precision are inherited; explicit options override. */
export async function encodePng(frame:VideoFrameData,options:PngEncodeOptions):Promise<MediaPacket>{
 const signal=options.signal;signal?.throwIfAborted();
 for(const limit of [options.maxFrameBytes,options.maxPacketBytes])if(!Number.isSafeInteger(limit)||limit<1||limit>2147483647)invalid('Invalid PNG encoder resource budget');
 const format=Object.hasOwn(formats,frame.pixelFormat)?formats[frame.pixelFormat]:undefined;if(!format)invalid('Unsupported PNG encoder pixel format');
 const [depth,type,bits]=format!,{width,height}=frame,layout=pixelLayout(frame.pixelFormat,width,height),rowBytes=layout.planes[0]!.rowBytes;
 if(layout.bytes>options.maxFrameBytes)invalid('PNG encoder frame exceeds budget');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)invalid('Invalid PNG encoder plane count');
 let resident=0;
 for(let i=0;i<layout.planes.length;i++){
  const shape=layout.planes[i]!,plane=frame.planes[i]!,stride=frame.linesizes[i]!;
  if(!(plane instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<shape.rowBytes||plane.length<stride*(shape.height-1)+shape.rowBytes)invalid('Invalid PNG encoder plane storage');
  resident+=plane.length;
 }
 if(resident>options.maxFrameBytes)invalid('PNG encoder input storage exceeds budget');
 if(Object.keys(frame.metadata).some(key=>!['sampleAspectRatio','bitsPerRawSample','colorTransfer','colorPrimaries','colorRange','colorSpace','gamma','iccProfile'].includes(key)))invalid('Unsupported PNG encoder frame metadata');
 const value=frame.metadata.iccProfile;
 let profile:Uint8Array|undefined,keyword:Uint8Array|undefined;
 if(value!==undefined){
  if(!value||typeof value!=='object'||!('data' in value)||!(value.data instanceof Uint8Array))invalid('Invalid PNG ICC frame metadata');
  const candidate=value as {data:Uint8Array;name?:unknown};if(candidate.name!==undefined&&!(candidate.name instanceof Uint8Array))invalid('Invalid PNG ICC keyword metadata');
  profile=candidate.data;keyword=candidate.name as Uint8Array|undefined;
  if(resident+profile.length+(keyword?.length??0)>options.maxFrameBytes)invalid('PNG ICC encoder frame exceeds budget');
  if(profile.length&&!options.metadataModule)invalid('PNG ICC metadata module is required');
 }
 const colorChunks=pngColorChunks(frame.metadata).filter(chunk=>value===undefined||chunk.name!=='cICP');
 if(frame.metadata.colorSpace!==undefined&&(!Number.isInteger(frame.metadata.colorSpace)||Number(frame.metadata.colorSpace)<0||Number(frame.metadata.colorSpace)>2147483647))invalid('Invalid PNG encoder color space');
 if(frame.metadata.gamma!==undefined&&(typeof frame.metadata.gamma!=='string'||frame.metadata.gamma.length>18||!/^(-?\d+)\/100000$/.test(frame.metadata.gamma)||!Number.isInteger(Number(frame.metadata.gamma.split('/')[0]))||Number(frame.metadata.gamma.split('/')[0])< -2147483648||Number(frame.metadata.gamma.split('/')[0])>2147483647))invalid('Invalid PNG gamma dictionary tag');
 const pts=frame.pts?.value??null,timeBase=frame.pts?{...frame.pts.timeBase}:{num:1n,den:25n};
 if(timeBase.num<=0n||timeBase.den<=0n)invalid('Invalid PNG encoder time base');
 const compression=options.compressionLevel??-1;if(!Number.isInteger(compression)||compression< -2147483648||compression>2147483647)invalid('Invalid PNG compression level');
 const level=compression===-1?-1:Math.max(0,Math.min(9,compression)),prediction=options.prediction??4;
 if(!Number.isInteger(prediction)||prediction<0||prediction>5)invalid('Invalid PNG prediction method');
 const dpi=options.dpi??0,dpm=options.dpm??0;
 if(![dpi,dpm].every(value=>Number.isInteger(value)&&value>=0&&value<=65536)||dpi&&dpm)invalid('Invalid PNG physical resolution options');
 const density=dpi?Math.trunc(dpi*10000/254):dpm,requestedAspect=(options.sampleAspectRatio===undefined?(frame.metadata.sampleAspectRatio===undefined?{num:0n,den:1n}:frame.metadata.sampleAspectRatio):options.sampleAspectRatio) as Rational;
 const aspectNum=requestedAspect?.num,aspectDen=requestedAspect?.den;
 if(typeof aspectNum!=='bigint'||typeof aspectDen!=='bigint'||aspectNum<0n||aspectNum>2147483647n||aspectDen<1n||aspectDen>2147483647n)invalid('Invalid PNG sample aspect ratio');
 const aspect=aspectNum&&(aspectNum<aspectDen?BigInt(width)*aspectNum/aspectDen===0n:BigInt(height)*aspectDen/aspectNum===0n)?{num:0n,den:1n}:{num:aspectNum,den:aspectDen};
 const significant=options.bitsPerRawSample===undefined?(frame.metadata.bitsPerRawSample===undefined?0:frame.metadata.bitsPerRawSample as number):options.bitsPerRawSample;if(!Number.isInteger(significant)||significant<0||significant>2147483647)invalid('Invalid PNG significant sample depth');
 const interlace=options.interlace??false;if(typeof interlace!=='boolean')invalid('Invalid PNG interlace option');
 const headerBytes=8+25+21+12+(type===3?768+256+24:0)+16+colorChunks.reduce((sum,c)=>sum+c.data.length+12,0);
 const owned=layout.bytes+(profile?.length??0)+Math.min(79,keyword?.length??0)+4*(rowBytes+1)+2*options.maxPacketBytes+headerBytes+8192;
 if(!Number.isSafeInteger(owned))invalid('PNG encoder resident budget overflow');
 const release=options.reserveExternalMemory(owned);
 try{
  const icc=profile?new Uint8Array(profile):undefined;
  let name=keyword?new Uint8Array(keyword.subarray(0,79)):profile?Uint8Array.of(105,99,99):undefined;
  if(name){const zero=name.indexOf(0);if(zero>=0)name=name.subarray(0,zero);if(!name.length)name=Uint8Array.of(105,99,99);}
  const pixels=new Uint8Array(layout.planes[0]!.bytes),input=frame.planes[0]!,stride=frame.linesizes[0]!;
  for(let row=0;row<height;row++){signal?.throwIfAborted();pixels.set(input.subarray(row*stride,row*stride+rowBytes),row*rowBytes);}
  const palette=type===3?new Uint8Array(frame.planes[1]!.subarray(0,1024)):null;
  const output=new Uint8Array(options.maxPacketBytes),view=new DataView(output.buffer);let at=0;
  const append=(data:Uint8Array)=>{if(data.length>output.length-at)invalid('PNG encoded packet exceeds budget');output.set(data,at);at+=data.length;};
  const chunk=(name:string,data:Uint8Array)=>{
   signal?.throwIfAborted();if(data.length+12>output.length-at)invalid('PNG encoded packet exceeds budget');
   view.setUint32(at,data.length);at+=4;const start=at;for(let i=0;i<4;i++)output[at++]=name.charCodeAt(i);append(data);
   let crc=0xffffffff;for(let i=start;i<at;i++){if((i&4095)===0)signal?.throwIfAborted();crc^=output[i]!;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
   view.setUint32(at,(crc^0xffffffff)>>>0);at+=4;
  };
  append(Uint8Array.from([137,80,78,71,13,10,26,10]));
  const header=new Uint8Array(13),hv=new DataView(header.buffer);hv.setUint32(0,width);hv.setUint32(4,height);header.set([depth,type,0,0,interlace?1:0],8);chunk('IHDR',header);
  const physical=new Uint8Array(9),pv=new DataView(physical.buffer);pv.setUint32(0,density||Number(aspect.num));pv.setUint32(4,density||Number(aspect.den));physical[8]=density?1:0;chunk('pHYs',physical);
  if(icc?.length){
   if(output.length-at<12)invalid('PNG encoded packet exceeds budget');
   const start=at;at+=4;append(Uint8Array.of(105,67,67,80));append(name!);append(Uint8Array.of(0,0));
   for await(const bytes of deflatePngMetadata(icc,level,{module:options.metadataModule!,reserveExternalMemory:options.reserveExternalMemory,...(signal?{signal}:{})}))append(bytes);
   if(output.length-at<4)invalid('PNG encoded packet exceeds budget');view.setUint32(start,at-start-8);view.setUint32(at,pngCrc32(output,start+4,at,signal));at+=4;
  }
  for(const color of colorChunks)chunk(color.name,color.data);
  if(significant>0&&significant<(type===3?8:depth))chunk('sBIT',new Uint8Array(type===3?3:type===0?1:type===4?2:type===2?3:4).fill(significant));
  if(palette){
   const rgb=new Uint8Array(768),alpha=new Uint8Array(256);let hasAlpha=false;
   for(let i=0;i<256;i++){rgb.set([palette[i*4+2]!,palette[i*4+1]!,palette[i*4]!],i*3);alpha[i]=palette[i*4+3]!;if(alpha[i]!==255)hasAlpha=true;}
   chunk('PLTE',rgb);if(hasAlpha)chunk('tRNS',alpha);
  }
  const rows=pngEncodeRows(pixels,width,height,bits,prediction,interlace,signal);
  for await(const compressed of deflatePngRows(rows,{module:options.module,rowBytes:rowBytes+1,level,reserveExternalMemory:options.reserveExternalMemory,...(signal?{signal}:{})}))chunk('IDAT',compressed);
  chunk('IEND',new Uint8Array());signal?.throwIfAborted();
  return {streamIndex:0,data:output.slice(0,at),pts,dts:pts,duration:1n,timeBase,flags:1};
 }finally{release();}
}
