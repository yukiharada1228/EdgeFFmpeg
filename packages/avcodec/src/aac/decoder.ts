// SPDX-License-Identifier: LGPL-2.1-or-later
// AAC-LC float decoder after the pinned FFmpeg 9.0.2 libavcodec/aac/aacdec.c (output configuration, channel element
// mapping, PCE, ics_info, section, scalefactor, pulse, TNS, M/S and element parsing, ADTS header, frame loop),
// aacdec_proc_template.c (decode_spectrum_and_dequant with PNS), aacdec_dsp_template.c (dequant_scalefactors, M/S,
// intensity stereo, TNS, imdct_and_windowing), aacdec_float.c (VMUL2/VMUL4/VMUL2S/VMUL4S), aacdec_tab.c (channel
// layout and channel map tables), libavcodec/adts_header.c and libavcodec/lpc_functions.h (compute_lpc_coefs).
// The float arithmetic follows the darwin-arm64 reference objects (aacdec_float.o: FMADD in compute_lpc_coefs and
// FMSUB in the TNS all-pole filter). See ../../NOTICE-AAC.
import {BitReader} from '../mp3/bits.js';
import {AOT_AAC_LC,AOT_SBR,mpeg4audioGetConfigGb,mpeg4audioSampleRates,mpeg4audioChannels,Mpeg4AudioConfigError} from './mpeg4audio.js';
import {fma32} from '@edge-ffmpeg/swresample';
import {codebookVectorIdx,codebookVectorVals,numSwb1024,numSwb128,scalefactorBits,scalefactorCode,spectralBits,spectralCodes,swbOffset1024,swbOffset128,tnsMaxBands1024,tnsMaxBands128,tnsTmp2Map} from './tables.js';
import {cbrtTab,kbdLong1024,kbdShort128,pow2sfTab,sine1024,sine128} from './windows.js';
import {InverseMdct,butterfliesFloat,scalarproductFloat,vectorFmulScalar,vectorFmulWindow} from './dsp.js';

/** Decoding failure. `unsupported` marks streams outside the ported AAC-LC subset; `invalid-data` a negative
 * return of the reference decoder (Native logs it and drops the packet; this decoder has no concealment). */
export class AacError extends Error {
 constructor(readonly code:'invalid-data'|'unsupported',message:string){super(message);this.name='AacError';}
}
const invalid=(message:string):never=>{throw new AacError('invalid-data',message);};
const unsupported=(message:string):never=>{throw new AacError('unsupported',message);};

const TYPE_SCE=0,TYPE_CPE=1,TYPE_CCE=2,TYPE_LFE=3,TYPE_DSE=4,TYPE_PCE=5,TYPE_FIL=6,TYPE_END=7;
const AAC_CHANNEL_OFF=0,AAC_CHANNEL_FRONT=1,AAC_CHANNEL_SIDE=2,AAC_CHANNEL_BACK=3,AAC_CHANNEL_LFE=4,AAC_CHANNEL_CC=5;
const OC_NONE=0,OC_TRIAL_PCE=1,OC_TRIAL_FRAME=2,OC_GLOBAL_HDR=3,OC_LOCKED=4;
const ONLY_LONG_SEQUENCE=0,LONG_START_SEQUENCE=1,EIGHT_SHORT_SEQUENCE=2,LONG_STOP_SEQUENCE=3;
const ZERO_BT=0,NOISE_BT=13,INTENSITY_BT2=14,INTENSITY_BT=15;
const EXT_FILL=0,EXT_DYNAMIC_RANGE=11,EXT_SBR_DATA=13,EXT_SBR_DATA_CRC=14;
const MAX_ELEM_ID=16,MAX_CHANNELS=64,POW_SF2_ZERO=200,SCALE_DIFF_ZERO=60,NOISE_PRE=256,NOISE_PRE_BITS=9,NOISE_OFFSET=90;

/** enum AVChannel values of ff_aac_channel_map (AV_CHAN_NONE -1, AV_CHAN_UNUSED 0x200). */
const NONE=-1,UNUSED=0x200;
const CHANNEL_MAP:readonly (readonly (readonly number[])[])[]=[
 [[2,6,7,0,1,NONE],[UNUSED,9,10,NONE,NONE,NONE],[UNUSED,9,10,4,5,8],[3,35,NONE,NONE,NONE,NONE]],
 [[13,NONE,NONE,12,14,NONE],[UNUSED,36,37,NONE,NONE,11],[UNUSED,NONE,NONE,15,17,16],[NONE,NONE,NONE,NONE,NONE,NONE]],
 [[38,NONE,NONE,39,40,NONE],[NONE,NONE,NONE,NONE,NONE,NONE],[NONE,NONE,NONE,NONE,NONE,NONE],[NONE,NONE,NONE,NONE,NONE,NONE]],
];
/** ff_tags_per_config. */
const TAGS_PER_CONFIG=[0,1,1,2,3,3,4,5,0,0,0,5,5,16,5,0];
type Tag=[number,number,number];
/** ff_aac_channel_layout_map for the indexed configurations 1..7, 11 and 12 (the ones this port accepts). */
const CHANNEL_LAYOUT_MAP:Readonly<Record<number,readonly Tag[]>>={
 1:[[TYPE_SCE,0,AAC_CHANNEL_FRONT]],
 2:[[TYPE_CPE,0,AAC_CHANNEL_FRONT]],
 3:[[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,0,AAC_CHANNEL_FRONT]],
 4:[[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,0,AAC_CHANNEL_FRONT],[TYPE_SCE,1,AAC_CHANNEL_BACK]],
 5:[[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,1,AAC_CHANNEL_BACK]],
 6:[[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,1,AAC_CHANNEL_BACK],[TYPE_LFE,0,AAC_CHANNEL_LFE]],
 7:[[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,1,AAC_CHANNEL_FRONT],[TYPE_CPE,2,AAC_CHANNEL_BACK],[TYPE_LFE,0,AAC_CHANNEL_LFE]],
 11:[[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,1,AAC_CHANNEL_BACK],[TYPE_SCE,1,AAC_CHANNEL_BACK],[TYPE_LFE,0,AAC_CHANNEL_LFE]],
 12:[[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,0,AAC_CHANNEL_FRONT],[TYPE_CPE,1,AAC_CHANNEL_BACK],[TYPE_CPE,2,AAC_CHANNEL_BACK],[TYPE_LFE,0,AAC_CHANNEL_LFE]],
};
/** AV_CH_LAYOUT_22POINT2 (its reordering branch is not ported). */
const LAYOUT_22POINT2=0x3f00fff7ffn;

/** A Huffman code book as a binary tree: children in pairs, negative leaves hold -1 - symbol. */
class CodeBook {
 readonly tree:Int32Array;
 constructor(codes:ArrayLike<number>,bits:ArrayLike<number>,symbols:ArrayLike<number>|null){
  const tree=new Int32Array(codes.length*4+4);let used=2;
  for(let s=0;s<codes.length;s++){
   const len=bits[s]!,code=codes[s]!;let node=0;
   for(let bit=len-1;bit>=0;bit--){
    const slot=node+(Math.floor(code/2**bit)&1);
    if(bit===0){tree[slot]=-1-(symbols?symbols[s]!:s);}
    else{if(tree[slot]===0){tree[slot]=used;used+=2;}node=tree[slot]!;}
   }
  }
  this.tree=tree;
 }
}
let books:{spectral:CodeBook[];scalefactor:CodeBook}|undefined;
/** init_base_tables: ff_vlc_spectral (symbols ff_aac_codebook_vector_idx) and ff_vlc_scalefactors. */
function codeBooks(){books??={spectral:spectralCodes.map((codes,i)=>new CodeBook(codes,spectralBits[i]!,codebookVectorIdx[i]!)),scalefactor:new CodeBook(scalefactorCode,scalefactorBits,null)};return books;}

/** GetBitContext with the safe reader plus GET_VLC and the 32-bit cache view the spectral reader uses. */
class Bits extends BitReader {
 /** UPDATE_CACHE/GET_CACHE: AV_RB32 at index>>3 shifted left by index&7 (the low bits read as zero). */
 cache():number{
  const index=this.index,at=this.offset+(index>>>3),d=this.data,b=(k:number)=>at+k<d.length&&at+k>=0?d[at+k]!:0;
  return (((b(0)<<24)|(b(1)<<16)|(b(2)<<8)|b(3))<<(index&7))>>>0;
 }
 showBits(n:number):number{return Math.floor(this.cache()/2**(32-n));}
 vlc(book:CodeBook):number{
  const tree=book.tree;let node=0,length=0;const start=this.index;
  for(;;){
   const at=start+length,byte=this.offset+(at>>>3),bit=byte<this.data.length?(this.data[byte]!>>(7-(at&7)))&1:0,next=tree[node+bit]!;length++;
   if(next<0){this.skipBits(length);return -1-next;}
   if(next===0||length>32)return invalid('Invalid AAC Huffman code');
   node=next;
  }
 }
 getBitsLong(n:number):number{return n>25?this.getBits(16)*2**(n-16)+this.getBits(n-16):this.getBits(n);}
}

interface Ics {
 maxSfb:number;windowSequence:[number,number];useKbWindow:[number,number];numWindowGroups:number;groupLen:Uint8Array;
 swbOffset:Uint16Array;numSwb:number;numWindows:number;tnsMaxBands:number;predictorPresent:number;prevNumWindowGroups:number;
}
const newIcs=():Ics=>({maxSfb:0,windowSequence:[0,0],useKbWindow:[0,0],numWindowGroups:0,groupLen:new Uint8Array(8),swbOffset:swbOffset1024[0]!,numSwb:0,numWindows:0,tnsMaxBands:0,predictorPresent:0,prevNumWindowGroups:0});
const copyIcs=(from:Ics):Ics=>({...from,windowSequence:[...from.windowSequence],useKbWindow:[...from.useKbWindow],groupLen:from.groupLen.slice()});
interface Tns {present:number;nFilt:Uint8Array;length:Uint8Array;order:Uint8Array;direction:Uint8Array;coef:Float32Array}
class Sce {
 ics=newIcs();
 readonly tns:Tns={present:0,nFilt:new Uint8Array(8),length:new Uint8Array(32),order:new Uint8Array(32),direction:new Uint8Array(32),coef:new Float32Array(8*4*20)};
 readonly bandType=new Uint8Array(128);readonly sfo=new Int32Array(128);readonly sf=new Float32Array(128);
 readonly coeffs=new Float32Array(1024);readonly saved=new Float32Array(1536);readonly output=new Float32Array(1024);
}
class ChannelElement {
 present=0;maxSfbSte=0;readonly msMask=new Uint8Array(128);readonly ch:[Sce,Sce]=[new Sce(),new Sce()];
}
interface M4ac {objectType:number;samplingIndex:number;sampleRate:number;chanConfig:number;sbr:number;ps:number;frameLengthShort:number;extSampleRate:number}
interface OutputConfiguration {m4ac:M4ac;layoutMap:Tag[];layoutMapTags:number;layout:bigint;channels:number;status:number}
const newOc=():OutputConfiguration=>({m4ac:{objectType:0,samplingIndex:0,sampleRate:0,chanConfig:0,sbr:0,ps:0,frameLengthShort:0,extSampleRate:0},layoutMap:[],layoutMapTags:0,layout:0n,channels:0,status:OC_NONE});
const copyOc=(from:OutputConfiguration):OutputConfiguration=>({...from,m4ac:{...from.m4ac},layoutMap:from.layoutMap.map(tag=>[...tag] as Tag)});

/** A decoded AVFrame: planar float samples in the output channel order. */
export interface AacDecodedFrame {
 readonly samples:number;readonly sampleRate:number;readonly channels:number;
 /** Native channel mask of the output layout (AV_CHANNEL_ORDER_NATIVE), or 0 with an unspecified order. */
 readonly channelMask:bigint;readonly planes:readonly Float32Array[];
}
export interface AacDecoderOptions {
 /** AVCodecContext.extradata (the AudioSpecificConfig), or null for ADTS packets. */
 readonly extradata:Uint8Array|null;
 /** AVCodecContext.sample_rate and channel count from the demuxer (used without extradata). */
 readonly sampleRate:number;readonly channels:number;
}
/** AVCodecContext state the decoder writes. */
interface Avctx {sampleRate:number;channels:number;layout:bigint;frameSize:number;profile:number}

/** lcg_random */
const lcgRandom=(previous:number):number=>(Math.imul(previous,1664525)+1013904223)|0;

/**
 * The aac (float) decoder on the AAC-LC subset: AOT 2 with 1024-sample frames, channel configurations 1..7 or a PCE,
 * SCE/CPE/LFE/DSE/PCE/FIL elements, M/S, intensity stereo, PNS, TNS, pulses, all window sequences and both window
 * shapes, producing fltp. SBR/PS (explicit, or the implicit SBR the first frame would enable), CCE, 960-sample frames,
 * other object types, 22.2 layouts and trailing data after the END element are refused.
 */
export class AacDecoder {
 private readonly oc:[OutputConfiguration,OutputConfiguration]=[newOc(),newOc()];
 private readonly che:(ChannelElement|null)[][]=[...Array(4)].map(()=>new Array<ChannelElement|null>(MAX_ELEM_ID).fill(null));
 private readonly tagCheMap:(ChannelElement|null)[][]=[...Array(4)].map(()=>new Array<ChannelElement|null>(MAX_ELEM_ID).fill(null));
 private outputElement:(Sce|null)[]=[];
 private tagsMapped=0;private randomState=0x1f2e3d4c;private warnedGainControl=false;private frameReady=false;
 private readonly avctx:Avctx;
 private readonly mdct1024=new InverseMdct(1024,(1/1024)/32768);private readonly mdct128=new InverseMdct(128,(1/128)/32768);
 private readonly buf=new Float32Array(1024);private readonly temp=new Float32Array(128);
 /** Messages Native logs as warnings or errors while decoding (duplicates collapsed). */
 readonly diagnostics:string[]=[];

 constructor(options:AacDecoderOptions){
  codeBooks();
  this.avctx={sampleRate:options.sampleRate,channels:options.channels,layout:0n,frameSize:0,profile:-99};
  if(options.sampleRate>96000)invalid('AAC sample rate above 96000');
  const oc=this.oc[1];oc.m4ac.sampleRate=options.sampleRate;
  if(options.extradata&&options.extradata.length>0){
   this.decodeAudioSpecificConfig(options.extradata);
  }else{
   const sr=sampleRateIndex(options.sampleRate);
   oc.m4ac.samplingIndex=sr;oc.m4ac.sbr=-1;oc.m4ac.ps=-1;
   let i=mpeg4audioChannels.indexOf(options.channels);
   if(i<0)i=0;
   oc.m4ac.chanConfig=i;
   if(i){
        const tags=this.defaultChannelConfig(i);
    this.outputConfigure(tags,OC_GLOBAL_HDR,false);
   }
  }
  if(this.avctx.channels>MAX_CHANNELS)invalid('Too many channels');
 }
 /** AVCodecContext.sample_rate as the decoder leaves it. */
 get sampleRate():number{return this.avctx.sampleRate;}
 /** AVCodecContext.ch_layout: channel count and native mask (0 when unspecified). */
 get channels():number{return this.avctx.channels;}
 get channelMask():bigint{return this.avctx.layout;}
 private log(message:string){if(!this.diagnostics.includes(message))this.diagnostics.push(message);}

 private decodeAudioSpecificConfig(data:Uint8Array){
  const gb=new Bits();gb.init(data,0,data.length*8);
  let parsed;
  try{parsed=mpeg4audioGetConfigGb(gb,true);}catch(error){if(error instanceof Mpeg4AudioConfigError)return invalid('Invalid AAC AudioSpecificConfig');throw error;}
  const c=parsed.config,m=this.oc[1].m4ac;
  if(c.samplingIndex>12)invalid(`invalid sampling rate index ${c.samplingIndex}`);
  // decode_audio_specific_config_gb: the copy reader advanced, the original skips to the specific config.
  const spec=new Bits();spec.init(data,0,data.length*8);spec.skipBitsLong(parsed.specificConfigBits);
  if(c.objectType!==AOT_AAC_LC)unsupported(`AAC audio object type ${c.objectType} is not implemented (AAC-LC only)`);
  if(c.sbr===1||c.extObjectType===AOT_SBR&&c.sbr===1)unsupported('HE-AAC (SBR) is not implemented');
  if(c.ps===1)unsupported('HE-AACv2 (parametric stereo) is not implemented');
  Object.assign(m,{objectType:c.objectType,samplingIndex:c.samplingIndex,sampleRate:c.sampleRate,chanConfig:c.chanConfig,sbr:c.sbr,ps:c.ps,frameLengthShort:0,extSampleRate:c.extSampleRate});
  this.decodeGaSpecificConfig(spec,0,c.chanConfig);
 }
 private decodeGaSpecificConfig(gb:Bits,alignment:number,channelConfig:number){
  const m=this.oc[1].m4ac;
  m.frameLengthShort=gb.getBits1();
  if(m.frameLengthShort)unsupported('960-sample AAC frames are not implemented');
  if(gb.getBits1())gb.skipBits(14);
  const extensionFlag=gb.getBits1();
  let tags:Tag[];
  if(channelConfig===0){gb.skipBits(4);tags=this.decodePce(gb,alignment);}
  else tags=this.defaultChannelConfig(channelConfig);
  if(countChannels(tags)>1)m.ps=0;else if(m.sbr===1&&m.ps===-1)m.ps=1;
  this.outputConfigure(tags,OC_GLOBAL_HDR,false);
  if(extensionFlag)gb.skipBits(1);
 }
 /** ff_aac_set_default_channel_config for 1..7; configuration 7 is the 7.1 layout Native assumes by default. */
 private defaultChannelConfig(config:number):Tag[]{
  if(config<1||config>7&&config<11||config>14)invalid(`invalid default channel configuration (${config})`);
  const layout=CHANNEL_LAYOUT_MAP[config];
  if(!layout)unsupported(`AAC channel configuration ${config} is not implemented`);
  const tags=layout!.map(tag=>[...tag] as Tag);
  if(config===7){tags[2]![2]=AAC_CHANNEL_BACK;this.log('Assuming an incorrectly encoded 7.1 channel layout instead of a spec-compliant 7.1(wide) layout');}
  return tags;
 }
 /** decode_pce: returns the layout tags. */
 private decodePce(gb:Bits,byteAlignRef:number):Tag[]{
  gb.skipBits(2);
  const samplingIndex=gb.getBits(4);
  if(this.oc[1].m4ac.samplingIndex!==samplingIndex)this.log('Sample rate index in program config element does not match the sample rate index configured by the container.');
  const front=gb.getBits(4),side=gb.getBits(4),back=gb.getBits(4),lfe=gb.getBits(2),assoc=gb.getBits(3),cc=gb.getBits(4);
  if(gb.getBits1())gb.skipBits(4);
  if(gb.getBits1())gb.skipBits(4);
  if(gb.getBits1())gb.skipBits(3);
  if(gb.left<5*(front+side+back+cc)+4*(lfe+assoc+cc))invalid('decode_pce: Input buffer exhausted before END element found');
  const map:Tag[]=[];
  const channels=(type:number,n:number)=>{for(let i=0;i<n;i++){let syn:number;if(type===AAC_CHANNEL_CC){gb.skipBits(1);syn=TYPE_CCE;}else if(type===AAC_CHANNEL_LFE)syn=TYPE_LFE;else syn=gb.getBits1();map.push([syn,gb.getBits(4),type]);}};
  channels(AAC_CHANNEL_FRONT,front);channels(AAC_CHANNEL_SIDE,side);channels(AAC_CHANNEL_BACK,back);channels(AAC_CHANNEL_LFE,lfe);
  gb.skipBitsLong(4*assoc);
  channels(AAC_CHANNEL_CC,cc);
  const n=(byteAlignRef-gb.count)&7;if(n)gb.skipBits(n);
  const commentLen=gb.getBits(8)*8;
  if(gb.left<commentLen)invalid('decode_pce: Input buffer exhausted before END element found');
  if(commentLen>=16+(front*2+side*2+back*2)&&gb.showBits(8)===0xac)unsupported('AAC PCE height extensions are not implemented');
  gb.skipBitsLong(commentLen);
  if(cc)unsupported('AAC coupling channel elements (CCE) are not implemented');
  return map;
 }

 // ---- output configuration ----
 private outputConfigure(layoutMap:Tag[],ocType:number,getNewFrame:boolean){
  // The configuration keeps an unsorted copy; sniff_channel_order reorders the caller's map in place.
  const oc=this.oc[1];
  if(oc.layoutMap!==layoutMap){oc.layoutMap=layoutMap.map(tag=>[...tag] as Tag);oc.layoutMapTags=layoutMap.length;}
  const map=layoutMap,tags=layoutMap.length;
  const idMap=[...Array(8)].map(()=>new Uint8Array(MAX_ELEM_ID)),typeCounts=new Uint8Array(8);
  for(let i=0;i<tags;i++){const [type,id]=map[i]!;idMap[type]![id]=typeCounts[type]!++;if(idMap[type]![id]!>=MAX_ELEM_ID)unsupported('Too large remapped id');}
  const layout=sniffChannelOrder(map,tags);
  let channels=0;const outputs:(Sce|null)[]=[];
  for(let i=0;i<tags;i++){
   const [type,id,position]=map[i]!,iid=idMap[type]![id]!;
   if(channels>=MAX_CHANNELS)invalid('Too many channels');
   if(position){
    if(type===TYPE_CCE)unsupported('AAC coupling channel elements (CCE) are not implemented');
    this.che[type]![iid]??=new ChannelElement();
    if(channels>=MAX_CHANNELS-(type===TYPE_CPE?1:0))invalid('Too many channels');
    outputs[channels++]=this.che[type]![iid]!.ch[0];
    if(type===TYPE_CPE)outputs[channels++]=this.che[type]![iid]!.ch[1];
   }else{
    const element=this.che[type]![iid];
    if(element)for(const row of this.tagCheMap)for(let j=0;j<MAX_ELEM_ID;j++)if(row[j]===element)row[j]=null;
    this.che[type]![iid]=null;outputs.length=0;
   }
   this.tagCheMap[type]![id]=this.che[type]![iid]!;
  }
  this.outputElement=outputs;
  if(layout===LAYOUT_22POINT2)unsupported('AAC 22.2 channel layouts are not implemented');
  oc.layout=layout;oc.channels=channels;
  this.avctx.layout=layout;this.avctx.channels=layout?popcount(layout):channels;
  oc.status=ocType;
  if(getNewFrame)this.frameConfigureElements();
 }
 private pushOutputConfiguration():boolean{
  let pushed=false;
  if(this.oc[1].status===OC_LOCKED||this.oc[0].status===OC_NONE){this.oc[0]=copyOc(this.oc[1]);pushed=true;}
  this.oc[1].status=OC_NONE;
  return pushed;
 }
 private popOutputConfiguration(){
  if(this.oc[1].status!==OC_LOCKED&&this.oc[0].status!==OC_NONE){
   this.oc[1]=copyOc(this.oc[0]);
   this.avctx.layout=this.oc[1].layout;this.avctx.channels=this.oc[1].layout?popcount(this.oc[1].layout):this.oc[1].channels;
   this.outputConfigure(this.oc[1].layoutMap,this.oc[1].status,false);
  }
 }
 private frameConfigureElements():boolean{
  this.frameReady=this.avctx.channels>0;
  return this.frameReady;
 }
 /** ff_aac_get_che */
 private getChe(type:number,elemId:number):ChannelElement|null{
  const m=this.oc[1].m4ac;
  if(!m.chanConfig)return this.tagCheMap[type]![elemId]!;
  if(!this.tagsMapped&&type===TYPE_CPE&&m.chanConfig===1){
   this.pushOutputConfiguration();this.log('mono with CPE');
   this.outputConfigure(this.defaultChannelConfig(2),OC_TRIAL_FRAME,true);
   m.chanConfig=2;m.ps=0;
  }
  if(!this.tagsMapped&&type===TYPE_SCE&&m.chanConfig===2){
   this.pushOutputConfiguration();this.log('stereo with SCE');
   this.outputConfigure([[TYPE_SCE,0,AAC_CHANNEL_FRONT],[TYPE_SCE,1,AAC_CHANNEL_FRONT]],OC_TRIAL_FRAME,true);
   if(m.sbr)m.ps=-1;
  }
  const map=(t:number,e:number,target:ChannelElement|null)=>{this.tagsMapped++;this.tagCheMap[t]![e]=target;return target;};
  const config=this.oc[1].m4ac.chanConfig,mapped=this.tagsMapped,che=this.che;
  // The switch of ff_aac_get_che with its fallthroughs, for the configurations 1..7.
  if((config===7||config===12)&&mapped===3&&type===TYPE_CPE)return map(TYPE_CPE,elemId,che[TYPE_CPE]![2]!);
  if((config===7||config===11||config===12)&&mapped===3&&type===TYPE_SCE)return map(TYPE_SCE,elemId,che[TYPE_SCE]![1]!);
  if(config>=6&&mapped===TAGS_PER_CONFIG[config]!-1&&(type===TYPE_LFE||type===TYPE_SCE)){
   if(type!==TYPE_LFE||elemId!==0)this.log(`This stream seems to incorrectly report its last channel as ${type===TYPE_SCE?'SCE':'LFE'}[${elemId}], mapping to LFE[0]`);
   return map(type,elemId,che[TYPE_LFE]![0]!);
  }
  if(config>=5&&mapped===2&&type===TYPE_CPE)return map(TYPE_CPE,elemId,che[TYPE_CPE]![1]!);
  if(config>=4){
   if(mapped===TAGS_PER_CONFIG[config]!-1&&(type===TYPE_LFE||type===TYPE_SCE)){
    if(type!==TYPE_SCE||elemId!==1)this.log(`This stream seems to incorrectly report its last channel as ${type===TYPE_SCE?'SCE':'LFE'}[${elemId}], mapping to SCE[1]`);
    return map(type,elemId,che[TYPE_SCE]![1]!);
   }
   if(mapped===2&&config===4&&type===TYPE_SCE)return map(TYPE_SCE,elemId,che[TYPE_SCE]![1]!);
  }
  if(config>=2){
   if(mapped===(config!==2?1:0)&&type===TYPE_CPE)return map(TYPE_CPE,elemId,che[TYPE_CPE]![0]!);
   if(mapped===1&&config===2&&type===TYPE_SCE)return map(TYPE_SCE,elemId,che[TYPE_SCE]![1]!);
  }
  if(!mapped&&type===TYPE_SCE)return map(TYPE_SCE,elemId,che[TYPE_SCE]![0]!);
  return null;
 }

 // ---- syntax elements ----
 private decodeIcsInfo(ics:Ics,gb:Bits){
  const m=this.oc[1].m4ac,si=m.samplingIndex;
  if(gb.getBits1())this.log('Reserved bit set.');
  ics.windowSequence[1]=ics.windowSequence[0];ics.windowSequence[0]=gb.getBits(2);
  ics.useKbWindow[1]=ics.useKbWindow[0];ics.useKbWindow[0]=gb.getBits1();
  ics.prevNumWindowGroups=Math.max(ics.numWindowGroups,1);
  ics.numWindowGroups=1;ics.groupLen[0]=1;
  if(ics.windowSequence[0]===EIGHT_SHORT_SEQUENCE){
   ics.maxSfb=gb.getBits(4);
   for(let i=0;i<7;i++){if(gb.getBits1())ics.groupLen[ics.numWindowGroups-1]!++;else{ics.numWindowGroups++;ics.groupLen[ics.numWindowGroups-1]=1;}}
   ics.numWindows=8;ics.swbOffset=swbOffset128[si]!;ics.numSwb=numSwb128[si]!;ics.tnsMaxBands=tnsMaxBands128[si]!;ics.predictorPresent=0;
  }else{
   ics.maxSfb=gb.getBits(6);ics.numWindows=1;
   ics.numSwb=numSwb1024[si]!;ics.swbOffset=swbOffset1024[si]!;ics.tnsMaxBands=tnsMaxBands1024[si]!;
   ics.predictorPresent=gb.getBits1();
   if(ics.predictorPresent){ics.maxSfb=0;invalid('Prediction is not allowed in AAC-LC.');}
  }
  if(ics.maxSfb>ics.numSwb){const message=`Number of scalefactor bands in group (${ics.maxSfb}) exceeds limit (${ics.numSwb}).`;ics.maxSfb=0;invalid(message);}
 }
 private decodeBandTypes(sce:Sce,gb:Bits){
  const ics=sce.ics,bits=ics.windowSequence[0]===EIGHT_SHORT_SEQUENCE?3:5;
  for(let g=0;g<ics.numWindowGroups;g++){
   let k=0;
   while(k<ics.maxSfb){
    let end=k,incr:number;
    const type=gb.getBits(4);
    if(type===12)invalid('invalid band type');
    do{
     incr=gb.getBits(bits);end=(end+incr)&0xff;
     if(gb.left<0)invalid('decode_band_types: Input buffer exhausted before END element found');
     if(end>ics.maxSfb)invalid(`Number of bands (${end}) exceeds limit (${ics.maxSfb}).`);
    }while(incr===(1<<bits)-1);
    for(;k<end;k++)sce.bandType[g*ics.maxSfb+k]=type;
   }
  }
 }
 private decodeScalefactors(sce:Sce,gb:Bits,globalGain:number){
  const ics=sce.ics,book=codeBooks().scalefactor,offset=Int32Array.of(globalGain,globalGain-NOISE_OFFSET,0);let noiseFlag=1;
  for(let g=0;g<ics.numWindowGroups;g++)for(let sfb=0;sfb<ics.maxSfb;sfb++){
   const idx=g*ics.maxSfb+sfb;
   switch(sce.bandType[idx]){
    case ZERO_BT:sce.sfo[idx]=0;break;
    case INTENSITY_BT:case INTENSITY_BT2:{
     offset[2]=offset[2]!+gb.vlc(book)-SCALE_DIFF_ZERO;
     const clipped=Math.min(Math.max(offset[2]!,-155),100);
     if(offset[2]!==clipped)this.log(`Clipped intensity stereo position (${offset[2]} -> ${clipped})`);
     sce.sfo[idx]=clipped-100;break;
    }
    case NOISE_BT:{
     if(noiseFlag-->0)offset[1]=offset[1]!+gb.getBits(NOISE_PRE_BITS)-NOISE_PRE;
     else offset[1]=offset[1]!+gb.vlc(book)-SCALE_DIFF_ZERO;
     const clipped=Math.min(Math.max(offset[1]!,-100),155);
     if(offset[1]!==clipped)this.log(`Clipped noise gain (${offset[1]} -> ${clipped})`);
     sce.sfo[idx]=clipped;break;
    }
    default:
     offset[0]=offset[0]!+gb.vlc(book)-SCALE_DIFF_ZERO;
     if(offset[0]!>>>0>255)invalid(`Scalefactor (${offset[0]}) out of range.`);
     sce.sfo[idx]=offset[0]!-100;
   }
  }
 }
 /** dequant_scalefactors (float). */
 private dequantScalefactors(sce:Sce){
  const ics=sce.ics,sfo=sce.sfo,sf=sce.sf;let idx=0;
  for(let g=0;g<ics.numWindowGroups;g++)for(let sfb=0;sfb<ics.maxSfb;sfb++,idx++){
   switch(sce.bandType[g*ics.maxSfb+sfb]){
    case ZERO_BT:sf[idx]=0;break;
    case INTENSITY_BT:case INTENSITY_BT2:sf[idx]=pow2sfTab[-sfo[idx]!-100+POW_SF2_ZERO]!;break;
    default:sf[idx]=-pow2sfTab[sfo[idx]!+POW_SF2_ZERO]!;
   }
  }
 }
 private decodePulses(gb:Bits,ics:Ics):{num:number;pos:Int32Array;amp:Int32Array}|null{
  const num=gb.getBits(2)+1,pos=new Int32Array(4),amp=new Int32Array(4),swb=gb.getBits(6);
  if(swb>=ics.numSwb)return null;
  pos[0]=ics.swbOffset[swb]!+gb.getBits(5);
  if(pos[0]>=ics.swbOffset[ics.numSwb]!)return null;
  amp[0]=gb.getBits(4);
  for(let i=1;i<num;i++){pos[i]=gb.getBits(5)+pos[i-1]!;if(pos[i]!>=ics.swbOffset[ics.numSwb]!)return null;amp[i]=gb.getBits(4);}
  return {num,pos,amp};
 }
 private decodeTns(tns:Tns,gb:Bits,ics:Ics){
  const is8=ics.windowSequence[0]===EIGHT_SHORT_SEQUENCE?1:0,maxOrder=is8?7:12;
  for(let w=0;w<ics.numWindows;w++){
   tns.nFilt[w]=gb.getBits(2-is8);
   if(tns.nFilt[w]){
    const coefRes=gb.getBits1();
    for(let filt=0;filt<tns.nFilt[w]!;filt++){
     const at=w*4+filt;
     tns.length[at]=gb.getBits(6-2*is8);
     tns.order[at]=gb.getBits(5-2*is8);
     if(tns.order[at]!>maxOrder){const order=tns.order[at];tns.order[at]=0;invalid(`TNS filter order ${order} is greater than maximum ${maxOrder}.`);}
     if(tns.order[at]){
      tns.direction[at]=gb.getBits1();
      const compress=gb.getBits1(),coefLen=coefRes+3-compress,map=tnsTmp2Map[2*compress+coefRes]!;
      for(let i=0;i<tns.order[at]!;i++)tns.coef[at*20+i]=map[gb.getBits(coefLen)]!;
     }
    }
   }
  }
 }
 private decodeGainControl(sce:Sce,gb:Bits){
  const modes=[[1,0,5],[2,1,2],[8,0,2],[2,1,5]],mode=modes[sce.ics.windowSequence[0]]!,maxBand=gb.getBits(2);
  for(let bd=0;bd<maxBand;bd++)for(let wd=0;wd<mode[0]!;wd++){const adjust=gb.getBits(3);for(let ad=0;ad<adjust;ad++)gb.skipBits(4+(wd===0&&mode[1]?4:mode[2]!));}
 }
 /** ff_aac_decode_ics */
 private decodeIcs(sce:Sce,gb:Bits,commonWindow:boolean){
  const ics=sce.ics,tns=sce.tns;let pulse:{num:number;pos:Int32Array;amp:Int32Array}|null=null;
  try{
   const globalGain=gb.getBits(8);
   if(!commonWindow)this.decodeIcsInfo(ics,gb);
   this.decodeBandTypes(sce,gb);
   this.decodeScalefactors(sce,gb,globalGain);
   this.dequantScalefactors(sce);
   if(gb.getBits1()){
    if(ics.windowSequence[0]===EIGHT_SHORT_SEQUENCE)invalid('Pulse tool not allowed in eight short sequence.');
    pulse=this.decodePulses(gb,ics);
    if(!pulse)invalid('Pulse data corrupt or invalid.');
   }
   tns.present=gb.getBits1();
   if(tns.present)this.decodeTns(tns,gb,ics);
   if(gb.getBits1()){this.decodeGainControl(sce,gb);if(!this.warnedGainControl){this.log('Gain control is not implemented');this.warnedGainControl=true;}}
   this.decodeSpectrumAndDequant(gb,pulse,sce);
  }catch(error){sce.sfo.fill(0);tns.present=0;throw error;}
 }
 /** decode_spectrum_and_dequant (float) */
 private decodeSpectrumAndDequant(gb:Bits,pulse:{num:number;pos:Int32Array;amp:Int32Array}|null,sce:Sce){
  const ics=sce.ics,coef=sce.coeffs,offsets=ics.swbOffset,sf=sce.sf,bandType=sce.bandType,c=1024/ics.numWindows,spectral=codeBooks().spectral;
  const bits=new Float32Array(1),word=new Uint32Array(bits.buffer);
  for(let g=0;g<ics.numWindows;g++)coef.fill(0,g*128+offsets[ics.maxSfb]!,g*128+c);
  let idx=0,base=0;
  for(let g=0;g<ics.numWindowGroups;g++){
   const gLen=ics.groupLen[g]!;
   for(let i=0;i<ics.maxSfb;i++,idx++){
    const cbtM1=(bandType[idx]!-1)>>>0,offLen=offsets[i+1]!-offsets[i]!;
    let cfo=base+offsets[i]!;
    if(cbtM1>=INTENSITY_BT2-1){for(let group=0;group<gLen;group++,cfo+=128)coef.fill(0,cfo,cfo+offLen);}
    else if(cbtM1===NOISE_BT-1){
     for(let group=0;group<gLen;group++,cfo+=128){
      for(let k=0;k<offLen;k++){this.randomState=lcgRandom(this.randomState);coef[cfo+k]=this.randomState;}
      const energy=scalarproductFloat(coef,cfo,coef,cfo,offLen),scale=Math.fround(sf[idx]!/Math.fround(Math.sqrt(energy)));
      vectorFmulScalar(coef,cfo,coef,cfo,scale,offLen);
     }
    }else{
     const vq=codebookVectorVals[cbtM1]!,book=spectral[cbtM1]!,scale=sf[idx]!;
     switch(cbtM1>>1){
      case 0:
       for(let group=0;group<gLen;group++,cfo+=128){
        let cf=cfo;
        for(let len=offLen;len;len-=4){const cb=gb.vlc(book);coef[cf++]=vq[cb&3]!*scale;coef[cf++]=vq[cb>>2&3]!*scale;coef[cf++]=vq[cb>>4&3]!*scale;coef[cf++]=vq[cb>>6&3]!*scale;}
       }
       break;
      case 1:
       for(let group=0;group<gLen;group++,cfo+=128){
        let cf=cfo;
        for(let len=offLen;len;len-=4){
         const cb=gb.vlc(book),nnz=cb>>8&15;let sign=nnz?gb.cache():0;gb.skipBits(nnz);
         let nz=cb>>12;
         for(let j=0;j<4;j++){
          const v=vq[cb>>(2*j)&3]!;coef[cf++]=sign&0x80000000?-(v*scale):v*scale;
          if(j<3){if(nz&1)sign=(sign<<1)>>>0;nz>>=1;}
         }
        }
       }
       break;
      case 2:
       for(let group=0;group<gLen;group++,cfo+=128){
        let cf=cfo;
        for(let len=offLen;len;len-=2){const cb=gb.vlc(book);coef[cf++]=vq[cb&15]!*scale;coef[cf++]=vq[cb>>4&15]!*scale;}
       }
       break;
      case 3:case 4:
       for(let group=0;group<gLen;group++,cfo+=128){
        let cf=cfo;
        for(let len=offLen;len;len-=2){
         const cb=gb.vlc(book),nnz=cb>>8&15,sign=nnz?(gb.showBits(nnz)<<(cb>>12))>>>0:0;gb.skipBits(nnz);
         // VMUL2S: the scale's sign bit is flipped by sign bit 1 (first value) and bit 0 (second value).
         const s0=sign>>1&1?-scale:scale,s1=sign&1?-scale:scale;
         coef[cf++]=vq[cb&15]!*s0;coef[cf++]=vq[cb>>4&15]!*s1;
        }
       }
       break;
      default:
       for(let group=0;group<gLen;group++,cfo+=128){
        let cf=cfo;
        for(let len=offLen;len;len-=2){
         let cb=gb.vlc(book);
         if(cb===0){coef[cf++]=0;coef[cf++]=0;continue;}
         const nnz=cb>>12,nzt=cb>>8;
         let signs=nnz?(gb.showBits(nnz)*2**(32-nnz))>>>0:0;gb.skipBits(nnz);
         for(let j=0;j<2;j++){
          if(nzt&1<<j){
           // 31 - av_log2(~cache): the count of leading ones (av_log2(0) is 0, which gives 31).
           const ones=(~gb.cache())>>>0;let b=ones?Math.clz32(ones):31;
           if(b>8)invalid('error in spectral data, ESC overflow');
           gb.skipBits(b+1);b+=4;
           const n=(1<<b)+gb.getBits(b);
           word[0]=(cbrtTab[n]!|(signs&0x80000000))>>>0;coef[cf++]=bits[0]!;
           signs=(signs<<1)>>>0;
          }else{
           bits[0]=vq[cb&15]!;const v=word[0]!;word[0]=(v|(signs&0x80000000))>>>0;coef[cf++]=bits[0]!;
           if(v)signs=(signs<<1)>>>0;
          }
          cb>>=4;
         }
        }
        vectorFmulScalar(coef,cfo,coef,cfo,scale,offLen);
       }
     }
    }
   }
   base+=gLen<<7;
  }
  if(pulse){
   idx=0;
   for(let i=0;i<pulse.num;i++){
    const position=pulse.pos[i]!;let co=coef[position]!;
    while(offsets[idx+1]!<=position)idx++;
    if(bandType[idx]!==NOISE_BT&&sf[idx]){
     let ico=-pulse.amp[i]!;
     if(co){co=Math.fround(co/sf[idx]!);ico=Math.fround(Math.fround(co/Math.fround(Math.sqrt(Math.fround(Math.sqrt(Math.abs(co))))))+(co>0?-ico:ico));}
     coef[position]=Math.fround(Math.fround(Math.cbrt(Math.abs(ico)))*ico)*sf[idx]!;
    }
   }
  }
 }
 private decodeCpe(gb:Bits,cpe:ChannelElement){
  let msPresent=0;
  const commonWindow=gb.getBits1();
  if(commonWindow){
   this.decodeIcsInfo(cpe.ch[0].ics,gb);
   const kb=cpe.ch[1].ics.useKbWindow[0];
   cpe.ch[1].ics=copyIcs(cpe.ch[0].ics);cpe.ch[1].ics.useKbWindow[1]=kb;
   msPresent=gb.getBits(2);
   if(msPresent===3)invalid('ms_present = 3 is reserved.');
   if(msPresent){
    const max=cpe.ch[0].ics.numWindowGroups*cpe.ch[0].ics.maxSfb;cpe.maxSfbSte=cpe.ch[0].ics.maxSfb;
    if(msPresent===1)for(let i=0;i<max;i++)cpe.msMask[i]=gb.getBits1();else cpe.msMask.fill(1,0,max);
   }
  }
  this.decodeIcs(cpe.ch[0],gb,!!commonWindow);
  this.decodeIcs(cpe.ch[1],gb,!!commonWindow);
  if(commonWindow&&msPresent)this.applyMidSideStereo(cpe);
  this.applyIntensityStereo(cpe,msPresent);
 }
 private applyMidSideStereo(cpe:ChannelElement){
  const ics=cpe.ch[0].ics,ch0=cpe.ch[0].coeffs,ch1=cpe.ch[1].coeffs,offsets=ics.swbOffset;let base=0;
  for(let g=0;g<ics.numWindowGroups;g++){
   for(let sfb=0;sfb<cpe.maxSfbSte;sfb++){
    const idx=g*cpe.maxSfbSte+sfb;
    if(cpe.msMask[idx]&&cpe.ch[0].bandType[idx]!<NOISE_BT&&cpe.ch[1].bandType[idx]!<NOISE_BT)
     for(let group=0;group<ics.groupLen[g]!;group++)butterfliesFloat(ch0,base+group*128+offsets[sfb]!,ch1,base+group*128+offsets[sfb]!,offsets[sfb+1]!-offsets[sfb]!);
   }
   base+=ics.groupLen[g]!*128;
  }
 }
 private applyIntensityStereo(cpe:ChannelElement,msPresent:number){
  const sce1=cpe.ch[1],ics=sce1.ics,coef0=cpe.ch[0].coeffs,coef1=sce1.coeffs,offsets=ics.swbOffset;let base=0;
  for(let g=0;g<ics.numWindowGroups;g++){
   for(let sfb=0;sfb<ics.maxSfb;sfb++){
    const idx=g*ics.maxSfb+sfb,type=sce1.bandType[idx]!;
    if(type===INTENSITY_BT||type===INTENSITY_BT2){
     let c=-1+2*(type-14);
     if(msPresent)c*=1-2*cpe.msMask[idx]!;
     const scale=Math.fround(c*sce1.sf[idx]!);
     for(let group=0;group<ics.groupLen[g]!;group++)vectorFmulScalar(coef1,base+group*128+offsets[sfb]!,coef0,base+group*128+offsets[sfb]!,scale,offsets[sfb+1]!-offsets[sfb]!);
    }
   }
   base+=ics.groupLen[g]!*128;
  }
 }
 /** apply_tns (decode = 1) with compute_lpc_coefs(stride 0, no normalisation). */
 private applyTns(coef:Float32Array,tns:Tns,ics:Ics){
  const mmm=Math.min(ics.tnsMaxBands,ics.maxSfb);
  if(!mmm)return;
  const lpc=new Float32Array(20);
  for(let w=0;w<ics.numWindows;w++){
   let bottom=ics.numSwb;
   for(let filt=0;filt<tns.nFilt[w]!;filt++){
    const at=w*4+filt,top=bottom;
    bottom=Math.max(0,top-tns.length[at]!);
    const order=tns.order[at]!;
    if(order===0)continue;
    for(let i=0;i<order;i++){
     const r=-tns.coef[at*20+i]!;lpc[i]=r;
     for(let j=0;j<(i+1)>>1;j++){const f=lpc[j]!,b=lpc[i-1-j]!;lpc[j]=fma32(r,b,f);lpc[i-1-j]=fma32(r,f,b);}
    }
    let start=ics.swbOffset[Math.min(bottom,mmm)]!;const end=ics.swbOffset[Math.min(top,mmm)]!,size=end-start;
    if(size<=0)continue;
    let inc=1;
    if(tns.direction[at]){inc=-1;start=end-1;}
    start+=w*128;
    for(let m=0;m<size;m++,start+=inc){
     let value=coef[start]!;
     for(let i=1;i<=Math.min(m,order);i++)value=fma32(-coef[start-i*inc]!,lpc[i-1]!,value);
     coef[start]=value;
    }
   }
  }
 }
 private imdctAndWindowing(sce:Sce){
  const ics=sce.ics,input=sce.coeffs,out=sce.output,saved=sce.saved,buf=this.buf,temp=this.temp;
  const swindow=ics.useKbWindow[0]?kbdShort128:sine128,lwindowPrev=ics.useKbWindow[1]?kbdLong1024:sine1024,swindowPrev=ics.useKbWindow[1]?kbdShort128:sine128;
  if(ics.windowSequence[0]===EIGHT_SHORT_SEQUENCE)for(let i=0;i<1024;i+=128)this.mdct128.run(buf,i,input,i);
  else this.mdct1024.run(buf,0,input,0);
  if((ics.windowSequence[1]===ONLY_LONG_SEQUENCE||ics.windowSequence[1]===LONG_STOP_SEQUENCE)&&(ics.windowSequence[0]===ONLY_LONG_SEQUENCE||ics.windowSequence[0]===LONG_START_SEQUENCE)){
   vectorFmulWindow(out,0,saved,0,buf,0,lwindowPrev,512);
  }else{
   out.set(saved.subarray(0,448),0);
   if(ics.windowSequence[0]===EIGHT_SHORT_SEQUENCE){
    vectorFmulWindow(out,448,saved,448,buf,0,swindowPrev,64);
    vectorFmulWindow(out,448+128,buf,64,buf,128,swindow,64);
    vectorFmulWindow(out,448+256,buf,128+64,buf,256,swindow,64);
    vectorFmulWindow(out,448+384,buf,256+64,buf,384,swindow,64);
    vectorFmulWindow(temp,0,buf,384+64,buf,512,swindow,64);
    out.set(temp.subarray(0,64),448+512);
   }else{
    vectorFmulWindow(out,448,saved,448,buf,0,swindowPrev,64);
    out.set(buf.subarray(64,64+448),576);
   }
  }
  if(ics.windowSequence[0]===EIGHT_SHORT_SEQUENCE){
   saved.set(temp.subarray(64,128),0);
   vectorFmulWindow(saved,64,buf,512+64,buf,640,swindow,64);
   vectorFmulWindow(saved,192,buf,640+64,buf,768,swindow,64);
   vectorFmulWindow(saved,320,buf,768+64,buf,896,swindow,64);
   saved.set(buf.subarray(896+64,1024),448);
  }else if(ics.windowSequence[0]===LONG_START_SEQUENCE){
   saved.set(buf.subarray(512,512+448),0);
   saved.set(buf.subarray(896+64,1024),448);
  }else saved.set(buf.subarray(512,1024),0);
 }
 private decodeExtensionPayload(gb:Bits,cnt:number,che:ChannelElement|null):number{
  const type=gb.getBits(4),oc=this.oc[1];
  switch(type){
   case EXT_SBR_DATA_CRC:case EXT_SBR_DATA:
    if(!che){this.log('SBR was found before the first channel element.');return cnt;}
    if(!oc.m4ac.sbr){this.log('SBR signaled to be not-present but was found in the bitstream.');gb.skipBitsLong(8*cnt-4);return cnt;}
    if(oc.m4ac.sbr===-1&&oc.status===OC_LOCKED){this.log('Implicit SBR was found with a first occurrence after the first frame.');gb.skipBitsLong(8*cnt-4);return cnt;}
    return unsupported('HE-AAC (implicitly signalled SBR in the first frame, which Native decodes at twice the sample rate) is not implemented');
   case EXT_DYNAMIC_RANGE:return decodeDynamicRange(gb);
   case EXT_FILL:decodeFill(gb,8*cnt-4);return cnt;
   default:gb.skipBitsLong(8*cnt-4);return cnt;
  }
 }
 private parseAdtsFrameHeader(gb:Bits):number{
  if(gb.getBits(12)!==0xfff)return -1;
  gb.skipBits(1);gb.skipBits(2);
  const crcAbsent=gb.getBits1(),aot=gb.getBits(2),sr=gb.getBits(4);
  if(!mpeg4audioSampleRates[sr])return -2;
  gb.skipBits(1);
  const ch=gb.getBits(3);
  gb.skipBits(4);
  const size=gb.getBits(13);
  if(size<7)return -3;
  gb.skipBits(11);
  const rdb=gb.getBits(2);
  if(rdb!==0)unsupported('ADTS frames with more than one raw data block are not implemented');
  this.pushOutputConfiguration();
  const oc=this.oc[1];
  if(ch){
   oc.m4ac.chanConfig=ch;
   this.outputConfigure(this.defaultChannelConfig(ch),Math.max(oc.status,OC_TRIAL_FRAME),false);
  }else oc.m4ac.chanConfig=0;
  oc.m4ac.sampleRate=mpeg4audioSampleRates[sr]!;oc.m4ac.samplingIndex=sr;oc.m4ac.objectType=aot+1;oc.m4ac.frameLengthShort=0;
  if(this.oc[0].status!==OC_LOCKED||this.oc[0].m4ac.chanConfig!==ch||this.oc[0].m4ac.sampleRate!==oc.m4ac.sampleRate){oc.m4ac.sbr=-1;oc.m4ac.ps=-1;}
  if(!crcAbsent)gb.skipBits(16);
  return size;
 }

 /** aac_decode_frame for one packet: a frame of 1024 samples, or null when the packet produced none. */
 decode(packet:Uint8Array):AacDecodedFrame|null{
  if(packet.length>=0x7fffffff/8)invalid('AAC packet too large');
  const gb=new Bits();gb.init(packet,0,packet.length*8);
  let frame:AacDecodedFrame|null;
  try{frame=this.decodeFrameInt(gb);}
  catch(error){if(!(error instanceof AacError&&error.code==='unsupported'))this.popOutputConfiguration();throw error;}
  const consumed=(gb.count+7)>>3;
  for(let at=consumed;at<packet.length;at++)if(packet[at])unsupported('AAC packets with data after the END element (decoded as a further frame by Native) are not implemented');
  return frame;
 }
 private decodeFrameInt(gb:Bits):AacDecodedFrame|null{
  if(gb.showBits(12)===0xfff){
   const size=this.parseAdtsFrameHeader(gb);
   if(size<0)invalid('Error decoding AAC frame header.');
   if(this.oc[1].m4ac.samplingIndex>12)invalid(`invalid sampling rate index ${this.oc[1].m4ac.samplingIndex}`);
  }
  if(this.oc[1].m4ac.objectType!==AOT_AAC_LC)unsupported(`AAC audio object type ${this.oc[1].m4ac.objectType} is not implemented (AAC-LC only)`);
  this.frameConfigureElements();
  this.avctx.profile=this.oc[1].m4ac.objectType-1;
  this.tagsMapped=0;
  return this.decodeFrameGa(gb);
 }
 private decodeFrameGa(gb:Bits):AacDecodedFrame|null{
  const presence=[...Array(4)].map(()=>new Uint8Array(MAX_ELEM_ID));
  let che:ChannelElement|null=null,chePrev:ChannelElement|null=null,samples=0,audioFound=false,pceFound=false,elemType:number;
  const alignment=gb.count;
  while((elemType=gb.getBits(3))!==TYPE_END){
   let elemId=gb.getBits(4);
   if(!this.avctx.channels&&elemType!==TYPE_PCE)invalid('AAC element before any channel configuration');
   if(elemType<TYPE_DSE){
    if(elemType===TYPE_CCE)unsupported('AAC coupling channel elements (CCE) are not implemented');
    if(presence[elemType]![elemId]){if(presence[elemType]![elemId]!>1)invalid(`channel element ${elemType}.${elemId} duplicate`);}
    presence[elemType]![elemId]!++;
    che=this.getChe(elemType,elemId);
    if(!che)invalid(`channel element ${elemType}.${elemId} is not allocated`);
    samples=1024;che!.present=1;
   }
   switch(elemType){
    case TYPE_SCE:case TYPE_LFE:this.decodeIcs(che!.ch[0],gb,false);audioFound=true;break;
    case TYPE_CPE:this.decodeCpe(gb,che!);audioFound=true;break;
    case TYPE_DSE:{
     const align=gb.getBits1();let count=gb.getBits(8);if(count===255)count+=gb.getBits(8);
     if(align)gb.align();
     if(gb.left<8*count)invalid('skip_data_stream_element: Input buffer exhausted before END element found');
     gb.skipBitsLong(8*count);break;
    }
    case TYPE_PCE:{
     const pushed=this.pushOutputConfiguration();
     if(pceFound&&!pushed)invalid('Repeated AAC PCE');
     const tags=this.decodePce(gb,alignment);
     if(pceFound){this.log('Not evaluating a further program_config_element as this construct is dubious at best.');this.popOutputConfiguration();}
     else{this.outputConfigure(tags,OC_TRIAL_PCE,true);this.oc[1].m4ac.chanConfig=0;pceFound=true;}
     break;
    }
    case TYPE_FIL:{
     if(elemId===15)elemId+=gb.getBits(8)-1;
     if(gb.left<8*elemId)invalid('TYPE_FIL: Input buffer exhausted before END element found');
     while(elemId>0)elemId-=this.decodeExtensionPayload(gb,elemId,chePrev);
     break;
    }
   }
   if(elemType<TYPE_DSE)chePrev=che;
   if(gb.left<3)invalid('Input buffer exhausted before END element found');
  }
  if(!this.avctx.channels)return null;
  this.spectralToSample();
  const oc=this.oc[1];
  if(oc.status&&audioFound){this.avctx.sampleRate=oc.m4ac.sampleRate;this.avctx.frameSize=samples;oc.status=OC_LOCKED;}
  if(samples&&this.avctx.sampleRate<=0)invalid('Cannot output a frame without a valid sample rate');
  if(!this.frameReady&&samples)invalid('no frame data found');
  if(!samples)return null;
  const planes:Float32Array[]=[];
  for(let ch=0;ch<this.avctx.channels;ch++){
   const element=this.outputElement[ch];
   if(!element)unsupported('AAC output channel without a configured channel element');
   planes.push(element!.output.slice());
  }
  return {samples,sampleRate:this.avctx.sampleRate,channels:this.avctx.channels,channelMask:this.avctx.layout,planes};
 }
 private spectralToSample(){
  for(let type=3;type>=0;type--)for(let i=0;i<MAX_ELEM_ID;i++){
   const che=this.che[type]![i];
   if(che&&che.present){
    if(che.ch[0].tns.present)this.applyTns(che.ch[0].coeffs,che.ch[0].tns,che.ch[0].ics);
    if(che.ch[1].tns.present)this.applyTns(che.ch[1].coeffs,che.ch[1].tns,che.ch[1].ics);
    this.imdctAndWindowing(che.ch[0]);
    if(type===TYPE_CPE)this.imdctAndWindowing(che.ch[1]);
    che.present=0;
   }else if(che&&this.outputElement.some(element=>element===che.ch[0]||element===che.ch[1])){
    unsupported(`AAC channel element ${type}.${i} missing from a frame (Native outputs its stale buffer) is not implemented`);
   }
  }
 }
}

function decodeDynamicRange(gb:Bits):number{
 let n=1,bands=1;
 if(gb.getBits1()){gb.skipBits(4);gb.skipBits(4);n++;}
 if(gb.getBits1()){let excluded=0;do{for(let i=0;i<7;i++){gb.getBits1();excluded++;}}while(excluded<MAX_CHANNELS-7&&gb.getBits1());n+=Math.trunc(excluded/7);}
 if(gb.getBits1()){const incr=gb.getBits(4);gb.skipBits(4);n++;bands+=incr;for(let i=0;i<bands;i++){gb.skipBits(8);n++;}}
 if(gb.getBits1()){gb.skipBits(7);gb.skipBits(1);n++;}
 for(let i=0;i<bands;i++){gb.skipBits(1);gb.skipBits(7);n++;}
 return n;
}
/** decode_fill: a "libfaac %d.%d" fill payload sets skip_samples to 1024, which is not modelled. */
function decodeFill(gb:Bits,len:number){
 if(len>=13+7*8){
  gb.skipBits(13);len-=13;
  const bytes:number[]=[];
  for(let i=0;i+1<256&&len>=8;i++,len-=8)bytes.push(gb.getBits(8));
  const end=bytes.indexOf(0),text=String.fromCharCode(...(end<0?bytes:bytes.slice(0,end)));
  if(/^libfaac -?\d+\.-?\d+/.test(text.replace(/^\s+/,'')))unsupported('libfaac AAC streams (Native skips 1024 decoded samples) are not implemented');
 }
 gb.skipBitsLong(len);
}
function countChannels(layout:readonly Tag[]):number{
 let sum=0;for(const [syn,,pos] of layout)sum+=(1+(syn===TYPE_CPE?1:0))*(pos!==AAC_CHANNEL_OFF&&pos!==AAC_CHANNEL_CC?1:0);return sum;
}
function popcount(mask:bigint):number{let n=0;for(;mask;mask&=mask-1n)n++;return n;}
/** ff_aac_sample_rate_idx */
function sampleRateIndex(rate:number):number{
 if(92017<=rate)return 0;if(75132<=rate)return 1;if(55426<=rate)return 2;if(46009<=rate)return 3;if(37566<=rate)return 4;if(27713<=rate)return 5;
 if(23004<=rate)return 6;if(18783<=rate)return 7;if(13856<=rate)return 8;if(11502<=rate)return 9;if(9391<=rate)return 10;return 11;
}
interface E2c {avPosition:bigint;synEle:number;elemId:number;aacPosition:number}
function countPairedChannels(map:readonly Tag[],tags:number,pos:number,current:number):number{
 let num=0,firstCpe=false,sceParity=0;
 for(let i=current;i<tags;i++){
  if(map[i]![2]!==pos)break;
  if(map[i]![0]===TYPE_CPE){
   if(sceParity){if(pos===AAC_CHANNEL_FRONT&&!firstCpe)sceParity=0;else return -1;}
   num+=2;firstCpe=true;
  }else{num++;sceParity^=pos!==AAC_CHANNEL_LFE?1:0;}
 }
 if(sceParity&&pos===AAC_CHANNEL_FRONT&&firstCpe)return -1;
 return num;
}
/** sniff_channel_order: reorders the layout map in place and returns the native channel mask (0 when none fits). */
function sniffChannelOrder(map:Tag[],tags:number):bigint{
 const e2c:E2c[]=[...Array(4*MAX_ELEM_ID)].map(()=>({avPosition:0n,synEle:0,elemId:0,aacPosition:0}));
 let layout=0n,i=0;
 const bit=(channel:number)=>channel===UNUSED?0n:1n<<BigInt(channel);
 const assignPair=(offset:number,left:bigint,right:bigint,pos:number):number=>{
  if(map[offset]![0]===TYPE_CPE){e2c[offset]={avPosition:left|right,synEle:TYPE_CPE,elemId:map[offset]![1],aacPosition:pos};layout|=left|right;return 1;}
  e2c[offset]={avPosition:left,synEle:TYPE_SCE,elemId:map[offset]![1],aacPosition:pos};
  e2c[offset+1]={avPosition:right,synEle:TYPE_SCE,elemId:map[offset+1]![1],aacPosition:pos};
  layout|=left|right;return 2;
 };
 const assign=(layer:number,pos:number):number=>{
  let j=0,nb=countPairedChannels(map,tags,pos,i);
  if(nb<0||nb>5)return 0;
  const row=CHANNEL_MAP[layer]![pos-1]!;
  if(pos===AAC_CHANNEL_LFE){
   while(nb){if(row[j]===NONE)return -1;e2c[i]={avPosition:bit(row[j]!),synEle:map[i]![0],elemId:map[i]![1],aacPosition:pos};layout|=e2c[i]!.avPosition;i++;j++;nb--;}
   return 0;
  }
  while(nb&1){if(row[0]===NONE)return -1;if(row[0]===UNUSED)break;e2c[i]={avPosition:bit(row[0]!),synEle:map[i]![0],elemId:map[i]![1],aacPosition:pos};layout|=e2c[i]!.avPosition;i++;nb--;}
  j=pos!==AAC_CHANNEL_SIDE&&nb<=3?3:1;
  while(nb>=2){if(row[j]===NONE||row[j+1]===NONE)return -1;i+=assignPair(i,bit(row[j]!),bit(row[j+1]!),pos);j+=2;nb-=2;}
  while(nb&1){if(row[5]===NONE)return -1;e2c[i]={avPosition:bit(row[5]!),synEle:map[i]![0],elemId:map[i]![1],aacPosition:pos};layout|=e2c[i]!.avPosition;i++;nb--;}
  if(nb)return -1;
  return 0;
 };
 let n=0;
 for(n=0,i=0;n<3&&i<tags;n++){
  for(const pos of [AAC_CHANNEL_FRONT,AAC_CHANNEL_SIDE,AAC_CHANNEL_BACK,AAC_CHANNEL_LFE])if(assign(n,pos)<0)return 0n;
 }
 const total=i;n=i;
 if(layout!==LAYOUT_22POINT2){
  do{let next=0;for(let k=1;k<n;k++)if(e2c[k-1]!.avPosition>e2c[k]!.avPosition){[e2c[k-1],e2c[k]]=[e2c[k]!,e2c[k-1]!];next=k;}n=next;}while(n>0);
 }
 for(let k=0;k<total;k++)map[k]=[e2c[k]!.synEle,e2c[k]!.elemId,e2c[k]!.aacPosition];
 return layout;
}
