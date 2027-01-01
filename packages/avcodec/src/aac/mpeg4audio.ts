// SPDX-License-Identifier: LGPL-2.1-or-later
// MPEG-4 AudioSpecificConfig parsing after the pinned FFmpeg 9.0.2 libavcodec/mpeg4audio.c (ff_mpeg4audio_get_config_gb,
// avpriv_mpeg4audio_get_config2, parse_config_ALS, ff_mpeg4audio_channels), mpeg4audio_sample_rates.h and the PCE copy of
// mpeg4audio_copy_pce.h (ff_copy_pce_data). Reads use the safe get_bits.h reader: bits past the buffer read as the zero
// padding. See ../../NOTICE-MPEG4AUDIO.
import {BitReader} from '../mp3/bits.js';

/** enum AudioObjectType values this file names. */
export const AOT_AAC_MAIN=1,AOT_AAC_LC=2,AOT_AAC_SSR=3,AOT_AAC_LTP=4,AOT_SBR=5,AOT_ER_AAC_LC=17,AOT_ER_BSAC=22,AOT_ER_AAC_LD=23,AOT_PS=29,AOT_ESCAPE=31,AOT_ALS=36,AOT_ER_AAC_ELD=39,AOT_USAC=42;
/** ff_mpeg4audio_sample_rates: 13 rates padded with zeros. */
export const mpeg4audioSampleRates:readonly number[]=Object.freeze([96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350,0,0,0]);
/** ff_mpeg4audio_channels. */
export const mpeg4audioChannels:readonly number[]=Object.freeze([0,1,2,3,4,5,6,8,0,0,0,7,8,24,8]);
/** MAX_PCE_SIZE: the largest PCE including the 3-bit ID_PCE marker and the comment. */
export const MAX_PCE_SIZE=320;

/** MPEG4AudioConfig. */
export interface Mpeg4AudioConfig {
 readonly objectType:number;readonly samplingIndex:number;readonly sampleRate:number;readonly chanConfig:number;
 /** -1 implicit, 1 presence. */
 readonly sbr:number;readonly extObjectType:number;readonly extSamplingIndex:number;readonly extSampleRate:number;readonly extChanConfig:number;
 readonly channels:number;
 /** -1 implicit, 1 presence. */
 readonly ps:number;readonly frameLengthShort:number;readonly frameLength:number;
}
/** A negative return of avpriv_mpeg4audio_get_config2 (AVERROR_INVALIDDATA); `logged` is the av_log error text, when one is printed. */
export class Mpeg4AudioConfigError extends Error {
 constructor(readonly logged:string|null){super(logged??'Invalid MPEG-4 AudioSpecificConfig');}
}

/** show_bits: read without consuming (same saturation). */
function showBits(gb:BitReader,n:number):number{const copy=new BitReader();copy.copyFrom(gb);return copy.getBits(n);}
/** get_bits_long for 32 bits. */
function getBits32(gb:BitReader):number{const high=gb.getBits(16);return high*65536+gb.getBits(16);}
function getObjectType(gb:BitReader):number{let type=gb.getBits(5);if(type===AOT_ESCAPE)type=32+gb.getBits(6);return type;}
function getSampleRate(gb:BitReader):{index:number;rate:number}{const index=gb.getBits(4);return {index,rate:index===15?gb.getBits(24):mpeg4audioSampleRates[index]!};}

type MutableConfig={-readonly [K in keyof Mpeg4AudioConfig]:Mpeg4AudioConfig[K]};

/** parse_config_ALS: overrides the rate and channel count; a too-short or non-ALS config fails silently. */
function parseConfigAls(gb:BitReader,c:MutableConfig):void{
 if(gb.left<112)throw new Mpeg4AudioConfigError(null);
 if(getBits32(gb)!==0x414c5300)throw new Mpeg4AudioConfigError(null);
 // get_bits_long(gb, 32) stored in an int.
 c.sampleRate=getBits32(gb)|0;
 if(c.sampleRate<=0)throw new Mpeg4AudioConfigError(`Invalid sample rate ${c.sampleRate}`);
 gb.skipBitsLong(32);
 c.chanConfig=0;
 c.channels=gb.getBits(16)+1;
}

/**
 * ff_mpeg4audio_get_config_gb from the reader's position: the filled config and the AudioSpecificConfig-specific bit index
 * relative to the start position (the value avpriv_mpeg4audio_get_config2 returns).
 */
export function mpeg4audioGetConfigGb(gb:BitReader,syncExtension:boolean):{readonly config:Mpeg4AudioConfig;readonly specificConfigBits:number}{
 const start=gb.count;
 const c:MutableConfig={objectType:0,samplingIndex:0,sampleRate:0,chanConfig:0,sbr:-1,extObjectType:0,extSamplingIndex:0,extSampleRate:0,extChanConfig:0,channels:0,ps:-1,frameLengthShort:0,frameLength:0};
 c.objectType=getObjectType(gb);
 ({index:c.samplingIndex,rate:c.sampleRate}=getSampleRate(gb));
 c.chanConfig=gb.getBits(4);
 if(c.chanConfig<mpeg4audioChannels.length)c.channels=mpeg4audioChannels[c.chanConfig]!;
 else throw new Mpeg4AudioConfigError(`Invalid chan_config ${c.chanConfig}`);
 c.sbr=-1;c.ps=-1;
 // AOT_PS unless the W6132 Annex YYYY draft MP3onMP4 pattern follows.
 if(c.objectType===AOT_SBR||c.objectType===AOT_PS&&!((showBits(gb,3)&0x03)&&!(showBits(gb,9)&0x3f))){
  if(c.objectType===AOT_PS)c.ps=1;
  c.extObjectType=AOT_SBR;c.sbr=1;
  ({index:c.extSamplingIndex,rate:c.extSampleRate}=getSampleRate(gb));
  c.objectType=getObjectType(gb);
  if(c.objectType===AOT_ER_BSAC)c.extChanConfig=gb.getBits(4);
 }else{c.extObjectType=0;c.extSampleRate=0;}
 let specific=gb.count;
 if(c.objectType===AOT_ALS){
  gb.skipBits(5);
  if(showBits(gb,24)!==0x414c53)gb.skipBits(24);
  specific=gb.count;
  parseConfigAls(gb,c);
 }
 switch(c.objectType){
  case AOT_AAC_MAIN:case AOT_AAC_LC:case AOT_AAC_SSR:case AOT_AAC_LTP:case AOT_ER_AAC_LC:
   c.frameLengthShort=gb.getBits1();c.frameLength=c.frameLengthShort?960:1024;break;
  case AOT_ER_AAC_LD:case AOT_ER_AAC_ELD:
   c.frameLengthShort=gb.getBits1();c.frameLength=c.frameLengthShort?480:512;break;
  case AOT_USAC:{
   if(gb.getBits(5)===0x1f)gb.skipBits(24);
   const index=gb.getBits(3);
   c.frameLengthShort=index===0||index===2?1:0;
   const ratio=index===2?2:index===3?3:index===4?1:0;
   // Upstream's sbr_ratio == 4 arm (4/1) is unreachable: index 4 gives sbr_ratio 1.
   const [mult,dec]=ratio===2?[8,3]:ratio===3?[2,1]:[1,1];
   c.frameLength=Math.trunc((c.frameLengthShort?768:1024)*mult/dec);
   break;
  }
 }
 if(c.extObjectType!==AOT_SBR&&syncExtension){
  while(gb.left>15){
   if(showBits(gb,11)===0x2b7){
    gb.getBits(11);
    c.extObjectType=getObjectType(gb);
    if(c.extObjectType===AOT_SBR&&(c.sbr=gb.getBits1())===1){
     ({index:c.extSamplingIndex,rate:c.extSampleRate}=getSampleRate(gb));
     if(c.extSampleRate===c.sampleRate)c.sbr=-1;
    }
    if(gb.left>11&&gb.getBits(11)===0x548)c.ps=gb.getBits1();
    break;
   }else gb.getBits1();
  }
 }
 if(!c.sbr)c.ps=0;
 if(c.ps===-1&&c.objectType!==AOT_AAC_LC||c.channels&~0x01)c.ps=0;
 return {config:c,specificConfigBits:specific-start};
}

/** avpriv_mpeg4audio_get_config2 over extradata bytes. */
export function mpeg4audioGetConfig(data:Uint8Array,syncExtension:boolean):{readonly config:Mpeg4AudioConfig;readonly specificConfigBits:number}{
 if(data.length<=0)throw new Mpeg4AudioConfigError(null);
 const gb=new BitReader();gb.init(data,0,data.length*8);
 if(!gb.valid)throw new Mpeg4AudioConfigError(null);
 return mpeg4audioGetConfigGb(gb,syncExtension);
}

/** put_bits.h writer into a fixed buffer (MSB first). */
export class BitWriter {
 private bits=0;
 constructor(readonly buffer:Uint8Array){}
 get count():number{return this.bits;}
 put(n:number,value:number):void{
  for(let i=n-1;i>=0;i--){
   const bit=Math.floor(value/2**i)&1,at=this.bits>>>3;
   if(at>=this.buffer.length)throw new RangeError('put_bits buffer overflow');
   if(bit)this.buffer[at]!|=0x80>>>(this.bits&7);else this.buffer[at]!&=~(0x80>>>(this.bits&7));
   this.bits++;
  }
 }
 /** align_put_bits: zero bits to the byte boundary. */
 align():void{const n=-this.bits&7;if(n)this.put(n,0);}
}

/** ff_copy_pce_data: copies a program_config_element (after its 3-bit ID) and returns the bits written. */
export function copyPceData(pb:BitWriter,gb:BitReader):number{
 const offset=pb.count;
 const copy=(bits:number)=>{const value=gb.getBits(bits);pb.put(bits,value);return value;};
 copy(10);
 let five=copy(4);five+=copy(4);five+=copy(4);
 let four=copy(2);four+=copy(3);
 five+=copy(4);
 if(copy(1))copy(4);
 if(copy(1))copy(4);
 if(copy(1))copy(3);
 let bits=five*5+four*4;
 for(;bits>16;bits-=16)copy(16);
 if(bits)copy(bits);
 pb.align();
 gb.align();
 for(let comment=copy(8);comment>0;comment--)copy(8);
 return pb.count-offset;
}
export {BitReader};
