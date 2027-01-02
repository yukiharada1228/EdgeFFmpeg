/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 AC-3 encoder adaptation: libavcodec/ac3enc.c (option validation, bandwidth and coupling
 * setup, coupling strategy, exponent extraction/strategy/coding/grouping, CBR bit allocation, mantissa quantization,
 * bitstream output and the CRC), ac3enc_template.c (MDCT framing, channel coupling, rematrixing strategy),
 * ac3enc_float.c / ac3enc_fixed.c (the two arithmetic profiles), ac3dsp.c + aarch64/ac3dsp_neon.S (the NEON exponent,
 * float_to_fixed24 and sum_square_butterfly routines Native arm64 selects by default), ac3.c (bit allocation, shared
 * with the decoder port), ac3tab.c, kbdwin.c, mathops.h (ff_sqrt, FASTDIV) and me_cmp.c (the 16x16 SAD).
 * The E-AC-3 encoder (eac3enc.c plus the s->eac3 branches of ac3enc.c, ac3enc_template.c and ac3enc_float.c) shares this
 * class: independent substream 0, the float profile, 1/2/3/6 blocks per frame, the frame exponent strategy and no AHT,
 * spectral extension, enhanced coupling or mixing metadata; the info metadata is written for dsur_mode on stereo like
 * upstream. The alternate AC-3 bitstream syntax (bsid 6) is not ported.
 * See ../../NOTICE-AC3-ENCODER, ../../NOTICE-EAC3-ENCODER and ../../COPYING.LGPLv2.1.
 */
import {calcBap,calcMask,calcPsd} from './bitalloc.js';
import type {BitAllocParams} from './bitalloc.js';
import {kbdWindow} from './decoder.js';
import {crc16Ansi} from './header.js';
import {ForwardMdctFloat,ForwardMdctInt32,mulAdd31} from './mdct-forward.js';
import {frmExpstr} from './eac3-tables.js';
import {bapTab,bitrateTab,dbPerBitTab,defaultCplBandStruct,fastDecayTab,fastGainTab,floorTab,frameSizeTab,rematrixBandTab,sampleRateTab,slowDecayTab,slowGainTab} from './tables.js';
import {fmaf} from './tx.js';
const F=Math.fround;
export type Ac3EncoderArithmetic='float'|'fixed';
/** AC3_BLOCK_SIZE * num_blocks: the frame_size the encoder requests. */
export const AC3_ENCODER_FRAME_SIZE=1536;
/** avctx->initial_padding (AC3_BLOCK_SIZE). */
export const AC3_ENCODER_INITIAL_PADDING=256;
export const AC3_ENCODER_SAMPLE_RATES:readonly number[]=[48000,44100,32000];
/** ff_ac3_ch_layouts: the channel masks the encoders accept. */
export const AC3_ENCODER_CHANNEL_LAYOUTS:readonly number[]=[0x4,0x3,0x103,0x7,0x603,0x33,0x107,0x607,0x37,0xc,0xb,0x10b,0xf,0x10f,0x60f,0x3f];
const AC3ENC_OPT_NONE=-1,AC3ENC_OPT_AUTO=-1,AC3ENC_OPT_NOT_INDICATED=0,AC3ENC_OPT_OFF=0,AC3ENC_OPT_ON=1;
const AC3_CHMODE_MONO=1,AC3_CHMODE_STEREO=2,AC3_CHMODE_3F=3,AC3_CHMODE_2F1R=4,AC3_CHMODE_3F1R=5,AC3_CHMODE_2F2R=6,AC3_CHMODE_3F2R=7;
const AC3_MAX_COEFS=256,AC3_BLOCK_SIZE=256,AC3_MAX_BLOCKS=6,CPL_CH=0;
const EXP_REUSE=0,EXP_NEW=1,EXP_D15=1,EXP_D25=2,EXP_D45=3;
const EXP_DIFF_THRESHOLD=500;
const CRC16_POLY=(1<<0)|(1<<2)|(1<<15)|(1<<16);
/** LEVEL_MINUS_3DB, LEVEL_MINUS_4POINT5DB, LEVEL_MINUS_6DB, LEVEL_ZERO as the float option lists store them. */
const LEVEL_MINUS_3DB=F(Math.SQRT1_2),LEVEL_MINUS_4POINT5DB=F(0.5946035575013605),LEVEL_MINUS_6DB=F(0.5),LEVEL_ZERO=F(0);
const CMIXLEV_OPTIONS=[LEVEL_MINUS_3DB,LEVEL_MINUS_4POINT5DB,LEVEL_MINUS_6DB];
const SURMIXLEV_OPTIONS=[LEVEL_MINUS_3DB,LEVEL_MINUS_6DB,LEVEL_ZERO];
/** The AVOption defaults of center_mixlev and surround_mixlev (binary32). */
export const AC3_DEFAULT_CENTER_MIXLEV=LEVEL_MINUS_4POINT5DB,AC3_DEFAULT_SURROUND_MIXLEV=LEVEL_MINUS_6DB;
/** ac3_enc_channel_map[acmod][lfe]: AC-3 channel index -> native layout index. */
const CHANNEL_MAP:readonly (readonly [readonly number[],readonly number[]])[]=[
 [[0,1],[0,1,2]],[[0],[0,1]],[[0,1],[0,1,2]],[[0,2,1],[0,2,1,3]],[[0,1,2],[0,1,3,2]],[[0,2,1,3],[0,2,1,4,3]],[[0,1,2,3],[0,1,3,4,2]],[[0,2,1,3,4],[0,2,1,4,5,3]]];
const BANDWIDTH_TAB:readonly (readonly (readonly number[])[])[]=[
 [[0,0,0,12,16,32,48,48,48,48,48,48,48,48,48,48,48,48,48],[0,0,0,16,20,36,56,56,56,56,56,56,56,56,56,56,56,56,56],[0,0,0,32,40,60,60,60,60,60,60,60,60,60,60,60,60,60,60]],
 [[0,0,0,0,0,0,0,20,24,32,48,48,48,48,48,48,48,48,48],[0,0,0,0,0,0,4,24,28,36,56,56,56,56,56,56,56,56,56],[0,0,0,0,0,0,20,44,52,60,60,60,60,60,60,60,60,60,60]],
 [[0,0,0,0,0,0,0,0,0,16,24,32,40,48,48,48,48,48,48],[0,0,0,0,0,0,0,0,4,20,28,36,44,56,56,56,56,56,56],[0,0,0,0,0,0,0,0,20,40,48,60,60,60,60,60,60,60,60]],
 [[0,0,0,0,0,0,0,0,0,0,12,24,32,48,48,48,48,48,48],[0,0,0,0,0,0,0,0,0,0,16,28,36,56,56,56,56,56,56],[0,0,0,0,0,0,0,0,0,0,32,48,60,60,60,60,60,60,60]],
 [[0,0,0,0,0,0,0,0,0,0,0,8,20,32,40,48,48,48,48],[0,0,0,0,0,0,0,0,0,0,0,12,24,36,44,56,56,56,56],[0,0,0,0,0,0,0,0,0,0,0,28,44,60,60,60,60,60,60]]];
const NO_CPL=[-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1];
const CPL_3F=[0,0,0,0,0,0,0,0,2,2,6,9,11,12,13,-1,-1,-1,-1],CPL_3F1R=[0,0,0,0,0,0,0,0,0,0,3,2,10,11,11,12,12,14,-1];
const COUPLING_START_TAB:readonly (readonly (readonly number[])[])[]=[
 [[0,0,0,0,0,0,0,1,1,7,8,11,12,-1,-1,-1,-1,-1,-1],[0,0,0,0,0,0,1,3,5,7,10,12,13,-1,-1,-1,-1,-1,-1],[0,0,0,0,1,2,2,9,13,15,-1,-1,-1,-1,-1,-1,-1,-1,-1]],
 [CPL_3F,CPL_3F,NO_CPL],[CPL_3F,CPL_3F,NO_CPL],[CPL_3F1R,CPL_3F1R,NO_CPL],[CPL_3F1R,CPL_3F1R,NO_CPL],
 [[0,0,0,0,0,0,0,0,0,0,0,1,6,8,11,12,12,-1,-1],[0,0,0,0,0,0,0,0,0,0,0,1,6,8,11,12,12,-1,-1],NO_CPL]];
/** exp_strategy_reuse_tab[num_blks_code]: the strategy of a run of L blocks is [L-1]. */
const EXP_STRATEGY_REUSE_TABS:readonly (readonly number[])[]=[[EXP_D15,EXP_D15,EXP_D15,EXP_D15,EXP_D15,EXP_D15],[EXP_D15,EXP_D15,EXP_D15,EXP_D15,EXP_D15,EXP_D15],[EXP_D25,EXP_D25,EXP_D15,EXP_D15,EXP_D15,EXP_D15],[EXP_D45,EXP_D25,EXP_D25,EXP_D15,EXP_D15,EXP_D15]];
const EXP_STRATEGY_REUSE_TAB=EXP_STRATEGY_REUSE_TABS[3]!;
/** eac3_frame_expstr_index_tab: the ff_eac3_frm_expstr index of six per-block strategies (-1 when none matches). */
const EAC3_FRAME_EXPSTR_INDEX=(()=>{const map=new Map<string,number>();frmExpstr.forEach((row,i)=>map.set(row.join(','),i));return map;})();
/** E-AC-3 blocks per frame by numblkscod. */
const EAC3_BLOCKS=[1,2,3,6] as const;
/** exponent_group_tab[cpl][expstr][nb_coefs] (exponent_init). */
const EXPONENT_GROUP_TAB=(()=>{
 const tab=[0,1].map(()=>[0,1,2].map(()=>new Uint8Array(256)));
 for(let expstr=0;expstr<3;expstr++){const grpsize=3<<expstr;for(let i=12;i<256;i++){tab[0]![expstr]![i]=Math.trunc((i+grpsize-4)/grpsize);tab[1]![expstr]![i]=Math.trunc(i/grpsize);}}
 tab[0]![0]![7]=2;
 return tab;
})();
const BAP_BITS=[0,0,0,3,0,4,5,6,7,8,9,10,11,12,14,16];
export class Ac3EncodeError extends Error {
 readonly code:'invalid-argument'|'bit-allocation';
 constructor(code:'invalid-argument'|'bit-allocation',message:string){super(message);this.code=code;}
}
export interface Ac3EncoderOptions {
 readonly arithmetic:Ac3EncoderArithmetic;
 /** The eac3 encoder (eac3enc.c: s->eac3 = 1, float arithmetic only). */
 readonly eac3?:boolean;
 /** AVChannelLayout mask (one of AC3_ENCODER_CHANNEL_LAYOUTS). */
 readonly channelMask:number;
 readonly sampleRate:number;
 /** avctx->bit_rate (0 selects the per-channel default). */
 readonly bitRate:bigint;
 /** dialnorm, -31..-1 (default -31). */
 readonly dialogueLevel?:number;
 /** dsur_mode: -1 (none), 0 notindicated, 1 off, 2 on. */
 readonly dolbySurroundMode?:number;
 /** center_mixlev / surround_mixlev as stored in the float options. */
 readonly centerMixLevel?:number;readonly surroundMixLevel?:number;
 readonly stereoRematrixing?:boolean;
 /** channel_coupling: -1 auto, 0 off, 1 on. */
 readonly channelCoupling?:number;
 /** cpl_start_band: -1 auto, 0..15. */
 readonly cplStartBand?:number;
}
/** The stream parameters validate_options, set_bandwidth and ff_ac3_encode_init derive. */
export interface Ac3EncoderPlan {
 /** s->eac3, the bitstream id (8 or 16), numblkscod and the blocks (and 256-sample units) per frame. */
 readonly eac3:boolean;readonly bitstreamId:number;readonly numBlksCode:number;readonly numBlocks:number;readonly frameSamples:number;
 /** opt->eac3_info_metadata (E-AC-3 stereo with dsur_mode set). */
 readonly eac3InfoMetadata:boolean;
 readonly channels:number;readonly fbwChannels:number;readonly lfeOn:boolean;readonly channelMode:number;
 readonly srCode:number;readonly sampleRate:number;
 /** The table bit rate the encoder settles on (avctx->bit_rate after validate_options). */
 readonly bitRate:number;
 readonly frameSizeCode:number;readonly frameSizeMin:number;
 readonly bandwidthCode:number;
 readonly cplEnabled:boolean;readonly cplStartBand:number;readonly cplEndBand:number;
 readonly centerMixLevel:number;readonly surroundMixLevel:number;
 readonly dolbySurroundMode:number;readonly dialogueLevel:number;
 readonly rematrixingEnabled:boolean;
 /** "requested %s is not valid. using default value: %0.3f" warnings of validate_mix_level. */
 readonly warnings:readonly string[];
}
function channelMode(mask:number):number{
 switch(mask&~0x8){
  case 0x4:return AC3_CHMODE_MONO;case 0x3:return AC3_CHMODE_STEREO;case 0x7:return AC3_CHMODE_3F;case 0x103:return AC3_CHMODE_2F1R;
  case 0x107:return AC3_CHMODE_3F1R;case 0x33:case 0x603:return AC3_CHMODE_2F2R;case 0x37:case 0x607:return AC3_CHMODE_3F2R;
  default:throw new Ac3EncodeError('invalid-argument',`Unsupported AC-3 channel layout 0x${mask.toString(16)}`);
 }
}
const popcount=(v:number)=>{let n=0;for(;v;v&=v-1)n++;return n;};
/** validate_float_option + validate_mix_level (the threshold compares in double against the binary32 list). */
function validateMixLevel(name:string,value:number,list:readonly number[],defaultIndex:number,warnings:string[]):number{
 let i=0;for(;i<list.length;i++)if(value<list[i]!+0.01&&value>list[i]!-0.01)break;
 if(i===list.length){
  if(value>=0)warnings.push(`requested ${name} is not valid. using default value: ${list[defaultIndex]!.toFixed(3)}`);
  return defaultIndex;
 }
 return i;
}
/** validate_options, ac3_validate_metadata (AC-3 without xbsi) and set_bandwidth. */
export function planAc3Encoder(options:Ac3EncoderOptions):Ac3EncoderPlan{
 const mask=options.channelMask;
 if(!AC3_ENCODER_CHANNEL_LAYOUTS.includes(mask))throw new Ac3EncodeError('invalid-argument',`Unsupported AC-3 channel layout 0x${mask.toString(16)}`);
 const srCode=sampleRateTab.indexOf(options.sampleRate as 48000);
 if(srCode<0||srCode>2)throw new Ac3EncodeError('invalid-argument',`Unsupported AC-3 sample rate ${options.sampleRate}`);
 const lfeOn=(mask&0x8)!==0,channels=popcount(mask),fbwChannels=channels-(lfeOn?1:0),mode=channelMode(mask);
 const eac3=options.eac3===true;
 if(eac3&&options.arithmetic!=='float')throw new Ac3EncodeError('invalid-argument','The eac3 encoder uses the float arithmetic only');
 let bitRate=options.bitRate;
 if(bitRate===0n)bitRate=BigInt([0,96000,192000,320000,384000,448000][fbwChannels]!);
 let bestBr=0,bestCode=0,bestDiff:bigint|null=null,frameSizeMin:number,numBlksCode=3,numBlocks=6;
 if(eac3){
  // validate_options, s->eac3: the most blocks per frame whose maximum rate admits the bit rate, words per frame and the
  // closest AC-3 rate code (for the bandwidth and coupling tables).
  let maxBr=0,minBr=0,frameSamples=0;
  for(numBlksCode=3;numBlksCode>=0;numBlksCode--){
   numBlocks=EAC3_BLOCKS[numBlksCode]!;frameSamples=AC3_BLOCK_SIZE*numBlocks;
   maxBr=Math.trunc(2048*options.sampleRate/frameSamples)*16;minBr=Math.trunc((options.sampleRate+frameSamples-1)/frameSamples)*16;
   if(bitRate<=BigInt(maxBr))break;
  }
  if(bitRate<BigInt(minBr)||bitRate>BigInt(maxBr))throw new Ac3EncodeError('invalid-argument',`invalid bit rate. must be ${minBr} to ${maxBr} for this sample rate`);
  let wpf=Number(bitRate/16n*BigInt(frameSamples)/BigInt(options.sampleRate));
  for(let i=0;i<19;i++){
   const br=BigInt(bitrateTab[i]!*1000),diff=br>bitRate?br-bitRate:bitRate-br;
   if(bestDiff===null||diff<bestDiff){bestDiff=diff;bestCode=i;}
  }
  while(wpf>1&&BigInt(Math.trunc(wpf*options.sampleRate/AC3_ENCODER_FRAME_SIZE)*16)>bitRate)wpf--;
  frameSizeMin=2*wpf;bestBr=Number(bitRate);
 }else{
  for(let i=0;i<19;i++){
   const br=bitrateTab[i]!*1000,diff=BigInt(br)>bitRate?BigInt(br)-bitRate:bitRate-BigInt(br);
   if(bestDiff===null||diff<bestDiff){bestBr=br;bestCode=i;bestDiff=diff;}
   if(bestDiff===0n)break;
  }
  frameSizeMin=2*frameSizeTab[bestCode<<1]![srCode]!;
 }
 const frameSizeCode=bestCode<<1;
 const warnings:string[]=[];
 const hasCenter=(mode&1)!==0&&mode!==AC3_CHMODE_MONO,hasSurround=(mode&4)!==0;
 // ac3_validate_metadata: the AC-3 mix levels are not validated (nor written) for E-AC-3.
 const centerMixLevel=hasCenter&&!eac3?validateMixLevel('center_mix_level',F(options.centerMixLevel??AC3_DEFAULT_CENTER_MIXLEV),CMIXLEV_OPTIONS,1,warnings):0;
 const surroundMixLevel=hasSurround&&!eac3?validateMixLevel('surround_mix_level',F(options.surroundMixLevel??AC3_DEFAULT_SURROUND_MIXLEV),SURMIXLEV_OPTIONS,1,warnings):0;
 // AC-3: copyright off, original on and the dsur_mode default are fixed; dsur_mode NONE becomes NOT_INDICATED. E-AC-3 writes
 // the info metadata (with those defaults) only when dsur_mode is set on a stereo stream.
 const dsur=options.dolbySurroundMode??AC3ENC_OPT_NONE,dolbySurroundMode=dsur===AC3ENC_OPT_NONE?AC3ENC_OPT_NOT_INDICATED:dsur;
 const eac3InfoMetadata=eac3&&mode===AC3_CHMODE_STEREO&&dsur!==AC3ENC_OPT_NONE;
 const dialogueLevel=options.dialogueLevel??-31;
 const rematrixingEnabled=(options.stereoRematrixing??true)&&mode===AC3_CHMODE_STEREO;
 const channelCoupling=options.channelCoupling??AC3ENC_OPT_AUTO;
 let cplEnabled=channelCoupling!==0&&mode>=AC3_CHMODE_STEREO;
 // set_bandwidth (cutoff 0: the default table).
 const bandwidthCode=BANDWIDTH_TAB[fbwChannels-1]![srCode]![frameSizeCode/2]!;
 let cplStart=0,cplStartBand=0,cplEndBand=0;
 if(cplEnabled){
  const requested=options.cplStartBand??AC3ENC_OPT_AUTO;
  if(requested!==AC3ENC_OPT_AUTO)cplStart=requested;
  else{
   cplStart=COUPLING_START_TAB[mode-2]![srCode]![frameSizeCode/2]!;
   if(cplStart<0){if(channelCoupling===AC3ENC_OPT_AUTO)cplEnabled=false;else cplStart=15;}
  }
 }
 if(cplEnabled){cplEndBand=Math.trunc(bandwidthCode/4)+3;cplStartBand=Math.max(0,Math.min(cplStart,Math.min(cplEndBand-1,15)));}
 return Object.freeze({eac3,bitstreamId:eac3?16:8,numBlksCode,numBlocks,frameSamples:AC3_BLOCK_SIZE*numBlocks,eac3InfoMetadata,channels,fbwChannels,lfeOn,channelMode:mode,srCode,sampleRate:options.sampleRate,bitRate:bestBr,frameSizeCode,frameSizeMin,bandwidthCode,cplEnabled,cplStartBand,cplEndBand,centerMixLevel,surroundMixLevel,dolbySurroundMode,dialogueLevel,rematrixingEnabled,warnings:Object.freeze(warnings)});
}
/**
 * The largest count_exponent_bits contribution of one channel over a frame: compute_exp_strategy splits the six blocks
 * into runs (a new exponent set followed by reuses) and gives a run of length L the strategy exp_strategy_reuse_tab[L-1];
 * every split of the six blocks is tried.
 */
function worstExponentBits(nbCoefs:number,cpl:number,blocks=AC3_MAX_BLOCKS,reuseTab=EXP_STRATEGY_REUSE_TAB):number{
 const cost=(length:number)=>4+EXPONENT_GROUP_TAB[cpl]![reuseTab[length-1]!-1]![nbCoefs]!*7;
 const best=new Array<number>(blocks+1).fill(0);
 for(let n=1;n<=blocks;n++)for(let length=1;length<=n;length++)best[n]=Math.max(best[n]!,best[n-length]!+cost(length));
 return best[blocks]!;
}
/**
 * Whether cbr_bit_allocation can fail for this plan. It fails only when the frame's header, side information and
 * exponents leave no room (bits_left < 0: an SNR offset of 0 allocates no mantissa bits). This bounds count_frame_bits
 * and count_exponent_bits from above for the two kinds of frame this encoder writes (ff_ac3_compute_coupling_strategy puts
 * every full-bandwidth channel of every block in coupling, or none): every optional flag and coordinate set, the worst
 * run split of each channel's exponents, against the smallest frame. false means no input can make the encoder fail.
 */
export function ac3BitAllocationMayFail(plan:Ac3EncoderPlan):boolean{
 if(plan.eac3)return eac3WorstFrameBits(plan)>8*plan.frameSizeMin;
 const fbw=plan.fbwChannels,stereo=plan.channelMode===AC3_CHMODE_STEREO,frameBitsInc=[0,0,2,2,2,4,2,4];
 // count_frame_bits_fixed
 let fixed=16+49+frameBitsInc[plan.channelMode]!+1+17;
 for(let blk=0;blk<AC3_MAX_BLOCKS;blk++)fixed+=4*fbw+2+(plan.lfeOn?1:0)+1+(blk?0:11)+3;
 const lfe=plan.lfeOn?4+2*7:0,full=plan.bandwidthCode*3+73;
 // new_snr_offsets: block 0 and at most the first coupled block.
 const snr=(cpl:number)=>2*(6+(plan.channels+cpl)*7);
 let worst=fixed+snr(0)+AC3_MAX_BLOCKS*(1+(stereo?5:0)+fbw*8)+fbw*worstExponentBits(full,0)+lfe;
 if(plan.cplEnabled){
  const nsub=plan.cplEndBand-plan.cplStartBand,cplStart=plan.cplStartBand*12+37;
  let nbands=1;for(let i=plan.cplStartBand+1;i<plan.cplEndBand;i++)if(!defaultCplBandStruct[i])nbands++;
  const perBlock=1+fbw+(stereo?1:0)+8+nsub-1+fbw*(3+8*nbands)+(stereo?5:0)+fbw*2+2+7;
  worst=Math.max(worst,fixed+snr(1)+AC3_MAX_BLOCKS*perBlock+fbw*worstExponentBits(cplStart,0)+worstExponentBits(nsub*12,1)+lfe);
 }
 return worst>8*plan.frameSizeMin;
}
/**
 * An upper bound of count_frame_bits + count_exponent_bits for an E-AC-3 frame: every flag of count_frame_bits set (new
 * coupling strategies, coordinates and leak in every block, the info metadata, per-block exponent strategies), the
 * worst exponent run split of each channel, with and without coupling.
 */
function eac3WorstFrameBits(plan:Ac3EncoderPlan):number{
 const nb=plan.numBlocks,fbw=plan.fbwChannels,mode=plan.channelMode,stereo=mode===AC3_CHMODE_STEREO;
 const reuseTab=EXP_STRATEGY_REUSE_TABS[plan.numBlksCode]!;
 let header=eac3FrameBitsFixed(plan,false)+3+1+1+4+2+1+1;
 if(mode>AC3_CHMODE_MONO)header+=1+2*(nb-1);
 const lfe=plan.lfeOn?4+2*7:0,full=plan.bandwidthCode*3+73;
 let worst=header+nb*(1+5+fbw*8)+fbw*worstExponentBits(full,0,nb,reuseTab)+lfe;
 if(plan.cplEnabled){
  const nsub=plan.cplEndBand-plan.cplStartBand,cplStart=plan.cplStartBand*12+37;
  let nbands=1;for(let i=plan.cplStartBand+1;i<plan.cplEndBand;i++)if(!defaultCplBandStruct[i])nbands++;
  const perBlock=(1+(stereo?1:fbw)+8+1)+fbw*(3+8*nbands)+(stereo?5:0)+fbw*8+7;
  worst=Math.max(worst,header+Math.max(5,2*nb)+nb*perBlock+fbw*worstExponentBits(cplStart,0,nb,reuseTab)+worstExponentBits(nsub*12,1,nb,reuseTab)+lfe);
 }
 return worst;
}
/** count_frame_bits_fixed, s->eac3 (useFrameExpStrategy is false at init, when upstream counts it). */
function eac3FrameBitsFixed(plan:Ac3EncoderPlan,useFrameExpStrategy:boolean):number{
 const nb=plan.numBlocks,fbw=plan.fbwChannels;
 let bits=16;
 bits+=35;bits+=1+1;if(nb!==6)bits++;bits++;
 if(nb===6)bits+=2;
 bits+=10;
 bits+=useFrameExpStrategy?5*fbw:nb*2*fbw;
 if(plan.lfeOn)bits+=nb;
 bits+=plan.numBlksCode!==3?1:fbw*5;
 bits+=10;
 if(nb!==1)bits++;
 bits+=nb*(1+1+1);
 bits++;bits+=1+16;
 return bits;
}
/** The packet sizes ac3_adjust_frame_size produces (44.1 kHz alternates frame_size_min and frame_size_min + 2). */
export function ac3FrameSizer(plan:Pick<Ac3EncoderPlan,'srCode'|'frameSizeMin'|'bitRate'|'sampleRate'>&Partial<Pick<Ac3EncoderPlan,'eac3'|'frameSamples'>>):()=>number{
 let bitsWritten=0,samplesWritten=0;
 const frameSamples=plan.frameSamples??AC3_ENCODER_FRAME_SIZE;
 return ()=>{
  if(plan.srCode!==1&&!plan.eac3)return plan.frameSizeMin;
  while(bitsWritten>=plan.bitRate&&samplesWritten>=plan.sampleRate){bitsWritten-=plan.bitRate;samplesWritten-=plan.sampleRate;}
  const size=plan.frameSizeMin+2*(bitsWritten*plan.sampleRate<samplesWritten*plan.bitRate?1:0);
  bitsWritten+=size*8;samplesWritten+=frameSamples;
  return size;
 };
}
function mulPoly(a:number,b:number,poly:number):number{
 let c=0;
 while(a){if(a&1)c^=b;a>>>=1;b<<=1;if(b&(1<<16))b^=poly;}
 return c;
}
function powPoly(a:number,n:number,poly:number):number{
 let r=1;
 while(n){if(n&1)r=mulPoly(r,a,poly);a=mulPoly(a,a,poly);n>>>=1;}
 return r;
}
const SQRT_TAB=new Uint8Array([
 0,16,23,28,32,36,40,43,46,48,51,54,56,58,60,62,64,66,68,70,72,74,76,77,79,80,82,84,85,87,88,90,
 91,92,94,95,96,98,99,100,102,103,104,105,107,108,109,110,111,112,114,115,116,117,118,119,120,121,122,123,124,125,126,127,
 128,129,130,131,132,133,134,135,136,137,138,139,140,141,142,143,144,144,145,146,147,148,149,150,151,151,152,153,154,155,156,156,
 157,158,159,160,160,161,162,163,164,164,165,166,167,168,168,169,170,171,171,172,173,174,174,175,176,176,177,178,179,179,180,181,
 182,182,183,184,184,185,186,186,187,188,188,189,190,190,191,192,192,193,194,194,195,196,196,197,198,198,199,200,200,201,202,202,
 203,204,204,205,205,206,207,207,208,208,209,210,210,211,212,212,213,213,214,215,215,216,216,217,218,218,219,219,220,220,221,222,
 222,223,223,224,224,225,226,226,227,227,228,228,229,230,230,231,231,232,232,233,233,234,235,235,236,236,237,237,238,238,239,239,
 240,240,241,242,242,243,243,244,244,245,245,246,246,247,247,248,248,249,249,250,250,251,251,252,252,253,253,254,254,255,255,255]);
/** ff_inverse[b]: ceil(2^32 / b), 4294967295 for b = 1. */
const inverse=(b:number)=>b===1?4294967295:Math.ceil(2**32/b);
/** FASTDIV(a, b) = (uint32_t)(((uint64_t)a * ff_inverse[b]) >> 32), exact through a 16-bit split of the inverse. */
function fastdiv(a:number,b:number):number{
 const inv=inverse(b),high=a*Math.floor(inv/65536),low=a*(inv%65536);
 return Math.floor((high+Math.floor(low/65536))/65536)>>>0;
}
const log2_16bit=(v:number)=>{let n=0;if(v&0xff00){v>>=8;n+=8;}return n+(v?31-Math.clz32(v):0);};
/** ff_sqrt (mathops.h, CONFIG_SMALL 0). */
export function ffSqrt(a:number):number{
 let b:number;
 if(a<255)return (SQRT_TAB[a+1]!-1)>>4;
 else if(a<(1<<12))b=SQRT_TAB[a>>4]!>>2;
 else if(a<(1<<14))b=SQRT_TAB[a>>6]!>>1;
 else if(a<(1<<16))b=SQRT_TAB[a>>8]!;
 else{const s=log2_16bit(a>>>16)>>1,c=a>>>(s+2);b=SQRT_TAB[c>>>(s+8)]!;b=fastdiv(c,b)+(b<<s);}
 return b-(a<b*b?1:0);
}
/** ff_ac3_extract_exponents_neon: clz(|v|) - 8 per coefficient, narrowed to a byte. */
function extractExponents(exp:Uint8Array,expOffset:number,coef:Int32Array,coefOffset:number,count:number){
 for(let i=0;i<count;i++){const v=coef[coefOffset+i]!;exp[expOffset+i]=(Math.clz32(v<0?-v:v)-8)&0xff;}
}
/** ff_float_to_fixed24_neon: fcvtzs #24 (truncation toward zero, saturating). */
function floatToFixed24(dst:Int32Array,dstOffset:number,src:Float32Array,srcOffset:number,count:number){
 for(let i=0;i<count;i++){
  const v=src[srcOffset+i]!*16777216;
  dst[dstOffset+i]=Number.isNaN(v)?0:v>=2147483647?2147483647:v<=-2147483648?-2147483648:Math.trunc(v);
 }
}
/** Exact signed 64-bit sum of squares/products held as three partial sums (weights 2^32, 2^16, 1). */
class Acc64 {
 hi=0;mid=0;lo=0;
 reset(){this.hi=0;this.mid=0;this.lo=0;}
 /** += a * b for int32 a, b. */
 mac(a:number,b:number){const ah=a>>16,al=a&0xffff,bh=b>>16,bl=b&0xffff;this.hi+=ah*bh;this.mid+=ah*bl+al*bh;this.lo+=al*bl;}
 value():bigint{return (BigInt(this.hi)<<32n)+(BigInt(this.mid)<<16n)+BigInt(this.lo);}
}
interface Block {
 cplInUse:boolean;numCplChannels:number;newCplStrategy:boolean;
 /** 1 when new leak values are sent; E-AC-3 marks the first coupled block's implied values with 2. */
 newCplLeak:number;newSnrOffsets:boolean;
 newRematrixingStrategy:boolean;numRematrixingBands:number;rematrixingFlags:Uint8Array;
 channelInCpl:Uint8Array;newCplCoords:Uint8Array;cplMasterExp:Uint8Array;endFreq:Int32Array;
}
/** Bit writer with put_bits.h semantics for in-range values (MSB first). */
class BitWriter {
 readonly buf:Uint8Array;private pos=0;private acc=0;private fill=0;
 constructor(size:number){this.buf=new Uint8Array(size);}
 put(n:number,value:number){
  for(let i=n-1;i>=0;i--){this.acc=(this.acc<<1)|((value>>>i)&1);if(++this.fill===8){this.buf[this.pos++]=this.acc;this.acc=0;this.fill=0;}}
 }
 /** put_sbits: the low n bits of a signed value. */
 putS(n:number,value:number){this.put(n,value&((1<<n)-1));}
 /** flush_put_bits: pad the last partial byte with zeros; returns the byte count written. */
 flush():number{if(this.fill){this.buf[this.pos++]=this.acc<<(8-this.fill);this.acc=0;this.fill=0;}return this.pos;}
}
/**
 * One AC-3 encoder instance (ac3 with the float profile, ac3_fixed with the int32 profile). encodeFrame takes 1536
 * samples per channel in native layout order (Float32Array planes for float, Int32Array planes for fixed) and returns
 * one frame; the caller pads a short last frame with silence.
 */
export class Ac3Encoder {
 readonly plan:Ac3EncoderPlan;
 readonly arithmetic:Ac3EncoderArithmetic;
 private readonly channels:number;private readonly fbw:number;private readonly lfeChannel:number;
 /** s->num_blocks, s->eac3 and avctx->frame_num (the E-AC-3 converter sync flag of frames with fewer than six blocks). */
 private readonly nb:number;private readonly eac3:boolean;private frameNum=0;
 /** s->use_frame_exp_strategy and s->frame_exp_strategy (E-AC-3). */
 private useFrameExpStrategy=false;private readonly frameExpStrategy=new Uint8Array(7);
 private readonly channelMap:readonly number[];
 private readonly startFreq=new Int32Array(7);private cplEndFreq=0;
 private numCplSubbands=0;private numCplBands=0;private readonly cplBandSizes=new Uint8Array(18);
 private readonly blocks:Block[]=[];
 private readonly expStrategy:Uint8Array[]=[];private readonly expRefBlock:Uint8Array[]=[];
 private readonly fastGainCode:Uint8Array;private coarseSnrOffset=40;private readonly fineSnrOffset=new Int32Array(7);
 private readonly bitAlloc:BitAllocParams;
 private frameBitsFixed=0;private frameBits=0;private exponentBits=0;
 private cplOn=false;
 private frameSize:number;private readonly nextFrameSize:()=>number;private readonly expStrategyReuseTab:readonly number[];
 private readonly crcInv:[number,number];
 // Buffers: arrangement [ch][blk][coef] for exp/mdct/fixed/bap, [blk][ch][...] for the rest (allocate_buffers).
 private readonly nch:number;
 private readonly mdctFloat:Float32Array|null;private readonly fixedCoef:Int32Array;
 private readonly exp:Uint8Array;private readonly groupedExp:Uint8Array;
 private readonly psd:Int16Array;private readonly bandPsd:Int16Array;private readonly mask:Int16Array;
 private readonly qmant:Int16Array;
 private bapBuffer:Uint8Array;private bap1Buffer:Uint8Array;
 private readonly refBap:number[][];private refBapBuffer:Uint8Array|null=null;private refBapSet=false;
 private readonly cplCoordExp:Uint8Array;private readonly cplCoordMant:Uint8Array;
 private readonly planarFloat:Float32Array[];private readonly planarFixed:Int32Array[];
 private readonly windowFloat:Float32Array;private readonly windowFixed:Int32Array;
 private readonly windowedFloat=new Float32Array(512);private readonly windowedFixed=new Int32Array(512);
 private readonly mdctF:ForwardMdctFloat|null;private readonly mdctI:ForwardMdctInt32|null;
 constructor(options:Ac3EncoderOptions){
  const plan=this.plan=planAc3Encoder(options);
  this.arithmetic=options.arithmetic;
  this.nb=plan.numBlocks;this.eac3=plan.eac3;
  this.channels=plan.channels;this.fbw=plan.fbwChannels;this.lfeChannel=plan.lfeOn?plan.fbwChannels+1:-1;
  this.channelMap=CHANNEL_MAP[plan.channelMode]![plan.lfeOn?1:0]!;
  this.frameSize=plan.frameSizeMin;this.nextFrameSize=ac3FrameSizer(plan);
  this.expStrategyReuseTab=EXP_STRATEGY_REUSE_TABS[plan.numBlksCode]!;
  // crc_inv for both possible frame sizes.
  let fs58=((plan.frameSizeMin>>2)+(plan.frameSizeMin>>4))<<1;
  const inv0=powPoly(CRC16_POLY>>1,8*fs58-16,CRC16_POLY)&0xffff;let inv1=0;
  if(plan.srCode===1){fs58=(((plan.frameSizeMin+2)>>2)+((plan.frameSizeMin+2)>>4))<<1;inv1=powPoly(CRC16_POLY>>1,8*fs58-16,CRC16_POLY)&0xffff;}
  this.crcInv=[inv0,inv1];
  const nch=this.nch=this.channels+1;
  for(let blk=0;blk<plan.numBlocks;blk++)this.blocks.push({cplInUse:false,numCplChannels:0,newCplStrategy:false,newCplLeak:0,newSnrOffsets:false,newRematrixingStrategy:false,numRematrixingBands:0,rematrixingFlags:new Uint8Array(4),channelInCpl:new Uint8Array(7),newCplCoords:new Uint8Array(7),cplMasterExp:new Uint8Array(7),endFreq:new Int32Array(7)});
  for(let ch=0;ch<nch;ch++){this.expStrategy.push(new Uint8Array(AC3_MAX_BLOCKS));this.expRefBlock.push(new Uint8Array(AC3_MAX_BLOCKS));}
  this.fastGainCode=new Uint8Array(nch).fill(4);
  // set_bandwidth
  for(let ch=1;ch<=this.fbw;ch++){this.startFreq[ch]=0;for(const block of this.blocks)block.endFreq[ch]=plan.bandwidthCode*3+73;}
  if(plan.lfeOn){this.startFreq[this.lfeChannel]=0;for(const block of this.blocks)block.endFreq[this.lfeChannel]=7;}
  if(plan.cplEnabled){
   this.numCplSubbands=plan.cplEndBand-plan.cplStartBand;
   this.numCplBands=1;let at=0;this.cplBandSizes[0]=12;
   for(let i=plan.cplStartBand+1;i<plan.cplEndBand;i++){
    if(defaultCplBandStruct[i])this.cplBandSizes[at]=this.cplBandSizes[at]!+12;
    else{this.numCplBands++;at++;this.cplBandSizes[at]=12;}
   }
   this.startFreq[CPL_CH]=plan.cplStartBand*12+37;this.cplEndFreq=plan.cplEndBand*12+37;
   for(const block of this.blocks)block.endFreq[CPL_CH]=this.cplEndFreq;
  }
  // bit_alloc_init
  this.bitAlloc={srCode:plan.srCode,srShift:0,slowDecay:slowDecayTab[2],fastDecay:fastDecayTab[1],slowGain:slowGainTab[1],dbPerBit:dbPerBitTab[plan.eac3?2:3],floor:floorTab[7],cplFastLeak:0,cplSlowLeak:0};
  this.countFrameBitsFixed();
  // allocate_buffers
  const total=AC3_MAX_COEFS*AC3_MAX_BLOCKS*nch;
  this.bapBuffer=new Uint8Array(total);this.bap1Buffer=new Uint8Array(total);
  this.exp=new Uint8Array(total);this.groupedExp=new Uint8Array(128*AC3_MAX_BLOCKS*nch);
  this.psd=new Int16Array(total);this.bandPsd=new Int16Array(64*AC3_MAX_BLOCKS*nch);this.mask=new Int16Array(64*AC3_MAX_BLOCKS*nch);
  this.qmant=new Int16Array(total);
  this.cplCoordExp=new Uint8Array(16*AC3_MAX_BLOCKS*nch);this.cplCoordMant=new Uint8Array(16*AC3_MAX_BLOCKS*nch);
  this.refBap=Array.from({length:nch},()=>new Array<number>(AC3_MAX_BLOCKS).fill(0));
  if(options.arithmetic==='float'){
   this.mdctFloat=new Float32Array(total);this.fixedCoef=new Int32Array(total);
   this.windowFloat=kbdWindow(5,AC3_BLOCK_SIZE);this.windowFixed=new Int32Array(0);
   this.mdctF=new ForwardMdctFloat();this.mdctI=null;
   this.planarFloat=Array.from({length:this.channels},()=>new Float32Array(AC3_BLOCK_SIZE));this.planarFixed=[];
  }else{
   this.mdctFloat=null;this.fixedCoef=new Int32Array(total);
   const fwin=kbdWindow(5,AC3_BLOCK_SIZE);this.windowFloat=fwin;
   // iwin[i] = lrintf(fwin[i] * (1 << 22))
   this.windowFixed=Int32Array.from(fwin,value=>{const v=value*4194304,lower=Math.floor(v),f=v-lower;return f<0.5?lower:f>0.5?lower+1:lower%2===0?lower:lower+1;});
   this.mdctF=null;this.mdctI=new ForwardMdctInt32();
   this.planarFixed=Array.from({length:this.channels},()=>new Int32Array(AC3_BLOCK_SIZE));this.planarFloat=[];
  }
 }
 /** Offset of block blk, channel ch in the [ch][blk][coef] arrays. */
 private cb(ch:number,blk:number){return AC3_MAX_COEFS*(this.nb*ch+blk);}
 /** Offset of block blk, channel ch in the [blk][ch][n] arrays. */
 private bc(blk:number,ch:number,n:number){return n*(blk*this.nch+ch);}
 /** count_frame_bits_fixed (run at init, so the E-AC-3 exponent strategy count assumes no frame exponent strategy). */
 private countFrameBitsFixed(){
  if(this.eac3){this.frameBitsFixed=eac3FrameBitsFixed(this.plan,this.useFrameExpStrategy);return;}
  const frameBitsInc=[0,0,2,2,2,4,2,4];
  let bits=16+49+frameBitsInc[this.plan.channelMode]!;
  for(let blk=0;blk<this.nb;blk++){
   bits+=this.fbw;bits+=this.fbw;bits++;bits++;
   bits+=2*this.fbw;if(this.plan.lfeOn)bits++;
   bits++;if(!blk)bits+=2+2+2+2+3;
   bits++;bits++;bits++;
  }
  bits++;bits+=1+16;
  this.frameBitsFixed=bits;
 }
 /** Encodes one 1536-sample frame. Throws Ac3EncodeError('bit-allocation') as ac3_compute_bit_allocation fails. */
 encodeFrame(planes:readonly (Float32Array|Int32Array)[]):Uint8Array{
  const frameSamples=this.plan.frameSamples;
  if(planes.length!==this.channels||planes.some(plane=>plane.length<frameSamples))throw new RangeError(`AC-3 frames need ${frameSamples} samples per channel`);
  if(this.plan.srCode===1||this.eac3)this.frameSize=this.nextFrameSize();
  if(this.arithmetic==='float')this.applyMdctFloat(planes as readonly Float32Array[]);else this.applyMdctFixed(planes as readonly Int32Array[]);
  this.cplOn=this.plan.cplEnabled;
  this.computeCouplingStrategy();
  if(this.cplOn)this.applyChannelCoupling();
  this.computeRematrixingStrategy();
  if(this.arithmetic==='float'){
   const chanSize=AC3_MAX_COEFS*this.nb,cpl=this.cplOn?1:0,start=chanSize*(cpl?0:1);
   floatToFixed24(this.fixedCoef,start,this.mdctFloat!,start,chanSize*(this.channels+cpl));
  }
  this.applyRematrixing();
  this.processExponents();
  this.countFrameBits();
  this.exponentBits=this.countExponentBits();
  this.bitAllocMasking();
  if(this.cbrBitAllocation()<0)throw new Ac3EncodeError('bit-allocation','Bit allocation failed. Try increasing the bitrate.');
  this.groupExponents();
  this.quantizeMantissas();
  const frame=this.outputFrame();
  this.frameNum++;
  return frame;
 }
 private applyMdctFloat(samples:readonly Float32Array[]){
  const win=this.windowFloat,w=this.windowedFloat,coef=this.mdctFloat!,mdct=this.mdctF!;
  for(let ch=0;ch<this.channels;ch++){
   const prev=this.planarFloat[ch]!,input=samples[this.channelMap[ch]!]!;
   for(let blk=0;blk<this.nb;blk++){
    const in0=blk===0?prev:input,off0=blk===0?0:(blk-1)*AC3_BLOCK_SIZE,off1=blk*AC3_BLOCK_SIZE;
    for(let i=0;i<AC3_BLOCK_SIZE;i++){w[i]=F(in0[off0+i]!*win[i]!);w[AC3_BLOCK_SIZE+i]=F(input[off1+i]!*win[AC3_BLOCK_SIZE-1-i]!);}
    mdct.forward(coef,this.cb(ch+1,blk),w);
   }
   prev.set(input.subarray((this.nb-1)*AC3_BLOCK_SIZE,this.nb*AC3_BLOCK_SIZE));
  }
 }
 private applyMdctFixed(samples:readonly Int32Array[]){
  const win=this.windowFixed,w=this.windowedFixed,coef=this.fixedCoef,mdct=this.mdctI!;
  for(let ch=0;ch<this.channels;ch++){
   const prev=this.planarFixed[ch]!,input=samples[this.channelMap[ch]!]!;
   for(let blk=0;blk<this.nb;blk++){
    const in0=blk===0?prev:input,off0=blk===0?0:(blk-1)*AC3_BLOCK_SIZE,off1=blk*AC3_BLOCK_SIZE;
    // fixed_dsp vector_fmul / vector_fmul_reverse: (int)(((int64_t)a * b + 0x40000000) >> 31)
    for(let i=0;i<AC3_BLOCK_SIZE;i++){w[i]=mulAdd31(in0[off0+i]!,win[i]!,0,0);w[AC3_BLOCK_SIZE+i]=mulAdd31(input[off1+i]!,win[AC3_BLOCK_SIZE-1-i]!,0,0);}
    mdct.forward(coef,this.cb(ch+1,blk),w);
   }
   prev.set(input.subarray((this.nb-1)*AC3_BLOCK_SIZE,this.nb*AC3_BLOCK_SIZE));
  }
 }
 /** ff_ac3_compute_coupling_strategy */
 private computeCouplingStrategy(){
  const fbw=this.fbw;
  for(const block of this.blocks)for(let ch=1;ch<=fbw;ch++)block.channelInCpl[ch]=this.cplOn?1:0;
  let gotCplSnr=false,numCplBlocks=0;
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   block.numCplChannels=0;for(let ch=1;ch<=fbw;ch++)block.numCplChannels+=block.channelInCpl[ch]!;
   block.cplInUse=block.numCplChannels>1;numCplBlocks+=block.cplInUse?1:0;
   if(!block.cplInUse){block.numCplChannels=0;for(let ch=1;ch<=fbw;ch++)block.channelInCpl[ch]=0;}
   block.newCplStrategy=!blk;
   if(blk)for(let ch=1;ch<=fbw;ch++)if(block.channelInCpl[ch]!==this.blocks[blk-1]!.channelInCpl[ch]){block.newCplStrategy=true;break;}
   block.newCplLeak=block.newCplStrategy?1:0;
   if(!blk||(block.cplInUse&&!gotCplSnr)){block.newSnrOffsets=true;if(block.cplInUse)gotCplSnr=true;}
   else block.newSnrOffsets=false;
  }
  if(!numCplBlocks)this.cplOn=false;
  for(const block of this.blocks)for(let ch=1;ch<=fbw;ch++)block.endFreq[ch]=block.channelInCpl[ch]?this.startFreq[CPL_CH]!:this.plan.bandwidthCode*3+73;
 }
 /** apply_channel_coupling (ac3enc_template.c), both profiles. */
 private applyChannelCoupling(){
  const fbw=this.fbw,nb=this.numCplBands,blocks=this.blocks,isFloat=this.arithmetic==='float';
  const coordsF=isFloat?new Float32Array(AC3_MAX_BLOCKS*7*16):null,coordsI=new Int32Array(AC3_MAX_BLOCKS*7*16);
  const cidx=(blk:number,ch:number,bnd:number)=>(blk*7+ch)*16+bnd;
  let cplStart=this.startFreq[CPL_CH]!-1;
  const numCplCoefs=((this.numCplSubbands*12+1)+31)&~31;
  cplStart=Math.min(256,cplStart+numCplCoefs)-numCplCoefs;
  // calculate coupling channel from fbw channels
  for(let blk=0;blk<this.nb;blk++){
   const block=blocks[blk]!;if(!block.cplInUse)continue;
   const base=this.cb(CPL_CH,blk)+cplStart;
   if(isFloat){
    const c=this.mdctFloat!;c.fill(0,base,base+numCplCoefs);
    for(let ch=1;ch<=fbw;ch++){if(!block.channelInCpl[ch])continue;const src=this.cb(ch,blk)+cplStart;for(let i=0;i<numCplCoefs;i++)c[base+i]=F(c[base+i]!+c[src+i]!);}
    const min=F(-16777215/16777216),max=F(16777215/16777216);
    for(let i=0;i<numCplCoefs;i++){const v=c[base+i]!;c[base+i]=v<min?min:v>max?max:v;}
   }else{
    const c=this.fixedCoef;c.fill(0,base,base+numCplCoefs);
    for(let ch=1;ch<=fbw;ch++){if(!block.channelInCpl[ch])continue;const src=this.cb(ch,blk)+cplStart;for(let i=0;i<numCplCoefs;i++)c[base+i]=(c[base+i]!+c[src+i]!)|0;}
    for(let i=0;i<numCplCoefs;i++){const v=c[base+i]!;c[base+i]=v<-16777215?-16777215:v>16777215?16777215:v;}
   }
  }
  // energy per band, block and channel
  const energyF=isFloat?new Float32Array(AC3_MAX_BLOCKS*7*16):null,energyI:bigint[]=isFloat?[]:new Array<bigint>(AC3_MAX_BLOCKS*7*16).fill(0n);
  const acc=new Acc64();
  let bnd=0,i=this.startFreq[CPL_CH]!;
  while(i<this.cplEndFreq){
   const bandSize=this.cplBandSizes[bnd]!;
   for(let ch=CPL_CH;ch<=fbw;ch++)for(let blk=0;blk<this.nb;blk++){
    const block=blocks[blk]!;
    if(!block.cplInUse||(ch>CPL_CH&&!block.channelInCpl[ch]))continue;
    const base=this.cb(ch,blk)+i,e=cidx(blk,ch,bnd);
    if(isFloat){
     // MAC_COEF as compiled: band sizes are multiples of 12, so every product goes through the fmul.4s + sequential fadd
     // vector loops (16 then 4 lanes); only a remainder below 4 would use the scalar fmadd tail.
     const c=this.mdctFloat!,vector=bandSize&~3;let sum=energyF![e]!;
     for(let j=0;j<bandSize;j++){const v=c[base+j]!;sum=j<vector?F(sum+F(v*v)):fmaf(v,v,sum);}
     energyF![e]=sum;
    }
    else{const c=this.fixedCoef;acc.reset();for(let j=0;j<bandSize;j++){const v=c[base+j]!;acc.mac(v,v);}energyI[e]=energyI[e]!+acc.value();}
   }
   i+=bandSize;bnd++;
  }
  const coord=(blk:number,ch:number,bnd:number,eCh:number|bigint,eCpl:number|bigint)=>{
   if(isFloat)coordsF![cidx(blk,ch,bnd)]=calcCplCoordFloat(eCh as number,eCpl as number);
   else coordsI[cidx(blk,ch,bnd)]=calcCplCoordFixed(eCh as bigint,eCpl as bigint);
  };
  const energy=(blk:number,ch:number,bnd:number):number|bigint=>isFloat?energyF![cidx(blk,ch,bnd)]!:energyI[cidx(blk,ch,bnd)]!;
  for(let blk=0;blk<this.nb;blk++){
   const block=blocks[blk]!;if(!block.cplInUse)continue;
   for(let ch=1;ch<=fbw;ch++){if(!block.channelInCpl[ch])continue;for(let b=0;b<nb;b++)coord(blk,ch,b,energy(blk,ch,b),energy(blk,CPL_CH,b));}
  }
  // determine which blocks to send new coupling coordinates for
  for(let blk=0;blk<this.nb;blk++){
   const block=blocks[blk]!,block0=blk?blocks[blk-1]!:null;
   block.newCplCoords.fill(0);
   if(!block.cplInUse)continue;
   if(blk===0||!block0!.cplInUse){for(let ch=1;ch<=fbw;ch++)block.newCplCoords[ch]=1;continue;}
   for(let ch=1;ch<=fbw;ch++){
    if(!block.channelInCpl[ch])continue;
    if(!block0!.channelInCpl[ch]){block.newCplCoords[ch]=1;continue;}
    if(isFloat){
     let diff=F(0);for(let b=0;b<nb;b++)diff=F(diff+Math.abs(F(coordsF![cidx(blk-1,ch,b)]!-coordsF![cidx(blk,ch,b)]!)));
     diff=F(diff/nb);
     if(diff>0.03)block.newCplCoords[ch]=1;
    }else{
     let diff=0;for(let b=0;b<nb;b++)diff+=Math.abs(coordsI[cidx(blk-1,ch,b)]!-coordsI[cidx(blk,ch,b)]!);
     diff=Math.trunc(diff/nb);
     if(diff>503317)block.newCplCoords[ch]=1;
    }
   }
  }
  // final coupling coordinates, reusing coordinates in successive blocks
  for(let b=0;b<nb;b++){
   let blk=0;
   while(blk<this.nb){
    let blk1=blk+1;
    const block=blocks[blk]!;
    if(!block.cplInUse){blk++;continue;}
    for(let ch=1;ch<=fbw;ch++){
     if(!block.channelInCpl[ch])continue;
     let eCpl=energy(blk,CPL_CH,b),eCh=energy(blk,ch,b);
     blk1=blk+1;
     while(blk1<this.nb&&!blocks[blk1]!.newCplCoords[ch]){
      if(blocks[blk1]!.cplInUse){
       if(isFloat){eCpl=F((eCpl as number)+(energy(blk1,CPL_CH,b) as number));eCh=F((eCh as number)+(energy(blk1,ch,b) as number));}
       else{eCpl=(eCpl as bigint)+(energy(blk1,CPL_CH,b) as bigint);eCh=(eCh as bigint)+(energy(blk1,ch,b) as bigint);}
      }
      blk1++;
     }
     coord(blk,ch,b,eCh,eCpl);
    }
    blk=blk1;
   }
  }
  // exponents and mantissas of the coupling coordinates
  for(let blk=0;blk<this.nb;blk++){
   const block=blocks[blk]!;if(!block.cplInUse)continue;
   if(isFloat)floatToFixed24(coordsI,cidx(blk,1,0),coordsF!,cidx(blk,1,0),fbw*16);
   const expBase=this.bc(blk,0,16);
   extractExponents(this.cplCoordExp,expBase+16,coordsI,cidx(blk,1,0),fbw*16);
   for(let ch=1;ch<=fbw;ch++){
    if(!block.newCplCoords[ch])continue;
    const e=expBase+16*ch;
    let minExp=this.cplCoordExp[e]!,maxExp=minExp;
    for(let b=1;b<nb;b++){const x=this.cplCoordExp[e+b]!;minExp=Math.min(x,minExp);maxExp=Math.max(x,maxExp);}
    let masterExp=Math.trunc(((maxExp-15)+2)/3);masterExp=Math.max(masterExp,0);
    while(minExp<masterExp*3)masterExp--;
    for(let b=0;b<nb;b++)this.cplCoordExp[e+b]=Math.max(0,Math.min(15,this.cplCoordExp[e+b]!-masterExp*3));
    block.cplMasterExp[ch]=masterExp;
    for(let b=0;b<nb;b++){
     const cplExp=this.cplCoordExp[e+b]!;
     let mant=(coordsI[cidx(blk,ch,b)]!<<(5+cplExp+masterExp*3))>>24;
     if(cplExp===15)mant>>=1;else mant-=16;
     this.cplCoordMant[e+b]=mant&0xff;
    }
   }
  }
  if(this.eac3)this.setEac3CplStates();
 }
 /** ff_eac3_set_cpl_states: the first coordinates of each coupled run and the first coupling leak are implied (2). */
 private setEac3CplStates(){
  const first=new Uint8Array(7).fill(1);
  for(const block of this.blocks)for(let ch=1;ch<=this.fbw;ch++){
   if(block.channelInCpl[ch]){if(first[ch]){block.newCplCoords[ch]=2;first[ch]=0;}}
   else first[ch]=1;
  }
  for(const block of this.blocks)if(block.cplInUse){block.newCplLeak=2;break;}
 }
 /** compute_rematrixing_strategy with the NEON sum_square_butterfly (4- or 2-lane over-reads for uneven bands). */
 private computeRematrixingStrategy(){
  if(this.plan.channelMode!==AC3_CHMODE_STEREO)return;
  let block0:Block|null=null;
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   block.newRematrixingStrategy=!blk;
   block.numRematrixingBands=4;
   if(block.cplInUse){
    block.numRematrixingBands-=this.startFreq[CPL_CH]!<=61?1:0;
    block.numRematrixingBands-=this.startFreq[CPL_CH]===37?1:0;
    if(blk&&block.numRematrixingBands!==block0!.numRematrixingBands)block.newRematrixingStrategy=true;
   }
   const nbCoefs=Math.min(block.endFreq[1]!,block.endFreq[2]!);
   if(!this.plan.rematrixingEnabled){block0=block;continue;}
   for(let bnd=0;bnd<block.numRematrixingBands;bnd++){
    const start=rematrixBandTab[bnd]!,end=Math.min(nbCoefs,rematrixBandTab[bnd+1]!);
    const flag=this.arithmetic==='float'?this.rematrixFloat(blk,start,end-start):this.rematrixFixed(blk,start,end-start);
    block.rematrixingFlags[bnd]=flag?1:0;
    if(blk&&block.rematrixingFlags[bnd]!==block0!.rematrixingFlags[bnd])block.newRematrixingStrategy=true;
   }
   block0=block;
  }
 }
 /** ff_ac3_sum_square_butterfly_float_neon: four fused lanes, then the faddp reductions; compares min(md,sd) < min(l,r). */
 private rematrixFloat(blk:number,start:number,len:number):boolean{
  const c=this.mdctFloat!,a0=this.cb(1,blk)+start,b0=this.cb(2,blk)+start;
  const v0=[0,0,0,0],v1=[0,0,0,0],v2=[0,0,0,0],v3=[0,0,0,0];
  for(let i=0;i<len;i+=4)for(let l=0;l<4;l++){
   const a=c[a0+i+l]!,b=c[b0+i+l]!,md=F(a+b),sd=F(a-b);
   v0[l]=fmaf(a,a,v0[l]!);v1[l]=fmaf(b,b,v1[l]!);v2[l]=fmaf(md,md,v2[l]!);v3[l]=fmaf(sd,sd,v3[l]!);
  }
  const red=(v:number[])=>F(F(v[0]!+v[1]!)+F(v[2]!+v[3]!));
  const s0=red(v0),s1=red(v1),s2=red(v2),s3=red(v3);
  return Math.min(s2,s3)<Math.min(s0,s1);
 }
 /** ff_ac3_sum_square_butterfly_int32_neon: two 64-bit lanes (exact sums; pairs over-read an odd band). */
 private rematrixFixed(blk:number,start:number,len:number):boolean{
  const c=this.fixedCoef,a0=this.cb(1,blk)+start,b0=this.cb(2,blk)+start;
  const sa=new Acc64(),sb=new Acc64(),sab=new Acc64();
  const count=2*Math.ceil(len/2);
  for(let i=0;i<count;i++){const a=c[a0+i]!,b=c[b0+i]!;sa.mac(a,a);sb.mac(b,b);sab.mac(a,b);}
  const s0=sa.value(),s1=sb.value(),ab=2n*sab.value(),s2=s0+ab+s1,s3=s0-ab+s1;
  const min01=s0<s1?s0:s1,min23=s2<s3?s2:s3;
  return min23<min01;
 }
 private applyRematrixing(){
  if(!this.plan.rematrixingEnabled)return;
  let flags:Uint8Array|null=null;const c=this.fixedCoef;
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   if(block.newRematrixingStrategy)flags=block.rematrixingFlags;
   const nbCoefs=Math.min(block.endFreq[1]!,block.endFreq[2]!);
   for(let bnd=0;bnd<block.numRematrixingBands;bnd++){
    if(!flags![bnd])continue;
    const start=rematrixBandTab[bnd]!,end=Math.min(nbCoefs,rematrixBandTab[bnd+1]!),l=this.cb(1,blk),r=this.cb(2,blk);
    for(let i=start;i<end;i++){const lt=c[l+i]!,rt=c[r+i]!;c[l+i]=(lt+rt)>>1;c[r+i]=(lt-rt)>>1;}
   }
  }
 }
 private processExponents(){
  // extract_exponents
  const ch0=this.cplOn?0:1,chanSize=AC3_MAX_COEFS*this.nb*(this.channels-ch0+1);
  extractExponents(this.exp,this.cb(ch0,0),this.fixedCoef,this.cb(ch0,0),chanSize);
  this.computeExpStrategy();
  this.encodeExponents();
 }
 /** sad 16x16 over two consecutive 256-byte exponent blocks. */
 private sad(a:number,b:number){let sum=0;const e=this.exp;for(let i=0;i<256;i++)sum+=Math.abs(e[a+i]!-e[b+i]!);return sum;}
 private computeExpStrategy(){
  for(let ch=this.cplOn?0:1;ch<=this.fbw;ch++){
   const strategy=this.expStrategy[ch]!;
   strategy[0]=EXP_NEW;
   for(let blk=1;blk<this.nb;blk++){
    if(ch===CPL_CH){
     if(!this.blocks[blk-1]!.cplInUse){strategy[blk]=EXP_NEW;continue;}
     else if(!this.blocks[blk]!.cplInUse){strategy[blk]=EXP_REUSE;continue;}
    }else if(this.blocks[blk]!.channelInCpl[ch]!==this.blocks[blk-1]!.channelInCpl[ch]){strategy[blk]=EXP_NEW;continue;}
    const diff=this.sad(this.cb(ch,blk),this.cb(ch,blk-1));
    strategy[blk]=EXP_REUSE;
    if(ch===CPL_CH&&diff>Math.trunc(EXP_DIFF_THRESHOLD*(this.blocks[blk]!.endFreq[ch]!-this.startFreq[ch]!)/AC3_MAX_COEFS))strategy[blk]=EXP_NEW;
    else if(ch>CPL_CH&&diff>EXP_DIFF_THRESHOLD)strategy[blk]=EXP_NEW;
   }
   let blk=0;
   while(blk<this.nb){
    let blk1=blk+1;
    while(blk1<this.nb&&strategy[blk1]===EXP_REUSE)blk1++;
    strategy[blk]=this.expStrategyReuseTab[blk1-blk-1]!;
    blk=blk1;
   }
  }
  if(this.plan.lfeOn){const strategy=this.expStrategy[this.lfeChannel]!;strategy[0]=EXP_D15;for(let blk=1;blk<this.nb;blk++)strategy[blk]=EXP_REUSE;}
  if(this.eac3)this.getEac3FrameExpStrategy();
 }
 /** ff_eac3_get_frame_exp_strategy */
 private getEac3FrameExpStrategy(){
  if(this.nb<6){this.useFrameExpStrategy=false;return;}
  this.useFrameExpStrategy=true;
  for(let ch=this.cplOn?0:1;ch<=this.fbw;ch++){
   const index=EAC3_FRAME_EXPSTR_INDEX.get(Array.from(this.expStrategy[ch]!).join(','));
   if(index===undefined){this.useFrameExpStrategy=false;break;}
   this.frameExpStrategy[ch]=index;
  }
 }
 /** encode_exponents_blk_ch on exp[at...] (at may be preceded by the coupling channel's exp[-1]). */
 private encodeExponentsBlkCh(at:number,nbExps:number,strategy:number,cpl:number){
  const exp=this.exp,nbGroups=EXPONENT_GROUP_TAB[cpl]![strategy-1]![nbExps]!*3;
  let i:number,k:number;
  if(strategy===EXP_D25){
   for(i=1,k=1-cpl;i<=nbGroups;i++){let m=exp[at+k]!;if(exp[at+k+1]!<m)m=exp[at+k+1]!;exp[at+i-cpl]=m;k+=2;}
  }else if(strategy===EXP_D45){
   for(i=1,k=1-cpl;i<=nbGroups;i++){let m=exp[at+k]!;if(exp[at+k+1]!<m)m=exp[at+k+1]!;if(exp[at+k+2]!<m)m=exp[at+k+2]!;if(exp[at+k+3]!<m)m=exp[at+k+3]!;exp[at+i-cpl]=m;k+=4;}
  }
  if(!cpl&&exp[at]!>15)exp[at]=15;
  for(i=1;i<=nbGroups;i++)exp[at+i]=Math.min(exp[at+i]!,exp[at+i-1]!+2);
  i--;
  while(--i>=0)exp[at+i]=Math.min(exp[at+i]!,exp[at+i+1]!+2);
  if(cpl)exp[at-1]=exp[at]!&~1;
  if(strategy===EXP_D25){
   for(i=nbGroups,k=nbGroups*2-cpl;i>0;i--){const e1=exp[at+i-cpl]!;exp[at+k--]=e1;exp[at+k--]=e1;}
  }else if(strategy===EXP_D45){
   for(i=nbGroups,k=nbGroups*4-cpl;i>0;i--){const v=exp[at+i-cpl]!;exp[at+k]=v;exp[at+k-1]=v;exp[at+k-2]=v;exp[at+k-3]=v;k-=4;}
  }
 }
 private encodeExponents(){
  for(let ch=this.cplOn?0:1;ch<=this.channels;ch++){
   let at=this.cb(ch,0)+this.startFreq[ch]!;
   const strategy=this.expStrategy[ch]!,cpl=ch===CPL_CH?1:0;
   let blk=0;
   while(blk<this.nb){
    const block=this.blocks[blk]!;
    if(cpl&&!block.cplInUse){at+=AC3_MAX_COEFS;blk++;continue;}
    const nbCoefs=block.endFreq[ch]!-this.startFreq[ch]!;
    let blk1=blk+1;
    this.expRefBlock[ch]![blk]=blk;
    while(blk1<this.nb&&strategy[blk1]===EXP_REUSE){this.expRefBlock[ch]![blk1]=blk;blk1++;}
    const numReuse=blk1-blk-1;
    // ac3_exponent_min over the whole 256-coefficient block
    if(numReuse){
     const base=at-this.startFreq[ch]!,e=this.exp;
     for(let i=0;i<AC3_MAX_COEFS;i++){let m=e[base+i]!;for(let b=1;b<=numReuse;b++){const n=e[base+i+AC3_MAX_COEFS*b]!;if(n<m)m=n;}e[base+i]=m;}
    }
    this.encodeExponentsBlkCh(at,nbCoefs,strategy[blk]!,cpl);
    at+=AC3_MAX_COEFS*(numReuse+1);
    blk=blk1;
   }
  }
  this.refBapSet=false;
 }
 private countExponentBits():number{
  let bits=0;
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   for(let ch=block.cplInUse?0:1;ch<=this.channels;ch++){
    const strategy=this.expStrategy[ch]![blk]!,cpl=ch===CPL_CH?1:0,nbCoefs=block.endFreq[ch]!-this.startFreq[ch]!;
    if(strategy===EXP_REUSE)continue;
    bits+=4+EXPONENT_GROUP_TAB[cpl]![strategy-1]![nbCoefs]!*7;
   }
  }
  return bits;
 }
 private groupExponents(){
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   for(let ch=block.cplInUse?0:1;ch<=this.channels;ch++){
    const strategy=this.expStrategy[ch]![blk]!;if(strategy===EXP_REUSE)continue;
    const cpl=ch===CPL_CH?1:0,groupSize=strategy+(strategy===EXP_D45?1:0);
    const nbGroups=EXPONENT_GROUP_TAB[cpl]![strategy-1]![block.endFreq[ch]!-this.startFreq[ch]!]!;
    let p=this.cb(ch,blk)+this.startFreq[ch]!-cpl;const e=this.exp,g=this.bc(blk,ch,128);
    let exp1=e[p++]!;this.groupedExp[g]=exp1;
    for(let i=1;i<=nbGroups;i++){
     let exp0=exp1;exp1=e[p]!;p+=groupSize;const d0=exp1-exp0+2;
     exp0=exp1;exp1=e[p]!;p+=groupSize;const d1=exp1-exp0+2;
     exp0=exp1;exp1=e[p]!;p+=groupSize;const d2=exp1-exp0+2;
     this.groupedExp[g+i]=(d0*5+d1)*5+d2;
    }
   }
  }
 }
 private countFrameBits(){
  if(this.eac3){this.countEac3FrameBits();return;}
  let bits=0;const mode=this.plan.channelMode;
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   if(block.newCplStrategy){
    bits++;
    if(block.cplInUse){bits+=this.fbw;if(mode===AC3_CHMODE_STEREO)bits++;bits+=4+4;bits+=this.numCplSubbands-1;}
   }
   if(block.cplInUse)for(let ch=1;ch<=this.fbw;ch++)if(block.channelInCpl[ch]){bits++;if(block.newCplCoords[ch]){bits+=2;bits+=(4+4)*this.numCplBands;}}
   if(mode===AC3_CHMODE_STEREO){bits++;if(block.newRematrixingStrategy)bits+=block.numRematrixingBands;}
   for(let ch=1;ch<=this.fbw;ch++)if(this.expStrategy[ch]![blk]!==EXP_REUSE){if(!block.channelInCpl[ch])bits+=6;bits+=2;}
   if(block.cplInUse)bits+=2;
   if(block.newSnrOffsets)bits+=6+(this.channels+(block.cplInUse?1:0))*(4+3);
   if(block.cplInUse){bits++;if(block.newCplLeak)bits+=3+3;}
  }
  this.frameBits=this.frameBitsFixed+bits;
 }
 /** count_frame_bits, s->eac3 (no mixing metadata). */
 private countEac3FrameBits(){
  const plan=this.plan,mode=plan.channelMode,stereo=mode===AC3_CHMODE_STEREO;
  let bits=0;
  if(plan.eac3InfoMetadata){bits+=3+1+1;if(stereo)bits+=2+2;if(mode>=AC3_CHMODE_2F2R)bits+=2;bits++;bits++;}
  if(mode>AC3_CHMODE_MONO){bits++;for(let blk=1;blk<this.nb;blk++){bits++;if(this.blocks[blk]!.newCplStrategy)bits++;}}
  if(this.cplOn){
   if(this.useFrameExpStrategy)bits+=5;
   else for(const block of this.blocks)bits+=2*(block.cplInUse?1:0);
  }
  for(const block of this.blocks){
   if(block.newCplStrategy&&block.cplInUse){bits++;if(!stereo)bits+=this.fbw;if(stereo)bits++;bits+=4+4;bits++;}
   if(block.cplInUse)for(let ch=1;ch<=this.fbw;ch++)if(block.channelInCpl[ch]){if(block.newCplCoords[ch]!==2)bits++;if(block.newCplCoords[ch]){bits+=2;bits+=(4+4)*this.numCplBands;}}
   const blk=this.blocks.indexOf(block);
   if(stereo){if(blk>0)bits++;if(block.newRematrixingStrategy)bits+=block.numRematrixingBands;}
   for(let ch=1;ch<=this.fbw;ch++)if(this.expStrategy[ch]![blk]!==EXP_REUSE){if(!block.channelInCpl[ch])bits+=6;bits+=2;}
   if(block.cplInUse){if(block.newCplLeak!==2)bits++;if(block.newCplLeak)bits+=3+3;}
  }
  this.frameBits=this.frameBitsFixed+bits;
 }
 private bitAllocMasking(){
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   for(let ch=block.cplInUse?0:1;ch<=this.channels;ch++){
    if(this.expStrategy[ch]![blk]===EXP_REUSE)continue;
    const exp=this.exp.subarray(this.cb(ch,blk),this.cb(ch,blk)+AC3_MAX_COEFS);
    const psd=this.psd.subarray(this.bc(blk,ch,256),this.bc(blk,ch,256)+256),bandPsd=this.bandPsd.subarray(this.bc(blk,ch,64),this.bc(blk,ch,64)+64),mask=this.mask.subarray(this.bc(blk,ch,64),this.bc(blk,ch,64)+64);
    calcPsd(exp,this.startFreq[ch]!,block.endFreq[ch]!,psd,bandPsd);
    calcMask(this.bitAlloc,bandPsd,this.startFreq[ch]!,block.endFreq[ch]!,fastGainTab[this.fastGainCode[ch]!]!,ch===this.lfeChannel,2,0,EMPTY,EMPTY,EMPTY,mask);
   }
  }
 }
 private resetBlockBap(){
  if(this.refBapBuffer===this.bapBuffer&&this.refBapSet)return;
  for(let ch=0;ch<=this.channels;ch++)for(let blk=0;blk<this.nb;blk++)this.refBap[ch]![blk]=this.cb(ch,this.expRefBlock[ch]![blk]!);
  this.refBapBuffer=this.bapBuffer;this.refBapSet=true;
 }
 private refBapView(ch:number,blk:number){const at=this.refBap[ch]![blk]!;return this.refBapBuffer!.subarray(at,at+AC3_MAX_COEFS);}
 private countMantissaBits():number{
  const cnt=Array.from({length:AC3_MAX_BLOCKS},()=>{const c=new Uint16Array(16);c[1]=2;c[2]=2;c[4]=1;return c;});
  const maxEnd=this.plan.bandwidthCode*3+73,buffer=this.refBapBuffer!;
  for(let ch=this.plan.cplEnabled?0:1;ch<=this.channels;ch++){
   const start=this.startFreq[ch]!;
   for(let blk=0;blk<this.nb;blk++){
    const block=this.blocks[blk]!;
    if(ch===CPL_CH&&!block.cplInUse)continue;
    const at=this.refBap[ch]![blk]!,c=cnt[blk]!;
    let len=Math.min(maxEnd,block.endFreq[ch]!)-start;
    while(len-->0)c[buffer[at+start+len]!]!++;
   }
  }
  let bits=0;
  for(let blk=0;blk<this.nb;blk++){
   const c=cnt[blk]!;
   bits+=Math.trunc(c[1]!/3)*5;
   bits+=(Math.trunc(c[2]!/3)+(c[4]!>>1))*7;
   bits+=c[3]!*3;
   for(let bap=5;bap<16;bap++)bits+=c[bap]!*BAP_BITS[bap]!;
  }
  return bits;
 }
 private bitAllocation(snrOffset:number):number{
  const offset=(snrOffset-240)*4;
  this.resetBlockBap();
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!;
   for(let ch=block.cplInUse?0:1;ch<=this.channels;ch++){
    if(this.expStrategy[ch]![blk]===EXP_REUSE)continue;
    const mask=this.mask.subarray(this.bc(blk,ch,64),this.bc(blk,ch,64)+64),psd=this.psd.subarray(this.bc(blk,ch,256),this.bc(blk,ch,256)+256);
    calcBap(mask,psd,this.startFreq[ch]!,block.endFreq[ch]!,offset,this.bitAlloc.floor,this.refBapView(ch,blk),bapTab);
   }
  }
  return this.countMantissaBits();
 }
 private cbrBitAllocation():number{
  const bitsLeft=8*this.frameSize-(this.frameBits+this.exponentBits);
  if(bitsLeft<0)return -1;
  let snrOffset=this.coarseSnrOffset<<4;
  if((snrOffset|this.fineSnrOffset[1]!)===1023){if(this.bitAllocation(1023)<=bitsLeft)return 0;}
  while(snrOffset>=0&&this.bitAllocation(snrOffset)>bitsLeft)snrOffset-=64;
  if(snrOffset<0)return -1;
  const swap=()=>{const t=this.bapBuffer;this.bapBuffer=this.bap1Buffer;this.bap1Buffer=t;};
  swap();
  for(let incr=64;incr>0;incr>>=2){
   while(snrOffset+incr<=1023&&this.bitAllocation(snrOffset+incr)<=bitsLeft){snrOffset+=incr;swap();}
  }
  swap();
  this.resetBlockBap();
  this.coarseSnrOffset=snrOffset>>4;
  for(let ch=this.cplOn?0:1;ch<=this.channels;ch++)this.fineSnrOffset[ch]=snrOffset&0xf;
  return 0;
 }
 private quantizeMantissas(){
  for(let blk=0;blk<this.nb;blk++){
   const block=this.blocks[blk]!,m={p1:0,p2:0,p4:0,c1:0,c2:0,c4:0};
   let gotCpl=!block.cplInUse,ch0=0;
   for(let ch=1;ch<=this.channels;ch++){
    if(!gotCpl&&ch>1&&block.channelInCpl[ch-1]){ch0=ch-1;ch=CPL_CH;gotCpl=true;}
    this.quantizeBlkCh(m,this.cb(ch,blk),this.cb(ch,this.expRefBlock[ch]![blk]!),this.refBap[ch]![blk]!,this.bc(blk,ch,256),this.startFreq[ch]!,block.endFreq[ch]!);
    if(ch===CPL_CH)ch=ch0;
   }
  }
 }
 private quantizeBlkCh(m:{p1:number;p2:number;p4:number;c1:number;c2:number;c4:number},coef:number,exp:number,bap:number,qmant:number,start:number,end:number){
  const c=this.fixedCoef,e=this.exp,b=this.refBapBuffer!,q=this.qmant;
  const sym=(v:number,x:number,levels:number)=>(((levels*v)>>(24-x))+levels)>>1;
  const asym=(v:number,x:number,qbits:number)=>{v=(((v*(1<<x))>>(24-qbits))+1)>>1;const lim=1<<(qbits-1);return v>=lim?lim-1:v;};
  for(let i=start;i<end;i++){
   const cv=c[coef+i]!,ev=e[exp+i]!;let v=b[bap+i]!;
   switch(v){
    case 0:break;
    case 1:
     v=sym(cv,ev,3);
     if(m.c1===0){m.p1=qmant+i;v=9*v;m.c1=1;}else if(m.c1===1){q[m.p1]=q[m.p1]!+3*v;m.c1=2;v=128;}else{q[m.p1]=q[m.p1]!+v;m.c1=0;v=128;}
     break;
    case 2:
     v=sym(cv,ev,5);
     if(m.c2===0){m.p2=qmant+i;v=25*v;m.c2=1;}else if(m.c2===1){q[m.p2]=q[m.p2]!+5*v;m.c2=2;v=128;}else{q[m.p2]=q[m.p2]!+v;m.c2=0;v=128;}
     break;
    case 3:v=sym(cv,ev,7);break;
    case 4:
     v=sym(cv,ev,11);
     if(m.c4===0){m.p4=qmant+i;v=11*v;m.c4=1;}else{q[m.p4]=q[m.p4]!+v;m.c4=0;v=128;}
     break;
    case 5:v=sym(cv,ev,15);break;
    case 14:v=asym(cv,ev,14);break;
    case 15:v=asym(cv,ev,16);break;
    default:v=asym(cv,ev,v-1);break;
   }
   q[qmant+i]=v;
  }
 }
 private outputFrame():Uint8Array{
  const pb=new BitWriter(this.frameSize),plan=this.plan;
  if(this.eac3){
   this.outputEac3FrameHeader(pb);
   for(let blk=0;blk<this.nb;blk++)this.outputAudioBlock(pb,blk);
   return this.outputFrameEnd(pb);
  }
  // ac3_output_frame_header
  pb.put(16,0x0b77);pb.put(16,0);
  pb.put(2,plan.srCode);pb.put(6,plan.frameSizeCode+(this.frameSize-plan.frameSizeMin)/2);
  pb.put(5,8);pb.put(3,0);pb.put(3,plan.channelMode);
  if((plan.channelMode&1)&&plan.channelMode!==AC3_CHMODE_MONO)pb.put(2,plan.centerMixLevel);
  if(plan.channelMode&4)pb.put(2,plan.surroundMixLevel);
  if(plan.channelMode===AC3_CHMODE_STEREO)pb.put(2,plan.dolbySurroundMode);
  pb.put(1,plan.lfeOn?1:0);
  pb.put(5,-plan.dialogueLevel);
  pb.put(1,0);pb.put(1,0);pb.put(1,0);
  pb.put(1,AC3ENC_OPT_OFF);pb.put(1,AC3ENC_OPT_ON);
  pb.put(1,0);pb.put(1,0);
  pb.put(1,0);
  for(let blk=0;blk<this.nb;blk++)this.outputAudioBlock(pb,blk);
  return this.outputFrameEnd(pb);
 }
 /** eac3_output_frame_header (no mixing metadata; the info metadata of dsur_mode on stereo). */
 private outputEac3FrameHeader(pb:BitWriter){
  const plan=this.plan,nb=this.nb,mode=plan.channelMode;
  pb.put(16,0x0b77);
  pb.put(2,0);pb.put(3,0);pb.put(11,this.frameSize/2-1);
  pb.put(2,plan.srCode);pb.put(2,plan.numBlksCode);pb.put(3,mode);pb.put(1,plan.lfeOn?1:0);
  pb.put(5,plan.bitstreamId);pb.put(5,-plan.dialogueLevel);pb.put(1,0);
  pb.put(1,0);
  pb.put(1,plan.eac3InfoMetadata?1:0);
  if(plan.eac3InfoMetadata){
   // bitstream_mode 0 (main), copyright off, original on; dheadphone and dsurex not indicated; no production info.
   pb.put(3,0);pb.put(1,AC3ENC_OPT_OFF);pb.put(1,AC3ENC_OPT_ON);
   if(mode===AC3_CHMODE_STEREO){pb.put(2,plan.dolbySurroundMode);pb.put(2,AC3ENC_OPT_NOT_INDICATED);}
   if(mode>=AC3_CHMODE_2F2R)pb.put(2,AC3ENC_OPT_NOT_INDICATED);
   pb.put(1,0);
   pb.put(1,0);
  }
  if(nb!==6)pb.put(1,this.frameNum%6===0?1:0);
  pb.put(1,0);
  if(nb===6){pb.put(1,this.useFrameExpStrategy?0:1);pb.put(1,0);}
  pb.put(2,0);pb.put(1,0);pb.put(1,0);pb.put(1,0);pb.put(1,0);pb.put(1,0);pb.put(1,0);pb.put(1,0);pb.put(1,0);
  if(mode>AC3_CHMODE_MONO){
   pb.put(1,this.blocks[0]!.cplInUse?1:0);
   for(let blk=1;blk<nb;blk++){const block=this.blocks[blk]!;pb.put(1,block.newCplStrategy?1:0);if(block.newCplStrategy)pb.put(1,block.cplInUse?1:0);}
  }
  if(this.useFrameExpStrategy){for(let ch=this.cplOn?0:1;ch<=this.fbw;ch++)pb.put(5,this.frameExpStrategy[ch]!);}
  else for(let blk=0;blk<nb;blk++)for(let ch=this.blocks[blk]!.cplInUse?0:1;ch<=this.fbw;ch++)pb.put(2,this.expStrategy[ch]![blk]!);
  if(plan.lfeOn)for(let blk=0;blk<nb;blk++)pb.put(1,this.expStrategy[this.lfeChannel]![blk]!);
  if(nb!==6)pb.put(1,0);
  else for(let ch=1;ch<=this.fbw;ch++)pb.put(5,this.useFrameExpStrategy?this.frameExpStrategy[ch]!:0);
  pb.put(6,this.coarseSnrOffset);pb.put(4,this.fineSnrOffset[1]!);
  if(nb>1)pb.put(1,0);
 }
 private outputAudioBlock(pb:BitWriter,blk:number){
  const block=this.blocks[blk]!,plan=this.plan,fbw=this.fbw,eac3=this.eac3;
  if(!eac3){for(let ch=0;ch<fbw;ch++)pb.put(1,0);for(let ch=0;ch<fbw;ch++)pb.put(1,1);}
  pb.put(1,0);
  if(eac3)pb.put(1,0);
  if(!eac3)pb.put(1,block.newCplStrategy?1:0);
  if(block.newCplStrategy){
   if(!eac3)pb.put(1,block.cplInUse?1:0);
   if(block.cplInUse){
    if(eac3)pb.put(1,0);
    if(!eac3||plan.channelMode!==AC3_CHMODE_STEREO)for(let ch=1;ch<=fbw;ch++)pb.put(1,block.channelInCpl[ch]!);
    if(plan.channelMode===AC3_CHMODE_STEREO)pb.put(1,0);
    const startSub=Math.trunc((this.startFreq[CPL_CH]!-37)/12),endSub=Math.trunc((this.cplEndFreq-37)/12);
    pb.put(4,startSub);pb.put(4,endSub-3);
    if(eac3)pb.put(1,0);
    else for(let bnd=startSub+1;bnd<endSub;bnd++)pb.put(1,defaultCplBandStruct[bnd]!);
   }
  }
  if(block.cplInUse){
   for(let ch=1;ch<=fbw;ch++){
    if(!block.channelInCpl[ch])continue;
    if(!eac3||block.newCplCoords[ch]!==2)pb.put(1,block.newCplCoords[ch]!);
    if(block.newCplCoords[ch]){
     pb.put(2,block.cplMasterExp[ch]!);
     const e=this.bc(blk,ch,16);
     for(let bnd=0;bnd<this.numCplBands;bnd++){pb.put(4,this.cplCoordExp[e+bnd]!);pb.put(4,this.cplCoordMant[e+bnd]!);}
    }
   }
  }
  if(plan.channelMode===AC3_CHMODE_STEREO){
   if(!eac3||blk>0)pb.put(1,block.newRematrixingStrategy?1:0);
   if(block.newRematrixingStrategy)for(let bnd=0;bnd<block.numRematrixingBands;bnd++)pb.put(1,block.rematrixingFlags[bnd]!);
  }
  if(!eac3){
   for(let ch=block.cplInUse?0:1;ch<=fbw;ch++)pb.put(2,this.expStrategy[ch]![blk]!);
   if(plan.lfeOn)pb.put(1,this.expStrategy[this.lfeChannel]![blk]!);
  }
  for(let ch=1;ch<=fbw;ch++)if(this.expStrategy[ch]![blk]!==EXP_REUSE&&!block.channelInCpl[ch])pb.put(6,plan.bandwidthCode);
  for(let ch=block.cplInUse?0:1;ch<=this.channels;ch++){
   const cpl=ch===CPL_CH?1:0,strategy=this.expStrategy[ch]![blk]!;
   if(strategy===EXP_REUSE)continue;
   const g=this.bc(blk,ch,128);
   pb.put(4,this.groupedExp[g]!>>cpl);
   const nbGroups=EXPONENT_GROUP_TAB[cpl]![strategy-1]![block.endFreq[ch]!-this.startFreq[ch]!]!;
   for(let i=1;i<=nbGroups;i++)pb.put(7,this.groupedExp[g+i]!);
   if(ch!==this.lfeChannel&&!cpl)pb.put(2,0);
  }
  if(!eac3){
   const baie=blk===0;
   pb.put(1,baie?1:0);
   if(baie){pb.put(2,2);pb.put(2,1);pb.put(2,1);pb.put(2,3);pb.put(3,7);}
   pb.put(1,block.newSnrOffsets?1:0);
   if(block.newSnrOffsets){
    pb.put(6,this.coarseSnrOffset);
    for(let ch=block.cplInUse?0:1;ch<=this.channels;ch++){pb.put(4,this.fineSnrOffset[ch]!);pb.put(3,this.fastGainCode[ch]!);}
   }
  }else pb.put(1,0);
  if(block.cplInUse){
   if(!eac3||block.newCplLeak!==2)pb.put(1,block.newCplLeak?1:0);
   if(block.newCplLeak){pb.put(3,this.bitAlloc.cplFastLeak);pb.put(3,this.bitAlloc.cplSlowLeak);}
  }
  if(!eac3){pb.put(1,0);pb.put(1,0);}
  let gotCpl=!block.cplInUse,ch0=0;
  const bap=this.refBapBuffer!,q=this.qmant;
  for(let ch=1;ch<=this.channels;ch++){
   if(!gotCpl&&ch>1&&block.channelInCpl[ch-1]){ch0=ch-1;ch=CPL_CH;gotCpl=true;}
   const qb=this.bc(blk,ch,256),bb=this.refBap[ch]![blk]!;
   for(let i=this.startFreq[ch]!;i<block.endFreq[ch]!;i++){
    const v=q[qb+i]!,b=bap[bb+i]!;
    switch(b){
     case 0:break;
     case 1:if(v!==128)pb.put(5,v);break;
     case 2:if(v!==128)pb.put(7,v);break;
     case 3:pb.putS(3,v);break;
     case 4:if(v!==128)pb.put(7,v);break;
     case 14:pb.putS(14,v);break;
     case 15:pb.putS(16,v);break;
     default:pb.putS(b-1,v);break;
    }
   }
   if(ch===CPL_CH)ch=ch0;
  }
 }
 private outputFrameEnd(pb:BitWriter):Uint8Array{
  const frameSize=this.frameSize,fs58=((frameSize>>2)+(frameSize>>4))<<1;
  pb.flush();
  const frame=pb.buf;
  if(this.eac3){
   let crc2=crc16Ansi(frame,2,frameSize-2);
   if(crc2===0x0b77){frame[frameSize-3]=frame[frameSize-3]!^1;crc2^=0x8005;}
   frame[frameSize-2]=crc2>>8;frame[frameSize-1]=crc2&0xff;
   return frame;
  }
  let crc1=crc16Ansi(frame,4,fs58);
  crc1=mulPoly(this.crcInv[frameSize>this.plan.frameSizeMin?1:0],crc1,CRC16_POLY);
  frame[2]=(crc1>>8)&0xff;frame[3]=crc1&0xff;
  let crc2=crc16Ansi(frame,fs58,frameSize-2);
  if(crc2===0x0b77){frame[frameSize-3]=frame[frameSize-3]!^1;crc2^=0x8005;}
  frame[frameSize-2]=crc2>>8;frame[frameSize-1]=crc2&0xff;
  return frame;
 }
}
const EMPTY=new Uint8Array(0);
/** calc_cpl_coord (ac3enc_float.c): 0.125 * sqrtf(energy_ch / energy_cpl), capped at COEF_MAX. */
function calcCplCoordFloat(energyCh:number,energyCpl:number):number{
 let coord=F(0.125);
 if(energyCpl>0)coord=F(coord*F(Math.sqrt(F(energyCh/energyCpl))));
 // FFMIN(coord, COEF_MAX) compares in double; COEF_MAX is exact in binary32.
 return coord>16777215/16777216?F(16777215/16777216):coord;
}
/** calc_cpl_coord (ac3enc_fixed.c). */
function calcCplCoordFixed(energyCh:bigint,energyCpl:bigint):number{
 if(energyCpl<=16777215n)return 1048576;
 const c=energyCh/(energyCpl>>24n),coord64=BigInt.asUintN(64,c);
 let coord32=Number(coord64<1073741824n?coord64:1073741824n);
 coord32=ffSqrt(coord32)<<9;
 return Math.min(coord32,16777215);
}
