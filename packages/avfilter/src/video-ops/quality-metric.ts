// SPDX-License-Identifier: LGPL-2.1-or-later
// Shared option, framesync, plane-geometry and printf helpers of the psnr and ssim ports (pinned libavfilter/vf_psnr.c,
// vf_ssim.c, framesync.c and drawutils.c ff_fill_rgba_map). See ../../NOTICE-PSNR-SSIM.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterIntegerOption} from '../activation/integer-option.js';
import {dualInputFrameSyncLayout,frameSyncTimeBase} from '../framesync-core.js';
import type {FrameSyncLayout,FrameSyncOptions} from '../framesync-core.js';
import type {FilterOption} from '../video-syntax.js';
import {filterBoolean} from './options.js';
import {VideoFilterParseError} from './descriptor.js';
import type {VideoShape,VideoJoinContext} from './descriptor.js';
export const defaultFrameSyncOptions:FrameSyncOptions=Object.freeze({eofAction:'repeat',shortest:false,repeatlast:true,tsSyncMode:'default'});
/** Applies one FRAMESYNC_DEFINE_CLASS child option (eof_action, shortest, repeatlast, ts_sync_mode); false for any other key. */
export function applyFrameSyncOption(target:{eofAction:FrameSyncOptions['eofAction'];shortest:boolean;repeatlast:boolean;tsSyncMode:FrameSyncOptions['tsSyncMode']},option:FilterOption,filter:string):boolean{
 const fail=(error:unknown):never=>{throw optionFailure(filter,option.key,error);};
 if(option.key==='eof_action'){let value=0;try{value=filterIntegerOption(option.value,{min:0,max:2,defaultValue:0,constants:{repeat:0,endall:1,pass:2}});}catch(error){fail(error);}target.eofAction=(['repeat','endall','pass'] as const)[value]!;return true;}
 if(option.key==='ts_sync_mode'){let value=0;try{value=filterIntegerOption(option.value,{min:0,max:1,defaultValue:0,constants:{default:0,nearest:1}});}catch(error){fail(error);}target.tsSyncMode=value?'nearest':'default';return true;}
 if(option.key==='shortest'||option.key==='repeatlast'){let value=false;try{value=filterBoolean(option.value);}catch(error){fail(error);}target[option.key]=value;return true;}
 return false;
}
export function frameSyncLayout(options:FrameSyncOptions):FrameSyncLayout{return dualInputFrameSyncLayout(options);}
/** ff_fill_rgba_map for the planar RGB members: plane index of R, G, B, A. */
const planarRgbMap=[2,0,1,3] as const;
/** config_input_ref geometry of one negotiated format: components, is_rgb with rgba_map, AV_CEIL_RSHIFT plane sizes. */
export interface MetricGeometry {readonly pixelFormat:string;readonly components:number;readonly rgb:boolean;readonly map:readonly number[];readonly widths:readonly number[];readonly heights:readonly number[]}
const componentCount:Readonly<Record<string,number>>={gray:1,yuv420p:3,yuv422p:3,yuv444p:3,yuva420p:4,gbrp:3};
export function metricGeometry(shape:VideoShape,filter:string):MetricGeometry{
 const layout=pixelLayout(shape.format,shape.width,shape.height),components=componentCount[layout.pixelFormat];
 if(components===undefined)throw new Error(`${filter} pixel format ${shape.format} is not implemented`);
 const planes=layout.planes.slice(0,components),rgb=layout.pixelFormat==='gbrp';
 return Object.freeze({pixelFormat:layout.pixelFormat,components,rgb,map:Object.freeze(rgb?[...planarRgbMap]:[0,1,2,3]),widths:Object.freeze(planes.map(plane=>plane.width)),heights:Object.freeze(planes.map(plane=>plane.height))});
}
/** Validates one input frame against the configured geometry and returns its planes and strides. */
export function metricPlanes(frame:VideoFrameData,geometry:MetricGeometry,maxFrameBytes:number,filter:string):{readonly planes:readonly Uint8Array[];readonly strides:readonly number[]}{
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);
 if(layout.pixelFormat!==geometry.pixelFormat||frame.width!==geometry.widths[0]||frame.height!==geometry.heights[0])throw new Error(`${filter} input frame differs from the configured link`);
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error(`Invalid ${filter} plane count`);
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){const data=frame.planes[index],stride=frame.linesizes[index];if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(data.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error(`Invalid ${filter} plane stride or storage`);resident+=BigInt(data.length);}
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||resident>BigInt(maxFrameBytes))throw new Error(`${filter} input plane storage exceeds allocation limit`);
 return {planes:frame.planes.slice(0,geometry.components),strides:frame.linesizes.slice(0,geometry.components)};
}
/** C printf "%.<digits>f" under round-to-nearest, ties to even, exact for every double; inf/nan as macOS libc prints them. */
export function formatFixed(value:number,digits:number):string{
 if(Number.isNaN(value))return 'nan';if(!Number.isFinite(value))return value>0?'inf':'-inf';
 const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);const bits=view.getBigUint64(0),negative=(bits>>63n)!==0n,exponent=Number((bits>>52n)&2047n),fraction=bits&((1n<<52n)-1n);
 const mantissa=exponent?fraction|(1n<<52n):fraction,power=exponent?exponent-1075:-1074,scale=10n**BigInt(digits);
 let scaled=mantissa*scale;if(power>=0)scaled<<=BigInt(power);else{const divisor=1n<<BigInt(-power),quotient=scaled/divisor,remainder=scaled%divisor;scaled=quotient+(remainder*2n>divisor||remainder*2n===divisor&&(quotient&1n)===1n?1n:0n);}
 const text=scaled.toString().padStart(digits+1,'0');return (negative?'-':'')+(digits?text.slice(0,-digits)+'.'+text.slice(-digits):text);
}
/** set_meta's value: the double narrowed to its float parameter, printed "%f". */
export const metadataValue=(value:number)=>formatFixed(Math.fround(value),6);
const P=256n;
/** ln(num/den) for num/den near 1, fixed point with P fractional bits: 2*atanh((num-den)/(num+den)). */
function lnRatio(num:bigint,den:bigint):bigint{const t=((num-den)<<P)/(num+den),t2=(t*t)>>P;let term=t,sum=0n;for(let k=1n;;k+=2n){const add=term/k;if(add===0n)break;sum+=add;term=(term*t2)>>P;}return 2n*sum;}
const LN2=lnRatio(4n,3n)+lnRatio(3n,2n),LN10=3n*LN2+lnRatio(5n,4n);
/** log10 rounded to nearest from a 256-bit evaluation. The reference build calls the darwin libm log10, which is not
 * correctly rounded for every input: about 1.2e-4 of random arguments differ by one ulp in near-halfway cases (V8's
 * Math.log10 differs on about 3%). The filters print the result through a float cast or "%f"/"%0.2f", where one ulp
 * changes the text only at a float or decimal rounding boundary. */
export function log10(x:number):number{
 if(Number.isNaN(x)||x<0)return NaN;if(x===0)return -Infinity;if(x===Infinity)return Infinity;
 const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,x);const bits=view.getBigUint64(0);let exponent=Number((bits>>52n)&2047n),mantissa=bits&((1n<<52n)-1n);
 if(exponent===0)exponent=-1074;else{mantissa|=1n<<52n;exponent-=1075;}
 while(mantissa<(1n<<52n)){mantissa<<=1n;exponent--;}
 let power=BigInt(exponent+52),den=1n<<52n;if(mantissa*mantissa>2n*den*den){den<<=1n;power++;}
 const ln=power*LN2+lnRatio(mantissa,den),negative=ln<0n,quotient=((negative?-ln:ln)<<P)/LN10;if(quotient===0n)return 0;
 const length=quotient.toString(2).length,shift=length-53;let top:bigint;
 if(shift>0){top=quotient>>BigInt(shift);const rest=quotient&((1n<<BigInt(shift))-1n),half=1n<<BigInt(shift-1);if(rest>half||rest===half&&(top&1n))top++;}else top=quotient<<BigInt(-shift);
 const result=Number(top)*2**(shift-Number(P));return negative?-result:result;
}
/** ff_slice_pos. */
export const slicePosition=(total:number,job:number,jobs:number)=>Number(BigInt(total)*BigInt(job)/BigInt(jobs));
/** Filter logging and per-frame statistics sinks shared by the psnr and ssim instances. */
export interface MetricReport {log(level:number,text:string):void;readonly stats:((text:string)=>void)|null}
/** Double fmadd with one rounding; non-finite operands follow IEEE (the product and sum are then exact or NaN/inf). */
export const fma=(a:number,b:number,c:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Number.isFinite(c)?fusedMultiplyAdd(a,b,c,53):a*b+c;
/** config_output's warning when an input link time base differs from the framesync output time base. */
export function warnTimeBases(context:VideoJoinContext,options:FrameSyncOptions):void{
 const bases=context.timeBases;if(!bases||bases.length!==2)return;const output=frameSyncTimeBase(bases,dualInputFrameSyncLayout(options)),differs=(base:{num:bigint;den:bigint})=>base.num*output.den!==output.num*base.den;
 if(differs(bases[0]!)||differs(bases[1]!))context.report?.log?.(context.instance,24,`not matching timebases found between first input: ${bases[0]!.num}/${bases[0]!.den} and second input ${bases[1]!.num}/${bases[1]!.den}, results may be incorrect!\n`);
}
/** Native av_opt_set statuses: ERANGE (222) for an integer outside the option range, EINVAL (234) for an unparsable value or an invalid boolean. */
export function optionFailure(filter:string,key:string,error:unknown):VideoFilterParseError{const message=(error as Error).message;return new VideoFilterParseError(`Invalid ${filter} ${key}: ${message}`,/Integer filter option outside range/.test(message)?222:234);}
