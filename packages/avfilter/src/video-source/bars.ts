// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vsrc_testsrc.c (the rainbow/rainbow100/rainbowhd/wobnair and pluge colour tables,
// draw_bar, smptebars_pix_fmts, smptebars_query_formats, pal75bars_fill_picture, pal100bars_fill_picture,
// smptebars_fill_picture and smptehdbars_fill_picture by Paul B Mahol, and the palbars/smptebars classes over the shared
// options). See ../../NOTICE-VIDEO-SOURCES and docs/contributing/video-sources.md.
import {VideoSourceError} from './options.js';

export type BarsSourceName='smptebars'|'smptehdbars'|'pal75bars'|'pal100bars';
/** AV_CEIL_RSHIFT for non-negative values. */
const ceilShift=(a:number,b:number)=>-((-a)>>b);
/** smptebars_pix_fmts in list order: ff_set_pixel_formats_from_list2 keeps it, so yuv420p is the pick of an all-format sink. */
export const barsPixelFormats:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv440p','yuv444p','yuv410p','yuv411p']);
/** log2_chroma_w and log2_chroma_h of each member. */
const chromaShifts:Readonly<Record<string,readonly [number,number]>>=Object.freeze({yuv420p:[1,1],yuv422p:[1,0],yuv440p:[0,1],yuv444p:[0,0],yuv410p:[2,2],yuv411p:[2,0]});
/** The members without a shared avutil wire layout: they are written exactly as drawn (never converted). */
const drawnOnlyPixelFormats:readonly string[]=Object.freeze(['yuv440p','yuv410p','yuv411p']);
/**
 * Bytes of a tight Y/U/V picture (rawvideo packet size: w*h plus two AV_CEIL_RSHIFT planes) for the bar-only formats, or null for
 * formats whose layout comes from avutil's pixelLayout.
 */
export function videoSourcePictureBytes(format:string,width:number,height:number):number|null {
 if(!drawnOnlyPixelFormats.includes(format))return null;
 const [log2w,log2h]=chromaShifts[format]!;
 return width*height+2*ceilShift(width,log2w)*ceilShift(height,log2h);
}
/**
 * smptebars_query_formats tags the link MPEG range and AVCOL_SPC_BT709 only when ctx->name is exactly "smptehdbars". The graph
 * parser names instances Parsed_<filter>_<n> (or <filter>@<id>), so through -f lavfi and -filter_complex every one of these
 * sources negotiates AVCOL_SPC_BT470BG, as the pinned reference reports (csp:bt470bg range:tv for smptehdbars too).
 */
export const barsColorSpace='bt470bg',barsColorRange='tv';

type Color=readonly [number,number,number,number];
const rainbow:readonly Color[]=[[180,128,128,255],[162,44,142,255],[131,156,44,255],[112,72,58,255],[84,184,198,255],[65,100,212,255],[35,212,114,255]];
const rainbow100:readonly Color[]=[[235,128,128,255],[210,16,146,255],[170,166,16,255],[145,54,34,255],[106,202,222,255],[81,90,240,255],[41,240,110,255]];
const rainbowhd:readonly Color[]=[[180,128,128,255],[168,44,136,255],[145,147,44,255],[133,63,52,255],[63,193,204,255],[51,109,212,255],[28,212,120,255]];
const wobnair:readonly Color[]=[[35,212,114,255],[19,128,128,255],[84,184,198,255],[19,128,128,255],[131,156,44,255],[19,128,128,255],[180,128,128,255]];
const white:Color=[235,128,128,255];
/* pluge pulses */
const neg4ire:Color=[7,128,128,255],pos4ire:Color=[24,128,128,255];
/* fudged Q/-I */
const iPixel:Color=[57,156,97,255],qPixel:Color=[44,171,147,255];
const gray40:Color=[104,128,128,255],gray15:Color=[49,128,128,255],cyan:Color=[188,154,16,255],yellow:Color=[219,16,138,255],blue:Color=[32,240,118,255],red:Color=[63,102,240,255];
const black0:Color=[16,128,128,255],black2:Color=[20,128,128,255],black4:Color=[25,128,128,255],neg2:Color=[12,128,128,255];

/** C int division (truncation toward zero) on values that stay within int. */
const div=(a:number,b:number)=>(a/b)|0;
/** FFALIGN(x, a) on int: (x + a - 1) & ~(a - 1), negative values included. */
const align=(x:number,a:number)=>(x+a-1)&~(a-1);

/** A tight three-plane picture (Y, then the two chroma planes) with draw_bar's clipping. */
class BarPicture {
 readonly data:Uint8Array;
 readonly covered:Uint8Array;
 private readonly widths:readonly number[];
 private readonly offsets:readonly number[];
 constructor(readonly width:number,readonly height:number,readonly log2w:number,readonly log2h:number){
  const cw=ceilShift(width,log2w),ch=ceilShift(height,log2h);
  this.widths=[width,cw,cw];this.offsets=[0,width*height,width*height+cw*ch];
  const bytes=width*height+2*cw*ch;
  this.data=new Uint8Array(bytes);this.covered=new Uint8Array(bytes);
 }
 /**
  * draw_bar: x and y clamp to the last column and row, w and h to what is left (never negative); each plane then gets row py
  * memset with the colour (even when ph is 0) and ph - 1 further copies of it, chroma positions shifted down and sizes rounded up.
  */
 bar(color:Color,x:number,y:number,w:number,h:number):void {
  x=Math.min(x,this.width-1);y=Math.min(y,this.height-1);
  w=Math.max(Math.min(w,this.width-x),0);h=Math.max(Math.min(h,this.height-y),0);
  if(x<0||y<0)throw new Error(`draw_bar position ${x},${y} is negative`);
  for(let plane=0;plane<3;plane++){
   const c=color[plane]!,chroma=plane!==0;
   const px=chroma?x>>this.log2w:x,pw=chroma?ceilShift(w,this.log2w):w,py=chroma?y>>this.log2h:y,ph=chroma?ceilShift(h,this.log2h):h;
   const linesize=this.widths[plane]!,base=this.offsets[plane]!;
   for(let row=0;row<Math.max(ph,1);row++){
    const start=base+(py+row)*linesize+px;
    this.data.fill(c,start,start+pw);this.covered.fill(1,start,start+pw);
   }
  }
 }
}

function pal75bars(p:BarPicture):void {
 const rw=align(div(p.width+7,8),1<<p.log2w);let x=0;
 p.bar(white,x,0,rw,p.height);x+=rw;
 for(let i=1;i<7;i++){p.bar(rainbow[i]!,x,0,rw,p.height);x+=rw;}
 p.bar(black0,x,0,rw,p.height);
}
function pal100bars(p:BarPicture):void {
 const rw=align(div(p.width+7,8),1<<p.log2w);let x=0;
 for(let i=0;i<7;i++){p.bar(rainbow100[i]!,x,0,rw,p.height);x+=rw;}
 p.bar(black0,x,0,rw,p.height);
}
function smptebars(p:BarPicture):void {
 const cw=1<<p.log2w,ch=1<<p.log2h;
 const rw=align(div(p.width+6,7),cw),rh=align(div(p.height*2,3),ch),wh=align(div(p.height*3,4)-rh,ch),pw=align(div(rw*5,4),cw),ph=p.height-wh-rh;
 let x=0,tmp:number;
 for(let i=0;i<7;i++){
  p.bar(rainbow[i]!,x,0,rw,rh);
  p.bar(wobnair[i]!,x,rh,rw,wh);
  x+=rw;
 }
 x=0;
 p.bar(iPixel,x,rh+wh,pw,ph);x+=pw;
 p.bar(white,x,rh+wh,pw,ph);x+=pw;
 p.bar(qPixel,x,rh+wh,pw,ph);x+=pw;
 tmp=align(5*rw-x,cw);
 p.bar(black0,x,rh+wh,tmp,ph);x+=tmp;
 tmp=align(div(rw,3),cw);
 p.bar(neg4ire,x,rh+wh,tmp,ph);x+=tmp;
 p.bar(black0,x,rh+wh,tmp,ph);x+=tmp;
 p.bar(pos4ire,x,rh+wh,tmp,ph);x+=tmp;
 p.bar(black0,x,rh+wh,p.width-x,ph);
}
function smptehdbars(p:BarPicture):void {
 const cw=1<<p.log2w,ch=1<<p.log2h,W=p.width,H=p.height;
 let x=0,y=0,tmp:number;
 const dw=align(div(W,8),cw);
 let rh=align(div(H*7,12),ch);
 p.bar(gray40,x,0,dw,rh);x+=dw;
 let rw=align(div(div(W+3,4)*3,7),cw);
 for(let i=0;i<7;i++){p.bar(rainbowhd[i]!,x,0,rw,rh);x+=rw;}
 p.bar(gray40,x,0,W-x,rh);
 y=rh;
 rh=align(div(H,12),ch);
 p.bar(cyan,0,y,dw,rh);
 x=dw;
 p.bar(iPixel,x,y,rw,rh);x+=rw;
 tmp=rw*6;
 p.bar(rainbowhd[0]!,x,y,tmp,rh);x+=tmp;
 const lw=x;
 p.bar(blue,x,y,W-x,rh);
 y+=rh;
 p.bar(yellow,0,y,dw,rh);
 x=dw;
 p.bar(qPixel,x,y,rw,rh);x+=rw;
 for(let i=0;i<tmp;i+=cw){
  // yramp[0] = i * 255 / tmp stored in a uint8_t.
  p.bar([div(i*255,tmp)&255,128,128,255],x,y,cw,rh);
  x+=cw;
 }
 p.bar(red,x,y,W-x,rh);
 y+=rh;
 p.bar(gray15,0,y,dw,H-y);
 x=dw;
 tmp=align(div(rw*3,2),cw);
 p.bar(black0,x,y,tmp,H-y);x+=tmp;
 tmp=align(rw*2,cw);
 p.bar(white,x,y,tmp,H-y);x+=tmp;
 tmp=align(div(rw*5,6),cw);
 p.bar(black0,x,y,tmp,H-y);x+=tmp;
 tmp=align(div(rw,3),cw);
 p.bar(neg2,x,y,tmp,H-y);x+=tmp;
 p.bar(black0,x,y,tmp,H-y);x+=tmp;
 p.bar(black2,x,y,tmp,H-y);x+=tmp;
 p.bar(black0,x,y,tmp,H-y);x+=tmp;
 p.bar(black4,x,y,tmp,H-y);x+=tmp;
 rw=lw-x;
 p.bar(black0,x,y,rw,H-y);x+=rw;
 p.bar(gray15,x,y,W-x,H-y);
}
const fills:Readonly<Record<BarsSourceName,(picture:BarPicture)=>void>>={smptebars,smptehdbars,pal75bars,pal100bars};

/**
 * The draw_once picture of one bar source in a negotiated smptebars_pix_fmts member, on tight Y/U/V planes. Natively the
 * picture lives in an uninitialized pool frame; a geometry leaving any byte undrawn would expose that memory, so it is refused.
 */
export function drawBars(name:BarsSourceName,format:string,width:number,height:number):Uint8Array {
 const shifts=chromaShifts[format];
 if(!shifts)throw new VideoSourceError('unsupported',`${name} output in pixel format ${format} is not implemented (implemented: ${barsPixelFormats.join(', ')})`);
 const picture=new BarPicture(width,height,shifts[0],shifts[1]);
 fills[name](picture);
 const hole=picture.covered.indexOf(0);
 if(hole>=0)throw new VideoSourceError('unsupported',`${name} at ${width}x${height} in ${format} leaves byte ${hole} undrawn: Native would output uninitialized frame memory there`);
 return picture.data;
}
/** A renderer repeating the draw_once picture, drawn when the renderer is created so refusals precede any output. */
export function createBarsRenderer(name:BarsSourceName,format:string,width:number,height:number):(index:bigint,output:Uint8Array)=>void {
 const picture=drawBars(name,format,width,height);
 return (_index,output)=>{output.set(picture);};
}
