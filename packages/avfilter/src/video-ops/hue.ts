// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_hue.c. See ../../NOTICE-HUE.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
/** The static per-frame state of HueContext after filter_frame's expression evaluation: hue in radians, saturation and
 * brightness, each a float32 value exactly as the C fields hold them (saturation and brightness already clipped). */
export type HueStep={readonly name:'hue';readonly hue:number;readonly saturation:number;readonly brightness:number};
/** The activation configuration: the same values plus the generic enable= timeline (AVFILTER_FLAG_SUPPORT_TIMELINE_GENERIC). */
export type TimedHueStep=HueStep&{readonly enableExpression?:string};
export class VideoHueError extends Error {}
/** The pinned vf_hue.c pix_fmts in declared order (native-endian names). No yuvj member and no gray. */
export const huePixelFormats:readonly string[]=Object.freeze('yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p yuva444p yuva422p yuva420p yuv444p10le yuv422p10le yuv420p10le yuv440p10le yuva444p10le yuva422p10le yuva420p10le'.split(' '));
/** The eight-bit members with frame storage here (yuv444p, yuv422p, yuv420p, yuva420p). The 10-bit apply_lut10 path and the
 * eight-bit members without storage (yuv411p, yuv410p, yuv440p, yuva444p, yuva422p) are refused at plan time. */
export const hueExecutableFormats:readonly string[]=Object.freeze(huePixelFormats.filter(executableFormat));
/** hue_options in declaration order, which is also the shorthand order (h:s:H:b). */
const keys=['h','s','H','b'] as const;
/** var_names of vf_hue.c: every one changes per frame (n, pts, t) or per link (r, tb). */
const variables=['n','pts','r','t','tb'] as const;
/** Functions whose value depends on state kept across av_expr_eval calls (the ten variables of st/ld and the random
 * generators), the wall clock (time) or that log on every evaluation (print). Native re-evaluates each expression on every
 * frame, so these are time-varying even without a variable; while/root/taylor only reach that state through st/ld or
 * their own index variable, and are refused with them. */
const stateful=new Set(['st','ld','random','randomi','time','print','while','root','taylor']);
const profiles:readonly ExpressionNumericProfile[]=['darwin-arm64','linux-x64'];
const native=(message:string)=>new VideoFilterParseError(message,234,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const f=Math.fround;
const INT_LIMIT=2147483648;
/** The evaluator's own bounds (256 characters, 128 operations, 32 nesting levels), which are not eval.c's: Native accepts
 * many expressions beyond them (and fails others with ENOMEM through MAX_DEPTH), so they are refused rather than reported as
 * av_expr_parse's EINVAL. The refusal is immediate: Native's own outcome for such an expression is not modelled. */
const evaluatorBound=(error:unknown,text:string)=>text.length>256||/limit|bound/.test(error instanceof Error?error.message:'');
/** init's av_expr_parse with var_names and no functions: a failure is Native's EINVAL with its message. */
function parseExpression(text:string,option:string):void{
 try{compileExpression(text,{numericProfile:'darwin-arm64',constants:[...variables]});}
 catch(error){
  if(evaluatorBound(error,text))throw refusal(`hue ${option} expression '${text}' exceeds the evaluator's bounds (256 characters, 128 operations, 32 nesting levels) and is not implemented`);
  throw native(`Error when evaluating the expression '${text}' for ${option}: ${(error as Error).message}`);
 }
}
/** Identifiers that are not part of a number (SI prefixes such as 1n, exponents, hexadecimal digits). */
const identifiers=(text:string)=>text.match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*/g)??[];
/** The value filter_frame computes on every frame for an expression parseExpression accepted. Time-varying forms are refused: a
 * reference to n/pts/r/t/tb (the expression compiles only with them), or a stateful function. The double must not depend on
 * the evaluator's platform profile, so it is computed under both and refused when they differ. */
function staticValue(text:string,option:string):number{
 const names=identifiers(text),function_=names.find(name=>stateful.has(name));
 if(function_!==undefined)throw refusal(`hue ${option} expressions using '${function_}' (state kept across frames, the clock or per-frame logging) are not implemented; only constant expressions are supported`);
 const values=profiles.map(numericProfile=>{
  let compiled:()=>number;
  try{compiled=compileExpression(text,{numericProfile,glibcLibm:true,constants:[]});}
  catch(error){
   // Only an identifier of the text that is one of the variables explains the failure; otherwise report the compile error.
   const variable=names.find(name=>(variables as readonly string[]).includes(name));
   if(variable===undefined)throw refusal(`hue ${option} expression '${text}' cannot be compiled without the per-frame variables on the ${numericProfile} profile: ${(error as Error).message}`);
   throw refusal(`hue ${option} expressions using the per-frame variable '${variable}' (n, pts, r, t, tb) are not implemented; only constant expressions are supported`);
  }
  try{return compiled();}catch(error){throw refusal(`hue ${option} expression '${text}' cannot be evaluated: ${(error as Error).message}`);}
 });
 if(!Object.is(values[0],values[1]))throw refusal(`hue ${option} expression '${text}' evaluates differently on the darwin-arm64 and linux-x64 builds and is not implemented`);
 return values[0]!;
}
/**
 * Options as av_opt_set applies them, then init (H/h exclusivity, then av_expr_parse of b, s, h, H) and the first
 * filter_frame's evaluation, which is the only one for constant expressions:
 * - saturation = (float)eval; when fabsf > 10, av_clip((int)saturation, -10, 10). The float-to-int conversion differs between
 *   builds beyond the int range (fcvtzs saturates, cvttss2si gives INT_MIN), so such values are refused.
 * - brightness = (float)eval; when fabsf > 10, av_clipf(brightness, -10, 10). NaN is never clipped.
 * - h: hue_deg = (float)eval, hue = (float)(hue_deg * M_PI / 180); H: hue = (float)eval; neither: hue = 0.
 * enable= is accepted only by the activation parser (timeline), which validates it with the t/n/w/h constants.
 */
export function parseHueOptions(options:string|null,timeline=false):TimedHueStep{
 const texts:{h?:string;s:string;H?:string;b:string}={s:'1',b:'0'};let enableExpression:string|undefined;let refused:VideoFilterParseError|null=null;
 for(const option of filterOptions(options,keys)){
  if(option.key==='h'||option.key==='s'||option.key==='H'||option.key==='b')texts[option.key]=option.value;
  else if(option.key==='enable'){
   if(!timeline){refused??=refusal('Hue timeline expressions are only implemented on the activation (actor and producer) schedulers');continue;}
   try{compileExpression(option.value,{numericProfile:'linux-x64',constants:['t','n','w','h']});}catch(error){if(evaluatorBound(error,option.value))throw refusal(`hue enable expression '${option.value}' exceeds the evaluator's bounds and is not implemented`);throw native(`Invalid hue enable expression: ${(error as Error).message}`);}
   enableExpression=option.value;
  }else if(['threads','thread_type','extra_hw_frames'].includes(option.key))refused??=refusal(`hue generic option ${option.key} is not implemented`);
  else throw new VideoFilterParseError(`Error applying option '${option.key}' to filter 'hue': Option not found`,8,'invalid-arguments');
 }
 if(texts.h!==undefined&&texts.H!==undefined)throw native('H and h options are incompatible and cannot be specified at the same time');
 const order=[['b',texts.b],['s',texts.s],['h',texts.h],['H',texts.H]] as const;
 for(const [option,text]of order)if(text!==undefined)parseExpression(text,option);
 if(refused)throw refused;
 const brightnessValue=f(staticValue(texts.b,'b')),saturationValue=f(staticValue(texts.s,'s'));
 if(saturationValue>=INT_LIMIT||saturationValue<-INT_LIMIT)throw refusal('hue saturation beyond the int range is not implemented (native clips it through a platform-dependent float-to-int conversion)');
 const saturation=Math.abs(saturationValue)>10?Math.max(-10,Math.min(10,Math.trunc(saturationValue))):saturationValue;
 const brightness=Math.abs(brightnessValue)>10?(brightnessValue<0?-10:10):brightnessValue;
 let hue=0;
 if(texts.h!==undefined)hue=f(f(staticValue(texts.h,'h'))*Math.PI/180);
 else if(texts.H!==undefined)hue=f(staticValue(texts.H,'H'));
 return Object.freeze({name:'hue',hue,saturation,brightness,...(enableExpression===undefined?{}:{enableExpression})});
}
const isFloat=(value:unknown)=>typeof value==='number'&&(Number.isNaN(value)||f(value)===value);
const checkStep=(step:HueStep)=>{
 if(!step||step.name!=='hue'||!isFloat(step.hue)||!isFloat(step.saturation)||!isFloat(step.brightness)||Math.abs(step.saturation)>10||Math.abs(step.brightness)>10)throw new VideoHueError('Invalid hue settings');
};
/** lrint under the default round-to-nearest-even mode, then the int32 store; NaN converts to 0 (frintx keeps NaN, fcvtzs
 * gives 0; x86 gives INT64_MIN whose low 32 bits are 0). The arguments are bounded by 65536 * 10. */
const lrint32=(value:number)=>{
 if(Number.isNaN(value))return 0;
 const floor=Math.floor(value),fraction=value-floor,rounded=fraction<0.5?floor:fraction>0.5?floor+1:floor%2===0?floor:floor+1;
 return rounded|0;
};
/** compute_sin_and_cos: lrint(sin(hue) * (1 << 16) * saturation), the float fields widened to double; two separate products. */
export function hueSinCos(step:HueStep):{readonly sin:number;readonly cos:number}{
 return {sin:lrint32(Math.sin(step.hue)*65536*step.saturation),cos:lrint32(Math.cos(step.hue)*65536*step.saturation)};
}
const clip8=(value:number)=>value<0?0:value>255?255:value;
/** create_luma_lut (eight-bit table): av_clip_uint8(i + b * 25.5) with the double truncated to int. b * 25.5 is exact in
 * double (24 + 7 significant bits), so the fmadd the reference build fuses gives the same value; NaN truncates to 0 on arm64
 * and to INT_MIN on x86, both clipped to 0. */
export function hueLumaLut(brightness:number):Uint8Array{
 const lut=new Uint8Array(256);
 for(let i=0;i<256;i++){const value=i+brightness*25.5;lut[i]=Number.isNaN(value)?0:clip8(Math.trunc(value));}
 return lut;
}
/** create_chrominance_lut (eight-bit tables): the (U, V) vector rotated by (c, s) in 16.16 fixed point, rounded by + (1 << 15),
 * re-centred by + (128 << 16), arithmetic shift right by 16 and av_clip_uint8. lut[u * 256 + v] is lut_u[u][v]. Every
 * intermediate fits int32 (|c|, |s| <= 655360). */
export function hueChromaLuts(c:number,s:number):{readonly u:Uint8Array;readonly v:Uint8Array}{
 const u=new Uint8Array(65536),v=new Uint8Array(65536);
 for(let i=0;i<256;i++)for(let j=0;j<256;j++){
  const cu=i-128,cv=j-128;
  u[i*256+j]=clip8((c*cu-s*cv+32768+8388608)>>16);
  v[i*256+j]=clip8((s*cu+c*cv+32768+8388608)>>16);
 }
 return {u,v};
}
interface HueTables {readonly luma:Uint8Array|null;readonly u:Uint8Array;readonly v:Uint8Array}
const tableCache=new Map<string,HueTables>();
/** The tables filter_frame builds on the first frame (is_first) and keeps for constant expressions, cached per value. */
function hueTables(step:HueStep):HueTables{
 const {sin,cos}=hueSinCos(step),key=`${sin}/${cos}/${Object.is(step.brightness,-0)?0:step.brightness}`;let tables=tableCache.get(key);
 if(!tables){const chroma=hueChromaLuts(cos,sin);tables=Object.freeze({luma:step.brightness!==0?hueLumaLut(step.brightness):null,u:chroma.u,v:chroma.v});if(tableCache.size>=16)tableCache.clear();tableCache.set(key,tables);}
 return tables;
}
function hueLayout(pixelFormat:string,width:number,height:number){
 const layout=pixelLayout(pixelFormat,width,height);
 if(!hueExecutableFormats.includes(layout.pixelFormat))throw new VideoHueError(`Hue pixel format ${layout.pixelFormat} is not supported (only the eight-bit yuv444p, yuv422p, yuv420p and yuva420p layouts are implemented)`);
 return layout;
}
/** filter_frame on the eight-bit path: apply_lut over the AV_CEIL_RSHIFT chroma planes, apply_luma_lut when brightness is
 * non-zero in C terms (NaN included, -0 excluded; else av_image_copy_plane of luma), alpha copied. */
export function hueVideoFrame(frame:VideoFrameData,step:HueStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();checkStep(step);
 const layout=hueLayout(frame.pixelFormat,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new VideoHueError('Hue frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new VideoHueError('Invalid hue plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new VideoHueError('Invalid hue plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new VideoHueError('Hue input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new VideoHueError('Invalid hue timestamp time base');
 const tables=hueTables(step),data=new Uint8Array(layout.bytes),[luma,cb,cr,alpha]=layout.planes;
 for(const [index,plane]of [[0,luma!],[3,alpha]] as const){
  if(!plane)continue;const src=frame.planes[index]!,stride=frame.linesizes[index]!,lut=index===0?tables.luma:null;
  for(let y=0;y<plane.height;y++){
   signal?.throwIfAborted();const from=y*stride,to=plane.offset+y*plane.rowBytes;
   if(lut)for(let x=0;x<plane.width;x++)data[to+x]=lut[src[from+x]!]!;else data.set(src.subarray(from,from+plane.width),to);
  }
 }
 const us=frame.planes[1]!,vs=frame.planes[2]!,uStride=frame.linesizes[1]!,vStride=frame.linesizes[2]!;
 for(let y=0;y<cb!.height;y++){
  signal?.throwIfAborted();
  for(let x=0;x<cb!.width;x++){const index=us[y*uStride+x]!*256+vs[y*vStride+x]!;data[cb!.offset+y*cb!.rowBytes+x]=tables.u[index]!;data[cr!.offset+y*cr!.rowBytes+x]=tables.v[index]!;}
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
const scoped=(step:TimedHueStep):HueStep=>step.enableExpression===undefined?step:Object.freeze({name:step.name,hue:step.hue,saturation:step.saturation,brightness:step.brightness});
/** A stateless frame operator: constant expressions give one table set for every frame. enable= (TIMELINE_GENERIC) runs on the
 * activation schedulers, where a disabled frame passes through unchanged; the scoped paths and the pull scheduler refuse it
 * before output. Runtime commands (native process_command replaces an expression) are refused. */
export const hueOperator=defineVideoOperator<HueStep,TimedHueStep>({name:'hue',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,timeline:true,examples:['hue','hue=h=90:s=1.5','hue=-45:0.5:b=1','hue=H=PI/3:s=2,hflip'],
 parse:(token:FilterToken)=>singlePad(scoped(parseHueOptions(token.options))),
 parseTimed:(token:FilterToken)=>singlePad(parseHueOptions(token.options,true)),
 formats:()=>huePixelFormats,
 geometry:(_step,[input])=>{if(!input)throw new VideoHueError('hue needs one input');hueLayout(input.format,input.width,input.height);return {width:input.width,height:input.height};},
 frame:(frame,step,options)=>hueVideoFrame(frame,scoped(step),options),
 actorFrame:(frame,step,context)=>context.enabled(frame)?hueVideoFrame(frame,scoped(step),{maxFrameBytes:context.maxFrameBytes}):frame});
