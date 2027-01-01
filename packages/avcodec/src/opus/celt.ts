// SPDX-License-Identifier: LGPL-2.1-or-later
// The Opus CELT decoder, adapted from FFmpeg 9.0.2 libavcodec/opus/dec_celt.c and libavcodec/opus/celt.c
// (ff_celt_quant_bands and the decoding half of ff_celt_bitalloc). Copyright (c) 2012 Andrew D'Addesio, (c) 2013-2014
// Mozilla Corporation, (c) 2016 Rostislav Pehlivanov. See ../../NOTICE-OPUS.
//
// The float arithmetic follows dec_celt.o of the pinned darwin-arm64 reference (Apple clang -O3, -ffp-contract=on):
// the coarse energy update fma(max(-9, e), alpha, prev) + value and prev = fma(beta, value, prev), the fine and final
// energy offsets as float products, exp2f of the host libm (libm.ts), the anticollapse M_SQRT2 product in double, the
// renormalization sums of pvq.ts and celt_postfilter_apply_transition's mixed double/float expression (see
// postfilterTransition).
import {fma32,fma64} from '@edge-ffmpeg/swresample';
import {vectorFmulWindow} from '../aac/dsp.js';
import {opusDeemphasis,opusPostfilter,vectorFmacScalar,vectorFmulScalar} from './dsp.js';
import {darwinExp2f} from './libm.js';
import {Mdct15} from './mdct.js';
import {CELT_MAX_BANDS,CELT_SPREAD_AGGRESSIVE,CeltPvq,celtRenormalizeVector,celtRng} from './pvq.js';
import type {CeltBandState,FloatRef} from './pvq.js';
import type {OpusRangeDecoder} from './rc.js';
import {
 celtAlphaCoef,celtBetaCoef,celtCoarseEnergyDist,celtFreqBands,celtFreqRange,celtLog2Frac,celtLogFreqRange,celtMeanEnergy,
 celtModelAllocTrim,celtModelSpread,celtModelTapset,celtPostfilterTaps,celtStaticAlloc,celtStaticCaps,celtTfSelect,celtWindow2,
 celtWindowPadded,opusDeemphWeights,
} from './tables.js';

const CELT_SHORT_BLOCKSIZE=120,CELT_OVERLAP=120,CELT_MAX_LOG_BLOCKS=3,CELT_VECTORS=11,CELT_ALLOC_STEPS=6,CELT_FINE_OFFSET=21;
const CELT_MAX_FINE_BITS=8,CELT_POSTFILTER_MINPERIOD=15,CELT_ENERGY_SILENCE=-28,CELT_SPREAD_NORMAL=2;
const FLT_EPSILON=2**-23;
const CELT_WINDOW=celtWindowPadded.subarray(8);

export class CeltError extends Error {constructor(message:string){super(message);this.name='CeltError';}}

class CeltBlock {
 readonly energy=new Float32Array(CELT_MAX_BANDS);
 readonly prevEnergy=[new Float32Array(CELT_MAX_BANDS),new Float32Array(CELT_MAX_BANDS)] as const;
 readonly collapseMasks=new Uint8Array(CELT_MAX_BANDS);
 readonly buf=new Float32Array(2048);readonly coeffs=new Float32Array(960);
 pfPeriodNew=0;readonly pfGainsNew=new Float32Array(3);pfPeriod=0;readonly pfGains=new Float32Array(3);pfPeriodOld=0;readonly pfGainsOld=new Float32Array(3);
 emphCoeff=0;
}

/** CeltFrame (decoder) with its CeltPVQ and transforms. */
export class CeltDecoder implements CeltBandState {
 private readonly tx:Mdct15[];private readonly pvq=new CeltPvq();
 private readonly block=[new CeltBlock(),new CeltBlock()] as const;
 private channels=0;outputChannels:number;readonly applyPhaseInv:boolean;
 private size=0;private startBand=0;private endBand=0;private codedBands=0;private transient=0;
 private blocks=0;private blocksize=0;private silence=0;private anticollapseNeeded=0;private anticollapse=0;
 intensityStereo=0;private dualStereo=0;private flushed=0;seed=0;spread=0;
 private allocTrim=0;private framebits=0;private remaining=0;remaining2=0;
 private readonly caps=new Int32Array(CELT_MAX_BANDS);private readonly fineBits=new Int32Array(CELT_MAX_BANDS);
 private readonly finePriority=new Int32Array(CELT_MAX_BANDS);private readonly pulses=new Int32Array(CELT_MAX_BANDS);
 readonly tfChange=new Int32Array(CELT_MAX_BANDS);
 private readonly norm=new Float32Array(2*8*100);private readonly lowbandScratch=new Float32Array(8*22);
 constructor(outputChannels:number,applyPhaseInv:boolean){
  if(outputChannels!==1&&outputChannels!==2)throw new CeltError(`Invalid number of output channels: ${outputChannels}`);
  this.outputChannels=outputChannels;this.applyPhaseInv=applyPhaseInv;
  this.tx=[0,1,2,3].map(i=>new Mdct15(15<<(i+3),-1/32768));
  this.flush();
 }
 /** ff_celt_flush */
 flush():void{
  if(this.flushed)return;
  for(const block of this.block){
   block.prevEnergy[0].fill(CELT_ENERGY_SILENCE);block.prevEnergy[1].fill(CELT_ENERGY_SILENCE);
   block.energy.fill(0);block.buf.fill(0);
   block.pfGains.fill(0);block.pfGainsOld.fill(0);block.pfGainsNew.fill(0);
   block.emphCoeff=0;
  }
  this.seed=0;this.flushed=1;
 }

 private decodeCoarseEnergy(rc:OpusRangeDecoder):void{
  const prev=[0,0];
  let alpha=celtAlphaCoef[this.size]!,beta=celtBetaCoef[this.size]!,model=this.size*84;
  if(rc.tell()+3<=this.framebits&&rc.decLog(3)){alpha=0;beta=Math.fround(1-Math.fround(4915/32768));model=this.size*84+42;}
  for(let i=0;i<CELT_MAX_BANDS;i++){
   for(let j=0;j<this.channels;j++){
    const block=this.block[j]!;
    if(i<this.startBand||i>=this.endBand){block.energy[i]=0;continue;}
    const available=this.framebits-rc.tell();
    let value:number;
    if(available>=15){const k=Math.min(i,20)<<1;value=rc.decLaplace(celtCoarseEnergyDist[model+k]!<<7,celtCoarseEnergyDist[model+k+1]!<<6);}
    else if(available>=2){const x=rc.decCdf(celtModelTapset);value=(x>>1)^-(x&1);}
    else if(available>=1)value=-rc.decLog(1);
    else value=-1;
    const e=block.energy[i]!,clipped=-9>e?-9:e;
    block.energy[i]=Math.fround(fma32(clipped,alpha,prev[j]!)+value);
    prev[j]=fma32(beta,value,prev[j]!);
   }
  }
 }
 private decodeFineEnergy(rc:OpusRangeDecoder):void{
  for(let i=this.startBand;i<this.endBand;i++){
   const bits=this.fineBits[i]!;
   if(!bits)continue;
   for(let j=0;j<this.channels;j++){
    const q2=rc.getRaw(bits);
    const offset=Math.fround(Math.fround(Math.fround(Math.fround(q2+0.5)*Math.fround(1<<(14-bits)))/16384)-0.5);
    this.block[j]!.energy[i]=Math.fround(this.block[j]!.energy[i]!+offset);
   }
  }
 }
 private decodeFinalEnergy(rc:OpusRangeDecoder):void{
  let bitsLeft=this.framebits-rc.tell();
  for(let priority=0;priority<2;priority++){
   for(let i=this.startBand;i<this.endBand&&bitsLeft>=this.channels;i++){
    if(this.finePriority[i]!==priority||this.fineBits[i]!>=CELT_MAX_FINE_BITS)continue;
    for(let j=0;j<this.channels;j++){
     const q2=rc.getRaw(1);
     const offset=Math.fround(Math.fround(Math.fround(q2-0.5)*Math.fround(1<<(14-this.fineBits[i]!-1)))/16384);
     this.block[j]!.energy[i]=Math.fround(this.block[j]!.energy[i]!+offset);
     bitsLeft--;
    }
   }
  }
 }
 private decodeTfChanges(rc:OpusRangeDecoder):void{
  let diff=0,tfSelect=0,tfChanged=0,consumed=rc.tell(),bits=this.transient?2:4;
  const tfSelectBit=this.size!==0&&consumed+bits+1<=this.framebits?1:0;
  for(let i=this.startBand;i<this.endBand;i++){
   if(consumed+bits+tfSelectBit<=this.framebits){diff^=rc.decLog(bits);consumed=rc.tell();tfChanged|=diff;}
   this.tfChange[i]=diff;
   bits=this.transient?4:5;
  }
  const sel=(select:number,change:number)=>celtTfSelect[((this.size*2+this.transient)*2+select)*2+change]!;
  if(tfSelectBit&&sel(0,tfChanged)!==sel(1,tfChanged))tfSelect=rc.decLog(1);
  for(let i=this.startBand;i<this.endBand;i++)this.tfChange[i]=sel(tfSelect,this.tfChange[i]!);
 }
 private denormalize(block:CeltBlock,data:Float32Array):void{
  for(let i=this.startBand;i<this.endBand;i++){
   const at=celtFreqBands[i]!<<this.size,logNorm=Math.fround(block.energy[i]!+celtMeanEnergy[i]!);
   const norm=darwinExp2f(logNorm>32?32:logNorm);
   for(let j=0;j<celtFreqRange[i]!<<this.size;j++)data[at+j]=Math.fround(data[at+j]!*norm);
  }
 }
 /**
  * celt_postfilter_apply_transition: the three (1.0 - w) terms in double with the first two products contracted
  * (fma(((1-w)*g00), d0, ((1-w)*g01)*(d1+d1')) then fma(((1-w)*g02), d2+d2', that)), the three w terms as float
  * products added in double, and the sum added to data[i] in double.
  */
 private static postfilterTransition(block:CeltBlock,data:Float32Array,at:number):void{
  const t0=block.pfPeriodOld,t1=block.pfPeriod;
  if(block.pfGains[0]===0&&block.pfGainsOld[0]===0)return;
  const g00=block.pfGainsOld[0]!,g01=block.pfGainsOld[1]!,g02=block.pfGainsOld[2]!,g10=block.pfGains[0]!,g11=block.pfGains[1]!,g12=block.pfGains[2]!;
  let x1=data[at-t1+1]!,x2=data[at-t1]!,x3=data[at-t1-1]!,x4=data[at-t1-2]!;
  for(let i=0;i<CELT_OVERLAP;i++){
   const w=celtWindow2[i]!,x0=data[at+i-t1+2]!,omw=1-w;
   const s1=Math.fround(data[at+i-t0-1]!+data[at+i-t0+1]!),s2=Math.fround(data[at+i-t0-2]!+data[at+i-t0+2]!);
   let sum=fma64(omw*g00,data[at+i-t0]!,omw*g01*s1);
   sum=fma64(omw*g02,s2,sum);
   sum+=Math.fround(Math.fround(w*g10)*x2);
   sum+=Math.fround(Math.fround(w*g11)*Math.fround(x1+x3));
   sum+=Math.fround(Math.fround(w*g12)*Math.fround(x0+x4));
   data[at+i]=data[at+i]!+sum;
   x4=x3;x3=x2;x2=x1;x1=x0;
  }
 }
 private postfilter(block:CeltBlock):void{
  const len=this.blocksize*this.blocks,filterLen=len-2*CELT_OVERLAP;
  CeltDecoder.postfilterTransition(block,block.buf,1024);
  block.pfPeriodOld=block.pfPeriod;block.pfGainsOld.set(block.pfGains);
  block.pfPeriod=block.pfPeriodNew;block.pfGains.set(block.pfGainsNew);
  if(len>CELT_OVERLAP){
   CeltDecoder.postfilterTransition(block,block.buf,1024+CELT_OVERLAP);
   if(block.pfGains[0]!>FLT_EPSILON&&filterLen>0)opusPostfilter(block.buf,1024+2*CELT_OVERLAP,block.pfPeriod,block.pfGains,filterLen);
   block.pfPeriodOld=block.pfPeriod;block.pfGainsOld.set(block.pfGains);
  }
  block.buf.copyWithin(0,len,len+1024+(CELT_OVERLAP>>1));
 }
 private parsePostfilter(rc:OpusRangeDecoder,consumedIn:number):number{
  let consumed=consumedIn;
  this.block[0].pfGainsNew.fill(0);this.block[1].pfGainsNew.fill(0);
  if(this.startBand===0&&consumed+16<=this.framebits){
   if(rc.decLog(1)){
    const octave=rc.decUint(6);
    const period=(16<<octave)+rc.getRaw(4+octave)-1;
    const gain=Math.fround(0.09375*(rc.getRaw(3)+1));
    const tapset=rc.tell()+2<=this.framebits?rc.decCdf(celtModelTapset):0;
    for(const block of this.block){
     block.pfPeriodNew=Math.max(period,CELT_POSTFILTER_MINPERIOD);
     for(let k=0;k<3;k++)block.pfGainsNew[k]=Math.fround(gain*celtPostfilterTaps[tapset*3+k]!);
    }
   }
   consumed=rc.tell();
  }
  return consumed;
 }
 private processAnticollapse(block:CeltBlock,x:Float32Array):void{
  for(let i=this.startBand;i<this.endBand;i++){
   let renormalize=false;
   const width=celtFreqRange[i]!<<this.size;
   const depth=Math.trunc((1+this.pulses[i]!)/width);
   const thresh=darwinExp2f(Math.fround(-1-Math.fround(0.125*depth)));
   const sqrt1=Math.fround(1/Math.fround(Math.sqrt(width)));
   const at=celtFreqBands[i]!<<this.size;
   let prev0=block.prevEnergy[0][i]!,prev1=block.prevEnergy[1][i]!;
   if(this.channels===1){
    const other=this.block[1];
    const o0=other.prevEnergy[0][i]!,o1=other.prevEnergy[1][i]!;
    prev0=prev0>o0?prev0:o0;prev1=prev1>o1?prev1:o1;
   }
   let ediff=Math.fround(block.energy[i]!-(prev0>prev1?prev1:prev0));
   ediff=0>ediff?0:ediff;
   let r=darwinExp2f(Math.fround(1-ediff));
   if(this.size===3)r=Math.fround(r*Math.SQRT2);
   r=Math.fround((thresh>r?r:thresh)*sqrt1);
   for(let k=0;k<1<<this.size;k++){
    if(!(block.collapseMasks[i]!&(1<<k))){
     for(let j=0;j<celtFreqRange[i]!;j++)x[at+(j<<this.size)+k]=celtRng(this)&0x8000?r:-r;
     renormalize=true;
    }
   }
   if(renormalize)celtRenormalizeVector(x,at,width,1);
  }
 }

 /** ff_celt_quant_bands (decoder) */
 private quantBands(rc:OpusRangeDecoder):void{
  const norm1=this.norm,norm2Base=8*100,scratch:FloatRef={a:this.lowbandScratch,at:0};
  const totalbits=(this.framebits<<3)-this.anticollapseNeeded;
  let updateLowband=true,lowbandOffset=0;
  for(let i=this.startBand;i<this.endBand;i++){
   const cm=[((1<<this.blocks)-1)>>>0,((1<<this.blocks)-1)>>>0];
   const bandOffset=celtFreqBands[i]!<<this.size,bandSize=celtFreqRange[i]!<<this.size;
   const X:FloatRef={a:this.block[0].coeffs,at:bandOffset};
   const Y:FloatRef|null=this.channels===2?{a:this.block[1].coeffs,at:bandOffset}:null;
   const consumed=rc.tellFrac();
   let effectiveLowband=-1,b=0;
   if(i!==this.startBand)this.remaining-=consumed;
   this.remaining2=totalbits-consumed-1;
   if(i<=this.codedBands-1){
    const currBalance=Math.trunc(this.remaining/Math.min(3,this.codedBands-i));
    const v=Math.min(this.remaining2+1,this.pulses[i]!+currBalance);
    b=v<0?0:v>16383?16383:v;
   }
   if((celtFreqBands[i]!-celtFreqRange[i]!>=celtFreqBands[this.startBand]!||i===this.startBand+1)&&(updateLowband||lowbandOffset===0))lowbandOffset=i;
   if(i===this.startBand+1){
    const count=(celtFreqRange[i]!-celtFreqRange[i-1]!)<<this.size;
    norm1.copyWithin(bandOffset,bandOffset-count,bandOffset);
    if(this.channels===2)norm1.copyWithin(norm2Base+bandOffset,norm2Base+bandOffset-count,norm2Base+bandOffset);
   }
   if(lowbandOffset!==0&&(this.spread!==CELT_SPREAD_AGGRESSIVE||this.blocks>1||this.tfChange[i]!<0)){
    effectiveLowband=Math.max(celtFreqBands[this.startBand]!,celtFreqBands[lowbandOffset]!-celtFreqRange[i]!);
    let foldstart=lowbandOffset;
    while(celtFreqBands[--foldstart]!>effectiveLowband);
    let foldend=lowbandOffset-1;
    while(++foldend<i&&celtFreqBands[foldend]!<effectiveLowband+celtFreqRange[i]!);
    cm[0]=cm[1]=0;
    for(let j=foldstart;j<foldend;j++){cm[0]|=this.block[0].collapseMasks[j]!;cm[1]|=this.block[this.channels-1]!.collapseMasks[j]!;}
   }
   if(this.dualStereo&&i===this.intensityStereo){
    this.dualStereo=0;
    for(let j=celtFreqBands[this.startBand]!<<this.size;j<bandOffset;j++)norm1[j]=Math.fround(Math.fround(norm1[j]!+norm1[norm2Base+j]!)/2);
   }
   const normLoc1:FloatRef|null=effectiveLowband!==-1?{a:norm1,at:effectiveLowband<<this.size}:null;
   const normLoc2:FloatRef|null=effectiveLowband!==-1?{a:norm1,at:norm2Base+(effectiveLowband<<this.size)}:null;
   if(this.dualStereo){
    cm[0]=this.pvq.quantBand(this,rc,i,X,null,bandSize,b>>1,this.blocks,normLoc1,this.size,{a:norm1,at:bandOffset},0,1,scratch,cm[0]!);
    cm[1]=this.pvq.quantBand(this,rc,i,Y!,null,bandSize,b>>1,this.blocks,normLoc2,this.size,{a:norm1,at:norm2Base+bandOffset},0,1,scratch,cm[1]!);
   }else{
    cm[0]=this.pvq.quantBand(this,rc,i,X,Y,bandSize,b,this.blocks,normLoc1,this.size,{a:norm1,at:bandOffset},0,1,scratch,(cm[0]!|cm[1]!)>>>0);
    cm[1]=cm[0];
   }
   this.block[0].collapseMasks[i]=cm[0]!&0xff;
   this.block[this.channels-1]!.collapseMasks[i]=cm[1]!&0xff;
   this.remaining+=this.pulses[i]!+consumed;
   updateLowband=b>bandSize<<3;
  }
 }

 private normc(bits:number):number{return ((bits<<(this.channels-1))<<this.size)>>2;}
 /** ff_celt_bitalloc (decoder) */
 private bitalloc(rc:OpusRangeDecoder):void{
  let skipStartband=this.startBand,skipBit=0,intensitystereoBit=0,dualstereoBit=0,dynalloc=6,extrabits=0;
  const boost=new Int32Array(CELT_MAX_BANDS),trimOffset=new Int32Array(CELT_MAX_BANDS),threshold=new Int32Array(CELT_MAX_BANDS);
  const bits1=new Int32Array(CELT_MAX_BANDS),bits2=new Int32Array(CELT_MAX_BANDS);
  const channels=this.channels,size=this.size;
  if(rc.tell()+4<=this.framebits)this.spread=rc.decCdf(celtModelSpread);else this.spread=CELT_SPREAD_NORMAL;
  for(let i=0;i<CELT_MAX_BANDS;i++)this.caps[i]=this.normc((celtStaticCaps[(size*2+channels-1)*21+i]!+64)*celtFreqRange[i]!);
  let tbits8ths=this.framebits<<3;
  for(let i=this.startBand;i<this.endBand;i++){
   let quanta=(celtFreqRange[i]!<<(channels-1))<<size,bDynalloc=dynalloc;
   quanta=Math.min(quanta<<3,Math.max(6<<3,quanta));
   while(rc.tellFrac()+(bDynalloc<<3)<tbits8ths&&boost[i]!<this.caps[i]!){
    if(!rc.decLog(bDynalloc))break;
    boost[i]=boost[i]!+quanta;tbits8ths-=quanta;bDynalloc=1;
   }
   if(boost[i])dynalloc=Math.max(dynalloc-1,2);
  }
  this.allocTrim=5;
  if(rc.tellFrac()+(6<<3)<=tbits8ths)this.allocTrim=rc.decCdf(celtModelAllocTrim);
  tbits8ths=(this.framebits<<3)-rc.tellFrac()-1;
  this.anticollapseNeeded=0;
  if(this.transient&&size>=2&&tbits8ths>=(size+2)<<3)this.anticollapseNeeded=1<<3;
  tbits8ths-=this.anticollapseNeeded;
  if(tbits8ths>=1<<3)skipBit=1<<3;
  tbits8ths-=skipBit;
  if(channels===2){
   intensitystereoBit=celtLog2Frac[this.endBand-this.startBand]!;
   if(intensitystereoBit<=tbits8ths){
    tbits8ths-=intensitystereoBit;
    if(tbits8ths>=1<<3){dualstereoBit=1<<3;tbits8ths-=1<<3;}
   }else intensitystereoBit=0;
  }
  for(let i=this.startBand;i<this.endBand;i++){
   const trim=this.allocTrim-5-size,band=celtFreqRange[i]!*(this.endBand-i-1),duration=size+3,scale=duration+channels-1;
   threshold[i]=Math.max((3*celtFreqRange[i]!<<duration)>>4,channels<<3);
   trimOffset[i]=(trim*(band<<scale))>>6;
   if(celtFreqRange[i]!<<size===1)trimOffset[i]=trimOffset[i]!-(channels<<3);
  }
  let low=1,high=CELT_VECTORS-1,done:number,total:number,bandbits:number;
  while(low<=high){
   const center=(low+high)>>1;done=total=0;
   for(let i=this.endBand-1;i>=this.startBand;i--){
    bandbits=this.normc(celtFreqRange[i]!*celtStaticAlloc[center*21+i]!);
    if(bandbits)bandbits=Math.max(bandbits+trimOffset[i]!,0);
    bandbits+=boost[i]!;
    if(bandbits>=threshold[i]!||done){done=1;total+=Math.min(bandbits,this.caps[i]!);}
    else if(bandbits>=channels<<3)total+=channels<<3;
   }
   if(total>tbits8ths)high=center-1;else low=center+1;
  }
  high=low--;
  for(let i=this.startBand;i<this.endBand;i++){
   bits1[i]=this.normc(celtFreqRange[i]!*celtStaticAlloc[low*21+i]!);
   bits2[i]=high>=CELT_VECTORS?this.caps[i]!:this.normc(celtFreqRange[i]!*celtStaticAlloc[high*21+i]!);
   if(bits1[i])bits1[i]=Math.max(bits1[i]!+trimOffset[i]!,0);
   if(bits2[i])bits2[i]=Math.max(bits2[i]!+trimOffset[i]!,0);
   if(low)bits1[i]=bits1[i]!+boost[i]!;
   bits2[i]=bits2[i]!+boost[i]!;
   if(boost[i])skipStartband=i;
   bits2[i]=Math.max(bits2[i]!-bits1[i]!,0);
  }
  low=0;high=1<<CELT_ALLOC_STEPS;
  for(let i=0;i<CELT_ALLOC_STEPS;i++){
   const center=(low+high)>>1;done=total=0;
   for(let j=this.endBand-1;j>=this.startBand;j--){
    bandbits=bits1[j]!+((center*bits2[j]!)>>CELT_ALLOC_STEPS);
    if(bandbits>=threshold[j]!||done){done=1;total+=Math.min(bandbits,this.caps[j]!);}
    else if(bandbits>=channels<<3)total+=channels<<3;
   }
   if(total>tbits8ths)high=center;else low=center;
  }
  done=total=0;
  for(let i=this.endBand-1;i>=this.startBand;i--){
   bandbits=bits1[i]!+((low*bits2[i]!)>>CELT_ALLOC_STEPS);
   if(bandbits>=threshold[i]!||done)done=1;
   else bandbits=bandbits>=channels<<3?channels<<3:0;
   bandbits=Math.min(bandbits,this.caps[i]!);
   this.pulses[i]=bandbits;total+=bandbits;
  }
  for(this.codedBands=this.endBand;;this.codedBands--){
   const j=this.codedBands-1;
   if(j===skipStartband){tbits8ths+=skipBit;break;}
   let remaining=tbits8ths-total;
   const span=celtFreqBands[j+1]!-celtFreqBands[this.startBand]!;
   bandbits=Math.trunc(remaining/span);
   remaining-=bandbits*span;
   let allocation=this.pulses[j]!+bandbits*celtFreqRange[j]!;
   allocation+=Math.max(remaining-(celtFreqBands[j]!-celtFreqBands[this.startBand]!),0);
   if(allocation>=Math.max(threshold[j]!,(channels+1)<<3)){
    if(rc.decLog(1))break;
    total+=1<<3;allocation-=1<<3;
   }
   total-=this.pulses[j]!;
   if(intensitystereoBit){total-=intensitystereoBit;intensitystereoBit=celtLog2Frac[j-this.startBand]!;total+=intensitystereoBit;}
   this.pulses[j]=allocation>=channels<<3?channels<<3:0;
   total+=this.pulses[j]!;
  }
  this.intensityStereo=this.dualStereo=0;
  if(intensitystereoBit)this.intensityStereo=this.startBand+rc.decUint(this.codedBands+1-this.startBand);
  if(this.intensityStereo<=this.startBand)tbits8ths+=dualstereoBit;
  else if(dualstereoBit)this.dualStereo=rc.decLog(1);
  let remaining=tbits8ths-total;
  const span=celtFreqBands[this.codedBands]!-celtFreqBands[this.startBand]!;
  bandbits=Math.trunc(remaining/span);
  remaining-=bandbits*span;
  let i=this.startBand;
  for(;i<this.codedBands;i++){
   const bits=Math.min(remaining,celtFreqRange[i]!);
   this.pulses[i]=this.pulses[i]!+bits+bandbits*celtFreqRange[i]!;
   remaining-=bits;
  }
  for(i=this.startBand;i<this.codedBands;i++){
   const n=celtFreqRange[i]!<<size,prevExtra=extrabits;
   this.pulses[i]=this.pulses[i]!+extrabits;
   if(n>1){
    extrabits=Math.max(this.pulses[i]!-this.caps[i]!,0);
    this.pulses[i]=this.pulses[i]!-extrabits;
    const dof=n*channels+(channels===2&&n>2&&!this.dualStereo&&i<this.intensityStereo?1:0);
    const temp=dof*(celtLogFreqRange[i]!+(size<<3));
    let offset=(temp>>1)-dof*CELT_FINE_OFFSET;
    if(n===2)offset+=dof<<1;
    if(this.pulses[i]!+offset<2*(dof<<3))offset+=temp>>2;
    else if(this.pulses[i]!+offset<3*(dof<<3))offset+=temp>>3;
    const fineBits=Math.trunc((this.pulses[i]!+offset+(dof<<2))/(dof<<3));
    let maxBits=Math.min((this.pulses[i]!>>3)>>(channels-1),CELT_MAX_FINE_BITS);
    maxBits=Math.max(maxBits,0);
    this.fineBits[i]=fineBits<0?0:fineBits>maxBits?maxBits:fineBits;
    this.finePriority[i]=this.fineBits[i]!*(dof<<3)>=this.pulses[i]!+offset?1:0;
    this.pulses[i]=this.pulses[i]!-((this.fineBits[i]!<<(channels-1))<<3);
   }else{
    extrabits=Math.max(this.pulses[i]!-(channels<<3),0);
    this.pulses[i]=this.pulses[i]!-extrabits;
    this.fineBits[i]=0;this.finePriority[i]=1;
   }
   if(extrabits>0){
    let fineextra=Math.min(extrabits>>(channels+2),CELT_MAX_FINE_BITS-this.fineBits[i]!);
    this.fineBits[i]=this.fineBits[i]!+fineextra;
    fineextra<<=channels+2;
    this.finePriority[i]=fineextra>=extrabits-prevExtra?1:0;
    extrabits-=fineextra;
   }
  }
  this.remaining=extrabits;
  for(;i<this.endBand;i++){
   this.fineBits[i]=(this.pulses[i]!>>(channels-1))>>3;
   this.pulses[i]=0;
   this.finePriority[i]=this.fineBits[i]!<1?1:0;
  }
 }

 /**
  * ff_celt_decode_frame: decodes one frame of `frameSize` samples into output[c][outAt ...] for each output channel.
  * Throws CeltError for the reference's AVERROR_INVALIDDATA cases.
  */
 decodeFrame(rc:OpusRangeDecoder,output:readonly Float32Array[],outAt:number,channels:number,frameSize:number,startBand:number,endBand:number):void{
  if(channels!==1&&channels!==2)throw new CeltError(`Invalid number of coded channels: ${channels}`);
  if(startBand<0||startBand>endBand||endBand>CELT_MAX_BANDS)throw new CeltError(`Invalid start/end band: ${startBand} ${endBand}`);
  this.silence=0;this.transient=0;this.anticollapse=0;this.flushed=0;
  this.channels=channels;this.startBand=startBand;this.endBand=endBand;
  this.framebits=rc.rawBytes*8;
  this.size=31-Math.clz32(Math.max(1,Math.trunc(frameSize/CELT_SHORT_BLOCKSIZE)));
  if(this.size>CELT_MAX_LOG_BLOCKS||frameSize!==CELT_SHORT_BLOCKSIZE*(1<<this.size))throw new CeltError(`Invalid CELT frame size: ${frameSize}`);
  if(!this.outputChannels)this.outputChannels=channels;
  for(let i=0;i<this.channels;i++){this.block[i]!.coeffs.fill(0);this.block[i]!.collapseMasks.fill(0);}
  let consumed=rc.tell();
  if(consumed>=this.framebits)this.silence=1;
  else if(consumed===1)this.silence=rc.decLog(15);
  if(this.silence){consumed=this.framebits;rc.totalBits=(rc.totalBits+this.framebits-rc.tell())>>>0;}
  consumed=this.parsePostfilter(rc,consumed);
  if(this.size!==0&&consumed+3<=this.framebits)this.transient=rc.decLog(3);
  this.blocks=this.transient?1<<this.size:1;
  this.blocksize=frameSize/this.blocks;
  const imdct=this.tx[this.transient?0:this.size]!;
  if(channels===1)for(let i=0;i<CELT_MAX_BANDS;i++){const a=this.block[0].energy[i]!,b=this.block[1].energy[i]!;this.block[0].energy[i]=a>b?a:b;}
  this.decodeCoarseEnergy(rc);
  this.decodeTfChanges(rc);
  this.bitalloc(rc);
  this.decodeFineEnergy(rc);
  this.quantBands(rc);
  if(this.anticollapseNeeded)this.anticollapse=rc.getRaw(1);
  this.decodeFinalEnergy(rc);
  for(let i=0;i<this.channels;i++){
   const block=this.block[i]!;
   if(this.anticollapse)this.processAnticollapse(block,block.coeffs);
   this.denormalize(block,block.coeffs);
  }
  let downmix=false;
  if(this.outputChannels<this.channels){
   vectorFmacScalar(this.block[0].coeffs,0,this.block[1].coeffs,0,1,(frameSize+15)&~15);
   downmix=true;
  }else if(this.outputChannels>this.channels)this.block[1].coeffs.set(this.block[0].coeffs.subarray(0,frameSize));
  if(this.silence){
   for(const block of this.block)block.energy.fill(CELT_ENERGY_SILENCE);
   this.block[0].coeffs.fill(0);this.block[1].coeffs.fill(0);
  }
  for(let i=0;i<this.outputChannels;i++){
   const block=this.block[i]!;
   for(let j=0;j<this.blocks;j++){
    const dst=1024+j*this.blocksize;
    imdct.run(block.buf,dst+(CELT_OVERLAP>>1),block.coeffs,j,this.blocks);
    vectorFmulWindow(block.buf,dst,block.buf,dst,block.buf,dst+(CELT_OVERLAP>>1),CELT_WINDOW,CELT_OVERLAP>>1);
   }
   if(downmix)vectorFmulScalar(block.buf,1024,block.buf,1024,0.5,frameSize);
   this.postfilter(block);
   const coeff=opusDeemphasis(output[i]!,outAt,block.buf,1024-frameSize,block.emphCoeff,opusDeemphWeights,frameSize);
   block.emphCoeff=isNormal(coeff)?coeff:0;
  }
  if(channels===1)this.block[1].energy.set(this.block[0].energy);
  for(const block of this.block){
   if(!this.transient){block.prevEnergy[1].set(block.prevEnergy[0]);block.prevEnergy[0].set(block.energy);}
   else for(let j=0;j<CELT_MAX_BANDS;j++){const a=block.prevEnergy[0][j]!,b=block.energy[j]!;block.prevEnergy[0][j]=a>b?b:a;}
   for(let j=0;j<this.startBand;j++){block.prevEnergy[0][j]=CELT_ENERGY_SILENCE;block.energy[j]=0;}
   for(let j=this.endBand;j<CELT_MAX_BANDS;j++){block.prevEnergy[0][j]=CELT_ENERGY_SILENCE;block.energy[j]=0;}
  }
  this.seed=rc.range;
 }
}
/** isnormal() for a binary32 value. */
const isNormal=(value:number):boolean=>value!==0&&Number.isFinite(value)&&Math.abs(value)>=2**-126;
