// SPDX-License-Identifier: LGPL-2.1-or-later
// Opus packet framing and OpusHead parsing, adapted from FFmpeg 9.0.2 libavcodec/opus/parse.c
// (ff_opus_parse_packet, ff_opus_parse_extradata) with libavcodec/opus/frame_duration_tab.c. Copyright (c) 2012 Andrew
// D'Addesio, (c) 2013-2014 Mozilla Corporation. See ../../NOTICE-OPUS.
import {opusFrameDuration,vorbisChannelLayoutOffsets} from './tables.js';

export const OPUS_MAX_FRAME_SIZE=1275;
export const OPUS_MAX_FRAMES=48;
export const OPUS_MAX_PACKET_DUR=5760;
/** enum OpusMode */
export const MODE_SILK=0,MODE_HYBRID=1,MODE_CELT=2;
/** enum OpusBandwidth */
export const BANDWIDTH_NARROWBAND=0,BANDWIDTH_MEDIUMBAND=1,BANDWIDTH_WIDEBAND=2,BANDWIDTH_SUPERWIDEBAND=3,BANDWIDTH_FULLBAND=4;

/** OpusPacket: offsets are relative to the start of the (sub)packet. */
export interface OpusPacket {
 packetSize:number;dataSize:number;code:number;stereo:number;vbr:number;config:number;frameCount:number;
 readonly frameOffset:Int32Array;readonly frameSize:Int32Array;frameDuration:number;mode:number;bandwidth:number;
}
export const newOpusPacket=():OpusPacket=>({packetSize:0,dataSize:0,code:0,stereo:0,vbr:0,config:0,frameCount:0,frameOffset:new Int32Array(OPUS_MAX_FRAMES),frameSize:new Int32Array(OPUS_MAX_FRAMES),frameDuration:0,mode:0,bandwidth:0});
/** memset(pkt, 0, sizeof(*pkt)) */
export function resetOpusPacket(pkt:OpusPacket):void{
 pkt.packetSize=pkt.dataSize=pkt.code=pkt.stereo=pkt.vbr=pkt.config=pkt.frameCount=pkt.frameDuration=0;pkt.mode=0;pkt.bandwidth=0;
 pkt.frameOffset.fill(0);pkt.frameSize.fill(0);
}

/**
 * ff_opus_parse_packet over buf[start, start + size). Returns false (AVERROR_INVALIDDATA) after zeroing the packet.
 */
export function parseOpusPacket(pkt:OpusPacket,buf:Uint8Array,start:number,bufSize:number,selfDelimiting:boolean):boolean{
 let ptr=start,end=start+bufSize,padding=0,frameBytes:number;
 // xiph_lacing_16bit / xiph_lacing_full return -1 for AVERROR_INVALIDDATA.
 const lacing16=():number=>{if(ptr>=end)return -1;let val=buf[ptr++]!;if(val>=252){if(ptr>=end)return -1;val+=4*buf[ptr++]!;}return val;};
 const lacingFull=():number=>{let val=0;for(;;){if(ptr>=end||val>2147483647-254)return -1;const next=buf[ptr++]!;val+=next;if(next<255)break;val--;}return val;};
 const fail=():boolean=>{resetOpusPacket(pkt);return false;};
 if(bufSize<1)return fail();
 const toc=buf[ptr++]!;
 pkt.code=toc&3;pkt.stereo=(toc>>2)&1;pkt.config=(toc>>3)&0x1f;
 if(pkt.code>=2&&bufSize<2)return fail();
 switch(pkt.code){
  case 0:
   pkt.frameCount=1;pkt.vbr=0;
   if(selfDelimiting){const len=lacing16();if(len<0||len>end-ptr)return fail();end=ptr+len;bufSize=end-start;}
   frameBytes=end-ptr;
   if(frameBytes>OPUS_MAX_FRAME_SIZE)return fail();
   pkt.frameOffset[0]=ptr-start;pkt.frameSize[0]=frameBytes;
   break;
  case 1:
   pkt.frameCount=2;pkt.vbr=0;
   if(selfDelimiting){const len=lacing16();if(len<0||2*len>end-ptr)return fail();end=ptr+2*len;bufSize=end-start;}
   frameBytes=end-ptr;
   if(frameBytes&1||frameBytes>>1>OPUS_MAX_FRAME_SIZE)return fail();
   pkt.frameOffset[0]=ptr-start;pkt.frameSize[0]=frameBytes>>1;
   pkt.frameOffset[1]=pkt.frameOffset[0]!+pkt.frameSize[0]!;pkt.frameSize[1]=frameBytes>>1;
   break;
  case 2:
   pkt.frameCount=2;pkt.vbr=1;
   frameBytes=lacing16();
   if(frameBytes<0)return fail();
   if(selfDelimiting){const len=lacing16();if(len<0||len+frameBytes>end-ptr)return fail();end=ptr+frameBytes+len;bufSize=end-start;}
   pkt.frameOffset[0]=ptr-start;pkt.frameSize[0]=frameBytes;
   frameBytes=end-ptr-pkt.frameSize[0]!;
   if(frameBytes<0||frameBytes>OPUS_MAX_FRAME_SIZE)return fail();
   pkt.frameOffset[1]=pkt.frameOffset[0]!+pkt.frameSize[0]!;pkt.frameSize[1]=frameBytes;
   break;
  default:{
   const info=buf[ptr++]!;
   pkt.frameCount=info&0x3f;padding=(info>>6)&1;pkt.vbr=(info>>7)&1;
   if(pkt.frameCount===0||pkt.frameCount>OPUS_MAX_FRAMES)return fail();
   if(padding){padding=lacingFull();if(padding<0)return fail();}
   if(pkt.vbr){
    let totalBytes=0;
    for(let i=0;i<pkt.frameCount-1;i++){frameBytes=lacing16();if(frameBytes<0)return fail();pkt.frameSize[i]=frameBytes;totalBytes+=frameBytes;}
    if(selfDelimiting){const len=lacing16();if(len<0||len+totalBytes+padding>end-ptr)return fail();end=ptr+totalBytes+len+padding;bufSize=end-start;}
    frameBytes=end-ptr-padding;
    if(totalBytes>frameBytes)return fail();
    pkt.frameOffset[0]=ptr-start;
    for(let i=1;i<pkt.frameCount;i++)pkt.frameOffset[i]=pkt.frameOffset[i-1]!+pkt.frameSize[i-1]!;
    pkt.frameSize[pkt.frameCount-1]=frameBytes-totalBytes;
   }else{
    if(selfDelimiting){
     frameBytes=lacing16();
     if(frameBytes<0||pkt.frameCount*frameBytes+padding>end-ptr)return fail();
     end=ptr+pkt.frameCount*frameBytes+padding;bufSize=end-start;
    }else{
     frameBytes=end-ptr-padding;
     if(frameBytes%pkt.frameCount||Math.trunc(frameBytes/pkt.frameCount)>OPUS_MAX_FRAME_SIZE)return fail();
     frameBytes=Math.trunc(frameBytes/pkt.frameCount);
    }
    pkt.frameOffset[0]=ptr-start;pkt.frameSize[0]=frameBytes;
    for(let i=1;i<pkt.frameCount;i++){pkt.frameOffset[i]=pkt.frameOffset[i-1]!+pkt.frameSize[i-1]!;pkt.frameSize[i]=frameBytes;}
   }
  }
 }
 pkt.packetSize=bufSize;pkt.dataSize=pkt.packetSize-padding;
 pkt.frameDuration=opusFrameDuration[pkt.config]!;
 if(pkt.frameDuration*pkt.frameCount>OPUS_MAX_PACKET_DUR)return fail();
 if(pkt.config<12){pkt.mode=MODE_SILK;pkt.bandwidth=pkt.config>>2;}
 else if(pkt.config<16){pkt.mode=MODE_HYBRID;pkt.bandwidth=BANDWIDTH_SUPERWIDEBAND+(pkt.config>=14?1:0);}
 else{pkt.mode=MODE_CELT;pkt.bandwidth=(pkt.config-16)>>2;if(pkt.bandwidth)pkt.bandwidth++;}
 return true;
}

/** ChannelMap of parse.h. */
export interface OpusChannelMap {streamIdx:number;channelIdx:number;copy:boolean;copyIdx:number;silence:boolean}
/** The OpusParseContext and the avctx fields ff_opus_parse_extradata sets. */
export interface OpusHeader {
 readonly channels:number;readonly streams:number;readonly stereoStreams:number;readonly gainI:number;readonly preSkip:number;
 readonly mappingFamily:number;readonly channelMaps:readonly OpusChannelMap[];
}
export class OpusHeaderError extends Error {
 /** 'invalid-data' is AVERROR_INVALIDDATA, 'patch-welcome' AVERROR_PATCHWELCOME (avpriv_request_sample), 'unsupported' a refusal of the port. */
 constructor(readonly code:'invalid-data'|'patch-welcome'|'unsupported',message:string){super(message);this.name='OpusHeaderError';}
}
const DEFAULT_EXTRADATA=Uint8Array.of(0x4f,0x70,0x75,0x73,0x48,0x65,0x61,0x64,1,...new Array<number>(21).fill(0));

/**
 * ff_opus_parse_extradata. `extradata` null is a stream without extradata (the default OpusHead, mono or stereo from
 * `channels`). Mapping families 2 (ambisonics) and 255 parse in the reference but are refused here ('unsupported').
 */
export function parseOpusExtradata(extradata:Uint8Array|null,channels:number):OpusHeader{
 let data:Uint8Array;
 if(!extradata){
  if(channels>2)throw new OpusHeaderError('invalid-data','Multichannel configuration without extradata.');
  data=DEFAULT_EXTRADATA;
 }else data=extradata;
 if(data.length<19)throw new OpusHeaderError('invalid-data',`Invalid extradata size: ${data.length}`);
 const version=data[8]!;
 if(version>15)throw new OpusHeaderError('patch-welcome',`Extradata version ${version}`);
 const preSkip=data[10]!|(data[11]!<<8);
 const count=extradata?data[9]!:channels===1?1:2;
 if(!count)throw new OpusHeaderError('invalid-data','Zero channel count specified in the extradata');
 const gainI=((data[16]!|(data[17]!<<8))<<16)>>16;
 const mapType=data[18]!;
 let streams:number,stereoStreams:number,channelMap:ArrayLike<number>,mapAt=0,vorbisOrder=false;
 if(!mapType){
  if(count>2)throw new OpusHeaderError('invalid-data','Channel mapping 0 is only specified for up to 2 channels');
  streams=1;stereoStreams=count-1;channelMap=[0,1];
 }else if(mapType===1||mapType===2||mapType===255){
  if(data.length<21+count)throw new OpusHeaderError('invalid-data',`Invalid extradata size: ${data.length}`);
  streams=data[19]!;stereoStreams=data[20]!;
  if(!streams||stereoStreams>streams||streams+stereoStreams>255)throw new OpusHeaderError('invalid-data',`Invalid stream/stereo stream count: ${streams}/${stereoStreams}`);
  if(mapType===1){
   if(count>8)throw new OpusHeaderError('invalid-data','Channel mapping 1 is only specified for up to 8 channels');
   vorbisOrder=true;
  }else if(mapType===2){
   const order=Math.floor(Math.sqrt(count))-1;
   if(count!==(order+1)*(order+1)&&count!==(order+1)*(order+1)+2)throw new OpusHeaderError('invalid-data','Channel mapping 2 is only specified for channel counts which can be written as (n + 1)^2 or (n + 1)^2 + 2 for nonnegative integer n');
   if(count>227)throw new OpusHeaderError('invalid-data','Too many channels');
   throw new OpusHeaderError('unsupported','Opus channel mapping family 2 (ambisonics) is not implemented');
  }else throw new OpusHeaderError('unsupported','Opus channel mapping family 255 (unspecified layouts) is not implemented');
  channelMap=data;mapAt=21;
 }else throw new OpusHeaderError('patch-welcome',`Mapping type ${mapType}`);
 const reorder=(index:number)=>vorbisOrder?vorbisChannelLayoutOffsets[(count-1)*8+index]!:index;
 const maps:OpusChannelMap[]=[];
 for(let i=0;i<count;i++){
  const map:OpusChannelMap={streamIdx:0,channelIdx:0,copy:false,copyIdx:0,silence:false};maps.push(map);
  const idx=channelMap[mapAt+reorder(i)]!;
  if(idx===255){map.silence=true;continue;}
  if(idx>=streams+stereoStreams)throw new OpusHeaderError('invalid-data',`Invalid channel map for output channel ${i}: ${idx}`);
  for(let j=0;j<i;j++)if(channelMap[mapAt+reorder(j)]===idx){map.copy=true;map.copyIdx=j;break;}
  if(idx<2*stereoStreams){map.streamIdx=idx>>1;map.channelIdx=idx&1;}
  else{map.streamIdx=idx-stereoStreams;map.channelIdx=0;}
 }
 return {channels:count,streams,stereoStreams,gainI,preSkip,mappingFamily:mapType,channelMaps:maps};
}

/** The 48 kHz duration of a packet from its TOC (and frame count byte), as ff_opus_parse_packet computes
 * frame_count * frame_duration; 0 for a packet too short to tell. */
export function opusPacketDuration(packet:Uint8Array):number{
 if(!packet.length)return 0;
 const toc=packet[0]!,code=toc&3,frames=code===0?1:code<3?2:packet.length>1?packet[1]!&0x3f:0;
 return frames*opusFrameDuration[toc>>3]!;
}
