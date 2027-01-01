// SPDX-License-Identifier: LGPL-2.1-or-later
// The native Opus decoder, adapted from FFmpeg 9.0.2 libavcodec/opus/dec.c: OpusHead parsing, the multistream
// sub-packets, SILK/CELT/hybrid frames with the redundancy frames, the SILK 8/12/16 kHz -> 48 kHz resampler (libswresample
// with filter_size 16, through @edge-ffmpeg/swresample), the CELT delay and sync FIFOs, channel copy/silence and the
// output gain. Copyright (c) 2012 Andrew D'Addesio, (c) 2013-2014 Mozilla Corporation. See ../../NOTICE-OPUS.
import {SwrContext,darwinExp2,darwinSin,fma64} from '@edge-ffmpeg/swresample';
import type {SwrBytes} from '@edge-ffmpeg/swresample';
import {CeltDecoder,CeltError} from './celt.js';
import {vectorFmacScalar,vectorFmulScalar} from './dsp.js';
import {BANDWIDTH_WIDEBAND,MODE_CELT,MODE_HYBRID,MODE_SILK,OpusHeaderError,newOpusPacket,parseOpusExtradata,parseOpusPacket,resetOpusPacket} from './parse.js';
import type {OpusHeader,OpusPacket} from './parse.js';
import {OpusRangeDecoder} from './rc.js';
import {SilkDecoder} from './silk.js';
import {celtBandEnd,celtWindow2} from './tables.js';

/** AV_INPUT_BUFFER_PADDING_SIZE: the zeroed bytes after every packet, which the range decoder may read. */
const PADDING=64;
const SILK_FRAME_DURATION_MS=[10,20,40,60,10,20,40,60,10,20,40,60,10,20,10,20];
const SILK_RESAMPLE_DELAY=[4,8,11,11,11];
const M_LOG2_10=3.32192809488736234787;

export class OpusError extends Error {
 /** 'invalid-data' is AVERROR_INVALIDDATA (the packet is dropped, decoding continues), 'bug' AVERROR_BUG,
  * 'unsupported' a refusal of the port. */
 constructor(readonly code:'invalid-data'|'bug'|'unsupported',message:string){super(message);this.name='OpusError';}
}
export {OpusHeaderError};

/** A float pointer: a plane and an offset in samples. */
interface Ptr {a:Float32Array;at:number}
/** AVAudioFifo of float planes. */
class AudioFifo {
 private planes:Float32Array[];private count=0;
 constructor(readonly channels:number,capacity:number){this.planes=Array.from({length:channels},()=>new Float32Array(capacity));}
 size():number{return this.count;}
 reset():void{this.count=0;}
 write(src:readonly Ptr[],n:number):void{
  if(this.count+n>this.planes[0]!.length){const grown=Math.max(this.count+n,2*this.planes[0]!.length);this.planes=this.planes.map(p=>{const next=new Float32Array(grown);next.set(p.subarray(0,this.count));return next;});}
  for(let c=0;c<this.channels;c++)this.planes[c]!.set(src[c]!.a.subarray(src[c]!.at,src[c]!.at+n),this.count);
  this.count+=n;
 }
 /** Reads min(n, size) samples into dst; returns the count. */
 read(dst:readonly Ptr[],n:number):number{
  const k=Math.min(n,this.count);
  for(let c=0;c<this.channels;c++){dst[c]!.a.set(this.planes[c]!.subarray(0,k),dst[c]!.at);this.planes[c]!.copyWithin(0,k,this.count);}
  this.count-=k;
  return k;
 }
}
const planarBytes=(ptrs:readonly Ptr[],channels:number):SwrBytes=>({planes:ptrs.slice(0,channels).map(p=>new Uint8Array(p.a.buffer,p.a.byteOffset,p.a.byteLength)),offset:ptrs[0]!.at});

/** OpusStreamContext */
class OpusStream {
 readonly outputChannels:number;decodedSamples=0;
 out:(Ptr|null)[]=[null,null];
 readonly syncBuffer:AudioFifo;readonly rc=new OpusRangeDecoder();readonly redundancyRc=new OpusRangeDecoder();
 readonly silk:SilkDecoder;readonly celt:CeltDecoder;
 readonly silkOutput:Float32Array[];readonly celtOutput:Float32Array[];readonly redundancyOutput:Float32Array[];
 curOut:Ptr[]=[];
 swr:SwrContext|null=null;swrRate=0;readonly celtDelay:AudioFifo;
 silkSamplerate=0;delayedSamples=0;readonly packet:OpusPacket=newOpusPacket();redundancyIdx=0;
 private dummy=new Float32Array(0);
 constructor(outputChannels:number,applyPhaseInv:boolean){
  this.outputChannels=outputChannels;
  this.silk=new SilkDecoder(outputChannels);
  this.celt=new CeltDecoder(outputChannels,applyPhaseInv);
  this.silkOutput=[new Float32Array(960),new Float32Array(960)];
  this.celtOutput=[new Float32Array(960),new Float32Array(960)];
  this.redundancyOutput=[new Float32Array(960),new Float32Array(960)];
  this.celtDelay=new AudioFifo(outputChannels,1024);
  this.syncBuffer=new AudioFifo(outputChannels,32);
 }
 dummyPlane(samples:number):Float32Array{if(this.dummy.length<samples)this.dummy=new Float32Array(samples);return this.dummy;}
 /** swr_close */
 closeSwr():void{this.swr=null;}
 /** opus_init_resample: swr_init at the SILK rate and the initial silence. */
 initResample():void{
  const layoutMask=this.outputChannels===1?4n:3n;
  this.swr=new SwrContext({inFormat:'fltp',outFormat:'fltp',inRate:this.silkSamplerate,outRate:48000,inChannels:this.outputChannels,outChannels:this.outputChannels,
   inMask:layoutMask,outMask:layoutMask,filterSize:16,profile:'aarch64',sin:darwinSin,maxStateBytes:1<<20});
  this.swrRate=this.silkSamplerate;
  const silence=new Float32Array(16),delay:SwrBytes={planes:[0,1].slice(0,this.outputChannels).map(()=>new Uint8Array(silence.buffer)),offset:0};
  this.swr.convert({planes:[0,1].slice(0,this.outputChannels).map(()=>new Uint8Array(0)),offset:0},0,delay,SILK_RESAMPLE_DELAY[this.packet.bandwidth]!);
 }
}

const getSilkSamplerate=(config:number):number=>config<4?8000:config<8?12000:16000;
/** opus_fade as dec.o computes it: the float product in2[i]*window[i] widened, then fma(in1[i], 1.0 - window[i], that)
 * in double, rounded to float. */
function opusFade(out:Ptr,in1:Ptr,in2:Ptr,window:Float32Array,windowAt:number,len:number):void{
 for(let i=0;i<len;i++){
  const w=window[windowAt+i]!,a=in2.a[in2.at+i]!,b=in1.a[in1.at+i]!;
  out.a[out.at+i]=fadeValue(a,w,b);
 }
}
const fadeValue=(a:number,w:number,b:number):number=>Math.fround(fma64(b,1-w,Math.fround(a*w)));

/** One decoded frame: planar float samples in the output channel order (48 kHz). */
export interface OpusDecodedFrame {readonly planes:readonly Float32Array[];readonly samples:number}

/** OpusContext: opened from the stream's extradata (OpusHead) like opus_decode_init. */
export class OpusDecoder {
 readonly header:OpusHeader;readonly channels:number;readonly sampleRate=48000;readonly preSkip:number;
 private readonly streams:OpusStream[];private readonly gain:number;
 constructor(extradata:Uint8Array|null,channels=2,applyPhaseInv=true){
  this.header=parseOpusExtradata(extradata,channels);
  this.channels=this.header.channels;this.preSkip=this.header.preSkip;
  this.gain=this.header.gainI?Math.fround(darwinExp2(M_LOG2_10*(this.header.gainI/(20*256)))):0;
  this.streams=Array.from({length:this.header.streams},(_,i)=>new OpusStream(i<this.header.stereoStreams?2:1,applyPhaseInv));
  // opus_decode_packet assigns the output planes for every channel that is not a copy, silent ones included: their
  // zeroed ChannelMap points at stream 0, channel 0. A silent channel after the real one takes that pointer over and
  // leaves the real channel's plane to uninitialized frame pool memory, which cannot be reproduced.
  const owner=new Map<string,number>();
  this.header.channelMaps.forEach((map,i)=>{if(!map.copy)owner.set(`${map.streamIdx}/${map.channelIdx}`,i);});
  this.header.channelMaps.forEach((map,i)=>{
   if(!map.copy&&!map.silence&&owner.get(`${map.streamIdx}/${map.channelIdx}`)!==i)throw new OpusHeaderError('unsupported',`Opus channel mapping with silent channel ${owner.get(`${map.streamIdx}/${map.channelIdx}`)} after channel ${i} of the same stream output (the reference leaves channel ${i} uninitialized) is not implemented`);
  });
 }
 /** opus_decode_flush */
 flush():void{
  for(const s of this.streams){
   resetOpusPacket(s.packet);s.delayedSamples=0;s.celtDelay.reset();s.closeSwr();s.syncBuffer.reset();s.silk.flush();s.celt.flush();
  }
 }

 private decodeRedundancy(s:OpusStream,buf:Uint8Array,at:number,size:number):void{
  try{
   if(size<0)throw new RangeError('Invalid redundancy frame size');
   s.redundancyRc.init(buf,at,size);
   s.redundancyRc.rawInit(at+size,size);
   s.celt.decodeFrame(s.redundancyRc,s.redundancyOutput,0,s.packet.stereo+1,240,0,celtBandEnd[s.packet.bandwidth]!);
  }catch(error){
   if(error instanceof CeltError||error instanceof RangeError)throw new OpusError('invalid-data','Error decoding the redundancy frame.');
   throw error;
  }
 }
 private flushResample(s:OpusStream,nbSamples:number):void{
  const celtSize=s.celtDelay.size();
  const ret=s.swr!.convert(planarBytes(s.curOut,s.outputChannels),nbSamples,null,0);
  if(ret!==nbSamples)throw new OpusError('bug',`Wrong number of flushed samples: ${ret}`);
  if(celtSize){
   if(celtSize!==nbSamples)throw new OpusError('bug','Wrong number of CELT delay samples.');
   s.celtDelay.read(s.celtOutput.map(a=>({a,at:0})),nbSamples);
   for(let i=0;i<s.outputChannels;i++)fmac(s.curOut[i]!,{a:s.celtOutput[i]!,at:0},nbSamples);
  }
  if(s.redundancyIdx){
   for(let i=0;i<s.outputChannels;i++)opusFade(s.curOut[i]!,s.curOut[i]!,{a:s.redundancyOutput[i]!,at:120+s.redundancyIdx},celtWindow2,s.redundancyIdx,120-s.redundancyIdx);
   s.redundancyIdx=0;
  }
  for(const p of s.curOut)p.at+=nbSamples;
 }
 /** opus_decode_frame: returns the number of samples written. */
 private decodeFrame(s:OpusStream,buf:Uint8Array,data:number,sizeIn:number):number{
  let size=sizeIn,samples=s.packet.frameDuration,redundancy=0,redundancySize=0,redundancyPos=0;
  const delayedSamples=s.delayedSamples,pkt=s.packet;
  // ff_opus_rc_dec_init: init_get_bits8 rejects a negative size (a CBR code 3 padding longer than the packet parses
  // to one) with AVERROR_INVALIDDATA, which replaces the frame by silence.
  if(size<0)throw new OpusError('invalid-data','Invalid frame size.');
  s.rc.init(buf,data,size);
  if(pkt.mode===MODE_SILK||pkt.mode===MODE_HYBRID){
   if(!s.swr)s.initResample();
   let silkSamples:number;
   try{silkSamples=s.silk.decodeSuperframe(s.rc,s.silkOutput,Math.min(pkt.bandwidth,BANDWIDTH_WIDEBAND),pkt.stereo+1,SILK_FRAME_DURATION_MS[pkt.config]!);}
   catch(error){if(error instanceof RangeError)throw new OpusError('invalid-data','Error decoding a SILK frame.');throw error;}
   samples=s.swr!.convert(planarBytes(s.curOut,s.outputChannels),pkt.frameDuration,{planes:s.silkOutput.slice(0,s.outputChannels).map(a=>new Uint8Array(a.buffer)),offset:0},silkSamples);
   s.delayedSamples+=pkt.frameDuration-samples;
  }else s.silk.flush();
  const consumed=s.rc.tell();
  if(pkt.mode===MODE_HYBRID&&consumed+37<=size*8)redundancy=s.rc.decLog(12);
  else if(pkt.mode===MODE_SILK&&consumed+17<=size*8)redundancy=1;
  if(redundancy){
   redundancyPos=s.rc.decLog(1);
   if(pkt.mode===MODE_HYBRID)redundancySize=s.rc.decUint(256)+2;
   else redundancySize=size-((consumed+7)>>3);
   size-=redundancySize;
   if(size<0)throw new OpusError('invalid-data','Invalid redundancy frame size.');
   if(redundancyPos){this.decodeRedundancy(s,buf,data+size,redundancySize);s.celt.flush();}
  }
  if(pkt.mode===MODE_CELT||pkt.mode===MODE_HYBRID){
   const outTmp:Ptr[]=s.curOut.map(p=>({a:p.a,at:p.at}));
   let celtOutputSamples=samples;
   const delaySamples=s.celtDelay.size();
   if(delaySamples){
    if(pkt.mode===MODE_HYBRID){
     s.celtDelay.read(s.celtOutput.map(a=>({a,at:0})),delaySamples);
     for(let i=0;i<s.outputChannels;i++){fmac(outTmp[i]!,{a:s.celtOutput[i]!,at:0},delaySamples);outTmp[i]!.at+=delaySamples;}
     celtOutputSamples-=delaySamples;
    }else s.celtDelay.reset();
   }
   s.rc.rawInit(data+size,size);
   const hybrid=pkt.mode===MODE_HYBRID;
   try{
    if(hybrid)s.celt.decodeFrame(s.rc,s.celtOutput,0,pkt.stereo+1,pkt.frameDuration,17,celtBandEnd[pkt.bandwidth]!);
    else celtInto(s.celt,s.rc,outTmp,pkt.stereo+1,pkt.frameDuration,celtBandEnd[pkt.bandwidth]!);
   }catch(error){if(error instanceof CeltError)throw new OpusError('invalid-data',error.message);throw error;}
   if(hybrid){
    const celtDelay=pkt.frameDuration-celtOutputSamples;
    for(let i=0;i<s.outputChannels;i++)fmac(outTmp[i]!,{a:s.celtOutput[i]!,at:0},celtOutputSamples);
    s.celtDelay.write(s.celtOutput.slice(0,s.outputChannels).map(a=>({a,at:celtOutputSamples})),celtDelay);
   }
  }else s.celt.flush();
  if(s.redundancyIdx){
   for(let i=0;i<s.outputChannels;i++)opusFade(s.curOut[i]!,s.curOut[i]!,{a:s.redundancyOutput[i]!,at:120+s.redundancyIdx},celtWindow2,s.redundancyIdx,120-s.redundancyIdx);
   s.redundancyIdx=0;
  }
  if(redundancy){
   if(!redundancyPos){
    s.celt.flush();
    this.decodeRedundancy(s,buf,data+size,redundancySize);
    for(let i=0;i<s.outputChannels;i++){
     const at={a:s.curOut[i]!.a,at:s.curOut[i]!.at+samples-120+delayedSamples};
     opusFade(at,at,{a:s.redundancyOutput[i]!,at:120},celtWindow2,0,120-delayedSamples);
     if(delayedSamples)s.redundancyIdx=120-delayedSamples;
    }
   }else{
    for(let i=0;i<s.outputChannels;i++){
     const cur=s.curOut[i]!;
     cur.a.set(s.redundancyOutput[i]!.subarray(0,120),cur.at+delayedSamples);
     const at={a:cur.a,at:cur.at+120+delayedSamples};
     opusFade(at,{a:s.redundancyOutput[i]!,at:120},at,celtWindow2,0,120);
    }
   }
  }
  return samples;
 }
 /** opus_decode_subpacket */
 private decodeSubpacket(s:OpusStream,buf:Uint8Array|null,start:number,maxSamples:number):number{
  let outputSamples=0,flushNeeded=false;
  if(s.swr){
   if(buf)flushNeeded=s.packet.mode===MODE_CELT||s.swrRate!==s.silkSamplerate;
   else flushNeeded=!!s.delayedSamples;
  }
  if(!buf&&!flushNeeded)return 0;
  const dummy=(!s.out[0]||(s.outputChannels===2&&!s.out[1]))?s.dummyPlane(maxSamples):null;
  s.curOut=[0,1].slice(0,s.outputChannels).map(c=>s.out[c]?{a:s.out[c]!.a,at:s.out[c]!.at}:{a:dummy!,at:0});
  if(flushNeeded){
   try{this.flushResample(s,s.delayedSamples);}
   catch(error){if(error instanceof OpusError)throw new OpusError(error.code,'Error flushing the resampler. '+error.message);throw error;}
   s.closeSwr();
   outputSamples+=s.delayedSamples;
   s.delayedSamples=0;
   if(!buf)return outputSamples;
  }
  for(let i=0;i<s.packet.frameCount;i++){
   let samples:number;
   try{samples=this.decodeFrame(s,buf!,start+s.packet.frameOffset[i]!,s.packet.frameSize[i]!);}
   catch(error){
    if(!(error instanceof OpusError&&error.code==='invalid-data'))throw error;
    // "Error decoding an Opus frame.": the frame is replaced by silence (no AV_EF_EXPLODE).
    for(let j=0;j<s.outputChannels;j++)s.curOut[j]!.a.fill(0,s.curOut[j]!.at,s.curOut[j]!.at+s.packet.frameDuration);
    samples=s.packet.frameDuration;
   }
   outputSamples+=samples;
   for(let j=0;j<s.outputChannels;j++)s.curOut[j]!.at+=samples;
  }
  return outputSamples;
 }

 /**
  * opus_decode_packet: `packet` null drains the decoder (the flush packet of CAP_DELAY decoders). Returns null when no
  * frame is produced. Throws OpusError('invalid-data') when the reference rejects the packet.
  */
 decode(packet:Uint8Array|null):OpusDecodedFrame|null{
  const nbStreams=this.streams.length;
  let codedSamples=0,decodedSamples=Infinity,delayedSamples=0;
  for(const s of this.streams){s.out=[null,null];delayedSamples=Math.max(delayedSamples,s.delayedSamples+s.syncBuffer.size());}
  let buf:Uint8Array|null=null;
  if(packet){
   buf=new Uint8Array(packet.length+PADDING);buf.set(packet);
   const pkt=this.streams[0]!.packet;
   if(!parseOpusPacket(pkt,buf,0,packet.length,nbStreams>1))throw new OpusError('invalid-data','Error parsing the packet header.');
   codedSamples+=pkt.frameCount*pkt.frameDuration;
   this.streams[0]!.silkSamplerate=getSilkSamplerate(pkt.config);
  }
  const nbSamples=codedSamples+delayedSamples;
  if(!nbSamples)return null;
  // ff_get_buffer: one plane per output channel (the reference's contents are unspecified; every returned sample is written).
  const stride=(nbSamples+15)&~15;
  const planes=Array.from({length:this.channels},()=>new Float32Array(stride));
  const maps=this.header.channelMaps;
  for(let i=0;i<this.channels;i++){const map=maps[i]!;if(!map.copy&&!map.silence)this.streams[map.streamIdx]!.out[map.channelIdx]={a:planes[i]!,at:0};}
  for(const s of this.streams){
   const syncSize=s.syncBuffer.size();
   const sync=new Float32Array(Math.max(syncSize,1));
   const targets=[0,1].slice(0,s.outputChannels).map(c=>s.out[c]??{a:sync,at:0});
   if(!s.out[0]||(s.outputChannels===2&&!s.out[1]))if(syncSize>32)throw new OpusError('bug','Sync buffer overflow');
   const ret=s.syncBuffer.read(targets,syncSize);
   for(let c=0;c<2;c++)if(s.out[c])s.out[c]!.at+=ret;
  }
  let offset=0,remaining=packet?packet.length:0;
  for(let i=0;i<nbStreams;i++){
   const s=this.streams[i]!;
   if(i&&buf){
    if(!parseOpusPacket(s.packet,buf,offset,remaining,i!==nbStreams-1))throw new OpusError('invalid-data','Error parsing the packet header.');
    if(codedSamples!==s.packet.frameCount*s.packet.frameDuration)throw new OpusError('invalid-data',`Mismatching coded sample count in substream ${i}.`);
    s.silkSamplerate=getSilkSamplerate(s.packet.config);
   }
   const ret=this.decodeSubpacket(s,buf,offset,stride);
   s.decodedSamples=ret;
   decodedSamples=Math.min(decodedSamples,ret);
   if(!buf)continue;
   offset+=s.packet.packetSize;remaining-=s.packet.packetSize;
  }
  for(const s of this.streams){
   const bufferSamples=s.decodedSamples-decodedSamples;
   if(bufferSamples){
    const src=[0,1].slice(0,s.outputChannels).map(c=>s.out[c]?{a:s.out[c]!.a,at:s.out[c]!.at+decodedSamples}:{a:planes[0]!,at:decodedSamples});
    s.syncBuffer.write(src,bufferSamples);
   }
  }
  for(let i=0;i<this.channels;i++){
   const map=maps[i]!;
   if(map.copy)planes[i]!.set(planes[map.copyIdx]!);
   else if(map.silence)planes[i]!.fill(0);
   if(this.header.gainI&&decodedSamples>0)vectorFmulScalar(planes[i]!,0,planes[i]!,0,this.gain,Math.min(stride,(decodedSamples+7)&~7));
  }
  if(!decodedSamples)return null;
  return {planes:planes.map(p=>p.subarray(0,decodedSamples)),samples:decodedSamples};
 }
}

/** ff_vector_fmac_scalar_neon(dst, src, 1.0, len): the reference kernel runs 16 samples per step and only ends on a
 * multiple of 16. */
function fmac(dst:Ptr,src:Ptr,len:number):void{
 if(len%16)throw new OpusError('unsupported',`vector_fmac_scalar over ${len} samples (not a multiple of 16) does not terminate in the reference`);
 vectorFmacScalar(dst.a,dst.at,src.a,src.at,1,len);
}
/** The CELT-only frame decodes straight into the stream's output pointers. */
function celtInto(celt:CeltDecoder,rc:OpusRangeDecoder,out:readonly Ptr[],channels:number,frameSize:number,endBand:number):void{
 const planes=out.map(p=>p.a.subarray(p.at));
 celt.decodeFrame(rc,planes,0,channels,frameSize,0,endBand);
}
export {MODE_CELT,MODE_HYBRID,MODE_SILK};
