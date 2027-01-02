// SPDX-License-Identifier: LGPL-2.1-or-later
// Inverse telecine filters adapted from pinned FFmpeg libavfilter/vf_fieldmatch.c (luma_abs_diff, fill_buf,
// calc_combed_score, build_abs_diff_mask, build_diff_map, get_field_base, select_frame, compare_fields, copy_fields,
// create_weave_frame, checkmm, filter_frame, activate, config_input, config_output), libavfilter/vf_decimate.c
// (calc_diffs, filter_frame, activate, config_output) and libavfilter/vf_detelecine.c (init, config_output,
// filter_frame under the default activate and guess_status_pts of libavfilter/avfilter.c). See ../NOTICE-IVTC.
import {pixelLayout,rescaleQRounding,rescaleRounding,videoStoragePixelFormat,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {AVERROR_EOF,NOPTS,createBufferedRateConverter} from './video-frame-buffer.js';
import type {BufferedFrame,BufferedRateConverter} from './video-frame-buffer.js';
import {VideoFilterInitError,VideoFilterParseError} from './video-ops/descriptor.js';
import type {VideoRateActivation,VideoRateClock,VideoRateConverterOptions,VideoRateOutput} from './video-ops/descriptor.js';
import {accessors,allocate,copyFrame,copyPlane,invQ,mulQ,planesOf} from './video-interlace.js';
import type {Plane} from './video-interlace.js';
const int64=(value:bigint)=>BigInt.asIntN(64,value);
/** Scalar state of one inverse telecine instance (counters, pattern position, latched timestamps, the status). */
export const ivtcScalarBytes=96;
const FFALIGN=(value:number,align:number)=>Math.ceil(value/align)*align;
/** AV_CEIL_RSHIFT. */
const ceilShift=(value:number,shift:number)=>-((-value)>>shift);
/** log2_chroma_w / log2_chroma_h of an eight-bit planar YUV or gray layout, from its tight plane widths and heights. */
function subsampling(format:string,width:number,height:number):{readonly hsub:number;readonly vsub:number;readonly planes:number}{
 const layout=pixelLayout(videoStoragePixelFormat(format),width,height);
 if(layout.planes.length===1)return {hsub:0,vsub:0,planes:1};
 // The widths and heights of a probe frame 64x64 give the shifts exactly.
 const probe=pixelLayout(videoStoragePixelFormat(format),64,64),chroma=probe.planes[1]!;
 return {hsub:Math.log2(64/chroma.rowBytes),vsub:Math.log2(64/chroma.height),planes:layout.planes.length};
}
/** A frame's plane: its storage, stride and visible extent (the rows past height are never read here). */
type FramePlanes=readonly Plane[];
const planesOfFrame=(frame:VideoFrameData,filter:string):FramePlanes=>planesOf(frame,filter);

// ---------------------------------------------------------------------------------------------------------------------
// fieldmatch
// ---------------------------------------------------------------------------------------------------------------------

/** fieldmatch_options after parsing: order and field -1 (auto), 0 (bottom), 1 (top); mode MODE_PC..MODE_PCN_UB;
 * combmatch COMBMATCH_NONE/SC/FULL. combdbg and ppsrc are refused by the parser unless 0. */
export interface FieldmatchSettings {
 readonly order:-1|0|1;readonly mode:0|1|2|3|4|5;readonly field:-1|0|1;readonly mchroma:boolean;readonly y0:number;readonly y1:number;
 readonly scthresh:number;readonly combmatch:0|1|2;readonly cthresh:number;readonly chroma:boolean;readonly blockx:number;readonly blocky:number;readonly combpel:number;
}
const mP=0,mC=1,mN=2,mB=3,mU=4;
const fxo0m=[mP,mC,mN,mB,mU] as const,fxo1m=[mN,mC,mP,mU,mB] as const;
const MODE_PC=0,MODE_PC_N=1,MODE_PC_U=2,MODE_PC_N_UB=3,MODE_PCN=4,MODE_PCN_UB=5;
const COMBMATCH_SC=1,COMBMATCH_FULL=2;
/**
 * The frame shapes fieldmatch runs on here. Native reads one line past a compared plane (compare_fields' srcnf) when the
 * plane height is odd, reads past the combing mask's first plane (calc_combed_score's first VERTICAL_HALF) unless the
 * height exceeds blocky / 2, and reads outside a plane in calc_combed_score's line filters below four lines: those shapes
 * give undefined Native output and are refused.
 */
export function fieldmatchShapeRefusal(settings:FieldmatchSettings,format:string,width:number,height:number):string|undefined{
 const {hsub,vsub,planes}=subsampling(format,width,height);
 if(planes!==3)return `fieldmatch of ${format} is not implemented`;
 const chromaHeight=ceilShift(height,vsub);
 if(height&1||settings.mchroma&&chromaHeight&1)return `fieldmatch of ${format} at height ${height} is not implemented (Native reads one line past a compared plane at odd plane heights)`;
 if(height<4||settings.chroma&&chromaHeight<4)return `fieldmatch of ${format} at height ${height} is not implemented (Native reads outside the plane below four lines)`;
 if(height<=settings.blocky/2)return `fieldmatch at height ${height} with blocky ${settings.blocky} is not implemented (Native reads past the combing mask)`;
 void hsub;void width;
 return undefined;
}
/** The persistent buffers of one fieldmatch instance (config_input): map_data and cmask_data as av_image_alloc(w, h, format, 32)
 * buffers, tbuffer (calloc'd once and never cleared) and c_array. */
interface FieldmatchBuffers {
 readonly width:number;readonly height:number;readonly hsub:number;readonly vsub:number;
 readonly linesizes:readonly [number,number,number];readonly offsets:readonly [number,number,number];
 readonly map:Uint8Array;readonly cmask:Uint8Array;readonly tbuffer:Uint8Array;readonly tpitchy:number;readonly tpitchuv:number;
 readonly cArray:Int32Array;readonly scthresh:number;
}
/** av_image_alloc(w, h, yuv, 32): linesizes FFALIGN(av_image_fill_linesizes(FFALIGN(w, 8)), 32), planes back to back, plus align bytes. */
function imageAlloc(width:number,height:number,hsub:number,vsub:number){
 const w8=FFALIGN(width,8),l0=FFALIGN(w8,32),l1=FFALIGN(ceilShift(w8,hsub),32),ch=ceilShift(height,vsub);
 const offsets=[0,l0*height,l0*height+l1*ch] as const;
 return {linesizes:[l0,l1,l1] as const,offsets,bytes:32+l0*height+2*l1*ch};
}
export function fieldmatchStateBytes(settings:FieldmatchSettings,format:string,width:number,height:number):number{
 const {hsub,vsub}=subsampling(format,width,height),image=imageAlloc(width,height,hsub,vsub);
 const carray=(Math.trunc((width+settings.blockx/2)/settings.blockx)+1)*(Math.trunc((height+settings.blocky/2)/settings.blocky)+1)*4*4;
 return 2*image.bytes+(Math.trunc(height/2)+4)*FFALIGN(width,16)+carray;
}
function fieldmatchBuffers(settings:FieldmatchSettings,format:string,width:number,height:number):FieldmatchBuffers{
 const {hsub,vsub}=subsampling(format,width,height),image=imageAlloc(width,height,hsub,vsub);
 const tpitchy=FFALIGN(width,16),tpitchuv=FFALIGN(width>>1,16);
 const xblocks=Math.trunc((width+settings.blockx/2)/settings.blockx)+1,yblocks=Math.trunc((height+settings.blocky/2)/settings.blocky)+1;
 return {width,height,hsub,vsub,linesizes:image.linesizes,offsets:image.offsets,map:new Uint8Array(image.bytes),cmask:new Uint8Array(image.bytes),
  tbuffer:new Uint8Array((Math.trunc(height/2)+4)*tpitchy),tpitchy,tpitchuv,cArray:new Int32Array(xblocks*yblocks*4),
  // config_input: (int64_t)((w * h * 255.0 * scthresh_flt) / 100.0)
  scthresh:Math.trunc(width*height*255*settings.scthresh/100)};
}
const planeWidth=(b:FieldmatchBuffers,plane:number)=>plane?ceilShift(b.width,b.hsub):b.width;
const planeHeight=(b:FieldmatchBuffers,plane:number)=>plane?ceilShift(b.height,b.vsub):b.height;
/** luma_abs_diff over the luma plane. */
export function lumaAbsDiff(f1:VideoFrameData,f2:VideoFrameData):number{
 const a=planesOfFrame(f1,'fieldmatch')[0]!,b=planesOfFrame(f2,'fieldmatch')[0]!;let acc=0;
 for(let y=0;y<f1.height;y++){const p=y*a.stride,q=y*b.stride;for(let x=0;x<f1.width;x++)acc+=Math.abs(a.data[p+x]!-b.data[q+x]!);}
 return acc;
}
const fillBuf=(data:Uint8Array,offset:number,w:number,h:number,linesize:number,value:number)=>{for(let y=0;y<h;y++)data.fill(value,offset+y*linesize,offset+y*linesize+w);};
/** calc_combed_score on the flat cmask buffer: the chroma merge writes 16-bit words over the luma mask, which for 4:2:2 and
 * 4:4:4 spill into the following rows and planes exactly as Native's pointer walk does. */
function calcCombedScore(s:FieldmatchSettings,b:FieldmatchBuffers,src:VideoFrameData):number{
 const planes=planesOfFrame(src,'fieldmatch'),cm=b.cmask,cthresh=s.cthresh,cthresh6=cthresh*6;
 for(let plane=0;plane<(s.chroma?3:1);plane++){
  const sp=planes[plane]!,d=sp.data,ls=sp.stride,width=planeWidth(b,plane),height=planeHeight(b,plane),cl=b.linesizes[plane]!;
  let srcp=0,cmkp=b.offsets[plane]!;
  if(cthresh<0){fillBuf(cm,cmkp,width,height,cl,0xff);continue;}
  fillBuf(cm,cmkp,width,height,cl,0);
  const filter=(x:number,xm2:number,xm1:number,xp1:number,xp2:number)=>Math.abs(4*d[srcp+x]!-3*(d[srcp+x+xm1*ls]!+d[srcp+x+xp1*ls]!)+(d[srcp+x+xm2*ls]!+d[srcp+x+xp2*ls]!))>cthresh6;
  for(let x=0;x<width;x++){const s1=Math.abs(d[srcp+x]!-d[srcp+x+ls]!);if(s1>cthresh&&filter(x,2,1,1,2))cm[cmkp+x]=0xff;}
  srcp+=ls;cmkp+=cl;
  for(let x=0;x<width;x++){const s1=Math.abs(d[srcp+x]!-d[srcp+x-ls]!),s2=Math.abs(d[srcp+x]!-d[srcp+x+ls]!);if(s1>cthresh&&s2>cthresh&&filter(x,2,-1,1,2))cm[cmkp+x]=0xff;}
  srcp+=ls;cmkp+=cl;
  for(let y=2;y<height-2;y++){
   for(let x=0;x<width;x++){const s1=Math.abs(d[srcp+x]!-d[srcp+x-ls]!),s2=Math.abs(d[srcp+x]!-d[srcp+x+ls]!);if(s1>cthresh&&s2>cthresh&&filter(x,-2,-1,1,2))cm[cmkp+x]=0xff;}
   srcp+=ls;cmkp+=cl;
  }
  for(let x=0;x<width;x++){const s1=Math.abs(d[srcp+x]!-d[srcp+x-ls]!),s2=Math.abs(d[srcp+x]!-d[srcp+x+ls]!);if(s1>cthresh&&s2>cthresh&&filter(x,-2,-1,1,-2))cm[cmkp+x]=0xff;}
  srcp+=ls;cmkp+=cl;
  for(let x=0;x<width;x++){const s1=Math.abs(d[srcp+x]!-d[srcp+x-ls]!);if(s1>cthresh&&filter(x,-2,-1,-1,-2))cm[cmkp+x]=0xff;}
 }
 if(s.chroma){
  const width=ceilShift(src.width,b.hsub),height=ceilShift(src.height,b.vsub),L=b.linesizes[0]<<1,LUV=b.linesizes[2];
  let cmkp=b.offsets[0],cmkpU=b.offsets[1],cmkpV=b.offsets[2],cmkpp=cmkp-(L>>1),cmkpn=cmkp+(L>>1),cmkpnn=cmkp+L;
  if(height>2&&width>2&&cmkp+(2*(height-2)+2)*(L>>1)+2*(width-2)+1>=cm.length)throw new VideoFilterParseError('fieldmatch combing mask exceeds its allocation',1,'unsupported-filter');
  const around=(p:number,x:number,lz:number)=>cm[p+x-1-lz]===0xff||cm[p+x-lz]===0xff||cm[p+x+1-lz]===0xff||cm[p+x-1]===0xff||cm[p+x+1]===0xff||cm[p+x-1+lz]===0xff||cm[p+x+lz]===0xff||cm[p+x+1+lz]===0xff;
  for(let y=1;y<height-1;y++){
   cmkpp+=L;cmkp+=L;cmkpn+=L;cmkpnn+=L;cmkpV+=LUV;cmkpU+=LUV;
   for(let x=1;x<width-1;x++){
    if(cm[cmkpV+x]===0xff&&around(cmkpV,x,LUV)||cm[cmkpU+x]===0xff&&around(cmkpU,x,LUV)){
     cm[cmkp+2*x]=cm[cmkp+2*x+1]=0xff;cm[cmkpn+2*x]=cm[cmkpn+2*x+1]=0xff;
     if(y&1)cm[cmkpp+2*x]=cm[cmkpp+2*x+1]=0xff;else cm[cmkpnn+2*x]=cm[cmkpnn+2*x+1]=0xff;
    }
   }
  }
 }
 const blockx=s.blockx,blocky=s.blocky,xhalf=blockx/2,yhalf=blocky/2,cl=b.linesizes[0],width=src.width,height=src.height;
 const xblocks=Math.trunc((width+xhalf)/blockx)+1,xblocks4=xblocks<<2,yblocks=Math.trunc((height+yhalf)/blocky)+1,arraysize=(xblocks*yblocks)<<2;
 let heighta=Math.trunc(height/yhalf)*yhalf;const widtha=Math.trunc(width/xhalf)*xhalf;
 if(heighta===height)heighta=height-yhalf;
 const c=b.cArray;c.fill(0,0,arraysize);
 let cmkp=b.offsets[0]+cl;
 const add=(x:number,temp1:number,temp2:number,v:number)=>{const box1=Math.trunc(x/blockx)*4,box2=Math.trunc((x+xhalf)/blockx)*4;c[temp1+box1]=c[temp1+box1]!+v;c[temp1+box2+1]=c[temp1+box2+1]!+v;c[temp2+box1+2]=c[temp2+box1+2]!+v;c[temp2+box2+3]=c[temp2+box2+3]!+v;};
 const verticalHalf=(yStart:number,yEnd:number)=>{
  for(let y=yStart;y<yEnd;y++){
   const temp1=Math.trunc(y/blocky)*xblocks4,temp2=Math.trunc((y+yhalf)/blocky)*xblocks4;
   for(let x=0;x<width;x++)if(cm[cmkp+x-cl]===0xff&&cm[cmkp+x]===0xff&&cm[cmkp+x+cl]===0xff)add(x,temp1,temp2,1);
   cmkp+=cl;
  }
 };
 verticalHalf(1,yhalf);
 for(let y=yhalf;y<heighta;y+=yhalf){
  const temp1=Math.trunc(y/blocky)*xblocks4,temp2=Math.trunc((y+yhalf)/blocky)*xblocks4;
  for(let x=0;x<widtha;x+=xhalf){
   let tmp=cmkp+x,sum=0;
   for(let u=0;u<yhalf;u++){for(let v=0;v<xhalf;v++)if(cm[tmp+v-cl]===0xff&&cm[tmp+v]===0xff&&cm[tmp+v+cl]===0xff)sum++;tmp+=cl;}
   if(sum)add(x,temp1,temp2,sum);
  }
  for(let x=widtha;x<width;x++){
   let tmp=cmkp+x,sum=0;
   for(let u=0;u<yhalf;u++){if(cm[tmp-cl]===0xff&&cm[tmp]===0xff&&cm[tmp+cl]===0xff)sum++;tmp+=cl;}
   if(sum)add(x,temp1,temp2,sum);
  }
  cmkp+=cl*yhalf;
 }
 verticalHalf(heighta,height-1);
 let max=0;for(let x=0;x<arraysize;x++)if(c[x]!>max)max=c[x]!;
 return max;
}
/** calc_combed_score of one frame on fresh instance buffers (config_input for this frame's format and size). */
export function fieldmatchCombedScore(settings:FieldmatchSettings,frame:VideoFrameData):number{
 return calcCombedScore(settings,fieldmatchBuffers(settings,frame.pixelFormat,frame.width,frame.height),frame);
}
/** build_abs_diff_mask then build_diff_map: tbuffer is the instance's persistent buffer (rows past the ones written keep
 * what earlier calls left, at whichever pitch wrote them). */
function buildDiffMap(b:FieldmatchBuffers,prv:Uint8Array,prvp:number,prvLinesize:number,nxt:Uint8Array,nxtp:number,nxtLinesize:number,dst:Uint8Array,dstp:number,dstLinesize:number,height:number,width:number,plane:number){
 const t=b.tbuffer,tpitch=plane?b.tpitchuv:b.tpitchy,rows=height>>1;
 if(rows>0&&(rows-1)*tpitch+width>t.length)throw new VideoFilterParseError('fieldmatch difference buffer exceeds its allocation',1,'unsupported-filter');
 {let p=prvp-prvLinesize,n=nxtp-nxtLinesize,o=0;for(let y=0;y<rows;y++){for(let x=0;x<width;x++)t[o+x]=Math.abs(prv[p+x]!-nxt[n+x]!);p+=prvLinesize;n+=nxtLinesize;o+=tpitch;}}
 const iterations=Math.max(0,Math.ceil((height-4)/2));
 if(iterations>0&&tpitch*(iterations+2)+width>t.length)throw new VideoFilterParseError('fieldmatch difference buffer exceeds its allocation',1,'unsupported-filter');
 let dp=tpitch;
 for(let y=2;y<height-2;y+=2){
  for(let x=1;x<width-1;x++){
   const diff=t[dp+x]!;
   if(diff>3){
    let count=0;
    for(let u=x-1;u<x+2&&count<2;u++){count+=t[dp+u-tpitch]!>3?1:0;count+=t[dp+u]!>3?1:0;count+=t[dp+u+tpitch]!>3?1:0;}
    if(count>1){
     dst[dstp+x]=1;
     if(diff>19){
      let upper=0,lower=0;count=0;
      for(let u=x-1;u<x+2&&count<6;u++){
       if(t[dp+u-tpitch]!>19){count++;upper=1;}
       if(t[dp+u]!>19)count++;
       if(t[dp+u+tpitch]!>19){count++;lower=1;}
      }
      if(count>3){
       if(upper&&lower)dst[dstp+x]=dst[dstp+x]!|1<<1;
       else{
        let upper2=0,lower2=0;
        for(let u=Math.max(x-4,0);u<Math.min(x+5,width);u++){
         if(y!==2&&t[dp+u-2*tpitch]!>19)upper2=1;
         if(t[dp+u-tpitch]!>19)upper=1;
         if(t[dp+u+tpitch]!>19)lower=1;
         if(y!==height-4&&t[dp+u+2*tpitch]!>19)lower2=1;
        }
        if(upper&&(lower||upper2)||lower&&(upper||lower2))dst[dstp+x]=dst[dstp+x]!|1<<1;
        else if(count>5)dst[dstp+x]=dst[dstp+x]!|1<<2;
       }
      }
     }
    }
   }
  }
  dp+=tpitch;dstp+=dstLinesize;
 }
}
const fieldBase=(match:number,field:number)=>match<3?2-field:1+field;
interface Window {readonly prv:VideoFrameData;readonly src:VideoFrameData;readonly nxt:VideoFrameData}
const selectFrame=(w:Window,match:number)=>match===mP||match===mB?w.prv:match===mN||match===mU?w.nxt:w.src;
/** float32 arithmetic of compare_fields: (int)((accum / 6.0f) + 0.5f) and the float ratios. */
const f32=Math.fround;
const normalize=(accum:number)=>Math.trunc(f32(f32(f32(accum)/6)+0.5));
function compareFields(s:FieldmatchSettings,b:FieldmatchBuffers,w:Window,match1:number,match2:number,field:number):number{
 let accumPc=0,accumPm=0,accumPml=0,accumNc=0,accumNm=0,accumNml=0;
 const src=planesOfFrame(w.src,'fieldmatch');
 for(let plane=0;plane<(s.mchroma?3:1);plane++){
  const map=b.map,sp=src[plane]!,srcLinesize=sp.stride,srcfLinesize=srcLinesize<<1,sd=sp.data;
  let mapLinesize=b.linesizes[plane]!;
  const width=planeWidth(b,plane),height=planeHeight(b,plane);
  const y0a=s.y0>>(plane?b.vsub:0),y1a=s.y1>>(plane?b.vsub:0),startx=plane===0?8:8>>b.hsub,stopx=width-startx;
  fillBuf(map,b.offsets[plane]!,width,height,mapLinesize,0);
  let fbase=fieldBase(match1,field);
  let srcf=(fbase+1)*srcLinesize,srcpf=srcf-srcfLinesize,srcnf=srcf+srcfLinesize;
  let mapp=b.offsets[plane]!+fbase*mapLinesize;
  const prev=planesOfFrame(selectFrame(w,match1),'fieldmatch')[plane]!,prvLinesize=prev.stride,prvfLinesize=prvLinesize<<1,pd=prev.data;
  let prvpf=fbase*prvLinesize,prvnf=prvpf+prvfLinesize;
  fbase=fieldBase(match2,field);
  const next=planesOfFrame(selectFrame(w,match2),'fieldmatch')[plane]!,nxtLinesize=next.stride,nxtfLinesize=nxtLinesize<<1,nd=next.data;
  let nxtpf=fbase*nxtLinesize,nxtnf=nxtpf+nxtfLinesize;
  mapLinesize<<=1;
  if(match1>=3&&field===1||match1<3&&field!==1)buildDiffMap(b,pd,prvpf,prvfLinesize,nd,nxtpf,nxtfLinesize,map,mapp,mapLinesize,height,width,plane);
  else buildDiffMap(b,pd,prvnf,prvfLinesize,nd,nxtnf,nxtfLinesize,map,mapp+mapLinesize,mapLinesize,height,width,plane);
  for(let y=2;y<height-2;y+=2){
   if(y0a===y1a||y<y0a||y>y1a){
    for(let x=startx;x<stopx;x++){
     const m0=map[mapp+x]!,m1=map[mapp+x+mapLinesize]!;
     if(m0>0||m1>0){
      const temp1=sd[srcpf+x]!+(sd[srcf+x]!<<2)+sd[srcnf+x]!;
      let temp2=Math.abs(3*(pd[prvpf+x]!+pd[prvnf+x]!)-temp1);
      if(temp2>23&&(m0&1||m1&1))accumPc+=temp2;
      if(temp2>42){if(m0&2||m1&2)accumPm+=temp2;if(m0&4||m1&4)accumPml+=temp2;}
      temp2=Math.abs(3*(nd[nxtpf+x]!+nd[nxtnf+x]!)-temp1);
      if(temp2>23&&(m0&1||m1&1))accumNc+=temp2;
      if(temp2>42){if(m0&2||m1&2)accumNm+=temp2;if(m0&4||m1&4)accumNml+=temp2;}
     }
    }
   }
   prvpf+=prvfLinesize;prvnf+=prvfLinesize;srcpf+=srcfLinesize;srcf+=srcfLinesize;srcnf+=srcfLinesize;nxtpf+=nxtfLinesize;nxtnf+=nxtfLinesize;mapp+=mapLinesize;
  }
 }
 if(accumPm<500&&accumNm<500&&(accumPml>=500||accumNml>=500)&&Math.max(accumPml,accumNml)>3*Math.min(accumPml,accumNml)){accumPm=accumPml;accumNm=accumNml;}
 const norm1=normalize(accumPc),norm2=normalize(accumNc),mtn1=normalize(accumPm),mtn2=normalize(accumNm);
 const c1=f32(f32(Math.max(norm1,norm2))/f32(Math.max(Math.min(norm1,norm2),1)));
 const c2=f32(f32(Math.max(mtn1,mtn2))/f32(Math.max(Math.min(mtn1,mtn2),1)));
 const mr=f32(f32(Math.max(mtn1,mtn2))/f32(Math.max(Math.max(norm1,norm2),1)));
 if((mtn1>=500||mtn2>=500)&&(mtn1*2<mtn2*1||mtn2*2<mtn1*1)||(mtn1>=1000||mtn2>=1000)&&(mtn1*3<mtn2*2||mtn2*3<mtn1*2)||
  (mtn1>=2000||mtn2>=2000)&&(mtn1*5<mtn2*4||mtn2*5<mtn1*4)||(mtn1>=4000||mtn2>=4000)&&c2>c1)return mtn1>mtn2?match2:match1;
 if(mr>0.005&&Math.max(mtn1,mtn2)>150&&(mtn1*2<mtn2*1||mtn2*2<mtn1*1))return mtn1>mtn2?match2:match1;
 return norm1>norm2?match2:match1;
}
/** copy_fields: every other line of every plane starting at field, (h >> 1) + (field ? 0 : h & 1) lines. */
function copyFields(dst:FramePlanes,src:FramePlanes,field:number){
 for(const [plane,d]of dst.entries()){
  const s=src[plane]!,h=s.height,count=(h>>1)+(field?0:h&1);
  copyPlane(d.data,field*d.stride,d.stride<<1,s.data,field*s.stride,s.stride<<1,s.rowBytes,count);
 }
}
/** create_weave_frame for a match other than mC: a fresh frame with src's properties. */
export function fieldmatchWeave(match:number,field:number,w:Window,maxFrameBytes:number):VideoFrameData{
 const out=allocate(w.src,w.src.width,w.src.height,maxFrameBytes,'fieldmatch'),dst=out.planes,plane=(frame:VideoFrameData)=>planesOfFrame(frame,'fieldmatch');
 switch(match){
  case mP:copyFields(dst,plane(w.src),1-field);copyFields(dst,plane(w.prv),field);break;
  case mN:copyFields(dst,plane(w.src),1-field);copyFields(dst,plane(w.nxt),field);break;
  case mB:copyFields(dst,plane(w.src),field);copyFields(dst,plane(w.prv),1-field);break;
  case mU:copyFields(dst,plane(w.src),field);copyFields(dst,plane(w.nxt),1-field);break;
  default:throw new Error('Invalid fieldmatch weave match');
 }
 return out.frame;
}
/** One filter_frame decision: the match, whether the frame stays combed, and the generated weave (null for mC). */
export interface FieldmatchDecision {readonly match:number;readonly field:number;readonly combed:boolean;readonly frame:VideoFrameData|null;readonly combs:readonly number[];readonly sc:boolean}
/**
 * The matching engine of one fieldmatch instance: filter_frame's parity, p/c(/n) comparison, scene change test, comb
 * checks and output choice, with the persistent buffers, lastn and lastscdiff of the instance. frameCount is the output
 * link's frame_count_in before this frame.
 */
export function createFieldmatchEngine(settings:FieldmatchSettings,format:string,width:number,height:number,maxFrameBytes:number){
 const refusal=fieldmatchShapeRefusal(settings,format,width,height);
 if(refusal)throw new VideoFilterParseError(refusal,1,'unsupported-filter');
 const b=fieldmatchBuffers(settings,format,width,height);
 let lastn=0n,lastscdiff=0;
 return {
  decide(w:Window,flags:{readonly interlaced:boolean;readonly tff:boolean},frameCount:bigint):FieldmatchDecision{
   for(const frame of [w.prv,w.src,w.nxt])if(frame.width!==width||frame.height!==height)throw new VideoFilterParseError('fieldmatch frame size changes are not implemented',1,'unsupported-filter');
   const combs=[-1,-1,-1,-1,-1],gen:(VideoFrameData|null|undefined)[]=[undefined,undefined,undefined,undefined,undefined];
   const order=settings.order!==-1?settings.order:flags.interlaced?(flags.tff?1:0):1,field=settings.field!==-1?settings.field:order,fxo=field^order?fxo1m:fxo0m;
   gen[mC]=null;// av_frame_clone(fm->src)
   const loadComb=(mid:number)=>{
    if(combs[mid]!<0){
     if(gen[mid]===undefined)gen[mid]=fieldmatchWeave(mid,field,w,maxFrameBytes);
     combs[mid]=calcCombedScore(settings,b,gen[mid]===null?w.src:gen[mid]!);
    }
   };
   const checkmm=(m1:number,m2:number)=>{
    loadComb(m1);loadComb(m2);
    const a=combs[m1]!,c=combs[m2]!;
    if((c*3<a||c*2<a&&a>settings.combpel)&&Math.abs(c-a)>=30&&c<settings.combpel)return m2;
    return m1;
   };
   let match=compareFields(settings,b,w,fxo[mC],fxo[mP],field);
   if(settings.mode===MODE_PCN||settings.mode===MODE_PCN_UB)match=compareFields(settings,b,w,match,fxo[mN],field);
   let sc=false;
   if(settings.combmatch===COMBMATCH_SC){
    if(lastn===frameCount-1n){if(lastscdiff>b.scthresh)sc=true;}
    else if(lumaAbsDiff(w.prv,w.src)>b.scthresh)sc=true;
    if(!sc){lastn=frameCount;lastscdiff=lumaAbsDiff(w.src,w.nxt);sc=lastscdiff>b.scthresh;}
   }
   if(settings.combmatch===COMBMATCH_FULL||settings.combmatch===COMBMATCH_SC&&sc){
    switch(settings.mode){
     case MODE_PC:match=checkmm(match,match===fxo[mP]?fxo[mC]:fxo[mP]);break;
     case MODE_PC_N:match=checkmm(match,fxo[mN]);break;
     case MODE_PC_U:match=checkmm(match,fxo[mU]);break;
     case MODE_PC_N_UB:match=checkmm(match,fxo[mN]);match=checkmm(match,fxo[mU]);match=checkmm(match,fxo[mB]);break;
     case MODE_PCN:match=checkmm(match,match===fxo[mP]?fxo[mC]:fxo[mP]);break;
     case MODE_PCN_UB:match=checkmm(match,fxo[mU]);match=checkmm(match,fxo[mB]);break;
    }
   }
   const combed=combs[match]!>=settings.combpel;
   if(combed&&settings.combmatch===COMBMATCH_FULL)match=mC;
   let frame:VideoFrameData|null;
   if(match===mC)frame=null;
   else frame=gen[match]??fieldmatchWeave(match,field,w,maxFrameBytes);
   return {match,field,combed,frame,combs,sc};
  }
 };
}
/** A retained-frame reference count: a held frame is released once no window, queue or pending output names it. */
function createReferences<F>(release:(slot:BufferedFrame<F>)=>void){
 const counts=new Map<BufferedFrame<F>,number>();
 return {
  retain(slot:BufferedFrame<F>){counts.set(slot,(counts.get(slot)??0)+1);},
  drop(slot:BufferedFrame<F>){const n=(counts.get(slot)??0)-1;if(n<0)throw new Error('Inverse telecine reference underflow');if(n)counts.set(slot,n);else{counts.delete(slot);release(slot);}},
  held:()=>[...counts.keys()]
 };
}
/**
 * vf_fieldmatch.c under its own activate, single input (ppsrc=0). The sliding window prv/src/nxt starts with prv == src on
 * the first frame; each frame after the first makes src's decision, and EOF repeats the last frame as nxt. An mC match
 * forwards src itself, any other match a fresh weave with src's properties. AV_FRAME_FLAG_INTERLACED is cleared, or set for
 * a frame still combed with the top-field flag from the matching field. Every input status passes to the output with its
 * own pts (EOF after the flush).
 */
export function createFieldmatchConverter<F>(settings:FieldmatchSettings,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const {video,maxFrameBytes,interlaced,tff}=accessors('fieldmatch',options);
 const geometry=options.geometry;
 if(!geometry)throw new Error('fieldmatch converter needs the negotiated geometry');
 const engine=createFieldmatchEngine(settings,geometry.format,geometry.width,geometry.height,maxFrameBytes);
 return createBufferedRateConverter<F>('fieldmatch',options,ivtcScalarBytes+fieldmatchStateBytes(settings,geometry.format,geometry.width,geometry.height),release=>{
  const refs=createReferences<F>(release);
  let prv:BufferedFrame<F>|null=null,src:BufferedFrame<F>|null=null,nxt:BufferedFrame<F>|null=null,sent=0n,ended:{status:number;pts:bigint|null}|null=null;
  const queue:{readonly output:VideoRateOutput<F>;readonly slot:BufferedFrame<F>|null}[]=[],returned:BufferedFrame<F>[]=[];
  const filterFrame=(input:BufferedFrame<F>|null)=>{
   // SLIDING_FRAME_WINDOW
   if(prv!==src&&prv)refs.drop(prv);
   prv=src;src=nxt;
   if(input){nxt=input;refs.retain(input);}
   if(!prv)prv=src;
   if(!prv)return;
   const decision=engine.decide({prv:video(prv.frame),src:video(src!.frame),nxt:video(nxt!.frame)},{interlaced:interlaced(src!.frame),tff:tff(src!.frame)},sent);
   const flags=decision.combed?{interlaced:true,topFieldFirst:decision.field===1}:{interlaced:false};
   if(decision.frame===null){refs.retain(src!);queue.push({output:{frame:src!.frame,pts:src!.pts,duration:null,...flags},slot:src});}
   else queue.push({output:{generated:decision.frame,pts:src!.pts,duration:src!.duration,interlaced:flags.interlaced,topFieldFirst:decision.combed?decision.field===1:tff(src!.frame)},slot:null});
   sent++;
  };
  const next=():VideoRateActivation<F>=>{const entry=queue.shift()!;if(entry.slot)returned.push(entry.slot);return {kind:'frame',output:entry.output};};
  return {
   held:()=>refs.held(),
   step(port,wanted):VideoRateActivation<F>{
    for(const slot of returned.splice(0))refs.drop(slot);
    if(queue.length)return next();
    if(ended)return {kind:'status',status:ended.status,pts:ended.pts};
    for(let held=port.take();held;held=port.take()){
     filterFrame(held);
     if(queue.length)return next();
    }
    const acknowledged=port.acknowledge();
    if(acknowledged){
     if(acknowledged.status===AVERROR_EOF)filterFrame(null);
     ended={status:acknowledged.status,pts:acknowledged.pts};
     return queue.length?next():{kind:'status',status:ended.status,pts:ended.pts};
    }
    return wanted?{kind:'request'}:{kind:'not-ready'};
   }
  };
 });
}

// ---------------------------------------------------------------------------------------------------------------------
// decimate
// ---------------------------------------------------------------------------------------------------------------------

/** decimate_options after parsing (ppsrc and mixed are refused by the parser unless 0). */
export interface DecimateSettings {readonly cycle:number;readonly dupthresh:number;readonly scthresh:number;readonly blockx:number;readonly blocky:number;readonly chroma:boolean}
/** config_output: the constant frame rate check (EINVAL), dec_tb = 1/fps * cycle/(cycle-1) (av_mul_q) as time base and its
 * inverse as frame rate. The chroma block check before it needs the negotiated format (the descriptor's validate). */
export function decimateClock(settings:DecimateSettings,input:VideoRateClock):VideoRateClock{
 const fps=input.frameRate;
 if(fps.num===0n||fps.den===0n)throw new VideoFilterParseError(`The input needs a constant frame rate; current rate of ${fps.num}/${fps.den} is invalid`,234,'invalid-arguments');
 const timeBase=mulQ(invQ(fps),{num:BigInt(settings.cycle),den:BigInt(settings.cycle-1)});
 return Object.freeze({timeBase,frameRate:invQ(timeBase)});
}
/** The per-instance metric geometry of config_output: thresholds, block counts and chroma subsampling. */
export function decimateMetrics(settings:DecimateSettings,format:string,width:number,height:number){
 const {hsub,vsub,planes}=subsampling(format,width,height);
 const maxValue=255;
 return Object.freeze({hsub,vsub,planes,
  scthresh:Math.trunc(maxValue*width*height*settings.scthresh/100),
  dupthresh:Math.trunc(maxValue*settings.blockx*settings.blocky*settings.dupthresh/100),
  nxblocks:Math.trunc((width+settings.blockx/2-1)/(settings.blockx/2)),nyblocks:Math.trunc((height+settings.blocky/2-1)/(settings.blocky/2))});
}
type DecimateMetrics=ReturnType<typeof decimateMetrics>;
/** calc_diffs: block sums of absolute differences over half-block cells, then the largest 2x2 cell sum (maxbdiff, -1 when
 * there is no 2x2 cell) and the total. */
export function decimateDiffs(settings:DecimateSettings,m:DecimateMetrics,f1:VideoFrameData,f2:VideoFrameData):{readonly maxbdiff:number;readonly totdiff:number}{
 const bdiffs=new Float64Array(m.nxblocks*m.nyblocks),a=planesOfFrame(f1,'decimate'),b=planesOfFrame(f2,'decimate');
 const planes=settings.chroma&&a.length>=3?3:1;
 for(let plane=0;plane<planes;plane++){
  const width=plane?ceilShift(f1.width,m.hsub):f1.width,height=plane?ceilShift(f1.height,m.vsub):f1.height;
  let hblockx=settings.blockx/2,hblocky=settings.blocky/2;
  if(plane){hblockx>>=m.hsub;hblocky>>=m.vsub;}
  const p=a[plane]!,q=b[plane]!;
  for(let y=0;y<height;y++){
   const ydest=Math.trunc(y/hblocky),r1=y*p.stride,r2=y*q.stride;let xdest=0;
   for(let x=0;x<width;x+=hblockx){
    let acc=0;const end=Math.min(width,x+hblockx);
    for(let xl=x;xl<end;xl++)acc+=Math.abs(p.data[r1+xl]!-q.data[r2+xl]!);
    const index=ydest*m.nxblocks+xdest;
    if(index>=bdiffs.length)throw new VideoFilterParseError('decimate block metrics exceed their allocation',1,'unsupported-filter');
    bdiffs[index]!+=acc;xdest++;
   }
  }
 }
 let maxdiff=-1;
 for(let i=0;i<m.nyblocks-1;i++)for(let j=0;j<m.nxblocks-1;j++){
  const tmp=bdiffs[i*m.nxblocks+j]!+bdiffs[i*m.nxblocks+j+1]!+bdiffs[(i+1)*m.nxblocks+j]!+bdiffs[(i+1)*m.nxblocks+j+1]!;
  if(tmp>maxdiff)maxdiff=tmp;
 }
 let totdiff=0;for(const value of bdiffs)totdiff+=value;
 return {maxbdiff:maxdiff,totdiff};
}
/** The frame a complete cycle drops: the last scene change when no frame is below dupthresh, else the lowest maxbdiff. */
export function decimateDrop(m:DecimateMetrics,queue:readonly {readonly maxbdiff:number;readonly totdiff:number}[]):number{
 let scpos=-1,duppos=-1,lowest=0;
 for(let i=0;i<queue.length;i++){
  if(queue[i]!.totdiff>m.scthresh)scpos=i;
  if(queue[i]!.maxbdiff<queue[lowest]!.maxbdiff)lowest=i;
 }
 if(queue[lowest]!.maxbdiff<m.dupthresh)duppos=lowest;
 return scpos>=0&&duppos<0?scpos:lowest;
}
/**
 * vf_decimate.c under its own activate, single input (ppsrc=0, mixed=0). Each frame's metrics compare it with the previous
 * one (the last frame of the previous cycle for the first; INT64_MAX without one). A complete cycle of `cycle` frames drops
 * one and forwards the others with duration 1 and pts start_pts (the first forwarded pts rescaled, or 0), then last pts + 1.
 * EOF forwards the partial cycle whole, and the output status takes the last output pts (0 before any).
 */
export function createDecimateConverter<F>(settings:DecimateSettings,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const {video}=accessors('decimate',options),geometry=options.geometry;
 if(!geometry)throw new Error('decimate converter needs the negotiated geometry');
 const clock=decimateClock(settings,input),metrics=decimateMetrics(settings,geometry.format,geometry.width,geometry.height);
 return createBufferedRateConverter<F>('decimate',options,ivtcScalarBytes+metrics.nxblocks*metrics.nyblocks*8+settings.cycle*24,release=>{
  const refs=createReferences<F>(release);
  const queue:{slot:BufferedFrame<F>|null;maxbdiff:number;totdiff:number}[]=Array.from({length:settings.cycle},()=>({slot:null,maxbdiff:0,totdiff:0}));
  let fid=0,last:BufferedFrame<F>|null=null,lastPts=0n,lastDuration=0n,startPts=NOPTS,ended:{status:number;pts:bigint|null}|null=null;
  const outputs:{readonly output:VideoRateOutput<F>;readonly slot:BufferedFrame<F>}[]=[],returned:BufferedFrame<F>[]=[];
  const filterFrame=(inFrame:BufferedFrame<F>|null)=>{
   queue[fid]!.slot=inFrame;
   let drop=-2147483648;
   if(inFrame){
    refs.retain(inFrame);
    const prv=fid?queue[fid-1]!.slot:last;
    if(!prv){queue[fid]!.maxbdiff=Infinity;queue[fid]!.totdiff=Infinity;}
    else{const diffs=decimateDiffs(settings,metrics,video(prv.frame),video(inFrame.frame));queue[fid]!.maxbdiff=diffs.maxbdiff;queue[fid]!.totdiff=diffs.totdiff;}
    if(++fid!==settings.cycle)return;
    if(last)refs.drop(last);
    last=inFrame;refs.retain(inFrame);
    fid=0;
    drop=decimateDrop(metrics,queue);
   }
   for(let i=0;i<settings.cycle&&queue[i]!.slot;i++){
    const slot=queue[i]!.slot!;queue[i]!.slot=null;
    if(i===drop){refs.drop(slot);continue;}
    if(slot.pts!==NOPTS&&startPts===NOPTS)startPts=rescaleQRounding(slot.pts,input.timeBase,clock.timeBase,AV_ROUND_NEAR_INF);
    const pts=lastDuration?int64(lastPts+lastDuration):startPts===NOPTS?0n:startPts;
    lastDuration=1n;lastPts=pts;
    outputs.push({output:{frame:slot.frame,pts,duration:1n},slot});
   }
  };
  const next=():VideoRateActivation<F>=>{const entry=outputs.shift()!;returned.push(entry.slot);return {kind:'frame',output:entry.output};};
  return {
   held:()=>refs.held(),
   step(port,wanted):VideoRateActivation<F>{
    for(const slot of returned.splice(0))refs.drop(slot);
    if(outputs.length)return next();
    if(ended)return {kind:'status',status:ended.status,pts:ended.pts};
    for(let held=port.take();held;held=port.take()){
     filterFrame(held);
     if(outputs.length)return next();
    }
    const acknowledged=port.acknowledge();
    // Only AVERROR_EOF is acted on (the flush and the output status with last_pts); another status falls through to the
    // frame request without setting an output status.
    if(acknowledged&&acknowledged.status===AVERROR_EOF){
     filterFrame(null);
     ended={status:AVERROR_EOF,pts:lastPts};
     return outputs.length?next():{kind:'status',status:ended.status,pts:ended.pts};
    }
    return wanted?{kind:'request'}:{kind:'not-ready'};
   }
  };
 });
}

// ---------------------------------------------------------------------------------------------------------------------
// detelecine
// ---------------------------------------------------------------------------------------------------------------------

/** The parsed detelecine pattern: digits, pts = sum / (2 * digits) (unreduced), and init's pattern_pos and init_len for start_frame. */
export interface DetelecineSettings {readonly firstField:0|1;readonly pattern:readonly number[];readonly ptsNum:bigint;readonly ptsDen:bigint;readonly patternPos:number;readonly initLen:number}
/** init: the pattern checks are the parser's; start_frame >= sum fails with 'Provided start_frame is too big.'. */
export function detelecineSettings(firstField:0|1,pattern:string,startFrame:number):DetelecineSettings{
 const digits=[...pattern].map(Number);
 if(!digits.length||digits.some(digit=>!Number.isInteger(digit)||digit<0||digit>9))throw new Error('Invalid detelecine pattern');
 const sum=digits.reduce((a,b)=>a+b,0);
 if(startFrame>=sum)throw new VideoFilterInitError('Provided start_frame is too big.',183);
 let patternPos=0,initLen=0;
 if(startFrame!==0){
  let nfields=0;
  for(const digit of digits){nfields+=digit;patternPos++;if(nfields>=2*startFrame){initLen=nfields-2*startFrame;break;}}
 }
 return Object.freeze({firstField,pattern:Object.freeze(digits),ptsNum:BigInt(sum),ptsDen:BigInt(2*digits.length),patternPos,initLen});
}
/** detelecine config_output: frame rate * 2n / sum, time base * sum / 2n (av_mul_q), ts_unit = 1 / (frame rate * time base). */
export function detelecineClock(settings:DetelecineSettings,input:VideoRateClock):VideoRateClock&{readonly tsUnit:Rational}{
 const fps=input.frameRate;
 if(fps.num===0n||fps.den===0n)throw new VideoFilterParseError(`The input needs a constant frame rate; current rate of ${fps.num}/${fps.den} is invalid`,234,'invalid-arguments');
 const pts={num:settings.ptsNum,den:settings.ptsDen},frameRate=mulQ(fps,invQ(pts)),timeBase=mulQ(input.timeBase,pts);
 return Object.freeze({timeBase,frameRate,tsUnit:invQ(mulQ(frameRate,timeBase))});
}
/** The detelecine merge: first_field lines from the new picture, the other lines from the buffered one, with the new
 * picture's properties. */
export function detelecineMerge(cur:VideoFrameData,buffered:VideoFrameData,firstField:0|1,maxFrameBytes:number):VideoFrameData{
 const a=planesOf(cur,'detelecine'),b=planesOf(buffered,'detelecine');
 if(buffered.width!==cur.width||buffered.height!==cur.height||buffered.pixelFormat!==cur.pixelFormat)throw new Error('detelecine input frames differ in format or size');
 const out=allocate(cur,cur.width,cur.height,maxFrameBytes,'detelecine'),later=(firstField^1) as 0|1;
 for(const [index,plane]of out.planes.entries()){
  const earlier=a[index]!,next=b[index]!;
  copyPlane(plane.data,plane.stride*firstField,plane.stride*2,earlier.data,earlier.stride*firstField,earlier.stride*2,plane.rowBytes,Math.trunc((plane.height-firstField+1)/2));
  copyPlane(plane.data,plane.stride*later,plane.stride*2,next.data,next.stride*later,next.stride*2,plane.rowBytes,Math.trunc((plane.height-later+1)/2));
 }
 return out.frame;
}
/**
 * vf_detelecine.c filter_frame under the default activate. start_time latches the first pts (again while it is NOPTS).
 * Pending skipped fields drop whole frames (two or more) or buffer the frame (one); otherwise the next non-zero pattern
 * digit decides between the buffered picture as is, a merge of this frame's first_field lines with the buffered picture,
 * and this frame as is, possibly buffering it. Outputs take this frame's properties (flags included) and duration, pts
 * start_time + av_rescale(frames sent, ts_unit). The input status reaches the output with guess_status_pts.
 */
export function createDetelecineConverter<F>(settings:DetelecineSettings,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):BufferedRateConverter<F>{
 const {video,maxFrameBytes,interlaced,tff}=accessors('detelecine',options),clock=detelecineClock(settings,input);
 if(clock.tsUnit.den<=0n||clock.tsUnit.num<0n)throw new VideoFilterParseError('detelecine with this pattern and clock is not implemented',1,'unsupported-filter');
 const frameBytes=options.geometry?pixelLayout(videoStoragePixelFormat(options.geometry.format),options.geometry.width,options.geometry.height).bytes:0;
 return createBufferedRateConverter<F>('detelecine',options,ivtcScalarBytes+3*frameBytes,release=>{
  const pattern=settings.pattern;
  let startTime=NOPTS,nskip=0,position=settings.patternPos,initLen=settings.initLen,occupied=false,temp:VideoFrameData|null=null,sent=0n,status:number|null=null,current:bigint|null=null;
  const queue:VideoRateOutput<F>[]=[];
  const filterFrame=(held:BufferedFrame<F>)=>{
   try{
    if(startTime===NOPTS)startTime=held.pts;
    const frame=video(held.frame);
    if(nskip>=2){nskip-=2;return;}
    if(nskip>=1){temp=copyFrame(frame,maxFrameBytes,'detelecine');occupied=true;nskip--;return;}
    let len=initLen;initLen=0;
    const advance=()=>{
     while(!len&&position<pattern.length){len=pattern[position]!;position++;}
     if(position>=pattern.length)position=0;
    };
    advance();
    if(!len)return;
    const out:VideoFrameData[]=[];
    if(len===1&&occupied){
     occupied=false;
     out.push({...copyFrame(temp!,maxFrameBytes,'detelecine'),metadata:{...frame.metadata}});
     len=0;advance();
     occupied=false;
    }
    if(occupied){
     out.push(detelecineMerge(frame,temp!,settings.firstField,maxFrameBytes));
     occupied=false;
     if(len<=2){temp=copyFrame(frame,maxFrameBytes,'detelecine');occupied=true;}
     len=len>=3?len-3:0;
    }else if(len>=2){
     out.push(copyFrame(frame,maxFrameBytes,'detelecine'));len-=2;
    }else if(len===1){
     out.push(copyFrame(frame,maxFrameBytes,'detelecine'));
     temp=copyFrame(frame,maxFrameBytes,'detelecine');occupied=true;len--;
    }
    if(len===1&&occupied){len--;occupied=false;}
    nskip=len;
    const flags={interlaced:interlaced(held.frame),topFieldFirst:tff(held.frame)};
    for(const generated of out){
     const pts=int64((startTime===NOPTS?0n:startTime)+rescaleRounding(sent,clock.tsUnit.num,clock.tsUnit.den,AV_ROUND_NEAR_INF));
     queue.push({generated,pts,duration:held.duration,...flags});
     sent++;
    }
   }finally{release(held);}
  };
  return {
   held:()=>[],
   step(port,wanted):VideoRateActivation<F>{
    if(queue.length)return {kind:'frame',output:queue.shift()!};
    if(status===null){
     for(let held=port.take();held;held=port.take()){
      if(held.pts!==NOPTS)current=held.pts;
      filterFrame(held);
      if(queue.length)return {kind:'frame',output:queue.shift()!};
     }
     const acknowledged=port.acknowledge();
     if(!acknowledged)return wanted?{kind:'request'}:{kind:'not-ready'};
     status=acknowledged.status;if(acknowledged.pts!==null)current=acknowledged.pts;
    }
    return {kind:'status',status,pts:current===null?null:rescaleQRounding(current,input.timeBase,clock.timeBase,AV_ROUND_NEAR_INF)};
   }
  };
 });
}
