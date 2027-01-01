// SPDX-License-Identifier: LGPL-2.1-or-later
// Codec parsers for MPEG-TS elementary streams, adapted from FFmpeg 9.0.2 at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/parser.c
// (av_parser_parse2, ff_fetch_timestamp, ff_combine_frame), h264_parser.c
// (h264_find_frame_end, parse_nal_units without the MMCO scan), the SPS/PPS/SEI
// fields those read (h264_ps.c, h2645_vui.c, h264_sei.c, h2645_sei.c),
// h264_parse.c ff_h264_init_poc, mpegaudio_parser.c, mpegaudiodecheader.c
// ff_mpa_decode_header and the extract_extradata bitstream filter's H.264
// parameter-set extraction. Copyright (c) 2003 Fabrice Bellard, 2003 Michael
// Niedermayer. See ../NOTICE-MPEGTS.
import {MpegTsError} from './mpegts-input-ts.js';
const NOPTS=-(1n<<63n),PTS_NB=4;
export const END_NOT_FOUND=-100;
const unsupported=(message:string):never=>{throw new MpegTsError('unsupported',message);};
/** ParseContext with ff_combine_frame. state64 is kept as two 32-bit halves (hevc_find_frame_end reads it). */
export class ParseContext {
 buffer=new Uint8Array(0);index=0;lastIndex=0;overread=0;overreadIndex=0;state=0xffffffff;state64Hi=0xffffffff;state64Lo=0xffffffff;frameStartFound=false;
 /** pc->state64 = (pc->state64 << 8) | byte. */
 pushState64(byte:number){this.state64Hi=((this.state64Hi<<8)|(this.state64Lo>>>24))>>>0;this.state64Lo=((this.state64Lo<<8)|byte)>>>0;}
 private ensure(size:number){if(this.buffer.length<size){const next=new Uint8Array(Math.max(size,this.buffer.length*2));next.set(this.buffer);this.buffer=next;}}
 /** Returns the frame (or null when more data is needed) and the updated buffer view. */
 combine(next:number,buf:Uint8Array,size:number):{ok:boolean;buf:Uint8Array;size:number}{
  for(;this.overread>0;this.overread--)this.buffer[this.index++]=this.buffer[this.overreadIndex++]!;
  if(next>size)throw new MpegTsError('invalid-data','Parser frame end beyond input');
  if(!size&&next===END_NOT_FOUND)next=0;
  this.lastIndex=this.index;
  if(next===END_NOT_FOUND){this.ensure(size+this.index+64);this.buffer.set(buf.subarray(0,size),this.index);this.buffer.fill(0,this.index+size,this.index+size+64);this.index+=size;return {ok:false,buf,size};}
  const outSize=this.index+next;this.overreadIndex=outSize;let out=buf;
  if(this.index){this.ensure(next+this.index+64);if(next>-64){const copy=buf.subarray(0,Math.min(next+64,buf.length));this.buffer.set(copy,this.index);this.buffer.fill(0,this.index+copy.length,this.index+next+64);}this.index=0;out=this.buffer;}
  if(next< -8){this.overread+=-8-next;next=-8;}
  for(;next<0;next++){this.state=((this.state<<8)|this.buffer[this.lastIndex+next]!)>>>0;this.pushState64(this.buffer[this.lastIndex+next]!);this.overread++;}
  return {ok:true,buf:out,size:outSize};
 }
}
export interface ParserOutput {readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly pos:number}
export interface CodecParser {parse(parser:ParserState,buf:Uint8Array,size:number,flush:boolean):{next:number;out:Uint8Array|null;outSize:number}}
/** AVCodecParserContext timestamp bookkeeping. */
export class ParserState {
 curOffset=0;nextFrameOffset=0;frameOffset=0;fetched=false;fetchTimestamp=true;curFrameStart=0;
 readonly curFrameOffset=new Array<number>(PTS_NB).fill(0);readonly curFrameEnd=new Array<number>(PTS_NB).fill(0);readonly curFramePts=new Array<bigint>(PTS_NB).fill(0n);readonly curFrameDts=new Array<bigint>(PTS_NB).fill(0n);readonly curFramePos=new Array<number>(PTS_NB).fill(0);
 pts=NOPTS;dts=NOPTS;pos=-1;offset=0;
 keyFrame=-1;pictType:'I'|'P'|'B'|'S'|'SI'|'SP'|'BI'|'none'='I';repeatPict=0;fieldOrder=0;codedWidth=0;codedHeight=0;width=0;height=0;format:string|null=null;duration=0;
 constructor(readonly codec:CodecParser){}
 private fetch(off:number,remove:boolean,fuzzy:boolean){
  if(!fuzzy){this.dts=NOPTS;this.pts=NOPTS;this.pos=-1;this.offset=0;}
  for(let i=0;i<PTS_NB;i++){
   if(this.curOffset+off>=this.curFrameOffset[i]!&&(this.frameOffset<this.curFrameOffset[i]!||!this.frameOffset&&!this.nextFrameOffset)&&this.curFrameEnd[i]){
    if(!fuzzy||this.curFrameDts[i]!==NOPTS){this.dts=this.curFrameDts[i]!;this.pts=this.curFramePts[i]!;this.pos=this.curFramePos[i]!;this.offset=this.nextFrameOffset-this.curFrameOffset[i]!;}
    if(remove)this.curFrameOffset[i]=Infinity;
    if(this.curOffset+off<this.curFrameEnd[i]!)break;
   }
  }
 }
 /** av_parser_parse2: consumed byte count and the completed frame, if any. */
 parse2(buf:Uint8Array,pts:bigint,dts:bigint,pos:number):{consumed:number;out:Uint8Array|null}{
  if(!this.fetched){this.nextFrameOffset=this.curOffset=pos;this.fetched=true;}
  const size=buf.length;
  if(size===0)buf=new Uint8Array(64);
  else if(this.curOffset+size!==this.curFrameEnd[this.curFrameStart]){
   const i=(this.curFrameStart+1)&(PTS_NB-1);this.curFrameStart=i;this.curFrameOffset[i]=this.curOffset;this.curFrameEnd[i]=this.curOffset+size;this.curFramePts[i]=pts;this.curFrameDts[i]=dts;this.curFramePos[i]=pos;
  }
  if(this.fetchTimestamp){this.fetchTimestamp=false;this.fetch(0,false,false);}
  const result=this.codec.parse(this,buf,size,size===0);let index=result.next;
  const outSize=result.out?result.outSize:0;
  if(outSize){this.frameOffset=this.nextFrameOffset;this.nextFrameOffset=this.curOffset+index;this.fetchTimestamp=true;}
  if(index<0)index=0;this.curOffset+=index;
  return {consumed:index,out:outSize&&result.out?result.out.slice(0,outSize):null};
 }
}
/** Minimal RBSP bit reader with zero padding beyond the end (get_bits.h with padding). */
class Bits {
 pos=0;constructor(readonly data:Uint8Array,readonly bits=data.length*8){}
 bit():number{const p=this.pos++;return p>>3<this.data.length?(this.data[p>>3]!>>(7-(p&7)))&1:0;}
 read(n:number):number{let v=0;for(let i=0;i<n;i++)v=v*2+this.bit();return v;}
 left(){return this.bits-this.pos;}
 /** get_ue_golomb_long: unsigned 32-bit result. */
 ueLong():number{let zeros=0;while(zeros<32&&this.peekBit(zeros)===0)zeros++;if(zeros>=32){this.pos+=63;return 0xffffffff;}this.pos+=zeros;return (this.read(zeros+1)-1)>>>0;}
 private peekBit(offset:number){const p=this.pos+offset;return p>>3<this.data.length?(this.data[p>>3]!>>(7-(p&7)))&1:0;}
 ue(max=0xfffffffe):number{const v=this.ueLong();if(v>max)throw new MpegTsError('unsupported','H.264 Exp-Golomb value out of range');return v;}
 se():number{const v=this.ueLong();return v&1?(v+1)/2:-(v/2);}
}
/** ff_h2645_extract_rbsp for header parsing: emulation prevention removed. */
function rbsp(nal:Uint8Array):Uint8Array{const out=new Uint8Array(nal.length);let n=0,zeros=0;for(let i=0;i<nal.length;i++){const b=nal[i]!;if(zeros>=2&&b===3){zeros=0;continue;}out[n++]=b;zeros=b===0?zeros+1:0;}return out.subarray(0,n);}
export interface H264Sps {
 readonly id:number;readonly profileIdc:number;readonly constraintFlags:number;readonly levelIdc:number;readonly chromaFormatIdc:number;readonly bitDepth:number;readonly log2MaxFrameNum:number;readonly pocType:number;readonly log2MaxPocLsb:number;readonly deltaPicOrderAlwaysZero:boolean;readonly offsetForNonRefPic:number;readonly offsetForTopToBottomField:number;readonly offsetForRefFrame:readonly number[];readonly refFrameCount:number;readonly mbWidth:number;readonly mbHeight:number;readonly frameMbsOnly:boolean;readonly crop:{readonly left:number;readonly right:number;readonly top:number;readonly bottom:number};
 readonly timingInfo:boolean;readonly numUnitsInTick:number;readonly timeScale:number;readonly hrd:boolean;readonly picStructPresent:boolean;readonly bitstreamRestriction:boolean;readonly numReorderFrames:number;readonly videoSignalType:boolean;readonly fullRange:boolean;readonly colourDescription:boolean;readonly chromaLocation:number;readonly sar:{readonly num:number;readonly den:number};readonly raw:Uint8Array
}
export interface H264Pps {readonly id:number;readonly spsId:number;readonly picOrderPresent:boolean;readonly refCount:readonly [number,number];readonly weightedPred:boolean;readonly weightedBipredIdc:number;readonly redundantPicCntPresent:boolean}
const SAR:readonly (readonly [number,number])[]=[[0,1],[1,1],[12,11],[10,11],[16,11],[40,33],[24,11],[20,11],[32,11],[80,33],[18,11],[15,11],[64,33],[160,99],[4,3],[3,2],[2,1]];
function skipHrd(b:Bits){const count=b.ue(31)+1;b.read(8);for(let i=0;i<count;i++){b.ue();b.ue();b.read(1);}b.read(20);}
/** The SPS fields the parser and the stream parameters use (ff_h264_decode_seq_parameter_set order). */
export function parseH264Sps(nal:Uint8Array):H264Sps{
 const b=new Bits(rbsp(nal));b.read(8);const profileIdc=b.read(8),constraintFlags=b.read(8),levelIdc=b.read(8),id=b.ue(31);
 let chromaFormatIdc=1,bitDepth=8;
 if([100,110,122,244,44,83,86,118,128,138,139,134,135].includes(profileIdc)){
  chromaFormatIdc=b.ue(3);if(chromaFormatIdc===3)b.read(1);bitDepth=b.ue(6)+8;const chromaDepth=b.ue(6)+8;b.read(1);
  if(chromaDepth!==bitDepth)unsupported('H.264 streams with differing luma and chroma bit depths are not supported');
  if(b.read(1))for(let i=0;i<(chromaFormatIdc!==3?8:12);i++)if(b.read(1)){let last=8,next=8;for(let j=0;j<(i<6?16:64);j++){if(next)next=(last+b.se()+256)&255;if(next)last=next;}}
 }
 const log2MaxFrameNum=b.ue(12)+4,pocType=b.ue(2);let log2MaxPocLsb=0,deltaPicOrderAlwaysZero=false,offsetForNonRefPic=0,offsetForTopToBottomField=0;const offsetForRefFrame:number[]=[];
 if(pocType===0)log2MaxPocLsb=b.ue(12)+4;
 else if(pocType===1){deltaPicOrderAlwaysZero=!!b.read(1);offsetForNonRefPic=b.se();offsetForTopToBottomField=b.se();const length=b.ue(255);for(let i=0;i<length;i++)offsetForRefFrame.push(b.se());}
 const refFrameCount=b.ue(16);b.read(1);const mbWidth=b.ue(1048575)+1,mbMapHeight=b.ue(1048575)+1,frameMbsOnly=!!b.read(1);if(!frameMbsOnly)b.read(1);b.read(1);
 const mbHeight=mbMapHeight*(frameMbsOnly?1:2);
 let crop={left:0,right:0,top:0,bottom:0};
 if(b.read(1)){const l=b.ue(),r=b.ue(),t=b.ue(),bo=b.ue(),vsub=chromaFormatIdc===1?1:0,hsub=chromaFormatIdc===1||chromaFormatIdc===2?1:0,stepX=1<<hsub,stepY=(2-(frameMbsOnly?1:0))<<vsub;crop={left:l*stepX,right:r*stepX,top:t*stepY,bottom:bo*stepY};}
 let timingInfo=false,numUnitsInTick=0,timeScale=0,hrd=false,picStructPresent=false,bitstreamRestriction=false,numReorderFrames=0,videoSignalType=false,fullRange=false,colourDescription=false,chromaLocation=1,sar={num:0,den:1};
 if(b.read(1)){
  if(b.read(1)){const idc=b.read(8);if(idc===255){sar={num:b.read(16),den:b.read(16)};}else if(idc<SAR.length)sar={num:SAR[idc]![0],den:SAR[idc]![1]};else unsupported('H.264 reserved aspect ratio indicators are not supported');}
  if(b.read(1))b.read(1);
  videoSignalType=!!b.read(1);if(videoSignalType){b.read(3);fullRange=!!b.read(1);colourDescription=!!b.read(1);if(colourDescription)b.read(24);}
  if(b.read(1)){const top=b.ue(31);b.ue(31);chromaLocation=top<=5?top+1:0;}
  timingInfo=!!b.read(1);if(timingInfo){numUnitsInTick=b.read(32);timeScale=b.read(32);if(!numUnitsInTick||!timeScale)timingInfo=false;b.read(1);}
  const nal=!!b.read(1);if(nal)skipHrd(b);const vcl=!!b.read(1);if(vcl)skipHrd(b);hrd=nal||vcl;if(hrd)b.read(1);
  picStructPresent=!!b.read(1);bitstreamRestriction=!!b.read(1);
  if(bitstreamRestriction){b.read(1);b.ue();b.ue();b.ue();b.ue();numReorderFrames=b.ue(16);b.ue();}
 }
 return Object.freeze({id,profileIdc,constraintFlags,levelIdc,chromaFormatIdc,bitDepth,log2MaxFrameNum,pocType,log2MaxPocLsb,deltaPicOrderAlwaysZero,offsetForNonRefPic,offsetForTopToBottomField,offsetForRefFrame,refFrameCount,mbWidth,mbHeight,frameMbsOnly,crop,timingInfo,numUnitsInTick,timeScale,hrd,picStructPresent,bitstreamRestriction,numReorderFrames,videoSignalType,fullRange,colourDescription,chromaLocation,sar,raw:nal.slice()});
}
export function parseH264Pps(nal:Uint8Array):H264Pps{
 const b=new Bits(rbsp(nal));b.read(8);const id=b.ue(255),spsId=b.ue(31);b.read(1);const picOrderPresent=!!b.read(1),groups=b.ue(7)+1;
 if(groups>1)unsupported('H.264 slice groups (FMO) are not supported');
 const refCount:[number,number]=[b.ue(31)+1,b.ue(31)+1],weightedPred=!!b.read(1),weightedBipredIdc=b.read(2);b.se();b.se();b.se();b.read(1);b.read(1);const redundantPicCntPresent=!!b.read(1);
 return Object.freeze({id,spsId,picOrderPresent,refCount,weightedPred,weightedBipredIdc,redundantPicCntPresent});
}
const GOLOMB_TO_PICT:readonly ParserState['pictType'][]=['P','B','I','SP','SI','P','B','I','SP','SI'];
/** h264_parser.c state: parameter sets, POC context, find_frame_end history. */
export class H264Parser implements CodecParser {
 readonly pc=new ParseContext();readonly spsList=new Map<number,H264Sps>();readonly ppsList=new Map<number,H264Pps>();activeSps:H264Sps|null=null;
 private parseHistory:number[]=[];private parseLastMb=0;
 private poc={frameNum:0,prevFrameNum:0,frameNumOffset:0,prevFrameNumOffset:0,pocLsb:0,pocMsb:0,prevPocLsb:0,prevPocMsb:0,deltaPocBottom:0,deltaPoc:[0,0]};
 /** avctx fields the parser writes. */ framerate:{num:number;den:number}={num:0,den:1};profile=-99;level=-99;lastX264Build=-1;
 /** h264_find_frame_end for Annex B input. */
 findFrameEnd(buf:Uint8Array,size:number):number{
  let state=this.pc.state;if(state>13)state=7;let i=0;
  for(;i<size;i++){
   if(state===7){let k=i;while(k<size&&buf[k])k++;i=k;if(i<size)state=2;}
   else if(state<=2){if(buf[i]===1)state^=5;else if(buf[i])state=7;else state>>=1;}
   else if(state<=5){
    const type=buf[i]!&0x1f;
    if(type===6||type===7||type===8||type===9){if(this.pc.frameStartFound){i++;return this.found(i,state);}}
    else if(type===1||type===2||type===5){state+=8;continue;}
    state=7;
   }else{
    this.parseHistory.push(buf[i]!);
    const history=new Uint8Array(this.parseHistory),b=new Bits(history),mb=b.ueLong();
    if(b.left()>0||this.parseHistory.length>5){
     const last=this.parseLastMb;this.parseLastMb=mb;
     if(this.pc.frameStartFound){if(mb<=last){i-=this.parseHistory.length-1;this.parseHistory=[];return this.found(i,state);}}
     else this.pc.frameStartFound=true;
     this.parseHistory=[];state=7;
    }
   }
  }
  this.pc.state=state;return END_NOT_FOUND;
 }
 private found(i:number,state:number){this.pc.state=7;this.pc.frameStartFound=false;return i-(state&5);}
 parse(s:ParserState,buf:Uint8Array,size:number):{next:number;out:Uint8Array|null;outSize:number}{
  const next=this.findFrameEnd(buf,size),combined=this.pc.combine(next,buf,size);
  if(!combined.ok)return {next:size,out:null,outSize:0};
  if(next<0&&next!==END_NOT_FOUND){const at=this.pc.lastIndex+next;this.findFrameEnd(this.pc.buffer.subarray(at,at-next),-next);}
  this.parseNalUnits(s,combined.buf.subarray(0,combined.size));
  return {next,out:combined.buf,outSize:combined.size};
 }
 /** parse_nal_units: key frame, picture type and structure, dimensions, profile/level and the SPS frame rate. */
 parseNalUnits(s:ParserState,buf:Uint8Array){
  s.pictType='I';s.keyFrame=0;let recovery=-1,x264Build=-1;
  const units=splitAnnexB(buf);
  for(const unit of units){
   const type=unit[0]!&0x1f,refIdc=(unit[0]!>>5)&3;
   if(type===7){const sps=parseH264Sps(unit);this.spsList.set(sps.id,sps);}
   else if(type===8){const pps=parseH264Pps(unit);if(!this.spsList.has(pps.spsId))continue;this.ppsList.set(pps.id,pps);}
   else if(type===6){const sei=parseSei(rbsp(unit));if(sei.recovery!==null)recovery=sei.recovery;if(sei.x264!==null)x264Build=sei.x264;}
   else if(type===5||type===1){
    if(type===5){s.keyFrame=1;this.poc.prevFrameNum=0;this.poc.prevFrameNumOffset=0;this.poc.prevPocMsb=0;this.poc.prevPocLsb=0;}
    const b=new Bits(rbsp(unit.subarray(0,type===5||refIdc===0?Math.min(unit.length,60):Math.min(unit.length,1000))));b.read(8);
    b.ueLong();const sliceType=b.ue(31);s.pictType=GOLOMB_TO_PICT[sliceType%5]!;
    if(recovery>=0)s.keyFrame=1;
    const ppsId=b.ueLong();if(ppsId>=256)return;const pps=this.ppsList.get(ppsId);if(!pps)return;
    const sps=this.spsList.get(pps.spsId)!;this.activeSps=sps;
    if(sps.refFrameCount<=1&&pps.refCount[0]<=1&&s.pictType==='I')s.keyFrame=1;
    this.poc.frameNum=b.read(sps.log2MaxFrameNum);
    s.codedWidth=16*sps.mbWidth;s.codedHeight=16*sps.mbHeight;s.width=s.codedWidth-(sps.crop.right+sps.crop.left);s.height=s.codedHeight-(sps.crop.top+sps.crop.bottom);if(s.width<=0||s.height<=0){s.width=s.codedWidth;s.height=s.codedHeight;}
    s.format=sps.bitDepth===8&&sps.chromaFormatIdc<=1?'yuv420p':sps.bitDepth===8&&sps.chromaFormatIdc===2?'yuv422p':sps.bitDepth===8?'yuv444p':null;
    this.profile=h264Profile(sps);this.level=sps.levelIdc;
    if(!sps.frameMbsOnly)unsupported('Interlaced H.264 (frame_mbs_only_flag = 0) is not supported');
    // Picture timing SEI (HRD delays, pic_struct) changes parser timestamps and durations; the reorder depth needs the VUI restriction.
    if(sps.hrd)unsupported('H.264 streams with HRD parameters (picture timing SEI) are not supported');
    if(sps.picStructPresent)unsupported('H.264 streams with pic_struct_present_flag are not supported');
    if(!sps.bitstreamRestriction)unsupported('H.264 streams without VUI bitstream_restriction (max_num_reorder_frames) are not supported');
    if(type===5)b.ueLong();
    if(sps.pocType===0){this.poc.pocLsb=b.read(sps.log2MaxPocLsb);if(pps.picOrderPresent)this.poc.deltaPocBottom=b.se();}
    if(sps.pocType===1&&!sps.deltaPicOrderAlwaysZero){this.poc.deltaPoc[0]=b.se();if(pps.picOrderPresent)this.poc.deltaPoc[1]=b.se();}
    const field=this.initPoc(sps,refIdc);
    // Without an MMCO scan the prev_* values assume no memory_management_control_operation 5.
    this.poc.prevFrameNum=this.poc.frameNum;this.poc.prevFrameNumOffset=this.poc.frameNumOffset;if(refIdc){this.poc.prevPocMsb=this.poc.pocMsb;this.poc.prevPocLsb=this.poc.pocLsb;}
    s.repeatPict=1;
    s.fieldOrder=field[0]<field[1]?2:field[0]>field[1]?3:1;
    if(sps.timingInfo){
     if(x264Build>=0&&x264Build<44)unsupported('H.264 streams from x264 builds before 44 (doubled SPS time scale) are not supported');
     const reduced=reduce(sps.timeScale,sps.numUnitsInTick*2,1<<30);this.framerate={num:reduced.num,den:reduced.den};
    }
    this.lastX264Build=x264Build;
    return;
   }else if(type===2||type===3||type===4)unsupported('H.264 data partitioning is not supported');
  }
 }
 private initPoc(sps:H264Sps,refIdc:number):[number,number]{
  const p=this.poc,maxFrameNum=2**sps.log2MaxFrameNum;p.frameNumOffset=p.prevFrameNumOffset;if(p.frameNum<p.prevFrameNum)p.frameNumOffset+=maxFrameNum;
  if(sps.pocType===0){
   const maxLsb=2**sps.log2MaxPocLsb;if(p.prevPocLsb<0)p.prevPocLsb=p.pocLsb;
   if(p.pocLsb<p.prevPocLsb&&p.prevPocLsb-p.pocLsb>=maxLsb/2)p.pocMsb=p.prevPocMsb+maxLsb;else if(p.pocLsb>p.prevPocLsb&&p.prevPocLsb-p.pocLsb< -maxLsb/2)p.pocMsb=p.prevPocMsb-maxLsb;else p.pocMsb=p.prevPocMsb;
   const top=p.pocMsb+p.pocLsb;return [top,top+p.deltaPocBottom];
  }
  if(sps.pocType===1){
   const cycle=sps.offsetForRefFrame.length;let abs=cycle?p.frameNumOffset+p.frameNum:0;if(refIdc===0&&abs>0)abs--;
   const perCycle=sps.offsetForRefFrame.reduce((a,v)=>a+v,0);let expected=0;
   if(abs>0){const count=Math.trunc((abs-1)/cycle),inCycle=(abs-1)%cycle;expected=count*perCycle;for(let i=0;i<=inCycle;i++)expected+=sps.offsetForRefFrame[i]!;}
   if(refIdc===0)expected+=sps.offsetForNonRefPic;
   const top=expected+p.deltaPoc[0]!;return [top,top+sps.offsetForTopToBottomField+p.deltaPoc[1]!];
  }
  let poc=2*(p.frameNumOffset+p.frameNum);if(!refIdc)poc--;return [poc,poc];
 }
}
/** ff_h264_get_profile */
export function h264Profile(sps:H264Sps):number{let profile=sps.profileIdc;if(profile===66)profile|=sps.constraintFlags&(1<<6)?0x200:0;else if(profile===110||profile===122||profile===244)profile|=sps.constraintFlags&(1<<4)?0x800:0;return profile;}
export function reduce(num:number,den:number,max:number):{num:number;den:number}{
 // av_reduce with continued fractions.
 let a0n=0n,a0d=1n,a1n=1n,a1d=0n,n=BigInt(num),d=BigInt(den);const M=BigInt(max),sign=(n<0n)!==(d<0n);if(n<0n)n=-n;if(d<0n)d=-d;
 const g=(()=>{let x=n,y=d;while(y){[x,y]=[y,x%y];}return x;})();if(g){n/=g;d/=g;}
 if(n<=M&&d<=M){a1n=n;a1d=d;d=0n;}
 while(d){const x=n/d,nextDen=n-d*x,a2n=x*a1n+a0n,a2d=x*a1d+a0d;if(a2n>M||a2d>M){let xx=x;if(a1n)xx=(M-a0n)/a1n;if(a1d)xx=xx<(M-a0d)/a1d?xx:(M-a0d)/a1d;if(d*(2n*xx*a1d+a0d)>n*a1d)[a1n,a1d]=[xx*a1n+a0n,xx*a1d+a0d];break;}a0n=a1n;a0d=a1d;a1n=a2n;a1d=a2d;n=d;d=nextDen;}
 return {num:Number(sign?-a1n:a1n),den:Number(a1d)};
}
/** SEI messages the parser reads: recovery_frame_cnt and the x264 build. */
function parseSei(data:Uint8Array):{recovery:number|null;x264:number|null}{
 let at=1,recovery:number|null=null,x264:number|null=null;
 while(data.length-at>2&&(data[at]!|data[at+1]!)){
  let type=0,size=0;do{if(at>=data.length)return {recovery,x264};type+=data[at]!;}while(data[at++]===255);
  do{if(at>=data.length)return {recovery,x264};size+=data[at]!;}while(data[at++]===255);
  if(size>data.length-at)return {recovery,x264};
  const payload=data.subarray(at,at+size);
  if(type===6){const b=new Bits(payload),count=b.ueLong();if(count>=1<<16)return {recovery,x264};recovery=count;}
  else if(type===5){if(size<16)return {recovery,x264};const text=String.fromCharCode(...payload.subarray(16,Math.min(size,80))),match=/^x264\s*-\s*core\s*([+-]?\d+)/.exec(text);if(match){const build=Number.parseInt(match[1]!,10);if(build>0)x264=build;if(build===1&&text.startsWith('x264 - core 0000'))x264=67;}}
  at+=size;
 }
 return {recovery,x264};
}
/** NAL units of an Annex B buffer as the parser's find_start_code walk sees them (start code excluded). */
export function splitAnnexB(buf:Uint8Array):Uint8Array[]{
 const units:Uint8Array[]=[];let i=0,start=-1;
 while(i+2<buf.length){if(buf[i]===0&&buf[i+1]===0&&buf[i+2]===1){if(start>=0)units.push(buf.subarray(start,i));i+=3;start=i;}else i++;}
 if(start>=0&&start<buf.length)units.push(buf.subarray(start,buf.length));
 return units.map(unit=>{let end=unit.length;while(end>0&&unit[end-1]===0)end--;return unit.subarray(0,end);}).filter(unit=>unit.length>0);
}
/** extract_extradata for H.264: every SPS/PPS NAL with a 4-byte start code, when the packet has an SPS. */
export function extractH264Extradata(packet:Uint8Array):Uint8Array|null{
 const parts:Uint8Array[]=[];let hasSps=false,i=0,start=-1;const push=(end:number)=>{const nal=packet.subarray(start,end);const type=nal[0]!&0x1f;if(type===7||type===8){parts.push(nal);if(type===7)hasSps=true;}};
 while(i+2<packet.length){if(packet[i]===0&&packet[i+1]===0&&(packet[i+2]===1||packet[i+2]===2)){if(start>=0)push(i);if(packet[i+2]===2){start=-1;i+=3;continue;}i+=3;start=i;}else i++;}
 if(start>=0&&start<packet.length)push(packet.length);
 if(!hasSps)return null;
 const out=new Uint8Array(parts.reduce((n,p)=>n+p.length+4,0));let at=0;for(const part of parts){out.set([0,0,0,1],at);out.set(part,at+4);at+=part.length+4;}return out;
}
export interface MpaHeaderInfo {readonly frameSize:number;readonly sampleRate:number;readonly channels:number;readonly bitRate:number;readonly samples:number;readonly codec:'mp1'|'mp2'|'mp3';readonly layer:number;readonly lsf:boolean}
const MPA_FREQ=[44100,48000,32000],MPA_BITRATE=[[[0,32,64,96,128,160,192,224,256,288,320,352,384,416,448],[0,32,48,56,64,80,96,112,128,160,192,224,256,320,384],[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]],[[0,32,48,56,64,80,96,112,128,144,160,176,192,224,256],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]]];
/** ff_mpa_decode_header: null for invalid or free-format headers. */
export function decodeMpaHeader(header:number):MpaHeaderInfo|null{
 header>>>=0;
 if((header&0xffe00000)>>>0!==0xffe00000||(header&(3<<19))===1<<19||(header&(3<<17))===0||(header&(0xf<<12))===0xf<<12||(header&(3<<10))===3<<10)return null;
 let lsf:number,mpeg25:number;if(header&(1<<20)){lsf=header&(1<<19)?0:1;mpeg25=0;}else{lsf=1;mpeg25=1;}
 const layer=4-((header>>>17)&3),rateIndex=(header>>>10)&3,sampleRate=MPA_FREQ[rateIndex]!>>(lsf+mpeg25),bitrateIndex=(header>>>12)&15,padding=(header>>>9)&1,channels=((header>>>6)&3)===3?1:2;
 if(bitrateIndex===0)return null;
 let frameSize=MPA_BITRATE[lsf]![layer-1]![bitrateIndex]!;const bitRate=frameSize*1000;
 if(layer===1)frameSize=(Math.trunc(frameSize*12000/sampleRate)+padding)*4;else if(layer===2)frameSize=Math.trunc(frameSize*144000/sampleRate)+padding;else frameSize=Math.trunc(frameSize*144000/(sampleRate<<lsf))+padding;
 const codec=layer===1?'mp1':layer===2?'mp2':'mp3',samples=layer===1?384:layer===2?1152:lsf?576:1152;
 return {frameSize,sampleRate,channels,bitRate,samples,codec,layer,lsf:!!lsf};
}
/** The audio codec context fields mpegaudio_parse updates. */
export interface AudioContext {codec:'mp1'|'mp2'|'mp3';sampleRate:number;channels:number;bitRate:number}
/** mpegaudio_parser.c */
export class MpegAudioParser implements CodecParser {
 readonly pc=new ParseContext();private frameSize=0;private header=0;private headerCount=0;private noBitrate=false;
 constructor(readonly avctx:AudioContext){}
 parse(s:ParserState,buf:Uint8Array,size:number,flush:boolean):{next:number;out:Uint8Array|null;outSize:number}{
  let state=this.pc.state,i=0,next=END_NOT_FOUND;const mask=(0xffe00000|(3<<17)|(3<<10)|(3<<19))>>>0;
  while(i<size){
   if(this.frameSize){const inc=Math.min(size-i,this.frameSize);i+=inc;this.frameSize-=inc;state=0;if(!this.frameSize){next=i;break;}}
   else{
    while(i<size){
     state=((state<<8)+buf[i++]!)>>>0;
     const info=decodeMpaHeader(state),ret=info?info.frameSize:-1;
     if(ret<4){if(i>4)this.headerCount=-2;}
     else{
      const threshold=this.avctx.codec!==info!.codec?1:0;
      if(((state&mask)>>>0)!==((this.header&mask)>>>0)&&this.header)this.headerCount=-3;
      this.header=state;this.headerCount++;this.frameSize=ret-4;
      if(this.headerCount>threshold){
       this.avctx.sampleRate=info!.sampleRate;this.avctx.channels=info!.channels;s.duration=info!.samples;this.avctx.codec=info!.codec;
       if(this.noBitrate||!this.avctx.bitRate){this.noBitrate=true;this.avctx.bitRate+=Math.trunc((info!.bitRate-this.avctx.bitRate)/(this.headerCount-threshold));}
      }
      break;
     }
    }
   }
  }
  this.pc.state=state;
  const combined=this.pc.combine(next,buf,size);
  if(!combined.ok)return {next:size,out:null,outSize:0};
  const out=combined.buf.subarray(0,combined.size);
  if(flush&&out.length>=128&&out[0]===0x54&&out[1]===0x41&&out[2]===0x47)return {next,out:null,outSize:0};
  if(flush&&out.length>=32&&String.fromCharCode(...out.subarray(0,8))==='APETAGEX')return {next,out:null,outSize:0};
  return {next,out:combined.buf,outSize:combined.size};
 }
}
