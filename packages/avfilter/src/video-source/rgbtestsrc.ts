// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vsrc_testsrc.c (rgbtestsrc_options, rgbtest_put_pixel, rgbtest_fill_picture,
// rgbtest_fill_picture_complement, rgbtest_pix_fmts, rgbtest_config_props), ported from MPlayer vf_rgbtest.c by
// Michael Niedermayer, and ff_fill_rgba_map of libavfilter/drawutils.c. See ../../NOTICE-VIDEO-SOURCES.
import {commonVideoSourceOptions} from './options.js';
import type {VideoSourceOption} from './options.js';

/** rgbtestsrc_options in AVOption order: COMMON_OPTIONS, then complement/co. */
export const rgbtestsrcOptions:readonly VideoSourceOption[]=Object.freeze([
 ...commonVideoSourceOptions,
 {name:'complement',field:'complement',type:{kind:'bool',min:0,max:1,defaultValue:0}},
 {name:'co',field:'complement',type:{kind:'bool',min:0,max:1,defaultValue:0}}
] as const);
/** rgbtest_pix_fmts with the native-endian names of the little-endian reference hosts. */
export const rgbtestsrcNativePixelFormats:readonly string[]=Object.freeze('rgba argb bgra abgr bgr24 rgb24 rgb444le bgr444le rgb565le bgr565le rgb555le bgr555le rgb48le bgr48le rgba64le bgra64le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap14le gbrap16le x2rgb10le x2bgr10le'.split(' '));
/**
 * The eight-bit members with frame storage here (comp[0].depth is 8, so c spans 0..255). The packed 16-bit members
 * (rgb444/bgr444/rgb565/bgr565/rgb555/bgr555) negotiate natively but rgbtest_config_props aborts the pinned reference in
 * ff_fill_rgba_map's assertion, so they are refused rather than given an output Native never produces.
 */
export const rgbtestsrcPixelFormats:readonly string[]=Object.freeze(['rgba','argb','bgra','abgr','bgr24','rgb24','gbrp']);
/** rgbtest_pix_fmts members for which rgbtest_config_props hits av_assert0 in ff_fill_rgba_map (Native aborts). */
export const rgbtestsrcAbortingPixelFormats:readonly string[]=Object.freeze(['rgb444le','bgr444le','rgb565le','bgr565le','rgb555le','bgr555le']);
/** ff_fill_rgba_map byte positions of R, G, B, A. */
const rgbaMaps:Readonly<Record<string,readonly [number,number,number,number]>>={rgb24:[0,1,2,0],bgr24:[2,1,0,0],rgba:[0,1,2,3],argb:[1,2,3,0],bgra:[2,1,0,3],abgr:[3,2,1,0]};
type PutPixel=(data:Uint8Array,x:number,y:number,r:number,g:number,b:number,a:number)=>void;
/** rgbtest_put_pixel for one negotiated format on tight planes (AV_WL24/AV_WL32A byte order, gbrp planes G, B, R). */
function putPixel(format:string,width:number,height:number):PutPixel {
 switch(format){
  case 'rgb24':case 'bgr24':{
   const map=rgbaMaps[format]!;
   return (data,x,y,r,g,b)=>{const at=(y*width+x)*3;data[at+map[0]]=r;data[at+map[1]]=g;data[at+map[2]]=b;};
  }
  case 'rgba':case 'argb':case 'bgra':case 'abgr':{
   const map=rgbaMaps[format]!;
   return (data,x,y,r,g,b,a)=>{const at=(y*width+x)*4;data[at+map[0]]=r;data[at+map[1]]=g;data[at+map[2]]=b;data[at+map[3]]=a;};
  }
  case 'gbrp':{
   const plane=width*height;
   return (data,x,y,r,g,b)=>{const at=y*width+x;data[at]=g;data[plane+at]=b;data[2*plane+at]=r;};
  }
  default:throw new Error(`rgbtestsrc pixel format ${format} is not implemented`);
 }
}
/**
 * The draw_once picture: c = (1 << max(depth, 8)) * x / w per column (depth is 8 or less for every rendered format), the
 * three (or, complemented, six) horizontal bands and alpha = c.
 */
export function createRgbtestsrcRenderer(format:string,width:number,height:number,complement:boolean):(index:bigint,output:Uint8Array)=>void {
 const put=putPixel(format,width,height);let picture:Uint8Array|null=null;
 return (_index,output)=>{
  if(!picture){
   picture=new Uint8Array(output.length);
   for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const c=Math.trunc(256*x/width);let r=0,g=0,b=0;
    if(complement){
     if(6*y<height)r=c;else if(6*y<2*height){g=c;b=c;}else if(6*y<3*height)g=c;else if(6*y<4*height){r=c;b=c;}else if(6*y<5*height)b=c;else{r=c;g=c;}
    }else if(3*y<height)r=c;else if(3*y<2*height)g=c;else b=c;
    put(picture,x,y,r,g,b,c);
   }
  }
  output.set(picture);
 };
}
