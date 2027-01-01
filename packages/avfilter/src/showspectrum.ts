// SPDX-License-Identifier: LGPL-2.1-or-later
// showspectrum and showspectrumpic (audio in, yuv444p/yuvj444p/yuva444p video out), ported from pinned FFmpeg 9.0.2
// libavfilter/avf_showspectrum.c (946fcce07b6dcd0331c8cc609192aeff5e1924f8; Copyright (c) 2012-2013 Clément Bœsch,
// 2013 Rudolf Polzer, 2015 Paul B Mahol) and libavfilter/window_func.h: the AVOption tables, query_formats, config_output,
// run_channel_fft, the magnitude and phase calculations, get_scale, color_range, pick_color and its colour tables,
// plot_channel_lin/log, plot_spectrum_column with every slide mode and orientation, draw_legend with drawtext and the 8x8
// CGA font, activate's hop regrouping and frame emission, and showspectrumpic_request_frame. Floating point follows
// avf_showspectrum.o of the reference build (Apple clang, -ffp-contract=on: its fmadd/fnmsub contractions are kept), the
// host libm float functions (showspectrum-libm.ts) and the NEON split-radix FFT of libavutil/tx (NeonSplitRadix).
// See ../NOTICE-SHOWSPECTRUM.
import {formatFixed,rescaleQRounding,AV_ROUND_NEAR_INF,parseVideoFrameRate} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {CSplitRadix,fmaf,NeonSplitRadix,ptwoMap,splitRadixMap} from '@edge-ffmpeg/swresample';
import {darwinCos,darwinLog10,fma} from './audio/darwin-libm.js';
import {darwinAtan2f,darwinCbrtfUnit,darwinCosf,darwinExp2f,darwinExpf,darwinHypotf,darwinLog10f,darwinLog2f,darwinPowf,darwinSincosf,darwinSinf} from './showspectrum-libm.js';
import {cgaFont} from './showspectrum-font.js';
import {parseVideoSourceOptions,VideoSourceError} from './video-source/options.js';
import type {VideoSourceOption} from './video-source/options.js';

export type ShowSpectrumName='showspectrum'|'showspectrumpic';
export const showSpectrumFilterNames:readonly ShowSpectrumName[]=Object.freeze(['showspectrum','showspectrumpic']);
export const isShowSpectrumFilter=(name:string):name is ShowSpectrumName=>name==='showspectrum'||name==='showspectrumpic';
/** The enums of avf_showspectrum.c and window_func.h, by constant name in value order. */
export const showSpectrumSlides=Object.freeze(['replace','scroll','fullframe','rscroll','lreplace'] as const);
export const showSpectrumModes=Object.freeze(['combined','separate'] as const);
export const showSpectrumColors=Object.freeze(['channel','intensity','rainbow','moreland','nebulae','fire','fiery','fruit','cool','magma','green','viridis','plasma','cividis','terrain'] as const);
/** enum DisplayScale: note the value order (lin, sqrt, cbrt, log, 4thrt, 5thrt). */
export const showSpectrumScales=Object.freeze(['lin','sqrt','cbrt','log','4thrt','5thrt'] as const);
export const showSpectrumFrequencyScales=Object.freeze(['lin','log'] as const);
export const showSpectrumOrientations=Object.freeze(['vertical','horizontal'] as const);
export const showSpectrumDataModes=Object.freeze(['magnitude','phase','uphase'] as const);
/** enum WindowFunc values of the WIN_FUNC_OPTION constants (hann and hanning share WFUNC_HANNING). */
const windowConstants:readonly (readonly [string,number])[]=[['rect',0],['bartlett',4],['hann',1],['hanning',1],['hamming',2],['blackman',3],['welch',5],['flattop',6],['bharris',7],['bnuttall',8],['bhann',11],['sine',9],['nuttall',10],['lanczos',12],['gauss',13],['tukey',14],['dolph',15],['cauchy',16],['parzen',17],['poisson',18],['bohman',19],['kaiser',20]];
/** The window functions ported here (window_func.h cases whose arithmetic was checked against avf_showspectrum.o). */
export const showSpectrumWindows=Object.freeze(['rect','bartlett','hann','hanning','hamming','blackman','welch'] as const);
const portedWindows=new Set([0,1,2,3,4,5]);
/** query_formats: the output pixel formats in list order; the input is fltp only. */
export const showSpectrumPixelFormats=Object.freeze(['yuv444p','yuvj444p','yuva444p'] as const);
export type ShowSpectrumPixelFormat=typeof showSpectrumPixelFormats[number];
const SLIDE_REPLACE=0,SLIDE_SCROLL=1,SLIDE_FULLFRAME=2,SLIDE_RSCROLL=3,SLIDE_LREPLACE=4;
const COMBINED=0,SEPARATE=1,CHANNEL=0,LINEAR=0,SQRT=1,CBRT=2,LOG=3,FOURTHRT=4,FIFTHRT=5,VERTICAL=0,D_MAGNITUDE=0,D_UPHASE=2;
export interface ShowSpectrumDefinition {
 readonly name:ShowSpectrumName;readonly width:number;readonly height:number;
 readonly slide:number;readonly mode:number;readonly color:number;readonly scale:number;readonly fscale:number;
 /** binary32 option values. */
 readonly saturation:number;readonly winFunc:number;readonly orientation:number;readonly overlap:number;readonly gain:number;
 readonly data:number;readonly rotation:number;readonly start:number;readonly stop:number;
 /** The fps string ("auto" or a video rate); showspectrumpic has none. */
 readonly fps:string;readonly legend:boolean;readonly drange:number;readonly limit:number;readonly opacity:number;
}
const INT32_MAX=2147483647;
const colorConstants=showSpectrumColors.map((name,value)=>[name,value] as const);
const scaleConstants=showSpectrumScales.map((name,value)=>[name,value] as const);
const common=(size:readonly [number,number],color:number,scale:number,legend:number):VideoSourceOption[]=>[
 {name:'size',field:'size',type:{kind:'image_size',defaultValue:size}},
 {name:'s',field:'size',type:{kind:'image_size',defaultValue:size}},
 {name:'mode',field:'mode',type:{kind:'int',min:0,max:1,defaultValue:COMBINED,constants:showSpectrumModes.map((name,value)=>[name,value] as const)}},
 {name:'color',field:'color',type:{kind:'int',min:0,max:14,defaultValue:color,constants:colorConstants}},
 {name:'scale',field:'scale',type:{kind:'int',min:0,max:5,defaultValue:scale,constants:scaleConstants}},
 {name:'fscale',field:'fscale',type:{kind:'int',min:0,max:1,defaultValue:0,constants:showSpectrumFrequencyScales.map((name,value)=>[name,value] as const)}},
 {name:'saturation',field:'saturation',type:{kind:'float',min:-10,max:10,defaultValue:1}},
 {name:'win_func',field:'winFunc',type:{kind:'int',min:0,max:20,defaultValue:1,constants:windowConstants}},
 {name:'orientation',field:'orientation',type:{kind:'int',min:0,max:1,defaultValue:VERTICAL,constants:showSpectrumOrientations.map((name,value)=>[name,value] as const)}},
 {name:'legend',field:'legend',type:{kind:'bool',min:0,max:1,defaultValue:legend}}
];
const rangeOptions:VideoSourceOption[]=[
 {name:'drange',field:'drange',type:{kind:'float',min:10,max:200,defaultValue:120}},
 {name:'limit',field:'limit',type:{kind:'float',min:-100,max:100,defaultValue:0}},
 {name:'opacity',field:'opacity',type:{kind:'float',min:0,max:10,defaultValue:1}}
];
const gainOption:VideoSourceOption={name:'gain',field:'gain',type:{kind:'float',min:0,max:128,defaultValue:1}};
const rotationOption:VideoSourceOption={name:'rotation',field:'rotation',type:{kind:'float',min:-1,max:1,defaultValue:0}};
const startStop:VideoSourceOption[]=[
 {name:'start',field:'start',type:{kind:'int',min:0,max:INT32_MAX,defaultValue:0}},
 {name:'stop',field:'stop',type:{kind:'int',min:0,max:INT32_MAX,defaultValue:0}}
];
/** showspectrum_options in AVOption order. */
const showspectrumOptions:readonly VideoSourceOption[]=(()=>{
 const [size,s,mode,color,scale,fscale,saturation,winFunc,orientation,legend]=common([640,512],CHANNEL,SQRT,0) as [VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption];
 return Object.freeze([size,s,
  {name:'slide',field:'slide',type:{kind:'int',min:0,max:4,defaultValue:0,constants:showSpectrumSlides.map((name,value)=>[name,value] as const)}},
  mode,color,scale,fscale,saturation,winFunc,orientation,
  {name:'overlap',field:'overlap',type:{kind:'float',min:0,max:1,defaultValue:0}},
  gainOption,
  {name:'data',field:'data',type:{kind:'int',min:0,max:2,defaultValue:0,constants:showSpectrumDataModes.map((name,value)=>[name,value] as const)}},
  rotationOption,...startStop,
  {name:'fps',field:'fps',type:{kind:'string',defaultValue:'auto'}},
  legend,...rangeOptions] as VideoSourceOption[]);
})();
/** showspectrumpic_options in AVOption order. */
const showspectrumpicOptions:readonly VideoSourceOption[]=(()=>{
 const [size,s,mode,color,scale,fscale,saturation,winFunc,orientation,legend]=common([4096,2048],1,LOG,1) as [VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption,VideoSourceOption];
 return Object.freeze([size,s,mode,color,scale,fscale,saturation,winFunc,orientation,gainOption,legend,rotationOption,...startStop,...rangeOptions] as VideoSourceOption[]);
})();
/** Parses showspectrum/showspectrumpic options like ff_filter_opt_parse (shorthand order, last value wins); errors carry Native's status. */
export function parseShowSpectrum(name:ShowSpectrumName,args:string|null,numericProfile:ExpressionNumericProfile='darwin-arm64'):ShowSpectrumDefinition {
 if(!isShowSpectrumFilter(name))throw new VideoSourceError('unsupported',`Unknown audio visualization filter ${String(name)}`);
 const pic=name==='showspectrumpic';
 let v;
 try{v=parseVideoSourceOptions(name,pic?showspectrumpicOptions:showspectrumOptions,args,numericProfile);}
 catch(error){
  // size=none (0x0) fails config_output with ENOMEM natively, not with the shared parser's EINVAL.
  if(error instanceof VideoSourceError&&/Video size "none"/.test(error.message))refuse(`${name} size=none (0x0) fails configuration natively with ENOMEM; it is refused here`);
  throw error;
 }
 const [width,height]=v.size as readonly [number,number];
 return Object.freeze({
  name,width,height,slide:pic?SLIDE_REPLACE:v.slide as number,mode:v.mode as number,color:v.color as number,scale:v.scale as number,fscale:v.fscale as number,
  saturation:v.saturation as number,winFunc:v.winFunc as number,orientation:v.orientation as number,overlap:pic?0:v.overlap as number,gain:v.gain as number,
  data:pic?D_MAGNITUDE:v.data as number,rotation:v.rotation as number,start:v.start as number,stop:v.stop as number,fps:pic?'auto':v.fps as string,
  legend:v.legend===1,drange:v.drange as number,limit:v.limit as number,opacity:v.opacity as number
 });
}

// ---- window_func.h ----
const M_PI=Math.PI,TWO_PI=2*Math.PI,FOUR_PI=4*Math.PI;
/** generate_window_func for the ported windows, as avf_showspectrum.o evaluates them: (n * k*pi) / (N - 1) in binary64, the host
 * cos, the fused hamming/blackman sums, rounded once to binary32. Returns the window's float overlap. */
export function generateShowSpectrumWindow(lut:Float32Array,winFunc:number):number {
 const N=lut.length,n1=N-1,half=n1/2;
 switch(winFunc){
  case 0:lut.fill(1);return 0;
  case 4:for(let n=0;n<N;n++)lut[n]=1-Math.abs((n-half)/half);return 0.5;
  case 1:for(let n=0;n<N;n++)lut[n]=(1-darwinCos(n*TWO_PI/n1))*0.5;return 0.5;
  case 2:for(let n=0;n<N;n++)lut[n]=fma(darwinCos(n*TWO_PI/n1),-0.46,0.54);return 0.5;
  case 3:for(let n=0;n<N;n++)lut[n]=fma(darwinCos(n*FOUR_PI/n1),0.076849,fma(darwinCos(n*TWO_PI/n1),-0.49656,0.42659));return Math.fround(0.661);
  case 5:for(let n=0;n<N;n++){const d=n-half;lut[n]=1-(d*(d/half))/half;}return Math.fround(0.293);
  default:throw new VideoSourceError('unsupported',`showspectrum win_func ${windowConstants.find(entry=>entry[1]===winFunc)?.[0]??winFunc} is not implemented (implemented: ${showSpectrumWindows.join(', ')})`);
 }
}

// ---- colour tables (struct ColorTable {float a, y, u, v;} color_table[][8]) ----
const f=Math.fround;
type Row=readonly [number,number,number,number];
const r256=(a:number,y:number,u:number,v:number):Row=>[a,y/256,(u-128)/256,(v-128)/256];
const r255=(a:number,y:number,u:number,v:number):Row=>[a,y/255,(u-128)/255,(v-128)/255];
const Z:Row=[0,0,0,0],ONE:Row=[1,1,0,0];
const colorTableRows:readonly (readonly Row[])[]=[
 [],
 [Z,[0.13,.03587126228984074,.1573300977624594,-.02548747583751842],[0.30,.18572281794568020,.1772436246393981,.17475554840414750],[0.60,.28184980583656130,-.1593064119945782,.47132074554608920],[0.73,.65830621175547810,-.3716070802232764,.24352759331252930],[0.78,.76318535758242900,-.4307467689263783,.16866496622310430],[0.91,.95336363636363640,-.2045454545454546,.03313636363636363],ONE],
 [Z,r256(0.13,44,189,138),r256(0.25,29,186,119),r256(0.38,119,194,53),r256(0.60,111,73,59),r256(0.73,205,19,149),r256(0.86,135,83,200),r256(1,73,95,225)],
 [r256(0,44,181,112),r256(0.13,126,177,106),r256(0.25,164,163,109),r256(0.38,200,140,120),r256(0.60,201,117,141),r256(0.73,177,103,165),r256(0.86,136,100,183),r256(1,68,117,203)],
 [r256(0,10,134,132),r256(0.23,21,137,130),r256(0.45,35,134,134),r256(0.57,51,130,139),r256(0.67,104,116,162),r256(0.77,120,105,188),r256(0.87,140,105,188),ONE],
 [Z,r256(0.23,44,132,127),r256(0.45,62,116,140),r256(0.57,75,105,152),r256(0.67,95,91,166),r256(0.77,126,74,172),r256(0.87,164,73,162),ONE],
 [Z,r256(0.23,36,116,163),r256(0.45,52,102,200),r256(0.57,116,84,196),r256(0.67,157,67,181),r256(0.77,193,40,155),r256(0.87,221,101,134),ONE],
 [Z,r256(0.20,29,136,119),r256(0.30,60,119,90),r256(0.40,85,91,85),r256(0.50,116,70,105),r256(0.60,151,50,146),r256(0.70,191,63,178),r256(1,98,80,221)],
 [Z,[.15,0,.5,-.5],[1,1,-.5,.5]],
 [Z,r256(0.10,23,175,120),r256(0.23,43,158,144),r256(0.35,85,138,179),r256(0.48,96,128,189),r256(0.64,128,103,214),r256(0.92,205,80,152),ONE],
 [Z,[.75,.5,0,-.5],ONE],
 [Z,r255(0.10,0x39,0x9D,0x8F),r255(0.23,0x5C,0x9A,0x68),r255(0.35,0x69,0x93,0x57),r255(0.48,0x76,0x88,0x4B),r255(0.64,0x8A,0x72,0x4F),r255(0.80,0xA3,0x50,0x66),r255(1,0xCC,0x2F,0x87)],
 [Z,r255(0.10,0x27,0xC2,0x82),r255(0.58,0x5B,0x9A,0xAE),r255(0.70,0x89,0x44,0xAB),r255(0.80,0xB4,0x2B,0x9E),r255(0.91,0xD2,0x38,0x92),ONE],
 [Z,r255(0.20,0x28,0x98,0x6F),r255(0.50,0x48,0x95,0x74),r255(0.63,0x69,0x84,0x7F),r255(0.76,0x89,0x75,0x84),r255(0.90,0xCE,0x35,0x95),ONE],
 [Z,[0.15,0,.5,0],[0.60,1,-.5,-.5],[0.85,1,-.5,.5],ONE]
];
/** color_table as binary32, eight rows per scheme (missing rows zero, as the C initialiser leaves them). */
const colorTable:readonly Float32Array[]=colorTableRows.map(rows=>{const table=new Float32Array(32);rows.forEach((row,i)=>table.set(row.map(value=>f(value)),4*i));return table;});

// ---- configuration ----
export interface ShowSpectrumInput {readonly channels:number;readonly sampleRate:number;
 /** av_channel_layout_describe of the input layout ("mono", "stereo", "3 channels"...), drawn by the legend. */
 readonly layoutName:string}
export interface ShowSpectrumConfiguration {
 readonly definition:ShowSpectrumDefinition;readonly channels:number;readonly sampleRate:number;readonly layoutName:string;
 readonly pixelFormat:ShowSpectrumPixelFormat;
 /** outlink->w/h (the legend margins included) and the spectrum area s->w/s->h. */
 readonly width:number;readonly height:number;readonly spectrumWidth:number;readonly spectrumHeight:number;
 readonly startX:number;readonly startY:number;readonly channelWidth:number;readonly channelHeight:number;
 /** s->stop after FFMIN(stop, sample_rate / 2). */
 readonly stop:number;
 readonly winSize:number;readonly hopSize:number;readonly windowLut:Float32Array;readonly winScale:number;
 readonly dmin:number;readonly dmax:number;
 /** l->frame_rate (auto, fps, or 1/1 for showspectrumpic); the output time base is its inverse. */
 readonly frameRate:Rational;readonly timeBase:Rational;
 readonly planes:number;readonly frameBytes:number;
}
const refuse=(message:string):never=>{throw new VideoSourceError('unsupported',message);};
const invalid=(message:string):never=>{throw new VideoSourceError('invalid',message);};
/** av_make_q/av_mul_q over av_reduce(..., INT_MAX) for the positive terms config_output forms. */
function reduce(num:bigint,den:bigint):Rational {
 const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a;const g=gcd(num,den);num/=g;den/=g;
 if(num>BigInt(INT32_MAX)||den>BigInt(INT32_MAX))refuse('showspectrum frame rates whose terms exceed INT_MAX are not implemented');
 return Object.freeze({num,den});
}
/**
 * config_output for one input link and negotiated pixel format. Native's EINVAL failures (stop <= start, a hop below one sample,
 * a bad fps string) keep their status; combinations outside the port (FFT lengths other than powers of two from 64 to 131072,
 * zoom (start/stop) transforms beyond 131072 points, uphase, unported windows, pictures beyond int) are refused.
 */
export function configureShowSpectrum(definition:ShowSpectrumDefinition,input:ShowSpectrumInput,pixelFormat:ShowSpectrumPixelFormat,numericProfile:ExpressionNumericProfile='darwin-arm64'):ShowSpectrumConfiguration {
 const {channels,sampleRate}=input,name=definition.name,pic=name==='showspectrumpic';
 if(!Number.isSafeInteger(channels)||channels<1||channels>64)refuse('showspectrum inputs need 1 to 64 channels');
 if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>INT32_MAX)refuse('Invalid showspectrum input sample rate');
 if(!showSpectrumPixelFormats.includes(pixelFormat))refuse(`showspectrum output pixel format ${String(pixelFormat)} is not offered by query_formats`);
 const d=definition;
 const stop=Math.min(d.stop,Math.trunc(sampleRate/2));
 if((stop||d.start)&&stop<=d.start)invalid(`Failed to configure output pad on Parsed_${name}_0: Stop frequency should be greater than start.`);
 if(stop&&2*Math.trunc((d.orientation===VERTICAL?(d.mode===COMBINED?d.height:Math.trunc(d.height/channels)):(d.mode===COMBINED?d.width:Math.trunc(d.width/channels))))>65536)refuse('showspectrum zoom transforms beyond 131072 points are not implemented');
 if(d.data===D_UPHASE)refuse('showspectrum data=uphase is not implemented');
 if(!portedWindows.has(d.winFunc))generateShowSpectrumWindow(new Float32Array(1),d.winFunc);
 let width=d.width,height=d.height,startX=0,startY=0;
 if(d.legend){
  startX=Math.trunc((darwinLog10(sampleRate)+1)*25);startY=64;
  width+=startX*2;height+=startY*2;
 }
 const channelHeight=d.mode===COMBINED||d.orientation!==VERTICAL?d.height:Math.trunc(d.height/channels);
 const channelWidth=d.mode===COMBINED||d.orientation===VERTICAL?d.width:Math.trunc(d.width/channels);
 const fftSize=d.orientation===VERTICAL?channelHeight*2:channelWidth*2;
 if(fftSize<64||fftSize>131072||(fftSize&(fftSize-1))!==0)refuse(`showspectrum FFT window size ${fftSize} is not implemented: the ${d.orientation===VERTICAL?'channel height':'channel width'} must be a power of two from 32 to 65536 (av_tx's split-radix lengths)`);
 const planes=pixelFormat==='yuva444p'?4:3,frameBytes=width*height*planes;
 if(!Number.isSafeInteger(frameBytes)||width>16384||height>16384||frameBytes>INT32_MAX)refuse('showspectrum pictures beyond 16384 pixels per side are not implemented');
 const windowLut=new Float32Array(fftSize);
 const windowOverlap=generateShowSpectrumWindow(windowLut,d.winFunc);
 const overlap=d.overlap===1?windowOverlap:d.overlap;
 const hopSize=Math.trunc(f(f(1-overlap)*fftSize));
 if(hopSize<1)invalid(`Failed to configure output pad on Parsed_${name}_0: overlap ${formatFixed(overlap,6)} too big`);
 let sum=0;for(let i=0;i<fftSize;i++)sum+=f(windowLut[i]!*windowLut[i]!);
 const winScale=f(1/f(Math.sqrt(f(sum))));
 // s->dmax = expf(limit * M_LN10 / 20.f), s->dmin = expf((limit - drange) * M_LN10 / 20.f): the products in binary64.
 const dmax=darwinExpf(f(d.limit*Math.LN10/20)),dmin=darwinExpf(f(f(d.limit-d.drange)*Math.LN10/20));
 let auto=reduce(BigInt(sampleRate),BigInt(hopSize));
 if(d.slide===SLIDE_FULLFRAME)auto=reduce(auto.num,auto.den*BigInt(d.orientation===VERTICAL?d.width:d.height));
 let frameRate:Rational;
 if(pic)frameRate={num:1n,den:1n};
 else if(d.fps!=='auto'){
  // av_parse_video_rate: an unparsable string or a rate of zero or below is EINVAL.
  let rate;try{rate=parseVideoFrameRate(d.fps,numericProfile);}catch{return invalid(`Failed to configure output pad on Parsed_${name}_0: Invalid argument`);}
  if(rate.num<=0n||rate.den<=0n)invalid(`Failed to configure output pad on Parsed_${name}_0: Invalid argument`);
  frameRate=reduce(rate.num,rate.den);
 }else frameRate=auto;
 return Object.freeze({definition,channels,sampleRate,layoutName:input.layoutName,pixelFormat,width,height,spectrumWidth:d.width,spectrumHeight:d.height,startX,startY,channelWidth,channelHeight,stop,winSize:fftSize,hopSize,windowLut,winScale,dmin,dmax,frameRate:Object.freeze(frameRate),timeBase:Object.freeze({num:frameRate.den,den:frameRate.num}),planes,frameBytes});
}

// ---- drawing ----
/** One output picture: the planes Y, U, V (and A for yuva444p) of width * height bytes each, back to back. */
export interface ShowSpectrumFrame {readonly data:Uint8Array;readonly pts:bigint;readonly duration:bigint}
export interface ShowSpectrumLimits {readonly maxFrameBytes:number;readonly maxResidentBytes:number;readonly signal?:AbortSignal;
 /** The -cpuflags 0 transforms (the C av_tx codelets) instead of the NEON split-radix FFT. */
 readonly scalar?:boolean}
class Picture {
 readonly planes:Uint8Array[];
 constructor(readonly width:number,readonly height:number,count:number){
  this.planes=Array.from({length:count},(_,i)=>new Uint8Array(width*height).fill(i===1||i===2?128:0));
 }
 /** A pixel write that Native makes without bounds checks: refused here when it would leave the picture row. */
 at(x:number,y:number):number {
  if(x<0||x>=this.width||y<0||y>=this.height)refuse(`showspectrum legend drawing at (${x}, ${y}) leaves the ${this.width}x${this.height} picture (Native writes outside it)`);
  return y*this.width+x;
 }
 fillRow(plane:number,x:number,y:number,count:number,value:number){
  if(count<=0)return;
  this.at(x,y);this.at(x+count-1,y);
  this.planes[plane]!.fill(value,y*this.width+x,y*this.width+x+count);
 }
 bytes():Uint8Array {const out=new Uint8Array(this.width*this.height*this.planes.length);this.planes.forEach((plane,i)=>out.set(plane,i*plane.length));return out;}
}
/** drawtext: the CGA font XORed into the luma plane (o = 1 draws downward, one character per 10 rows), alpha set to 255. */
function drawText(pic:Picture,x:number,y:number,text:string,o:boolean):void {
 const luma=pic.planes[0]!;
 for(let i=0;i<text.length;i++){
  const code=text.charCodeAt(i);
  if(code>127)refuse('showspectrum legend text outside ASCII is not implemented');
  if(o){
   for(let charY=7;charY>=0;charY--){
    for(let bit=0;bit<8;bit++){
     if(cgaFont[code*8+7-charY]!&(0x80>>bit)){const at=pic.at(x+charY,y+i*10+bit);luma[at]=~luma[at]!&255;}
    }
   }
  }else{
   for(let charY=0;charY<8;charY++)for(let bit=0;bit<8;bit++){
    if(cgaFont[code*8+charY]!&(0x80>>bit)){const at=pic.at(x+i*8+bit,y+charY);luma[at]=~luma[at]!&255;}
   }
  }
 }
 const alpha=pic.planes[3];
 if(!alpha)return;
 for(let i=0;i<text.length;i++){
  if(o){for(let charY=7;charY>=0;charY--)for(let bit=0;bit<8;bit++)for(let k=0;k<8;k++)alpha[pic.at(x+k,y+i*10+bit)]=255;}
  else for(let charY=0;charY<8;charY++)for(let bit=0;bit<8;bit++)alpha[pic.at(x+i*8+bit,y+charY)]=255;
 }
}
/** lrintf(av_clipf(v, 0, 255)) as fmaxnm, fminnm, frintx: NaN gives 0, ties round to even. */
function toByte(v:number):number {
 const c=v>0?(v<255?v:255):0,fl=Math.floor(c),r=c-fl;
 return r>0.5||r===0.5&&fl%2!==0?fl+1:fl;
}
/** av_clip_uint8((int)v): truncation, then the clip. */
const clipUint8=(v:number)=>{const i=Math.trunc(v);return i<0?0:i>255?255:i;};

/** The filter state shared by showspectrum and showspectrumpic (ShowSpectrumContext). */
class Spectrum {
 readonly c:ShowSpectrumConfiguration;readonly d:ShowSpectrumDefinition;
 readonly pic:Picture;
 readonly inFrame:Float32Array[];readonly fftIn:Float32Array;readonly fftData:Float32Array[];
 readonly magnitudes:Float32Array[];readonly phases:Float32Array[];readonly colorBuffer:Float32Array[];readonly combine:Float32Array;
 readonly fft:NeonSplitRadix|CSplitRadix;
 /** The zoom (start/stop) transforms of length L = 2 * win_size: forward and inverse, with the chirp scratch buffers. */
 readonly zoom:{readonly fft:NeonSplitRadix|CSplitRadix;readonly ifft:NeonSplitRadix|CSplitRadix;readonly f:Float32Array;readonly h:Float32Array;readonly phi:number;readonly theta:number}|null;
 hop:number;xpos=0;oldLen=0;
 readonly bins:number;readonly rows:number;
 constructor(c:ShowSpectrumConfiguration,scalar:boolean){
  this.c=c;this.d=c.definition;
  const d=this.d;
  this.pic=new Picture(c.width,c.height,c.planes);
  // av_tx_init(AV_TX_FLOAT_FFT, inv 0, flags 0) selects ff_tx_fft_sr_float_neon on the reference; -cpuflags 0 selects fft_float_c
  // over fft<n>_ns_float_c.
  const transform=(length:number,inv:number)=>scalar?new CSplitRadix(length,ptwoMap(length,inv)):new NeonSplitRadix(length,splitRadixMap(length,inv));
  const L=c.stop?2*c.winSize:c.winSize;
  this.fft=transform(L,0);
  if(c.stop){
   // phi = 2.f * M_PI * (stop - start) / (float)sample_rate / (M - 1) and theta = 2.f * M_PI * start / (float)sample_rate, in binary64.
   const M=c.winSize/2,phi=f(TWO_PI*(c.stop-d.start)/f(c.sampleRate)/(M-1)),theta=f(TWO_PI*d.start/f(c.sampleRate));
   this.zoom={fft:this.fft,ifft:transform(L,1),f:new Float32Array(2*L),h:new Float32Array(2*L),phi,theta};
  }else this.zoom=null;
  this.inFrame=Array.from({length:c.channels},()=>new Float32Array(c.winSize));
  this.fftIn=new Float32Array(2*L);
  this.fftData=Array.from({length:c.channels},()=>new Float32Array(2*L));
  // h = orientation == VERTICAL ? s->h : s->w rows of magnitudes; only the first buf_size bins exist.
  this.rows=d.orientation===VERTICAL?d.height:d.width;
  this.bins=Math.min(this.rows,c.winSize);
  this.magnitudes=Array.from({length:c.channels},()=>new Float32Array(this.rows));
  this.phases=Array.from({length:c.channels},()=>new Float32Array(this.rows));
  this.colorBuffer=Array.from({length:c.channels},()=>new Float32Array(this.rows*4));
  this.combine=new Float32Array(this.rows*4);
  this.hop=c.hopSize;
  if(d.slide===SLIDE_LREPLACE)this.xpos=d.orientation===VERTICAL?d.width-1:d.height-1;
 }
 /** run_channel_fft: shift in_frame by hop, append the chunk (zero-filled up to hop), window and transform (or zoom). */
 runFft(ch:number,samples:Float32Array,count:number){
  const c=this.c,w=c.winSize,hop=this.hop,frame=this.inFrame[ch]!;
  frame.copyWithin(0,hop,w);
  frame.set(samples.subarray(0,count),w-hop);
  frame.fill(0,w-hop+count,w);
  if(this.zoom)return this.zoomFft(ch);
  const input=this.fftIn,lut=c.windowLut;
  for(let n=0;n<w;n++){input[2*n]=frame[n]!*lut[n]!;input[2*n+1]=0;}
  this.fft.run(this.fftData[ch]!,input);
 }
 /**
  * The zoom branch of run_channel_fft, a chirp-z transform of the windowed frame over [start, stop]: the chirp h (cosf/sinf of
  * n*n/2.f*phi through __sincosf_stret, zero from M, mirrored from L - N), the modulated input g (psi = fmaf(n, theta, n*n/2.f*phi)),
  * forward FFTs of both, their product divided by L, the inverse FFT and the final demodulation of the first M bins. The complex
  * products contract like avf_showspectrum.o: the first product of each sum fused (fmaf), the second rounded.
  */
 zoomFft(ch:number){
  const c=this.c,z=this.zoom!,N=c.winSize,M=N/2,L=2*N,lut=c.windowLut,frame=this.inFrame[ch]!,g=this.fftData[ch]!,h=z.h,buf=z.f,phi=z.phi,theta=z.theta;
  for(let n=0;n<N;n++){g[2*n]=frame[n]!*lut[n]!;g[2*n+1]=0;}
  // k*k is a 32-bit multiply converted as unsigned (ucvtf), so (L - n)^2 wraps at 65536.
  const chirp=(k:number)=>darwinSincosf(f(f(f((k*k)%4294967296)/2)*phi));
  for(let n=0;n<M;n++){const [sn,cs]=chirp(n);h[2*n]=cs;h[2*n+1]=sn;}
  h.fill(0,2*M,2*L);
  for(let n=L-N;n<L;n++){const [sn,cs]=chirp(L-n);h[2*n]=cs;h[2*n+1]=sn;}
  g.fill(0,2*N,2*L);
  for(let n=0;n<N;n++){
   const [sn,cs]=darwinSincosf(fmaf(n,theta,f(f(f(n*n)/2)*phi))),re=g[2*n]!,im=g[2*n+1]!;
   g[2*n]=fmaf(cs,re,f(sn*im));g[2*n+1]=fmaf(-sn,re,f(cs*im));
  }
  buf.set(h);z.fft.run(h,buf);
  buf.set(g);z.fft.run(g,buf);
  const length=f(L);
  for(let n=0;n<L;n++){
   const gr=g[2*n]!,gi=g[2*n+1]!,hr=h[2*n]!,hi=h[2*n+1]!;
   g[2*n]=f(fmaf(gr,hr,-f(gi*hi))/length);g[2*n+1]=f(fmaf(gi,hr,f(gr*hi))/length);
  }
  buf.set(g);z.ifft.run(g,buf);
  for(let k=0;k<M;k++){
   const [sn,cs]=chirp(k),re=g[2*k]!,im=g[2*k+1]!;
   g[2*k]=fmaf(cs,re,f(sn*im));g[2*k+1]=fmaf(-sn,re,f(cs*im));
  }
 }
 /** f = gain * (win_scale * (scale == LOG ? win_scale : 1)) in binary64, rounded to binary32. */
 magnitudeFactor():number {const c=this.c;return f(c.winScale*(this.d.scale===LOG?c.winScale:1)*this.d.gain);}
 calcMagnitudes(){
  const fac=this.magnitudeFactor();
  for(let ch=0;ch<this.c.channels;ch++){const m=this.magnitudes[ch]!,data=this.fftData[ch]!;for(let y=0;y<this.bins;y++)m[y]=f(darwinHypotf(data[2*y]!,data[2*y+1]!)*fac);}
 }
 accumulateMagnitudes(){
  const fac=this.magnitudeFactor();
  for(let ch=0;ch<this.c.channels;ch++){const m=this.magnitudes[ch]!,data=this.fftData[ch]!;for(let y=0;y<this.bins;y++)m[y]=fmaf(darwinHypotf(data[2*y]!,data[2*y+1]!),fac,m[y]!);}
 }
 calcPhases(){
  for(let ch=0;ch<this.c.channels;ch++){const p=this.phases[ch]!,data=this.fftData[ch]!;for(let y=0;y<this.bins;y++)p[y]=f((darwinAtan2f(data[2*y+1]!,data[2*y]!)/M_PI+1)*0.5);}
 }
 /** color_range(s, ch, &yf, &uf, &vf). */
 colorRange(ch:number):[number,number,number] {
  const d=this.d,n=this.c.channels;let yf:number,uf:number,vf:number;
  if(d.mode===COMBINED){
   yf=f(256/n);
   if(d.color===CHANNEL){uf=f(yf*M_PI);vf=uf;}else{uf=yf;vf=yf;}
  }else{yf=256;uf=256;vf=256;}
  if(d.color===CHANNEL){
   if(n>1){
    const arg=f(fma(d.rotation,M_PI,(ch*TWO_PI)/n));
    uf=f(uf*f(darwinSinf(arg)*0.5));vf=f(vf*f(darwinCosf(arg)*0.5));
   }else{
    uf=f(uf*f(darwinSinf(f(d.rotation*M_PI))*0.5));
    vf=f(vf*f(darwinCosf(f(fma(d.rotation,M_PI,Math.PI/2)))*0.5));
   }
  }else{
   uf=fmaf(uf,darwinSinf(f(d.rotation*M_PI)),uf);
   vf=fmaf(vf,darwinCosf(f(fma(d.rotation,M_PI,Math.PI/2))),vf);
  }
  return [yf,f(d.saturation*uf),f(d.saturation*vf)];
 }
 /** pick_color into out[at .. at+3]. */
 pickColor(yf:number,uf:number,vf:number,a:number,out:Float32Array,at:number){
  const cm=this.d.color,af=f(this.d.opacity*255);
  if(cm>CHANNEL){
   const t=colorTable[cm]!;let i=1;
   for(;i<7;i++)if(t[4*i]!>=a)break;
   let y:number,u:number,v:number;
   const s=4*(i-1),e=4*i;
   if(a<=t[s]!){y=t[s+1]!;u=t[s+2]!;v=t[s+3]!;}
   else if(a>=t[e]!){y=t[e+1]!;u=t[e+2]!;v=t[e+3]!;}
   else{
    const lerp=f(f(a-t[s]!)/f(t[e]!-t[s]!)),inv=f(1-lerp);
    y=fmaf(t[s+1]!,inv,f(t[e+1]!*lerp));u=fmaf(t[s+2]!,inv,f(t[e+2]!*lerp));v=fmaf(t[s+3]!,inv,f(t[e+3]!*lerp));
   }
   out[at]=yf*y;out[at+1]=uf*u;out[at+2]=vf*v;out[at+3]=af*a;
  }else{out[at]=yf*a;out[at+1]=uf*a;out[at+2]=vf*a;out[at+3]=af*a;}
 }
 /** get_value: av_clipf(get_scale(a), 0, 1) with get_scale's clip to [dmin, dmax]. */
 value(ch:number,y:number):number {
  const d=this.d,c=this.c;
  let a=d.data===D_MAGNITUDE?this.magnitudes[ch]![y]!:this.phases[ch]![y]!;
  a=a>c.dmin?a:c.dmin;a=a>c.dmax?c.dmax:a;
  if(d.scale===LOG)a=f(fmaf(darwinLog10f(a),20,f(d.drange-d.limit))/d.drange);
  else{
   a=f(f(a-c.dmin)/f(c.dmax-c.dmin));
   switch(d.scale){
    case LINEAR:break;
    case SQRT:a=f(Math.sqrt(a));break;
    case CBRT:a=darwinCbrtfUnit(a);break;
    case FOURTHRT:a=f(Math.sqrt(f(Math.sqrt(a))));break;
    case FIFTHRT:a=darwinPowf(a,f(0.2));break;
   }
  }
  return a>0?(a<1?a:1):0;
 }
 plotChannel(ch:number){
  const d=this.d,c=this.c,h=d.orientation===VERTICAL?c.channelHeight:c.channelWidth;
  const [yf,uf,vf]=this.colorRange(ch),out=this.colorBuffer[ch]!;
  if(d.fscale===0){
   for(let y=0;y<h;y++){const row=d.mode===COMBINED?y:ch*h+y;this.pickColor(yf,uf,vf,this.value(ch,y),out,4*row);}
   return;
  }
  // plot_channel_log: bin_pos through inv_log_scale with -log2f(20) folded (0xc08a4d3c).
  const range=f(c.stop?c.stop-d.start:Math.trunc(c.sampleRate/2)),start=f(d.start),span=f(f(range+start)-start),bmax=f(h);
  const logSpan=f(darwinLog2f(span)+NEG_LOG2_20);
  for(let yy=0;yy<h;yy++){
   const e=darwinExp2f(f(f(logSpan*f(yy))/bmax));
   const pos=f(f(fmaf(e,20,20)*bmax)/span),delta=f(pos-Math.floor(pos));
   const clip=(v:number)=>{const i=Math.trunc(v);return i<0?0:i>h-1?h-1:i;};
   const a0=this.value(ch,clip(pos)),a1=this.value(ch,clip(f(pos+1)));
   const row=d.mode===COMBINED?yy:ch*h+yy;
   this.pickColor(yf,uf,vf,fmaf(delta,a1,f(a0*f(1-delta))),out,4*row);
  }
 }
 /** plot_spectrum_column up to the pts and xpos update (the frame emission is the caller's). */
 plotColumn(){
  const d=this.d,c=this.c,pic=this.pic,z=this.rows,combine=this.combine,alpha=c.planes===4;
  for(let y=0;y<z;y++){combine[4*y]=0;combine[4*y+1]=127.5;combine[4*y+2]=127.5;combine[4*y+3]=0;}
  for(let ch=0;ch<c.channels;ch++)this.plotChannel(ch);
  for(let y=0;y<z*4;y++)for(let x=0;x<c.channels;x++)combine[y]=f(combine[y]!+this.colorBuffer[x]![y]!);
  const W=c.width,sx=c.startX,sy=c.startY,w=d.width,h=d.height,count=3+(alpha?1:0);
  if(d.orientation===VERTICAL){
   if(d.slide===SLIDE_SCROLL){for(let p=0;p<count;p++){const plane=pic.planes[p]!;for(let y=0;y<h;y++){const at=sx+(y+sy)*W;plane.copyWithin(at,at+1,at+w);}}this.xpos=w-1;}
   else if(d.slide===SLIDE_RSCROLL){for(let p=0;p<count;p++){const plane=pic.planes[p]!;for(let y=0;y<h;y++){const at=sx+(y+sy)*W;plane.copyWithin(at+1,at,at+w-1);}}this.xpos=0;}
   for(let p=0;p<count;p++){
    const plane=pic.planes[p]!;let at=sx+(c.height-1-sy)*W+this.xpos;
    for(let y=0;y<h;y++){plane[at]=toByte(combine[4*y+p]!);at-=W;}
   }
  }else{
   if(d.slide===SLIDE_SCROLL){for(let p=0;p<count;p++){const plane=pic.planes[p]!;for(let y=1;y<h;y++)plane.copyWithin((y-1+sy)*W+sx,(y+sy)*W+sx,(y+sy)*W+sx+w);}this.xpos=h-1;}
   else if(d.slide===SLIDE_RSCROLL){for(let p=0;p<count;p++){const plane=pic.planes[p]!;for(let y=h-1;y>=1;y--)plane.copyWithin((y+sy)*W+sx,(y-1+sy)*W+sx,(y-1+sy)*W+sx+w);}this.xpos=0;}
   for(let p=0;p<count;p++){
    const plane=pic.planes[p]!,at=sx+(this.xpos+sy)*W;
    for(let x=0;x<w;x++)plane[at+x]=toByte(combine[4*x+p]!);
   }
  }
 }
 advance(){
  const d=this.d;
  if(d.slide===SLIDE_LREPLACE){this.xpos--;if(this.xpos<0)this.xpos=d.orientation===VERTICAL?d.width-1:d.height-1;}
  else{this.xpos++;if(this.xpos>=(d.orientation===VERTICAL?d.width:d.height))this.xpos=0;}
 }
 /** draw_legend(ctx, samples). */
 drawLegend(samples:bigint){
  const d=this.d,c=this.c,pic=this.pic,luma=pic.planes[0]!,W=c.width,H=c.height,sx=c.startX,sy=c.startY,w=d.width,h=d.height,n=c.channels;
  const multi=d.mode===SEPARATE&&d.color===CHANNEL,sz=d.orientation===VERTICAL?w:h;
  const spp=f(f(Number(samples))/sz);
  const put=(x:number,y:number,value:number)=>{luma[pic.at(x,y)]=value;};
  const text=`${c.sampleRate} Hz | ${c.layoutName}`;
  drawText(pic,2,H-10,'CREATED BY LIBAVFILTER',false);
  drawText(pic,W-2-text.length*10,H-10,text,false);
  if(c.stop){const zoom=`Zoom: ${d.start} Hz - ${c.stop} Hz`;drawText(pic,W-2-zoom.length*10,3,zoom,false);}
  for(let x=0;x<w+1;x++)put(sx-1+x,sy-1,200);
  for(let x=0;x<w+1;x++)put(sx-1+x,sy+h,200);
  for(let y=0;y<h+2;y++){put(sx-1,y+sy-1,200);put(sx+w,y+sy-1,200);}
  const range=f(c.stop?c.stop-d.start:Math.trunc(c.sampleRate/2));
  const hertzLabel=(bin:number,bmax:number)=>{
   const hz=getHz(bin,bmax,d.start,range,d.fscale);
   return hz===0?'DC':formatFixed(hz,2);
  };
  if(d.orientation===VERTICAL){
   const hc=d.mode===SEPARATE?Math.trunc(h/n):h,hh=d.mode===SEPARATE?-(h%n)+1:1;
   for(let ch=0;ch<(d.mode===SEPARATE?n:1);ch++){
    for(let y=0;y<hc;y+=20){const row=sy+hc*(ch+1)-y-hh;put(sx-2,row,200);put(sx+w+1,row,200);}
    for(let y=0;y<hc;y+=40){const row=sy+hc*(ch+1)-y-hh;put(sx-3,row,200);put(sx+w+2,row,200);}
    for(let x=0;x<w;x+=40)put(sx+x,sy-2,200);
    for(let x=0;x<w;x+=80)put(sx+x,sy-3,200);
    for(let x=0;x<w;x+=40)put(sx+x,h+sy+1,200);
    for(let x=0;x<w;x+=80)put(sx+x,h+sy+2,200);
    for(let y=0;y<hc;y+=40){const units=hertzLabel(y,hc);drawText(pic,sx-8*units.length-4,hc*(ch+1)+sy-y-4-hh,units,false);}
   }
   if(this.c.definition.name==='showspectrumpic')for(let x=0;x<w;x+=80){
    const units=getTime(f(f(f(x)*spp)/f(c.sampleRate)),x);
    drawText(pic,sx+x-4*units.length,h+sy+6,units,false);
    drawText(pic,sx+x-4*units.length,sy-12,units,false);
   }
   drawText(pic,Math.trunc(W/2)-4*4,H-Math.trunc(sy/2),'TIME',false);
   drawText(pic,Math.trunc(sx/7),Math.trunc(H/2)-14*4,'FREQUENCY (Hz)',true);
  }else{
   const wc=d.mode===SEPARATE?Math.trunc(w/n):w;
   for(let y=0;y<h;y+=20){put(sx-2,sy+y,200);put(sx+w+1,sy+y,200);}
   for(let y=0;y<h;y+=40){put(sx-3,sy+y,200);put(sx+w+2,sy+y,200);}
   let x=0;
   for(let ch=0;ch<(d.mode===SEPARATE?n:1);ch++){
    for(x=0;x<wc;x+=40)put(sx+wc*ch+x,sy-2,200);
    for(x=0;x<wc;x+=80)put(sx+wc*ch+x,sy-3,200);
    for(x=0;x<wc;x+=40)put(sx+wc*ch+x,h+sy+1,200);
    for(x=0;x<wc;x+=80)put(sx+wc*ch+x,h+sy+2,200);
    for(x=0;x<wc-79;x+=80){
     const units=hertzLabel(x,wc);
     drawText(pic,sx-4*units.length+x+wc*ch,sy-12,units,false);
     drawText(pic,sx-4*units.length+x+wc*ch,h+sy+6,units,false);
    }
   }
   // get_time(ctx, seconds, x) is passed the x left by the loops above (Native's loop variable).
   if(this.c.definition.name==='showspectrumpic')for(let y=0;y<h;y+=40){
    const units=getTime(f(f(f(y)*spp)/f(c.sampleRate)),x);
    drawText(pic,sx-8*units.length-4,sy+y-4,units,false);
   }
   drawText(pic,Math.trunc(sx/7),Math.trunc(H/2)-4*4,'TIME',true);
   drawText(pic,Math.trunc(W/2)-14*4,H-Math.trunc(sy/2),'FREQUENCY (Hz)',false);
  }
  const lout=new Float32Array(4);
  for(let ch=0;ch<(multi?n:1);ch++){
   const hc=multi?Math.trunc(h/n):h;
   for(let y=0;y<hc;y++){
    const out=[0,127.5,127.5,0];
    for(let chn=0;chn<(d.mode===SEPARATE?1:n);chn++){
     const channel=multi?n-ch-1:chn,[yf,uf,vf]=this.colorRange(channel);
     this.pickColor(yf,uf,vf,f(y/hc),lout,0);
     for(let k=0;k<4;k++)out[k]=f(out[k]!+lout[k]!);
    }
    const row=sy+hc*(ch+1)-y-1;
    for(let p=0;p<c.planes;p++)pic.fillRow(p,w+sx+20,row,10,clipUint8(out[p]!));
   }
   for(let y=0;ch===0&&y<hc+5;y+=25){
    const a=(()=>{const v=f(1-f(f(y)/f(hc-1)));return v>0?(v<1?v:1):0;})();
    let value:number,text2:string;
    if(d.scale===LOG){
     const e=darwinExpf(f(f(fmaf(a,d.drange,-d.drange)+d.limit)*Math.LN10/20));
     value=f(darwinLog10f(e)*20);text2=formatFixed(value,0);
    }else{
     let p=a;
     switch(d.scale){case SQRT:p=f(a*a);break;case CBRT:p=f(a*f(a*a));break;case FOURTHRT:p=f(a*f(a*f(a*a)));break;case FIFTHRT:p=f(a*f(a*f(a*f(a*a))));break;}
     value=fmaf(p,f(c.dmax-c.dmin),c.dmin);text2=formatFixed(value,3);
    }
    drawText(pic,w+sx+35,sy+y-3,text2,false);
   }
  }
  if(d.scale===LOG)drawText(pic,w+sx+22,sy+h+20,'dBFS',false);
 }
 /** The per-frame time label of showspectrum with a legend, drawn before each emitted frame. */
 drawFrameTime(pts:bigint,x:number){
  const c=this.c,pic=this.pic,W=c.width,H=c.height,sx=c.startX,sy=c.startY;
  const units=getTime(f(f(Number(pts))/c.sampleRate),x);
  if(this.d.orientation===VERTICAL){
   for(let y=0;y<10;y++)pic.fillRow(0,Math.trunc(W/2)-4*this.oldLen,H-Math.trunc(sy/2)-20+y,10*this.oldLen,0);
   drawText(pic,Math.trunc(W/2)-4*units.length,H-Math.trunc(sy/2)-20,units,false);
  }else{
   for(let y=0;y<10*this.oldLen;y++)pic.fillRow(0,Math.trunc(sx/7)+20,Math.trunc(H/2)-4*this.oldLen+y,10,0);
   drawText(pic,Math.trunc(sx/7)+20,Math.trunc(H/2)-4*units.length,units,true);
  }
  this.oldLen=units.length;
 }
}
/** log2f(20.f) as clang folds it, negated and not (0x408a4d3c). */
const LOG2_20=new DataView(Uint32Array.of(0x408a4d3c).buffer).getFloat32(0,true),NEG_LOG2_20=-LOG2_20;
/** get_hz(bin, bmax, start, start + range, fscale): min + (bin/bmax)*(max - min) fused, or min + log_scale(...). */
function getHz(bin:number,bmax:number,start:number,range:number,fscale:number):number {
 const min=f(start),max=f(range+min),ratio=f(f(bin)/f(bmax));
 if(fscale===0)return fmaf(ratio,f(max-min),min);
 const e=darwinExp2f(fmaf(ratio,f(darwinLog2f(f(max-min))+NEG_LOG2_20),LOG2_20));
 return f(e+min);
}
/** get_time: "0" for x == 0, else hours above log10(seconds) > 6, minutes above 3, seconds otherwise ("%.2f" of the float). */
function getTime(seconds:number,x:number):string {
 if(x===0)return '0';
 const l=darwinLog10(seconds);
 if(l>6)return formatFixed(f(seconds/3600),2)+'h';
 if(l>3)return formatFixed(f(seconds/60),2)+'m';
 return formatFixed(seconds,2)+'s';
}

const checkLimits=(c:ShowSpectrumConfiguration,limits:ShowSpectrumLimits,resident:number)=>{
 if(c.frameBytes>limits.maxFrameBytes)throw new VideoSourceError('unsupported',`showspectrum pictures of ${c.width}x${c.height} exceed the frame budget`);
 if(resident>limits.maxResidentBytes)throw new VideoSourceError('unsupported','showspectrum state exceeds the resident budget');
};
/** Resident bytes of one instance: the picture, the FFT buffers, magnitudes, phases and colour buffers. */
export function showSpectrumResidentBytes(c:ShowSpectrumConfiguration):number {
 const rows=c.definition.orientation===VERTICAL?c.definition.height:c.definition.width;
 return c.frameBytes*2+c.channels*(c.winSize*(4+8)+rows*(4+4+16))+c.winSize*12+rows*16+65536;
}
const validatePlanes=(c:ShowSpectrumConfiguration,planes:readonly Float32Array[])=>{
 if(!Array.isArray(planes)||planes.length!==c.channels||!planes.every(plane=>plane instanceof Float32Array&&plane.length===planes[0]!.length))throw new VideoSourceError('unsupported','showspectrum input must be one Float32Array of equal length per channel (fltp)');
 return planes[0]!.length;
};
/**
 * The streaming showspectrum filter: push planar float samples (any chunking: activate regroups them into hop_size chunks
 * with ff_inlink_consume_samples) and end the input. Returns the emitted pictures in order.
 */
export interface ShowSpectrumStream {push(planes:readonly Float32Array[]):readonly ShowSpectrumFrame[];finish():readonly ShowSpectrumFrame[]}
export function createShowSpectrum(c:ShowSpectrumConfiguration,limits:ShowSpectrumLimits):ShowSpectrumStream {
 if(c.definition.name!=='showspectrum')throw new VideoSourceError('unsupported','createShowSpectrum takes a showspectrum configuration');
 checkLimits(c,limits,showSpectrumResidentBytes(c)+c.hopSize*c.channels*8);
 const s=new Spectrum(c,limits.scalar===true),d=c.definition,hop=c.hopSize,inputBase={num:1n,den:BigInt(c.sampleRate)};
 if(d.legend)s.drawLegend(0n);
 const queue:Float32Array[][]=[];let queueOffset=0,queued=0,consumed=0n,ended=false,inPts=0n,oldPts:bigint|null=null,outPts=0n;
 const chunk=Array.from({length:c.channels},()=>new Float32Array(hop));
 const take=(count:number)=>{
  let filled=0;
  while(filled<count){
   const head=queue[0]!,available=head[0]!.length-queueOffset,copy=Math.min(available,count-filled);
   for(let ch=0;ch<c.channels;ch++)chunk[ch]!.set(head[ch]!.subarray(queueOffset,queueOffset+copy),filled);
   filled+=copy;queueOffset+=copy;
   if(queueOffset===head[0]!.length){queue.shift();queueOffset=0;}
  }
  queued-=count;
 };
 const column=(count:number,pts:bigint):ShowSpectrumFrame|null=>{
  limits.signal?.throwIfAborted();
  for(let ch=0;ch<c.channels;ch++)s.runFft(ch,chunk[ch]!,count);
  if(d.data===D_MAGNITUDE)s.calcMagnitudes();else s.calcPhases();
  const frameStart=d.slide!==SLIDE_FULLFRAME||s.xpos===0;
  if(frameStart)inPts=pts;
  s.plotColumn();
  if(frameStart)outPts=rescaleQRounding(inPts,inputBase,c.timeBase,AV_ROUND_NEAR_INF);
  s.advance();
  if(d.slide!==SLIDE_FULLFRAME||s.xpos===0){
   if(oldPts===null||oldPts<outPts||d.slide===SLIDE_FULLFRAME){
    // get_time(ctx, insamples->pts / sample_rate, x): x is left at nb_display_channels (vertical) or s->w (horizontal).
    if(d.legend)s.drawFrameTime(pts,d.orientation===VERTICAL?c.channels:d.width);
    oldPts=outPts;
    return {data:s.pic.bytes(),pts:outPts,duration:1n};
   }
  }
  return null;
 };
 const activate=(eof:boolean)=>{
  const frames:ShowSpectrumFrame[]=[];
  while(queued>=hop||eof&&queued>0){
   const count=Math.min(hop,queued),pts=consumed;
   take(count);consumed+=BigInt(count);
   const frame=column(count,pts);
   if(frame)frames.push(frame);
  }
  return frames;
 };
 return {
  push(planes){
   if(ended)throw new VideoSourceError('unsupported','showspectrum input already ended');
   const length=validatePlanes(c,planes);
   if(!length)return [];
   queue.push(planes.map(plane=>plane.slice()));queued+=length;
   if(queued*c.channels*4>limits.maxResidentBytes)throw new VideoSourceError('unsupported','showspectrum queued input exceeds the resident budget');
   return activate(false);
  },
  finish(){
   if(ended)return [];
   ended=true;
   const frames=activate(true);
   // EOF with a partial fullframe picture: the columns from xpos on are cleared over the whole picture width (or the rows from
   // xpos on in horizontal orientation) and the picture is sent with the pts of its first column.
   if(d.slide===SLIDE_FULLFRAME&&s.xpos>0){
    const pic=s.pic,W=c.width,H=c.height;
    for(let p=0;p<c.planes;p++){
     const value=p===1||p===2?128:0,plane=pic.planes[p]!;
     if(d.orientation===VERTICAL)for(let i=0;i<H;i++)plane.fill(value,i*W+s.xpos,(i+1)*W);
     else plane.fill(value,s.xpos*W,H*W);
    }
    frames.push({data:pic.bytes(),pts:rescaleQRounding(inPts,inputBase,c.timeBase,AV_ROUND_NEAR_INF),duration:1n});
   }
   queue.length=0;
   return frames;
  }
 };
}
/**
 * showspectrumpic: every input frame is kept until EOF (showspectrumpic_filter_frame), then showspectrumpic_request_frame draws
 * the whole picture: spf samples per FFT, the magnitudes of spb / spf FFTs averaged per column, the legend last. Returns null
 * at the end when there were no samples.
 */
export interface ShowSpectrumPicture {push(planes:readonly Float32Array[]):void;finish():ShowSpectrumFrame|null}
export function createShowSpectrumPicture(c:ShowSpectrumConfiguration,limits:ShowSpectrumLimits):ShowSpectrumPicture {
 if(c.definition.name!=='showspectrumpic')throw new VideoSourceError('unsupported','createShowSpectrumPicture takes a showspectrumpic configuration');
 const base=showSpectrumResidentBytes(c);
 checkLimits(c,limits,base);
 const d=c.definition,frames:Float32Array[][]=[];let samples=0,ended=false;
 return {
  push(planes){
   if(ended)throw new VideoSourceError('unsupported','showspectrumpic input already ended');
   const length=validatePlanes(c,planes);
   limits.signal?.throwIfAborted();
   if(!length)return;
   samples+=length;
   if(base+samples*c.channels*4>limits.maxResidentBytes)throw new VideoSourceError('unsupported','showspectrumpic input exceeds the resident budget (Native keeps every frame until EOF)');
   frames.push(planes.map(plane=>plane.slice()));
  },
  finish(){
   if(ended)throw new VideoSourceError('unsupported','showspectrumpic already finished');
   ended=true;
   if(samples===0)return null;
   const s=new Spectrum(c,limits.scalar===true),w=c.winSize,sz=d.orientation===VERTICAL?d.width:d.height;
   // spf = win_size * (samples / ((win_size * sz) * ceilf(samples / (float)(win_size * sz)))), truncated, at least 1.
   const ws=w*sz;
   if(ws>INT32_MAX)refuse('showspectrumpic win_size * columns beyond INT_MAX is not implemented');
   let spf=Math.trunc(w*(samples/(ws*Math.ceil(f(f(samples)/f(ws))))));
   spf=Math.max(1,spf);s.hop=spf;
   if(spf*sz>INT32_MAX)refuse('showspectrumpic spf * columns beyond INT_MAX is not implemented');
   const spb=Math.floor(samples/(spf*sz))*spf;
   const fin=Array.from({length:c.channels},()=>new Float32Array(spf));
   let x=0,nbFrame=0,srcOffset=0,consumed=0;
   while(x<sz){
    limits.signal?.throwIfAborted();
    let acc=0,dst=0;
    while(nbFrame<frames.length){
     const cur=frames[nbFrame]!,curSamples=cur[0]!.length;let count=0;
     if(acc<spf){
      count=Math.min(spf-acc,curSamples-srcOffset);acc+=count;
      for(let ch=0;ch<c.channels;ch++)fin[ch]!.set(cur[ch]!.subarray(srcOffset,srcOffset+count),dst);
     }
     srcOffset+=count;dst+=count;
     if(curSamples<=srcOffset){nbFrame++;srcOffset=0;}
     if(acc===spf)break;
    }
    for(let ch=0;ch<c.channels;ch++)s.runFft(ch,fin[ch]!,spf);
    s.accumulateMagnitudes();
    consumed+=spf;
    if(consumed>=spb){
     const scale=f(1/Math.trunc(consumed/spf));
     for(let ch=0;ch<c.channels;ch++){const m=s.magnitudes[ch]!;for(let y=0;y<s.rows;y++)m[y]=f(m[y]!*scale);}
     s.plotColumn();s.advance();
     consumed=0;x++;
     for(let ch=0;ch<c.channels;ch++)s.magnitudes[ch]!.fill(0);
    }
   }
   frames.length=0;
   if(d.legend)s.drawLegend(BigInt(samples));
   return {data:s.pic.bytes(),pts:0n,duration:1n};
  }
 };
}
