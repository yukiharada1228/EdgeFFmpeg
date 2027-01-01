// libavcodec/mpegaudiodecheader.{c,h} of the pinned FFmpeg 9.0.2. LGPL-2.1-or-later.
import {mpaBitrateTab,mpaFreqTab} from './tables.js';
export const MP3_MASK=0xFFFE0CCF;
export const MPA_STEREO=0,MPA_JSTEREO=1,MPA_DUAL=2,MPA_MONO=3;
export const MODE_EXT_MS_STEREO=2,MODE_EXT_I_STEREO=1;
export interface MpaHeader {
 frameSize:number;errorProtection:number;layer:number;sampleRate:number;sampleRateIndex:number;
 bitRate:number;nbChannels:number;mode:number;modeExt:number;lsf:number;
}
/** ff_mpa_check_header */
export function checkMpaHeader(header:number):boolean{
 header>>>=0;
 if((header&0xffe00000)>>>0!==0xffe00000)return false;
 if((header&(3<<19))===1<<19)return false;
 if((header&(3<<17))===0)return false;
 if((header&(0xf<<12))===0xf<<12)return false;
 if((header&(3<<10))===3<<10)return false;
 return true;
}
export function emptyMpaHeader():MpaHeader{return {frameSize:0,errorProtection:0,layer:0,sampleRate:0,sampleRateIndex:0,bitRate:0,nbChannels:0,mode:0,modeExt:0,lsf:0};}
/** avpriv_mpegaudio_decode_header: -1 invalid, 1 free format (fields other
 * than frameSize updated), 0 complete. */
export function decodeMpaHeader(s:MpaHeader,header:number):-1|0|1{
 header>>>=0;
 if(!checkMpaHeader(header))return -1;
 let mpeg25:number;
 if(header&(1<<20)){s.lsf=header&(1<<19)?0:1;mpeg25=0;}else{s.lsf=1;mpeg25=1;}
 s.layer=4-((header>>>17)&3);
 let sampleRateIndex=(header>>>10)&3;
 if(sampleRateIndex>=3)sampleRateIndex=0;
 const sampleRate=mpaFreqTab[sampleRateIndex]!>>(s.lsf+mpeg25);
 sampleRateIndex+=3*(s.lsf+mpeg25);
 s.sampleRateIndex=sampleRateIndex;s.errorProtection=((header>>>16)&1)^1;s.sampleRate=sampleRate;
 const bitrateIndex=(header>>>12)&0xf,padding=(header>>>9)&1;
 s.mode=(header>>>6)&3;s.modeExt=(header>>>4)&3;
 s.nbChannels=s.mode===MPA_MONO?1:2;
 if(bitrateIndex===0)return 1;
 let frameSize=mpaBitrateTab[s.lsf]![s.layer-1]![bitrateIndex]!;
 s.bitRate=frameSize*1000;
 if(s.layer===1){frameSize=Math.trunc(frameSize*12000/sampleRate);frameSize=(frameSize+padding)*4;}
 else if(s.layer===2){frameSize=Math.trunc(frameSize*144000/sampleRate)+padding;}
 else frameSize=Math.trunc(frameSize*144000/(sampleRate<<s.lsf))+padding;
 s.frameSize=frameSize;
 return 0;
}
