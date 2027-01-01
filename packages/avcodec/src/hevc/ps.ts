// SPDX-License-Identifier: LGPL-2.1-or-later
// HEVC parameter sets as the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) hevc parser and decoder read
// them: libavcodec/hevc/ps.c (ff_hevc_decode_nal_vps, decode_profile_tier_level, parse_ptl, decode_hrd,
// decode_sublayer_hrd, ff_hevc_parse_sps with decode_vui, read_window, scaling_list_data, map_pixel_format and
// ff_hevc_decode_short_term_rps, ff_hevc_decode_nal_pps with pps_range_extensions, remove_sps/remove_vps and the
// repeated-set comparisons, ff_hevc_compute_poc2), libavcodec/h2645_vui.c ff_h2645_decode_common_vui_params and
// libavcodec/h2645data.c ff_h2645_pixel_aspect. Shapes whose outcome depends on code this port does not model are
// refused with HevcParserRefusal. See ../../NOTICE-HEVC-PARSER.
import {BitReader} from '../h2645/bits.js';

/** A shape whose outcome depends on code this port does not model; the caller refuses the input before any output. */
export class HevcParserRefusal extends Error {
  constructor(message:string){super(message);this.name='HevcParserRefusal';}
}
const refuse=(message:string):never=>{throw new HevcParserRefusal(message);};

export const HEVC_MAX_SUB_LAYERS=7,HEVC_MAX_VPS_COUNT=16,HEVC_MAX_SPS_COUNT=16,HEVC_MAX_PPS_COUNT=64;
const HEVC_MAX_DPB_SIZE=16,HEVC_MAX_REFS=16,HEVC_MAX_SHORT_TERM_REF_PIC_SETS=64,HEVC_MAX_LONG_TERM_REF_PICS=32,HEVC_MAX_LOG2_CTB_SIZE=6;
const HEVC_MAX_PALETTE_PREDICTOR_SIZE=128,AV_PROFILE_HEVC_REXT=4,INT_MAX=2147483647;
const SUB_WIDTH_C=[1,2,2,1],SUB_HEIGHT_C=[1,2,1,1];
/** ff_h2645_pixel_aspect. */
const PIXEL_ASPECT:readonly (readonly [number,number])[]=[[0,1],[1,1],[12,11],[10,11],[16,11],[40,33],[24,11],[20,11],[32,11],[80,33],[18,11],[15,11],[64,33],[160,99],[4,3],[3,2],[2,1]];

/** The escape-free NAL (header included) a parameter set was decoded from: the bytes gb->buffer holds, get_bits_bytesize(gb, 1) long. */
function setData(gb:BitReader,bytes:Uint8Array,base:number):Uint8Array{return bytes.slice(base,base+((gb.sizeBits+7)>>3));}
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((value,i)=>value===b[i]);

export interface HevcPtl {readonly profileSpace:number;readonly tierFlag:number;readonly profileIdc:number;readonly compatibilityFlags:number;readonly levelIdc:number}
export interface HevcVps {readonly id:number;readonly data:Uint8Array;readonly maxSubLayers:number;readonly timingInfo:boolean;readonly numUnitsInTick:number;readonly timeScale:number}
export interface HevcWindow {readonly left:number;readonly right:number;readonly top:number;readonly bottom:number}
export interface HevcVui {
  readonly sar:{readonly num:number;readonly den:number};readonly videoSignalType:boolean;readonly fullRange:boolean;readonly colourDescription:boolean;
  readonly colourPrimaries:number;readonly transfer:number;readonly matrix:number;readonly chromaLocInfo:boolean;readonly chromaSampleLocTop:number;
  readonly timingInfo:boolean;readonly numUnitsInTick:number;readonly timeScale:number;readonly hrd:boolean;readonly bitstreamRestriction:boolean;readonly minSpatialSegmentation:number;
}
export interface HevcSps {
  readonly id:number;readonly vpsId:number;readonly vps:HevcVps;readonly data:Uint8Array;readonly maxSubLayers:number;readonly temporalIdNesting:number;readonly ptl:HevcPtl;
  readonly chromaFormatIdc:number;readonly separateColourPlane:boolean;readonly width:number;readonly height:number;readonly outputWindow:HevcWindow;
  readonly bitDepth:number;readonly bitDepthChroma:number;readonly pixFmt:string;readonly log2MaxPocLsb:number;readonly numReorderPics:readonly number[];
  readonly log2MinCbSize:number;readonly log2CtbSize:number;readonly ctbWidth:number;readonly ctbHeight:number;readonly vuiPresent:boolean;readonly vui:HevcVui;
}
export interface HevcPps {
  readonly id:number;readonly spsId:number;readonly sps:HevcSps;readonly data:Uint8Array;readonly dependentSliceSegments:boolean;readonly outputFlagPresent:boolean;
  readonly numExtraSliceHeaderBits:number;readonly tilesEnabled:boolean;readonly entropyCodingSync:boolean;
}

/** decode_profile_tier_level: null for "PTL information too short". */
function profileTierLevel(gb:BitReader):HevcPtl|null{
  if(gb.left()<2+1+5+32+4+43+1)return null;
  const profileSpace=gb.bits(2),tierFlag=gb.bit();let profileIdc=gb.bits(5),flags=0;
  for(let i=0;i<32;i++){const flag=gb.bit();flags=(flags|(flag<<(31-i)))>>>0;if(profileIdc===0&&i>0&&flag)profileIdc=i;}
  gb.skip(4);
  const check=(idc:number)=>profileIdc===idc||((flags>>>(31-idc))&1)===1;
  if(check(4)||check(5)||check(6)||check(7)||check(8)||check(9)||check(10)){gb.skip(9);gb.skip(check(5)||check(9)||check(10)?34:34);}
  else if(check(2)){gb.skip(7);gb.skip(1);gb.skip(35);}
  else gb.skip(43);
  gb.skip(1);
  return {profileSpace,tierFlag,profileIdc,compatibilityFlags:flags,levelIdc:0};
}
/** parse_ptl: null for the PTL errors. */
function parsePtl(gb:BitReader,maxSubLayers:number):HevcPtl|null{
  const general=profileTierLevel(gb);
  if(!general||gb.left()<8+(maxSubLayers-1>0?16:0))return null;
  const levelIdc=gb.bits(8),profilePresent:number[]=[],levelPresent:number[]=[];
  for(let i=0;i<maxSubLayers-1;i++){profilePresent.push(gb.bit());levelPresent.push(gb.bit());}
  if(maxSubLayers-1>0)for(let i=maxSubLayers-1;i<8;i++)gb.skip(2);
  for(let i=0;i<maxSubLayers-1;i++){
    if(profilePresent[i]&&!profileTierLevel(gb))return null;
    if(levelPresent[i]){if(gb.left()<8)return null;gb.skip(8);}
  }
  return {...general,levelIdc};
}
function sublayerHrd(gb:BitReader,nbCpb:number,subpic:boolean){for(let i=0;i<nbCpb;i++){gb.ueLong();gb.ueLong();if(subpic){gb.ueLong();gb.ueLong();}gb.bit();}}
/** decode_hrd: false for an invalid cpb count. */
function decodeHrd(gb:BitReader,commonInfPresent:boolean,maxSublayers:number):boolean{
  let nal=0,vcl=0,subpic=0;
  if(commonInfPresent){
    nal=gb.bit();vcl=gb.bit();
    if(nal||vcl){subpic=gb.bit();if(subpic){gb.skip(8);gb.skip(5);gb.skip(1);gb.skip(5);}gb.skip(4);gb.skip(4);if(subpic)gb.skip(4);gb.skip(5);gb.skip(5);gb.skip(5);}
  }
  const cpbCount=new Array<number>(maxSublayers).fill(0);
  for(let i=0;i<maxSublayers;i++){
    const general=gb.bit();let within=0,lowDelay=0;
    if(!general)within=gb.bit();
    if(within||general)gb.ueLong();else lowDelay=gb.bit();
    if(!lowDelay){const count=gb.ueLong();if(count>31)return false;cpbCount[i]=count;}
    if(nal)sublayerHrd(gb,cpbCount[i]!+1,!!subpic);
    if(vcl)sublayerHrd(gb,cpbCount[i]!+1,!!subpic);
  }
  return true;
}

/** HEVCParamSets with the parser's and decoder's decode functions (layer 0 only). */
export class HevcParamSets {
  readonly vps=new Map<number,HevcVps>();readonly sps=new Map<number,HevcSps>();readonly pps=new Map<number,HevcPps>();
  private removeSps(id:number){if(this.sps.has(id)){for(const [key,pps]of this.pps)if(pps.spsId===id)this.pps.delete(key);this.sps.delete(id);}}
  private removeVps(id:number){if(this.vps.has(id)){for(const [key,sps]of this.sps)if(sps.vpsId===id)this.removeSps(key);this.vps.delete(id);}}

  /** ff_hevc_decode_nal_vps on a NAL whose 16-bit header was read; false where it returns an error (nothing stored). */
  decodeVps(gb:BitReader,bytes:Uint8Array,base:number):boolean{
    const id=gb.bits(4),data=setData(gb,bytes,base),old=this.vps.get(id);
    if(old&&equal(old.data,data))return true;
    const internal=gb.bit(),available=gb.bit();
    // AVERROR_PATCHWELCOME: the base layer is external.
    if(!internal||!available)return false;
    const maxLayers=gb.bits(6)+1,maxSubLayers=gb.bits(3)+1;gb.bit();
    if(gb.bits(16)!==0xffff)return false;
    if(maxSubLayers>HEVC_MAX_SUB_LAYERS)return false;
    if(!parsePtl(gb,maxSubLayers))return false;
    const orderingInfo=gb.bit();
    for(let i=orderingInfo?0:maxSubLayers-1;i<maxSubLayers;i++){
      const dpb=(gb.ueLong()+1)>>>0;gb.ueLong();gb.ueLong();
      if(dpb>HEVC_MAX_DPB_SIZE||!dpb)return false;
    }
    const maxLayerId=gb.bits(6),numLayerSets=(gb.ueLong()+1)>>>0;
    if(numLayerSets<1||numLayerSets>1024||(numLayerSets-1)*(maxLayerId+1)>gb.left())return false;
    if(numLayerSets>1)gb.skip(maxLayerId+1);
    if(numLayerSets>2)gb.skip((numLayerSets-2)*(maxLayerId+1));
    const timingInfo=gb.bit()===1;let numUnitsInTick=0,timeScale=0;
    if(timingInfo){
      numUnitsInTick=gb.long(32);timeScale=gb.long(32);
      if(gb.bit())gb.ueLong();
      const hrdCount=gb.ueLong();
      if(hrdCount>numLayerSets)return false;
      for(let i=0;i<hrdCount;i++){gb.ueLong();const common=i?gb.bit()===1:true;decodeHrd(gb,common,maxSubLayers);}
    }
    if(maxLayers>1&&gb.bit())refuse('HEVC VPS extensions (multi-layer streams) are not supported');
    // Overread VPS: only an error when a VPS with this id exists already.
    if(gb.left()<0&&this.vps.has(id))return false;
    this.removeVps(id);
    this.vps.set(id,Object.freeze({id,data,maxSubLayers,timingInfo,numUnitsInTick,timeScale}));
    return true;
  }

  /**
   * ff_hevc_decode_nal_sps (nuh_layer_id 0); false where it returns an error (nothing stored). apply_defdispwin (1 in the
   * parser, 0 in the decoder) only matters with a VUI default display window, which the VUI reader refuses.
   */
  decodeSps(gb:BitReader,bytes:Uint8Array,base:number):boolean{
    const data=setData(gb,bytes,base),sps=parseSps(gb,data,this.vps);
    if(!sps)return false;
    const old=this.sps.get(sps.id);
    if(old&&equal(old.data,sps.data))return true;
    this.removeSps(sps.id);this.sps.set(sps.id,sps);
    return true;
  }

  /** ff_hevc_decode_nal_pps; false where it returns an error (nothing stored). */
  decodePps(gb:BitReader,bytes:Uint8Array,base:number):boolean{
    const data=setData(gb,bytes,base),id=gb.ueLong();
    if(id>=HEVC_MAX_PPS_COUNT)return false;
    const old=this.pps.get(id);
    if(old&&equal(old.data,data))return true;
    const spsId=gb.ueLong();
    if(spsId>=HEVC_MAX_SPS_COUNT)return false;
    const sps=this.sps.get(spsId);if(!sps)return false;
    const dependentSliceSegments=gb.bit()===1,outputFlagPresent=gb.bit()===1,numExtraSliceHeaderBits=gb.bits(3);
    gb.bit();gb.bit();
    const l0=gb.ue31()+1,l1=gb.ue31()+1;
    if(l0>=HEVC_MAX_REFS||l1>=HEVC_MAX_REFS)return false;
    gb.se();gb.bit();const transformSkip=gb.bit();
    const cuQpDelta=gb.bit();let depth=0;if(cuQpDelta)depth=gb.ueLong()|0;
    if(depth<0||depth>sps.log2CtbSize-sps.log2MinCbSize)return false;
    const cb=gb.se();if(cb< -12||cb>12)return false;
    const cr=gb.se();if(cr< -12||cr>12)return false;
    gb.bit();gb.bit();gb.bit();gb.bit();
    const tilesEnabled=gb.bit()===1,entropyCodingSync=gb.bit()===1;
    if(tilesEnabled){
      const columns=gb.ue(),rows=gb.ue();
      if(columns<0||columns>=sps.ctbWidth)return false;
      if(rows<0||rows>=sps.ctbHeight)return false;
      const uniform=gb.bit();
      if(!uniform){
        let sum=0;for(let i=0;i<columns;i++)sum+=(gb.ueLong()+1)>>>0;if(sum>=sps.ctbWidth)return false;
        sum=0;for(let i=0;i<rows;i++)sum+=(gb.ueLong()+1)>>>0;if(sum>=sps.ctbHeight)return false;
      }
      gb.bit();
    }
    gb.bit();
    if(gb.bit()){gb.bit();const disable=gb.bit();if(!disable){const beta=gb.se(),tc=gb.se();if(beta< -6||beta>6||tc< -6||tc>6)return false;}}
    if(gb.bit()&&!scalingListData(gb))return false;
    gb.bit();
    const merge=gb.ueLong();if(merge>sps.log2CtbSize)return false;
    gb.bit();
    if(gb.bit()){
      const range=gb.bit(),multilayer=gb.bit(),threeD=gb.bit(),scc=gb.bit();gb.skip(4);
      if(multilayer||threeD||scc)refuse('HEVC PPS multilayer, 3D and SCC extensions are not supported');
      if(sps.ptl.profileIdc>=AV_PROFILE_HEVC_REXT&&range&&!ppsRangeExtensions(gb,!!transformSkip,sps))return false;
    }
    this.pps.set(id,Object.freeze({id,spsId,sps,data,dependentSliceSegments,outputFlagPresent,numExtraSliceHeaderBits,tilesEnabled,entropyCodingSync}));
    return true;
  }
}

function ppsRangeExtensions(gb:BitReader,transformSkip:boolean,sps:HevcSps):boolean{
  if(transformSkip)gb.ue31();
  gb.bit();
  if(gb.bit()){gb.ue31();const len=gb.ue31();if(len>5)return false;for(let i=0;i<=len;i++){gb.se();gb.se();}}
  const luma=gb.ue31(),chroma=gb.ue31();
  return !(luma>Math.max(sps.bitDepth-10,0)||chroma>Math.max(sps.bitDepthChroma-10,0));
}

/** scaling_list_data: only the failure conditions matter here. */
function scalingListData(gb:BitReader):boolean{
  for(let sizeId=0;sizeId<4;sizeId++)for(let matrixId=0;matrixId<6;matrixId+=sizeId===3?3:1){
    if(!gb.bit()){
      let delta=gb.ueLong();
      if(delta){delta=(delta*(sizeId===3?3:1))>>>0;if(matrixId<delta)return false;}
    }else{
      const coefNum=Math.min(64,1<<(4+(sizeId<<1)));
      if(sizeId>1){const dc=gb.se();if(dc< -7||dc>247)return false;}
      for(let i=0;i<coefNum;i++)gb.se();
    }
  }
  return true;
}

/** read_window: null when the window is invalid. */
function readWindow(gb:BitReader,chromaFormatIdc:number,w:number,h:number):HevcWindow|null{
  const horiz=SUB_WIDTH_C[chromaFormatIdc]!,vert=SUB_HEIGHT_C[chromaFormatIdc]!;
  const left=gb.ueLong()*horiz,right=gb.ueLong()*horiz,top=gb.ueLong()*vert,bottom=gb.ueLong()*vert;
  if(w<=left+right||h<=top+bottom)return null;
  return {left,right,top,bottom};
}
const ZERO_WINDOW:HevcWindow=Object.freeze({left:0,right:0,top:0,bottom:0});

/** map_pixel_format: the pixel format name, null for an unsupported bit depth. */
function pixelFormat(bitDepth:number,chromaFormatIdc:number):string|null{
  const suffix=bitDepth===8?'':bitDepth===9||bitDepth===10||bitDepth===12?`${bitDepth}le`:null;
  if(suffix===null)return null;
  if(chromaFormatIdc===0)return bitDepth===8?'gray':`gray${suffix}`;
  return `yuv${['','420','422','444'][chromaFormatIdc]}p${suffix}`;
}

interface Rps {numDeltaPocs:number;deltaPoc:number[]}
/** ff_hevc_decode_short_term_rps for the SPS (is_slice_header 0): false on an error. */
function shortTermRps(gb:BitReader,sets:Rps[],index:number):boolean{
  let predict=0;
  if(index>0)predict=gb.bit();
  if(predict){
    const ref=sets[index-1]!;gb.bit();const abs=(gb.ueLong()+1)>>>0;
    if(abs>32768)return false;
    let k=0;const deltas:number[]=[];
    for(let i=0;i<=ref.numDeltaPocs;i++){const used=gb.bit();let use=0;if(!used)use=gb.bit();if(used||use){deltas.push(0);k++;}}
    if(k>=32)return false;
    sets.push({numDeltaPocs:k,deltaPoc:deltas});
    return true;
  }
  const negative=gb.ueLong(),positive=gb.ueLong();
  if(negative>=HEVC_MAX_REFS||positive>=HEVC_MAX_REFS)return false;
  for(let i=0;i<negative;i++){const d=(gb.ueLong()+1)>>>0;if(d<1||d>32768)return false;gb.bit();}
  for(let i=0;i<positive;i++){const d=(gb.ueLong()+1)>>>0;if(d<1||d>32768)return false;gb.bit();}
  sets.push({numDeltaPocs:negative+positive,deltaPoc:[]});
  return true;
}

interface VuiResult {vui:HevcVui;pixFmt:string}
/** decode_vui with its alternate-syntax retries. */
function decodeVui(gb:BitReader,chromaFormatIdc:number,maxSubLayers:number,pixFmt:string):VuiResult{
  let sar={num:0,den:1};
  if(gb.bit()){
    const idc=gb.bits(8);
    if(idc<PIXEL_ASPECT.length)sar={num:PIXEL_ASPECT[idc]![0],den:PIXEL_ASPECT[idc]![1]};
    else if(idc===255){const num=gb.bits(16),den=gb.bits(16);sar=num&&den?{num,den}:{num:0,den:1};}
  }
  if(gb.bit())gb.bit();
  const videoSignalType=gb.bit()===1;let fullRange=false,colourDescription=false,colourPrimaries=2,transfer=2,matrix=2;
  if(videoSignalType){
    gb.skip(3);fullRange=gb.bit()===1;colourDescription=gb.bit()===1;
    if(colourDescription){colourPrimaries=gb.bits(8);transfer=gb.bits(8);matrix=gb.bits(8);}
  }
  const chromaLocInfo=gb.bit()===1;let chromaSampleLocTop=0;
  if(chromaLocInfo){chromaSampleLocTop=gb.ue31();gb.ue31();}
  if(videoSignalType){
    if(fullRange&&pixFmt==='yuv420p')pixFmt='yuvj420p';
    if(colourDescription)refuse('HEVC streams with a VUI colour description are not supported');
  }
  gb.bit();gb.bit();
  if(gb.bit())refuse('HEVC streams with VUI frame_field_info_present_flag (picture timing SEI picture structures) are not supported');
  const backup=gb.copy();
  let defaultDisplayWindow=0;
  if(gb.left()>=68&&(gb.copy().bits(21))===0x100000)defaultDisplayWindow=0;
  else defaultDisplayWindow=gb.bit();
  if(defaultDisplayWindow)refuse('HEVC streams with a VUI default display window are not supported');
  let alt=false,timingInfo=false,numUnitsInTick=0,timeScale=0,hrd=false,bitstreamRestriction=false,minSpatialSegmentation=0,reader=gb;
  for(;;){
    timingInfo=reader.bit()===1;numUnitsInTick=0;timeScale=0;hrd=false;bitstreamRestriction=false;minSpatialSegmentation=0;
    if(timingInfo){
      if(reader.left()<66&&!alt){reader=backup.copy();alt=true;continue;}
      numUnitsInTick=reader.long(32);timeScale=reader.long(32);
      if(reader.bit())reader.ueLong();
      hrd=reader.bit()===1;
      if(hrd)decodeHrd(reader,true,maxSubLayers);
    }
    bitstreamRestriction=reader.bit()===1;
    if(bitstreamRestriction){
      if(reader.left()<8&&!alt){reader=backup.copy();alt=true;continue;}
      reader.bit();reader.bit();reader.bit();minSpatialSegmentation=reader.ueLong();reader.ueLong();reader.ueLong();reader.ueLong();reader.ueLong();
    }
    if(reader.left()<1&&!alt){reader=backup.copy();alt=true;continue;}
    break;
  }
  if(alt)refuse('HEVC streams whose VUI needs the alternate-syntax retry are not supported');
  gb.index=reader.index;
  return {pixFmt,vui:Object.freeze({sar:Object.freeze(sar),videoSignalType,fullRange,colourDescription,colourPrimaries,transfer,matrix,chromaLocInfo,chromaSampleLocTop,timingInfo,numUnitsInTick,timeScale,hrd,bitstreamRestriction,minSpatialSegmentation})};
}
const NO_VUI:HevcVui=Object.freeze({sar:Object.freeze({num:0,den:1}),videoSignalType:false,fullRange:false,colourDescription:false,colourPrimaries:2,transfer:2,matrix:2,chromaLocInfo:false,chromaSampleLocTop:0,timingInfo:false,numUnitsInTick:0,timeScale:0,hrd:false,bitstreamRestriction:false,minSpatialSegmentation:0});

/** ff_hevc_parse_sps for nuh_layer_id 0 against the stored VPS list; null where it returns an error. */
function parseSps(gb:BitReader,data:Uint8Array,vpsList:ReadonlyMap<number,HevcVps>):HevcSps|null{
  const vpsId=gb.bits(4),vps=vpsList.get(vpsId);
  if(!vps)return null;
  const maxSubLayers=gb.bits(3)+1;
  if(maxSubLayers>vps.maxSubLayers)return null;
  const temporalIdNesting=gb.bit(),ptl=parsePtl(gb,maxSubLayers);
  if(!ptl)return null;
  const id=gb.ueLong();
  if(id>=HEVC_MAX_SPS_COUNT)return null;
  let chromaFormatIdc=gb.ueLong();
  if(chromaFormatIdc>3)return null;
  let separateColourPlane=false;
  if(chromaFormatIdc===3)separateColourPlane=gb.bit()===1;
  if(separateColourPlane)chromaFormatIdc=0;
  const width=gb.ueLong(),height=gb.ueLong();
  // av_image_check_size(w, h, 0): positive and (w + 128) * (h + 128) < INT_MAX / 8.
  if(!width||!height||width>=INT_MAX-128||height>=INT_MAX-128||(width+128)*(height+128)>=Math.floor(INT_MAX/8))return null;
  let confWin=ZERO_WINDOW;
  if(gb.bit()){const window=readWindow(gb,chromaFormatIdc,width,height);if(!window)return null;confWin=window;}
  const bitDepth=gb.ue31()+8;if(bitDepth>16)return null;
  const bitDepthChroma=gb.ue31()+8;if(bitDepthChroma>16)return null;
  if(chromaFormatIdc&&bitDepthChroma!==bitDepth)return null;
  let outputWindow=confWin;
  let pixFmt=pixelFormat(bitDepth,chromaFormatIdc);
  if(pixFmt===null)return null;
  const log2MaxPocLsb=gb.ueLong()+4;
  if(log2MaxPocLsb>16)return null;
  const orderingInfo=gb.bit(),start=orderingInfo?0:maxSubLayers-1,reorder=new Array<number>(maxSubLayers).fill(0);
  for(let i=start;i<maxSubLayers;i++){
    let dpb=(gb.ueLong()+1)>>>0;const numReorder=gb.ueLong();gb.ueLong();
    if(dpb>HEVC_MAX_DPB_SIZE)return null;
    if(numReorder>dpb-1){if(numReorder>HEVC_MAX_DPB_SIZE-1)return null;dpb=numReorder+1;}
    reorder[i]=numReorder;
  }
  if(!orderingInfo)for(let i=0;i<start;i++)reorder[i]=reorder[start]!;
  const log2MinCbSize=gb.ueLong()+3,diffCb=gb.ueLong(),log2MinTb=gb.ueLong()+2,diffTb=gb.ueLong(),log2MaxTrafo=diffTb+log2MinTb;
  if(log2MinCbSize<3||log2MinCbSize>30)return null;
  if(diffCb>30)return null;
  if(log2MinTb>=log2MinCbSize||log2MinTb<2)return null;
  if(diffTb>30)return null;
  const depthInter=gb.ueLong(),depthIntra=gb.ueLong();
  if(gb.bit()){if(gb.bit()&&!scalingListData(gb))return null;}
  gb.bit();gb.bit();
  if(gb.bit()){
    const pcmDepth=gb.bits(4)+1,pcmDepthChroma=gb.bits(4)+1;gb.ueLong();gb.ueLong();
    if(Math.max(pcmDepth,pcmDepthChroma)>bitDepth)return null;
    gb.bit();
  }
  const nbStRps=gb.ueLong();
  if(nbStRps>HEVC_MAX_SHORT_TERM_REF_PIC_SETS)return null;
  const sets:Rps[]=[];
  for(let i=0;i<nbStRps;i++)if(!shortTermRps(gb,sets,i))return null;
  if(gb.bit()){
    const count=gb.ueLong();
    if(count>HEVC_MAX_LONG_TERM_REF_PICS)return null;
    for(let i=0;i<count;i++){gb.skip(log2MaxPocLsb);gb.bit();}
  }
  gb.bit();gb.bit();
  const vuiPresent=gb.bit()===1;let vui=NO_VUI;
  if(vuiPresent){const result=decodeVui(gb,chromaFormatIdc,maxSubLayers,pixFmt);vui=result.vui;pixFmt=result.pixFmt;}
  if(gb.bit()){
    const range=gb.bit(),multilayer=gb.bit(),threeD=gb.bit(),scc=gb.bit();gb.skip(4);
    if(range)gb.skip(9);
    if(multilayer)gb.skip(1);
    if(threeD){for(let i=0;i<=1;i++){gb.skip(2);if(i===0){gb.ueLong();gb.skip(4);}else{gb.skip(1);gb.ueLong();gb.skip(5);}}}
    if(scc){
      gb.bit();
      if(gb.bit()){
        gb.ue();gb.ue();
        if(gb.bit()){
          const count=gb.ue()+1;
          if(count>HEVC_MAX_PALETTE_PREDICTOR_SIZE)return null;
          const comps=chromaFormatIdc?3:1;
          for(let comp=0;comp<comps;comp++){const depth=comp?bitDepthChroma:bitDepth;for(let i=0;i<count;i++)gb.skip(depth);}
        }
      }
      gb.skip(3);
    }
  }
  if(outputWindow.left+outputWindow.right>=width||outputWindow.top+outputWindow.bottom>=height){
    // "Invalid cropping offsets": the whole surface is displayed.
    outputWindow=ZERO_WINDOW;
  }
  const log2CtbSize=log2MinCbSize+diffCb;
  if(log2CtbSize>HEVC_MAX_LOG2_CTB_SIZE)return null;
  if(log2CtbSize<4)return null;
  const ctbWidth=(width+(1<<log2CtbSize)-1)>>log2CtbSize,ctbHeight=(height+(1<<log2CtbSize)-1)>>log2CtbSize;
  if(width&((1<<log2MinCbSize)-1)||height&((1<<log2MinCbSize)-1))return null;
  if(depthInter>log2CtbSize-log2MinTb)return null;
  if(depthIntra>log2CtbSize-log2MinTb)return null;
  if(log2MaxTrafo>Math.min(log2CtbSize,5))return null;
  if(gb.left()<0)return null;
  const sps:HevcSps=Object.freeze({id,vpsId,vps,data,maxSubLayers,temporalIdNesting,ptl,chromaFormatIdc,separateColourPlane,width,height,outputWindow,bitDepth,bitDepthChroma,pixFmt,log2MaxPocLsb,numReorderPics:Object.freeze(reorder),log2MinCbSize,log2CtbSize,ctbWidth,ctbHeight,vuiPresent,vui});
  return sps;
}

/** ff_hevc_compute_poc2. */
export function hevcComputePoc(log2MaxPocLsb:number,pocTid0:number,pocLsb:number,nalType:number):number{
  const max=1<<log2MaxPocLsb,prevLsb=pocTid0%max,prevMsb=pocTid0-prevLsb;
  let msb:number;
  if(pocLsb<prevLsb&&prevLsb-pocLsb>=max/2)msb=prevMsb+max;
  else if(pocLsb>prevLsb&&pocLsb-prevLsb>max/2)msb=prevMsb-max;
  else msb=prevMsb;
  if(nalType===16||nalType===17||nalType===18)msb=0;
  return msb+pocLsb;
}
