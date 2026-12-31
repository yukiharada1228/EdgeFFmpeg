// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vsrc_testsrc.c (testsrc_options, draw_rectangle, draw_digit, test_fill_picture),
// based on the test pattern generator by Nicolas George. See ../../NOTICE-VIDEO-SOURCES and docs/contributing/video-sources.md.
import {commonVideoSourceOptions} from './options.js';
import type {VideoSourceOption,VideoSourceRational} from './options.js';

/** testsrc_options in AVOption order: COMMON_OPTIONS, then decimals/n. */
export const testsrcOptions:readonly VideoSourceOption[]=Object.freeze([
 ...commonVideoSourceOptions,
 {name:'decimals',field:'decimals',type:{kind:'int',min:0,max:17,defaultValue:0}},
 {name:'n',field:'decimals',type:{kind:'int',min:0,max:17,defaultValue:0}}
] as const);
const GRADIENT_SIZE=6*256,INT_MAX=2147483647;
/** M_LOG2_10 of libavutil/mathematics.h; ff_exp10(x) is exp2(M_LOG2_10 * x). */
const M_LOG2_10=3.32192809488736234787;
/** draw_rectangle on packed rgb24: w and h in segment_width units, every byte of each row set to val. */
function drawRectangle(val:number,data:Uint8Array,dst:number,linesize:number,segment:number,x:number,y:number,w:number,h:number):void {
 dst+=segment*(3*x+y*linesize);w*=segment*3;h*=segment;
 for(let i=0;i<h;i++){data.fill(val,dst,dst+w);dst+=linesize;}
}
/** The seven segments of draw_digit as {x, y, w, h} and the per-digit masks (TOP, MID, BOT, LEFT_TOP, LEFT_BOT, RIGHT_TOP, RIGHT_BOT). */
const segments:readonly (readonly [number,number,number,number])[]=[[1,0,5,1],[1,6,5,1],[1,12,5,1],[0,1,1,5],[0,7,1,5],[6,1,1,5],[6,7,1,5]];
const masks=[1|4|8|16|32|64,32|64,1|2|4|16|32,1|2|4|32|64,2|8|32|64,1|4|2|8|64,1|4|2|8|16|64,1|32|64,1|4|2|8|16|32|64,1|4|2|8|32|64];
function drawDigit(digit:number,data:Uint8Array,dst:number,linesize:number,segment:number):void {
 const mask=masks[digit]!;
 drawRectangle(0,data,dst,linesize,segment,0,0,8,13);
 for(let i=0;i<segments.length;i++)if(mask&(1<<i)){const [x,y,w,h]=segments[i]!;drawRectangle(255,data,dst,linesize,segment,x,y,w,h);}
}
/** C int arithmetic on 32-bit values: products wrap, quotients truncate toward zero. */
const div=(a:number,b:number)=>(a/b)|0;
/**
 * test_fill_picture for frame nb_frame = index on a tight rgb24 buffer: the colored bars with the inverted circle, the sliding
 * color line (unsigned 32-bit grad arithmetic) copied over height/8 rows, and the seconds counter with `decimals` digits.
 */
export function createTestsrcRenderer(width:number,height:number,timeBase:VideoSourceRational,decimals:number):(index:bigint,output:Uint8Array)=>void {
 const linesize=width*3;
 return (index,data)=>{
  // nb_frame is an unsigned int.
  const nbFrame=Number(BigInt.asUintN(32,index));
  /* draw colored bars and circle */
  const radius=div(width+height|0,4);
  let quad0=(div(Math.imul(width,width),4)+div(Math.imul(height,height),4)|0)-Math.imul(radius,radius)|0;
  let dquadY=1-height|0,row=0;
  for(let y=0;y<height;y++){
   let p=row,color=0,colorRest=0,quad=quad0,dquadX=1-width|0;
   for(let x=0;x<width;x++){
    let icolor=color;
    if(quad<0)icolor^=7;
    quad=quad+dquadX|0;dquadX=dquadX+2|0;
    data[p++]=icolor&1?255:0;
    data[p++]=icolor&2?255:0;
    data[p++]=icolor&4?255:0;
    colorRest+=8;
    if(colorRest>=width){colorRest-=width;color++;}
   }
   quad0=quad0+dquadY|0;dquadY=dquadY+2|0;
   row+=linesize;
  }
  /* draw sliding color line */
  const p0=linesize*div(Math.imul(height,3),4);let p=p0;
  // (256 * nb_frame * time_base.num / time_base.den) % GRADIENT_SIZE in unsigned int.
  let grad=((Math.imul(Math.imul(256,nbFrame)>>>0,timeBase.num)>>>0)/(timeBase.den>>>0)>>>0)%GRADIENT_SIZE;
  let rgrad=0;const dgrad=div(GRADIENT_SIZE,width),drgrad=GRADIENT_SIZE%width;
  for(let x=0;x<width;x++){
   data[p++]=grad<256||grad>=5*256?255:grad>=2*256&&grad<4*256?0:grad<2*256?2*256-1-grad:grad-4*256;
   data[p++]=grad>=4*256?0:grad>=1*256&&grad<3*256?255:grad<1*256?grad:4*256-1-grad;
   data[p++]=grad<2*256?0:grad>=3*256&&grad<5*256?255:grad<3*256?grad-2*256:6*256-1-grad;
   grad+=dgrad;rgrad+=drgrad;
   if(rgrad>=GRADIENT_SIZE){grad++;rgrad-=GRADIENT_SIZE;}
   if(grad>=GRADIENT_SIZE)grad-=GRADIENT_SIZE;
  }
  p=p0;
  for(let y=div(height,8);y>0;y--){data.copyWithin(p+linesize,p,p+3*width);p+=linesize;}
  /* draw digits */
  const seg=div(width,80);
  if(seg>=1&&height>=13*seg){
   const time=timeBase.num/timeBase.den*nbFrame*Math.pow(2,M_LOG2_10*decimals);
   if(time>=INT_MAX)return;
   let p10decimals=1n;for(let x=0;x<decimals;x++)p10decimals*=10n;
   // av_rescale_rnd(nb_frame * time_base.num (unsigned int), p10decimals, time_base.den, AV_ROUND_ZERO) on non-negative operands.
   let second=BigInt(Math.imul(nbFrame,timeBase.num)>>>0)*p10decimals/BigInt(timeBase.den);
   const x=width-div(width-seg*64,2),y=div(height-seg*13,2);
   let q=x*3+y*linesize;
   for(let i=0;i<8;i++){
    q-=3*8*seg;
    drawDigit(Number(second%10n),data,q,linesize,seg);
    second/=10n;
    if(second===0n)break;
   }
  }
 };
}
