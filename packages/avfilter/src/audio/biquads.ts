// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_biquads.c (Copyright (c) 2013 Paul B Mahol, (c) 2006-2008 Rob Sykes).
// See ../../NOTICE-BIQUADS and docs/contributing/biquads.md.
import {channelIdFromName,channelLayoutMask,compileExpression,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {scanTrimOptions} from '../trim-options.js';
import {AudioFilterError,defineAudioFilter,frameReservation} from './descriptor.js';
import type {AudioFilterDescriptor,AudioFilterProcessOptions} from './descriptor.js';
import {everyLibmOutcome,fusedMultiplyAddDouble,fusedMultiplyAddFloat} from './biquads-math.js';
import type {LibmCalls} from './biquads-math.js';
export type BiquadsFilter='biquad'|'equalizer'|'bass'|'treble'|'bandpass'|'bandreject'|'allpass'|'highpass'|'lowpass'|'lowshelf'|'highshelf'|'tiltshelf';
/** enum WidthType: NONE (biquad only), HERTZ, OCTAVE, QFACTOR, SLOPE, KHERTZ. */
export type BiquadsWidthType=0|1|2|3|4|5;
/** Option values after AVOption parsing (doubles unrounded, as BiquadsContext stores them). `channels` is the raw ch_layout_str. */
export interface BiquadsStep {
 readonly name:BiquadsFilter;
 readonly frequency:number;readonly widthType:BiquadsWidthType;readonly width:number;readonly gain:number;
 readonly poles:number;readonly csg:boolean;readonly order:number;readonly mix:number;readonly channels:string;readonly normalize:boolean;
 /** biquad's a0..a2 and b0..b2 options (oa/ob); [1,0,0] and [0,0,0] elsewhere. */
 readonly oa:readonly [number,number,number];readonly ob:readonly [number,number,number];
}
type OptionKind={readonly kind:'double';readonly min:number;readonly max:number}|{readonly kind:'int';readonly min:number;readonly max:number;readonly consts?:Readonly<Record<string,number>>}|{readonly kind:'bool'}|{readonly kind:'string'};
interface OptionSpec {readonly name:string;readonly alias?:string;readonly field:string;readonly type:OptionKind;readonly defaultValue:number|string}
const widthTypes={h:1,q:3,o:2,s:4,k:5},transforms={di:0,dii:1,tdi:2,tdii:3,latt:4,svf:5,zdf:6},precisions={auto:-1,s16:0,s32:1,f32:2,f64:3};
const double=(min:number,max:number):OptionKind=>({kind:'double',min,max});
const frequency=(value:number):OptionSpec=>({name:'frequency',alias:'f',field:'frequency',type:double(0,999999),defaultValue:value});
const widthType:OptionSpec={name:'width_type',alias:'t',field:'widthType',type:{kind:'int',min:1,max:5,consts:widthTypes},defaultValue:3};
const width=(value:number):OptionSpec=>({name:'width',alias:'w',field:'width',type:double(0,99999),defaultValue:value});
const gain:OptionSpec={name:'gain',alias:'g',field:'gain',type:double(-900,900),defaultValue:0};
const poles:OptionSpec={name:'poles',alias:'p',field:'poles',type:{kind:'int',min:1,max:2},defaultValue:2};
const mixChannelsNormalize:readonly OptionSpec[]=[{name:'mix',alias:'m',field:'mix',type:double(0,1),defaultValue:1},{name:'channels',alias:'c',field:'channels',type:{kind:'string'},defaultValue:'all'},{name:'normalize',alias:'n',field:'normalize',type:{kind:'bool'},defaultValue:0}];
const transform:OptionSpec={name:'transform',alias:'a',field:'transform',type:{kind:'int',min:0,max:6,consts:transforms},defaultValue:0};
const precision:OptionSpec={name:'precision',alias:'r',field:'precision',type:{kind:'int',min:-1,max:3,consts:precisions},defaultValue:-1};
const blocksize:OptionSpec={name:'blocksize',alias:'b',field:'blocksize',type:{kind:'int',min:0,max:32768},defaultValue:0};
const tail=[...mixChannelsNormalize,transform,precision,blocksize];
const shelf=(value:number)=>[frequency(value),widthType,width(0.5),gain,poles,...tail];
const coefficient=(name:string,value:number):OptionSpec=>({name,field:name,type:double(-2147483648,2147483647),defaultValue:value});
/** Each filter's AVOptions in source order (the shorthand order, aliases and constants skipped). */
const optionTables:Readonly<Record<BiquadsFilter,readonly OptionSpec[]>>={
 equalizer:[frequency(0),widthType,width(1),gain,...tail],
 bass:shelf(100),lowshelf:shelf(100),treble:shelf(3000),highshelf:shelf(3000),tiltshelf:shelf(3000),
 bandpass:[frequency(3000),widthType,width(0.5),{name:'csg',field:'csg',type:{kind:'bool'},defaultValue:0},...tail],
 bandreject:[frequency(3000),widthType,width(0.5),...tail],
 lowpass:[frequency(500),widthType,width(0.707),poles,...tail],
 highpass:[frequency(3000),widthType,width(0.707),poles,...tail],
 allpass:[frequency(3000),widthType,width(0.707),...mixChannelsNormalize,{name:'order',alias:'o',field:'order',type:{kind:'int',min:1,max:2},defaultValue:2},transform,precision],
 biquad:[coefficient('a0',1),coefficient('a1',0),coefficient('a2',0),coefficient('b0',0),coefficient('b1',0),coefficient('b2',0),...tail]
};
/** AVFilterContext options every filter also accepts by name; none is implemented here. */
const genericOptions=['thread_type','enable','threads','extra_hw_frames'];
const fail=(message:string):never=>{throw new AudioFilterError(message);};
/** AV_OPT_TYPE_DOUBLE through set_string_number: an av_expr expression with default/max/min/none/all, NaN fails, then the range check. */
function parseDouble(filter:string,spec:OptionSpec,type:{readonly min:number;readonly max:number},text:string):number{
 let value:number;
 try{value=compileExpression(text,{numericProfile:'darwin-arm64',constants:['default','max','min','none','all']})(Float64Array.from([spec.defaultValue as number,type.max,type.min,0,-1]));}
 catch(error){return fail(`Invalid ${filter} ${spec.name} value '${text}': ${(error as Error).message}`);}
 if(Number.isNaN(value))fail(`Invalid ${filter} ${spec.name} value '${text}': nan result`);
 if(value<type.min||value>type.max)fail(`Value ${text} for ${filter} ${spec.name} is out of range [${type.min} - ${type.max}]`);
 return value;
}
/** AV_OPT_TYPE_INT: a constant of the option's unit, or a decimal integer literal (other expressions are not implemented), range-checked. */
function parseInt32(filter:string,spec:OptionSpec,type:{readonly min:number;readonly max:number;readonly consts?:Readonly<Record<string,number>>},text:string):number{
 const constant=type.consts&&Object.hasOwn(type.consts,text)?type.consts[text]:undefined;
 if(constant===undefined&&!/^[+-]?\d{1,9}$/.test(text))fail(`Only constants and decimal integers are implemented for ${filter} ${spec.name}: '${text}'`);
 const value=constant??Number(text);
 if(value<type.min||value>type.max)fail(`Value ${text} for ${filter} ${spec.name} is out of range [${type.min} - ${type.max}]`);
 return value;
}
/** AV_OPT_TYPE_BOOL (set_string_bool): the named forms, else an integer that must be 0 or 1. */
function parseBool(filter:string,spec:OptionSpec,text:string):boolean{
 const lower=text.toLowerCase();
 if(['true','y','yes','enable','enabled','on'].includes(lower))return true;
 if(['false','n','no','disable','disabled','off'].includes(lower))return false;
 // strtol over the whole string; an empty value converts to 0.
 if(text==='')return false;
 if(/^[+-]?\d{1,9}$/.test(text)&&(Number(text)===0||Number(text)===1))return Number(text)===1;
 return fail(`Invalid ${filter} ${spec.name} value '${text}'`);
}
/** The channel ids a `channels` value selects: a channel_layout_map name or a '+' list of channel_names entries. Null selects every channel ("all"). */
export function biquadsChannelSelection(text:string):ReadonlySet<number>|null{
 if(text==='all')return null;
 const mask=channelLayoutMask(text);
 if(mask!==null)return new Set(Array.from({length:64},(_,id)=>id).filter(id=>(mask>>BigInt(id))&1n));
 const ids=text.split('+').map(name=>channelIdFromName(name));
 if(!text||ids.some(id=>id===null))fail(`Unsupported biquad channels value '${text}': only all, a standard layout name or a '+' list of standard channel names is implemented`);
 return new Set(ids as number[]);
}
function parseStep(name:BiquadsFilter,text:string):BiquadsStep{
 if(text!==name&&!text.startsWith(`${name}=`))fail(`Unsupported audio filter: ${text}`);
 const table=optionTables[name],values:Record<string,number|string|boolean>={};
 for(const spec of table)values[spec.field]=spec.type.kind==='bool'?spec.defaultValue===1:spec.defaultValue;
 if(text!==name){
  const args=text.slice(name.length+1);
  if(/['"\\[\];]/.test(args))fail(`Quoted or escaped ${name} options are not implemented`);
  const pairs=scanTrimOptions(args,table.map(spec=>spec.name),{noName:rest=>new AudioFilterError(`No option name near '${rest}' in ${name}`)});
  for(const {name:key,value}of pairs){
   if(key==='enable')fail(`${name} timeline enable is not implemented`);
   if(genericOptions.includes(key))fail(`${name} option ${key} is not implemented`);
   const spec=table.find(option=>option.name===key||option.alias===key)??fail(`Unsupported ${name} option: ${key}`);
   const type=spec.type;
   values[spec.field]=type.kind==='double'?parseDouble(name,spec,type,value):type.kind==='int'?parseInt32(name,spec,type,value):type.kind==='bool'?parseBool(name,spec,value):value;
  }
 }
 if(values.transform!==0)fail(`${name} transform types other than di are not implemented`);
 if(values.precision!==-1)fail(`${name} precision other than auto is not implemented`);
 if((values.blocksize??0)!==0)fail(`${name} blocksize is not implemented`);
 biquadsChannelSelection(values.channels as string);
 const number=(field:string,fallback:number)=>values[field]===undefined?fallback:values[field] as number;
 return Object.freeze({name,frequency:number('frequency',0),widthType:number('widthType',0) as BiquadsWidthType,width:number('width',0),gain:number('gain',0),poles:number('poles',0),
  csg:values.csg===true,order:number('order',0),mix:values.mix as number,channels:values.channels as string,normalize:values.normalize===true,
  oa:Object.freeze([number('a0',1),number('a1',0),number('a2',0)] as const),ob:Object.freeze([number('b0',0),number('b1',0),number('b2',0)] as const)});
}
/** Normalised coefficients: a[0] is a0/a0 (1 unless a0 is not finite), the kernel reads -a[1], -a[2] and b. */
export interface BiquadsCoefficients {readonly bypass:boolean;readonly a:readonly [number,number,number];readonly b:readonly [number,number,number]}
const TWO_PI=2*Math.PI,PI_4=Math.PI/4,LOG2_10=3.321928094887362,HALF_LN2=Math.LN2/2;
/**
 * config_filter(outlink, reset=1) as the pinned darwin-arm64 object code computes it: binary64 throughout, the same
 * operation order, and the multiply-adds that clang fused into fmadd/fmsub/fnmadd at -O3 (each a single rounding).
 * libm results come from `libm`, so callers can evaluate every result the native libm may return.
 */
export function biquadsCoefficients(step:BiquadsStep,sampleRate:number,libm:LibmCalls):BiquadsCoefficients{
 const fma=fusedMultiplyAddDouble,type=step.name;
 const gainValue=step.gain*((type==='tiltshelf'?1:0)+1);
 const w0=(step.frequency*TWO_PI)/sampleRate,half=w0*0.5;
 if(type!=='biquad'&&(w0>Math.PI||!(w0>0)||!(step.width>0)))return {bypass:true,a:[1,0,0],b:[1,0,0]};
 let A:number|undefined;const gainA=()=>A??=libm.exp2((gainValue/40)*LOG2_10);
 const sin=()=>libm.sin(w0),cos=()=>libm.cos(w0);
 const alpha=():number=>{
  const s=step,f=s.frequency;
  switch(s.widthType){
   case 0:return 0;
   case 1:return sin()/((f+f)/s.width);
   case 2:{const v=sin();return v*libm.sinh(((s.width*HALF_LN2)*w0)/v);}
   case 3:return sin()/(s.width+s.width);
   case 4:{const v=sin()*0.5,a=gainA();return v*Math.sqrt(fma(a+1/a,1/s.width+(-1),2));}
   case 5:return sin()/((f+f)/(s.width*1000));
  }
 };
 const beta=()=>{const a=gainA();if(type==='bass'||type==='treble'){const m=a+(-1);return Math.sqrt(fma(-m,m,fma(a,a,1)));}const r=Math.sqrt(a);return r+r;};
 /** The 1-pole shelf: A at gain/20, ro from two sines, alpha1 = n - FFSIGN(n) sqrt(n^2 - 1) (fused), beta0/beta1 fused then halved. */
 const onePoleShelf=(high:boolean)=>{
  const a=libm.exp2((gainValue/20)*LOG2_10),s1=libm.sin(half+(-PI_4)),s2=high?libm.sin(half+PI_4):libm.sin((-PI_4)-half),ro=s1/s2;
  let alpha1=0;
  if(a!==1){const n=(a+1)/(a+(-1)),root=Math.sqrt(fma(n,n,-1));alpha1=fma(n>0?-1:1,root,n);}
  const p=a+1,m=1-a,beta0=fma(m,alpha1,p)*0.5,beta1=fma(p,alpha1,m)*0.5;
  const a0=fma(ro,alpha1,1),b0=fma(ro,beta1,beta0);
  return high?{a:[a0,ro+alpha1,0] as const,b:[b0,fma(ro,beta0,beta1),0] as const}:{a:[a0,(-ro)-alpha1,0] as const,b:[b0,-fma(ro,beta0,beta1),0] as const};
 };
 let a:readonly [number,number,number],b:readonly [number,number,number];
 switch(type){
  case 'biquad':a=step.oa;b=step.ob;break;
  case 'equalizer':{const al=alpha(),g=gainA(),t=al/g,a1=cos()*-2;a=[t+1,a1,1-t];b=[fma(al,g,1),a1,fma(-al,g,1)];break;}
  case 'bass':case 'lowshelf':case 'tiltshelf':case 'treble':case 'highshelf':{
   const high=type==='treble'||type==='highshelf';
   if(step.poles===1){({a,b}=onePoleShelf(high));break;}
   const g=gainA(),be=beta(),al=alpha(),p=g+1,m=g+(-1),c=cos(),ba=be;
   if(!high){const d1=fma(m,c,p),e1=fma(-m,c,p);a=[fma(ba,al,d1),fma(p,c,m)*-2,fma(-ba,al,d1)];b=[g*fma(ba,al,e1),(g+g)*fma(-p,c,m),g*fma(-ba,al,e1)];}
   else{const d1=fma(-m,c,p),e1=fma(m,c,p),d2=fma(-p,c,m);a=[fma(ba,al,d1),d2+d2,fma(-ba,al,d1)];b=[g*fma(ba,al,e1),(g*-2)*fma(p,c,m),g*fma(-ba,al,e1)];}
   break;
  }
  case 'bandpass':{const al=alpha(),a1=cos()*-2;a=[al+1,a1,1-al];if(step.csg){const s=sin();b=[s*0.5,0,s*-0.5];}else b=[al,0,-al];break;}
  case 'bandreject':{const al=alpha(),a1=cos()*-2;a=[al+1,a1,1-al];b=[1,a1,1];break;}
  case 'lowpass':
   if(step.poles===1){const e=libm.exp(-w0);a=[1,-e,0];b=[1-e,0,0];}
   else{const al=alpha(),c=cos(),t=1-c,h=t*0.5;a=[al+1,c*-2,1-al];b=[h,t,h];}
   break;
  case 'highpass':
   if(step.poles===1){const e=libm.exp(-w0),h=(e+1)*0.5;a=[1,-e,0];b=[h,-h,0];}
   else{const al=alpha(),c=cos(),t=c+1,h=t*0.5;a=[al+1,c*-2,1-al];b=[h,-t,h];}
   break;
  case 'allpass':
   if(step.order===1){const k=libm.tan(half),a1=(k+(-1))/(k+1);a=[1,a1,0];b=[a1,1,0];}
   else{const al=alpha(),a1=cos()*-2;a=[al+1,a1,1-al];b=[1-al,a1,al+1];}
   break;
 }
 const a0=a[0],na:[number,number,number]=[a0/a0,a[1]/a0,a[2]/a0];let nb:[number,number,number]=[b[0]/a0,b[1]/a0,b[2]/a0];
 if(step.normalize){const sum=(nb[0]+nb[1])+nb[2];if(Math.abs(sum)>1e-6){const factor=((na[0]+na[1])+na[2])/sum;nb=[nb[0]*factor,nb[1]*factor,nb[2]*factor];}}
 if(type==='tiltshelf'){const g=gainA();nb=[nb[0]/g,nb[1]/g,nb[2]/g];}
 return {bypass:false,a:na,b:nb};
}
export type BiquadsPrecision='float'|'double';
/** s16p and fltp filter in float (a_float/b_float), s32p and dblp in double. */
export const biquadsPrecision=(format:AudioSampleFormat):BiquadsPrecision=>{
 switch(format){case 's16p':case 'fltp':return 'float';case 's32p':case 'dblp':return 'double';default:return fail(`biquad filters cannot run in ${format}`);}
};
/** Kernel coefficients: -a[1], -a[2], b[0..2], wet and dry in the working precision. */
export interface BiquadsKernel {readonly bypass:boolean;readonly a1:number;readonly a2:number;readonly b0:number;readonly b1:number;readonly b2:number;readonly wet:number;readonly dry:number}
/**
 * The coefficients native uses at this rate and precision, or a refusal when they depend on how the platform libm
 * rounds: every native libm result within the measured error bound is evaluated, and all must agree after the
 * conversion to the working precision (float32 for s16p/fltp, binary64 for s32p/dblp).
 */
export function biquadsKernel(step:BiquadsStep,sampleRate:number,precision:BiquadsPrecision):BiquadsKernel{
 if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)fail(`${step.name} requires a valid sample rate`);
 let outcomes:BiquadsCoefficients[];
 try{outcomes=everyLibmOutcome(libm=>biquadsCoefficients(step,sampleRate,libm));}
 catch(error){if(error instanceof RangeError)return fail(`${step.name} coefficients at ${sampleRate} Hz leave the range the libm model covers (${error.message})`);throw error;}
 const round=precision==='float'?Math.fround:(value:number)=>value;
 const kernels=outcomes.map(({bypass,a,b}):BiquadsKernel=>{
  const wet=round(step.mix);
  // ftype a1 = -a[1] (fneg, so a zero coefficient becomes -0); dry = 1. - wet in the working precision.
  return {bypass,a1:-round(a[1]),a2:-round(a[2]),b0:round(b[0]),b1:round(b[1]),b2:round(b[2]),wet,dry:round(1-wet)};
 });
 const first=kernels[0]!,same=(x:BiquadsKernel)=>x.bypass===first.bypass&&(['a1','a2','b0','b1','b2'] as const).every(key=>Object.is(x[key],first[key]));
 if(!kernels.every(same))fail(`${step.name} coefficients at ${sampleRate} Hz in ${precision} precision depend on the rounding of the platform libm, which is not reproduced`);
 if(!first.bypass&&![first.a1,first.a2,first.b0,first.b1,first.b2].every(Number.isFinite))fail(`${step.name} coefficients are not finite (a0 = 0 or overflow), which is not implemented`);
 return first;
}
/** Per-channel direct form I state [i1, i2, o1, o2] (fcache), carried across frames from zero; snapshot()/restore() checkpoint it. */
export class BiquadsEngine {
 readonly #kernel:BiquadsKernel;readonly #precision:BiquadsPrecision;readonly #format:AudioSampleFormat;readonly #selected:readonly boolean[];readonly #state:Float64Array;
 constructor(kernel:BiquadsKernel,format:AudioSampleFormat,selected:readonly boolean[]){
  this.#kernel=kernel;this.#format=format;this.#precision=biquadsPrecision(format);this.#selected=Object.freeze([...selected]);this.#state=new Float64Array(selected.length*4);
 }
 get channels():number{return this.#selected.length;}
 snapshot():Float64Array{return Float64Array.from(this.#state);}
 restore(state:ArrayLike<number>):void{if(state.length!==this.#state.length)fail('Invalid biquad filter state');this.#state.set(Array.from(state));}
 /** Filters planar planes in place in the working format (biquad_<fmt> with disabled = 0). */
 process(planes:readonly Uint8Array[],count:number,signal?:AbortSignal):void{
  const k=this.#kernel;if(k.bypass)return;
  if(planes.length!==this.#selected.length)fail('Invalid biquad filter planes');
  for(let channel=0;channel<planes.length;channel++){
   signal?.throwIfAborted();
   if(!this.#selected[channel])continue;
   const plane=planes[channel]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength);
   this.#run(view,count,channel*4);
  }
 }
 #run(view:DataView,len:number,at:number):void{
  const k=this.#kernel,state=this.#state,float=this.#precision==='float',fma=float?fusedMultiplyAddFloat:fusedMultiplyAddDouble,mul=float?(x:number,y:number)=>Math.fround(x*y):(x:number,y:number)=>x*y;
  const {a1,a2,b0,b1,b2,wet,dry}=k;
  let read:(index:number)=>number,write:(index:number,value:number)=>void;
  switch(this.#format){
   case 's16p':read=index=>view.getInt16(index*2,true);write=(index,out)=>view.setInt16(index*2,out<-32768?-32768:out>32767?32767:Math.trunc(out),true);break;
   case 's32p':read=index=>view.getInt32(index*4,true);write=(index,out)=>view.setInt32(index*4,out<-2147483648?-2147483648:out>2147483647?2147483647:Math.trunc(out),true);break;
   case 'fltp':read=index=>view.getFloat32(index*4,true);write=(index,out)=>view.setFloat32(index*4,out,true);break;
   default:read=index=>view.getFloat64(index*8,true);write=(index,out)=>view.setFloat64(index*8,out,true);
  }
  let i1=state[at]!,i2=state[at+1]!,o1=state[at+2]!,o2=state[at+3]!,i=0;
  // Pairs: o2 = i2*b2 + i1*b1 + in*b0 + o2*a2 + o1*a1 as mul(b1,i1) then four fused steps; out = o2*wet + in*dry fused.
  for(;i+1<len;i+=2){
   const x0=read(i);
   o2=fma(o1,a1,fma(o2,a2,fma(x0,b0,fma(i2,b2,mul(b1,i1)))));i2=x0;write(i,fma(o2,wet,mul(dry,x0)));
   const x1=read(i+1);
   o1=fma(o2,a1,fma(o1,a2,fma(x1,b0,fma(i1,b2,mul(b1,i2)))));i1=x1;write(i+1,fma(o1,wet,mul(dry,x1)));
  }
  if(i<len){
   const x=read(i),o0=fma(o2,a2,fma(o1,a1,fma(i2,b2,fma(x,b0,mul(b1,i1)))));
   i2=i1;i1=x;o2=o1;o1=o0;write(i,fma(o0,wet,mul(dry,x)));
  }
  state[at]=i1;state[at+1]=i2;state[at+2]=o1;state[at+3]=o2;
 }
}
/** Native-order mask of the input layout name the chain reports, or null when it names no native layout. */
function inputMask(channels:number,layout:string):bigint|null{
 if(layout==='mono'||layout==='stereo'||layout==='unspecified'){const fallback=defaultChannelLayout(channels);return fallback&&(layout==='unspecified'||fallback.name===layout)?fallback.mask:null;}
 const named=channelLayoutMask(layout);if(named!==null)return named;
 const described=/^(\d+) channels \(([A-Za-z0-9+]+)\)$/.exec(layout);
 if(described){const ids=described[2]!.split('+').map(channelIdFromName);if(ids.length===Number(described[1])&&ids.every(id=>id!==null))return ids.reduce((mask,id)=>mask|1n<<BigInt(id!),0n);}
 return null;
}
/** filter_channel's per-channel test: the input channel at each index is filtered when the channels selection holds it. */
export function biquadsSelectedChannels(step:BiquadsStep,channels:number,layout:string):boolean[]{
 const selection=biquadsChannelSelection(step.channels),mask=inputMask(channels,layout);
 if(mask===null)fail(`${step.name} requires a native channel layout, got '${layout}'`);
 const ids=Array.from({length:64},(_,id)=>id).filter(id=>(mask!>>BigInt(id))&1n);
 if(ids.length!==channels)fail(`${step.name} channel layout '${layout}' does not have ${channels} channels`);
 return ids.map(id=>selection===null||selection.has(id));
}
/** Filters each frame in its negotiated planar format (one owned output frame per input frame); state carries across frames. */
async function* filterBiquads(step:BiquadsStep,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData>{
 let engine:BiquadsEngine|null=null,format:{readonly sampleRate:number;readonly channels:number;readonly channelLayout:string;readonly sampleFormat:AudioSampleFormat}|null=null;
 for await(const frame of frames){
  options.signal?.throwIfAborted();
  const target=negotiated(frame.sampleFormat as AudioSampleFormat);
  if(!format){
   engine=new BiquadsEngine(biquadsKernel(step,frame.sampleRate,biquadsPrecision(target)),target,biquadsSelectedChannels(step,frame.channels,frame.channelLayout));
   format={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout,sampleFormat:target};
  }else if(frame.sampleRate!==format.sampleRate||frame.channels!==format.channels||frame.channelLayout!==format.channelLayout||target!==format.sampleFormat)fail(`${step.name} requires a stable input format`);
  const output=convertAudioFrame(frame,target,options);
  engine!.process(output.planes,output.samples,options.signal);
  yield output;
 }
}
function biquadsDescriptor<N extends BiquadsFilter>(name:N,examples:readonly string[]):AudioFilterDescriptor<BiquadsStep&{readonly name:N}>{
 return defineAudioFilter<BiquadsStep&{readonly name:N}>({
  name,examples,
  parse:text=>parseStep(name,text) as BiquadsStep&{readonly name:N},
  capabilities:()=>({generatesOutput:false,reframes:false,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  // query_formats with precision=auto: auto_sample_fmts.
  formats:()=>['s16p','s32p','fltp','dblp'],
  constraint:step=>format=>{biquadsSelectedChannels(step,format.channels,format.channelLayout);if(!Number.isSafeInteger(format.sampleRate)||format.sampleRate<1)fail(`${step.name} requires a valid sample rate`);},
  stream:(step,frames,options,_configured,negotiated)=>filterBiquads(step,frames,options,negotiated),
  // One output frame per input frame, plus the 4-double cache per channel. With the working format known, refuse coefficients that depend on libm rounding before output opens.
  reserve(step,{sampleRate,channels,workingFormat}){
   if(workingFormat!==undefined)biquadsKernel(step,sampleRate,biquadsPrecision(workingFormat));
   return {...frameReservation,stateBytes:BigInt(channels)*32n};
  }
 });
}
export const biquad=biquadsDescriptor('biquad',['biquad=b0=0.2:b1=0.3:b2=0.2:a1=-0.5:a2=0.2','biquad=1:-0.9:0.2:0.5:0.25:0.1:mix=0.5']);
export const equalizer=biquadsDescriptor('equalizer',['equalizer=f=1000:t=q:w=1:g=6','equalizer=500:o:2:-3']);
export const bass=biquadsDescriptor('bass',['bass','bass=g=6:f=150','bass=p=1:g=-4']);
export const treble=biquadsDescriptor('treble',['treble','treble=g=4:f=4000:t=s:w=0.7']);
export const bandpass=biquadsDescriptor('bandpass',['bandpass','bandpass=f=1000:csg=1:w=200:t=h']);
export const bandreject=biquadsDescriptor('bandreject',['bandreject','bandreject=f=2000:t=o:w=1']);
export const allpass=biquadsDescriptor('allpass',['allpass','allpass=f=1000:o=1']);
export const highpass=biquadsDescriptor('highpass',['highpass','highpass=f=200','highpass=f=300:p=1']);
export const lowpass=biquadsDescriptor('lowpass',['lowpass','lowpass=f=1000:w=0.5','lowpass=f=1200:p=1:m=0.7']);
export const lowshelf=biquadsDescriptor('lowshelf',['lowshelf','lowshelf=g=5:f=200']);
export const highshelf=biquadsDescriptor('highshelf',['highshelf','highshelf=g=-5:f=5000:p=1']);
export const tiltshelf=biquadsDescriptor('tiltshelf',['tiltshelf','tiltshelf=g=3:f=1500']);
