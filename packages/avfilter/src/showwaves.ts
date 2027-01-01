// SPDX-License-Identifier: LGPL-2.1-or-later
// showwaves and showwavespic (audio in, video out), ported from pinned FFmpeg 9.0.2 libavfilter/avf_showwaves.c
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8; Copyright (c) 2012 Stefano Sabatini): the AVOption tables, query_formats,
// the get_*_h amplitude mappings, the draw_sample_* kernels, config_output, activate's sample-count rationals,
// showwaves_filter_frame's history ring and push_single_pic's column averaging. The rational arithmetic follows
// libavutil/rational.c (av_reduce through reduceBoundedRational) and av_rescale_rnd. See ../NOTICE-SHOWWAVES.
import {AV_ROUND_NEAR_INF,reduceBoundedRational,rescaleQRounding,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {darwinLog10} from './audio/darwin-libm.js';
import {darwinCbrtInteger} from './showwaves-cbrt.js';
import {parseVideoSourceOptions,VideoSourceError} from './video-source/options.js';
import type {VideoSourceOption,VideoSourceRational} from './video-source/options.js';
import {parseAvColor} from './video-ops/colorkey.js';

export type ShowWavesName='showwaves'|'showwavespic';
export const showWavesFilterNames:readonly ShowWavesName[]=Object.freeze(['showwaves','showwavespic']);
export const isShowWavesFilter=(name:string):name is ShowWavesName=>name==='showwaves'||name==='showwavespic';
/** enum ShowWavesMode, ShowWavesScale, ShowWavesDrawMode and ShowWavesFilterMode, by constant name. */
export const showWavesModes=Object.freeze(['point','line','p2p','cline'] as const);
export const showWavesScales=Object.freeze(['lin','log','sqrt','cbrt'] as const);
export const showWavesDrawModes=Object.freeze(['scale','full'] as const);
export const showWavesFilterModes=Object.freeze(['average','peak'] as const);
/** query_formats: the output pixel formats in list order (AV_PIX_FMT_RGBA, AV_PIX_FMT_GRAY8); the input is s16 only. */
export const showWavesPixelFormats=Object.freeze(['rgba','gray'] as const);
export type ShowWavesPixelFormat=typeof showWavesPixelFormats[number];
export interface ShowWavesDefinition {
 readonly name:ShowWavesName;readonly width:number;readonly height:number;
 /** MODE_*; showwavespic's init forces MODE_CENTERED_LINE. */
 readonly mode:number;
 /** The n option as written (0/1 by default: derived from the rate in config_output). showwavespic has none (1/1). */
 readonly n:VideoSourceRational;
 readonly rate:VideoSourceRational;readonly splitChannels:boolean;readonly colors:string;
 readonly scale:number;readonly draw:number;readonly filter:number;
}
const INT_MAX=2147483647;
const sizeOptions:readonly VideoSourceOption[]=[
 {name:'size',field:'size',type:{kind:'image_size',defaultValue:[600,240]}},
 {name:'s',field:'size',type:{kind:'image_size',defaultValue:[600,240]}}
];
const colorsOption:VideoSourceOption={name:'colors',field:'colors',type:{kind:'string',defaultValue:'red|green|blue|yellow|orange|lime|pink|magenta|brown'}};
const scaleOption:VideoSourceOption={name:'scale',field:'scale',type:{kind:'int',min:0,max:3,defaultValue:0,constants:showWavesScales.map((name,value)=>[name,value] as const)}};
const drawOption:VideoSourceOption={name:'draw',field:'draw',type:{kind:'int',min:0,max:1,defaultValue:0,constants:showWavesDrawModes.map((name,value)=>[name,value] as const)}};
const splitOption:VideoSourceOption={name:'split_channels',field:'split',type:{kind:'bool',min:0,max:1,defaultValue:0}};
/** showwaves_options in AVOption order. */
const showwavesOptions:readonly VideoSourceOption[]=Object.freeze([
 ...sizeOptions,
 {name:'mode',field:'mode',type:{kind:'int',min:0,max:3,defaultValue:0,constants:showWavesModes.map((name,value)=>[name,value] as const)}},
 // {.i64 = 0} on an AV_OPT_TYPE_RATIONAL reads as the double 0.0: the default is 0/1.
 {name:'n',field:'n',type:{kind:'rational',min:0,max:INT_MAX,defaultValue:{num:0,den:1}}},
 {name:'rate',field:'rate',type:{kind:'video_rate',defaultValue:{num:25,den:1}}},
 {name:'r',field:'rate',type:{kind:'video_rate',defaultValue:{num:25,den:1}}},
 splitOption,colorsOption,scaleOption,drawOption
]);
/** showwavespic_options in AVOption order. */
const showwavespicOptions:readonly VideoSourceOption[]=Object.freeze([
 ...sizeOptions,splitOption,colorsOption,scaleOption,drawOption,
 {name:'filter',field:'filter',type:{kind:'int',min:0,max:1,defaultValue:0,constants:showWavesFilterModes.map((name,value)=>[name,value] as const)}}
]);
/** Parses showwaves/showwavespic options like ff_filter_opt_parse (shorthand order, last value wins); errors carry Native's status. */
export function parseShowWaves(name:ShowWavesName,args:string|null,numericProfile:ExpressionNumericProfile='darwin-arm64'):ShowWavesDefinition {
 if(!isShowWavesFilter(name))throw new VideoSourceError('unsupported',`Unknown audio visualization filter ${String(name)}`);
 const values=parseVideoSourceOptions(name,name==='showwaves'?showwavesOptions:showwavespicOptions,args,numericProfile);
 const [width,height]=values.size as readonly [number,number];
 const pic=name==='showwavespic';
 return Object.freeze({
  name,width,height,
  mode:pic?3:values.mode as number,
  n:pic?Object.freeze({num:1,den:1}):values.n as VideoSourceRational,
  rate:pic?Object.freeze({num:1,den:1}):values.rate as VideoSourceRational,
  splitChannels:values.split===1,colors:values.colors as string,
  scale:values.scale as number,draw:values.draw as number,filter:pic?values.filter as number:0
 });
}
/** The input link the filter configures against (inlink->ch_layout.nb_channels and sample_rate). */
export interface ShowWavesInput {readonly channels:number;readonly sampleRate:number}
export interface ShowWavesConfiguration {
 readonly definition:ShowWavesDefinition;readonly channels:number;readonly sampleRate:number;
 readonly pixelFormat:ShowWavesPixelFormat;readonly width:number;readonly height:number;
 /** showwaves->n after config_output. */
 readonly n:Rational;
 /** l->frame_rate; the output time base is its inverse. */
 readonly frameRate:Rational;readonly timeBase:Rational;
 readonly historySamples:number;readonly pixelStep:number;readonly channelHeight:number;
 /** showwaves->fg: four bytes per channel (only byte 0 is used in gray). */
 readonly foreground:Uint8Array;
 /** Bytes of one output picture (w * h * pixstep, rows back to back). */
 readonly frameBytes:number;
}
const bits=new DataView(new ArrayBuffer(8));
const hexDouble=(hex:string)=>{bits.setBigUint64(0,BigInt('0x'+hex));return bits.getFloat64(0);};
/** log10(1 + INT16_MAX) and sqrt(INT16_MAX) as the reference object folds them (0x40120fd21b95825f, 0x4066a087c5d584f3). */
const LOG10_32768=hexDouble('40120fd21b95825f'),SQRT_32767=hexDouble('4066a087c5d584f3');
/** av_make_q/av_mul_q/av_add_q/av_sub_q over av_reduce(..., INT_MAX). */
const q=(num:bigint,den:bigint):Rational=>{const r=reduceBoundedRational(num,den);return {num:r.num,den:r.den};};
const mulQ=(b:Rational,c:Rational)=>q(b.num*c.num,b.den*c.den);
const addQ=(b:Rational,c:Rational)=>q(b.num*c.den+c.num*b.den,b.den*c.den);
const refuse=(message:string):never=>{throw new VideoSourceError('unsupported',message);};
const invalid=(message:string):never=>{throw new VideoSourceError('invalid',message);};
/**
 * av_parse_color on one channel's colour token with its partial writes: alpha is reset to 255 first, a failing colour part
 * leaves the previous RGB, and a failing alpha suffix keeps the parsed RGB (config_output ignores the return value).
 */
function parseChannelColor(fg:Uint8Array,token:string):void {
 const hexOffset=token[0]==='#'?1:token.startsWith('0x')?2:0,body=token.slice(hexOffset).slice(0,127),at=body.indexOf('@');
 const name=(at<0?body:body.slice(0,at)).toLowerCase();
 if(name==='random'||name==='bikeshed')refuse(`showwaves random colors are not implemented: Native draws them from a random seed`);
 fg[3]=255;
 try{const rgba=parseAvColor(token);fg.set(rgba);return;}catch{/* partial writes below */}
 if(at<0)return;
 // The colour part was written before the alpha tail failed: RGB, plus rgba_color[3] for 0xRRGGBBAA (parseutils.c writes the
 // hex alpha byte before it checks the tail); names and 6-digit hex leave the 255 written above, which parseAvColor also returns.
 try{fg.set(parseAvColor(token.slice(0,hexOffset+at)));}catch{/* colour part failed: only rgba_color[3]=255 was written */}
}
/**
 * config_output for one input link and negotiated pixel format. Native failures (history_nb_samples <= 0) are EINVAL; inputs
 * whose upstream arithmetic overflows int or whose drawing would leave the picture are refused.
 */
export function configureShowWaves(definition:ShowWavesDefinition,input:ShowWavesInput,pixelFormat:ShowWavesPixelFormat):ShowWavesConfiguration {
 const {channels,sampleRate}=input;
 if(!Number.isSafeInteger(channels)||channels<1||channels>64)refuse('showwaves inputs need 1 to 64 channels');
 if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>INT_MAX)refuse('Invalid showwaves input sample rate');
 if(pixelFormat!=='rgba'&&pixelFormat!=='gray')refuse(`showwaves output pixel format ${String(pixelFormat)} is not offered by query_formats`);
 const {width:w,height:h}=definition,pic=definition.name==='showwavespic';
 let n:Rational,frameRate:Rational;
 const userN={num:BigInt(definition.n.num),den:BigInt(definition.n.den)},rate={num:BigInt(definition.rate.num),den:BigInt(definition.rate.den)};
 if(pic){n={num:1n,den:1n};frameRate={num:1n,den:1n};}
 else if(!userN.num||!userN.den){n=mulQ({num:BigInt(sampleRate),den:BigInt(w)},{num:rate.den,den:rate.num});frameRate=rate;}
 else{n=userN;frameRate=mulQ({num:BigInt(sampleRate),den:BigInt(w)},{num:userN.den,den:userN.num});}
 if(frameRate.num<=0n||frameRate.den<=0n)refuse('showwaves parameters whose frame rate reduces to zero or infinity are not implemented');
 if(n.num<=0n||n.den<=0n)refuse('showwaves parameters whose n reduces to zero are not implemented');
 // history_nb_samples = av_rescale(w * nb_channels * 2, n.num, n.den) in int.
 const span=w*channels*2;
 if(span>INT_MAX)refuse('showwaves sizes whose w * channels * 2 overflows int are not implemented');
 const history=rescaleRounding(BigInt(span),n.num,n.den,AV_ROUND_NEAR_INF);
 if(history<=0n)invalid(`Failed to configure output pad on Parsed_${definition.name}_0: history_nb_samples is ${history}`);
 if(history>BigInt(INT_MAX))refuse('showwaves history buffers beyond INT_MAX samples are not implemented');
 // x = (n.den * 255) / ((split_channels ? 1 : nb_channels) * n.num), all int, stored in a uint8_t.
 const divisor=BigInt(definition.splitChannels?1:channels)*n.num;
 if(n.den*255n>BigInt(INT_MAX)||divisor>BigInt(INT_MAX))refuse('showwaves n terms whose colour scale overflows int are not implemented');
 // activate asks for round(q + w*n) samples; below one sample per frame it would ask for none.
 if(!pic&&BigInt(w)*n.num<n.den)refuse('showwaves parameters with fewer than one sample per frame (w * n < 1) are not implemented');
 const channelHeight=definition.splitChannels?Math.trunc(h/channels):h;
 if(channelHeight<1)refuse('showwaves pictures with less than one row per channel are not implemented (Native draws outside the picture)');
 if(channelHeight>16383)refuse('showwaves channel heights above 16383 rows are not implemented (Native cline drawing leaves the picture)');
 const pixelStep=pixelFormat==='rgba'?4:1,frameBytes=w*h*pixelStep;
 if(!Number.isSafeInteger(frameBytes)||frameBytes>INT_MAX)refuse('showwaves pictures beyond INT_MAX bytes are not implemented');
 const x=definition.draw===0?Number((n.den*255n)/divisor)&255:255;
 const foreground=new Uint8Array(4*channels);
 if(pixelFormat==='rgba'){
  const fg=new Uint8Array([255,255,255,255]),tokens=definition.colors.split(/[ |]/).filter(token=>token.length>0);
  for(let ch=0;ch<channels;ch++){
   const token=tokens[ch];
   if(token!==undefined)parseChannelColor(fg,token);
   for(let k=0;k<4;k++)foreground[4*ch+k]=Math.trunc(fg[k]!*x/255);
  }
 }else for(let ch=0;ch<channels;ch++)foreground[4*ch]=x;
 return Object.freeze({definition,channels,sampleRate,pixelFormat,width:w,height:h,n:Object.freeze(n),frameRate:Object.freeze(frameRate),timeBase:Object.freeze({num:frameRate.den,den:frameRate.num}),historySamples:Number(history),pixelStep,channelHeight,foreground,frameBytes});
}
/** av_rescale(a, b, INT16_MAX) with AV_ROUND_NEAR_INF for |a| <= 32768 and b <= 16383 (exact in doubles). */
const rescale16=(a:number,b:number)=>a<0?-Math.floor((-a*b+16383)/32767):Math.floor((a*b+16383)/32767);
/** The get_*_h amplitude mapping the configuration selects: int16 sample to a row (or a centred line height). */
export function showWavesHeight(scale:number,centered:boolean):(sample:number,height:number)=>number {
 // FFSIGN(sample) is 1 above zero and -1 otherwise; the object code folds "height/2 - FFSIGN * X" into fmadd(-FFSIGN, X, height/2),
 // whose product is exact, so one IEEE add (and fcvtzs truncation) reproduces it.
 const half=(height:number)=>Math.trunc(height/2),sign=(sample:number)=>sample>0?-1:1;
 switch(scale){
  case 0:return centered?(sample,height)=>rescale16(Math.abs(sample),height):(sample,height)=>half(height)-rescale16(sample,half(height));
  case 1:return centered
   ?(sample,height)=>Math.trunc(darwinLog10(1+Math.abs(sample))*height/LOG10_32768)
   :(sample,height)=>{const hh=half(height);return Math.trunc(hh+sign(sample)*(darwinLog10(1+Math.abs(sample))*hh/LOG10_32768));};
  case 2:return centered
   ?(sample,height)=>Math.trunc(Math.sqrt(Math.abs(sample))*height/SQRT_32767)
   :(sample,height)=>{const hh=half(height);return Math.trunc(hh+sign(sample)*(Math.sqrt(Math.abs(sample))*hh/SQRT_32767));};
  case 3:{
   // cbrt(INT16_MAX) is a run-time libm call in the reference object.
   const top=darwinCbrtInteger(32767);
   return centered
    ?(sample,height)=>Math.trunc(darwinCbrtInteger(Math.abs(sample))*height/top)
    :(sample,height)=>{const hh=half(height);return Math.trunc(hh+sign(sample)*(darwinCbrtInteger(Math.abs(sample))*hh/top));};
  }
  default:throw new VideoSourceError('unsupported','Unknown showwaves scale');
 }
}
/** av_clip(a, amin, amax) as av_clip_c (amin <= amax here). */
const clip=(a:number,lo:number,hi:number)=>a<lo?lo:a>hi?hi:a;
type Draw=(buf:Uint8Array,at:number,height:number,linesize:number,prev:Int16Array,channel:number,color:Uint8Array,colorAt:number,h:number)=>void;
function add(buf:Uint8Array,at:number,color:Uint8Array,colorAt:number,step:number){for(let k=0;k<step;k++)buf[at+k]=buf[at+k]!+color[colorAt+k]!;}
function put(buf:Uint8Array,at:number,color:Uint8Array,colorAt:number){buf[at]=color[colorAt]!;buf[at+1]=color[colorAt+1]!;buf[at+2]=color[colorAt+2]!;buf[at+3]=color[colorAt+3]!;}
/** The draw_sample_* kernel config_output selects: (mode, draw mode) for rgba, mode alone for gray (always additive). */
export function showWavesDrawer(mode:number,full:boolean,pixelFormat:ShowWavesPixelFormat):Draw {
 const step=pixelFormat==='rgba'?4:1,write=pixelFormat==='rgba'&&full
  ?(buf:Uint8Array,at:number,color:Uint8Array,colorAt:number)=>put(buf,at,color,colorAt)
  :(buf:Uint8Array,at:number,color:Uint8Array,colorAt:number)=>add(buf,at,color,colorAt,step);
 switch(mode){
  case 0:return (buf,at,height,linesize,_prev,_channel,color,colorAt,h)=>{if(h>=0&&h<height)write(buf,at+h*linesize,color,colorAt);};
  case 1:return (buf,at,height,linesize,_prev,_channel,color,colorAt,h)=>{
   let start=Math.trunc(height/2),end=clip(h,0,height-1);
   if(start>end){const swap=start;start=end;end=swap;}
   for(let k=start;k<end;k++)write(buf,at+k*linesize,color,colorAt);
  };
  case 2:return (buf,at,height,linesize,prev,channel,color,colorAt,h)=>{
   if(h>=0&&h<height){
    write(buf,at+h*linesize,color,colorAt);
    const previous=prev[channel]!;
    if(previous&&h!==previous){
     let start=previous,end=clip(h,0,height-1);
     if(start>end){const swap=start;start=end;end=swap;}
     for(let k=start+1;k<end;k++)write(buf,at+k*linesize,color,colorAt);
    }
   }
   prev[channel]=h;
  };
  case 3:return (buf,at,height,linesize,_prev,_channel,color,colorAt,h)=>{
   const start=Math.trunc((height-h)/2),end=start+h;
   for(let k=start;k<end;k++)write(buf,at+k*linesize,color,colorAt);
  };
  default:throw new VideoSourceError('unsupported','Unknown showwaves mode');
 }
}
/** One output picture: tight rows of w * pixstep bytes, pts in the configuration's time base, duration 1. */
export interface ShowWavesFrame {readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint}
export interface ShowWavesLimits {readonly maxFrameBytes:number;readonly maxResidentBytes:number;readonly signal?:AbortSignal}
const checkLimits=(configuration:ShowWavesConfiguration,limits:ShowWavesLimits,resident:number)=>{
 if(configuration.frameBytes>limits.maxFrameBytes)throw new VideoSourceError('unsupported',`showwaves pictures of ${configuration.width}x${configuration.height} exceed the frame budget`);
 if(resident>limits.maxResidentBytes)throw new VideoSourceError('unsupported','showwaves state exceeds the resident budget');
};
/** Resident bytes of a streaming showwaves instance: the history ring, one picture and one input chunk of the largest size. */
export function showWavesResidentBytes(configuration:ShowWavesConfiguration):number {
 const chunk=Number(BigInt(configuration.width)*configuration.n.num/configuration.n.den)+2;
 return configuration.historySamples*2+configuration.frameBytes+chunk*configuration.channels*2*2+4096;
}
/**
 * The streaming showwaves filter: push interleaved s16 samples (any chunking: activate regroups them with
 * ff_inlink_consume_samples) and end the input; each consumed chunk yields one picture.
 */
export interface ShowWavesStream {push(samples:Int16Array):readonly ShowWavesFrame[];finish():readonly ShowWavesFrame[]}
export function createShowWaves(configuration:ShowWavesConfiguration,limits:ShowWavesLimits,firstPts=0n):ShowWavesStream {
 if(configuration.definition.name!=='showwaves')throw new VideoSourceError('unsupported','createShowWaves takes a showwaves configuration');
 checkLimits(configuration,limits,showWavesResidentBytes(configuration));
 const {channels,width:w,pixelStep,channelHeight,foreground,historySamples,n,timeBase,sampleRate}=configuration;
 const linesize=w*pixelStep,getH=showWavesHeight(configuration.definition.scale,configuration.definition.mode===3);
 const draw=showWavesDrawer(configuration.definition.mode,configuration.definition.draw===1,configuration.pixelFormat);
 const history=new Int16Array(historySamples),bufIdy=new Int16Array(channels),inputBase={num:1n,den:BigInt(sampleRate)};
 // c counts additions of i_n = av_inv_q(n) since its last reset: c = count * n.den / n.num exactly while below 1 (its reduced
 // denominator divides n.num), and a sum reaching 1 stays >= 1 under av_reduce's approximation, so "c >= 1" is count*den >= num.
 const stepNum=Number(n.den),stepDen=Number(n.num);
 let historyIndex=0,count=0,pending:Int16Array[]=[],pendingOffset=0,queued=0,consumed=0n,ended=false;
 let qState:Rational={num:0n,den:1n};
 const perFrame=mulQ({num:BigInt(w),den:1n},n);
 const take=(samples:number):Int16Array=>{
  const out=new Int16Array(samples*channels);let filled=0;
  while(filled<out.length){
   const head=pending[0]!,available=head.length-pendingOffset,copy=Math.min(available,out.length-filled);
   out.set(head.subarray(pendingOffset,pendingOffset+copy),filled);filled+=copy;pendingOffset+=copy;
   if(pendingOffset===head.length){pending.shift();pendingOffset=0;}
  }
  queued-=samples;return out;
 };
 const filterFrame=(p:Int16Array,pts:bigint):ShowWavesFrame=>{
  limits.signal?.throwIfAborted();
  let idx=historyIndex;
  for(let k=0;k<p.length;k++){history[idx++]=p[k]!;if(idx>=historySamples)idx=0;}
  historyIndex=idx;
  const picture=new Uint8Array(configuration.frameBytes);
  let bufIdx=0,i=0;
  for(;i<historySamples;i++){
   for(let j=0;j<channels;j++){
    const at=bufIdx*pixelStep+(configuration.definition.splitChannels?j*channelHeight*linesize:0);
    const hValue=getH(history[idx++]!,channelHeight);
    if(idx>=historySamples)idx=0;
    draw(picture,at,channelHeight,linesize,bufIdy,j,foreground,j*4,hValue);
   }
   count++;
   if(count*stepNum>=stepDen){count=0;bufIdx++;}
   if(bufIdx===w)break;
  }
  bufIdy.fill(0);
  const outPts=rescaleQRounding(pts+BigInt(historySamples-i-1),inputBase,timeBase,AV_ROUND_NEAR_INF);
  return {data:picture,pts:outPts,duration:1n};
 };
 const activate=(eof:boolean):ShowWavesFrame[]=>{
  const frames:ShowWavesFrame[]=[];
  for(;;){
   const next=addQ(qState,perFrame),rounded=(next.num+next.den/2n)/next.den;
   if(next.num+next.den/2n>BigInt(INT_MAX))refuse('showwaves sample counts beyond INT_MAX are not implemented');
   const wanted=Number(rounded);
   if(wanted<1)refuse('showwaves activation asked for no samples');
   if(!(queued>=wanted||eof&&queued>0))break;
   const samples=Math.min(wanted,queued);
   qState=addQ(next,{num:-rounded,den:1n});
   const pts=firstPts+consumed;consumed+=BigInt(samples);
   frames.push(filterFrame(take(samples),pts));
  }
  return frames;
 };
 return {
  push(samples){
   if(ended)throw new VideoSourceError('unsupported','showwaves input already ended');
   if(!(samples instanceof Int16Array)||samples.length%channels)throw new VideoSourceError('unsupported','showwaves input must be whole interleaved s16 sample frames');
   if(!samples.length)return [];
   pending.push(samples.slice());queued+=samples.length/channels;
   if(queued*channels*2>limits.maxResidentBytes)throw new VideoSourceError('unsupported','showwaves queued input exceeds the resident budget');
   return activate(false);
  },
  finish(){if(ended)return [];ended=true;const frames=activate(true);pending=[];return frames;}
 };
}
/**
 * showwavespic over a known total sample count: push_single_pic's column sums (average or peak per channel, the last column
 * taking the remainder) drawn as samples arrive. Native queues every frame until EOF; the result is the same picture.
 * Returns null at the end when there were fewer samples than columns ("Too few samples": no frame) or none at all.
 */
export interface ShowWavesPicture {push(samples:Int16Array):void;finish():ShowWavesFrame|null}
export function createShowWavesPicture(configuration:ShowWavesConfiguration,totalSamples:bigint,limits:ShowWavesLimits):ShowWavesPicture {
 if(configuration.definition.name!=='showwavespic')throw new VideoSourceError('unsupported','createShowWavesPicture takes a showwavespic configuration');
 checkLimits(configuration,limits,configuration.frameBytes+configuration.channels*16+4096);
 const {channels,width:w,pixelStep,channelHeight,foreground}=configuration,linesize=w*pixelStep;
 const average=configuration.definition.filter===0,getH=showWavesHeight(configuration.definition.scale,true);
 const draw=showWavesDrawer(3,configuration.definition.draw===1,configuration.pixelFormat);
 // Column sums stay below 2^53 (every |sample| <= 32768) for fewer than 2^37 samples.
 if(typeof totalSamples!=='bigint'||totalSamples<0n||totalSamples>=1n<<37n)throw new VideoSourceError('unsupported','showwavespic inputs of 2^37 samples or more are not implemented');
 const total=Number(totalSamples),columnSamples=Math.floor(total/w),lastColumn=columnSamples+(total-columnSamples*w);
 const picture=new Uint8Array(configuration.frameBytes),sum=new Float64Array(channels),bufIdy=new Int16Array(channels);
 /** int64 division of non-negative integers below 2^53. */
 const divide=(a:number,b:number)=>{let r=Math.floor(a/b);if(r*b>a)r--;else if((r+1)*b<=a)r++;return r;};
 let col=0,counted=0,seen=0,ended=false;
 return {
  push(samples){
   if(ended)throw new VideoSourceError('unsupported','showwavespic input already ended');
   if(!(samples instanceof Int16Array)||samples.length%channels)throw new VideoSourceError('unsupported','showwavespic input must be whole interleaved s16 sample frames');
   limits.signal?.throwIfAborted();
   seen+=samples.length/channels;
   if(seen>total)throw new VideoSourceError('unsupported','showwavespic input exceeds its planned sample count');
   if(columnSamples===0)return;
   for(let i=0;i<samples.length;i+=channels){
    const max=col===w-1?lastColumn:columnSamples;
    for(let ch=0;ch<channels;ch++){const v=Math.abs(samples[i+ch]!);sum[ch]=average?sum[ch]!+v:Math.max(sum[ch]!,v);}
    counted++;
    if(counted===max){
     if(col>=w)throw new VideoSourceError('unsupported','showwavespic column overflow');
     for(let ch=0;ch<channels;ch++){
      // int16_t sample = sum / (average ? max_samples : 1): int64 division, then the int16 truncation.
      const sample=(average?divide(sum[ch]!,max):sum[ch]!)<<16>>16;
      const at=col*pixelStep+(configuration.definition.splitChannels?ch*channelHeight*linesize:0);
      draw(picture,at,channelHeight,linesize,bufIdy,ch,foreground,ch*4,getH(sample,channelHeight));
      sum[ch]=0;
     }
     col++;counted=0;
    }
   }
  },
  finish(){
   if(ended)throw new VideoSourceError('unsupported','showwavespic already finished');
   ended=true;
   if(seen!==total)throw new VideoSourceError('unsupported','showwavespic input differs from its planned sample count');
   if(total===0||columnSamples===0)return null;
   return {data:picture,pts:0n,duration:1n};
  }
 };
}
