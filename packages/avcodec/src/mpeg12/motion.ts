// SPDX-License-Identifier: LGPL-2.1-or-later
// EPZS motion estimation of the pinned FFmpeg 9.0.2 MPEG-1/2 encoder for its default options (me_cmp, me_sub_cmp and
// mb_cmp SAD, dia_size 0, me_range 0, mv0_threshold 256, bidir_refine 1, mb_decision simple, no 4MV, qpel or interlaced
// ME): libavcodec/motion_est.c (update_map_generation, get_limits, get_penalty_factor, sad_hpel_motion_search,
// set_p_mv_tables, ff_estimate_p_frame_motion, estimate_motion_b, check_bidir_mv, bidir_refine,
// ff_estimate_b_frame_motion, ff_get_best_fcode, ff_fix_long_mvs) and libavcodec/motion_est_template.c (CHECK_MV,
// CHECK_CLIPPED_MV, CHECK_MV_DIR, small_diamond_search, epzs_motion_search_internal). The per-slice map/score_map with
// its generation counter is kept exactly, since stale entries steer the half-pel refinement. Copyright (c) 2000-2004
// Fabrice Bellard, Michael Niedermayer. See ../../NOTICE-MPEG12-ENCODER.
import {avgPixels,pixNorm1,pixSum,putPixels,sad,sadHalf,sse} from './dsp.js';

export const MAX_MV=4096,MAX_DMV=2*MAX_MV,MAX_FCODE=7;
const ME_MAP_SIZE=64,ME_MAP_SHIFT=3,ME_MAP_MV_BITS=11,FF_LAMBDA_SHIFT=7;
export const CANDIDATE_MB_TYPE_INTRA=1<<0,CANDIDATE_MB_TYPE_INTER=1<<1,CANDIDATE_MB_TYPE_FORWARD=1<<5,CANDIDATE_MB_TYPE_BACKWARD=1<<6,CANDIDATE_MB_TYPE_BIDIR=1<<7;
const PICT_B=3;
const INT_MAX=2147483647;

/** mv_penalty[f_code][mv + MAX_DMV] of mpeg12enc.c (mpeg12_encode_init_static): the bits of one vector component. */
export const mvPenalty:readonly Uint8Array[]=(()=>{
 const tables:Uint8Array[]=[new Uint8Array(2*MAX_DMV+1)];
 const vectorBits=[1,2,3,4,6,7,7,7,9,9,9,10,10,10,10,10,10];
 for(let fCode=1;fCode<=MAX_FCODE;fCode++){
  const table=new Uint8Array(2*MAX_DMV+1),bitSize=fCode-1;
  for(let mv=-MAX_DMV;mv<=MAX_DMV;mv++){
   let len:number;
   if(mv===0)len=1;
   else{const val=Math.abs(mv)-1,code=(val>>bitSize)+1;len=code<17?vectorBits[code]!+1+bitSize:10+2+bitSize;}
   table[mv+MAX_DMV]=len;
  }
  tables.push(table);
 }
 return tables;
})();
/** fcode_tab[mv + MAX_MV]: the smallest f_code whose range holds a half-pel component (0 beyond the largest). */
export const fcodeTable:Uint8Array=(()=>{
 const table=new Uint8Array(2*MAX_MV+1);
 for(let fCode=MAX_FCODE;fCode>0;fCode--)for(let mv=-(8<<fCode);mv<(8<<fCode);mv++)table[mv+MAX_MV]=fCode;
 return table;
})();
/** ff_sqrt of libavcodec/mathops.h with ff_sqrt_tab. */
const sqrtTab=Uint8Array.of(0,16,23,28,32,36,40,43,46,48,51,54,56,58,60,62,64,66,68,70,72,74,76,77,79,80,82,84,85,87,88,90,
 91,92,94,95,96,98,99,100,102,103,104,105,107,108,109,110,111,112,114,115,116,117,118,119,120,121,122,123,124,125,126,127,
 128,129,130,131,132,133,134,135,136,137,138,139,140,141,142,143,144,144,145,146,147,148,149,150,151,151,152,153,154,155,156,156,
 157,158,159,160,160,161,162,163,164,164,165,166,167,168,168,169,170,171,171,172,173,174,174,175,176,176,177,178,179,179,180,181,
 182,182,183,184,184,185,186,186,187,188,188,189,190,190,191,192,192,193,194,194,195,196,196,197,198,198,199,200,200,201,202,202,
 203,204,204,205,205,206,207,207,208,208,209,210,210,211,212,212,213,213,214,215,215,216,216,217,218,218,219,219,220,220,221,222,
 222,223,223,224,224,225,226,226,227,227,228,228,229,230,230,231,231,232,232,233,233,234,235,235,236,236,237,237,238,238,239,239,
 240,240,241,242,242,243,243,244,244,245,245,246,246,247,247,248,248,249,249,250,250,251,251,252,252,253,253,254,254,255,255,255);
const log2_16bit=(v:number)=>v===0?0:31-Math.clz32(v&0xffff);
export function ffSqrt(a:number):number{
 a>>>=0;let b:number;
 if(a<255)return (sqrtTab[a+1]!-1)>>4;
 else if(a<(1<<12))b=sqrtTab[a>>4]!>>2;
 else if(a<(1<<14))b=sqrtTab[a>>6]!>>1;
 else if(a<(1<<16))b=sqrtTab[a>>8]!;
 else{const s=log2_16bit(a>>>16)>>1,c=a>>>(s+2);b=sqrtTab[c>>>(s+8)]!;b=Math.floor(c/b)+(b<<s);}
 return b-(a<b*b?1:0);
}
const midPred=(a:number,b:number,c:number)=>{
 if(a>b){if(c>b){if(c>a)b=a;else b=c;}}
 else{if(b>c){if(c>a)b=c;else b=a;}}
 return b;
};

/** A reference or source picture as the motion search sees it (the 16-aligned planes share one luma stride). */
export interface MotionPicture {readonly y:Uint8Array;readonly stride:number}
/** The MPVEncContext fields the motion search reads and writes, shared by every slice context. */
export interface MotionShared {
 readonly mbWidth:number;readonly mbHeight:number;readonly mbStride:number;readonly b8Stride:number;readonly stride:number;
 readonly isMpeg2:boolean;
 pictType:number;
 fCode:number;bCode:number;
 ppTime:number;pbTime:number;
 /** p_mv_table, b_forw/back/bidir_forw/bidir_back_mv_table: [x, y] pairs at (xy + mb_stride + 1). */
 readonly pMvTable:Int16Array;readonly bForwMvTable:Int16Array;readonly bBackMvTable:Int16Array;readonly bBidirForwMvTable:Int16Array;readonly bBidirBackMvTable:Int16Array;
 readonly mbType:Int32Array;readonly mbVar:Int32Array;readonly mcMbVar:Int32Array;readonly mbMean:Uint8Array;
 /** cur_pic.motion_val[0]: [x, y] pairs at (block index + 4), zeroed per picture. */
 motionVal:Int16Array;
 source:MotionPicture|null;last:MotionPicture|null;next:MotionPicture|null;
 /** Offset of sample (0, 0) in the source and reference planes (the EDGE_WIDTH border of padded pictures); 0 by default. */
 readonly origin?:number;
 /** me.unrestricted_mv (MPEG-4): get_limits allows vectors 16 samples past the picture edges of this size. */
 readonly unrestricted?:{readonly width:number;readonly height:number};
 /** out_format FMT_H263: the P-frame search penalises against the median predictor (MPEG-1 uses the left one). */
 readonly h263Pred?:boolean;
 /** me.mv_penalty: the codec's vector bit table per f_code (mpeg12enc.c's when absent). */
 readonly mvPenalty?:readonly Uint8Array[];
}
/** Index of table entry xy in the (mb_height + 2) * mb_stride + 1 mv tables, which start at mb_stride + 1. */
export const mvIndex=(shared:MotionShared,xy:number)=>2*(xy+shared.mbStride+1);

/** MotionEstContext of one slice context. */
export class MotionEstimator {
 readonly map=new Uint32Array(ME_MAP_SIZE);readonly scoreMap=new Uint32Array(ME_MAP_SIZE);mapGeneration=0;
 xmin=0;xmax=0;ymin=0;ymax=0;predX=0;predY=0;skip=false;
 penaltyFactor=0;subPenaltyFactor=0;mbPenaltyFactor=0;currentMvPenalty:Uint8Array=mvPenalty[1]!;
 sceneChangeScore=0;mbVarSumTemp=0;mcMbVarSumTemp=0;
 firstSliceLine=true;
 startMbY=0;endMbY=0;mbX=0;mbY=0;
 lambda=0;lambda2=0;
 private srcOff=0;private refOff=0;
 private readonly refs:(Uint8Array|null)[]=[null,null,null];
 private readonly scratchpad:Uint8Array;
 private readonly P=new Int32Array(20);
 constructor(private readonly shared:MotionShared){this.scratchpad=new Uint8Array(shared.stride*16+64);}
 /** ff_me_init_pic. */
 initPicture():void{this.sceneChangeScore=0;this.mbVarSumTemp=0;this.mcMbVarSumTemp=0;}
 private updateMapGeneration():number{
  this.mapGeneration=(this.mapGeneration+(1<<(ME_MAP_MV_BITS*2)))>>>0;
  if(this.mapGeneration===0){this.mapGeneration=1<<(ME_MAP_MV_BITS*2);this.map.fill(0);}
  return this.mapGeneration;
 }
 private limits(x:number,y:number):void{
  const s=this.shared,range=MAX_MV>>1,u=s.unrestricted;
  if(u){this.xmin=Math.max(-x-16,-range);this.ymin=Math.max(-y-16,-range);this.xmax=Math.min(-x+u.width,range);this.ymax=Math.min(-y+u.height,range);return;}
  this.xmin=Math.max(-x,-range);this.ymin=Math.max(-y,-range);
  this.xmax=Math.min(-x+s.mbWidth*16-16,range);this.ymax=Math.min(-y+s.mbHeight*16-16,range);
 }
 /** cmp_simple: 16x16 SAD at full-pel (x, y) against reference `refIndex`. */
 private cmp(x:number,y:number,refIndex:number):number{
  const s=this.shared;return sad(s.source!.y,this.srcOff,this.refs[refIndex]!,this.refOff+x+y*s.stride,s.stride,16,16);
 }
 private checkMv(best:Int32Array,dmin:number,x:number,y:number,refIndex:number,penalty:number,gen:number):number{
  const key=((((y<<ME_MAP_MV_BITS)>>>0)+x+gen)>>>0),index=((y<<ME_MAP_SHIFT)+x)&(ME_MAP_SIZE-1);
  if(this.map[index]!==key){
   let d=this.cmp(x,y,refIndex);
   this.map[index]=key;this.scoreMap[index]=d;
   const mp=this.currentMvPenalty;
   d+=(mp[(x<<1)-this.predX+MAX_DMV]!+mp[(y<<1)-this.predY+MAX_DMV]!)*penalty;
   if(d<dmin){best[0]=x;best[1]=y;return d;}
  }
  return dmin;
 }
 private checkClipped(best:Int32Array,dmin:number,ax:number,ay:number,refIndex:number,penalty:number,gen:number):number{
  return this.checkMv(best,dmin,Math.max(this.xmin,Math.min(ax,this.xmax)),Math.max(this.ymin,Math.min(ay,this.ymax)),refIndex,penalty,gen);
 }
 /** small_diamond_search (dia_size 0 and 1). */
 private smallDiamond(best:Int32Array,dmin:number,refIndex:number,penalty:number):number{
  const gen=this.mapGeneration,mp=this.currentMvPenalty;
  {
   const key=((((best[1]!<<ME_MAP_MV_BITS)>>>0)+best[0]!+gen)>>>0),index=((best[1]!<<ME_MAP_SHIFT)+best[0]!)&(ME_MAP_SIZE-1);
   if(this.map[index]!==key){this.scoreMap[index]=this.cmp(best[0]!,best[1]!,refIndex);this.map[index]=key;}
  }
  let nextDir=-1;
  for(;;){
   const dir=nextDir,x=best[0]!,y=best[1]!;nextDir=-1;
   const check=(cx:number,cy:number,newDir:number)=>{
    const key=((((cy<<ME_MAP_MV_BITS)>>>0)+cx+gen)>>>0),index=((cy<<ME_MAP_SHIFT)+cx)&(ME_MAP_SIZE-1);
    if(this.map[index]!==key){
     let d=this.cmp(cx,cy,refIndex);
     this.map[index]=key;this.scoreMap[index]=d;
     d+=(mp[((cx<<1)|0)-this.predX+MAX_DMV]!+mp[((cy<<1)|0)-this.predY+MAX_DMV]!)*penalty;
     if(d<dmin){best[0]=cx;best[1]=cy;dmin=d;nextDir=newDir;}
    }
   };
   if(dir!==2&&x>this.xmin)check(x-1,y,0);
   if(dir!==3&&y>this.ymin)check(x,y-1,1);
   if(dir!==0&&x<this.xmax)check(x+1,y,2);
   if(dir!==1&&y<this.ymax)check(x,y+1,3);
   if(nextDir===-1)return dmin;
  }
 }
 /** epzs_motion_search_internal for 16x16 SAD (flags 0). P holds the predictors in half-pel units. */
 private epzs(best:Int32Array,refIndex:number,lastMv:Int16Array,refMvScale:number):number{
  const s=this.shared,P=this.P,penalty=this.penaltyFactor,shift=1,gen=this.updateMapGeneration();
  best[0]=0;best[1]=0;
  let dmin=this.cmp(0,0,refIndex);
  this.map[0]=gen;this.scoreMap[0]=dmin;
  const mp=this.currentMvPenalty;
  if(s.pictType===PICT_B)dmin+=(mp[this.predX+MAX_DMV]!+mp[this.predY+MAX_DMV]!)*penalty;
  const refMvXy=this.mbX+this.mbY*s.mbStride,last=(offset:number,c:number)=>((lastMv[mvIndex(s,refMvXy+offset)+c]!*refMvScale+(1<<15))>>16);
  if(this.firstSliceLine){
   dmin=this.checkMv(best,dmin,P[2]!>>shift,P[3]!>>shift,refIndex,penalty,gen);
   dmin=this.checkClipped(best,dmin,last(0,0),last(0,1),refIndex,penalty,gen);
  }else{
   if(dmin<((16*16*256)>>8)&&(P[2]!|P[3]!|P[4]!|P[5]!|P[6]!|P[7]!)===0){best[0]=0;best[1]=0;this.skip=true;return dmin;}
   const mx=P[8]!>>shift,my=P[9]!>>shift;
   dmin=this.checkMv(best,dmin,mx,my,refIndex,penalty,gen);
   dmin=this.checkClipped(best,dmin,mx,my-1,refIndex,penalty,gen);
   dmin=this.checkClipped(best,dmin,mx,my+1,refIndex,penalty,gen);
   dmin=this.checkClipped(best,dmin,mx-1,my,refIndex,penalty,gen);
   dmin=this.checkClipped(best,dmin,mx+1,my,refIndex,penalty,gen);
   dmin=this.checkClipped(best,dmin,last(0,0),last(0,1),refIndex,penalty,gen);
   dmin=this.checkMv(best,dmin,P[2]!>>shift,P[3]!>>shift,refIndex,penalty,gen);
   dmin=this.checkMv(best,dmin,P[4]!>>shift,P[5]!>>shift,refIndex,penalty,gen);
   dmin=this.checkMv(best,dmin,P[6]!>>shift,P[7]!>>shift,refIndex,penalty,gen);
  }
  if(dmin>16*16*4){
   dmin=this.checkClipped(best,dmin,last(1,0),last(1,1),refIndex,penalty,gen);
   if(this.mbY+1<this.endMbY)dmin=this.checkClipped(best,dmin,last(s.mbStride,0),last(s.mbStride,1),refIndex,penalty,gen);
  }
  return this.smallDiamond(best,dmin,refIndex,penalty);
 }
 /** sad_hpel_motion_search (16x16): refines full-pel best to half-pel; returns the score and writes best in half-pel. */
 private sadHpel(best:Int32Array,dmin:number,refIndex:number):number{
  const s=this.shared,stride=s.stride,penalty=this.subPenaltyFactor,mp=this.currentMvPenalty;
  if(this.skip){best[0]=0;best[1]=0;return dmin;}
  const src=s.source!.y,ref=this.refs[refIndex]!;
  let mx=best[0]!,my=best[1]!,dminh=dmin;
  if(mx>this.xmin&&mx<this.xmax&&my>this.ymin&&my<this.ymax){
   let dx=0,dy=0,ptr=this.refOff+my*stride+mx;
   const index=my*(1<<ME_MAP_SHIFT)+mx,sm=this.scoreMap;
   const t=sm[(index-(1<<ME_MAP_SHIFT))&(ME_MAP_SIZE-1)]!,l=sm[(index-1)&(ME_MAP_SIZE-1)]!,r=sm[(index+1)&(ME_MAP_SIZE-1)]!,b=sm[(index+(1<<ME_MAP_SHIFT))&(ME_MAP_SIZE-1)]!;
   mx+=mx;my+=my;
   const penX=this.predX+mx,penY=this.predY+my;
   const half=(x:number,y:number)=>{
    let d=sadHalf[(x?1:0)+(y?2:0)]!(src,this.srcOff,ref,ptr+(x>>1),stride,16,16);
    d+=(mp[penX+x+MAX_DMV]!+mp[penY+y+MAX_DMV]!)*penalty;
    if(d<dminh){dminh=d;dx=x;dy=y;}
   };
   ptr-=stride;
   if(t<=b){
    half(0,-1);
    if(l<=r){
     half(-1,-1);
     if(t+r<=b+l){half(+1,-1);ptr+=stride;}
     else{ptr+=stride;half(-1,+1);}
     half(-1,0);
    }else{
     half(+1,-1);
     if(t+l<=b+r){half(-1,-1);ptr+=stride;}
     else{ptr+=stride;half(+1,+1);}
     half(+1,0);
    }
   }else{
    if(l<=r){
     if(t+l<=b+r){half(-1,-1);ptr+=stride;}
     else{ptr+=stride;half(+1,+1);}
     half(-1,0);
     half(-1,+1);
    }else{
     if(t+r<=b+l){half(+1,-1);ptr+=stride;}
     else{ptr+=stride;half(-1,+1);}
     half(+1,0);
     half(+1,+1);
    }
    half(0,+1);
   }
   mx+=dx;my+=dy;
  }else{mx+=mx;my+=my;}
  best[0]=mx;best[1]=my;
  return dminh;
 }
 private setup(mbX:number,mbY:number):void{
  const s=this.shared;this.mbX=mbX;this.mbY=mbY;
  this.srcOff=(s.origin??0)+16*mbY*s.stride+16*mbX;this.refOff=this.srcOff;
  this.refs[0]=s.last?.y??null;this.refs[2]=s.next?.y??null;
  this.limits(16*mbX,16*mbY);
  this.penaltyFactor=this.lambda>>FF_LAMBDA_SHIFT;this.subPenaltyFactor=this.penaltyFactor;this.mbPenaltyFactor=this.penaltyFactor;
 }
 /** ff_estimate_p_frame_motion with mb_decision simple. */
 estimateP(mbX:number,mbY:number):void{
  const s=this.shared,P=this.P,best=new Int32Array(2),shift=1,xy=mbY*s.mbStride+mbX;
  this.setup(mbX,mbY);
  this.currentMvPenalty=(s.mvPenalty??mvPenalty)[s.fCode]!;this.skip=false;
  const src=s.source!.y,stride=s.stride;
  const sum=pixSum(src,this.srcOff,stride);
  const varc=pixNorm1(src,this.srcOff,stride)-Math.floor(sum*sum/256)+500;
  s.mbMean[xy]=(sum+128)>>8;s.mbVar[xy]=(varc+128)>>8;this.mbVarSumTemp+=(varc+128)>>8;
  const motXy=2*s.b8Stride*mbY+2*mbX,mv=s.motionVal,at=(index:number)=>2*(index+4);
  P.fill(0);
  P[2]=mv[at(motXy-1)]!;P[3]=mv[at(motXy-1)+1]!;
  if(P[2]>(this.xmax<<shift))P[2]=this.xmax<<shift;
  if(!this.firstSliceLine){
   P[4]=mv[at(motXy-s.b8Stride)]!;P[5]=mv[at(motXy-s.b8Stride)+1]!;
   P[6]=mv[at(motXy-s.b8Stride+2)]!;P[7]=mv[at(motXy-s.b8Stride+2)+1]!;
   if(P[5]>(this.ymax<<shift))P[5]=this.ymax<<shift;
   if(P[6]<this.xmin*(1<<shift))P[6]=this.xmin*(1<<shift);
   if(P[7]>this.ymax*(1<<shift))P[7]=this.ymax*(1<<shift);
   P[8]=midPred(P[2],P[4],P[6]);P[9]=midPred(P[3],P[5],P[7]);
  }
  if(s.h263Pred&&!this.firstSliceLine){this.predX=P[8]!;this.predY=P[9]!;}else{this.predX=P[2];this.predY=P[3];}
  let dmin=this.epzs(best,0,s.pMvTable,(1<<16)>>shift);
  const vard=sse(src,this.srcOff,this.refs[0]!,this.refOff+best[1]!*stride+best[0]!,stride,16,16);
  s.mcMbVar[xy]=(vard+128)>>8;this.mcMbVarSumTemp+=(vard+128)>>8;
  let mbType=CANDIDATE_MB_TYPE_INTER;
  dmin=this.sadHpel(best,dmin,0);
  const mx=best[0]!,my=best[1]!,ti=mvIndex(s,xy);
  s.pMvTable[ti]=mx;s.pMvTable[ti+1]=my;
  for(const index of [motXy,motXy+1,motXy+s.b8Stride,motXy+s.b8Stride+1]){mv[at(index)]=mx;mv[at(index)+1]=my;}
  // intra luma score: SAD against the rounded block mean.
  const mean=(sum+128)>>8,pad=this.scratchpad;
  for(let i=0;i<16;i++)pad.fill(mean,i*stride,i*stride+16);
  let intraScore=sad(pad,0,src,this.srcOff,stride,16,16);
  intraScore+=this.mbPenaltyFactor*16;
  if(intraScore<dmin)mbType=CANDIDATE_MB_TYPE_INTRA;
  const pScore=Math.min(vard,varc-500+(this.lambda2>>FF_LAMBDA_SHIFT)*100),iScore=varc-500+(this.lambda2>>FF_LAMBDA_SHIFT)*20;
  this.sceneChangeScore+=ffSqrt(pScore)-ffSqrt(iScore);
  s.mbType[xy]=mbType;
 }
 /** estimate_motion_b for one direction. */
 private estimateB(mbX:number,mbY:number,table:Int16Array,refIndex:number,fCode:number,forward:boolean):number{
  const s=this.shared,P=this.P,best=new Int32Array(2),shift=1,xy=mbY*s.mbStride+mbX;
  this.currentMvPenalty=(s.mvPenalty??mvPenalty)[fCode]!;
  this.limits(16*mbX,16*mbY);
  P.fill(0);
  const at=(i:number)=>mvIndex(s,i);
  P[2]=table[at(xy-1)]!;P[3]=table[at(xy-1)+1]!;
  if(P[2]>(this.xmax<<shift))P[2]=this.xmax<<shift;
  if(!this.firstSliceLine){
   P[4]=table[at(xy-s.mbStride)]!;P[5]=table[at(xy-s.mbStride)+1]!;
   P[6]=table[at(xy-s.mbStride+1)]!;P[7]=table[at(xy-s.mbStride+1)+1]!;
   if(P[5]>(this.ymax<<shift))P[5]=this.ymax<<shift;
   if(P[6]<this.xmin*(1<<shift))P[6]=this.xmin*(1<<shift);
   if(P[7]>(this.ymax<<shift))P[7]=this.ymax<<shift;
   P[8]=midPred(P[2],P[4],P[6]);P[9]=midPred(P[3],P[5],P[7]);
  }
  this.predX=P[2];this.predY=P[3];
  const mvScale=forward?Math.trunc((s.pbTime*65536)/(s.ppTime<<shift)):Math.trunc(((s.pbTime-s.ppTime)*65536)/(s.ppTime<<shift));
  let dmin=this.epzs(best,refIndex,s.pMvTable,mvScale);
  dmin=this.sadHpel(best,dmin,refIndex);
  table[at(xy)]=best[0]!;table[at(xy)+1]=best[1]!;
  return dmin;
 }
 /** check_bidir_mv (16x16, no qpel). */
 private checkBidir(fx:number,fy:number,bx:number,by:number,pfx:number,pfy:number,pbx:number,pby:number):number{
  const s=this.shared,stride=s.stride,table=s.mvPenalty??mvPenalty,pf=table[s.fCode]!,pb=table[s.bCode]!,dest=this.scratchpad;
  putPixels(dest,0,this.refs[0]!,this.refOff+(fy>>1)*stride+(fx>>1),stride,16,16,((fy&1)<<1)|(fx&1));
  avgPixels(dest,0,this.refs[2]!,this.refOff+(by>>1)*stride+(bx>>1),stride,16,16,((by&1)<<1)|(bx&1));
  return (pf[fx-pfx+MAX_DMV]!+pf[fy-pfy+MAX_DMV]!)*this.mbPenaltyFactor+(pb[bx-pbx+MAX_DMV]!+pb[by-pby+MAX_DMV]!)*this.mbPenaltyFactor+sad(s.source!.y,this.srcOff,dest,0,stride,16,16);
 }
 /** bidir_refine with bidir_refine 1 (the four pairs of single-component steps). */
 private bidirRefine(mbX:number,mbY:number):number{
  const s=this.shared,xy=mbY*s.mbStride+mbX,at=(i:number)=>mvIndex(s,i),F=s.bBidirForwMvTable,B=s.bBidirBackMvTable;
  const pfx=F[at(xy-1)]!,pfy=F[at(xy-1)+1]!,pbx=B[at(xy-1)]!,pby=B[at(xy-1)+1]!;
  let fx=s.bForwMvTable[at(xy)]!,fy=s.bForwMvTable[at(xy)+1]!,bx=s.bBackMvTable[at(xy)]!,by=s.bBackMvTable[at(xy)+1]!;
  F[at(xy)]=fx;F[at(xy)+1]=fy;B[at(xy)]=bx;B[at(xy)+1]=by;
  const xmin=this.xmin*2,ymin=this.ymin*2,xmax=this.xmax<<1,ymax=this.ymax<<1;
  const hash=(a:number,b:number,c:number,d:number)=>a+17*b+63*c+117*d;
  let hashidx=hash(fx,fy,bx,by);const map=new Uint8Array(256);map[hashidx&255]=1;
  let fbmin=this.checkBidir(fx,fy,bx,by,pfx,pfy,pbx,pby),end:boolean;
  const check=(dfx:number,dfy:number,dbx:number,dby:number)=>{
   const h=(hashidx+hash(dfx,dfy,dbx,dby))&255;
   if(!map[h]&&(dfx<=0||fx+dfx<=xmax)&&(dfy<=0||fy+dfy<=ymax)&&(dbx<=0||bx+dbx<=xmax)&&(dby<=0||by+dby<=ymax)
    &&(dfx>=0||fx+dfx>=xmin)&&(dfy>=0||fy+dfy>=ymin)&&(dbx>=0||bx+dbx>=xmin)&&(dby>=0||by+dby>=ymin)){
    map[h]=1;
    const score=this.checkBidir(fx+dfx,fy+dfy,bx+dbx,by+dby,pfx,pfy,pbx,pby);
    if(score<fbmin){hashidx+=hash(dfx,dfy,dbx,dby);fbmin=score;fx+=dfx;fy+=dfy;bx+=dbx;by+=dby;end=false;}
   }
  };
  do{
   end=true;
   check(0,0,0,1);check(0,0,0,-1);check(0,0,1,0);check(0,0,-1,0);
   check(0,1,0,0);check(0,-1,0,0);check(1,0,0,0);check(-1,0,0,0);
  }while(!end);
  F[at(xy)]=fx;F[at(xy)+1]=fy;B[at(xy)]=bx;B[at(xy)+1]=by;
  return fbmin;
 }
 /** ff_estimate_b_frame_motion for MPEG-1/2 with mb_decision simple (no direct mode, no intra candidate). */
 estimateBFrame(mbX:number,mbY:number):void{
  const s=this.shared,xy=mbY*s.mbStride+mbX;
  this.setup(mbX,mbY);
  this.skip=false;
  const fmin=this.estimateB(mbX,mbY,s.bForwMvTable,0,s.fCode,true)+3*this.mbPenaltyFactor;
  this.skip=false;
  const bmin=this.estimateB(mbX,mbY,s.bBackMvTable,2,s.bCode,false)+2*this.mbPenaltyFactor;
  this.skip=false;
  const fbmin=this.bidirRefine(mbX,mbY)+this.mbPenaltyFactor;
  let score=fmin,type=CANDIDATE_MB_TYPE_FORWARD;
  if(bmin<score){score=bmin;type=CANDIDATE_MB_TYPE_BACKWARD;}
  if(fbmin<score){score=fbmin;type=CANDIDATE_MB_TYPE_BIDIR;}
  score=((Math.imul(score,score)+128*256)>>>0)>>>16;
  this.mcMbVarSumTemp+=score;s.mcMbVar[xy]=score;
  s.mbType[xy]=type;
 }
 /** mb_var_thread's per-macroblock variance for I-frame rate control. */
 intraVariance(mbX:number,mbY:number):void{
  const s=this.shared,xy=mbY*s.mbStride+mbX,src=s.source!.y,o=(s.origin??0)+16*mbY*s.stride+16*mbX;
  const sum=pixSum(src,o,s.stride),varc=(pixNorm1(src,o,s.stride)-Math.floor(sum*sum/256)+500+128)>>8;
  s.mbVar[xy]=varc;s.mbMean[xy]=(sum+128)>>8;this.mbVarSumTemp+=varc;
 }
}

/** ff_get_best_fcode (strict compliance normal limits MPEG-2 vectors to +-256 half-pels); `fcodeTab` is m->fcode_tab (mpeg12enc.c's by default). */
export function bestFcode(s:MotionShared,table:Int16Array,type:number,mbNum:number,fcodeTab:Uint8Array=fcodeTable):number{
 const range=s.isMpeg2?256:INT_MAX>>1,score=new Int32Array(8);
 for(let i=0;i<8;i++)score[i]=mbNum*(8-i);
 for(let y=0;y<s.mbHeight;y++){
  for(let x=0,xy=y*s.mbStride;x<s.mbWidth;x++,xy++){
   if(s.mbType[xy]!&type){
    const mx=table[mvIndex(s,xy)]!,my=table[mvIndex(s,xy)+1]!,fcode=Math.max(fcodeTab[mx+MAX_MV]!,fcodeTab[my+MAX_MV]!);
    if(mx>=range||mx< -range||my>=range||my< -range)continue;
    for(let j=0;j<fcode&&j<8;j++)if(s.pictType===PICT_B||s.mcMbVar[xy]!<s.mbVar[xy]!)score[j]=score[j]!-170;
   }
  }
 }
 let best=-1,bestScore=-10000000;
 for(let i=1;i<8;i++)if(score[i]!>bestScore){bestScore=score[i]!;best=i;}
 return best;
}
/** ff_fix_long_mvs (range 8 << f_code for MPEG-1/2, 16 << f_code for MPEG-4): truncation (B-frames) or conversion to intra (P-frames). */
export function fixLongMvs(s:MotionShared,table:Int16Array,fCode:number,type:number,truncate:boolean,rangeBase=8):void{
 const range=rangeBase<<fCode;
 for(let y=0;y<s.mbHeight;y++){
  for(let x=0,xy=y*s.mbStride;x<s.mbWidth;x++,xy++){
   if(!(s.mbType[xy]!&type))continue;
   const i=mvIndex(s,xy),mx=table[i]!,my=table[i+1]!;
   if(mx>=range||mx< -range||my>=range||my< -range){
    if(truncate){
     if(mx>range-1)table[i]=range-1;else if(mx< -range)table[i]=-range;
     if(my>range-1)table[i+1]=range-1;else if(my< -range)table[i+1]=-range;
    }else{s.mbType[xy]=(s.mbType[xy]!&~type)|CANDIDATE_MB_TYPE_INTRA;table[i]=0;table[i+1]=0;}
   }
  }
 }
}
