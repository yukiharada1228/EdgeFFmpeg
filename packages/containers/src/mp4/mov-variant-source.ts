// SPDX-License-Identifier: LGPL-2.1-or-later
// Source facts that pinned libavformat/mov.c turns into codec parameters and
// stream/global metadata, which libavformat/movenc.c then writes back. See NOTICE-MOVENC.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {Mp4Error,child,parseBoxes,readExact,text} from './boxes.js';
import type {Box} from './boxes.js';

/** Per-trak facts the MOV-family writers need beyond the indexed packet view. */
export interface MovVariantSourceTrack {
 readonly id:number;
 /** mov_read_hdlr "handler_name" (first non-empty hdlr title inside the trak). */
 readonly handlerName?:Uint8Array;
 /** Sum of every stsz entry: mov_build_index stream_size. */
 readonly streamBytes:bigint;
 /** Total stts duration and sample count: duration_for_fps / nb_frames_for_fps. */
 readonly sttsDuration:bigint;
 readonly sttsSamples:bigint;
 readonly mediaTimescale:number;
 /** mov.c st->duration when mov_build_index derives bit_rate (mdhd, clipped by stts). */
 readonly stDuration:bigint;
 readonly tkhdWidth:number;
 readonly tkhdHeight:number;
 /** mov_read_sdtp entries of the last stbl 'sdtp' (one byte per sample), absent without one. */
 readonly sampleDependencies?:Uint8Array;
}
export interface MovVariantSource {readonly tracks:readonly MovVariantSourceTrack[]}
export interface MovVariantSourceOptions {readonly maxReadBytes:number;readonly maxMoovBytes:number;readonly maxBoxes:number;readonly signal?:AbortSignal}

const unsupported=(message:string):never=>{throw new Mp4Error('unsupported',message);};
const invalid=(message:string):never=>{throw new Mp4Error('invalid-data',message);};
const IDENTITY=[0x10000,0,0,0,0x10000,0,0,0,0x40000000];

/**
 * Reads the source moov a second time and refuses every source property whose
 * MOV-family output is not implemented: global/track user data other than an
 * encoder tag, nonzero creation times, display matrices and non-AV tracks.
 */
export async function inspectMovVariantSource(input:ReadHandle,options:MovVariantSourceOptions):Promise<MovVariantSource>{
 const {maxReadBytes,maxMoovBytes,maxBoxes,signal}=options;for(const value of [maxReadBytes,maxMoovBytes,maxBoxes])if(!Number.isSafeInteger(value)||value<1||value>0x7fffffff)throw new Mp4Error('resource-budget','Invalid MOV source inspection budget');
 let moov:Uint8Array|undefined,count=0,isomSource=false;
 for(let offset=0n;offset<input.size;){
  if(++count>maxBoxes)throw new Mp4Error('resource-budget','MOV source top-level box limit');
  const head=await readExact(input,offset,8,maxReadBytes,signal),view=new DataView(head.buffer,head.byteOffset,head.byteLength),type=text(head,4,4);let size=BigInt(view.getUint32(0)),header=8n;
  if(size===1n){const more=await readExact(input,offset+8n,8,maxReadBytes,signal);size=new DataView(more.buffer,more.byteOffset,more.byteLength).getBigUint64(0);header=16n;}else if(size===0n)size=input.size-offset;
  if(size<header||offset+size>input.size)invalid('Invalid MOV source top-level box bounds');
 if(type==='ftyp'&&!moov&&size>=header+4n){const brand=await readExact(input,offset+header,4,maxReadBytes,signal);if(text(brand,0,4)!=='qt  ')isomSource=true;}
  if(type==='moov'){if(moov)invalid('Duplicate MP4 moov');if(size>BigInt(maxMoovBytes))throw new Mp4Error('resource-budget','MP4 moov byte limit');moov=await readExact(input,offset,Number(size),maxReadBytes,signal);}
  else if(type==='meta'||type==='udta')unsupported('MOV-family copy of top-level source '+type+' is not implemented');
  offset+=size;
 }
 if(!moov)return invalid('Missing MP4 moov');
 const data=moov,view=new DataView(data.buffer,data.byteOffset,data.byteLength),tree=parseBoxes(data,maxBoxes,32),movie=tree[0]!;if(tree.length!==1||movie.type!=='moov')invalid('Invalid MP4 moov tree');
 const u32=(at:number)=>{if(at<0||at+4>data.length)invalid('Truncated MOV source field');return view.getUint32(at);};
 const creation=(box:Box)=>{const version=data[box.data]!;return version===1?(view.getBigUint64(box.data+4)|view.getBigUint64(box.data+12)):BigInt(u32(box.data+4)|u32(box.data+8));};
 const mvhd=child(movie,'mvhd')!;if(creation(mvhd)!==0n)unsupported('MOV-family copy of source creation_time metadata is not implemented');
 for(const box of movie.children){
  if(box.type==='udta')checkUserData(data,view,box);
  else if(!['mvhd','trak','iods','free','skip'].includes(box.type))unsupported('MOV-family copy of source moov '+box.type+' is not implemented');
 }
 const tracks=movie.children.filter(box=>box.type==='trak').map((trak):MovVariantSourceTrack=>{
  signal?.throwIfAborted();
  for(const box of trak.children)if(!['tkhd','edts','mdia'].includes(box.type))unsupported('MOV-family copy of source trak '+box.type+' is not implemented');
  const tkhd=child(trak,'tkhd')!,tv=data[tkhd.data]!,id=u32(tkhd.data+(tv?20:12));if(creation(tkhd)!==0n)unsupported('MOV-family copy of source creation_time metadata is not implemented');
  const matrixAt=tkhd.data+(tv?52:40);for(let i=0;i<9;i++)if(u32(matrixAt+i*4)!==IDENTITY[i])unsupported('MOV-family copy of a source display matrix is not implemented');
  const mdia=child(trak,'mdia')!,mdhd=child(mdia,'mdhd')!;if(creation(mdhd)!==0n)unsupported('MOV-family copy of source creation_time metadata is not implemented');const mv=data[mdhd.data]!,mediaTimescale=u32(mdhd.data+(mv?20:12)),rawDuration=mv?view.getBigUint64(mdhd.data+24):BigInt(u32(mdhd.data+16)),mdhdDuration=rawDuration===(mv?0xffffffffffffffffn:0xffffffffn)?0n:rawDuration;const tkhdWidth=u32(tkhd.data+(tv?88:76))>>>16,tkhdHeight=u32(tkhd.data+(tv?92:80))>>>16;
  const minf=child(mdia,'minf')!,stbl=child(minf,'stbl')!;
  let handlerName:Uint8Array|undefined;const hdlr=(box:Box|undefined)=>{if(!box||handlerName!==undefined)return;const titleSize=box.end-box.data-24;if(titleSize<=0||data[box.data+24]===0)return;let value=data.subarray(box.data+24,box.end);// mov.c strips a Pascal length byte only for non-isom (QuickTime) sources.
   // title_str is a plain (signed on the pinned arm64 Darwin reference) char: a Pascal length of 128+ never matches.
   const length=data[box.data+24]!,off=length<0x80&&length===titleSize-1?1:0;value=value.subarray(isomSource?0:off);const end=value.indexOf(0);handlerName=value.slice(0,end<0?value.length:end);};
  hdlr(child(mdia,'hdlr',false));hdlr(child(minf,'hdlr',false));
  const stsz=child(stbl,'stsz',false),stz2=child(stbl,'stz2',false);if(!!stsz===!!stz2)invalid('Missing/duplicate MP4 sample sizes');const sizes=(stsz??stz2)!,constant=stsz?u32(sizes.data+4):0,samples=u32(sizes.data+8),field=stsz?32:data[sizes.data+7]!;if(![4,8,16,32].includes(field)||!constant&&12+Math.ceil(samples*field/8)>sizes.end-sizes.data)invalid('Invalid MP4 sample size table');
  let streamBytes=0n;if(constant)streamBytes=BigInt(constant)*BigInt(samples);else for(let i=0;i<samples;i++){const p=sizes.data+12;streamBytes+=BigInt(field===32?u32(p+i*4):field===16?view.getUint16(p+i*2):field===8?data[p+i]!:i%2?data[p+(i>>>1)]!&15:data[p+(i>>>1)]!>>>4);}
  const stts=child(stbl,'stts')!,entries=u32(stts.data+4);if(8+entries*8>stts.end-stts.data)invalid('Truncated MP4 stts');let sttsDuration=0n,sttsSamples=0n;for(let i=0;i<entries;i++){const n=BigInt(u32(stts.data+8+i*8)),d=BigInt(u32(stts.data+12+i*8));sttsDuration+=n*d;sttsSamples+=n;}
  const stDuration=sttsDuration&&sttsDuration<mdhdDuration?sttsDuration:mdhdDuration;
  // mov_read_sdtp: a duplicated box replaces the earlier entries; entries = atom.size - 4.
  const sdtp=stbl.children.filter(box=>box.type==='sdtp').at(-1);if(sdtp&&sdtp.end-sdtp.data<4)invalid('Truncated MP4 sdtp');const sampleDependencies=sdtp?data.slice(sdtp.data+4,sdtp.end):undefined;
  return Object.freeze({id,...(handlerName===undefined?{}:{handlerName}),streamBytes,sttsDuration,sttsSamples,mediaTimescale,stDuration,tkhdWidth,tkhdHeight,...(sampleDependencies?{sampleDependencies}:{})});
 });
 return Object.freeze({tracks:Object.freeze(tracks)});
}

/** Only an encoder tag is accepted; libavformat mux.c replaces "encoder" with its own value. */
function checkUserData(data:Uint8Array,view:DataView,udta:Box){
 const boxes=(start:number,end:number)=>{const found:{type:string;data:number;end:number}[]=[];for(let at=start;at<end;){if(end-at<8)invalid('Truncated MOV source udta');const size=view.getUint32(at);if(size<8||size>end-at)invalid('Invalid MOV source udta bounds');found.push({type:text(data,at+4,4),data:at+8,end:at+size});at+=size;}return found;};
 for(const box of boxes(udta.data,udta.end)){
  // A QuickTime \u00a9swr string atom is the same "encoder" metadata (mov_read_udta_string), replaced like the iTunes tag.
  if(box.type==='\u00a9swr')continue;
  if(box.type!=='meta')unsupported('MOV-family copy of source user data '+box.type+' is not implemented');
  for(const inner of boxes(box.data+4,box.end)){
   if(inner.type==='hdlr'){if(inner.end-inner.data<12||text(data,inner.data+8,4)!=='mdir')unsupported('MOV-family copy of source mdta metadata is not implemented');continue;}
   if(inner.type!=='ilst')unsupported('MOV-family copy of source metadata '+inner.type+' is not implemented');
   for(const item of boxes(inner.data,inner.end))if(item.type!=='©too')unsupported('MOV-family copy of source iTunes metadata is not implemented');
  }
 }
}
