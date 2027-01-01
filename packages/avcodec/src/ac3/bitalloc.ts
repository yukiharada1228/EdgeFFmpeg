/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/ac3.c (ff_ac3_bit_alloc_calc_psd,
 * ff_ac3_bit_alloc_calc_mask) and ac3dsp.c (ac3_bit_alloc_calc_bap_c)
 * adaptation, with the int16_t storage of psd/band_psd/excite/mask.
 * See ../../NOTICE-AC3 and ../../COPYING.LGPLv2.1.
 */
import {bapTab,bandStartTab,binToBandTab,hearingThresholdTab,logAddTab} from './tables.js';
const DBA_NEW=1,DBA_REUSE=0;
export interface BitAllocParams {srCode:number;srShift:number;slowGain:number;slowDecay:number;fastDecay:number;dbPerBit:number;floor:number;cplFastLeak:number;cplSlowLeak:number}
function calcLowcomp1(a:number,b0:number,b1:number,c:number){if(b0+256===b1)a=c;else if(b0>b1)a=Math.max(a-64,0);return a;}
function calcLowcomp(a:number,b0:number,b1:number,bin:number){if(bin<7)return calcLowcomp1(a,b0,b1,384);if(bin<20)return calcLowcomp1(a,b0,b1,320);return Math.max(a-128,0);}
/** ff_ac3_bit_alloc_calc_psd. */
export function calcPsd(exp:Int8Array|Uint8Array,start:number,end:number,psd:Int16Array,bandPsd:Int16Array){
 for(let bin=start;bin<end;bin++)psd[bin]=3072-(exp[bin]!<<7);
 let bin=start,band=binToBandTab[start]!;
 do{
  let v=psd[bin++]!;const bandEnd=Math.min(bandStartTab[band+1]!,end);
  for(;bin<bandEnd;bin++){const max=Math.max(v,psd[bin]!),adr=Math.min(max-((v+psd[bin]!+1)>>1),255);v=max+logAddTab[adr]!;}
  bandPsd[band++]=v;
 }while(end>bandStartTab[band]!);
}
/** ff_ac3_bit_alloc_calc_mask: nonzero on failure. */
export function calcMask(s:BitAllocParams,bandPsd:Int16Array,start:number,end:number,fastGain:number,isLfe:boolean,dbaMode:number,dbaNsegs:number,dbaOffsets:Uint8Array,dbaLengths:Uint8Array,dbaValues:Uint8Array,mask:Int16Array):number{
 const excite=new Int16Array(50);
 if(end<=0)return -1;
 const bandStart=binToBandTab[start]!,bandEnd=binToBandTab[end-1]!+1;
 let band:number,begin:number,lowcomp:number,fastleak=0,slowleak=0;
 if(bandStart===0){
  lowcomp=0;
  lowcomp=calcLowcomp1(lowcomp,bandPsd[0]!,bandPsd[1]!,384);excite[0]=bandPsd[0]!-fastGain-lowcomp;
  lowcomp=calcLowcomp1(lowcomp,bandPsd[1]!,bandPsd[2]!,384);excite[1]=bandPsd[1]!-fastGain-lowcomp;
  begin=7;
  for(band=2;band<7;band++){
   if(!(isLfe&&band===6))lowcomp=calcLowcomp1(lowcomp,bandPsd[band]!,bandPsd[band+1]!,384);
   fastleak=bandPsd[band]!-fastGain;slowleak=bandPsd[band]!-s.slowGain;excite[band]=fastleak-lowcomp;
   if(!(isLfe&&band===6))if(bandPsd[band]!<=bandPsd[band+1]!){begin=band+1;break;}
  }
  const end1=Math.min(bandEnd,22);
  for(band=begin;band<end1;band++){
   if(!(isLfe&&band===6))lowcomp=calcLowcomp(lowcomp,bandPsd[band]!,bandPsd[band+1]!,band);
   fastleak=Math.max(fastleak-s.fastDecay,bandPsd[band]!-fastGain);slowleak=Math.max(slowleak-s.slowDecay,bandPsd[band]!-s.slowGain);
   excite[band]=Math.max(fastleak-lowcomp,slowleak);
  }
  begin=22;
 }else{begin=bandStart;fastleak=(s.cplFastLeak<<8)+768;slowleak=(s.cplSlowLeak<<8)+768;}
 for(band=begin;band<bandEnd;band++){
  fastleak=Math.max(fastleak-s.fastDecay,bandPsd[band]!-fastGain);slowleak=Math.max(slowleak-s.slowDecay,bandPsd[band]!-s.slowGain);
  excite[band]=Math.max(fastleak,slowleak);
 }
 for(band=bandStart;band<bandEnd;band++){
  const tmp=s.dbPerBit-bandPsd[band]!;if(tmp>0)excite[band]=excite[band]!+(tmp>>2);
  mask[band]=Math.max(hearingThresholdTab[band>>s.srShift]![s.srCode]!,excite[band]!);
 }
 if(dbaMode===DBA_REUSE||dbaMode===DBA_NEW){
  if(dbaNsegs>8)return -1;
  band=bandStart;
  for(let seg=0;seg<dbaNsegs;seg++){
   band+=dbaOffsets[seg]!;
   if(band>=50||dbaLengths[seg]!>50-band)return -1;
   const delta=dbaValues[seg]!>=4?(dbaValues[seg]!-3)*128:(dbaValues[seg]!-4)*128;
   for(let i=0;i<dbaLengths[seg]!;i++){mask[band]=mask[band]!+delta;band++;}
  }
 }
 return 0;
}
/** ac3_bit_alloc_calc_bap_c; table is ff_ac3_bap_tab, or ff_eac3_hebap_tab for AHT channels. */
export function calcBap(mask:Int16Array,psd:Int16Array,start:number,end:number,snrOffset:number,floor:number,bap:Uint8Array,table:Uint8Array=bapTab){
 if(snrOffset===-960){bap.fill(0);return;}
 let bin=start,band=binToBandTab[start]!,bandEnd:number;
 do{
  const m=(Math.max(mask[band]!-snrOffset-floor,0)&0x1fe0)+floor;
  bandEnd=Math.min(bandStartTab[++band]!,end);
  for(;bin<bandEnd;bin++){const address=Math.max(0,Math.min(63,(psd[bin]!-m)>>5));bap[bin]=table[address]!;}
 }while(end>bandEnd);
}
