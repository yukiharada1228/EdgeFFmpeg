// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_vignette.c (vignette_options, var_names, init, pix_fmts, get_natural_factor,
// update_context, get_dither_value, filter_frame, config_props). See ../../NOTICE-VIGNETTE.
import {compileExpression,numberToBoundedRational,pixelLayout,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {CompiledExpression,ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {darwinCos,darwinHypot} from '@edge-ffmpeg/swresample';
import type {FilterToken} from '../filter-topology.js';
import {expressionIdentifiers,expressionLibm,unportedLibmCall} from '../expression-libm.js';
import {padIntConversion} from '../video-pad.js';
import {fmaf} from '../xfade-libm.js';
import {VideoFilterInitError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameInstance,VideoFrameOptions,VideoShape} from './descriptor.js';
import {executableFormat} from './formats.js';
import {finishNativeOptions,invalidOption,nativeBoolOption,nativeIntOption,nativeOptionError,optionRefusal,rangeOption,scanNativeOptions} from './native-option-values.js';
/** The configured link of the activation paths (timedGeometry's replacement step): the input shape and expression profile. */
export interface VignetteLink {readonly format:string;readonly width:number;readonly height:number;readonly sampleAspectRatio?:Rational;readonly numericProfile:ExpressionNumericProfile}
/** VignetteContext options: the three expression strings, mode, eval, dither and the aspect rational. */
export type VignetteStep={readonly name:'vignette';readonly angle:string;readonly x0:string;readonly y0:string;readonly backward:boolean;readonly evalFrame:boolean;readonly dither:boolean;
 readonly aspect:{readonly num:number;readonly den:number};readonly scopedRefusal?:string;readonly configured?:VignetteLink};
/** pix_fmts in declared order. */
export const vignettePixelFormats:readonly string[]=Object.freeze(['yuv444p','yuv422p','yuv420p','yuv411p','yuv410p','yuv440p','rgb24','bgr24','gray']);
/** The members with frame storage here. */
export const vignetteExecutableFormats:readonly string[]=Object.freeze(vignettePixelFormats.filter(executableFormat));
/** var_names in declaration order; the values array follows it. */
export const vignetteVariables:readonly string[]=Object.freeze(['w','h','n','pts','r','t','tb']);
const V={w:0,h:1,n:2,pts:3,r:4,t:5,tb:6} as const;
const positional=['angle','x0','y0','mode','eval','dither','aspect'];
const refusedCalls=new Set(['time','print']);
/** eval.c calls whose state persists in an AVExpr across evaluations. */
const statefulCalls=new Set(['st','ld','random','randomi','gauss','while','taylor','root']);
/** The function names av_expr_parse knows (eval.c parse_primary); a call to any other name fails to parse natively. */
const evalFunctions=new Set('sinh cosh tanh sin cos tan atan asin acos exp log abs time squish gauss mod max min eq gte gt lte lt ld isnan isinf st while taylor root floor ceil trunc round sqrt not pow print random randomi hypot gcd if ifnot bitand bitor between clip atan2 lerp sgn'.split(' '));
const calls=(text:string)=>text.replace(/[ \t\n\r\v\f]/g,'').match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*(?=\()/g)??[];
const compiles=(text:string,constants:readonly string[])=>{try{compileExpression(text,{numericProfile:'darwin-arm64',constants});return true;}catch{return false;}};
const references=(text:string,name:string)=>compiles(text,vignetteVariables)&&!compiles(text,vignetteVariables.filter(variable=>variable!==name));
/** AV_OPT_TYPE_RATIONAL through set_string_number: sscanf("%d%*1[:/]%d%c") == 2 stores {num, den} when write_number accepts
 * it, else the expression path stores {d, 1} for an integral d and double_to_rational(d) otherwise, after the [0, DBL_MAX] check. */
export function parseVignetteAspect(name:string,text:string):{readonly num:number;readonly den:number}{
 const pair=/^[ \t\n\v\f\r]*([+-]?\d+)[:/][ \t\n\v\f\r]*([+-]?\d+)$/.exec(text);
 if(pair){
  const num=Number(pair[1]),den=Number(pair[2]);
  if(Math.abs(num)>2147483647||Math.abs(den)>2147483647)throw optionRefusal(`vignette ${name} terms beyond 32 bits are not implemented`);
  if(den>0&&num>=0)return Object.freeze({num,den});
 }
 const names=['default','max','min','none','all'],values=Float64Array.from([1,Number.MAX_VALUE,0,0,-1]);
 let d:number;
 try{d=compileExpression(text,{numericProfile:'darwin-arm64',constants:names})(values);}catch{throw nativeOptionError(`Unable to parse "${name}" option value "${text}": Error applying option '${name}' to filter 'vignette': Invalid argument`,234);}
 if(Number.isNaN(d))throw invalidOption('vignette',name);
 if(d<0||d>Number.MAX_VALUE)throw rangeOption('vignette',name);
 if(d<=2147483647&&Math.trunc(d)===d)return Object.freeze({num:d+0,den:1});
 let q=numberToBoundedRational(d,1<<24);
 if(!q.num||!q.den)q=numberToBoundedRational(d,2147483647);
 return Object.freeze({num:Number(q.num),den:Number(q.den)});
}
/** ff_filter_opt_parse then av_opt_set in order (later values win; 'a' is angle), then enable= (refused), then init's
 * av_expr_parse of angle, x0 and y0, then this port's refusals. */
export function parseVignetteOptions(args:string|null,scoped:boolean):VignetteStep{
 const scan=scanNativeOptions('vignette',args,positional,['a']);
 const texts={angle:'PI/5',x0:'w/2',y0:'h/2'};let backward=false,evalFrame=false,dither=true,aspect={num:1,den:1};
 for(const {name,value}of scan.options){
  if(name==='angle'||name==='a')texts.angle=value;
  else if(name==='x0'||name==='y0')texts[name]=value;
  else if(name==='mode')backward=nativeIntOption('vignette',name,value,0,1,0,new Map([['forward',0],['backward',1]]))===1;
  else if(name==='eval')evalFrame=nativeIntOption('vignette',name,value,0,1,0,new Map([['init',0],['frame',1]]))===1;
  else if(name==='dither')dither=nativeBoolOption('vignette',name,value);
  else aspect=parseVignetteAspect(name,value);
 }
 finishNativeOptions('vignette',scan,true);
 let refused:VideoFilterInitError|null=null;
 for(const [option,text]of [['angle',texts.angle],['x0',texts.x0],['y0',texts.y0]] as const){
  if(text.length>256||text.includes('\0')){refused??=optionRefusal(`vignette ${option} expression exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);continue;}
  const call=expressionIdentifiers(text).find(identifier=>refusedCalls.has(identifier));
  if(call!==undefined){refused??=optionRefusal(`vignette ${option} expressions using '${call}' (the clock or per-evaluation logging) are not implemented`);continue;}
  const libm=unportedLibmCall(text);
  if(libm!==undefined){refused??=optionRefusal(`vignette ${option} expressions using '${libm}' are not implemented (no port of the reference libm's ${libm})`);continue;}
  try{compileExpression(text,{numericProfile:'darwin-arm64',constants:vignetteVariables});}
  catch(error){
   const message=error instanceof Error?error.message:'';
   if(/limit|bound|budget|Expression length/.test(message))refused??=optionRefusal(`vignette ${option} expression '${text}' exceeds the evaluator's bounds and is not implemented`);
   else if(message==='Unsupported expression token or function'&&calls(text).length>0&&calls(text).every(name=>evalFunctions.has(name)))refused??=optionRefusal(`vignette ${option} expression '${text}' uses a function that is not implemented`);
   else throw new VideoFilterInitError(`Unable to parse expression for '${option}'`,234);
   continue;
  }
  if(references(text,'r'))refused??=optionRefusal(`vignette ${option} expressions of r (the input link frame rate) are not implemented`);
 }
 if(refused)throw refused;
 const all=[texts.angle,texts.x0,texts.y0];
 const varying=all.some(text=>['n','t','pts','tb'].some(name=>references(text,name))||expressionIdentifiers(text).some(identifier=>statefulCalls.has(identifier)));
 const scopedRefusal=!scoped?undefined:dither?'vignette dither=1 continues its dither sequence from frame to frame, which is implemented on the actor and timed paths only (dither=0 runs on every path)'
  :varying?'vignette expressions of n, t, pts or tb, or with st, ld, random, randomi, gauss, while, taylor or root, need per-frame state, which is implemented on the actor and timed paths only':undefined;
 return Object.freeze({name:'vignette',angle:texts.angle,x0:texts.x0,y0:texts.y0,backward,evalFrame,dither,aspect:Object.freeze({...aspect}),...(scopedRefusal?{scopedRefusal}:{})});
}
/** The plan-time refusal of a negotiated format without frame storage here. */
export function vignetteRequireFormat(pixelFormat:string):void{
 if(!vignetteExecutableFormats.includes(pixelFormat))throw optionRefusal(`vignette pixel format ${pixelFormat} is not implemented (only ${vignetteExecutableFormats.join(', ')} have frame storage here)`);
}
const chroma:Readonly<Record<string,readonly [number,number]>>=Object.freeze({yuv444p:[0,0],yuv422p:[1,0],yuv420p:[1,1],gray:[0,0],rgb24:[0,0],bgr24:[0,0]});
/** av_div_q then av_q2d: the int64 cross products reduced to INT_MAX terms. */
function divideToDouble(a:{readonly num:number;readonly den:number},b:{readonly num:number;readonly den:number}):number{
 const q=reduceBoundedRational(BigInt(a.num)*BigInt(b.den),BigInt(a.den)*BigInt(b.num),2147483647n);
 return Number(q.num)/Number(q.den);
}
/** One configured instance: config_props' constants, the expressions, the factor map, eval_mode and the dither state. */
export class VignetteState {
 readonly values=new Float64Array(vignetteVariables.length);
 readonly fmap:Float32Array;readonly xscale:number;readonly yscale:number;readonly dmax:number;
 readonly expressions:readonly [CompiledExpression,CompiledExpression,CompiledExpression];
 evalFrame:boolean;dither=0;angle=0;x0=0;y0=0;
 private readonly cos:(x:number)=>number;private readonly hypot:(x:number,y:number)=>number;
 constructor(readonly step:VignetteStep,readonly link:{readonly format:string;readonly width:number;readonly height:number;readonly sampleAspectRatio?:Rational|undefined},timeBase:Rational|null,readonly profile:ExpressionNumericProfile){
  vignetteRequireFormat(link.format);
  const darwin=profile==='darwin-arm64',libm=expressionLibm(profile);
  this.cos=darwin?darwinCos:Math.cos;this.hypot=darwin?darwinHypot:Math.hypot;
  const compile=(text:string)=>compileExpression(text,{numericProfile:profile,glibcLibm:true,constants:vignetteVariables,...(libm?{libm}:{})});
  this.expressions=[compile(step.angle),compile(step.x0),compile(step.y0)];
  this.evalFrame=step.evalFrame;
  const {width,height}=link;
  this.values[V.w]=width;this.values[V.h]=height;
  this.values[V.tb]=timeBase?Number(timeBase.num)/Number(timeBase.den):NaN;
  // The frame rate is not available to frame operators here; expressions that read r are refused at parse time.
  this.values[V.r]=NaN;
  let sar={num:Number(link.sampleAspectRatio?.num??0n),den:Number(link.sampleAspectRatio?.den??0n)};
  if(!sar.num||!sar.den)sar={num:1,den:1};
  if(sar.num>sar.den){this.xscale=Math.fround(divideToDouble(sar,step.aspect));this.yscale=1;}
  else{this.yscale=Math.fround(divideToDouble(step.aspect,sar));this.xscale=1;}
  this.dmax=this.hypot(width/2,height/2);
  this.fmap=new Float32Array(width*height);
  if(!this.evalFrame)this.update(null,0,null);
 }
 static bytes(width:number,height:number){return width*height*4+vignetteVariables.length*8+256;}
 /** update_context: n, t and pts from the frame (NaN without one), the three evaluations, the NaN switch to per-frame
  * evaluation, the float clip of the angle (fmaxnm/fminnm: NaN becomes 0) and the factor map. */
 update(pts:bigint|null,count:number,timeBase:Rational|null){
  const values=this.values;
  if(timeBase!==null){values[V.n]=count;values[V.t]=pts===null?NaN:Number(timeBase.num)/Number(timeBase.den)*Number(pts);values[V.pts]=pts===null?NaN:Number(pts);}
  else values[V.n]=values[V.t]=values[V.pts]=NaN;
  this.angle=this.expressions[0](values);this.x0=this.expressions[1](values);this.y0=this.expressions[2](values);
  if(Number.isNaN(this.x0)||Number.isNaN(this.y0)||Number.isNaN(this.angle))this.evalFrame=true;
  const a=Math.fround(this.angle),lower=a>=0?a:0;this.angle=lower<=Math.fround(Math.PI/2)?lower:Math.fround(Math.PI/2);
  const {width,height}=this.link,{xscale,yscale,dmax,x0,y0,angle}=this,backward=this.step.backward;
  for(let y=0;y<height;y++){
   // (int) of (y - y0) * yscale: the reference build truncates in double (frintz) and never narrows to int.
   const yy=Math.trunc((y-y0)*yscale),row=y*width;
   for(let x=0;x<width;x++){
    const xx=Math.trunc((x-x0)*xscale),dnorm=this.hypot(xx,yy)/dmax;
    let factor=0;
    if(!(dnorm>1)){const c=this.cos(dnorm*angle),c2=c*c;factor=c2*c2;}
    this.fmap[row+x]=backward?1/factor:factor;
   }
  }
 }
}
const dv=(state:VignetteState)=>{if(!state.step.dither)return 0;const value=state.dither*2.3283064365386963e-10;state.dither=(Math.imul(state.dither,1664525)+1013904223)>>>0;return value;};
function validate(frame:VideoFrameData,layout:ReturnType<typeof pixelLayout>,maxFrameBytes:number){
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Vignette frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid vignette plane count');
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||input.length<stride*(plane.height-1)+plane.rowBytes)throw new Error('Invalid vignette plane stride or storage');
 }
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid vignette timestamp time base');
}
/** filter_frame's pixel loops after any per-frame update. Packed RGB: every byte is f(src*f) + dither; planar: luma and gray
 * f(f*src) + dither, chroma fmadd(f, src - 127, 127) (unfused on linux-x64) + dither, the map sampled at (x << hsub, y << vsub).
 * The sum converts to int (fcvtzs on darwin-arm64, cvttsd2si on linux-x64) and av_clip_uint8 saturates it. */
export function vignetteVideoFrame(frame:VideoFrameData,state:VignetteState,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(layout.pixelFormat!==state.link.format||frame.width!==state.link.width||frame.height!==state.link.height)throw new Error('Vignette frame does not match the configured input link');
 validate(frame,layout,maxFrameBytes);
 const out=new Uint8Array(layout.bytes),{fmap,profile}=state,W=frame.width,fused=profile==='darwin-arm64';
 const store=(value:number)=>{const v=padIntConversion(value,profile);return v<0?0:v>255?255:v;};
 if(layout.pixelFormat==='rgb24'||layout.pixelFormat==='bgr24'){
  const src=frame.planes[0]!,ls=frame.linesizes[0]!,plane=layout.planes[0]!;
  for(let y=0;y<frame.height;y++){
   if((y&63)===0)signal?.throwIfAborted();
   for(let x=0;x<W;x++){
    const fm=fmap[y*W+x]!,from=y*ls+x*3,to=plane.offset+y*plane.rowBytes+x*3;
    for(let c=0;c<3;c++)out[to+c]=store(Math.fround(src[from+c]!*fm)+dv(state));
   }
  }
 }else{
  const [log2w,log2h]=chroma[layout.pixelFormat]!;
  for(const [p,plane]of layout.planes.entries()){
   const src=frame.planes[p]!,ls=frame.linesizes[p]!,isChroma=p===1||p===2,hsub=isChroma?log2w:0,vsub=isChroma?log2h:0;
   for(let y=0;y<plane.height;y++){
    if((y&63)===0)signal?.throwIfAborted();
    const mapRow=(y<<vsub)*W,from=y*ls,to=plane.offset+y*plane.rowBytes;
    for(let x=0;x<plane.width;x++){
     const d=dv(state),fm=fmap[mapRow+(x<<hsub)]!,s=src[from+x]!;
     out[to+x]=store((isChroma?(fused?fmaf(fm,s-127,127):Math.fround(Math.fround(fm*(s-127))+127)):Math.fround(fm*s))+d);
    }
   }
  }
 }
 return {width:W,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** The scoped paths take no profile from their callers beyond the pixel arithmetic: x86_64 is the linux-x64 profile. */
const scopedProfile=(options:VideoFrameOptions):ExpressionNumericProfile=>options.arithmetic==='x86_64'?'linux-x64':'darwin-arm64';
/** Scoped configurations are frame-invariant (no dither, no n/t/pts/tb, no stateful call): one configured state per step,
 * link shape and profile serves every frame. */
const scopedStates=new WeakMap<VignetteStep,Map<string,VignetteState>>();
function scopedState(step:VignetteStep,frame:VideoFrameData,options:VideoFrameOptions):VignetteState{
 if(step.scopedRefusal)throw optionRefusal(step.scopedRefusal);
 const aspect=frame.metadata?.sampleAspectRatio as Rational|undefined,profile=scopedProfile(options);
 const key=`${frame.pixelFormat}:${frame.width}x${frame.height}:${aspect?`${aspect.num}/${aspect.den}`:'-'}:${profile}`;
 let sized=scopedStates.get(step);if(!sized){sized=new Map();scopedStates.set(step,sized);}
 let state=sized.get(key);
 if(!state){
  if(sized.size>=4)sized.clear();
  state=new VignetteState(step,{format:frame.pixelFormat,width:frame.width,height:frame.height,...(aspect?{sampleAspectRatio:aspect}:{})},null,profile);
  if(state.evalFrame)state.update(null,0,null);
  sized.set(key,state);
 }
 return state;
}
/**
 * Paths: the scoped paths run frame() on frame-invariant configurations (dither=0 and expressions of w and h only); actor and
 * timed run one VignetteState per stream: the dither sequence, the per-frame evaluations with n counting the input link's
 * frames, t and pts, and expression state persist across frames. enable= timelines and runtime commands are refused.
 */
export const vignetteOperator=defineVideoOperator<VignetteStep,VignetteStep>({name:'vignette',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['vignette=dither=0','vignette=PI/4:dither=0','vignette=a=PI/3:x0=w/3:y0=h/4:mode=backward:dither=0','format=rgb24,vignette=angle=PI/2:eval=frame:dither=0:aspect=4/3'],
 parse:(token:FilterToken)=>singlePad(parseVignetteOptions(token.options,true)),
 parseTimed:(token:FilterToken)=>singlePad(parseVignetteOptions(token.options,false)),
 formats:()=>vignettePixelFormats,
 // The scoped planners call geometry before any output opens: stateful configurations are refused there.
 geometry(step,[input]){if(step.scopedRefusal)throw optionRefusal(step.scopedRefusal);return {width:input!.width,height:input!.height};},
 timedGeometry(step,{input,numericProfile}){
  const shape=input as VideoShape;
  return {width:shape.width,height:shape.height,sampleAspectRatio:shape.sampleAspectRatio,step:Object.freeze({...step,configured:Object.freeze({format:shape.format,width:shape.width,height:shape.height,...(shape.sampleAspectRatio?{sampleAspectRatio:shape.sampleAspectRatio}:{}),numericProfile})})};
 },
 frame:(frame,step,options)=>vignetteVideoFrame(frame,scopedState(step,frame,options),options),
 instance(step,timeBase):VideoFrameInstance{
  let state:VignetteState|null=null,count=0;
  const link=step.configured;
  return {stateBytes:link?VignetteState.bytes(link.width,link.height):1<<20,frame(frame,options){
   options.signal?.throwIfAborted();
   if(!state){
    const aspect=frame.metadata?.sampleAspectRatio as Rational|undefined;
    state=new VignetteState(step,link??{format:frame.pixelFormat,width:frame.width,height:frame.height,...(aspect?{sampleAspectRatio:aspect}:{})},timeBase,link?.numericProfile??'darwin-arm64');
   }
   if(state.evalFrame)state.update(frame.pts?.value??null,count,timeBase);
   count++;
   return vignetteVideoFrame(frame,state,options);
  }};
 },
 stateful:step=>step.dither||step.evalFrame||[step.angle,step.x0,step.y0].some(text=>['n','t','pts','tb'].some(name=>references(text,name))||expressionIdentifiers(text).some(identifier=>statefulCalls.has(identifier)))});
