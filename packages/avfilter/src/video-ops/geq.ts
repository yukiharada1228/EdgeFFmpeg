// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_geq.c. See ../../NOTICE-GEQ.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {CompiledExpression,ExpressionNumericProfile,PixelLayout,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {fusedMultiplyAddDouble} from '../audio/biquads-math.js';
import {filterThreadProfile} from '../video-filter-threads.js';
import {expressionLibm,unportedLibmCall} from '../expression-libm.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameInstance,VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
import {nativeIntOption} from './native-option-values.js';
/** The configured link of the activation paths: the planner's expression profile (timedGeometry's replacement step). */
export interface GeqLink {readonly numericProfile:ExpressionNumericProfile}
/**
 * GEQContext after init: the expression of each of the four planes in plane order (RGB mode: G, B, R, A; YCbCr mode: Y, Cb,
 * Cr, A, with init's fallbacks applied), the mode (is_rgb), the interpolation (bilinear, the default, or nearest) and
 * whether any expression varies across frames (N, T or the st/ld/random/randomi state that persists in the AVExpr).
 * scopedRefusal, set by the scoped parser only, is raised at plan time.
 */
export type GeqStep={readonly name:'geq';readonly expressions:readonly [string,string,string,string];readonly rgb:boolean;readonly bilinear:boolean;
 readonly varying:boolean;readonly scopedRefusal?:string;readonly configured?:GeqLink};
export class VideoGeqError extends Error {}
/** yuv_pix_fmts of vf_geq.c in declared order (native-endian names). */
export const geqYuvPixelFormats:readonly string[]=Object.freeze(('yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p yuva444p yuva422p yuva420p gray '+
 'yuv444p9le yuv422p9le yuv420p9le yuva444p9le yuva422p9le yuva420p9le yuv444p10le yuv422p10le yuv420p10le yuv440p10le yuva444p10le yuva422p10le yuva420p10le '+
 'gray9le gray10le yuv444p12le yuv422p12le yuv420p12le gray12le gray14le yuv444p14le yuv422p14le yuv420p14le yuv444p16le yuv422p16le yuv420p16le '+
 'yuva444p16le yuva422p16le yuva420p16le gray16le grayf32le').split(' '));
/** rgb_pix_fmts of vf_geq.c in declared order (native-endian names). */
export const geqRgbPixelFormats:readonly string[]=Object.freeze('gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le gbrpf32le gbrapf32le'.split(' '));
/** The eight-bit members with frame storage here: yuv444p, yuv422p, yuv420p, yuva420p and gray (YCbCr mode), gbrp (RGB mode).
 * The 9..16-bit and float members (the uint16/float branches of getpix and slice_geq_filter) and the eight-bit members without
 * storage (yuv411p, yuv410p, yuv440p, yuva444p, yuva422p, gbrap) are refused at plan time. */
export const geqExecutableFormats:readonly string[]=Object.freeze([...geqYuvPixelFormats,...geqRgbPixelFormats].filter(executableFormat));
/** var_names of vf_geq.c in declaration order; the values array follows it. */
export const geqVariables:readonly string[]=Object.freeze(['X','Y','W','H','N','SW','SH','T']);
const V={X:0,Y:1,W:2,H:3,N:4,SW:5,SH:6,T:7} as const;
/** func2_yuv_names / func2_rgb_names: the sampling functions (planes 0..3, then p = the plane being computed), then the sums. */
const yuvFunctions=['lum','cb','cr','alpha','p','lumsum','cbsum','crsum','alphasum','psum'] as const;
const rgbFunctions=['g','b','r','alpha','p','gsum','bsum','rsum','alphasum','psum'] as const;
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** geq_options: name -> expr_str index (Y=0, U=1, V=2, A=3, G=4, B=5, R=6) or the interpolation field, in AVOption order. Aliases
 * share a field, so the shorthand order is lum_expr, cb_expr, cr_expr, alpha_expr, red_expr, green_expr, blue_expr, interpolation. */
const table:readonly (readonly [string,number|'interpolation'])[]=[['lum_expr',0],['lum',0],['cb_expr',1],['cb',1],['cr_expr',2],['cr',2],['alpha_expr',3],['a',3],
 ['red_expr',6],['r',6],['green_expr',4],['g',4],['blue_expr',5],['b',5],['interpolation','interpolation'],['i','interpolation']];
const shorthand=table.filter(([,field],index)=>index===0||table[index-1]![1]!==field).map(([option])=>option);
const interpolationConstants=new Map([['nearest',0],['n',0],['bilinear',1],['b',1]]);
const identifiers=(text:string)=>text.match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*/g)??[];
/** The clock and per-evaluation logging: their values or side effects are not reproducible from the text. */
const refusedCalls=new Set(['time','print']);
/** eval.c calls whose state (the ten variables and their generators) persists in each AVExpr across evaluations. */
const statefulCalls=new Set(['st','ld','random','randomi']);
const placeholder=(names:readonly string[])=>Object.fromEntries(names.map(name=>[name,()=>0]));
const compiles=(text:string,rgb:boolean,constants:readonly string[])=>{try{compileExpression(text,{numericProfile:'darwin-arm64',constants,functions2:placeholder(rgb?rgbFunctions:yuvFunctions)});return true;}catch{return false;}};
const references=(text:string,rgb:boolean,name:string)=>!compiles(text,rgb,geqVariables.filter(variable=>variable!==name));
/** av_expr_parse failures: the evaluator's own bounds are refusals, everything else Native's EINVAL from init. */
function parseExpression(text:string,rgb:boolean,plane:number):VideoFilterParseError|null{
 try{compileExpression(text,{numericProfile:'darwin-arm64',constants:geqVariables,functions2:placeholder(rgb?rgbFunctions:yuvFunctions)});return null;}
 catch(error){
  const message=error instanceof Error?error.message:'';
  if(text.length>256||/limit|bound|budget|Expression length/.test(message))return refusal(`geq plane ${plane} expression '${text}' exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);
  return native(`Error initializing filter 'geq': invalid expression '${text}' for plane ${plane}: ${message}`);
 }
}
/**
 * Options as av_opt_set applies them (unknown names and malformed interpolation values fail in order), then geq_init: the
 * mandatory luminance-or-RGB check, the YCbCr/RGB exclusivity, the chroma fallbacks (both to luma, or one to the other), the
 * alpha default, which init formats from bps before config_props has set it (bps is 0 there, so the default is "0"), the
 * g(X,Y)/b(X,Y)/r(X,Y) defaults and av_expr_parse of the four plane expressions with the mode's func2 table. Then this port's
 * refusals: time()/print(), evaluator bounds, enable= and generic options, and sums that Native reads from a table it has not
 * filled for the current frame.
 */
export function parseGeqOptions(options:string|null,scoped:boolean):GeqStep{
 const texts:(string|undefined)[]=new Array(7).fill(undefined);let bilinear=true,refused:VideoFilterParseError|null=null;
 for(const option of filterOptions(options,shorthand,rest=>native(`No option name near '${rest}'`))){
  const entry=table.find(([candidate])=>candidate===option.key);
  if(entry){
   if(entry[1]==='interpolation')bilinear=nativeIntOption('geq',option.key,option.value,0,1,1,interpolationConstants)===1;
   else texts[entry[1]]=option.value;
  }else if(option.key==='enable')refused??=refusal('geq timeline expressions (enable=) are not implemented');
  else if(['threads','thread_type','extra_hw_frames'].includes(option.key))refused??=refusal(`geq generic option ${option.key} is not implemented`);
  else throw native(`Error applying option '${option.key}' to filter 'geq': Option not found`,8);
 }
 const [Y,U,Vv,A,G,B,R]=[0,1,2,3,4,5,6] as const;
 if(texts[Y]===undefined&&texts[G]===undefined&&texts[B]===undefined&&texts[R]===undefined)throw native('A luminance or RGB expression is mandatory');
 const rgb=texts[Y]===undefined;
 if((texts[Y]!==undefined||texts[U]!==undefined||texts[Vv]!==undefined)&&(texts[G]!==undefined||texts[B]!==undefined||texts[R]!==undefined))throw native('Either YCbCr or RGB but not both must be specified');
 if(texts[U]===undefined&&texts[Vv]===undefined){texts[U]=texts[Y];texts[Vv]=texts[Y];}
 else{texts[U]??=texts[Vv];texts[Vv]??=texts[U];}
 texts[A]??='0';texts[G]??='g(X,Y)';texts[B]??='b(X,Y)';texts[R]??='r(X,Y)';
 const expressions=[0,1,2,3].map(plane=>texts[plane<3&&rgb?plane+4:plane]!) as unknown as readonly [string,string,string,string];
 // In RGB mode the unused YCbCr strings are NULL (U and V copy a NULL luma); av_expr_parse only sees the four plane strings.
 for(const [plane,text]of expressions.entries()){
  if(text.includes('\0')||text.length===0)throw native(`Error initializing filter 'geq': empty expression for plane ${plane}`);
  const call=identifiers(text).find(name=>refusedCalls.has(name));
  if(call!==undefined){refused??=refusal(`geq expressions using '${call}' (the clock or per-evaluation logging) are not implemented`);continue;}
  const libm=unportedLibmCall(text);
  if(libm!==undefined){refused??=refusal(`geq expressions using '${libm}' are not implemented (no port of the reference libm's ${libm}; V8's differs in the last bit)`);continue;}
  const failure=parseExpression(text,rgb,plane);
  if(failure?.diagnostic==='invalid-arguments')throw failure;
  if(failure)refused??=failure;
 }
 if(refused)throw refused;
 const sumPlanes=expressions.map((text,plane)=>new Set([...sumReferences(text,rgb)].map(source=>source<0?plane:source)));
 const needsSum=sumPlanes.map(planes=>planes.size>0);
 for(const [plane,planes]of sumPlanes.entries())for(const source of planes){
  // getpix_integrate reads pixel_sums[source]: filled for this frame only when that plane is the current one or an earlier
  // plane whose own expression uses a sum. Otherwise Native reads the previous frame's sums or a NULL table (a crash).
  if(source===plane||source<plane&&needsSum[source])continue;
  throw refusal(`geq plane ${plane} reads the sums of plane ${source}, which Native has not computed for the current frame (stale or unallocated pixel_sums) and is not implemented`);
 }
 const varying=expressions.some(text=>references(text,rgb,'N')||references(text,rgb,'T')||identifiers(text).some(name=>statefulCalls.has(name)));
 const scopedRefusal=scoped&&varying?'geq expressions of N or T, or with st, ld, random or randomi, need per-frame state, which is implemented on the actor and timed paths only':undefined;
 return Object.freeze({name:'geq' as const,expressions,rgb,bilinear,varying,...(scopedRefusal?{scopedRefusal}:{})});
}
/** The planes whose pixel_sums an expression reads: lumsum/cbsum/crsum/alphasum (gsum/bsum/rsum in RGB mode) name planes 0..3,
 * psum the plane being computed (marked -1 and resolved by the caller). */
function sumReferences(text:string,rgb:boolean):Set<number>{
 const names=rgb?rgbFunctions:yuvFunctions,result=new Set<number>();
 for(const name of identifiers(text)){const index=names.indexOf(name as never);if(index>=5)result.add(index===9?-1:index-5);}
 return result;
}
const resolvedSums=(step:GeqStep)=>step.expressions.map((text,plane)=>new Set([...sumReferences(text,step.rgb)].map(source=>source<0?plane:source)));
/** The slice_geq_filter store: darwin-arm64 fcvtzs to int32 (saturating, NaN 0) then strb; x86_64 cvttsd2si (0x80000000 for NaN
 * and out-of-range values) then the low byte. */
const store=(value:number,profile:ExpressionNumericProfile)=>{
 if(Number.isNaN(value))return 0;
 if(value>=2147483648)return profile==='darwin-arm64'?255:0;
 if(value<=-2147483649)return 0;
 return Math.trunc(value)&255;
};
/** av_clipd_c: FFMIN(FFMAX(a, amin), amax), so NaN becomes amin (the arm64 fmaxnm/fminnm and the C ternaries agree). */
const clipd=(value:number,low:number,high:number)=>{const lower=value>low?value:low;return lower>high?high:lower;};
/** lrint in the default rounding mode: round half to even. */
const lrint=(value:number)=>{const floor=Math.floor(value),diff=value-floor;return (diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor)+0;};
/** ff_slice_pos: (height * jobnr) / nb_jobs in 64-bit arithmetic. */
const slicePosition=(height:number,job:number,jobs:number)=>Number(BigInt(height)*BigInt(job)/BigInt(jobs));
/** The per-stream state of one geq instance: the plane expressions of each slice job (MAX_NB_THREADS copies per plane in Native,
 * of which the first nb_jobs are used; each keeps its own variables and generators) and the input link's frame counter. */
interface GeqState {readonly jobs:CompiledExpression[][];frames:number}
function compilePlane(text:string,rgb:boolean,profile:ExpressionNumericProfile,functions:Record<string,(a:number,b:number)=>number>):CompiledExpression{
 const libm=expressionLibm(profile);
 return compileExpression(text,{numericProfile:profile,glibcLibm:true,constants:geqVariables,functions2:functions,...(libm?{libm}:{})});
}
const frameError=(message:string)=>new VideoGeqError(message);
function geqLayout(pixelFormat:string,width:number,height:number):PixelLayout{
 if(!geqExecutableFormats.includes(pixelFormat))throw frameError(`geq in pixel format ${pixelFormat} is not implemented`);
 return pixelLayout(pixelFormat,width,height);
}
function checkFrame(frame:VideoFrameData,maxFrameBytes:number):PixelLayout{
 const layout=geqLayout(frame.pixelFormat,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw frameError('Geq frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw frameError('Invalid geq plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw frameError('Invalid geq plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw frameError('Geq input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw frameError('Invalid geq timestamp time base');
 return layout;
}
/** The profile of a run: the activation planner's, else the pixel arithmetic's platform (x86_64 is the linux-x64 reference). */
const runProfile=(step:GeqStep,options:VideoFrameOptions):ExpressionNumericProfile=>step.configured?.numericProfile??(options.arithmetic==='x86_64'?'linux-x64':'darwin-arm64');
/**
 * geq_filter_frame for one frame: per plane of the format (nb_components) the W/H/SW/SH values, calculate_sums when the plane's
 * expression uses a sum, then slice_geq_filter over FFMIN(height, nb_threads) jobs (ff_slice_pos rows), each evaluating its own
 * expression copy for every sample in row order and storing it through the int conversion.
 *
 * getpix: av_clipd to [0, w-1] (NaN to 0), int truncation, then for bilinear
 * (1-y)*((1-x)*a + x*b) + y*((1-x)*c + x*d) with the darwin-arm64 vf_geq.o contraction: fma(1-x, a, x*b), fma(1-x, c, x*d),
 * fma(1-y, top, y*bottom); linux-x64 rounds every operation. Planes past the format's (data[plane] NULL) read 0.
 * getpix_integrate: lrint(av_clipd(x, -w, 2w)) and the mirrored recursion of getpix_integrate_internal over the summed-area table.
 */
function geqVideoFrame(frame:VideoFrameData,step:GeqStep,state:GeqState,options:VideoFrameOptions,timeBase:Rational|null):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=checkFrame(frame,maxFrameBytes),profile=runProfile(step,options),contracts=profile==='darwin-arm64';
 const planeCount=layout.planes.length,data=new Uint8Array(layout.bytes);
 const threads=Math.min(32,filterThreadProfile(options.filterThreads));
 const sums:(Float64Array|null)[]=[null,null,null,null],needs=resolvedSums(step).map(planes=>planes.size>0);
 const values=new Float64Array(8);
 values[V.N]=state.frames;
 values[V.T]=frame.pts===null?NaN:Number(frame.pts.value)*(Number((timeBase??frame.pts.timeBase).num)/Number((timeBase??frame.pts.timeBase).den));
 current.frame=frame;current.layout=layout;current.sums=sums;current.bilinear=step.bilinear;current.contracts=contracts;
 try{
  for(let plane=0;plane<planeCount;plane++){
   const {width,height}=layout.planes[plane]!,target=layout.planes[plane]!;
   values[V.W]=width;values[V.H]=height;values[V.SW]=width/frame.width;values[V.SH]=height/frame.height;
   if(needs[plane])sums[plane]=calculateSums(frame.planes[plane]!,frame.linesizes[plane]!,width,height);
   const jobs=Math.min(height,threads);
   for(let job=0;job<jobs;job++){
    const copies=state.jobs[plane]!,expression=copies[job]??copies[0]!,start=slicePosition(height,job,jobs),end=slicePosition(height,job+1,jobs);
    for(let y=start;y<end;y++){
     if((y&15)===15)signal?.throwIfAborted();
     values[V.Y]=y;const row=target.offset+y*target.rowBytes;
     for(let x=0;x<width;x++){values[V.X]=x;data[row+x]=store(expression(values),profile);}
    }
   }
  }
 }finally{current.frame=null;current.layout=null;current.sums=[null,null,null,null];}
 state.frames++;
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** The opaque of av_expr_eval (GEQContext with its picref): the frame being filtered. Evaluation is synchronous, so one slot is shared. */
const current:{frame:VideoFrameData|null;layout:PixelLayout|null;sums:(Float64Array|null)[];bilinear:boolean;contracts:boolean}={frame:null,layout:null,sums:[null,null,null,null],bilinear:true,contracts:true};
/** calculate_sums: double row prefix sums, then each row adds the previous row's sums. */
function calculateSums(src:Uint8Array,stride:number,width:number,height:number):Float64Array{
 const sums=new Float64Array(width*height);
 for(let y=0;y<height;y++){
  let line=0;const base=y*stride,row=y*width;
  for(let x=0;x<width;x++){line+=src[base+x]!;sums[row+x]=line;}
  if(y)for(let x=0;x<width;x++)sums[row+x]=sums[row+x]!+sums[row+x-width]!;
 }
 return sums;
}
function getpix(x:number,y:number,plane:number):number{
 const frame=current.frame!,layout=current.layout!;
 if(plane>=layout.planes.length)return 0;
 const {width:w,height:h}=layout.planes[plane]!,src=frame.planes[plane]!,stride=frame.linesizes[plane]!;
 if(current.bilinear){
  x=clipd(x,0,w-1);y=clipd(y,0,h-1);
  const xi=Math.trunc(x),yi=Math.trunc(y),xn=Math.min(xi+1,w-1),yn=Math.min(yi+1,h-1);
  x-=xi;y-=yi;
  const a=src[xi+yi*stride]!,b=src[xn+yi*stride]!,c=src[xi+yn*stride]!,d=src[xn+yn*stride]!;
  if(current.contracts){const top=fusedMultiplyAddDouble(1-x,a,x*b),bottom=fusedMultiplyAddDouble(1-x,c,x*d);return fusedMultiplyAddDouble(1-y,top,y*bottom);}
  return (1-y)*((1-x)*a+x*b)+y*((1-x)*c+x*d);
 }
 return src[Math.trunc(clipd(x,0,w-1))+Math.trunc(clipd(y,0,h-1))*stride]!;
}
function integrate(x:number,y:number,plane:number,w:number,h:number,sums:Float64Array):number{
 if(x>w-1){const boundary=integrate(w-1,y,plane,w,h,sums);return 2*boundary-integrate(2*(w-1)-x,y,plane,w,h,sums);}
 if(y>h-1){const boundary=integrate(x,h-1,plane,w,h,sums);return 2*boundary-integrate(x,2*(h-1)-y,plane,w,h,sums);}
 if(x<0){if(x===-1)return 0;return -integrate(-x-2,y,plane,w,h,sums);}
 if(y<0){if(y===-1)return 0;return -integrate(x,-y-2,plane,w,h,sums);}
 return sums[x+y*w]!;
}
function getpixIntegrate(x:number,y:number,plane:number):number{
 const layout=current.layout!;
 if(plane>=layout.planes.length)return 0;
 const {width:w,height:h}=layout.planes[plane]!,sums=current.sums[plane];
 if(!sums)throw new VideoGeqError('geq sums read before they were computed');
 return integrate(lrint(clipd(x,-w,2*w)),lrint(clipd(y,-h,2*h)),plane,w,h,sums);
}
/** The func2 table of one plane: lum/cb/cr/alpha (g/b/r/alpha), p = the plane itself, then the integrals. */
function planeFunctions(rgb:boolean,plane:number):Record<string,(a:number,b:number)=>number>{
 const names=rgb?rgbFunctions:yuvFunctions,table:Record<string,(a:number,b:number)=>number>={};
 for(let i=0;i<4;i++){const source=i;table[names[i]!]=(x,y)=>getpix(x,y,source);table[names[i+5]!]=(x,y)=>getpixIntegrate(x,y,source);}
 table[names[4]]=(x,y)=>getpix(x,y,plane);table[names[9]]=(x,y)=>getpixIntegrate(x,y,plane);
 return table;
}
function createState(step:GeqStep,profile:ExpressionNumericProfile,threads:number):GeqState{
 const jobs=step.expressions.map((text,plane)=>{const functions=planeFunctions(step.rgb,plane);return Array.from({length:threads},()=>compilePlane(text,step.rgb,profile,functions));});
 return {jobs,frames:0};
}
const checkStep=(step:GeqStep)=>{
 if(!step||step.name!=='geq'||!Array.isArray(step.expressions)||step.expressions.length!==4||step.expressions.some(text=>typeof text!=='string')||typeof step.rgb!=='boolean'||typeof step.bilinear!=='boolean')throw new VideoGeqError('Invalid geq settings');
 if(step.scopedRefusal)throw refusal(step.scopedRefusal);
};
/** The frame-time check (the planners already refuse these by negotiation): members without an eight-bit kernel here are refused by name. */
function validateFormat(pixelFormat:string,step:GeqStep):void{
 const list=step.rgb?geqRgbPixelFormats:geqYuvPixelFormats;
 if(geqExecutableFormats.includes(pixelFormat)&&list.includes(pixelFormat))return;
 if(/(?:9|10|12|14|16)(?:le|be)$|f32(?:le|be)$/.test(pixelFormat))throw refusal(`geq on ${pixelFormat} (more than 8 bits per component) is not implemented; only the eight-bit formats yuv444p, yuv422p, yuv420p, yuva420p, gray and gbrp are`);
 throw refusal(`geq in pixel format ${pixelFormat} is not implemented; only the eight-bit formats yuv444p, yuv422p, yuv420p, yuva420p, gray and gbrp are`);
}
/** Stateless scoped run: fresh expressions per frame, which equals Native only for frame-invariant expressions (the scoped parser
 * refuses the others). */
export function geqFrame(frame:VideoFrameData,step:GeqStep,options:VideoFrameOptions):VideoFrameData{
 checkStep(step);validateFormat(frame.pixelFormat,step);
 // Frame-invariant expressions keep no state across evaluations, so one copy serves every slice job.
 return geqVideoFrame(frame,step,createState(step,runProfile(step,options),1),options,null);
}
/** A stream instance: the expressions of every slice job persist across frames with N counting the frames of the input link
 * (frame_count_out) and T its pts in seconds. */
export function createGeqInstance(step:GeqStep,timeBase:Rational):VideoFrameInstance{
 checkStep(step);let state:GeqState|null=null;
 return {get stateBytes(){return 4*32*512+64;},frame(frame,options){
  validateFormat(frame.pixelFormat,step);
  state??=createState(step,runProfile(step,options),32);
  return geqVideoFrame(frame,step,state,options,timeBase);
 }};
}
/**
 * Paths: the scoped paths run geqFrame (stateless; expressions must be frame-invariant there); actor and timed run one instance
 * per stream. Runtime commands and enable= are refused. formats() is the mode's Native list.
 */
export const geqOperator=defineVideoOperator<GeqStep,GeqStep>({name:'geq',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,
 examples:['geq=lum=255-lum(X\\,Y)','geq=lum=p(W-1-X\\,Y):cb=128:cr=128','geq=X*4:i=nearest','geq=r=b(X\\,Y):g=g(X\\,Y)/2:b=r(X\\,Y)'],
 parse:token=>singlePad(parseGeqOptions(token.options,true)),
 parseTimed:token=>singlePad(parseGeqOptions(token.options,false)),
 formats:step=>step.rgb?geqRgbPixelFormats:geqYuvPixelFormats,
 // Members without an eight-bit kernel here have no frame storage either: the planners' generic refusal names them.
 validate:(_pixelFormat,step)=>{if(step.scopedRefusal)throw refusal(step.scopedRefusal);},
 geometry(step,[input]){if(!input)throw new VideoGeqError('geq needs one input');if(step.scopedRefusal)throw refusal(step.scopedRefusal);return {width:input.width,height:input.height};},
 timedGeometry(step,{input,numericProfile}){return {width:input.width,height:input.height,sampleAspectRatio:input.sampleAspectRatio,step:Object.freeze({...step,configured:Object.freeze({numericProfile})})};},
 frame:(frame,step,options)=>geqFrame(frame,step,options),
 instance:(step,timeBase)=>createGeqInstance(step,timeBase),
 stateful:step=>step.varying});
