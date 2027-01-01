// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of the PCM paths of the pinned FFmpeg 9.0.2 libavcodec/wavpack.c (commit 946fcce0): wavpack_decode_frame,
// wavpack_decode_block, wv_get_value, get_tail, update_error_limit, wv_unpack_stereo/wv_unpack_mono and
// wv_get_value_integer/wv_get_value_float, with the safe little-endian get_bits.h reader (reads past a sub-block come
// from the packet bytes that follow it, then zero padding; the index stops 8 bits past the end) and the bytestream2
// byte reader. DSD blocks (wv_unpack_dsd_*, dsd.c) are not ported and are reported as unsupported.
// Copyright (c) 2006,2011 Konstantin Shishkov, (c) 2020 David Bryant. See ../../NOTICE-WAVPACK.
import {WV_RATES,avLog2,wpExp2,wpLog2} from './tables.js';

const MAX_TERMS=16,WV_HEADER_SIZE=32,WV_MAX_SAMPLES=150000,WV_MAX_CHANNELS=1<<12;
const WV_MONO=0x4,WV_JOINT_STEREO=0x10,WV_FLOAT_DATA=0x80,WV_FALSE_STEREO=0x40000000,WV_DSD_DATA=0x80000000;
const WV_HYBRID_MODE=0x8,WV_HYBRID_BITRATE=0x200,WV_INITIAL_BLOCK=0x800,WV_FINAL_BLOCK=0x1000,WV_SINGLE_BLOCK=WV_INITIAL_BLOCK|WV_FINAL_BLOCK;
const WV_FLT_SHIFT_ONES=0x01,WV_FLT_SHIFT_SAME=0x02,WV_FLT_SHIFT_SENT=0x04,WV_FLT_ZERO_SENT=0x08,WV_FLT_ZERO_SIGN=0x10;
const WP_IDF_MASK=0x3f,WP_IDF_ODD=0x40,WP_IDF_LONG=0x80;
const WP_ID_DECTERMS=2,WP_ID_DECWEIGHTS=3,WP_ID_DECSAMPLES=4,WP_ID_ENTROPY=5,WP_ID_HYBRID=6,WP_ID_FLOATINFO=8,WP_ID_INT32INFO=9,WP_ID_DATA=10,WP_ID_EXTRABITS=12,WP_ID_CHANINFO=13,WP_ID_DSD_DATA=14,WP_ID_SAMPLE_RATE=0x27;
/** AV_INPUT_BUFFER_PADDING_SIZE: zero bytes after every packet. */
const PADDING=64;

export type WavpackSampleFormat='s16p'|'s32p'|'fltp';
export class WavpackDecodeError extends Error {
 constructor(message:string,readonly code:'invalid-data'|'unsupported'='invalid-data'){super(message);}
}
export interface WavpackDecodedFrame {
 readonly samples:number;readonly sampleRate:number;readonly channels:number;
 /** Native-order channel mask of the decoder's channel layout. */
 readonly channelMask:bigint;
 readonly sampleFormat:WavpackSampleFormat;
 /** avctx->bits_per_raw_sample: ((flags & 3) + 1) * 8 of the packet's first block. */
 readonly bitsPerRawSample:number;
 /** One plane per channel: Int16Array (s16p), Int32Array (s32p) or Float32Array (fltp). */
 readonly planes:readonly (Int16Array|Int32Array|Float32Array)[];
}
export type WavpackDecodeResult=
 {readonly frame:WavpackDecodedFrame;readonly error:null;readonly messages:readonly string[]}|
 {readonly frame:null;readonly error:'invalid-data'|'unsupported-dsd'|'unsupported-layout';readonly messages:readonly string[]};

/** GetBitContext (BITSTREAM_READER_LE, safe reader) over packet bytes with zero padding past the packet. */
class Bits {
 index=0;sizeBits=0;base=0;
 constructor(private buf:Uint8Array){}
 init(buf:Uint8Array,base:number,bytes:number){this.buf=buf;this.base=base;this.sizeBits=bytes*8;this.index=0;}
 private byte(at:number):number{return at<this.buf.length?this.buf[at]!:0;}
 bit():number{
  const r=(this.byte(this.base+(this.index>>3))>>(this.index&7))&1;
  if(this.index<this.sizeBits+8)this.index++;
  return r;
 }
 /** get_bits / get_bits_long for 0 <= n <= 32. */
 bits(n:number):number{
  if(!n)return 0;
  let value=0,got=0,pos=this.index;
  while(got<n){
   const shift=pos&7,take=Math.min(8-shift,n-got),part=(this.byte(this.base+(pos>>3))>>shift)&((1<<take)-1);
   value+=part*2**got;got+=take;pos+=take;
  }
  this.index=Math.min(this.sizeBits+8,this.index+n);
  return value>>>0;
 }
 left():number{return this.sizeBits-this.index;}
 /** get_unary(gb, 0, 33). */
 unary033():number{let i=0;for(;i<33&&this.bit()!==0;i++);return i;}
}
/** GetByteContext: checked reads stop at the end; the unchecked get_le16u may run past it into the packet. */
class Bytes {
 constructor(readonly buf:Uint8Array,public pos:number,readonly end:number){}
 private at(i:number){return i<this.buf.length&&i>=0?this.buf[i]!:0;}
 left(){return this.end-this.pos;}
 u8(){if(this.end-this.pos<1){this.pos=this.end;return 0;}return this.at(this.pos++);}
 le16(){if(this.end-this.pos<2){this.pos=this.end;return 0;}const v=this.at(this.pos)|this.at(this.pos+1)<<8;this.pos+=2;return v;}
 le16u(){const v=this.at(this.pos)|this.at(this.pos+1)<<8;this.pos+=2;return v;}
 le24(){if(this.end-this.pos<3){this.pos=this.end;return 0;}const v=this.at(this.pos)|this.at(this.pos+1)<<8|this.at(this.pos+2)<<16;this.pos+=3;return v;}
 le32(){if(this.end-this.pos<4){this.pos=this.end;return 0;}const v=(this.at(this.pos)|this.at(this.pos+1)<<8|this.at(this.pos+2)<<16|this.at(this.pos+3)<<24)>>>0;this.pos+=4;return v;}
 skip(n:number){this.pos+=Math.min(this.end-this.pos,n);}
}
interface Decorr {delta:number;value:number;weightA:number;weightB:number;samplesA:Int32Array;samplesB:Int32Array}
interface WvChannel {median:Int32Array;slowLevel:number;errorLimit:number;bitrateAcc:number;bitrateDelta:number}
const newDecorr=():Decorr=>({delta:0,value:0,weightA:0,weightB:0,samplesA:new Int32Array(8),samplesB:new Int32Array(8)});
const newChannel=():WvChannel=>({median:new Int32Array(3),slowLevel:0,errorLimit:0,bitrateAcc:0,bitrateDelta:0});
/** WavpackFrameContext: one per block index, persisting across packets as in Native. */
class FrameContext {
 frameFlags=0;stereo=0;stereoIn=0;joint=0;samples=0;terms=0;
 decorr:Decorr[]=Array.from({length:MAX_TERMS},newDecorr);
 zero=0;one=0;zeroes=0;extraBits=0;and=0;or=0;shift=0;postShift=0;hybrid=0;hybridBitrate=0;hybridMaxclip=0;hybridMinclip=0;
 floatFlag=0;floatShift=0;floatMaxExp=0;
 ch:WvChannel[]=[newChannel(),newChannel()];
 gotExtraBits=0;
 gb=new Bits(new Uint8Array(0));gbExtra=new Bits(new Uint8Array(0));
}
const LEVEL_DECAY=(a:number)=>(a+0x80)>>8;
/** (weight * (int64_t)sample + 512) >> 10 exactly. */
function weighted64(weight:number,sample:number):number{
 const p=weight*sample;
 if(Math.abs(p)<2**52)return Math.floor((p+512)/1024);
 return Number((BigInt(weight)*BigInt(sample)+512n)>>10n);
}
/** (int)(weight * (unsigned)sample + 512) >> 10. */
const weighted32=(weight:number,sample:number)=>(Math.imul(weight,sample)+512|0)>>10;

export class WavpackDecoder {
 private readonly fdec:FrameContext[]=[];
 private samples=0;private chOffset=0;
 private sampleRate=0;private channels=0;private channelMask=0n;private sampleFormat:WavpackSampleFormat='s16p';private bitsPerRawSample=0;
 private planes:(Int16Array|Int32Array|Float32Array)[]=[];
 private messages:string[]=[];
 private log(message:string){this.messages.push(message);}

 /** wavpack_decode_frame for one demuxer packet (one or more blocks). */
 decode(packet:Uint8Array):WavpackDecodeResult{
  this.messages=[];
  const fail=(error:'invalid-data'|'unsupported-dsd'|'unsupported-layout'):WavpackDecodeResult=>({frame:null,error,messages:this.messages});
  if(packet.length<=WV_HEADER_SIZE)return fail('invalid-data');
  const buf=new Uint8Array(packet.length+PADDING);buf.set(packet);
  const rl32=(at:number)=>(buf[at]!|buf[at+1]!<<8|buf[at+2]!<<16|buf[at+3]!<<24)>>>0;
  this.chOffset=0;
  this.samples=rl32(20)|0;
  const frameFlags=rl32(24);
  if(this.samples<=0||this.samples>WV_MAX_SAMPLES){this.log(`Invalid number of samples: ${this.samples}`);return fail('invalid-data');}
  if(frameFlags&WV_DSD_DATA){this.log('DSD (pulse density modulation) WavPack blocks are not implemented');return fail('unsupported-dsd');}
  let at=0,size=packet.length,block=0;
  while(size>WV_HEADER_SIZE){
   const frameSize=(rl32(at+4)|0)-12;
   at+=20;size-=20;
   if(frameSize<=0||frameSize>size){this.log(`Block ${block} has invalid size (size ${frameSize} vs. ${size} bytes left)`);return fail('invalid-data');}
   const result=this.decodeBlock(block,buf,at,frameSize);
   if(result!==null)return fail(result);
   block++;at+=frameSize;size-=frameSize;
  }
  if(this.chOffset!==this.channels){this.log('Not enough channels coded in a packet.');return fail('invalid-data');}
  return {frame:{samples:this.samples,sampleRate:this.sampleRate,channels:this.channels,channelMask:this.channelMask,sampleFormat:this.sampleFormat,bitsPerRawSample:this.bitsPerRawSample,planes:this.planes},error:null,messages:this.messages};
 }

 /** wavpack_decode_block; null on success. */
 private decodeBlock(blockNo:number,buf:Uint8Array,start:number,length:number):'invalid-data'|'unsupported-dsd'|'unsupported-layout'|null{
  while(blockNo>=this.fdec.length)this.fdec.push(new FrameContext());
  const s=this.fdec[blockNo]!;
  for(const d of s.decorr){d.delta=0;d.value=0;d.weightA=0;d.weightB=0;d.samplesA.fill(0);d.samplesB.fill(0);}
  for(const c of s.ch){c.median.fill(0);c.slowLevel=0;c.errorLimit=0;c.bitrateAcc=0;c.bitrateDelta=0;}
  s.extraBits=0;s.and=s.or=s.shift=0;s.gotExtraBits=0;
  const gb=new Bytes(buf,start,start+length);
  let gotTerms=0,gotWeights=0,gotSamples=0,gotEntropy=0,gotPcm=0,gotFloat=0,gotHybrid=0,gotDsd=0;
  let chan=0,sampleRate=0,chmask=0n;
  s.samples=gb.le32()|0;
  if(s.samples!==this.samples){this.log(`Mismatching number of samples in a sequence: ${this.samples} and ${s.samples}`);return 'invalid-data';}
  s.frameFlags=gb.le32();
  const sampleFmt:WavpackSampleFormat=s.frameFlags&(WV_FLOAT_DATA|WV_DSD_DATA)?'fltp':(s.frameFlags&3)<=1?'s16p':'s32p';
  if(this.chOffset&&this.sampleFormat!==sampleFmt)return 'invalid-data';
  const bpp=sampleFmt==='s16p'?2:4,origBpp=((s.frameFlags&3)+1)<<3;
  const multiblock=(s.frameFlags&WV_SINGLE_BLOCK)!==WV_SINGLE_BLOCK;
  s.stereo=s.frameFlags&WV_MONO?0:1;
  s.stereoIn=s.frameFlags&WV_FALSE_STEREO?0:s.stereo;
  s.joint=s.frameFlags&WV_JOINT_STEREO;
  s.hybrid=s.frameFlags&WV_HYBRID_MODE;
  s.hybridBitrate=s.frameFlags&WV_HYBRID_BITRATE;
  s.postShift=bpp*8-origBpp+((s.frameFlags>>>13)&0x1f);
  if(s.postShift<0||s.postShift>31)return 'invalid-data';
  s.hybridMaxclip=origBpp===32?0x7fffffff:(1<<(origBpp-1))-1;
  s.hybridMinclip=origBpp===32?-2147483648:-(1<<(origBpp-1));
  gb.le32();// s->CRC (checked only under AV_EF_CRCCHECK, which is off by default)
  // parse metadata blocks
  while(gb.left()){
   const id=gb.u8();let size=gb.u8();
   if(id&WP_IDF_LONG)size|=gb.le16u()<<8;
   size<<=1;
   const ssize=size;
   if(id&WP_IDF_ODD)size--;
   if(size<0){this.log(`Got incorrect block ${id.toString(16).toUpperCase().padStart(2,'0')} with size ${size}`);break;}
   if(gb.left()<ssize){this.log(`Block size ${size} is out of bounds`);break;}
   switch(id&WP_IDF_MASK){
    case WP_ID_DECTERMS:
     if(size>MAX_TERMS){this.log('Too many decorrelation terms');s.terms=0;gb.skip(ssize);continue;}
     s.terms=size;
     for(let i=0;i<s.terms;i++){const val=gb.u8(),d=s.decorr[s.terms-i-1]!;d.value=(val&0x1f)-5;d.delta=val>>5;}
     gotTerms=1;break;
    case WP_ID_DECWEIGHTS:{
     if(!gotTerms){this.log('No decorrelation terms met');continue;}
     const weights=size>>s.stereoIn;
     if(weights>MAX_TERMS||weights>s.terms){this.log('Too many decorrelation weights');gb.skip(ssize);continue;}
     for(let i=0;i<weights;i++){
      const d=s.decorr[s.terms-i-1]!;
      let t=(gb.u8()<<24)>>24;
      d.weightA=t*8;
      if(d.weightA>0)d.weightA+=(d.weightA+64)>>7;
      if(s.stereoIn){t=(gb.u8()<<24)>>24;d.weightB=t*8;if(d.weightB>0)d.weightB+=(d.weightB+64)>>7;}
     }
     gotWeights=1;break;
    }
    case WP_ID_DECSAMPLES:{
     if(!gotTerms){this.log('No decorrelation terms met');continue;}
     let t=0;
     for(let i=s.terms-1;i>=0&&t<size;i--){
      const d=s.decorr[i]!;
      if(d.value>8){
       d.samplesA[0]=wpExp2(gb.le16());d.samplesA[1]=wpExp2(gb.le16());
       if(s.stereoIn){d.samplesB[0]=wpExp2(gb.le16());d.samplesB[1]=wpExp2(gb.le16());t+=4;}
       t+=4;
      }else if(d.value<0){
       d.samplesA[0]=wpExp2(gb.le16());d.samplesB[0]=wpExp2(gb.le16());t+=4;
      }else{
       for(let j=0;j<d.value;j++){d.samplesA[j]=wpExp2(gb.le16());if(s.stereoIn)d.samplesB[j]=wpExp2(gb.le16());}
       t+=d.value*2*(s.stereoIn+1);
      }
     }
     gotSamples=1;break;
    }
    case WP_ID_ENTROPY:
     if(size!==6*(s.stereoIn+1)){this.log(`Entropy vars size should be ${6*(s.stereoIn+1)}, got ${size}.`);gb.skip(ssize);continue;}
     for(let j=0;j<=s.stereoIn;j++)for(let i=0;i<3;i++)s.ch[j]!.median[i]=wpExp2(gb.le16());
     gotEntropy=1;break;
    case WP_ID_HYBRID:
     if(s.hybridBitrate)for(let i=0;i<=s.stereoIn;i++){s.ch[i]!.slowLevel=wpExp2(gb.le16());size-=2;}
     for(let i=0;i<s.stereoIn+1;i++){s.ch[i]!.bitrateAcc=(gb.le16()<<16)>>>0;size-=2;}
     if(size>0)for(let i=0;i<s.stereoIn+1;i++)s.ch[i]!.bitrateDelta=wpExp2(gb.le16())>>>0;
     else for(let i=0;i<s.stereoIn+1;i++)s.ch[i]!.bitrateDelta=0;
     gotHybrid=1;break;
    case WP_ID_INT32INFO:{
     if(size!==4){this.log(`Invalid INT32INFO, size = ${size}`);gb.skip(ssize-4);continue;}
     const val=[gb.u8(),gb.u8(),gb.u8(),gb.u8()];
     if(val[0]!>30){this.log(`Invalid INT32INFO, extra_bits = ${val[0]} (> 30)`);continue;}
     s.extraBits=val[0]!;
     if(val[1])s.shift=val[1];
     if(val[2]){s.and=s.or=1;s.shift=val[2];}
     if(val[3]){s.and=1;s.shift=val[3];}
     if(s.shift>31){this.log(`Invalid INT32INFO, shift = ${s.shift} (> 31)`);s.and=s.or=s.shift=0;continue;}
     // original WavPack decoder forces 32-bit lossy sound to be treated as 24-bit one in order to have proper clipping
     if(s.hybrid&&bpp===4&&s.postShift<8&&s.shift>8){s.postShift+=8;s.shift-=8;s.hybridMaxclip>>=8;s.hybridMinclip>>=8;}
     break;
    }
    case WP_ID_FLOATINFO:
     if(size!==4){this.log(`Invalid FLOATINFO, size = ${size}`);gb.skip(ssize);continue;}
     s.floatFlag=gb.u8();s.floatShift=gb.u8();s.floatMaxExp=gb.u8();
     if(s.floatShift>31){this.log(`Invalid FLOATINFO, shift = ${s.floatShift} (> 31)`);s.floatShift=0;continue;}
     gotFloat=1;gb.skip(1);break;
    case WP_ID_DATA:
     s.gb.init(buf,gb.pos,size);gb.skip(size);gotPcm=1;break;
    case WP_ID_DSD_DATA:{
     // The DSD payload itself is not decoded (DSD frames are refused above); a stray sub-block in a PCM frame is
     // parsed as far as Native does and then fails as a PCM/DSD mix.
     if(size<2){this.log(`Invalid DSD_DATA, size = ${size}`);gb.skip(ssize);continue;}
     const rateX=gb.u8();
     if(rateX>30)return 'invalid-data';
     const dsdMode=gb.u8();
     if(dsdMode&&dsdMode!==1&&dsdMode!==3){this.log(`Invalid DSD encoding mode: ${dsdMode}`);return 'invalid-data';}
     gb.skip(size-2);gotDsd=1;break;
    }
    case WP_ID_EXTRABITS:
     if(size<=4){this.log(`Invalid EXTRABITS, size = ${size}`);gb.skip(size);continue;}
     s.gbExtra.init(buf,gb.pos,size);
     s.gbExtra.bits(32);// s->crc_extra_bits
     gb.skip(size);s.gotExtraBits=1;break;
    case WP_ID_CHANINFO:
     if(size<=1){this.log('Insufficient channel information');return 'invalid-data';}
     chan=gb.u8();
     switch(size-2){
      case 0:chmask=BigInt(gb.u8());break;
      case 1:chmask=BigInt(gb.le16());break;
      case 2:chmask=BigInt(gb.le24());break;
      case 3:chmask=BigInt(gb.le32());break;
      case 4:gb.u8();chan|=(gb.u8()&0xf)<<8;chan+=1;chmask=BigInt(gb.le24());break;
      case 5:gb.u8();chan|=(gb.u8()&0xf)<<8;chan+=1;chmask=BigInt(gb.le32());break;
      default:this.log(`Invalid channel info size ${size}`);
     }
     break;
    case WP_ID_SAMPLE_RATE:
     if(size!==3){this.log('Invalid custom sample rate.');return 'invalid-data';}
     sampleRate=gb.le24();break;
    default:gb.skip(size);
   }
   if(id&WP_IDF_ODD)gb.skip(1);
  }
  if(gotPcm){
   if(!gotTerms){this.log('No block with decorrelation terms');return 'invalid-data';}
   if(!gotWeights){this.log('No block with decorrelation weights');return 'invalid-data';}
   if(!gotSamples){this.log('No block with decorrelation samples');return 'invalid-data';}
   if(!gotEntropy){this.log('No block with entropy info');return 'invalid-data';}
   if(s.hybrid&&!gotHybrid){this.log('Hybrid config not found');return 'invalid-data';}
   if(!gotFloat&&sampleFmt==='fltp'){this.log('Float information not found');return 'invalid-data';}
   if(s.gotExtraBits&&sampleFmt!=='fltp'){
    const size=s.gbExtra.left(),wanted=(s.samples*s.extraBits)<<s.stereoIn;
    if(size<wanted){this.log('Too small EXTRABITS');s.gotExtraBits=0;}
   }
  }
  if(!gotPcm&&!gotDsd){this.log('Packed samples not found');return 'invalid-data';}
  if(gotDsd){this.log('Invalid PCM/DSD mix encountered');return 'invalid-data';}
  if(!this.chOffset){
   const sr=(s.frameFlags>>>23)&0xf;let newSampleRate:number;
   if(sr===0xf){if(!sampleRate){this.log('Custom sample rate missing.');return 'invalid-data';}newSampleRate=sampleRate;}
   else newSampleRate=WV_RATES[sr]!;
   let channels:number,mask:bigint;
   if(multiblock){
    if(chmask){
     mask=chmask;channels=popcount(chmask);
     if(chan&&channels!==chan){this.log('Channel mask does not match the channel count');return 'invalid-data';}
    }else{
     // av_channel_layout_default: no channels fails below ("Too many channels"); other counts without a native layout
     // get an unspecified order, which is not modeled.
     const layout=chan?defaultLayoutMask(chan):0n;
     if(layout===null){this.log(`WavPack streams of ${chan} channels without a channel mask (an unspecified channel order) are not implemented`);return 'unsupported-layout';}
     channels=chan;mask=layout;
    }
   }else{channels=s.stereo+1;mask=s.stereo?3n:4n;}
   if(channels>WV_MAX_CHANNELS)return 'invalid-data';
   this.channels=channels;this.channelMask=mask;this.sampleRate=newSampleRate;this.sampleFormat=sampleFmt;this.bitsPerRawSample=origBpp;
   // ff_thread_get_buffer: a fresh frame of s->samples per channel.
   const Plane=sampleFmt==='s16p'?Int16Array:sampleFmt==='s32p'?Int32Array:Float32Array;
   this.planes=Array.from({length:channels},()=>new Plane(this.samples));
  }
  if(this.chOffset+s.stereo>=this.channels){
   this.log('Too many channels coded in a packet.');
   return !this.chOffset?'invalid-data':null;
  }
  const left=this.planes[this.chOffset]!,right=s.stereo?this.planes[this.chOffset+1]!:null;
  this.chOffset+=1+s.stereo;
  if(s.stereoIn){
   if(!this.unpackStereo(s,storage(left),storage(right!)))return 'invalid-data';
  }else{
   this.unpackMono(s,storage(left));
   if(right)new Uint8Array(right.buffer,right.byteOffset,right.byteLength).set(new Uint8Array(left.buffer,left.byteOffset,left.byteLength));
  }
  return null;
 }

 /** update_error_limit; false is AVERROR_INVALIDDATA. */
 private updateErrorLimit(s:FrameContext):boolean{
  const br=[0,0],sl=[0,0];
  for(let i=0;i<=s.stereoIn;i++){
   const c=s.ch[i]!;
   if(c.bitrateAcc>0xffffffff-c.bitrateDelta)return false;
   c.bitrateAcc=(c.bitrateAcc+c.bitrateDelta)>>>0;
   br[i]=c.bitrateAcc>>>16;sl[i]=LEVEL_DECAY(c.slowLevel);
  }
  if(s.stereoIn&&s.hybridBitrate){
   const balance=(sl[1]!-sl[0]!+br[1]!+1)>>1;
   if(balance>br[0]!){br[1]=br[0]!*2;br[0]=0;}
   else if(-balance>br[0]!){br[0]=br[0]!*2;br[1]=0;}
   else{br[1]=br[0]!+balance;br[0]=br[0]!-balance;}
  }
  for(let i=0;i<=s.stereoIn;i++){
   const c=s.ch[i]!;
   if(s.hybridBitrate)c.errorLimit=sl[i]!-br[i]!>-0x100?wpExp2(sl[i]!-br[i]!+0x100):0;
   else c.errorLimit=wpExp2(br[i]!);
  }
  return true;
 }

 /** wv_get_value: the residual, or null for *last (out of bits or a bad code). */
 private getValue(s:FrameContext,gb:Bits,channel:number):number|null{
  const c=s.ch[channel]!,m=c.median;
  const error=():null=>{const left=gb.left();if(left<=0)this.log(`Too few bits (${left}) left`);return null;};
  if((s.ch[0]!.median[0]!>>>0)<2&&(s.ch[1]!.median[0]!>>>0)<2&&!s.zero&&!s.one){
   if(s.zeroes){
    s.zeroes--;
    if(s.zeroes){c.slowLevel=c.slowLevel-LEVEL_DECAY(c.slowLevel)|0;return 0;}
   }else{
    let t=gb.unary033();
    if(t>=2){
     if(t>=32||gb.left()<t-1)return error();
     t=(gb.bits(t-1)|(1<<(t-1)))>>>0;
    }else if(gb.left()<0)return error();
    s.zeroes=t|0;
    if(s.zeroes){
     s.ch[0]!.median.fill(0);s.ch[1]!.median.fill(0);
     c.slowLevel=c.slowLevel-LEVEL_DECAY(c.slowLevel)|0;return 0;
    }
   }
  }
  let t:number;
  if(s.zero){t=0;s.zero=0;}
  else{
   t=gb.unary033();
   if(gb.left()<0)return error();
   if(t===16){
    const t2=gb.unary033();
    if(t2<2){if(gb.left()<0)return error();t+=t2;}
    else{
     if(t2>=32||gb.left()<t2-1)return error();
     t=t+(gb.bits(t2-1)|(1<<(t2-1)))|0;
    }
   }
   if(s.one){s.one=t&1;t=(t>>1)+1;}
   else{s.one=t&1;t>>=1;}
   s.zero=s.one?0:1;
  }
  if(s.hybrid&&!channel&&!this.updateErrorLimit(s))return error();
  const GET=(n:number)=>(m[n]!>>4)+1;
  const DEC=(n:number)=>{const d=128>>n;m[n]=m[n]!-Math.imul(Math.trunc(((m[n]!+(128>>n)-2)|0)/d),2);};
  const INC=(n:number)=>{const d=128>>n;m[n]=m[n]!+Math.imul(Math.trunc(((m[n]!+(128>>n))|0)/d),5);};
  let base:number,add:number;
  if(!t){base=0;add=GET(0)-1;DEC(0);}
  else if(t===1){base=GET(0);add=GET(1)-1;INC(0);DEC(1);}
  else if(t===2){base=GET(0)+GET(1)|0;add=GET(2)-1;INC(0);INC(1);DEC(2);}
  else{base=GET(0)+GET(1)+Math.imul(GET(2),t-2)|0;add=GET(2)-1;INC(0);INC(1);INC(2);}
  let ret:number;
  if(!c.errorLimit){
   ret=base+this.getTail(gb,add>>>0)|0;
   if(gb.left()<=0)return error();
  }else{
   let mid=((base*2+add+1)>>>0)>>>1;
   mid|=0;
   while(add>c.errorLimit){
    if(gb.left()<=0)return error();
    if(gb.bit()){add=add-((mid-base)>>>0)|0;base=mid;}
    else add=((mid-base)>>>0)-1|0;
    mid=(((base*2+add+1)>>>0)>>>1)|0;
   }
   ret=mid;
  }
  const sign=gb.bit();
  if(s.hybridBitrate)c.slowLevel=c.slowLevel+wpLog2(ret)-LEVEL_DECAY(c.slowLevel)|0;
  return sign?~ret:ret;
 }
 /** get_tail(gb, k) for unsigned k. */
 private getTail(gb:Bits,k:number):number{
  if(k<1)return 0;
  const p=avLog2(k),e=2**(p+1)-k-1;
  let res=gb.bits(p);
  if(res>=e)res=res*2-e+gb.bit();
  return res>>>0;
 }
 /** wv_get_value_integer. */
 private valueInteger(s:FrameContext,input:number):number{
  let S=input>>>0;
  if(s.extraBits){
   S=Math.imul(S,1<<s.extraBits)>>>0;
   if(s.gotExtraBits&&s.gbExtra.left()>=s.extraBits)S=(S|s.gbExtra.bits(s.extraBits))>>>0;
  }
  let bit=((S&s.and)|s.or)>>>0;
  bit=(((S+bit)<<s.shift)-bit)|0;
  if(s.hybrid)bit=bit<s.hybridMinclip?s.hybridMinclip:bit>s.hybridMaxclip?s.hybridMaxclip:bit;
  return bit<<s.postShift;
 }
 /** wv_get_value_float: the binary32 bit pattern. */
 private valueFloat(s:FrameContext,input:number):number{
  let S=input|0,sign:number,exp=s.floatMaxExp;
  const x=s.gbExtra;
  if(s.gotExtraBits){
   const maxBits=1+23+8+1,leftBits=x.left();
   if(leftBits+8*PADDING<maxBits)return 0;
  }
  if(S){
   S=Math.imul(S,1<<s.floatShift);
   sign=S<0?1:0;
   if(sign)S=-S|0;
   if((S>>>0)>=0x1000000){
    if(s.gotExtraBits&&x.bit())S=x.bits(23);else S=0;
    exp=255;
   }else if(exp){
    let shift=23-avLog2(S);
    exp=s.floatMaxExp;
    if(exp<=shift)shift=--exp;
    exp-=shift;
    if(shift){
     S<<=shift;
     if(s.floatFlag&WV_FLT_SHIFT_ONES||(s.gotExtraBits&&s.floatFlag&WV_FLT_SHIFT_SAME&&x.bit()))S|=(1<<shift)-1;
     else if(s.gotExtraBits&&s.floatFlag&WV_FLT_SHIFT_SENT)S|=x.bits(shift);
    }
   }else exp=s.floatMaxExp;
   S&=0x7fffff;
  }else{
   sign=0;exp=0;
   if(s.gotExtraBits&&s.floatFlag&WV_FLT_ZERO_SENT){
    if(x.bit()){
     S=x.bits(23);
     if(s.floatMaxExp>=25)exp=x.bits(8);
     sign=x.bit();
    }else if(s.floatFlag&WV_FLT_ZERO_SIGN)sign=x.bit();
   }
  }
  return ((sign<<31)|(exp<<23)|S)>>>0;
 }
 /** Integer samples, or the binary32 bit patterns of float samples (kept exact, NaN payloads included). */
 private store(s:FrameContext,dst:Int16Array|Int32Array|Uint32Array,index:number,value:number){
  if(this.sampleFormat==='fltp')dst[index]=this.valueFloat(s,value);
  else dst[index]=this.valueInteger(s,value);
 }
 /** wv_unpack_stereo; false is AVERROR_INVALIDDATA ("sample too large" under s16p). */
 private unpackStereo(s:FrameContext,dstL:Int16Array|Int32Array|Uint32Array,dstR:Int16Array|Int32Array|Uint32Array):boolean{
  const gb=s.gb,s16=this.sampleFormat==='s16p',w=s16?weighted32:weighted64;
  let count=0,pos=0,last=false;
  s.one=s.zero=s.zeroes=0;
  do{
   const l=this.getValue(s,gb,0);if(l===null){last=true;break;}
   const r=this.getValue(s,gb,1);if(r===null){last=true;break;}
   let L=l,R=r;
   for(let i=0;i<s.terms;i++){
    const d=s.decorr[i]!,t=d.value;
    if(t>0){
     let A:number,B:number,j:number;
     if(t>8){
      if(t&1){A=2*d.samplesA[0]!-d.samplesA[1]!|0;B=2*d.samplesB[0]!-d.samplesB[1]!|0;}
      else{A=(3*d.samplesA[0]!-d.samplesA[1]!|0)>>1;B=(3*d.samplesB[0]!-d.samplesB[1]!|0)>>1;}
      d.samplesA[1]=d.samplesA[0]!;d.samplesB[1]=d.samplesB[0]!;j=0;
     }else{A=d.samplesA[pos]!;B=d.samplesB[pos]!;j=(pos+t)&7;}
     const L2=L+w(d.weightA,A)|0,R2=R+w(d.weightB,B)|0;
     if(A&&L)d.weightA=d.weightA-Math.imul((((L^A)>>30)&2)-1,d.delta)|0;
     if(B&&R)d.weightB=d.weightB-Math.imul((((R^B)>>30)&2)-1,d.delta)|0;
     d.samplesA[j]=L=L2;d.samplesB[j]=R=R2;
    }else if(t===-1){
     const L2=L+w(d.weightA,d.samplesA[0]!)|0;
     d.weightA=clipWeight(d.weightA,d.delta,d.samplesA[0]!,L);
     L=L2;
     const R2=R+w(d.weightB,L2)|0;
     d.weightB=clipWeight(d.weightB,d.delta,L2,R);
     R=R2;d.samplesA[0]=R;
    }else{
     let R2=R+w(d.weightB,d.samplesB[0]!)|0;
     d.weightB=clipWeight(d.weightB,d.delta,d.samplesB[0]!,R);
     R=R2;
     if(t===-3){R2=d.samplesA[0]!;d.samplesA[0]=R;}
     const L2=L+w(d.weightA,R2)|0;
     d.weightA=clipWeight(d.weightA,d.delta,R2,L);
     L=L2;d.samplesB[0]=L;
    }
   }
   if(s16&&Math.abs(L)+Math.abs(R)>(1<<19)){this.log(`sample ${L} ${R} too large`);return false;}
   pos=(pos+1)&7;
   if(s.joint){R=R-(L>>1)|0;L=L+R|0;}
   this.store(s,dstL,count,L);this.store(s,dstR,count,R);
   count++;
  }while(!last&&count<s.samples);
  if(last&&count<s.samples){dstL.fill(0,count);dstR.fill(0,count);}
  return true;
 }
 /** wv_unpack_mono. */
 private unpackMono(s:FrameContext,dst:Int16Array|Int32Array|Uint32Array):void{
  const gb=s.gb,w=this.sampleFormat==='s16p'?weighted32:weighted64;
  let count=0,pos=0,last=false;
  s.one=s.zero=s.zeroes=0;
  do{
   const v=this.getValue(s,gb,0);
   let S=0;
   if(v===null){last=true;break;}
   let T=v;
   for(let i=0;i<s.terms;i++){
    const d=s.decorr[i]!,t=d.value;let A:number,j:number;
    if(t>8){
     A=t&1?2*d.samplesA[0]!-d.samplesA[1]!|0:(3*d.samplesA[0]!-d.samplesA[1]!|0)>>1;
     d.samplesA[1]=d.samplesA[0]!;j=0;
    }else{A=d.samplesA[pos]!;j=(pos+t)&7;}
    S=T+w(d.weightA,A)|0;
    if(A&&T)d.weightA=d.weightA-Math.imul((((T^A)>>30)&2)-1,d.delta)|0;
    d.samplesA[j]=T=S;
   }
   pos=(pos+1)&7;
   this.store(s,dst,count,S);
   count++;
  }while(!last&&count<s.samples);
  if(last&&count<s.samples)dst.fill(0,count);
 }
}
/** Float planes are written through their bit patterns. */
const storage=(plane:Int16Array|Int32Array|Float32Array):Int16Array|Int32Array|Uint32Array=>plane instanceof Float32Array?new Uint32Array(plane.buffer,plane.byteOffset,plane.length):plane;
/** UPDATE_WEIGHT_CLIP. */
function clipWeight(weight:number,delta:number,samples:number,input:number):number{
 if(samples&&input){
  if((samples^input)<0){weight-=delta;if(weight<-1024)weight=-1024;}
  else{weight+=delta;if(weight>1024)weight=1024;}
 }
 return weight;
}
function popcount(mask:bigint):number{let n=0;for(let m=mask;m;m>>=1n)if(m&1n)n++;return n;}
/** av_channel_layout_default for the native-order layouts; null for an unspecified order (or no channels). */
function defaultLayoutMask(channels:number):bigint|null{
 const rows:Record<number,bigint>={1:4n,2:3n,3:11n,4:263n,5:55n,6:63n,7:1807n,8:1599n,10:185871n,12:185919n,14:186111n,16:206158616319n,24:2164663779327n};
 return rows[channels]??null;
}
