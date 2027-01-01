// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_rotate.c (rotate_options, init, pix_fmts, get_rotated_w/h, int_sin,
// interpolate_bilinear8, config_props, simple_rotate, filter_slice, filter_frame) and the ff_draw_color/ff_fill_rectangle
// colour fill of libavfilter/drawutils.c. See ../../NOTICE-ROTATE and ../../NOTICE-PAD.
import {compileExpression,pixelLayout,videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {drawColorBytes,fillRectangle,padIntConversion} from '../video-pad.js';
import type {DrawFormat} from '../video-pad.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions,VideoShape} from './descriptor.js';
import {drawboxColor} from './drawbox.js';
import {executableFormat} from './formats.js';
import {filterBoolean} from './options.js';
/** The configured link: the timed planner's input shape and expression profile (timedGeometry's replacement step). */
export interface RotateLink {readonly format:string;readonly width:number;readonly height:number;readonly numericProfile:ExpressionNumericProfile}
/**
 * The option strings of RotContext (angle, out_w, out_h), init's fill colour (rgba from av_parse_color, or null for 'none')
 * and use_bilinear. scopedRefusal, set by the scoped parser only, is raised after Native's configuration errors.
 */
export type RotateStep={readonly name:'rotate';readonly angle:string;readonly outWidth:string;readonly outHeight:string;
 readonly fill:readonly [number,number,number,number]|null;readonly bilinear:boolean;readonly scopedRefusal?:string;readonly configured?:RotateLink};
/** The pinned vf_rotate.c pix_fmts in declared order (native-endian names). */
export const rotatePixelFormats:readonly string[]=Object.freeze('gbrp gbrap argb rgba abgr bgra 0rgb rgb0 0bgr bgr0 rgb24 bgr24 gray yuv410p yuv444p yuvj444p yuv420p yuvj420p yuva444p yuva420p yuv420p10le yuva420p10le yuv444p10le yuva444p10le yuv420p12le yuv444p12le yuv444p16le yuva444p16le yuv420p16le yuva420p16le yuv444p9le yuva444p9le yuv420p9le yuva420p9le'.split(' '));
const plane=(step:number,hsub=0,vsub=0)=>({step,hsub,vsub});
const packed=(order:readonly number[]):DrawFormat=>({rgb:true,hsub:0,vsub:0,planes:[plane(order.length)],components:order.map(offset=>[0,offset] as const)});
const yuv=(sub:number,alpha:boolean):DrawFormat=>({rgb:false,hsub:sub,vsub:sub,planes:[plane(1),plane(1,sub,sub),plane(1,sub,sub),...alpha?[plane(1)]:[]],components:[[0,0],[1,0],[2,0],...alpha?[[3,0] as const]:[]]});
/** ff_draw_init contexts of the eight-bit members with frame storage here: per-plane pixel steps (draw.pixelstep) and each
 * component's plane and byte offset (R, G, B, A for RGB; Y, U, V, A otherwise). gray is full range on the negotiated link. */
const draws:Readonly<Record<string,DrawFormat>>=Object.freeze({
 gbrp:{rgb:true,hsub:0,vsub:0,planes:[plane(1),plane(1),plane(1)],components:[[2,0],[0,0],[1,0]]},
 argb:packed([1,2,3,0]),rgba:packed([0,1,2,3]),abgr:packed([3,2,1,0]),bgra:packed([2,1,0,3]),rgb24:packed([0,1,2]),bgr24:packed([2,1,0]),
 gray:{rgb:false,fullRange:true,hsub:0,vsub:0,planes:[plane(1)],components:[[0,0]]},
 yuv444p:yuv(0,false),yuv420p:yuv(1,false),yuva420p:yuv(1,true),
 // Legacy JPEG-range links store planar YUV; ff_draw_color skips the MPEG scaling for them.
 yuvj444p:{...yuv(0,false),fullRange:true},yuvj420p:{...yuv(1,false),fullRange:true},
});
/** The members with frame storage here. */
export const rotateExecutableFormats:readonly string[]=Object.freeze(rotatePixelFormats.filter(format=>executableFormat(videoStoragePixelFormat(format))&&Object.hasOwn(draws,format)));
/** var_names of vf_rotate.c in declaration order; the values array follows it. */
export const rotateVariables:readonly string[]=Object.freeze(['in_w','iw','in_h','ih','out_w','ow','out_h','oh','hsub','vsub','n','t']);
const V={inW:0,inH:2,outW:4,outH:6,hsub:8,vsub:9,n:10,t:11} as const;
const FIXP=65536,INT_PI=3294199n,FLT_EPSILON=1.1920928955078125e-7;
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** rotate_options: name -> field in AVOption order; aliases share a field, so the shorthand order is angle, out_w, out_h, fillcolor, bilinear. */
type Field='angle'|'outWidth'|'outHeight'|'fill'|'bilinear';
const table:readonly (readonly [string,Field])[]=[['angle','angle'],['a','angle'],['out_w','outWidth'],['ow','outWidth'],['out_h','outHeight'],['oh','outHeight'],['fillcolor','fill'],['c','fill'],['bilinear','bilinear']];
const shorthand=table.filter(([,field],index)=>index===0||table[index-1]![1]!==field).map(([option])=>option);
const identifiers=(text:string)=>text.match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*/g)??[];
/** The clock and per-evaluation logging: their values or side effects are not reproducible from the text. */
const refusedCalls=new Set(['time','print']);
/** eval.c calls whose state persists in the AVExpr across Native's per-frame evaluations of the angle. */
const statefulCalls=new Set(['st','ld','random','randomi','gauss','while','taylor','root']);
const noFunctions={rotw:(value:number)=>value,roth:(value:number)=>value};
const compiles=(text:string,constants:readonly string[])=>{try{compileExpression(text,{numericProfile:'darwin-arm64',constants,functions1:noFunctions});return true;}catch{return false;}};
const references=(text:string,name:string)=>compiles(text,rotateVariables)&&!compiles(text,rotateVariables.filter(variable=>variable!==name));
/** The angle is frame-invariant: no n, no t and no call whose state persists across evaluations. */
const invariantAngle=(text:string)=>!references(text,'n')&&!references(text,'t')&&!identifiers(text).some(name=>statefulCalls.has(name));
/** av_expr_parse failures: the evaluator's own bounds and unported functions are refusals, everything else Native's EINVAL. */
function compileFailure(error:unknown,text:string,option:string):VideoFilterParseError|null{
 const message=error instanceof Error?error.message:'';
 if(text.length>256||/limit|bound|budget|Expression length/.test(message))return refusal(`rotate ${option} expression '${text}' exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);
 if(message==='Unsupported expression token or function'&&/[A-Za-z_]\w*\(/.test(text))return refusal(`rotate ${option} expression '${text}' uses a function that is not implemented`);
 return null;
}
/** Options as av_opt_set applies them (unknown names and malformed booleans fail in order), then init (the colour, 'none'
 * disabling the fill), then this port's refusals. Expressions are parsed and evaluated at config_props, by configureRotate. */
export function parseRotateOptions(options:string|null,scoped:boolean):RotateStep{
 const texts={angle:'0',outWidth:'iw',outHeight:'ih',fill:'black'};let bilinear=true,refused:VideoFilterParseError|null=null;
 for(const option of filterOptions(options,shorthand,rest=>native(`No option name near '${rest}'`))){
  const entry=table.find(([candidate])=>candidate===option.key);
  if(entry){
   if(entry[1]==='bilinear'){try{bilinear=filterBoolean(option.value);}catch{throw native(`Error applying option '${option.key}' to filter 'rotate': Invalid argument`);}}
   else texts[entry[1]]=option.value;
  }else if(option.key==='enable')refused??=refusal('rotate timeline expressions (enable=) are not implemented');
  else if(['threads','thread_type','extra_hw_frames'].includes(option.key))refused??=refusal(`rotate generic option ${option.key} is not implemented`);
  else throw native(`Error applying option '${option.key}' to filter 'rotate': Option not found`,8);
 }
 let fill:readonly [number,number,number,number]|null=null;
 if(texts.fill!=='none'){
  if(texts.fill==='invert')throw native("Cannot find color 'invert'");
  fill=drawboxColor(texts.fill) as readonly [number,number,number,number];
 }
 for(const [option,text]of [['angle',texts.angle],['out_w',texts.outWidth],['out_h',texts.outHeight]] as const){
  if(text.length>256||text.includes('\0')){refused??=refusal(`rotate ${option} expression exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);continue;}
  const call=identifiers(text).find(name=>refusedCalls.has(name));
  if(call!==undefined)refused??=refusal(`rotate ${option} expressions using '${call}' (the clock or per-evaluation logging) are not implemented`);
  try{compileExpression(text,{numericProfile:'darwin-arm64',constants:rotateVariables,functions1:noFunctions});}catch(error){refused??=compileFailure(error,text,option);}
 }
 // Pixels outside the rotated input keep what the pooled output buffer held: zero (av_buffer_allocz) only while every frame writes the same region.
 if(fill===null&&compiles(texts.angle,rotateVariables)&&!invariantAngle(texts.angle))refused??=refusal('rotate fillcolor=none with an angle that varies across frames is not implemented (native leaves recycled frame-pool bytes in the unfilled area)');
 if(refused)throw refused;
 let scopedRefusal:string|undefined;
 if(scoped&&compiles(texts.angle,rotateVariables)&&!invariantAngle(texts.angle))scopedRefusal='rotate angle expressions of n or t, or with st, ld, random, randomi, gauss, while, taylor or root, need per-frame state, which is implemented on the actor and timed paths only';
 return Object.freeze({name:'rotate',angle:texts.angle,outWidth:texts.outWidth,outHeight:texts.outHeight,fill:fill?Object.freeze([...fill]) as unknown as readonly [number,number,number,number]:null,bilinear,...(scopedRefusal?{scopedRefusal}:{})});
}
/** config_props for one input link. invalid is the early `return ret` of SET_SIZE_EXPR with ret 0 (an infinite or non-positive
 * size): config_links gives the output link the input size and nb_planes stays 0, so frames are only filled. */
export interface RotateConfiguration {
 readonly format:string;readonly draw:DrawFormat;readonly inWidth:number;readonly inHeight:number;readonly width:number;readonly height:number;
 readonly invalid:boolean;readonly color:readonly [number,number,number,number]|null;readonly fill:readonly (readonly number[])[]|null;readonly bilinear:boolean;readonly profile:ExpressionNumericProfile;
 readonly values:Float64Array;readonly functions:{readonly rotw:(angle:number)=>number;readonly roth:(angle:number)=>number};
}
const max0=(value:number)=>0>value?0:value;
export function rotateDrawFormat(format:string):DrawFormat{const draw=draws[format];if(!draw||!rotateExecutableFormats.includes(format))throw refusal(`rotate pixel format ${format} is not implemented (only ${rotateExecutableFormats.join(', ')} have frame storage here)`);return draw;}
/** Compiles the angle with var_names and the rotw/roth func1 table, as config_props' av_expr_parse does. */
function compileAngle(step:RotateStep,configuration:Pick<RotateConfiguration,'profile'|'functions'>){
 try{return compileExpression(step.angle,{numericProfile:configuration.profile,constants:rotateVariables,functions1:configuration.functions});}
 catch(error){throw compileFailure(error,step.angle,'angle')??native(`Error occurred parsing angle expression '${step.angle}'`);}
}
export function configureRotate(step:RotateStep,input:{readonly format:string;readonly width:number;readonly height:number},profile:ExpressionNumericProfile):RotateConfiguration{
 const draw=rotateDrawFormat(input.format),iw=input.width,ih=input.height,values=new Float64Array(rotateVariables.length);
 values[0]=values[1]=iw;values[2]=values[3]=ih;values[V.hsub]=1<<draw.hsub;values[V.vsub]=1<<draw.vsub;
 values[V.n]=values[V.t]=values[V.outW]=values[V.outW+1]=values[V.outH]=values[V.outH+1]=NaN;
 // get_rotated_w/h: float sinx, cosx of the double angle; the products widen back to double.
 const rotw=(angle:number)=>{const inw=values[V.inW]!,inh=values[V.inH]!,sinx=Math.fround(Math.sin(angle)),cosx=Math.fround(Math.cos(angle));return max0(inh*sinx)+max0(-inw*cosx)+max0(inw*cosx)+max0(-inh*sinx);};
 const roth=(angle:number)=>{const inw=values[V.inW]!,inh=values[V.inH]!,sinx=Math.fround(Math.sin(angle)),cosx=Math.fround(Math.cos(angle));return max0(-inh*cosx)+max0(-inw*sinx)+max0(inh*cosx)+max0(inw*sinx);};
 const functions=Object.freeze({rotw,roth});
 compileAngle(step,{profile,functions});
 // av_expr_parse_and_eval: a fresh parse each time; NaN on a parse failure and EINVAL on a NaN result.
 const evaluate=(text:string,option:string):{readonly ok:boolean;readonly res:number}=>{
  let compiled:(values?:ArrayLike<number>)=>number;
  try{compiled=compileExpression(text,{numericProfile:profile,constants:rotateVariables,functions1:functions});}
  catch(error){const failure=compileFailure(error,text,option);if(failure)throw failure;return {ok:false,res:NaN};}
  const res=compiled(values);return {ok:!Number.isNaN(res),res};
 };
 const sized=(text:string,option:string)=>{
  const {ok,res}=evaluate(text,option);
  if(!ok)throw native(`Error parsing or evaluating expression for option ${option}: invalid expression '${text}' or non-positive or indefinite value nan`);
  return {res,invalid:!Number.isFinite(res)||res<=0};
 };
 const result=(width:number,height:number,invalid:boolean):RotateConfiguration=>Object.freeze({format:videoStoragePixelFormat(input.format),draw,inWidth:iw,inHeight:ih,width,height,invalid,color:step.fill,fill:step.fill?drawColorBytes(draw,step.fill):null,bilinear:step.bilinear,profile,values,functions});
 let res=evaluate(step.outWidth,'out_w').res;values[V.outW]=values[V.outW+1]=res;
 let outw=padIntConversion(res+0.5,profile);
 const height=sized(step.outHeight,'out_h');if(height.invalid)return result(iw,ih,true);
 res=height.res;values[V.outH]=values[V.outH+1]=res;const outh=padIntConversion(res+0.5,profile);
 const width=sized(step.outWidth,'out_w');if(width.invalid)return result(iw,ih,true);
 res=width.res;values[V.outW]=values[V.outW+1]=res;outw=padIntConversion(res+0.5,profile);
 // config_links replaces a zero output width or height (a size in (0, 0.5)) with the input's.
 return result(outw||iw,outh||ih,false);
}
/** The series of int_sin after its sign fold: a is reduced modulo 2*INT_PI as an unsigned 64-bit value (the reference build
 * divides with umulh, having proven a non-negative), folded into [-PI/2, PI/2] and summed with C truncating division. */
function intSinSeries(folded:bigint):number{
 let a=BigInt.asUintN(64,folded)%(2n*INT_PI),res=0n;
 if(a>=INT_PI*3n/2n)a-=2n*INT_PI;
 if(a>=INT_PI/2n)a=INT_PI-a;
 const a2=a*a/1048576n;
 for(let i=2n;i<11n;i+=2n){res+=a;a=-a*a2/(1048576n*i*(i+1n));}
 return Number((res+8n)>>4n);
}
/** int_sin(a) for the sine: the input is scaled by FIXP2 (1<<20), the output by FIXP; int64 arithmetic. */
export function rotateIntSin(input:number):number{const a=BigInt(input);return intSinSeries(a<0n?INT_PI-a:a);}
/**
 * int_sin(angle_int + INT_PI/2) for the cosine as the reference object code computes it: the sum is formed in int (wrapping),
 * but the a < 0 test is folded into angle_int < -INT_PI/2. A sum that overflows past INT_MAX therefore stays negative
 * and reaches the unsigned reduction as its 64-bit two's complement.
 */
export function rotateIntCos(angleInt:number):number{const sum=BigInt((angleInt+1647099)|0);return intSinSeries(angleInt< -1647099?INT_PI-sum:sum);}
const ceilShift=(value:number,shift:number)=>-(-value>>shift);
const half=(value:number)=>(value/2)|0;
/** One output frame of filter_frame: fill, then every plane through filter_slice (slice boundaries do not change the integer walk). */
export function rotateVideoFrame(frame:VideoFrameData,configuration:RotateConfiguration,angle:number,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {draw,width:W,height:H}=configuration,input=pixelLayout(frame.pixelFormat,frame.width,frame.height),output=pixelLayout(configuration.format,W,H);
 if(input.pixelFormat!==configuration.format||frame.width!==configuration.inWidth||frame.height!==configuration.inHeight)throw new Error('Rotate frame does not match the configured input link');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||output.bytes>maxFrameBytes)throw new Error('Rotate frame exceeds allocation limit');
 if(frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length||output.planes.length!==draw.planes.length)throw new Error('Invalid rotate plane count');
 for(const [index,layout]of input.planes.entries()){
  const data=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<layout.rowBytes||stride>2147483647||data.length<stride*(layout.height-1)+layout.rowBytes)throw new Error('Invalid rotate plane stride or storage');
 }
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid rotate timestamp time base');
 const out=new Uint8Array(output.bytes);
 // The link's colour range: a full-range YUV frame (a legacy yuvj link stored as planar YUV) fills without MPEG scaling.
 const full=!draw.rgb&&!draw.fullRange&&(frame.metadata.colorRange===2||frame.metadata.colorRange==='pc');
 const fill=full&&configuration.color?drawColorBytes({...draw,fullRange:true},configuration.color):configuration.fill;
 if(fill)fillRectangle(out,output,draw,fill,0,0,W,H,signal);
 if(!configuration.invalid){
  // angle_int = res * FIXP * 16 converted to int (fcvtzs with four fraction bits: saturating on arm64).
  const angleInt=padIntConversion(angle*FIXP*16,configuration.profile),s=rotateIntSin(angleInt),c=rotateIntCos(angleInt);
  for(let p=0;p<output.planes.length;p++){
   const sub=p===1||p===2,hsub=sub?draw.hsub:0,vsub=sub?draw.vsub:0,outw=ceilShift(W,hsub),outh=ceilShift(H,vsub),inw=ceilShift(configuration.inWidth,hsub),inh=ceilShift(configuration.inHeight,vsub);
   const src=frame.planes[p]!,ls=frame.linesizes[p]!,ps=draw.planes[p]!.step,dst=output.planes[p]!,ols=dst.rowBytes,base=dst.offset;
   const xi=half(Math.imul(-(outw-1),c)),yi=half(Math.imul(outw-1,s)),centerX=half(Math.imul(FIXP,inw-1)),centerY=half(Math.imul(FIXP,inh-1));
   let xprime=half(Math.imul(-(outh-1),s)),yprime=half(Math.imul(-(outh-1),c));
   const maxX=inw-1,maxY=inh-1;
   for(let j=0;j<outh;j++){
    if((j&63)===0)signal?.throwIfAborted();
    let x=(xprime+xi+centerX)|0,y=(yprime+yi+centerY)|0;
    const row=base+j*ols;
    if(Math.abs(angle-0)<FLT_EPSILON&&outw===inw&&outh===inh){
     out.set(src.subarray(j*ls,j*ls+ps*outw),row);
    }else if(Math.abs(angle-Math.PI/2)<FLT_EPSILON&&outw===inh&&outh===inw){
     for(let i=0;i<outw;i++){const from=(outw-i-1)*ls+j*ps;for(let k=0;k<ps;k++)out[row+i*ps+k]=src[from+k]!;}
    }else if(Math.abs(angle-Math.PI)<FLT_EPSILON&&outw===inw&&outh===inh){
     for(let i=0;i<outw;i++){const from=(outh-j-1)*ls+(outw-i-1)*ps;for(let k=0;k<ps;k++)out[row+i*ps+k]=src[from+k]!;}
    }else if(Math.abs(angle-3*Math.PI/2)<FLT_EPSILON&&outw===inh&&outh===inw){
     for(let i=0;i<outw;i++){const from=i*ls+(outh-j-1)*ps;for(let k=0;k<ps;k++)out[row+i*ps+k]=src[from+k]!;}
    }else{
     for(let i=0;i<outw;i++){
      const x1=x>>16,y1=y>>16;
      // The out-of-range values avoid border artifacts.
      if(x1>=-1&&x1<=inw&&y1>=-1&&y1<=inh){
       const to=row+i*ps;
       if(configuration.bilinear){
        // interpolate_bilinear8.
        const intX=Math.min(Math.max(x1,0),maxX),intY=Math.min(Math.max(y1,0),maxY),fracX=x&0xFFFF,fracY=y&0xFFFF,intX1=Math.min(intX+1,maxX),intY1=Math.min(intY+1,maxY);
        for(let k=0;k<ps;k++){
         const s00=src[ps*intX+k+ls*intY]!,s01=src[ps*intX1+k+ls*intY]!,s10=src[ps*intX+k+ls*intY1]!,s11=src[ps*intX1+k+ls*intY1]!;
         const s0=(FIXP-fracX)*s00+fracX*s01,s1=(FIXP-fracX)*s10+fracX*s11;
         out[to+k]=Math.floor(((FIXP-fracY)*s0+fracY*s1)/4294967296);
        }
       }else{
        const from=Math.min(Math.max(y1,0),maxY)*ls+Math.min(Math.max(x1,0),maxX)*ps;
        for(let k=0;k<ps;k++)out[to+k]=src[from+k]!;
       }
      }
      x=(x+c)|0;y=(y-s)|0;
     }
    }
    xprime=(xprime+s)|0;yprime=(yprime+c)|0;
   }
  }
 }
 return {width:W,height:H,pixelFormat:output.pixelFormat,planes:output.planes.map(p=>out.subarray(p.offset,p.offset+p.bytes)),linesizes:output.planes.map(p=>p.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** The expression profile of the scoped paths, which take none from their callers: the pinned reference platform. */
const scopedProfile:ExpressionNumericProfile='darwin-arm64';
/** TS2T: pts * av_q2d(time_base), NaN for AV_NOPTS_VALUE. */
const seconds=(pts:bigint|null,timeBase:Rational)=>pts===null?NaN:Number(pts)*(Number(timeBase.num)/Number(timeBase.den));
function configured(step:RotateStep,input:VideoShape,profile:ExpressionNumericProfile){
 const configuration=configureRotate(step,input,profile);
 if(step.scopedRefusal)throw refusal(step.scopedRefusal);
 return configuration;
}
/**
 * Paths: the scoped paths run frame() (stateless; the angle must be frame-invariant there); actor and timed run one instance
 * per stream, whose angle AVExpr persists across frames with n counting the frames of its input link (frame_count_out) and t
 * its pts in seconds. Runtime 'angle'/'a' commands are refused.
 */
export const rotateOperator=defineVideoOperator<RotateStep,RotateStep>({name:'rotate',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['rotate=PI/6','rotate=a=-PI/4:c=none:bilinear=0','rotate=PI/2:ow=ih:oh=iw','rotate=PI/6:ow=rotw(PI/6):oh=roth(PI/6):c=red'],
 parse:token=>singlePad(parseRotateOptions(token.options,true)),
 parseTimed:token=>singlePad(parseRotateOptions(token.options,false)),
 formats:()=>rotatePixelFormats,
 validate:pixelFormat=>{rotateDrawFormat(pixelFormat);},
 geometry(step,[input]){const configuration=configured(step,input!,scopedProfile);return {width:configuration.width,height:configuration.height};},
 timedGeometry(step,{input,numericProfile}){const configuration=configureRotate(step,input,numericProfile);return {width:configuration.width,height:configuration.height,sampleAspectRatio:input.sampleAspectRatio,step:Object.freeze({...step,configured:Object.freeze({format:input.format,width:input.width,height:input.height,numericProfile})})};},
 frame(frame,step,options){
  options.signal?.throwIfAborted();
  const configuration=configured(step,{format:frame.pixelFormat,width:frame.width,height:frame.height},step.configured?.numericProfile??scopedProfile);
  const angle=compileAngle(step,configuration)(configuration.values);
  return rotateVideoFrame(frame,configuration,angle,options);
 },
 instance(step,timeBase){
  let state:{readonly configuration:RotateConfiguration;readonly angle:(values?:ArrayLike<number>)=>number}|null=null,count=0;
  return {stateBytes:rotateVariables.length*8+64,frame(frame,options){
   options.signal?.throwIfAborted();
   if(!state){const configuration=configureRotate(step,step.configured??{format:frame.pixelFormat,width:frame.width,height:frame.height},step.configured?.numericProfile??scopedProfile);state={configuration,angle:compileAngle(step,configuration)};}
   const {configuration}=state;configuration.values[V.n]=count++;configuration.values[V.t]=seconds(frame.pts?.value??null,timeBase);
   return rotateVideoFrame(frame,configuration,state.angle(configuration.values),options);
  }};
 },
 // Per-frame state (the frame counter and the angle AVExpr registers) matters only for an angle that varies across frames.
 stateful:step=>!invariantAngle(step.angle)});
