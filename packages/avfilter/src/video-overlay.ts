// SPDX-License-Identifier: LGPL-2.1-or-later
// Blend kernels, position evaluation and format tables adapted from pinned FFmpeg libavfilter/vf_overlay.c and
// vf_overlay.h (the C paths: the reference build has no x86 blend_row). Copyright (c) 2010 Stefano Sabatini,
// Copyright (c) 2010 Baptiste Coudurier, Copyright (c) 2007 Bobby Bingham. See ../NOTICE-OVERLAY.
import {compileExpression,pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export class VideoOverlayError extends Error {}
/** enum OverlayFormat, in option order. */
export const overlayFormatModes=Object.freeze(['yuv420','yuv420p10','yuv422','yuv422p10','yuv444','yuv444p10','rgb','gbrp','auto'] as const);
export type OverlayFormatMode=typeof overlayFormatModes[number];
/** var_names of vf_overlay.c in order. */
export const overlayVariables=Object.freeze(['main_w','W','main_h','H','overlay_w','w','overlay_h','h','hsub','vsub','x','y','n','t'] as const);
/** alpha_pix_fmts: formats with an alpha plane or byte (main_has_alpha, overlay_has_alpha). */
export const overlayAlphaFormats:readonly string[]=Object.freeze(['yuva420p','yuva422p','yuva444p','yuva420p10le','yuva422p10le','yuva444p10le','argb','abgr','rgba','bgra','gbrap']);
/** query_formats: the main (and output) list and the overlay list of each mode; auto shares alpha_pix_fmts on every pad. */
const lists:Readonly<Record<OverlayFormatMode,readonly [readonly string[],readonly string[]]>>=Object.freeze({
 yuv420:[['yuv420p','yuvj420p','yuva420p','nv12','nv21'],['yuva420p']],
 yuv420p10:[['yuv420p10le','yuva420p10le'],['yuva420p10le']],
 yuv422:[['yuv422p','yuvj422p','yuva422p'],['yuva422p']],
 yuv422p10:[['yuv422p10le','yuva422p10le'],['yuva422p10le']],
 yuv444:[['yuv444p','yuvj444p','yuva444p'],['yuva444p']],
 yuv444p10:[['yuv444p10le','yuva444p10le'],['yuva444p10le']],
 rgb:[['argb','rgba','abgr','bgra','rgb24','bgr24'],['argb','rgba','abgr','bgra']],
 gbrp:[['gbrp','gbrap'],['gbrap']],
 auto:[overlayAlphaFormats,overlayAlphaFormats],
});
export const overlayMainFormats=(mode:OverlayFormatMode)=>lists[mode][0];
/** undefined for auto, whose list is shared by every pad (ff_set_pixel_formats_from_list2). */
export const overlayOverlayFormats=(mode:OverlayFormatMode)=>mode==='auto'?undefined:lists[mode][1];
interface Component {readonly plane:number;readonly offset:number;readonly step:number}
const planar=(planes:readonly number[]):readonly Component[]=>planes.map(plane=>({plane,offset:0,step:1}));
/** AVPixFmtDescriptor comp[] (plane, byte offset, byte step) of the eight-bit planar layouts blended here. */
const components:Readonly<Record<string,readonly Component[]>>=Object.freeze({
 yuv420p:planar([0,1,2]),yuva420p:planar([0,1,2,3]),yuv444p:planar([0,1,2]),yuva444p:planar([0,1,2,3]),
 nv12:[{plane:0,offset:0,step:1},{plane:1,offset:0,step:2},{plane:1,offset:1,step:2}],
 nv21:[{plane:0,offset:0,step:1},{plane:1,offset:1,step:2},{plane:1,offset:0,step:2}],
 // R, G, B at planes 2, 0, 1.
 gbrp:planar([2,0,1]),gbrap:planar([2,0,1,3]),
});
/** ff_fill_rgba_map (R, G, B, A byte offsets) and av_image_fill_max_pixsteps of the packed layouts. */
const rgbaMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0],rgb24:[0,1,2,3],bgr24:[2,1,0,3]});
const pixelSteps:Readonly<Record<string,number>>=Object.freeze({rgba:4,bgra:4,argb:4,abgr:4,rgb24:3,bgr24:3});
/** log2_chroma_w and log2_chroma_h. */
const chroma=(format:string):readonly [number,number]=>['yuv420p','yuvj420p','yuva420p','nv12','nv21','yuv420p10le','yuva420p10le'].includes(format)?[1,1]:['yuv422p','yuvj422p','yuva422p','yuv422p10le','yuva422p10le'].includes(format)?[1,0]:[0,0];
type Kernel={readonly kind:'yuv';readonly hsub:number;readonly vsub:number}|{readonly kind:'planar-rgb'}|{readonly kind:'packed'};
/** init_slice_fn: the blend function of the mode, and for auto of the main format. Formats without an eight-bit kernel
 * here (10-bit and 4:2:2) are refused. */
function kernel(mode:OverlayFormatMode,main:string):Kernel{
 const selected=mode==='auto'?{yuva420p:'yuv420',yuva444p:'yuv444',argb:'rgb',rgba:'rgb',bgra:'rgb',abgr:'rgb',gbrap:'gbrp'}[main]:mode;
 if(selected==='yuv420')return {kind:'yuv',hsub:1,vsub:1};if(selected==='yuv444')return {kind:'yuv',hsub:0,vsub:0};
 if(selected==='rgb')return {kind:'packed'};if(selected==='gbrp')return {kind:'planar-rgb'};
 throw new VideoOverlayError(`overlay format ${mode} with main ${main} is not implemented`);
}
/** Parsed options that decide placement and blending. */
export interface OverlayPlacementSettings {readonly x:string;readonly y:string;readonly format:OverlayFormatMode}
/** AV_CEIL_RSHIFT. */
const ceilShift=(a:number,b:number)=>-((-a)>>b);
/** FAST_DIV255: divide by 255 rounding to nearest. */
const div255=(x:number)=>((x+128)*257)>>16;
/** UNPREMULTIPLY_ALPHA: overlay alpha x over main alpha y as straight alpha; C int division truncates. */
const unpremultiply=(x:number,y:number)=>Math.trunc(((x<<16)-(x<<9)+x)/(((x+y)<<8)-(x+y)-y*x));
const compiled=new Map<string,ReturnType<typeof compileExpression>>();
function expression(text:string){let value=compiled.get(text);if(!value){value=compileExpression(text,{numericProfile:'darwin-arm64',constants:overlayVariables});if(compiled.size>256)compiled.clear();compiled.set(text,value);}return value;}
/** The position of one configuration: config_input_overlay's var_values (hsub and vsub of the overlay format, x and y
 * NaN, n 0, t NaN) and eval_expr (x, y, then x again, reading the first results), each normalize_xy'd with the main
 * format's chroma shifts. The expressions are recompiled per configuration, so st()/ld() state starts empty as at init.
 * NaN gives INT_MAX; values outside the int range, whose (int) conversion differs between arm64 and x86-64, are refused. */
export function overlayPosition(settings:Pick<OverlayPlacementSettings,'x'|'y'>,main:{readonly format:string;readonly width:number;readonly height:number},overlay:{readonly format:string;readonly width:number;readonly height:number}):{readonly x:number;readonly y:number}{
 const values=new Float64Array(overlayVariables.length),[ow,oh]=chroma(overlay.format),[mw,mh]=chroma(main.format);
 values.set([main.width,main.width,main.height,main.height,overlay.width,overlay.width,overlay.height,overlay.height,1<<ow,1<<oh,NaN,NaN,0,NaN]);
 const fx=compileExpression(settings.x,{numericProfile:'darwin-arm64',constants:overlayVariables}),fy=compileExpression(settings.y,{numericProfile:'darwin-arm64',constants:overlayVariables});
 values[10]=fx(values);values[11]=fy(values);values[10]=fx(values);
 const normalize=(value:number,sub:number)=>{if(Number.isNaN(value))return 2147483647;if(value>=2147483648||value<=-2147483649)throw new VideoOverlayError('overlay positions outside the int range are not implemented');return (Math.trunc(value)|0)&~((1<<sub)-1);};
 return Object.freeze({x:normalize(values[10]!,mw),y:normalize(values[11]!,mh)});
}
/** Syntax check of one position expression against var_names (av_expr_parse at config); throws the evaluator error. */
export function checkOverlayExpression(text:string):void{expression(text);}
/** Whether an expression reads a variable: it fails to compile without that name. */
export function overlayExpressionReads(text:string,name:string):boolean{
 try{compileExpression(text,{numericProfile:'darwin-arm64',constants:overlayVariables.filter(variable=>variable!==name)});return false;}catch{return true;}
}
/** do_blend's intersection test: blending runs only when the overlay rectangle reaches into the main picture. */
const intersects=(x:number,y:number,main:{width:number;height:number},overlay:{width:number;height:number})=>x<main.width&&x+overlay.width>=0&&y<main.height&&y+overlay.height>=0;
/** Plan-time validation of one configuration: the main and overlay formats of the mode, the kernel, and the straight-alpha
 * reads of a subsampled alpha main. blend_plane averages the main alpha of the chroma sample's luma neighbours whenever the
 * overlay has that neighbour, without checking the main picture: with an odd main width or height and an overlay reaching
 * the last chroma column or row, native reads the padding of the main alpha plane, which is not reproducible. */
export function validateOverlay(settings:OverlayPlacementSettings,main:{readonly format:string;readonly width:number;readonly height:number},overlay:{readonly format:string;readonly width:number;readonly height:number}):void{
 const mainFormat=main.format,overlayFormat=overlay.format,selected=kernel(settings.format,mainFormat);
 if(!overlayMainFormats(settings.format).includes(mainFormat))throw new VideoOverlayError(`overlay main input format ${mainFormat} is not in the ${settings.format} list`);
 if(!(overlayOverlayFormats(settings.format)??overlayAlphaFormats).includes(overlayFormat))throw new VideoOverlayError(`overlay input format ${overlayFormat} is not in the ${settings.format} list`);
 if(selected.kind==='packed'?!rgbaMaps[mainFormat]||!rgbaMaps[overlayFormat]||pixelSteps[overlayFormat]!==4:!components[videoStoragePixelFormat(mainFormat)]||!components[overlayFormat])throw new VideoOverlayError(`overlay of ${overlayFormat} on ${mainFormat} is not implemented`);
 const {x,y}=overlayPosition(settings,main,overlay);
 if(selected.kind==='yuv'&&overlayAlphaFormats.includes(mainFormat)&&(selected.hsub||selected.vsub)&&intersects(x,y,main,overlay)){
  const {hsub,vsub}=selected,xp=x>>hsub,yp=y>>vsub,srcWp=ceilShift(overlay.width,hsub),srcHp=ceilShift(overlay.height,vsub),dstWp=ceilShift(main.width,hsub),dstHp=ceilShift(main.height,vsub);
  const jmax=Math.min(-yp+dstHp,srcHp,dstHp,yp+srcHp),kmax=Math.min(-xp+dstWp,srcWp),jend=Math.max(-yp,0)+jmax,kend=kmax;
  const rows=vsub&&main.height%2===1&&jend>Math.max(-yp,0)&&yp+jend-1===dstHp-1&&jend<srcHp,columns=hsub&&main.width%2===1&&kend>Math.max(-xp,0)&&xp+kend-1===dstWp-1&&kend<srcWp;
  if(rows||columns)throw new VideoOverlayError('overlay with straight alpha on an odd-sized subsampled main picture reaching its last chroma row or column reads main alpha padding; not implemented');
 }
}
interface Picture {readonly planes:readonly Uint8Array[];readonly linesizes:readonly number[];readonly width:number;readonly height:number}
/** blend_plane_8_8bits with overlay_straight: one component plane of the overlay (i) into one main component. */
function blendPlane(dst:Picture,src:Picture,i:number,hsub:number,vsub:number,x:number,y:number,mainStraight:boolean,dstPlane:number,dstOffset:number,dstStep:number){
 const srcWp=ceilShift(src.width,hsub),srcHp=ceilShift(src.height,vsub),dstWp=ceilShift(dst.width,hsub),dstHp=ceilShift(dst.height,vsub),yp=y>>vsub,xp=x>>hsub;
 const jmin=Math.max(-yp,0),jmax=Math.min(-yp+dstHp,srcHp,dstHp,yp+srcHp),kmin=Math.max(-xp,0),kmax=Math.min(-xp+dstWp,srcWp);
 // One job: ff_slice_pos(jmax, 0, 1) = 0 and ff_slice_pos(jmax, 1, 1) = jmax.
 const sliceStart=jmin,sliceEnd=jmin+jmax,S=src.planes[i]!,A=src.planes[3]!,D=dst.planes[dstPlane]!,DA=mainStraight?dst.planes[3]!:null;
 const sls=src.linesizes[i]!,als=src.linesizes[3]!,dls=dst.linesizes[dstPlane]!,dals=mainStraight?dst.linesizes[3]!:0;
 let sp=sliceStart*sls,dp=(yp+sliceStart)*dls+dstOffset,ap=(sliceStart<<vsub)*als,dap=mainStraight?((yp+sliceStart)<<vsub)*dals:0;
 for(let j=sliceStart;j<sliceEnd;++j){
  let k=kmin,s=sp+k,a=ap+(k<<hsub),da=mainStraight?dap+((xp+k)<<hsub):0,d=dp+(xp+k)*dstStep;
  for(;k<kmax;k++){
   let alpha:number;
   // average alpha for color components, improve quality
   if(hsub&&vsub&&j+1<srcHp&&k+1<srcWp)alpha=(A[a]!+A[a+als]!+A[a+1]!+A[a+als+1]!)>>2;
   else if(hsub||vsub){const alphaH=hsub&&k+1<srcWp?(A[a]!+A[a+1]!)>>1:A[a]!,alphaV=vsub&&j+1<srcHp?(A[a]!+A[a+als]!)>>1:A[a]!;alpha=(alphaV+alphaH)>>1;}
   else alpha=A[a]!;
   if(mainStraight&&alpha!==0&&alpha!==255){
    let alphaD:number;
    if(hsub&&vsub&&j+1<srcHp&&k+1<srcWp)alphaD=((DA![da]!+DA![da+dals]!+DA![da+1]!+DA![da+dals+1]!)>>2)&255;
    else if(hsub||vsub){const alphaH=hsub&&k+1<srcWp?(DA![da]!+DA![da+1]!)>>1:DA![da]!,alphaV=vsub&&j+1<srcHp?(DA![da]!+DA![da+dals]!)>>1:DA![da]!;alphaD=((alphaV+alphaH)>>1)&255;}
    else alphaD=DA![da]!;
    alpha=unpremultiply(alpha,alphaD);
   }
   D[d]=div255(D[d]!*(255-alpha)+S[s]!*alpha);
   s++;d+=dstStep;if(mainStraight)da+=1<<hsub;a+=1<<hsub;
  }
  dp+=dls;sp+=sls;ap+=(1<<vsub)*als;if(mainStraight)dap+=(1<<vsub)*dals;
 }
}
/** alpha_composite_8_8bits: main alpha += (1 - main alpha) * overlay alpha over the full-resolution alpha planes. */
function alphaComposite(src:Picture,dst:Picture,x:number,y:number,mainStraight:boolean){
 const imin=Math.max(-y,0),imax=Math.min(-y+dst.height,src.height,dst.height,y+src.height),jmin=Math.max(-x,0),jmax=Math.min(-x+dst.width,src.width);
 const sliceStart=imin,sliceEnd=imin+imax,SA=src.planes[3]!,DA=dst.planes[3]!,sls=src.linesizes[3]!,dls=dst.linesizes[3]!;
 let sa=sliceStart*sls,da=(y+sliceStart)*dls;
 for(let i=sliceStart;i<sliceEnd;++i){
  let s=sa+jmin,d=da+x+jmin;
  for(let j=jmin;j<jmax;++j){
   let alpha=SA[s]!;
   if(mainStraight&&alpha!==0&&alpha!==255)alpha=unpremultiply(alpha,DA[d]!)&255;
   if(alpha===255)DA[d]=SA[s]!;
   else if(alpha>0)DA[d]=(DA[d]!+div255((255-DA[d]!)*SA[s]!))&255;
   d++;s++;
  }
  da+=dls;sa+=sls;
 }
}
/** blend_slice_packed_rgb with overlay_straight. */
function blendPacked(dst:Picture,src:Picture,mainFormat:string,overlayFormat:string,mainHasAlpha:boolean,x:number,y:number,mainStraight:boolean){
 const [dr,dg,db,dA]=rgbaMaps[mainFormat]!,[sr,sg,sb,sA]=rgbaMaps[overlayFormat]!,dstep=pixelSteps[mainFormat]!,sstep=pixelSteps[overlayFormat]!,S=src.planes[0]!,D=dst.planes[0]!,sls=src.linesizes[0]!,dls=dst.linesizes[0]!;
 const i0=Math.max(-y,0),imax=Math.min(-y+dst.height,src.height,dst.height,y+src.height),sliceStart=i0,sliceEnd=i0+imax;
 let sp=sliceStart*sls,dp=(y+sliceStart)*dls;
 for(let i=sliceStart;i<sliceEnd;i++){
  let j=Math.max(-x,0),s=sp+j*sstep,d=dp+(x+j)*dstep;
  for(const jmax=Math.min(-x+dst.width,src.width);j<jmax;j++){
   let alpha=S[s+sA]!;
   // if the main channel has an alpha channel, alpha has to be calculated to create an un-premultiplied (straight) alpha value
   if(mainStraight&&alpha!==0&&alpha!==255)alpha=unpremultiply(alpha,D[d+dA]!)&255;
   if(alpha===255){D[d+dr]=S[s+sr]!;D[d+dg]=S[s+sg]!;D[d+db]=S[s+sb]!;}
   else if(alpha!==0){D[d+dr]=div255(D[d+dr]!*(255-alpha)+S[s+sr]!*alpha);D[d+dg]=div255(D[d+dg]!*(255-alpha)+S[s+sg]!*alpha);D[d+db]=div255(D[d+db]!*(255-alpha)+S[s+sb]!*alpha);}
   if(mainHasAlpha){if(alpha===255)D[d+dA]=S[s+sA]!;else if(alpha!==0)D[d+dA]=(D[d+dA]!+div255((255-D[d+dA]!)*S[s+sA]!))&255;}
   d+=dstep;s+=sstep;
  }
  dp+=dls;sp+=sls;
 }
}
const frameBytes=(frame:VideoFrameData,maxFrameBytes:number)=>{
 const layout=pixelLayout(videoStoragePixelFormat(frame.pixelFormat),frame.width,frame.height);if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoOverlayError('Invalid overlay frame layout');
 let storage=0;for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index];if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new VideoOverlayError('Invalid overlay frame storage');storage+=data.length;}
 if(storage>maxFrameBytes)throw new VideoOverlayError('Overlay frame storage exceeds frame budget');return layout;
};
/** do_blend for one framesync event: the main frame copied into an owned tight allocation (ff_inlink_make_frame_writable),
 * the overlay blended into it when present and intersecting, with main's timestamp and properties. A straight alpha main
 * (main_has_alpha with unspecified alpha mode) unpremultiplies against main alpha; the overlay is always straight. */
export function overlayVideoFrames(main:VideoFrameData,overlay:VideoFrameData|null,settings:OverlayPlacementSettings,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData{
 options.signal?.throwIfAborted();if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1)throw new VideoOverlayError('Invalid overlay frame budget');
 const layout=frameBytes(main,options.maxFrameBytes),data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries())for(let row=0;row<plane.height;row++){const start=row*main.linesizes[index]!;data.set(main.planes[index]!.subarray(start,start+plane.rowBytes),plane.offset+row*plane.rowBytes);}
 const output:VideoFrameData={width:main.width,height:main.height,pixelFormat:main.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:main.pts===null?null:{value:main.pts.value,timeBase:{...main.pts.timeBase}},metadata:{...main.metadata}};
 if(!overlay)return output;
 frameBytes(overlay,options.maxFrameBytes);
 const mainShape={format:main.pixelFormat,width:main.width,height:main.height},overlayShape={format:overlay.pixelFormat,width:overlay.width,height:overlay.height};
 validateOverlay(settings,mainShape,overlayShape);const {x,y}=overlayPosition(settings,mainShape,overlayShape);
 if(!intersects(x,y,main,overlay))return output;
 const selected=kernel(settings.format,main.pixelFormat),mainHasAlpha=overlayAlphaFormats.includes(main.pixelFormat),mainStraight=mainHasAlpha;
 if(selected.kind==='packed'){blendPacked(output,overlay,main.pixelFormat,overlay.pixelFormat,mainHasAlpha,x,y,mainStraight);return output;}
 const comp=components[videoStoragePixelFormat(main.pixelFormat)]!;
 if(selected.kind==='yuv'){
  blendPlane(output,overlay,0,0,0,x,y,mainStraight,comp[0]!.plane,comp[0]!.offset,comp[0]!.step);
  blendPlane(output,overlay,1,selected.hsub,selected.vsub,x,y,mainStraight,comp[1]!.plane,comp[1]!.offset,comp[1]!.step);
  blendPlane(output,overlay,2,selected.hsub,selected.vsub,x,y,mainStraight,comp[2]!.plane,comp[2]!.offset,comp[2]!.step);
 }else{
  blendPlane(output,overlay,0,0,0,x,y,mainStraight,comp[1]!.plane,comp[1]!.offset,comp[1]!.step);
  blendPlane(output,overlay,1,0,0,x,y,mainStraight,comp[2]!.plane,comp[2]!.offset,comp[2]!.step);
  blendPlane(output,overlay,2,0,0,x,y,mainStraight,comp[0]!.plane,comp[0]!.offset,comp[0]!.step);
 }
 if(mainHasAlpha)alphaComposite(overlay,output,x,y,mainStraight);
 return output;
}
