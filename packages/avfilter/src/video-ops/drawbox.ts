// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_drawbox.c, the RGB_TO_*_CCIR macros of libavutil/colorspace.h and
// libavutil/parseutils.c av_parse_color. See ../../NOTICE-DRAWBOX.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions,VideoShape} from './descriptor.js';
import {executableFormat} from './formats.js';
import {parseAvColor} from './colorkey.js';
import {filterBoolean} from './options.js';
export type DrawboxName='drawbox'|'drawgrid';
/** config_input's integer fields after the NUM_EXPR_EVALS loop and the w/h zero replacement, for one input link. */
export interface DrawboxBox {readonly x:number;readonly y:number;readonly w:number;readonly h:number;readonly thickness:number}
/** The link a box was configured for: format, size and the sample aspect ratio the sar/dar variables read. */
export interface DrawboxLink {readonly format:string;readonly width:number;readonly height:number;readonly sampleAspectRatio?:Rational|undefined}
/**
 * The option strings of DrawBoxContext (x/y/w/h/t expressions, evaluated at config_input), init's colour (rgba from
 * av_parse_color, or 'invert') and replace. configured is the timed planner's link (timedGeometry), whose sample aspect ratio
 * the scoped paths do not carry.
 */
export type DrawboxStep={readonly name:DrawboxName;readonly x:string;readonly y:string;readonly w:string;readonly h:string;readonly t:string;
 readonly color:readonly [number,number,number,number]|'invert';readonly replace:boolean;readonly configured?:DrawboxLink};
/** The activation configuration: the same values plus the generic enable= timeline (AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC). */
export type TimedDrawboxStep=DrawboxStep&{readonly enableExpression?:string};
export class VideoDrawboxError extends Error {}
/** The pinned vf_drawbox.c pix_fmts in declared order, shared by drawbox and drawgrid. */
export const drawboxPixelFormats:readonly string[]=Object.freeze('yuv444p yuv422p yuv420p yuv411p yuv410p yuvj444p yuvj422p yuvj420p yuv440p yuvj440p yuva420p yuva422p yuva444p rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0'.split(' '));
/** The members with frame storage here: yuv444p, yuv422p, yuv420p, yuva420p and the six packed RGB(A) layouts. */
export const drawboxExecutableFormats:readonly string[]=Object.freeze(drawboxPixelFormats.filter(executableFormat));
/** var_names of vf_drawbox.c in declaration order; 'fill' is VAR_MAX. The values array follows this order. */
export const drawboxVariables:readonly string[]=Object.freeze(['dar','hsub','vsub','in_h','ih','in_w','iw','sar','x','y','h','w','t','fill']);
const V={dar:0,hsub:1,vsub:2,inH:3,ih:4,inW:5,iw:6,sar:7,x:8,y:9,h:10,w:11,t:12,fill:13} as const;
const NUM_EXPR_EVALS=5,INT_MAX=2147483647,INT_MIN=-2147483648;
const profiles:readonly ExpressionNumericProfile[]=['darwin-arm64','linux-x64'];
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** drawbox_options / drawgrid_options: name -> field, in AVOption order. Aliases share a field (an offset), so the shorthand
 * order skips them: x, y, width, height, color, thickness, replace (and box_source for drawbox). */
type Field='x'|'y'|'w'|'h'|'color'|'t'|'replace'|'box_source';
const optionTable=(name:DrawboxName):readonly (readonly [string,Field])[]=>[['x','x'],['y','y'],['width','w'],['w','w'],['height','h'],['h','h'],['color','color'],['c','color'],['thickness','t'],['t','t'],['replace','replace'],...(name==='drawbox'?[['box_source','box_source'] as const]:[])];
const shorthand=(table:readonly (readonly [string,Field])[])=>table.filter(([,field],index)=>index===0||table[index-1]![1]!==field).map(([option])=>option);
/** The evaluator's own bounds (256 characters, 128 operations, 32 nesting levels), which are not eval.c's: such expressions are
 * refused rather than reported as av_expr_parse's EINVAL. */
const evaluatorBound=(error:unknown,text:string)=>text.length>256||/limit|bound|budget/.test(error instanceof Error?error.message:'');
/** Identifiers that are not part of a number (SI prefixes such as 1n, exponents, hexadecimal digits). */
const identifiers=(text:string)=>text.match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*/g)??[];
/** Calls whose value Native does not reproduce from the text alone: the clock (time), the random generators (seeded per parse,
 * not ported against Native here) and per-evaluation logging (print). Native evaluates each expression six times with
 * av_expr_parse_and_eval, a fresh AVExpr each time, so st/ld registers start at zero on every evaluation, as they do here. */
const refusedCalls=new Set(['time','random','randomi','gauss','print']);
const compiles=(text:string,constants:readonly string[])=>{try{compileExpression(text,{numericProfile:'darwin-arm64',constants});return true;}catch{return false;}};
/** The expression compiles with var_names but not without name: it reads that variable. */
const references=(text:string,name:string)=>compiles(text,drawboxVariables)&&!compiles(text,drawboxVariables.filter(variable=>variable!==name));
/** av_parse_color's error lines for a colour colorkey's parser rejects, with Native's EINVAL. */
export function drawboxColor(text:string):readonly [number,number,number,number]|'invert'{
 if(text==='invert')return 'invert';
 const hexOffset=text[0]==='#'?1:text.startsWith('0x')?2:0,body=text.slice(hexOffset).slice(0,127),at=body.indexOf('@'),name=at<0?body:body.slice(0,at);
 if(/^(random|bikeshed)$/i.test(name))throw refusal(`random ${name} colors are not implemented (native draws them from av_get_random_seed)`);
 try{return parseAvColor(text);}
 catch(error){
  const message=error instanceof Error?error.message:'';
  if(/malformed hex/.test(message))throw native(`Invalid 0xRRGGBB[AA] color string: '${name}'`);
  if(/cannot find color/.test(message))throw native(`Cannot find color '${name}'`);
  throw native(`Invalid alpha value specifier '${at<0?'':body.slice(at+1)}' in '${body}'`);
 }
}
interface ParsedOptions {readonly step:DrawboxStep;readonly enableExpression?:string}
/** Options as av_opt_set applies them (unknown names and malformed booleans fail in order), init (box_source, then the colour),
 * then this port's refusals. Expressions are evaluated at config_input, by drawboxConfigure. */
function parseOptions(name:DrawboxName,options:string|null,timeline:boolean):ParsedOptions{
 const table=optionTable(name);
 const texts={x:'0',y:'0',w:'0',h:'0',t:name==='drawbox'?'3':'1',color:'black'};let replace=false,boxSource:string|null=null,enableExpression:string|undefined,refused:VideoFilterParseError|null=null;
 for(const option of filterOptions(options,shorthand(table),rest=>native(`No option name near '${rest}'`))){
  const entry=table.find(([candidate])=>candidate===option.key);
  if(entry){
   const field=entry[1];
   if(field==='replace'){try{replace=filterBoolean(option.value);}catch{throw native(`Error applying option '${option.key}' to filter '${name}': Invalid argument`);}}
   else if(field==='box_source')boxSource=option.value;
   else texts[field]=option.value;
  }else if(option.key==='enable'){
   if(!timeline){refused??=refusal(`${name} timeline expressions are only implemented on the activation (actor and producer) schedulers`);continue;}
   try{compileExpression(option.value,{numericProfile:'linux-x64',constants:['t','n','w','h']});}catch(error){if(evaluatorBound(error,option.value))throw refusal(`${name} enable expression '${option.value}' exceeds the evaluator's bounds and is not implemented`);throw native(`Invalid ${name} enable expression: ${(error as Error).message}`);}
   enableExpression=option.value;
  }else if(['threads','thread_type','extra_hw_frames'].includes(option.key))refused??=refusal(`${name} generic option ${option.key} is not implemented`);
  else throw native(`Error applying option '${option.key}' to filter '${name}': Option not found`,8);
 }
 if(boxSource!==null){
  if(boxSource!=='side_data_detection_bboxes')throw native(`Error box source: ${boxSource}`);
  refused??=refusal('drawbox box_source=side_data_detection_bboxes is not implemented (frames carry no detection bounding-box side data here)');
 }
 const color=drawboxColor(texts.color);
 for(const [option,text]of [['x',texts.x],['y',texts.y],['w',texts.w],['h',texts.h],['t',texts.t]] as const){
  if(text.length>256||text.includes('\0')){refused??=refusal(`${name} ${option} expression exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);continue;}
  const call=identifiers(text).find(identifier=>refusedCalls.has(identifier));
  if(call!==undefined)refused??=refusal(`${name} ${option} expressions using '${call}' (the clock, random generators or per-evaluation logging) are not implemented`);
  try{compileExpression(text,{numericProfile:'darwin-arm64',constants:drawboxVariables});}catch(error){if(evaluatorBound(error,text))refused??=refusal(`${name} ${option} expression '${text}' exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);}
 }
 if(refused)throw refused;
 const step:DrawboxStep=Object.freeze({name,x:texts.x,y:texts.y,w:texts.w,h:texts.h,t:texts.t,color:color==='invert'?color:Object.freeze([...color]) as unknown as readonly [number,number,number,number],replace});
 return enableExpression===undefined?{step}:{step,enableExpression};
}
export function parseDrawboxOptions(name:DrawboxName,options:string|null,timeline=false):TimedDrawboxStep{
 const {step,enableExpression}=parseOptions(name,options,timeline);
 return enableExpression===undefined?step:Object.freeze({...step,enableExpression});
}
const chroma:Readonly<Record<string,readonly [number,number]>>=Object.freeze({yuv444p:[0,0],yuv422p:[1,0],yuv420p:[1,1],yuva420p:[1,1]});
/** ff_fill_rgba_map for the packed RGB members with storage: the byte offset of R, G, B and A within a pixel. */
const rgbaMaps:Readonly<Record<string,readonly number[]>>=Object.freeze({rgb24:[0,1,2],bgr24:[2,1,0],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
function checkFormat(name:DrawboxName,format:string):void{
 if(!drawboxExecutableFormats.includes(format))throw refusal(`${name} pixel format ${format} is not implemented (only yuv444p, yuv422p, yuv420p, yuva420p, rgb24, bgr24, rgba, bgra, argb and abgr have frame storage here)`);
}
/** One av_expr_parse_and_eval: a fresh parse, NaN on a parse failure, and NaN (EINVAL) when the result is NaN. */
function evaluate(name:DrawboxName,text:string,values:Float64Array,numericProfile:ExpressionNumericProfile):number{
 let compiled:(values?:ArrayLike<number>)=>number;
 try{compiled=compileExpression(text,{numericProfile,glibcLibm:true,constants:drawboxVariables});}
 catch(error){if(evaluatorBound(error,text))throw refusal(`${name} expression '${text}' exceeds the evaluator's bounds and is not implemented`);return NaN;}
 try{return compiled(values);}catch(error){throw refusal(`${name} expression '${text}' cannot be evaluated: ${(error as Error).message}`);}
}
/** C's double -> int conversion: exact (truncation) inside the int range; NaN and out-of-range values differ between builds
 * (arm64 fcvtzs saturates and gives 0 for NaN, x86 cvttsd2si gives INT_MIN), reported as uncertain. */
const toInt=(value:number)=>Number.isNaN(value)||value>=2147483648||value<=-2147483649?{value:Number.isNaN(value)?0:value>0?INT_MAX:INT_MIN,uncertain:true}:{value:Math.trunc(value)|0,uncertain:false};
type Outcome={readonly box:DrawboxBox}|{readonly failed:string}|{readonly refused:string};
/** config_input's NUM_EXPR_EVALS + 1 rounds under one evaluator profile. */
function configureProfile(step:DrawboxStep,link:DrawboxLink,numericProfile:ExpressionNumericProfile):Outcome{
 const [hsub,vsub]=chroma[link.format]??[0,0],values=new Float64Array(drawboxVariables.length),aspect=link.sampleAspectRatio;
 values[V.inH]=values[V.ih]=link.height;values[V.inW]=values[V.iw]=link.width;
 values[V.sar]=aspect&&aspect.num!==0n?Number(aspect.num)/Number(aspect.den):1;
 values[V.dar]=link.width/link.height*values[V.sar]!;values[V.hsub]=hsub;values[V.vsub]=vsub;
 values[V.x]=values[V.y]=values[V.h]=values[V.w]=values[V.t]=NaN;
 const fills={w:references(step.w,'fill'),h:references(step.h,'fill')};
 let x=0,y=0,w=0,h=0,t=0;
 for(let i=0;i<=NUM_EXPR_EVALS;i++){
  const last=i===NUM_EXPR_EVALS;
  const round=(text:string,fill:number,slot:number):{value:number;uncertain:boolean}|string=>{
   values[V.fill]=fill;const result=evaluate(step.name,text,values,numericProfile);
   if(Number.isNaN(result)&&last)return text;
   values[slot]=result;return toInt(result);
  };
  const rx=round(step.x,link.width,V.x);if(typeof rx==='string')return {failed:rx};x=rx.value;
  const ry=round(step.y,link.height,V.y);if(typeof ry==='string')return {failed:ry};y=ry.value;
  if(rx.uncertain&&(last||fills.w))return {refused:`${step.name} x value ${values[V.x]} is outside the int range or NaN, where the double-to-int conversion is platform dependent`};
  const rw=round(step.w,(link.width-x)|0,V.w);if(typeof rw==='string')return {failed:rw};w=rw.value;
  if(ry.uncertain&&(last||fills.h))return {refused:`${step.name} y value ${values[V.y]} is outside the int range or NaN, where the double-to-int conversion is platform dependent`};
  const rh=round(step.h,(link.height-y)|0,V.h);if(typeof rh==='string')return {failed:rh};h=rh.value;
  const rt=round(step.t,INT_MAX,V.t);if(typeof rt==='string')return {failed:rt};t=rt.value;
  if(last)for(const [option,result]of [['w',rw],['h',rh],['t',rt]] as const)if(result.uncertain)return {refused:`${step.name} ${option} value is outside the int range, where the double-to-int conversion is platform dependent`};
 }
 return {box:Object.freeze({x,y,w:w>0?w:link.width,h:h>0?h:link.height,thickness:t})};
}
const cache=new Map<string,DrawboxBox>();
/**
 * config_input: the expressions evaluated NUM_EXPR_EVALS + 1 times in x, y, w, h, t order with 'fill' (VAR_MAX) set to iw,
 * ih, iw - x, ih - y and INT_MAX, each result stored as a double variable and as an int field; a parse failure or NaN in the
 * last round fails with Native's message and EINVAL. The outcome must agree between the darwin-arm64 and linux-x64 profiles.
 */
export function drawboxConfigure(step:DrawboxStep,link:DrawboxLink):DrawboxBox{
 checkFormat(step.name,link.format);
 if(!Number.isSafeInteger(link.width)||!Number.isSafeInteger(link.height)||link.width<1||link.height<1||link.width>32768||link.height>32768)throw new VideoDrawboxError(`Invalid ${step.name} link size`);
 const aspect=link.sampleAspectRatio,key=JSON.stringify([step.name,step.x,step.y,step.w,step.h,step.t,link.format,link.width,link.height,aspect&&aspect.num!==0n?`${aspect.num}/${aspect.den}`:'']);
 const cached=cache.get(key);if(cached)return cached;
 const outcomes=profiles.map(numericProfile=>configureProfile(step,link,numericProfile));
 for(const outcome of outcomes)if('refused' in outcome)throw refusal(outcome.refused);
 const [a,b]=outcomes as [Exclude<Outcome,{refused:string}>,Exclude<Outcome,{refused:string}>];
 if(JSON.stringify(a)!==JSON.stringify(b))throw refusal(`${step.name} expressions evaluate differently on the darwin-arm64 and linux-x64 builds and are not implemented`);
 if('failed' in a)throw native(`Error when evaluating the expression '${a.failed}'.`);
 if(cache.size>=64)cache.clear();cache.set(key,a.box);
 return a.box;
}
const square=(aspect:Rational|undefined)=>!aspect||aspect.num===0n||aspect.num===aspect.den;
/** The scoped paths carry no reliable link aspect: an expression of sar or dar on a non-square sample aspect ratio is refused. */
function scopedLink(step:DrawboxStep,format:string,width:number,height:number,aspect:Rational|undefined):DrawboxLink{
 if(!square(aspect)&&[step.x,step.y,step.w,step.h,step.t].some(text=>references(text,'sar')||references(text,'dar')))throw refusal(`${step.name} expressions of sar or dar on a non-square sample aspect ratio are implemented on the actor and timed paths only`);
 return {format,width,height};
}
/** init's RGB_TO_Y_CCIR / RGB_TO_U_CCIR / RGB_TO_V_CCIR (shift 0) of colorspace.h; A is the parsed alpha. */
export function drawboxYuvColor(rgba:readonly [number,number,number,number]):readonly [number,number,number,number]{
 const FIX=(x:number)=>Math.trunc(x*1024+0.5),[r,g,b,a]=rgba;
 const y=(FIX(0.29900*219.0/255.0)*r+FIX(0.58700*219.0/255.0)*g+FIX(0.11400*219.0/255.0)*b+(512+(16<<10)))>>10;
 const u=((-FIX(0.16874*224.0/255.0)*r-FIX(0.33126*224.0/255.0)*g+FIX(0.50000*224.0/255.0)*b+512-1)>>10)+128;
 const v=((FIX(0.50000*224.0/255.0)*r-FIX(0.41869*224.0/255.0)*g-FIX(0.08131*224.0/255.0)*b+512-1)>>10)+128;
 return [y&255,u&255,v&255,a];
}
/** draw_region's blend, (1 - alpha) * row + alpha * color with alpha = (double)A / 255: the reference contracts it to
 * fmadd(1 - alpha, row, alpha * color) (fmul, then fmadd), truncated to int and stored as uint8. */
export function drawboxPlanarBlendLut(alphaByte:number,color:number):Uint8Array{
 const alpha=alphaByte/255,inverse=1-alpha,product=alpha*color,lut=new Uint8Array(256);
 for(let v=0;v<256;v++)lut[v]=Math.trunc(fusedMultiplyAdd(inverse,v,product,53))&255;
 return lut;
}
/** draw_region_rgb_packed's blend in float: alpha = (float)A / 255.f, fmaddf(1.f - alpha, row, alpha * color). The float
 * operands make the double sum exact (it spans at most 41 bits), so one fround is the single rounding of fmaddf. */
export function drawboxPackedBlendLut(alphaByte:number,color:number):Uint8Array{
 const f=Math.fround,alpha=f(alphaByte/255),inverse=f(1-alpha),product=f(alpha*color),lut=new Uint8Array(256);
 for(let v=0;v<256;v++)lut[v]=Math.trunc(f(inverse*v+product))&255;
 return lut;
}
const lutCache=new Map<string,Uint8Array>();
const blendLut=(packed:boolean,alpha:number,color:number)=>{const key=`${packed?1:0}/${alpha}/${color}`;let lut=lutCache.get(key);if(!lut){lut=packed?drawboxPackedBlendLut(alpha,color):drawboxPlanarBlendLut(alpha,color);if(lutCache.size>=256)lutCache.clear();lutCache.set(key,lut);}return lut;};
/** pixel_belongs_to_box with the reference's wrapping 32-bit arithmetic (sub, mvn + add + add, cmp). */
const belongsToBox=(box:DrawboxBox)=>(x:number,y:number)=>((y-box.y)|0)<box.thickness||((box.y+box.h-1-y)|0)<box.thickness||((x-box.x)|0)<box.thickness||((box.x+box.w-1-x)|0)<box.thickness;
/** pixel_belongs_to_grid: offsets wrapped to 32 bits, truncating remainders (sdiv + msub) fixed up when negative. */
const belongsToGrid=(box:DrawboxBox)=>(x:number,y:number)=>{
 let xm=((x-box.x)|0)%box.w,ym=((y-box.y)|0)%box.h;
 if(xm<0)xm=(xm+box.w)|0;if(ym<0)ym=(ym+box.h)|0;
 return xm<box.thickness||ym<box.thickness;
};
function checkStep(step:DrawboxStep):void{
 const color=step.color;
 if(!step||(step.name!=='drawbox'&&step.name!=='drawgrid')||typeof step.replace!=='boolean'||![step.x,step.y,step.w,step.h,step.t].every(text=>typeof text==='string')||
  (color!=='invert'&&!(Array.isArray(color)&&color.length===4&&color.every(value=>Number.isInteger(value)&&value>=0&&value<=255))))throw new VideoDrawboxError('Invalid drawbox settings');
}
/** filter_frame / drawgrid_filter_frame on a writable copy of the frame (AVFILTERPAD_FLAG_NEEDS_WRITABLE): draw_region for the
 * planar YUV(A) members, draw_region_rgb_packed for packed RGB, over the box region or the whole frame for the grid. */
export function drawboxVideoFrame(frame:VideoFrameData,step:DrawboxStep,box:DrawboxBox,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();checkStep(step);checkFormat(step.name,frame.pixelFormat);
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new VideoDrawboxError(`${step.name} frame exceeds allocation limit`);
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoDrawboxError(`Invalid ${step.name} plane count`);
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new VideoDrawboxError(`Invalid ${step.name} plane stride or storage`);
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new VideoDrawboxError(`${step.name} input plane storage exceeds allocation limit`);
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new VideoDrawboxError(`Invalid ${step.name} timestamp time base`);
 const data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){const src=frame.planes[index]!,stride=frame.linesizes[index]!;for(let y=0;y<plane.height;y++)data.set(src.subarray(y*stride,y*stride+plane.rowBytes),plane.offset+y*plane.rowBytes);}
 const width=frame.width,height=frame.height,grid=step.name==='drawgrid';
 const left=grid?0:Math.max(box.x,0),top=grid?0:Math.max(box.y,0),right=grid?width:Math.min((box.x+box.w)|0,width),down=grid?height:Math.min((box.y+box.h)|0,height);
 const belongs=grid?belongsToGrid(box):belongsToBox(box),invert=step.color==='invert',map=rgbaMaps[layout.pixelFormat];
 const haveAlpha=layout.pixelFormat==='yuva420p'||(map!==undefined&&map.length===4),replace=haveAlpha&&step.replace;
 if(map){
  // draw_region_rgb_packed: row[i] = data[0] + y * linesize + rgba_map[i], pixel x at x * step.
  const plane=layout.planes[0]!,C=map.length,rgba=invert?[0,0,0,0]:step.color as readonly number[];
  const luts=invert||replace?null:[0,1,2].map(channel=>blendLut(true,rgba[3]!,rgba[channel]!));
  for(let y=top;y<down;y++){
   signal?.throwIfAborted();const row=plane.offset+y*plane.rowBytes;
   for(let x=left;x<right;x++){
    if(!belongs(x,y))continue;const at=row+x*C;
    if(invert)for(let channel=0;channel<3;channel++)data[at+map[channel]!]=255-data[at+map[channel]!]!;
    else if(replace)for(let channel=0;channel<4;channel++)data[at+map[channel]!]=rgba[channel]!;
    else for(let channel=0;channel<3;channel++)data[at+map[channel]!]=luts![channel]![data[at+map[channel]!]!]!;
   }
  }
 }else{
  // draw_region: luma at x, chroma at (x >> hsub, y >> vsub) written once per covered luma sample, alpha at x.
  const [hsub,vsub]=chroma[layout.pixelFormat]!,[luma,cb,cr,alpha]=layout.planes,yuv=invert?[0,0,0,0]:drawboxYuvColor(step.color as readonly [number,number,number,number]);
  const luts=invert||replace?null:[0,1,2].map(channel=>blendLut(false,yuv[3]!,yuv[channel]!));
  for(let y=top;y<down;y++){
   signal?.throwIfAborted();const r0=luma!.offset+y*luma!.rowBytes,r1=cb!.offset+(y>>vsub)*cb!.rowBytes,r2=cr!.offset+(y>>vsub)*cr!.rowBytes,r3=alpha?alpha.offset+y*alpha.rowBytes:0;
   for(let x=left;x<right;x++){
    if(!belongs(x,y))continue;
    if(invert){data[r0+x]=255-data[r0+x]!;continue;}
    const cx=x>>hsub;
    if(replace){data[r0+x]=yuv[0]!;data[r1+cx]=yuv[1]!;data[r2+cx]=yuv[2]!;data[r3+x]=yuv[3]!;}
    else{data[r0+x]=luts![0]![data[r0+x]!]!;data[r1+cx]=luts![1]![data[r1+cx]!]!;data[r2+cx]=luts![2]![data[r2+cx]!]!;}
   }
  }
 }
 return {width,height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
const scoped=(step:TimedDrawboxStep):DrawboxStep=>step.enableExpression===undefined?step:Object.freeze({name:step.name,x:step.x,y:step.y,w:step.w,h:step.h,t:step.t,color:step.color,replace:step.replace,...(step.configured?{configured:step.configured}:{})});
/** The box for a frame: the timed planner's configured link when it matches the frame, else the frame's own link (scoped). */
function frameBox(frame:VideoFrameData,step:DrawboxStep):DrawboxBox{
 const configured=step.configured;
 if(configured&&configured.format===frame.pixelFormat&&configured.width===frame.width&&configured.height===frame.height)return drawboxConfigure(step,configured);
 if(configured)return drawboxConfigure(step,{format:frame.pixelFormat,width:frame.width,height:frame.height,sampleAspectRatio:configured.sampleAspectRatio});
 return drawboxConfigure(step,scopedLink(step,frame.pixelFormat,frame.width,frame.height,frame.metadata?.sampleAspectRatio as Rational|undefined));
}
const geometry=(step:DrawboxStep,inputs:readonly VideoShape[])=>{
 const input=inputs[0];if(!input)throw new VideoDrawboxError(`${step.name} needs one input`);
 checkFormat(step.name,input.format);
 drawboxConfigure(step,scopedLink(step,input.format,input.width,input.height,input.sampleAspectRatio));
 return {width:input.width,height:input.height};
};
const drawFrame=(frame:VideoFrameData,step:DrawboxStep,options:VideoFrameOptions)=>drawboxVideoFrame(frame,step,frameBox(frame,step),options);
/** A stateless frame operator: the expressions are evaluated per configured link, as config_input does. enable=
 * (TIMELINE_GENERIC) runs on the activation schedulers, where a disabled frame passes through unchanged; the scoped paths and
 * the pull scheduler refuse it before output. Runtime commands (native process_command re-runs init and config_input) are
 * refused. */
function drawOperator(name:DrawboxName,examples:readonly string[]){
 return defineVideoOperator<DrawboxStep,TimedDrawboxStep>({name,role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,timeline:true,examples,
  parse:(token:FilterToken)=>singlePad(parseDrawboxOptions(name,token.options)),
  parseTimed:(token:FilterToken)=>singlePad(parseDrawboxOptions(name,token.options,true)),
  formats:()=>drawboxPixelFormats,
  validate:pixelFormat=>checkFormat(name,pixelFormat),
  geometry:(step,inputs)=>geometry(scoped(step),inputs),
  timedGeometry(step,{input}){
   checkFormat(name,input.format);
   const configured:DrawboxLink={format:input.format,width:input.width,height:input.height,...(input.sampleAspectRatio?{sampleAspectRatio:input.sampleAspectRatio}:{})};
   drawboxConfigure(step,configured);
   return {width:input.width,height:input.height,sampleAspectRatio:input.sampleAspectRatio,step:Object.freeze({...step,configured})};
  },
  frame:(frame,step,options)=>drawFrame(frame,scoped(step),options),
  actorFrame:(frame,step,context)=>context.enabled(frame)?drawFrame(frame,scoped(step),{maxFrameBytes:context.maxFrameBytes}):frame});
}
export const drawboxOperator=drawOperator('drawbox',['drawbox','drawbox=1:1:4:3:red:1','drawbox=x=-2:y=5:w=6:h=6:c=0x40c08080:t=fill','drawbox=2:2:3:3:invert:t=1,hflip']);
export const drawgridOperator=drawOperator('drawgrid',['drawgrid','drawgrid=w=3:h=3:t=1:c=white','drawgrid=1:2:4:3:blue@0.5:2','drawgrid=w=iw/2:h=ih/2:c=invert,vflip']);
