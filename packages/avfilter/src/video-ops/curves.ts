// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_curves.c and libavutil/eval.c av_strtod. See ../../NOTICE-CURVES.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {hexFloatLiteral,pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type CurvesInterpolation='natural'|'pchip';
/** One key point as parse_points_str stores it: two av_strtod doubles in [0,1]. */
export interface CurvesKeyPoint {readonly x:number;readonly y:number}
/** points: the red, green, blue and master point strings after curves_init (null when unset); luts: the eight-bit
 * red, green and blue graphs with the master curve already composed, as config_input leaves them. */
export type CurvesStep={readonly name:'curves';readonly interp:CurvesInterpolation;readonly points:readonly [string|null,string|null,string|null,string|null];readonly luts:readonly [readonly number[],readonly number[],readonly number[]]};
/** The pinned pix_fmts in declared order (native-endian names): packed RGB/RGBA at 8/16-bit, the padded-RGB formats and
 * the GBRP/GBRAP family at 8-16 bits. */
export const curvesPixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le gbrp gbrap gbrp9le gbrp10le gbrap10le gbrp12le gbrap12le gbrp14le gbrp16le gbrap16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(curvesPixelFormats.filter(executableFormat));
/** ff_fill_rgba_map byte offsets for the six packed eight-bit layouts: component order, alpha last or first. */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
/** curves_presets[] in enum order: red, green, blue, master (null where the preset leaves the component unset). */
const presets:readonly (readonly [string|null,string|null,string|null,string|null])[]=Object.freeze([
 [null,null,null,null],
 ['0.129/1 0.466/0.498 0.725/0','0.109/1 0.301/0.498 0.517/0','0.098/1 0.235/0.498 0.423/0',null],
 ['0/0 0.25/0.156 0.501/0.501 0.686/0.745 1/1','0/0 0.25/0.188 0.38/0.501 0.745/0.815 1/0.815','0/0 0.231/0.094 0.709/0.874 1/1',null],
 [null,null,null,'0/0 0.5/0.4 1/1'],
 [null,null,null,'0/0 0.149/0.066 0.831/0.905 0.905/0.98 1/1'],
 [null,null,null,'0/0 0.4/0.5 1/1'],
 [null,null,null,'0/0 0.305/0.286 0.694/0.713 1/1'],
 [null,null,null,'0/0 0.286/0.219 0.639/0.643 1/1'],
 [null,null,null,'0/1 1/0'],
 [null,null,null,'0/0 0.301/0.196 0.592/0.6 0.686/0.737 1/1'],
 ['0/0.11 0.42/0.51 1/0.95','0/0 0.50/0.48 1/1','0/0.22 0.49/0.44 1/0.8',null],
]);
/** The preset_name constants of the INT preset option, in enum order. */
export const curvesPresetNames:readonly string[]=Object.freeze(['none','color_negative','cross_process','darker','increase_contrast','lighter','linear_contrast','medium_contrast','negative','strong_contrast','vintage']);
const presetConstants:Readonly<Record<string,number>>=Object.freeze(Object.fromEntries(curvesPresetNames.map((name,index)=>[name,index])));
/** si_prefixes of libavutil/eval.c: binary and decimal multipliers. */
const siPrefixes:Readonly<Record<string,readonly [number,number]>>={y:[8.271806125530276749e-25,1e-24],z:[8.4703294725430034e-22,1e-21],a:[8.6736173798840355e-19,1e-18],f:[8.8817841970012523e-16,1e-15],p:[9.0949470177292824e-13,1e-12],n:[9.3132257461547852e-10,1e-9],u:[9.5367431640625e-7,1e-6],m:[9.765625e-4,1e-3],c:[9.8431332023036951e-3,1e-2],d:[9.921256574801246e-2,1e-1],h:[1.0159366732596479e2,1e2],k:[1.024e3,1e3],K:[1.024e3,1e3],M:[1.048576e6,1e6],G:[1.073741824e9,1e9],T:[1.099511627776e12,1e12],P:[1.125899906842624e15,1e15],E:[1.152921504606847e18,1e18],Z:[1.1805916207174113e21,1e21],Y:[1.2089258196146292e24,1e24]};
/** av_strtod(numstr,&tail) at `position`: strtoul base 16 when the text starts with 0x/0X, otherwise strtod (leading
 * whitespace, sign, decimal, hexadecimal float, inf/infinity, nan(...)); on success a dB suffix or one SI prefix
 * (optionally binary with i) and then a B suffix. A failed conversion returns 0 and leaves the tail unchanged. */
export function curvesStrtod(text:string,position:number):{readonly value:number;readonly next:number}{
 let value:number,next:number;
 if(text[position]==='0'&&(text[position+1]==='x'||text[position+1]==='X')){
  const digits=/^[0-9a-fA-F]+/.exec(text.slice(position+2));
  if(digits){const integer=BigInt('0x'+digits[0]),max=(1n<<64n)-1n;value=Number(integer>max?max:integer);next=position+2+digits[0].length;}
  else{value=0;next=position+1;}
 }else{
  let start=position;while(start<text.length&&' \t\n\v\f\r'.includes(text[start]!))start++;
  const tail=text.slice(start);
  const hex=/^[+-]?0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?/.exec(tail);
  const decimal=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(tail);
  const special=/^[+-]?(?:infinity|inf|nan(?:\([^)]*\))?)/i.exec(tail);
  const literal=hex??decimal??special;
  if(!literal)return {value:0,next:position};
  next=start+literal[0].length;
  if(hex)value=hexFloatLiteral(hex[0],'darwin-arm64');else if(decimal)value=Number(decimal[0]);else value=/nan/i.test(literal[0])?NaN:literal[0][0]==='-'?-Infinity:Infinity;
 }
 if(text[next]==='d'&&text[next+1]==='B'){value=Math.pow(2,3.32192809488736234787*(value/20));next+=2;}
 else{const prefix=siPrefixes[text[next]??''];if(prefix){if(text[next+1]==='i'){value*=prefix[0];next+=2;}else{value*=prefix[1];next++;}}}
 if(text[next]==='B'){value*=8;next++;}
 return {value,next};
}
/** C %f of the pinned error messages. */
const printF=(value:number)=>Number.isFinite(value)?value.toFixed(6):Number.isNaN(value)?'nan':value<0?'-inf':'inf';
/** fcvtzs to w: truncate toward zero, saturate at the int32 bounds, NaN to 0 (arm64 reference). */
const toInt32=(value:number)=>Number.isNaN(value)?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
/** fcvtzs.2d followed by uzp1.4s: truncate to a saturated int64, then keep the low 32 bits (the vectorised n==2 pchip loop). */
const toInt64Low32=(value:number)=>{
 if(Number.isNaN(value))return 0;if(value>-2147483649&&value<2147483648)return Math.trunc(value);
 const wide=value>=9223372036854775807?(1n<<63n)-1n:value<=-9223372036854775808?-(1n<<63n):BigInt(Math.trunc(value));return Number(BigInt.asIntN(32,wide));
};
/** CLIP(): av_clip_uint8 at eight bits, av_clip_uintp2_c otherwise, on an int. */
const clipBits=(value:number,nbits:number)=>{const max=(1<<nbits)-1;return value<0?0:value>max?max:value;};
/** The reference build contracts these multiply-adds to one fmadd/fmsub (verified in vf_curves.o); non-finite operands,
 * which only arise on degenerate point sets, fall back to the unfused expression. */
const fma=(a:number,b:number,c:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Number.isFinite(c)?fusedMultiplyAdd(a,b,c,53):a*b+c;
/** parse_points_str(): av_strtod x, skip one character, av_strtod y, skip one character, until the string ends. Each
 * coordinate must lie in [0,1]; truncated x*scale must strictly increase. NaN coordinates pass native's range check and
 * reach undefined float-to-int conversions there; they are refused here. */
export function parseCurvesPoints(text:string|null,lutSize:number):readonly CurvesKeyPoint[]{
 const points:CurvesKeyPoint[]=[],scale=lutSize-1;if(text===null)return Object.freeze(points);
 let position=0;
 while(position<text.length){
  const x=curvesStrtod(text,position);position=x.next;if(position<text.length)position++;
  const y=curvesStrtod(text,position);position=y.next;if(position<text.length)position++;
  if(Number.isNaN(x.value)||Number.isNaN(y.value))throw new VideoFilterParseError(`Curves NaN key point coordinates (${printF(x.value)};${printF(y.value)}) are not supported`);
  if(x.value<0||x.value>1||y.value<0||y.value>1)throw new VideoFilterParseError(`Invalid key point coordinates (${printF(x.value)};${printF(y.value)}), x and y must be in the [0;1] range.`);
  const last=points.at(-1);
  if(last&&toInt32(last.x*scale)>=toInt32(x.value*scale))throw new VideoFilterParseError(`Key point coordinates (${printF(last.x)};${printF(last.y)}) and (${printF(x.value)};${printF(y.value)}) are too close from each other or not strictly increasing on the x-axis`);
  points.push(Object.freeze({x:x.value,y:y.value}));
 }
 return Object.freeze(points);
}
/** interpolate(): natural cubic spline over the key points (Rauch/Stockie tridiagonal solve), double math with the
 * reference build's fmsub sites in the solve and fmadd sites in the polynomial evaluation. */
function interpolateNatural(points:readonly CurvesKeyPoint[],nbits:number):Uint16Array{
 const size=1<<nbits,scale=size-1,y=new Uint16Array(size),n=points.length,clip=(value:number)=>clipBits(toInt32(value),nbits);
 if(n===0){for(let i=0;i<size;i++)y[i]=i;return y;}
 if(n===1){y.fill(clip(points[0]!.y*scale));return y;}
 const h=new Float64Array(n-1),r=new Float64Array(n),below=new Float64Array(n),main=new Float64Array(n),above=new Float64Array(n);
 for(let i=0;i<n-1;i++)h[i]=points[i+1]!.x-points[i]!.x;
 for(let i=1;i<n-1;i++){const yp=points[i-1]!.y,yc=points[i]!.y,yn=points[i+1]!.y;r[i]=6*((yn-yc)/h[i]!-(yc-yp)/h[i-1]!);}
 main[0]=1;main[n-1]=1;
 for(let i=1;i<n-1;i++){below[i]=h[i-1]!;main[i]=2*(h[i-1]!+h[i]!);above[i]=h[i]!;}
 for(let i=1;i<n;i++){
  const den=fma(-below[i]!,above[i-1]!,main[i]!),k=den?1/den:1;
  above[i]=above[i]!*k;r[i]=fma(-below[i]!,r[i-1]!,r[i]!)*k;
 }
 for(let i=n-2;i>=0;i--)r[i]=fma(-above[i]!,r[i+1]!,r[i]!);
 const first=points[0]!;
 for(let i=0;i<toInt32(first.x*scale);i++)y[i]=clip(first.y*scale);
 for(let i=0;i<n-1;i++){
  const yc=points[i]!.y,yn=points[i+1]!.y,hi=h[i]!,a=yc,b=(yn-yc)/hi-hi*r[i]!/2-hi*(r[i+1]!-r[i]!)/6,c=r[i]!/2,d=(r[i+1]!-r[i]!)/(6*hi);
  const start=toInt32(points[i]!.x*scale),end=toInt32(points[i+1]!.x*scale);
  for(let x=start;x<=end;x++){
   const xx=(x-start)/scale;
   // yy = a + b*xx + c*xx*xx + d*xx*xx*xx, contracted as fmadd(d*xx*xx, xx, fmadd(c*xx, xx, fmadd(b, xx, a))).
   const yy=fma(d*xx*xx,xx,fma(c*xx,xx,fma(b,xx,a)));
   y[x]=clip(yy*scale);
  }
 }
 const last=points[n-1]!;
 for(let i=toInt32(last.x*scale);i<size;i++)y[i]=clip(last.y*scale);
 return y;
}
const sign=(value:number)=>value>0?1:value<0?-1:0;
/** pchip_edge_case(): d = ((2*h0+h1)*m0 - h0*m1)/(h0+h1) with the product difference contracted to one fmadd. */
const pchipEdge=(h0:number,h1:number,m0:number,m1:number)=>{
 let d=fma(2*h0+h1,m0,-(h0*m1))/(h0+h1);
 const mask=sign(d)!==sign(m0),mask2=sign(m0)!==sign(m1)&&Math.abs(d)>3*Math.abs(m0);
 if(mask)d=0;else if(mask2)d=3*m0;
 return d;
};
/** interp_cubic_hermite_half(): f*(3x^2-2x^3) + d*(x^3-x^2); the reference build vectorises it with 3*x2-2*x3 and the
 * outer multiply-add contracted to fmla. */
const hermiteHalf=(x:number,f:number,d:number)=>{const x2=x*x,x3=x2*x;return fma(fma(3,x2,-2*x3),f,d*(x3-x2));};
/** interpolate_pchip(): piecewise monotone cubic Hermite interpolation (Fritsch-Butland derivatives, scipy edge cases). */
function interpolatePchip(points:readonly CurvesKeyPoint[],nbits:number):Uint16Array{
 const size=1<<nbits,scale=size-1,y=new Uint16Array(size),n=points.length,clip=(value:number)=>clipBits(toInt32(value),nbits);
 if(n===0){for(let i=0;i<size;i++)y[i]=i;return y;}
 if(n===1){y.fill(clip(points[0]!.y*scale));return y;}
 const xi=points.map(point=>point.x*scale),fi=points.map(point=>point.y*scale),hi:number[]=[],mi:number[]=[];
 for(let i=0;i<n-1;i++){const val=xi[i+1]!-xi[i]!;hi[i]=val;mi[i]=(fi[i+1]!-fi[i]!)/val;}
 if(n===2){
  const m=mi[0]!,b=fma(-xi[0]!,m,fi[0]!);
  for(let i=0;i<size;i++)y[i]=clipBits(nbits>=8?toInt64Low32(fma(i,m,b)):toInt32(fma(i,m,b)),nbits);
  return y;
 }
 // pchip_find_derivatives(n-1, hi, mi, di)
 const intervals=n-1,di=new Array<number>(n).fill(0);
 for(let i=0;i<intervals-1;i++){
  if(sign(mi[i+1]!)!==sign(mi[i]!)||mi[i+1]===0||mi[i]===0)di[i+1]=0;
  else{const w1=2*hi[i+1]!+hi[i]!,w2=hi[i+1]!+2*hi[i]!;di[i+1]=(w1+w2)/(w1/mi[i]!+w2/mi[i+1]!);}
 }
 di[0]=pchipEdge(hi[0]!,hi[1]!,mi[0]!,mi[1]!);
 di[intervals]=pchipEdge(hi[intervals-1]!,hi[intervals-2]!,mi[intervals-1]!,mi[intervals-2]!);
 let x=0;// uint16_t in native
 if(xi[0]!>0){const yval=clip(fi[0]!);for(;x<xi[0]!;x=(x+1)&0xffff)y[x]=yval;}
 for(let i=0;i<n-1;i++){
  const xi0=xi[i]!,xi1=xi[i+1]!,h=hi[i]!,f0=fi[i]!,f1=fi[i+1]!,d0=di[i]!,d1=di[i+1]!;
  for(;x<xi1;x=(x+1)&0xffff){const xx=(x-xi0)/h;y[x]=clip(hermiteHalf(1-xx,f0,-h*d0)+hermiteHalf(xx,f1,h*d1));}
 }
 if(x&&x<size){const yval=clip(fi[n-1]!);for(;x&&x<size;x=(x+1)&0xffff)y[x]=yval;}
 return y;
}
/** One graph[] entry of config_input: parse the point string at this depth and interpolate. */
export function curvesLut(text:string|null,nbits:number,interp:CurvesInterpolation):Uint16Array{
 if(!Number.isInteger(nbits)||nbits<1||nbits>16)throw new RangeError('Invalid curves depth');
 const points=parseCurvesPoints(text,1<<nbits);
 return interp==='pchip'?interpolatePchip(points,nbits):interpolateNatural(points,nbits);
}
/** config_input's four graphs with the master curve composed into red, green and blue when the master string is set. */
export function curvesGraphs(points:CurvesStep['points'],nbits:number,interp:CurvesInterpolation):readonly [Uint16Array,Uint16Array,Uint16Array]{
 const graphs=points.map(text=>curvesLut(text,nbits,interp)) as [Uint16Array,Uint16Array,Uint16Array,Uint16Array];
 if(points[3]!==null)for(let i=0;i<3;i++){const graph=graphs[i]!;for(let j=0;j<graph.length;j++)graph[j]=graphs[3][graph[j]!]!;}
 return [graphs[0],graphs[1],graphs[2]];
}
/** The av_opt_next shorthand order: aliases sharing an offset are skipped. */
const shorthand=['preset','master','red','green','blue','all','psfile','plot','interp'];
const componentIndex:Readonly<Record<string,number>>={red:0,r:0,green:1,g:1,blue:2,b:2,master:3,m:3};
/** curves_init(): all fills unset red/green/blue, then the preset fills whatever is still unset. psfile needs a
 * filesystem and plot writes a file; both are refused, as are enable= timelines. */
export function parseCurvesOptions(options:string|null):CurvesStep{
 let preset=0,interp=0,all:string|null=null;const points:[string|null,string|null,string|null,string|null]=[null,null,null,null];
 for(const option of filterOptions(options,shorthand)){
  if(option.key==='preset'){try{preset=filterIntegerOption(option.value,{min:0,max:presets.length-1,defaultValue:0,constants:presetConstants});}catch(error){throw new VideoFilterParseError(`Invalid curves preset: ${(error as Error).message}`);}}
  else if(option.key==='interp'){try{interp=filterIntegerOption(option.value,{min:0,max:1,defaultValue:0,constants:{natural:0,pchip:1}});}catch(error){throw new VideoFilterParseError(`Invalid curves interp: ${(error as Error).message}`);}}
  else if(option.key in componentIndex)points[componentIndex[option.key]!]=option.value;
  else if(option.key==='all')all=option.value;
  else if(option.key==='psfile')throw new VideoFilterParseError('Curves psfile loading is not implemented');
  else if(option.key==='plot')throw new VideoFilterParseError('Curves plot output is not implemented');
  else if(option.key==='enable')throw new VideoFilterParseError('Curves timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported curves option');
 }
 if(all!==null)for(let i=0;i<3;i++)points[i]??=all;
 for(let i=0;i<4;i++)points[i]??=presets[preset]![i]!;
 const mode:CurvesInterpolation=interp===1?'pchip':'natural';
 const luts=curvesGraphs(points,8,mode).map(graph=>Object.freeze([...graph])) as unknown as CurvesStep['luts'];
 return Object.freeze({name:'curves',interp:mode,points:Object.freeze(points),luts:Object.freeze(luts)});
}
const validate=(frame:VideoFrameData,layout:Readonly<{bytes:number;planes:readonly {rowBytes:number;height:number}[]}>,maxFrameBytes:number)=>{
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Curves frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid curves plane count');
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index]!;
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||BigInt(input.length)<BigInt(stride)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid curves plane stride or storage');
  if(BigInt(input.length)>BigInt(maxFrameBytes))throw new Error('Curves input plane storage exceeds allocation limit');
 }
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid curves timestamp time base');
};
/** filter_slice_packed / filter_slice_planar at eight bits: each component through its graph, alpha copied. */
export function curvesVideoFrame(frame:VideoFrameData,step:CurvesStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),packed=packedMaps[layout.pixelFormat],planar=layout.pixelFormat==='gbrp';
 if((!packed&&!planar)||!executable.includes(layout.pixelFormat))throw new Error('Curves pixel format is not supported');
 validate(frame,layout,maxFrameBytes);
 const [lr,lg,lb]=step.luts,out=new Uint8Array(layout.bytes);
 if(planar){
  // ff_fill_rgba_map on gbrp: R is data[2], G data[0], B data[1].
  const planes=[[2,lr],[0,lg],[1,lb]] as const;
  for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
   for(const [index,lut]of planes){const plane=layout.planes[index]!,input=frame.planes[index]!,srcBase=y*frame.linesizes[index]!,outBase=plane.offset+y*plane.rowBytes;
    for(let x=0;x<frame.width;x++)out[outBase+x]=lut[input[srcBase+x]!]!;}
  }
 }else{
  const [ro,go,bo,ao]=packed!,plane=layout.planes[0]!,input=frame.planes[0]!,stride=frame.linesizes[0]!,stepBytes=plane.rowBytes/frame.width;
  for(let y=0;y<frame.height;y++){signal?.throwIfAborted();
   const srcBase=y*stride,outBase=y*plane.rowBytes;
   for(let x=0;x<frame.width;x++){
    const base=srcBase+x*stepBytes,o=outBase+x*stepBytes;
    out[o+ro]=lr[input[base+ro]!]!;out[o+go]=lg[input[base+go]!]!;out[o+bo]=lb[input[base+bo]!]!;
    if(stepBytes===4)out[o+ao]=input[base+ao]!;
   }
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines are refused; native declares TIMELINE_GENERIC with process_command, and runtime commands are refused with the unsupported code. */
export const curvesOperator=defineVideoOperator<CurvesStep>({name:'curves',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['curves=preset=vintage','format=rgba,curves=master=0/0.1 0.5/0.6 1/0.9:interp=pchip','format=gbrp,curves=r=0/0 0.3/0.5 1/1:b=0/0.2 1/0.8'],
 parse:(token:FilterToken)=>singlePad(parseCurvesOptions(token.options)),
 formats:()=>curvesPixelFormats,
 frame:(frame,step,options)=>curvesVideoFrame(frame,step,options)});
