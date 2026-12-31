// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_lut.c (lut, lutyuv and lutrgb: options, query_formats, clip/compute_gammaval/
// compute_gammaval709, config_props, lut_packed_8bits and lut_planar_8bits), the shorthand rules of libavfilter/avfilter.c
// ff_filter_opt_parse and ff_fill_rgba_map of libavfilter/drawutils.c. See ../../NOTICE-LUT.
import {compileExpression,pixelLayout} from '@edge-ffmpeg/avutil';
import type {CompiledExpression,ExpressionNumericProfile,VideoFrameData} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {scanTrimOptions} from '../trim-options.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions,VideoShape} from './descriptor.js';
export type LutFilterName='lut'|'lutyuv'|'lutrgb';
/** comp_expr_str[0..3] after every option is applied: c0..c3, with y/u/v and r/g/b/a writing the same four fields. */
/** numericProfile is stamped by the timed/actor planners (timedGeometry); the other paths take it from the run's arithmetic. */
export type LutStep<N extends LutFilterName=LutFilterName>={readonly name:N;readonly expressions:readonly [string,string,string,string];readonly numericProfile?:ExpressionNumericProfile};
/** The expression evaluator's platform profile of a run: x86_64 arithmetic is the linux-x64 build, every other one the darwin-arm64
 * reference. Out-of-range double-to-int conversions (st/ld/random indices, bitand/bitor/gcd operands) differ between them. */
export const lutNumericProfile=(arithmetic:PixelArithmetic|undefined):ExpressionNumericProfile=>arithmetic==='x86_64'?'linux-x64':'darwin-arm64';
const profiles:readonly ExpressionNumericProfile[]=['darwin-arm64','linux-x64'];
const YUV='yuv444p yuv422p yuv420p yuv411p yuv410p yuv440p yuva420p yuva422p yuva444p yuvj444p yuvj422p yuvj420p yuvj440p yuv444p9le yuv422p9le yuv420p9le yuv444p10le yuv422p10le yuv420p10le yuv440p10le yuv444p12le yuv422p12le yuv420p12le yuv440p12le yuv444p14le yuv422p14le yuv420p14le yuv444p16le yuv422p16le yuv420p16le yuva444p16le yuva422p16le yuva420p16le'.split(' ');
const RGB='argb rgba abgr bgra rgb24 bgr24 rgb48le rgba64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrp14le gbrp16le gbrap12le gbrap16le'.split(' ');
const GRAY='gray gray9le gray10le gray12le gray14le gray16le'.split(' ');
/** yuv_pix_fmts, rgb_pix_fmts and all_pix_fmts in declared order (native-endian names); lut declares RGB, then YUV, then gray. */
export const lutPixelFormats:Readonly<Record<LutFilterName,readonly string[]>>=Object.freeze({lutyuv:Object.freeze(YUV),lutrgb:Object.freeze(RGB),lut:Object.freeze([...RGB,...YUV,...GRAY])});
type Layout={readonly kind:'yuv'|'gray'|'gbrp'|'packed';readonly components:number;readonly map:readonly number[]};
/** The eight-bit members with frame storage here. map is ff_fill_rgba_map (colour -> byte offset or plane) for RGB, identity otherwise. */
const layouts:Readonly<Record<string,Layout>>=Object.freeze({
 yuv420p:{kind:'yuv',components:3,map:[0,1,2]},yuv422p:{kind:'yuv',components:3,map:[0,1,2]},yuv444p:{kind:'yuv',components:3,map:[0,1,2]},yuva420p:{kind:'yuv',components:4,map:[0,1,2,3]},
 gray:{kind:'gray',components:1,map:[0]},
 gbrp:{kind:'gbrp',components:3,map:[2,0,1]},
 rgb24:{kind:'packed',components:3,map:[0,1,2]},bgr24:{kind:'packed',components:3,map:[2,1,0]},
 rgba:{kind:'packed',components:4,map:[0,1,2,3]},bgra:{kind:'packed',components:4,map:[2,1,0,3]},argb:{kind:'packed',components:4,map:[1,2,3,0]},abgr:{kind:'packed',components:4,map:[3,2,1,0]},
});
/** Formats lut, lutyuv or lutrgb runs frames in here; every other declared format is refused before output. */
export const lutExecutableFormats:Readonly<Record<LutFilterName,readonly string[]>>=Object.freeze({
 lutyuv:Object.freeze(YUV.filter(format=>Object.hasOwn(layouts,format))),lutrgb:Object.freeze(RGB.filter(format=>Object.hasOwn(layouts,format))),lut:Object.freeze([...RGB,...YUV,...GRAY].filter(format=>Object.hasOwn(layouts,format))),
});
/** The AVOption table in declaration order: option name -> comp_expr_str index. */
const fields:readonly (readonly [string,number])[]=[['c0',0],['c1',1],['c2',2],['c3',3],['y',0],['u',1],['v',2],['r',0],['g',1],['b',2],['a',3]];
/** ff_filter_opt_parse skips an option only when it shares the previous option's offset, so every name is a shorthand slot. */
const shorthand=fields.filter(([,field],index)=>index===0||fields[index-1]![1]!==field).map(([name])=>name);
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode=234)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** Option parsing as Native's init does it: syntax errors first, unknown names with AVERROR_OPTION_NOT_FOUND, later values override
 * earlier ones; the expressions are only parsed by config_props, once the negotiated format is known. enable=, the generic thread
 * options and '/option' file values are refused after Native's own option errors. */
export function parseLutOptions<N extends LutFilterName>(name:N,args:string|null):LutStep<N>{
 const expressions:[string,string,string,string]=['clipval','clipval','clipval','clipval'];let refused:VideoFilterParseError|null=null;
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal(`Quoted or escaped ${name} options are not implemented`);
  for(const option of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`)})){
   const field=fields.find(([candidate])=>candidate===option.name);
   if(field){expressions[field[1]]=option.value;continue;}
   if(option.name.startsWith('/')&&(fields.some(([candidate])=>candidate===option.name.slice(1))||generic.includes(option.name.slice(1)))){refused??=refusal(`${name} option ${option.name} (loading the value from a file) is not implemented`);continue;}
   if(generic.includes(option.name)){refused??=refusal(option.name==='enable'?`${name} timeline (enable) is not implemented`:`${name} generic option ${option.name} is not implemented`);continue;}
   throw native(`Error applying option '${option.name}' to filter '${name}': Option not found`,8);
  }
 }
 if(refused)throw refused;
 return Object.freeze({name,expressions:Object.freeze(expressions)});
}
const variables=['w','h','val','maxval','minval','negval','clipval'];
const W=0,H=1,VAL=2,MAXVAL=3,MINVAL=4,NEGVAL=5,CLIPVAL=6;
/** fmadd: the reference build contracts both gamma helpers' multiply-adds (verified in vf_lut.o); infinities and NaN round like the
 * plain expression. */
const fma=(a:number,b:number,c:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Number.isFinite(c)?fusedMultiplyAdd(a,b,c,53):a*b+c;
const clip=(value:number,low:number,high:number)=>value<low?low:value>high?high:value;
/** Names whose evaluation loops (up to the evaluator's per-evaluation budget) for each of the 65536 table entries. */
const looping=/(?:^|[^A-Za-z0-9_])(?:while|taylor|root)\(/;
export interface LutConfiguration {readonly layout:Layout;readonly tables:readonly Uint8Array[]}
/**
 * config_props for one negotiated format and input size: per colour, parse the expression (comp = rgba_map[colour] for RGB), then
 * evaluate it for val 0..65535 in order, as the 16-bit table does, so Native's NaN error and expression state (st/ld, random) are
 * reproduced; entries above 255 are never read for eight-bit input. The stored entry is av_clip((int)res, 0, max[A]).
 * Errors carry Native's message and EINVAL; formats without frames here, legacy yuvj links (min/max 0..255 there, not reproduced),
 * expressions beyond the evaluator's bounds and int conversions whose result is platform dependent are refused.
 */
export function configureLut(step:LutStep,format:string,width:number,height:number,numericProfile:ExpressionNumericProfile=step.numericProfile??'darwin-arm64'):LutConfiguration{
 const name=step.name,expressions=step.expressions;
 if(!profiles.includes(numericProfile))throw new Error('Invalid lut numeric profile');
 if(!Object.hasOwn(lutPixelFormats,name)||!Array.isArray(expressions)||expressions.length!==4||expressions.some(text=>typeof text!=='string'))throw new Error('Invalid lut settings');
 if(/^yuvj/.test(format))throw refusal(`${name} on the legacy ${format} format (full-range table bounds) is not implemented`);
 const layout=Object.hasOwn(layouts,format)?layouts[format]!:undefined;
 if(!layout||!lutExecutableFormats[name].includes(format))throw refusal(`${name} pixel format ${format} is not implemented`);
 if(!Number.isSafeInteger(width)||width<1||!Number.isSafeInteger(height)||height<1)throw new Error('Invalid lut input size');
 const yuv=layout.kind==='yuv',min=yuv?[16,16,16,0]:[0,0,0,0],max=yuv?[235,240,240,255]:[255,255,255,255],maxA=255;
 const values=new Float64Array(7);values[W]=width;values[H]=height;
 // clip() is shadowed by the built-in three-argument clip, as in av_expr_parse; gammaval and gammaval709 read the current entry.
 // Pure in (clipval, minval, maxval, gamma): memoised, since clipval repeats for every entry above maxval.
 const memo=new Map<string,number>(),remember=(kind:number,gamma:number,run:(val:number,minval:number,range:number)=>number)=>{
  const val=values[CLIPVAL]!,minval=values[MINVAL]!,maxval=values[MAXVAL]!,key=`${kind}/${val}/${minval}/${maxval}/${Object.is(gamma,-0)?'-0':gamma}`;let result=memo.get(key);
  if(result===undefined){result=run(val,minval,maxval-minval);if(memo.size>=4096)memo.clear();memo.set(key,result);}
  return result;
 };
 const functions1={
  gammaval:(gamma:number)=>remember(0,gamma,(val,minval,range)=>fma(Math.pow((val-minval)/range,gamma),range,minval)),
  gammaval709:(gamma:number)=>remember(1,gamma,(val,minval,range)=>{const level=(val-minval)/range;return fma(level<0.018?4.5*level:fma(Math.pow(level,1/gamma),1.099,-0.099),range,minval);}),
 };
 const tables=[0,1,2,3].map(()=>new Uint8Array(256));
 for(let color=0;color<layout.components;color++){
  const comp=layout.kind==='packed'||layout.kind==='gbrp'?layout.map[color]!:color,text=expressions[color]!;
  if(text.length>256)throw refusal(`${name} expressions longer than 256 characters are not implemented`);
  if(looping.test(text.replace(/[ \t\n\r\v\f]/g,'')))throw refusal(`${name} expressions with while, taylor or root are not implemented`);
  // The run's profile decides out-of-range int conversions inside the expression (st/ld/random indices, bit functions); glibcLibm keeps
  // log, hypot and dB on the glibc ports, which match the reference's libm where V8's do not (docs/contributing/lut.md).
  let compiled:CompiledExpression;
  try{compiled=compileExpression(text,{numericProfile,glibcLibm:true,constants:variables,functions1});}
  catch(error){
   const message=error instanceof Error?error.message:'';
   if(/limit|bound/.test(message))throw refusal(`${name} expression ${JSON.stringify(text)} exceeds the evaluator's bounds`);
   throw native(`Error when parsing the expression '${expressions[comp]}' for the component ${comp} and color ${color}.`);
  }
  values[MAXVAL]=max[color]!;values[MINVAL]=min[color]!;const low=min[color]!,high=max[color]!,table=tables[comp]!;
  for(let val=0;val<65536;val++){
   values[VAL]=val;values[CLIPVAL]=clip(val,low,high);values[NEGVAL]=clip(low+high-val,low,high);
   let res:number;
   try{res=compiled(values);}catch{throw refusal(`${name} expression ${JSON.stringify(text)} exceeds the evaluator's budget`);}
   if(Number.isNaN(res))throw native(`Error when evaluating the expression '${text}' for the value ${val} for the component ${comp}.`);
   if(val<256){
    // (int)res is cvttsd2si (INT_MIN) on x86-64 and a saturating fcvtzs on arm64 from 2^31 up; below that both agree after the clip.
    if(res>=2147483648)throw refusal(`${name} expression ${JSON.stringify(text)} gives ${res} for the value ${val}, whose int conversion is platform dependent`);
    table[val]=clip(Math.trunc(res),0,maxA);
   }
  }
 }
 return Object.freeze({layout,tables:Object.freeze(tables)});
}
/** Tables depend only on the step, the negotiated format and the input size; frames of one configured link reuse them. */
const cache=new WeakMap<object,Map<string,LutConfiguration>>();
function configured(step:LutStep,format:string,width:number,height:number,numericProfile:ExpressionNumericProfile):LutConfiguration{
 let entries=cache.get(step);if(!entries){entries=new Map();cache.set(step,entries);}
 const key=`${numericProfile}/${format}/${width}x${height}`;let value=entries.get(key);
 if(!value){value=configureLut(step,format,width,height,numericProfile);if(entries.size>=16)entries.clear();entries.set(key,value);}
 return value;
}
/** lut_planar_8bits for every present plane (chroma at AV_CEIL_RSHIFT sizes, table = lut[plane]) and lut_packed_8bits with
 * step 3 or 4 (table = lut[byte position]). Output is owned tight planes; in-place and copied Native frames hold the same bytes.
 * The tables follow the step's stamped profile, else the run's arithmetic (lutNumericProfile). */
export function lutVideoFrame(frame:VideoFrameData,step:LutStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),{tables}=configured(step,layout.pixelFormat,frame.width,frame.height,step.numericProfile??lutNumericProfile(options.arithmetic));
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Lut frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid lut plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||BigInt(input.length)<BigInt(stride)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid lut plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Lut input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid lut timestamp time base');
 const out=new Uint8Array(layout.bytes),packed=layouts[layout.pixelFormat]!.kind==='packed';
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index]!,stride=frame.linesizes[index]!,bytesPerPixel=packed?plane.rowBytes/frame.width:1;
  for(let y=0;y<plane.height;y++){
   if((y&63)===0)signal?.throwIfAborted();
   const source=y*stride,target=plane.offset+y*plane.rowBytes;
   if(packed)for(let x=0;x<plane.rowBytes;x++)out[target+x]=tables[x%bytesPerPixel]![input[source+x]!]!;
   else{const table=tables[index]!;for(let x=0;x<plane.rowBytes;x++)out[target+x]=table[input[source+x]!]!;}
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** The format geometry sees: the negotiated link name when the linear planner stores a legacy yuvj link as planar yuv. */
const linkFormat=(input:VideoShape)=>input.negotiatedFormat??input.format;
function lutDescriptor<N extends LutFilterName>(name:N,examples:readonly string[]){
 return defineVideoOperator<LutStep<N>>({name,role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples,
  parse:(token:FilterToken)=>singlePad(parseLutOptions(name,token.options)),
  formats:()=>lutPixelFormats[name],
  // config_props runs at plan time on every path: expression errors and refusals happen before any output opens. The linear and
  // graph planners do not give geometry the run's profile, so both tables are built there and frame picks the run's one; the
  // timed/actor planners pass it to timedGeometry, which stamps it on the step.
  geometry(step,[input]){if(!input)throw new Error('Lut needs one input');for(const profile of step.numericProfile?[step.numericProfile]:profiles)configured(step,linkFormat(input),input.width,input.height,profile);return {width:input.width,height:input.height};},
  timedGeometry(step,{input,numericProfile}){const stamped:LutStep<N>=Object.freeze({...step,numericProfile});configured(stamped,linkFormat(input),input.width,input.height,numericProfile);return {width:input.width,height:input.height,sampleAspectRatio:input.sampleAspectRatio,step:stamped};},
  frame:(frame,step,options)=>lutVideoFrame(frame,step,options)});
}
/** Runtime commands (process_command re-runs config_props) and enable= timelines are refused. */
export const lutOperator=lutDescriptor('lut',['lut=c0=negval','lut=c0=val/2+w:c1=negval:c2=gammaval(0.5)','format=rgba,lut=c3=clipval*2,hflip']);
export const lutyuvOperator=lutDescriptor('lutyuv',['format=yuv420p,lutyuv=y=negval','format=yuv444p,lutyuv=u=128:v=gammaval709(0.45)']);
export const lutrgbOperator=lutDescriptor('lutrgb',['format=rgb24,lutrgb=r=negval:g=gammaval(0.5)','format=gbrp,lutrgb=b=clipval*2,vflip']);
