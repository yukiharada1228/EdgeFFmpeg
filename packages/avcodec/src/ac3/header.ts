/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/ac3_parser.c adaptation: syncword
 * search, AC-3 sync info/BSI parsing, the E-AC-3 bit stream information
 * (eac3_parse_header), and the CRC-16 used by the parser and probe.
 * See ../../NOTICE-AC3 and ../../COPYING.LGPLv2.1.
 */
import {BitReader} from './bits.js';
import {bitrateTab,centerLevels,channelLayoutTab,channelsTab,frameSizeTab,sampleRateTab,surroundLevels,AV_CH_LOW_FREQUENCY} from './tables.js';
export type Ac3ParseError='sync'|'bsid'|'sample-rate'|'frame-size'|'frame-type'|'channel-map';
export interface Ac3Header {
 readonly bitstreamId:number;readonly bitstreamMode:number;readonly channelMode:number;readonly lfeOn:number;
 readonly srCode:number;readonly srShift:number;readonly sampleRate:number;readonly bitRate:number;readonly channels:number;
 readonly frameSize:number;readonly numBlocks:number;readonly frameType:number;readonly substreamId:number;
 readonly centerMixLevel:number;readonly surroundMixLevel:number;readonly dolbySurroundMode:number;
 readonly dialogNormalization:readonly [number,number];readonly compressionExists:readonly [number,number];readonly heavyDynamicRange:readonly [number,number];
 readonly channelLayout:number;
 /** E-AC-3 dependent-frame custom channel map (chanmap), or 0. */
 readonly channelMap:number;
 readonly preferredDownmix:number;readonly centerMixLevelLtrt:number;readonly surroundMixLevelLtrt:number;
 readonly lfeMixLevelExists:number;readonly lfeMixLevel:number;readonly dolbyHeadphoneMode:number;readonly dolbySurroundExMode:number;
 /** flag_ec3_extension_type_a of the E-AC-3 additional bitstream information. */
 readonly eac3ExtensionTypeA:number;
}
export const EAC3_FRAME_TYPE_INDEPENDENT:number=0,EAC3_FRAME_TYPE_DEPENDENT:number=1,EAC3_FRAME_TYPE_AC3_CONVERT:number=2,EAC3_FRAME_TYPE_RESERVED:number=3;
const eac3Blocks=[1,2,3,6] as const;
export const EAC3_SR_CODE_REDUCED=3;
const AC3_CHMODE_STEREO=2,AC3_CHMODE_2F2R=6;
const clip37=(v:number)=>Math.max(3,Math.min(7,v));
/** ff_eac3_custom_channel_map_locations[i][1] popcounts. */
const customChannelBits=[1,1,1,1,1,2,2,1,1,2,2,2,1,2,1,1] as const;
/** ff_ac3_find_syncword: offset of 0x0B77 or byte-swapped 0x770B, or -1.
 * Bytes past size read as the zeroed packet padding. */
export function findAc3Syncword(buf:Uint8Array,start:number,size:number):number{
 let i=1;
 for(;i<size;i+=2){
  const b=buf[start+i]!;
  if(b===0x77||b===0x0b){
   if((b^buf[start+i-1]!)===(0x77^0x0b)){i--;break;}
   else if((b^(i+1<size?buf[start+i+1]!:0))===(0x77^0x0b))break;
  }
 }
 return i>=size?-1:i;
}
/** ff_ac3_parse_header on a reader positioned at the syncword. */
export function parseAc3Header(gbc:BitReader):Ac3Header|Ac3ParseError{
 if(gbc.bits(16)!==0x0b77)return 'sync';
 const bitstreamId=gbc.showLong(29)&0x1f;
 if(bitstreamId>16)return 'bsid';
 let numBlocks=6,centerMixLevel=5,surroundMixLevel=6,dolbySurroundMode=0,channelMap=0,preferredDownmix=0,centerMixLevelLtrt=0,surroundMixLevelLtrt=0,lfeMixLevelExists=0,lfeMixLevel=0,dolbyHeadphoneMode=0,dolbySurroundExMode=0,eac3ExtensionTypeA=0;
 const dialog:[number,number]=[0,0],compression:[number,number]=[0,0],heavy:[number,number]=[0,0];
 let srCode:number,srShift:number,sampleRate:number,bitRate:number,channelMode:number,lfeOn:number,frameSize:number,frameType:number,substreamId=0,bitstreamMode=0;
 if(bitstreamId<=10){
  gbc.bits(16);srCode=gbc.bits(2);if(srCode===3)return 'sample-rate';
  const frameSizeCode=gbc.bits(6);if(frameSizeCode>37)return 'frame-size';
  const rateCode=frameSizeCode>>1;
  gbc.skip(5);bitstreamMode=gbc.bits(3);channelMode=gbc.bits(3);
  if(channelMode===2)dolbySurroundMode=gbc.bits(2);
  else{
   if((channelMode&1)&&channelMode!==1)centerMixLevel=centerLevels[gbc.bits(2)]!;
   if(channelMode&4)surroundMixLevel=surroundLevels[gbc.bits(2)]!;
  }
  lfeOn=gbc.bit();
  srShift=Math.max(bitstreamId,8)-8;sampleRate=sampleRateTab[srCode]!>>srShift;bitRate=(bitrateTab[rateCode]!*1000)>>srShift;
  frameSize=frameSizeTab[frameSizeCode]![srCode]!*2;frameType=EAC3_FRAME_TYPE_AC3_CONVERT;
  // ac3_parse_header: the rest of the BSI (read twice for dual mono).
  for(let i=0;i<(channelMode?1:2);i++){
   dialog[i]=-gbc.bits(5);compression[i]=gbc.bit();
   if(compression[i])heavy[i]=gbc.bits(8);
   if(gbc.bit())gbc.skip(8);
   if(gbc.bit())gbc.skip(7);
  }
  gbc.skip(2);
  if(bitstreamId!==6){if(gbc.bit())gbc.skip(14);if(gbc.bit())gbc.skip(14);}
  else{
   if(gbc.bit()){preferredDownmix=gbc.bits(2);centerMixLevelLtrt=gbc.bits(3);surroundMixLevelLtrt=clip37(gbc.bits(3));centerMixLevel=gbc.bits(3);surroundMixLevel=clip37(gbc.bits(3));}
   if(gbc.bit()){dolbySurroundExMode=gbc.bits(2);dolbyHeadphoneMode=gbc.bits(2);gbc.skip(10);}
  }
  if(gbc.bit()){let i=gbc.bits(6);do gbc.skip(8);while(i--);}
 }else{
  frameType=gbc.bits(2);if(frameType===EAC3_FRAME_TYPE_RESERVED)return 'frame-type';
  substreamId=gbc.bits(3);
  frameSize=(gbc.bits(11)+1)<<1;if(frameSize<7)return 'frame-size';
  srCode=gbc.bits(2);
  if(srCode===3){const code2=gbc.bits(2);if(code2===3)return 'sample-rate';sampleRate=sampleRateTab[code2]!/2;srShift=1;}
  else{numBlocks=eac3Blocks[gbc.bits(2)]!;sampleRate=sampleRateTab[srCode]!;srShift=0;}
  channelMode=gbc.bits(3);lfeOn=gbc.bit();
  bitRate=Math.trunc(8*frameSize*sampleRate/(numBlocks*256));
  // eac3_parse_header.
  if(substreamId)return 'frame-type';
  gbc.skip(5);
  for(let i=0;i<(channelMode?1:2);i++){dialog[i]=-gbc.bits(5);compression[i]=gbc.bit();if(compression[i])heavy[i]=gbc.bits(8);}
  if(frameType===EAC3_FRAME_TYPE_DEPENDENT&&gbc.bit()){
   const map=gbc.bits(16);let count=0;for(let i=0;i<16;i++)if(map&(1<<(15-i)))count+=customChannelBits[i]!;
   if(count>16)return 'channel-map';
   channelMap=map;
  }
  if(gbc.bit()){
   if(channelMode>AC3_CHMODE_STEREO){
    preferredDownmix=gbc.bits(2);
    if(channelMode&1){centerMixLevelLtrt=gbc.bits(3);centerMixLevel=gbc.bits(3);}
    if(channelMode&4){surroundMixLevelLtrt=clip37(gbc.bits(3));surroundMixLevel=clip37(gbc.bits(3));}
   }
   if(lfeOn&&(lfeMixLevelExists=gbc.bit()))lfeMixLevel=gbc.bits(5);
   if(frameType===EAC3_FRAME_TYPE_INDEPENDENT){
    for(let i=0;i<(channelMode?1:2);i++)if(gbc.bit())gbc.skip(6);
    if(gbc.bit())gbc.skip(6);
    switch(gbc.bits(2)){
     case 1:gbc.skip(5);break;
     case 2:gbc.skip(12);break;
     case 3:gbc.skipLong((gbc.bits(5)+2)<<3);break;
    }
    if(channelMode<AC3_CHMODE_STEREO)for(let i=0;i<(channelMode?1:2);i++)if(gbc.bit()){gbc.skip(8);gbc.skip(6);}
    if(gbc.bit())for(let i=0;i<numBlocks;i++)if(numBlocks===1||gbc.bit())gbc.skip(5);
   }
  }
  if(gbc.bit()){
   bitstreamMode=gbc.bits(3);gbc.skip(2);
   if(channelMode===AC3_CHMODE_STEREO){dolbySurroundMode=gbc.bits(2);dolbyHeadphoneMode=gbc.bits(2);}
   if(channelMode>=AC3_CHMODE_2F2R)dolbySurroundExMode=gbc.bits(2);
   for(let i=0;i<(channelMode?1:2);i++)if(gbc.bit())gbc.skip(8);
   if(srCode!==EAC3_SR_CODE_REDUCED)gbc.skip(1);
  }
  if(frameType===EAC3_FRAME_TYPE_INDEPENDENT&&numBlocks!==6)gbc.skip(1);
  if(frameType===EAC3_FRAME_TYPE_AC3_CONVERT&&(numBlocks===6||gbc.bit()))gbc.skip(6);
  if(gbc.bit()){
   const addbsil=gbc.bits(6);
   for(let i=0;i<addbsil+1;i++){
    if(i===0){gbc.skip(7);eac3ExtensionTypeA=gbc.bit();if(eac3ExtensionTypeA){gbc.bits(8);i++;}}
    else gbc.skip(8);
   }
  }
 }
 const channels=channelsTab[channelMode]!+lfeOn;
 const channelLayout=channelLayoutTab[channelMode]!|(lfeOn?AV_CH_LOW_FREQUENCY:0);
 return {bitstreamId,bitstreamMode,channelMode,lfeOn,srCode,srShift,sampleRate,bitRate,channels,frameSize,numBlocks,frameType,substreamId,centerMixLevel,surroundMixLevel,dolbySurroundMode,dialogNormalization:dialog,compressionExists:compression,heavyDynamicRange:heavy,channelLayout,
  channelMap,preferredDownmix,centerMixLevelLtrt,surroundMixLevelLtrt,lfeMixLevelExists,lfeMixLevel,dolbyHeadphoneMode,dolbySurroundExMode,eac3ExtensionTypeA};
}
/** av_ac3_parse_header: at most 32 bytes copied into a zero-padded buffer. */
export function ac3HeaderFrame(buf:Uint8Array):{readonly bitstreamId:number;readonly frameSize:number}|null{
 const size=Math.min(32,buf.length),tmp=new Uint8Array(32+64);tmp.set(buf.subarray(0,size));
 const hdr=parseAc3Header(new BitReader(tmp,0,size));
 return typeof hdr==='string'?null:{bitstreamId:hdr.bitstreamId,frameSize:hdr.frameSize};
}
const crcTable=(()=>{const table=new Uint16Array(256);for(let i=0;i<256;i++){let c=i<<8;for(let j=0;j<8;j++)c=(c&0x8000)?((c<<1)^0x8005)&0xffff:(c<<1)&0xffff;table[i]=c;}return table;})();
/** av_crc(AV_CRC_16_ANSI, 0, ...): the MSB-first 0x8005 table as libavutil builds it (le=0, bits=16). */
export function crc16Ansi(data:Uint8Array,start:number,end:number):number{
 let crc=0;for(let i=start;i<end;i++)crc=(crcTable[((crc>>8)^data[i]!)&0xff]!^(crc<<8))&0xffff;return crc;
}
