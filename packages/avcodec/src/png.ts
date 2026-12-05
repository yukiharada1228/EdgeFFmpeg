import {inflatePngNative,PngInflateDataError} from './png-inflate-native.js';
import {pngZlibHeaderRejected} from './png-zlib-header.js';
// SPDX-License-Identifier: LGPL-2.1-or-later
// PNG reconstruction/format choices follow pinned FFmpeg libavcodec/pngdec.c
// (Copyright (c) 2003 Fabrice Bellard) and pngdsp.c (Copyright (c) 2008
// Loren Merrit). See NOTICE-PNG.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket,VideoFrameData,Rational} from '@edge-ffmpeg/avutil';
import {decodePngIcc} from './png-icc.js';
import type {PngIccRange} from './png-icc.js';
import {inflatePng} from './png-inflate.js';
import {PngError,PngDataError} from './png-error.js';
export {PngError,PngDataError} from './png-error.js';
import {pngCrc32 as crc32} from './png-crc.js';
import {inspectPngColor} from './png-color-decode.js';
import type {PngColorState} from './png-color-decode.js';
export interface PngOptions {
 readonly maxFrameBytes:number;readonly maxPacketBytes:number;readonly maxInflatedBytes:number;readonly maxResidentBytes:number;
 /** Trusted pinned ancillary-metadata module; required for iCCP chunks. */readonly metadataModule?:WebAssembly.Module;
 /** Native packet EOF/trailing-data semantics, still requiring a complete raster. */readonly nativeInflate?:boolean;
 readonly colorState?:PngColorState;readonly maxChunks?:number;readonly maxDecompressionChunkBytes?:number;readonly verifyCrc?:boolean;readonly signal?:AbortSignal;
}
const signature=[137,80,78,71,13,10,26,10];
const adam7=[[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] as const;
interface Range {offset:number;length:number}
interface Pass {x:number;y:number;dx:number;dy:number;width:number;height:number;rowBytes:number}
interface Header {width:number;height:number;depth:number;type:number;interlace:number;filter:number}
const invalid=(message:string):never=>{throw new PngError(message);};
const bound=(value:number)=>Number.isSafeInteger(value)&&value>0&&value<=2147483647;
function parse(data:Uint8Array,maxChunks:number,verifyCrc:boolean,signal?:AbortSignal){
 if(data.length<signature.length||signature.some((value,index)=>data[index]!==value))invalid('Invalid PNG signature');
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength),ranges:Range[]=[],iccRanges:PngIccRange[]=[];let cicpBeforeIdat=false;let header:Header|undefined,palette:Range|undefined,transparent:Range|undefined,ended=false,idatEnded=false,chunks=0;let sampleAspectRatio:Rational|undefined,significantBits=0;
 for(let at=8;at<data.length;){
  signal?.throwIfAborted();if(++chunks>maxChunks)invalid('PNG chunk budget exceeded');if(data.length-at<12)invalid('Truncated PNG chunk');
  const length=view.getUint32(at),end=at+12+length;if(end>data.length)invalid('PNG chunk exceeds packet');
  const type=String.fromCharCode(...data.subarray(at+4,at+8));if(!/^[A-Za-z]{4}$/.test(type))invalid('Invalid PNG chunk type');
  if(verifyCrc&&crc32(data,at+4,end-4,signal)!==view.getUint32(end-4))invalid('PNG chunk CRC mismatch');
  const body=at+8,range={offset:body,length};
  if(!header&&type!=='IHDR')invalid('PNG IHDR must be first');
  if(type==='IHDR'){
   if(header||length!==13)invalid('Invalid PNG IHDR');
   header={width:view.getUint32(body),height:view.getUint32(body+4),depth:data[body+8]!,type:data[body+9]!,interlace:data[body+12]!,filter:data[body+11]!};
   const valid=header.type===0?[1,2,4,8,16]:header.type===3?[1,2,4,8]:[2,4,6].includes(header.type)?[8,16]:[];
   if(!header.width||!header.height||!valid.includes(header.depth)||data[body+10]!==0||![0,64].includes(header.filter)||header.interlace>1)invalid('Unsupported PNG IHDR fields');
  }else if(type==='PLTE'){
   if(palette||ranges.length||!length||length%3||length>768||header!.type===0||header!.type===4)invalid('Invalid PNG palette');palette=range;
  }else if(type==='tRNS'){
   if(transparent||ranges.length)invalid('Invalid PNG transparency ordering');
   if(header!.type===3?(!palette||length>palette.length/3):header!.type===0?(length!==2||header!.depth===1):header!.type===2?length!==6:true)invalid('Invalid PNG transparency');transparent=range;
  }else if(type==='iCCP'){
   iccRanges.push({...range,beforeIdat:!ranges.length});if(ranges.length)idatEnded=true;
  }else if(type==='cICP'){
   if(!ranges.length)cicpBeforeIdat=true;else idatEnded=true;
  }else if(type==='sBIT'){
   const channels=header!.type===3?3:header!.type===0?1:header!.type===2?3:header!.type===4?2:4;
   if(!ranges.length&&length>=channels){let bits=0;for(let i=0;i<channels;i++)bits=Math.max(bits,data[body+i]!);if(bits>0&&bits<=(header!.type===3?8:header!.depth))significantBits=bits;}
  }else if(type==='pHYs'){
   if(ranges.length)invalid('PNG physical resolution follows IDAT');const num=length>=4?view.getUint32(body):0,den=length>=8?view.getUint32(body+4):0;sampleAspectRatio=num<=2147483647&&den>0&&den<=2147483647?{num:BigInt(num),den:BigInt(den)}:{num:0n,den:1n};
  }else if(type==='IDAT'){
   if(idatEnded||header!.type===3&&!palette)invalid('Invalid PNG IDAT ordering');ranges.push(range);
  }else if(type==='IEND'){
   if(length||!ranges.length)invalid('Invalid PNG IEND');ended=true;at=end;break;
  }else{
   if(['acTL','fcTL','fdAT'].includes(type))invalid('APNG state is not implemented');
   if(type[0]===type[0]!.toUpperCase())invalid('Unknown critical PNG chunk');
   if(ranges.length)idatEnded=true;
  }
  at=end;
 }
 if(!header||!ended)invalid('Incomplete PNG packet');
 return {header:header!,palette,transparent,ranges,sampleAspectRatio,significantBits,iccRanges,cicpBeforeIdat};
}
function passes(header:Header,channels:number):Pass[]{
 const grids=header.interlace?adam7:[[0,0,1,1] as const];
 return grids.map(([x,y,dx,dy])=>{const width=Math.max(0,Math.ceil((header.width-x)/dx)),height=Math.max(0,Math.ceil((header.height-y)/dy));return {x,y,dx,dy,width,height,rowBytes:Math.ceil(width*channels*header.depth/8)};}).filter(pass=>pass.width>0&&pass.height>0);
}
const paeth=(a:number,b:number,c:number)=>{const p=a+b-c,da=Math.abs(p-a),db=Math.abs(p-b),dc=Math.abs(p-c);return da<=db&&da<=dc?a:db<=dc?b:c;};
/** One finite PNG image; owned tight output, all standard depths/color types and Adam7 passes. */
export async function decodePng(packet:MediaPacket,options:PngOptions):Promise<VideoFrameData>{
 const {signal}=options;signal?.throwIfAborted();
 for(const value of [options.maxFrameBytes,options.maxPacketBytes,options.maxInflatedBytes,options.maxResidentBytes])if(!bound(value))invalid('Invalid PNG resource budget');
 const maxChunks=options.maxChunks??4096,maxChunkBytes=options.maxDecompressionChunkBytes??65536;
 if(!bound(maxChunks)||maxChunks>1048576||!bound(maxChunkBytes)||maxChunkBytes>options.maxResidentBytes||options.verifyCrc!==undefined&&typeof options.verifyCrc!=='boolean'||options.nativeInflate!==undefined&&typeof options.nativeInflate!=='boolean')invalid('Invalid PNG stream limits');
 const input=packet.data,stamp=packet.pts,num=packet.timeBase?.num,den=packet.timeBase?.den;
 if(!(input instanceof Uint8Array)||input.length>options.maxPacketBytes||input.length>options.maxResidentBytes)invalid('PNG packet exceeds budget');
 if(typeof num!=='bigint'||typeof den!=='bigint'||num<=0n||den<=0n||stamp!==null&&typeof stamp!=='bigint')invalid('Invalid PNG packet timestamp');
 const pts=stamp===null?null:{value:stamp,timeBase:{num,den}},data=new Uint8Array(input),{header,palette,transparent,ranges,sampleAspectRatio,significantBits,iccRanges,cicpBeforeIdat}=parse(data,maxChunks,options.verifyCrc??true,signal),{width,height,depth,type}=header,channels=type===0||type===3?1:type===2?3:type===4?2:4;
 const color=inspectPngColor(data,{maxPacketBytes:options.maxPacketBytes,maxChunks,verifyCrc:false,hasIccProfile:iccRanges.some(range=>range.beforeIdat),...(signal?{signal}:{}),...(options.colorState===undefined?{}:{state:options.colorState})});
 const format=type===3?'pal8':type===0?depth===1?'monob':depth===16?transparent?'ya16be':'gray16be':transparent?'ya8':'gray':type===2?depth===16?transparent?'rgba64be':'rgb48be':transparent?'rgba':'rgb24':type===4?depth===16?'ya16be':'ya8':depth===16?'rgba64be':'rgba';
 const layout=(()=>{try{return pixelLayout(format,width,height);}catch(error){throw new PngError(error instanceof Error?error.message:'Invalid PNG frame layout');}})();
 const scan=passes(header,channels),inflated=scan.reduce((sum,pass)=>sum+BigInt(pass.rowBytes+1)*BigInt(pass.height),0n),rowBytes=Math.max(...scan.map(pass=>pass.rowBytes)),resident=BigInt(data.length)+BigInt(layout.bytes)+inflated+(header.filter===64&&!header.interlace?3n:2n)*BigInt(rowBytes)+BigInt(options.nativeInflate?Math.max(maxChunkBytes,36864):maxChunkBytes);
 if(layout.bytes>options.maxFrameBytes||inflated>BigInt(options.maxInflatedBytes)||inflated>2147483647n||resident>BigInt(options.maxResidentBytes))invalid('PNG decoded payload exceeds budget');
 const iccProfile=decodePngIcc(data,iccRanges,{...(options.metadataModule?{module:options.metadataModule}:{}),maxInflatedBytes:options.maxInflatedBytes-Number(inflated),maxProfileBytes:options.maxFrameBytes-layout.bytes,maxResidentBytes:options.maxResidentBytes,residentBytes:Number(resident),attach:!cicpBeforeIdat,...(signal?{signal}:{})});
 const frameParameters={width,height,pixelFormat:layout.pixelFormat,metadata:{...color.metadata,...(sampleAspectRatio?{sampleAspectRatio}:{}),...(significantBits&&!transparent?{bitsPerRawSample:significantBits}:{})}};
 if(pngZlibHeaderRejected(data))throw new PngDataError('Invalid PNG zlib header or initial block',frameParameters);
 const packed=new Uint8Array(layout.bytes),pixels=packed.subarray(0,layout.planes[0]!.bytes),outputRow=layout.planes[0]!.rowBytes,sampleBytes=depth===16?2:1,outputChannels=type===0?(transparent?2:1):type===2?(transparent?4:3):channels;
 if(type===3){const colors=packed.subarray(layout.planes[1]!.offset);for(let i=0;i<256;i++){colors[i*4+3]=255;if(palette&&i<palette.length/3){colors[i*4]=data[palette.offset+i*3+2]!;colors[i*4+1]=data[palette.offset+i*3+1]!;colors[i*4+2]=data[palette.offset+i*3]!;}if(transparent&&i<transparent.length)colors[i*4+3]=data[transparent.offset+i]!;}}
 let bytes:Uint8Array;try{bytes=options.nativeInflate?inflatePngNative(data,ranges,Number(inflated),options.maxInflatedBytes,signal):await inflatePng(data,ranges,Number(inflated),maxChunkBytes,signal);}catch(error){signal?.throwIfAborted();if(error instanceof PngInflateDataError)throw new PngDataError(error.message,frameParameters);throw new PngError(error instanceof Error?error.message:'PNG decompression failed');}
 const loco=header.filter===64&&!header.interlace?new Uint8Array(rowBytes):null;
 let previous=new Uint8Array(rowBytes),current=new Uint8Array(rowBytes),at=0;const bpp=Math.max(1,Math.ceil(channels*depth/8)),view=new DataView(data.buffer),mask=(1<<Math.min(depth,8))-1;
 for(const pass of scan){previous.fill(0);
  for(let y=0;y<pass.height;y++){
   signal?.throwIfAborted();const filter=bytes[at++]!;if(filter>4)invalid('Invalid PNG scanline filter');
   for(let x=0;x<pass.rowBytes;x++){if((x&4095)===0)signal?.throwIfAborted();const left=x>=bpp?current[x-bpp]!:0,up=previous[x]!,upperLeft=x>=bpp?previous[x-bpp]!:0,predictor=filter===0?0:filter===1?left:filter===2?up:filter===3?(left+up)>>>1:paeth(left,up,upperLeft);current[x]=(bytes[at++]!+predictor)&255;}
   // Keep predictor rows in transformed space; Native delays deloco one row.
   let samples=current;if(loco){loco.set(current);const step=3+Number(type===6),size=pass.rowBytes/sampleBytes;
    for(let i=0;i<size-2;i+=step){if((i&4095)===0)signal?.throwIfAborted();if(depth===16){const g=loco[(i+1)*2]!+256*loco[(i+1)*2+1]!;for(const c of [i,i+2]){const value=(loco[c*2]!+256*loco[c*2+1]!+g)&65535;loco[c*2]=value&255;loco[c*2+1]=value>>>8;}}else{loco[i]=(loco[i]!+loco[i+1]!)&255;loco[i+2]=(loco[i+2]!+loco[i+1]!)&255;}}
    samples=loco;
   }
   if(format==='monob'&&!header.interlace)pixels.set(samples.subarray(0,pass.rowBytes),(pass.y+y*pass.dy)*outputRow);
   for(let x=0;x<pass.width;x++){
    if((x&4095)===0)signal?.throwIfAborted();const ox=pass.x+x*pass.dx,oy=pass.y+y*pass.dy;
    if(depth<8){const bit=x*depth,value=(samples[bit>>>3]!>>>(8-depth-(bit&7)))&mask;
     if(format==='monob'){if(value)pixels[oy*outputRow+(ox>>>3)]!|=1<<(7-(ox&7));}
     else if(type===3)pixels[oy*outputRow+ox]=value;
     else{const gray=value*255/mask,out=oy*outputRow+ox*outputChannels;pixels[out]=gray;if(transparent)pixels[out+1]=gray===(view.getUint16(transparent.offset)&mask)?0:255;}
    }else{
     const source=x*channels*sampleBytes,out=oy*outputRow+ox*outputChannels*sampleBytes;
     for(let c=0;c<channels*sampleBytes;c++)pixels[out+c]=samples[source+c]!;
     if(transparent&&type!==3){let matches=true;for(let c=0;c<channels;c++){const actual=depth===16?samples[source+2*c]!*256+samples[source+2*c+1]!:samples[source+c]!,target=view.getUint16(transparent.offset+2*c)&(depth===16?65535:255);matches&&=actual===target;}for(let c=0;c<sampleBytes;c++)pixels[out+channels*sampleBytes+c]=matches?0:255;}
    }
   }
   const swap=previous;previous=current;current=swap;
  }
 }
 signal?.throwIfAborted();return {width,height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>packed.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts,metadata:{...color.metadata,...(iccProfile?{iccProfile}:{}),...(sampleAspectRatio?{sampleAspectRatio}:{}),...(significantBits&&!transparent?{bitsPerRawSample:significantBits}:{})}};
}
