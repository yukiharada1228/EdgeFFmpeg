// SPDX-License-Identifier: LGPL-2.1-or-later; see ../../NOTICE-FLAC-ENCODER.
/* Scoped port of pinned FFmpeg 946fcce07b6dcd0331c8cc609192aeff5e1924f8 libavcodec/flacenc.c (Justin Ruggles):
 * flac_encode_init, init_frame, copy_samples, channel_decorrelation/estimate_stereo_mode, remove_wasted_bits,
 * encode_residual_ch (constant, verbatim, fixed, Levinson LPC with every prediction_order_method), the Rice
 * parameter search, exact bit counting, frame/subframe writing, update_md5_sum and the flush STREAMINFO.
 * Input is s16 (16 bits) or s32 coded as 24 bits; 32-bit (experimental, 33-bit side) coding, Cholesky LPC,
 * exact_rice_parameters, multi_dim_quant, fixed ch_mode and the order/partition/precision overrides are refused.
 */
import {BitWriter,Md5,crc16,crc8} from './encoder-bits.js';
import {LpcContext,MAX_LPC_ORDER,ORDER_METHOD_2LEVEL,ORDER_METHOD_4LEVEL,ORDER_METHOD_8LEVEL,ORDER_METHOD_EST,ORDER_METHOD_LOG,ORDER_METHOD_SEARCH,lpcEncode16,lpcEncode32,lpcEncodeWithLimit,log2} from './encoder-lpc.js';
export type FlacLpcType='none'|'fixed'|'levinson';
export type FlacOrderMethod='estimation'|'2level'|'4level'|'8level'|'search'|'log';
export interface FlacEncoderOptions {
 readonly sampleRate:number;readonly channels:number;
 /** Encoder input sample format: interleaved little-endian s16 or s32 bytes. */
 readonly sampleFormat:'s16'|'s32';
 /** avctx->frame_size: ffmpeg sets it from the first filtered frame; 0 selects the level's block time. */
 readonly frameSize:number;
 /** -compression_level, -1 (default 5) to 12. */
 readonly compressionLevel?:number;
 readonly lpcType?:FlacLpcType;
 readonly predictionOrderMethod?:FlacOrderMethod;
}
export class FlacEncoderError extends Error {constructor(readonly code:'invalid-arguments'|'unsupported-command',message:string){super(message);}}
const FLAC_SUBFRAME_CONSTANT=0,FLAC_SUBFRAME_VERBATIM=1,FLAC_SUBFRAME_FIXED=8,FLAC_SUBFRAME_LPC=32;
const MAX_FIXED_ORDER=4,MAX_PARTITION_ORDER=8,MAX_PARTITIONS=1<<MAX_PARTITION_ORDER,MIN_LPC_SHIFT=0,MAX_LPC_SHIFT=15,LPC_PRECISION=15;
const CODING_MODE_RICE=4,CODING_MODE_RICE2=5;
/** FLAC_CHMODE_*: independent, left/side, right/side (2, the remaining branch), mid/side. */
const CHMODE_INDEPENDENT=0,CHMODE_LEFT_SIDE=1,CHMODE_MID_SIDE=3;
const UINT32_MAX=4294967295,UINT64_MAX=2**64;
export const FLAC_SAMPLE_RATE_TABLE:readonly number[]=[0,88200,176400,192000,8000,16000,22050,24000,32000,44100,48000,96000,0,0,0,0];
export const FLAC_BLOCKSIZE_TABLE:readonly number[]=[0,192,576,1152,2304,4608,0,0,256,512,1024,2048,4096,8192,16384,32768];
const LPC_TYPE_NONE=0,LPC_TYPE_FIXED=1,LPC_TYPE_LEVINSON=2;
const lpcTypes:Readonly<Record<FlacLpcType,number>>={none:LPC_TYPE_NONE,fixed:LPC_TYPE_FIXED,levinson:LPC_TYPE_LEVINSON};
const orderMethods:Readonly<Record<FlacOrderMethod,number>>={estimation:ORDER_METHOD_EST,'2level':ORDER_METHOD_2LEVEL,'4level':ORDER_METHOD_4LEVEL,'8level':ORDER_METHOD_8LEVEL,search:ORDER_METHOD_SEARCH,log:ORDER_METHOD_LOG};
const BLOCK_TIME_MS=[27,27,27,105,105,105,105,105,105,105,105,105,105];
const DEFAULT_LPC=[LPC_TYPE_FIXED,LPC_TYPE_FIXED,LPC_TYPE_FIXED,2,2,2,2,2,2,2,2,2,2];
const MIN_PRED=[2,0,0,1,1,1,1,1,1,1,1,1,1],MAX_PRED=[3,4,4,6,8,8,8,8,12,12,12,32,32];
const ORDER_METHOD=[0,0,0,0,0,0,ORDER_METHOD_4LEVEL,ORDER_METHOD_LOG,ORDER_METHOD_4LEVEL,ORDER_METHOD_LOG,ORDER_METHOD_SEARCH,ORDER_METHOD_LOG,ORDER_METHOD_SEARCH];
const MIN_PART=[2,2,0,0,0,0,0,0,0,0,0,0,0],MAX_PART=[2,2,3,3,3,8,8,8,8,8,8,8,8];
/** flac_get_max_frame_size. */
export function flacMaxFrameSize(blocksize:number,channels:number,bps:number):number{
 let count=16+channels*Math.trunc((7+bps+7)/8);
 count+=channels===2?Math.trunc(((2*bps+1)*blocksize+7)/8):Math.trunc((channels*bps*blocksize+7)/8);
 return count+2;
}
/** select_blocksize. */
export function flacSelectBlocksize(sampleRate:number,blockTimeMs:number):number{
 let blocksize=FLAC_BLOCKSIZE_TABLE[1]!;const target=Math.trunc(sampleRate*blockTimeMs/1000);
 for(let i=0;i<16;i++)if(target>=FLAC_BLOCKSIZE_TABLE[i]!&&FLAC_BLOCKSIZE_TABLE[i]!>blocksize)blocksize=FLAC_BLOCKSIZE_TABLE[i]!;
 return blocksize;
}
interface Subframe {type:number;typeCode:number;obits:number;wasted:number;order:number;readonly coefs:Int32Array;shift:number;codingMode:number;porder:number;readonly params:Int32Array;readonly udata:Uint32Array;readonly sums:Float64Array;readonly samples:Int32Array;readonly residual:Int32Array}
interface RiceResult {porder:number;readonly params:Int32Array}
/** rice_encode_count with upstream's uint64 wrap folded back into exact arithmetic (the total is never negative). */
const riceEncodeCount=(sum:number,n:number,k:number):number=>n*(k+1)+Math.floor((sum-(n>>1))/2**k);
/** find_optimal_param. */
function findOptimalParam(sum:number,n:number,maxParam:number):number{
 if(sum<=n>>1)return 0;
 const quotient=Math.floor((sum-(n>>1))/n);
 return Math.min(log2(quotient>2147483647?2147483647:quotient),maxParam);
}
/** One FLAC encoder instance; frames are encoded in order and finish() returns the flushed STREAMINFO. */
export class FlacEncoder {
 readonly channels:number;readonly sampleRate:number;readonly bitsPerRawSample:number;readonly frameSize:number;readonly compressionLevel:number;
 /** avctx->extradata at init: the STREAMINFO the muxer writes in its header. */
 readonly extradata:Uint8Array;
 private readonly bpsCode:number;private readonly srCode:readonly [number,number];private readonly s16:boolean;
 private readonly lpcType:number;private readonly minOrder:number;private readonly maxOrder:number;private readonly orderMethod:number;private readonly minPartition:number;private readonly maxPartition:number;
 private maxFramesize:number;private minFramesize:number;private maxEncodedFramesize=0;private frameCount=0;private sampleCount=0;
 private readonly md5=new Md5();private flushed=false;
 private readonly subframes:Subframe[];private readonly lpc:LpcContext;
 private blocksize=0;private bsCode:[number,number]=[0,0];private chMode=0;private verbatimOnly=false;
 private readonly coefs=new Int32Array(MAX_LPC_ORDER*MAX_LPC_ORDER);private readonly shifts=new Int32Array(MAX_LPC_ORDER);private readonly tmpRice:RiceResult={porder:0,params:new Int32Array(MAX_PARTITIONS)};private readonly md5Buffer:Uint8Array;private output:Uint8Array;
 /** Bytes of encoder state allocated for these options (bounded before construction by the caller's budget). */
 static stateBytes(options:Pick<FlacEncoderOptions,'channels'|'frameSize'|'sampleRate'|'compressionLevel'>):number{
  const level=options.compressionLevel===undefined||options.compressionLevel<0?5:options.compressionLevel;
  const blocksize=options.frameSize>0?options.frameSize:flacSelectBlocksize(options.sampleRate,BLOCK_TIME_MS[level]??105);
  return options.channels*((blocksize+2)*4*2+(blocksize+16)*4+MAX_PARTITIONS*8+512)+LpcContext.bytes(blocksize,MAX_LPC_ORDER)+blocksize*options.channels*3+flacMaxFrameSize(blocksize,options.channels,24)*2;
 }
 constructor(options:FlacEncoderOptions){
  const {sampleRate:freq,channels,sampleFormat,frameSize}=options;
  if(sampleFormat!=='s16'&&sampleFormat!=='s32')throw new FlacEncoderError('unsupported-command','FLAC encoder input must be s16 or s32');
  this.s16=sampleFormat==='s16';this.bitsPerRawSample=this.s16?16:24;this.bpsCode=this.s16?4:6;
  if(!Number.isInteger(channels)||channels<1||channels>8)throw new FlacEncoderError('invalid-arguments',`${channels} channels not supported (max 8)`);
  this.channels=channels;
  if(!Number.isInteger(freq)||freq<1)throw new FlacEncoderError('invalid-arguments','Invalid FLAC sample rate');
  let code:[number,number]|null=null;
  for(let i=1;i<12;i++)if(freq===FLAC_SAMPLE_RATE_TABLE[i]){code=[i,0];break;}
  if(!code){
   if(freq%1000===0&&freq<255000)code=[12,freq/1000];
   else if(freq%10===0&&freq<655350)code=[14,freq/10];
   else if(freq<65535)code=[13,freq];
   else if(freq<1048576)code=[0,0];
   else throw new FlacEncoderError('invalid-arguments',`${freq} Hz not supported`);
  }
  this.sampleRate=freq;this.srCode=code;
  const level=options.compressionLevel===undefined||options.compressionLevel<0?5:options.compressionLevel;
  if(!Number.isInteger(level)||level>12)throw new FlacEncoderError('invalid-arguments',`invalid compression level: ${level}`);
  this.compressionLevel=level;
  this.lpcType=options.lpcType===undefined?DEFAULT_LPC[level]!:lpcTypes[options.lpcType];
  if(this.lpcType===undefined)throw new FlacEncoderError('unsupported-command','Unsupported FLAC LPC type');
  let minOrder=MIN_PRED[level]!,maxOrder=MAX_PRED[level]!;
  const method=options.predictionOrderMethod===undefined?ORDER_METHOD[level]!:orderMethods[options.predictionOrderMethod];
  if(method===undefined)throw new FlacEncoderError('unsupported-command','Unsupported FLAC prediction order method');
  this.orderMethod=method;this.minPartition=MIN_PART[level]!;this.maxPartition=MAX_PART[level]!;
  if(this.lpcType===LPC_TYPE_NONE){minOrder=0;maxOrder=0;}
  else if(this.lpcType===LPC_TYPE_FIXED){minOrder=Math.min(minOrder,MAX_FIXED_ORDER);maxOrder=Math.min(maxOrder,MAX_FIXED_ORDER);}
  this.minOrder=minOrder;this.maxOrder=maxOrder;
  let blocksize=frameSize;
  if(frameSize>0){if(!Number.isInteger(frameSize)||frameSize<16||frameSize>65535)throw new FlacEncoderError('invalid-arguments',`invalid block size: ${frameSize}`);}
  else blocksize=flacSelectBlocksize(this.sampleRate,BLOCK_TIME_MS[level]!);
  this.frameSize=blocksize;
  this.maxFramesize=flacMaxFrameSize(blocksize,channels,this.bitsPerRawSample);
  // write_streaminfo runs before min_framesize is set: the header STREAMINFO carries min_framesize 0.
  this.minFramesize=0;this.extradata=this.streamInfo(new Uint8Array(16));
  this.minFramesize=this.maxFramesize;
  this.lpc=new LpcContext();
  this.subframes=Array.from({length:channels},()=>({type:0,typeCode:0,obits:0,wasted:0,order:0,coefs:new Int32Array(MAX_LPC_ORDER),shift:0,codingMode:CODING_MODE_RICE,porder:0,params:new Int32Array(MAX_PARTITIONS),udata:new Uint32Array(blocksize+2),sums:new Float64Array(MAX_PARTITIONS),samples:new Int32Array(blocksize+2),residual:new Int32Array(blocksize+16)}));
  this.md5Buffer=new Uint8Array(this.s16?0:blocksize*channels*3);
  this.output=new Uint8Array(this.maxFramesize+64);
 }
 /** write_streaminfo. */
 private streamInfo(md5:Uint8Array):Uint8Array{
  const header=new Uint8Array(34),bits=new BitWriter(header);
  bits.put(16,this.frameSize);bits.put(16,this.frameSize);bits.put(24,this.minFramesize);bits.put(24,this.maxFramesize);
  bits.put(20,this.sampleRate);bits.put(3,this.channels-1);bits.put(5,this.bitsPerRawSample-1);
  bits.put(24,Math.floor(this.sampleCount/4096)%16777216);bits.put(12,this.sampleCount%4096);bits.flush();
  header.set(md5,18);return header;
 }
 /** flac_encode_frame for nbSamples interleaved samples (frameSize except a shorter final frame); returns the packet. */
 encode(data:Uint8Array,nbSamples:number):Uint8Array{
  if(this.flushed)throw new FlacEncoderError('invalid-arguments','FLAC encoder already flushed');
  const width=this.s16?2:4;
  if(!Number.isInteger(nbSamples)||nbSamples<1||nbSamples>this.frameSize||data.length!==nbSamples*this.channels*width)throw new FlacEncoderError('invalid-arguments','Invalid FLAC encoder frame');
  if(nbSamples<this.blocksizeOrFrame())this.maxFramesize=flacMaxFrameSize(nbSamples,this.channels,this.bitsPerRawSample);
  this.initFrame(nbSamples);this.copySamples(data);this.channelDecorrelation();this.removeWastedBits();
  let frameBytes=this.encodeFrame();
  if(frameBytes>this.maxFramesize){this.verbatimOnly=true;frameBytes=this.encodeFrame();}
  const out=this.writeFrame(frameBytes);
  this.frameCount=(this.frameCount+1)>>>0;this.sampleCount+=nbSamples;this.updateMd5(data,nbSamples);
  if(out.length>this.maxEncodedFramesize)this.maxEncodedFramesize=out.length;
  if(out.length<this.minFramesize)this.minFramesize=out.length;
  return out;
 }
 /** s->frame.blocksize before init_frame: the previous frame's size (0 before the first frame). */
 private blocksizeOrFrame():number{return this.blocksize;}
 /** The flush call: final STREAMINFO (the NEW_EXTRADATA side data the muxer rewrites at offset 8). */
 finish():Uint8Array{
  if(this.flushed)throw new FlacEncoderError('invalid-arguments','FLAC encoder already flushed');
  this.flushed=true;this.maxFramesize=this.maxEncodedFramesize;
  return this.streamInfo(this.md5.final());
 }
 private initFrame(nbSamples:number):void{
  let i=0;
  for(;i<16;i++)if(nbSamples===FLAC_BLOCKSIZE_TABLE[i]){this.blocksize=nbSamples;this.bsCode=[i,0];break;}
  if(i===16){this.blocksize=nbSamples;this.bsCode=[nbSamples<=256?6:7,nbSamples-1];}
  for(const sub of this.subframes){sub.wasted=0;sub.obits=this.bitsPerRawSample;sub.codingMode=sub.obits>16?CODING_MODE_RICE2:CODING_MODE_RICE;}
  this.verbatimOnly=false;
 }
 private copySamples(data:Uint8Array):void{
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength),channels=this.channels,n=this.blocksize;
  if(this.s16){for(let i=0,j=0;i<n;i++)for(let ch=0;ch<channels;ch++,j++)this.subframes[ch]!.samples[i]=view.getInt16(j*2,true);}
  else for(let i=0,j=0;i<n;i++)for(let ch=0;ch<channels;ch++,j++)this.subframes[ch]!.samples[i]=view.getInt32(j*4,true)>>8;
 }
 private channelDecorrelation():void{
  const n=this.blocksize;
  if(this.channels!==2){this.chMode=CHMODE_INDEPENDENT;return;}
  const left=this.subframes[0]!.samples,right=this.subframes[1]!.samples;
  this.chMode=this.estimateStereoMode(left,right,n,(1<<this.subframes[0]!.codingMode)-2);
  if(this.chMode===CHMODE_INDEPENDENT)return;
  if(this.chMode===CHMODE_MID_SIDE){for(let i=0;i<n;i++){const tmp=left[i]!;left[i]=(tmp+right[i]!)>>1;right[i]=tmp-right[i]!;}this.subframes[1]!.obits++;}
  else if(this.chMode===CHMODE_LEFT_SIDE){for(let i=0;i<n;i++)right[i]=left[i]!-right[i]!;this.subframes[1]!.obits++;}
  else{for(let i=0;i<n;i++)left[i]=left[i]!-right[i]!;this.subframes[0]!.obits++;}
 }
 /** estimate_stereo_mode (bps < 30 path: int32 second-order residuals). */
 private estimateStereoMode(left:Int32Array,right:Int32Array,n:number,maxRiceParam:number):number{
  let s0=0,s1=0,s2=0,s3=0;
  for(let i=2;i<n;i++){
   const lt=left[i]!-2*left[i-1]!+left[i-2]!,rt=right[i]!-2*right[i-1]!+right[i-2]!;
   s2+=Math.abs((lt+rt)>>1);s3+=Math.abs(lt-rt);s0+=Math.abs(lt);s1+=Math.abs(rt);
  }
  const sum=[s0,s1,s2,s3];
  for(let i=0;i<4;i++){const k=findOptimalParam(2*sum[i]!,n,maxRiceParam);sum[i]=riceEncodeCount(2*sum[i]!,n,k);}
  const score=[sum[0]!+sum[1]!,sum[0]!+sum[3]!,sum[1]!+sum[3]!,sum[2]!+sum[3]!];
  let best=0;for(let i=1;i<4;i++)if(score[i]!<score[best]!)best=i;
  return best;
 }
 private removeWastedBits():void{
  const n=this.blocksize;
  for(const sub of this.subframes){
   let v=0;for(let i=0;i<n;i++){v|=sub.samples[i]!;if(v&1)break;}
   // Upstream returns (not continues): a channel without wasted bits stops the scan for later channels.
   if(!v||(v&1))return;
   const wasted=31-Math.clz32(v&-v);
   for(let i=0;i<n;i++)sub.samples[i]=sub.samples[i]!>>wasted;
   sub.wasted=wasted;sub.obits-=wasted;
   if(sub.obits<=17)sub.codingMode=CODING_MODE_RICE;
  }
 }
 private countFrameHeader():number{
  let count=32;const value=this.frameCount;
  count+=value<0x80?8:8*Math.trunc((log2(value)+4)/5);
  if(this.bsCode[0]===6)count+=8;else if(this.bsCode[0]===7)count+=16;
  count+=((this.srCode[0]===12?1:0)+(this.srCode[0]>12?1:0)*2)*8;
  return count+8;
 }
 private encodeFrame():number{
  let count=this.countFrameHeader();
  for(let ch=0;ch<this.channels;ch++)count+=this.encodeResidualCh(ch);
  count+=(8-(count&7))&7;count+=16;
  return Math.floor(count/8);
 }
 private subframeCountExact(sub:Subframe,predOrder:number):number{
  let count=8+sub.wasted;
  if(sub.type===FLAC_SUBFRAME_CONSTANT)count+=sub.obits;
  else if(sub.type===FLAC_SUBFRAME_VERBATIM)count+=this.blocksize*sub.obits;
  else{
   count+=predOrder*sub.obits;
   if(sub.type===FLAC_SUBFRAME_LPC)count+=4+5+predOrder*LPC_PRECISION;
   count+=2;
   const porder=sub.porder,psize=this.blocksize>>porder;count+=4;
   let i=predOrder,partEnd=psize;
   for(let p=0;p<1<<porder;p++){
    const k=sub.params[p]!;count+=sub.codingMode;
    for(;i<partEnd;i++){const r=sub.residual[i]!,v=((r<<1)^(r>>31))>>>0;count+=Math.floor(v/2**k)+1+k;}
    i=partEnd;partEnd=Math.min(this.blocksize,partEnd+psize);
   }
  }
  return count;
 }
 /** calc_rice_params with exact=0 (sums of the zigzag residuals only). */
 private calcRiceParams(sub:Subframe,pmin:number,pmax:number,predOrder:number):number{
  const n=this.blocksize,data=sub.residual,udata=sub.udata,sums=sub.sums,kmax=(1<<sub.codingMode)-2;
  for(let i=predOrder;i<n;i++){const r=data[i]!;udata[i]=(r<<1)^(r>>31);}
  // calc_sum_top
  const parts=1<<pmax;let res=predOrder,resEnd=n>>pmax;
  for(let i=0;i<parts;i++){let sum=0;while(res<resEnd)sum+=udata[res++]!;sums[i]=sum;resEnd+=n>>pmax;}
  const bits=new Array<number>(MAX_PARTITION_ORDER+1).fill(0);
  let optPorder=pmin;bits[pmin]=UINT32_MAX;
  const tmp=this.tmpRice;
  for(let i=pmax;;){
   // calc_optimal_rice_params
   const part=1<<i;let allBits=4*part,cnt=(n>>i)-predOrder;
   for(let p=0;p<part;p++){const k=findOptimalParam(sums[p]!,cnt,kmax);allBits+=riceEncodeCount(sums[p]!,cnt,k);tmp.params[p]=k;cnt=n>>i;}
   tmp.porder=i;bits[i]=allBits;
   if(bits[i]!<bits[optPorder]!||pmax===pmin){optPorder=i;sub.porder=tmp.porder;sub.params.set(tmp.params.subarray(0,part));}
   if(i===pmin)break;
   // calc_sum_next
   i--;const next=1<<i;for(let p=0;p<next;p++)sums[p]=sums[2*p]!+sums[2*p+1]!;
  }
  return bits[optPorder]!;
 }
 private findSubframeRiceParams(sub:Subframe,predOrder:number):number{
  const pmin=getMaxPOrder(this.minPartition,this.blocksize,predOrder),pmax=getMaxPOrder(this.maxPartition,this.blocksize,predOrder);
  let bits=8+predOrder*sub.obits+2+sub.codingMode;
  if(sub.type===FLAC_SUBFRAME_LPC)bits+=4+5+predOrder*LPC_PRECISION;
  return bits+this.calcRiceParams(sub,pmin,pmax,predOrder);
 }
 /** lpc_encode_choose_datapath; true when no residual fits. */
 private lpcEncodeChooseDatapath(bps:number,res:Int32Array,smp:Int32Array,len:number,order:number,coefs:Int32Array,coefOffset:number,shift:number):boolean{
  const maxSample=2**(bps-1);let maxResidual=0;
  for(let i=0;i<order;i++)maxResidual+=Math.abs(maxSample*coefs[coefOffset+i]!);
  maxResidual=Math.floor(maxResidual/2**shift)+maxSample;
  if(maxResidual>2147483647)return lpcEncodeWithLimit(res,smp,len,order,coefs,coefOffset,shift);
  if(bps+LPC_PRECISION+log2(order)<=32)lpcEncode16(res,smp,len,order,coefs,coefOffset,shift);
  else lpcEncode32(res,smp,len,order,coefs,coefOffset,shift);
  return false;
 }
 private defaultToVerbatim(sub:Subframe):number{
  sub.type=sub.typeCode=FLAC_SUBFRAME_VERBATIM;sub.residual.set(sub.samples.subarray(0,this.blocksize));
  return this.subframeCountExact(sub,0);
 }
 private encodeResidualCh(ch:number):number{
  const sub=this.subframes[ch]!,res=sub.residual,smp=sub.samples,n=this.blocksize;
  let i=1;for(;i<n;i++)if(smp[i]!==smp[0])break;
  if(i===n){sub.type=sub.typeCode=FLAC_SUBFRAME_CONSTANT;res[0]=smp[0]!;return this.subframeCountExact(sub,0);}
  if(this.verbatimOnly||n<5)return this.defaultToVerbatim(sub);
  const minOrder=this.minOrder,omethod=this.orderMethod;let maxOrder=this.maxOrder;
  sub.type=FLAC_SUBFRAME_FIXED;
  if(this.lpcType===LPC_TYPE_NONE||this.lpcType===LPC_TYPE_FIXED||n<=maxOrder){
   const bits=new Array<number>(MAX_FIXED_ORDER+1).fill(0);
   if(maxOrder>MAX_FIXED_ORDER)maxOrder=MAX_FIXED_ORDER;
   let optOrder=0;bits[0]=UINT32_MAX;
   for(i=minOrder;i<=maxOrder;i++){
    if(sub.obits+i>=32){if(encodeResidualFixedWithLimit(res,smp,n,i))continue;}
    else encodeResidualFixed(res,smp,n,i);
    bits[i]=this.findSubframeRiceParams(sub,i);
    if(bits[i]!<bits[optOrder]!)optOrder=i;
   }
   if(optOrder===0&&bits[0]===UINT32_MAX)return this.defaultToVerbatim(sub);
   sub.order=optOrder;sub.typeCode=sub.type|sub.order;
   if(sub.order!==maxOrder){
    // Upstream tests sub->obits + i with i left at max_order + 1 by the loop above.
    if(sub.obits+i>=32)encodeResidualFixedWithLimit(res,smp,n,sub.order);else encodeResidualFixed(res,smp,n,sub.order);
    this.findSubframeRiceParams(sub,sub.order);
   }
   return this.subframeCountExact(sub,sub.order);
  }
  sub.type=FLAC_SUBFRAME_LPC;
  const coefs=this.coefs,shift=this.shifts;
  let optOrder=this.lpc.calcCoefs(smp,n,minOrder,maxOrder,LPC_PRECISION,coefs,shift,omethod,MIN_LPC_SHIFT,MAX_LPC_SHIFT,0);
  if(omethod===ORDER_METHOD_2LEVEL||omethod===ORDER_METHOD_4LEVEL||omethod===ORDER_METHOD_8LEVEL){
   const levels=1<<omethod,bits=new Array<number>(1<<ORDER_METHOD_8LEVEL).fill(0);
   let order=-1,optIndex=levels-1;optOrder=maxOrder-1;bits[optIndex]=UINT32_MAX;
   for(i=levels-1;i>=0;i--){
    const lastOrder=order;
    order=minOrder+Math.trunc(((maxOrder-minOrder+1)*(i+1))/levels)-1;
    order=Math.min(maxOrder-1,Math.max(minOrder-1,order));
    if(order===lastOrder)continue;
    if(this.lpcEncodeChooseDatapath(sub.obits,res,smp,n,order+1,coefs,order*MAX_LPC_ORDER,shift[order]!))continue;
    bits[i]=this.findSubframeRiceParams(sub,order+1);
    if(bits[i]!<bits[optIndex]!){optIndex=i;optOrder=order;}
   }
   optOrder++;
  }else if(omethod===ORDER_METHOD_SEARCH){
   const bits=new Array<number>(MAX_LPC_ORDER).fill(0);optOrder=0;bits[0]=UINT32_MAX;
   for(i=minOrder-1;i<maxOrder;i++){
    if(this.lpcEncodeChooseDatapath(sub.obits,res,smp,n,i+1,coefs,i*MAX_LPC_ORDER,shift[i]!))continue;
    bits[i]=this.findSubframeRiceParams(sub,i+1);
    if(bits[i]!<bits[optOrder]!)optOrder=i;
   }
   optOrder++;
  }else if(omethod===ORDER_METHOD_LOG){
   const bits=new Array<number>(MAX_LPC_ORDER).fill(UINT64_MAX);
   optOrder=minOrder-1+Math.trunc((maxOrder-minOrder)/3);
   for(let step=16;step;step>>=1){
    const last=optOrder;
    for(i=last-step;i<=last+step;i+=step){
     if(i<minOrder-1||i>=maxOrder||bits[i]!<UINT32_MAX)continue;
     if(this.lpcEncodeChooseDatapath(sub.obits,res,smp,n,i+1,coefs,i*MAX_LPC_ORDER,shift[i]!))continue;
     bits[i]=this.findSubframeRiceParams(sub,i+1);
     if(bits[i]!<bits[optOrder]!)optOrder=i;
    }
   }
   optOrder++;
  }
  sub.order=optOrder;sub.typeCode=sub.type|(sub.order-1);sub.shift=shift[sub.order-1]!;
  for(i=0;i<sub.order;i++)sub.coefs[i]=coefs[(sub.order-1)*MAX_LPC_ORDER+i]!;
  if(this.lpcEncodeChooseDatapath(sub.obits,res,smp,n,sub.order,sub.coefs,0,sub.shift))return this.defaultToVerbatim(sub);
  this.findSubframeRiceParams(sub,sub.order);
  return this.subframeCountExact(sub,sub.order);
 }
 private writeFrame(frameBytes:number):Uint8Array{
  if(frameBytes+8>this.output.length)this.output=new Uint8Array(frameBytes+64);
  const bits=new BitWriter(this.output);
  // write_frame_header
  bits.put(16,0xfff8);bits.put(4,this.bsCode[0]);bits.put(4,this.srCode[0]);
  bits.put(4,this.chMode===CHMODE_INDEPENDENT?this.channels-1:this.chMode+8-1);
  bits.put(3,this.bpsCode);bits.put(1,0);
  writeUtf8(bits,this.frameCount);
  if(this.bsCode[0]===6)bits.put(8,this.bsCode[1]);else if(this.bsCode[0]===7)bits.put(16,this.bsCode[1]);
  if(this.srCode[0]===12)bits.put(8,this.srCode[1]);else if(this.srCode[0]>12)bits.put(16,this.srCode[1]);
  bits.flush();bits.put(8,crc8(this.output,bits.bytes));
  // write_subframes
  for(const sub of this.subframes){
   bits.put(1,0);bits.put(6,sub.typeCode);bits.put(1,sub.wasted?1:0);
   if(sub.wasted)bits.put(sub.wasted,1);
   const res=sub.residual,n=this.blocksize;
   if(sub.type===FLAC_SUBFRAME_CONSTANT)bits.putSigned(sub.obits,res[0]!);
   else if(sub.type===FLAC_SUBFRAME_VERBATIM){for(let i=0;i<n;i++)bits.putSigned(sub.obits,res[i]!);}
   else{
    let at=0;
    for(let i=0;i<sub.order;i++)bits.putSigned(sub.obits,res[at++]!);
    if(sub.type===FLAC_SUBFRAME_LPC){bits.put(4,LPC_PRECISION-1);bits.putSigned(5,sub.shift);for(let i=0;i<sub.order;i++)bits.putSigned(LPC_PRECISION,sub.coefs[i]!);}
    bits.put(2,sub.codingMode-4);
    const porder=sub.porder,psize=n>>porder;bits.put(4,porder);
    let partEnd=psize;
    for(let p=0;p<1<<porder;p++){
     const k=sub.params[p]!;bits.put(sub.codingMode,k);
     for(;at<partEnd;at++){
      const r=res[at]!,v=((r<<1)^(r>>31))>>>0;let e=Math.floor(v/2**k)+1;
      while(e>31){bits.put(31,0);e-=31;}
      bits.put(e,1);
      if(k)bits.put(k,v%2**k);
     }
     partEnd=Math.min(n,partEnd+psize);
    }
   }
  }
  // write_frame_footer
  bits.flush();bits.put(16,crc16(this.output,bits.bytes));bits.flush();
  if(bits.bytes!==frameBytes)throw new FlacEncoderError('invalid-arguments','FLAC frame size differs from its exact bit count');
  return this.output.slice(0,bits.bytes);
 }
 private updateMd5(data:Uint8Array,nbSamples:number):void{
  if(this.s16){this.md5.update(data);return;}
  const count=nbSamples*this.channels,view=new DataView(data.buffer,data.byteOffset,data.byteLength),out=this.md5Buffer;
  for(let i=0;i<count;i++){const v=view.getInt32(i*4,true)>>8;out[3*i]=v&255;out[3*i+1]=(v>>8)&255;out[3*i+2]=(v>>16)&255;}
  this.md5.update(out.subarray(0,count*3));
 }
}
/** get_max_p_order. */
function getMaxPOrder(maxPorder:number,n:number,order:number):number{
 let porder=Math.min(maxPorder,log2(n^(n-1)));
 if(order>0)porder=Math.min(porder,log2(Math.trunc(n/order)));
 return porder;
}
/** encode_residual_fixed. */
function encodeResidualFixed(res:Int32Array,smp:Int32Array,n:number,order:number):void{
 for(let i=0;i<order;i++)res[i]=smp[i]!;
 if(order===0)for(let i=order;i<n;i++)res[i]=smp[i]!;
 else if(order===1)for(let i=order;i<n;i++)res[i]=smp[i]!-smp[i-1]!;
 else if(order===2)for(let i=order;i<n;i++)res[i]=smp[i]!-2*smp[i-1]!+smp[i-2]!;
 else if(order===3)for(let i=order;i<n;i++)res[i]=smp[i]!-3*smp[i-1]!+3*smp[i-2]!-smp[i-3]!;
 else for(let i=order;i<n;i++)res[i]=smp[i]!-4*smp[i-1]!+6*smp[i-2]!-4*smp[i-3]!+smp[i-4]!;
}
/** encode_residual_fixed_with_residual_limit; true when a residual leaves (INT32_MIN, INT32_MAX]. */
function encodeResidualFixedWithLimit(res:Int32Array,smp:Int32Array,n:number,order:number):boolean{
 for(let i=0;i<order;i++)res[i]=smp[i]!;
 for(let i=order;i<n;i++){
  const r=order===0?smp[i]!:order===1?smp[i]!-smp[i-1]!:order===2?smp[i]!-2*smp[i-1]!+smp[i-2]!:order===3?smp[i]!-3*smp[i-1]!+3*smp[i-2]!-smp[i-3]!:smp[i]!-4*smp[i-1]!+6*smp[i-2]!-4*smp[i-3]!+smp[i-4]!;
  if(r<=-2147483648||r>2147483647)return true;
  res[i]=r;
 }
 return false;
}
/** write_utf8 (PUT_UTF8 of a uint32). */
function writeUtf8(bits:BitWriter,value:number):void{
 if(value<0x80){bits.put(8,value);return;}
 const bytes=Math.trunc((log2(value)+4)/5);let shift=(bytes-1)*6;
 bits.put(8,(256-(256>>bytes))|(value>>>shift));
 while(shift>=6){shift-=6;bits.put(8,0x80|((value>>>shift)&0x3f));}
}
