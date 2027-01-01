// SPDX-License-Identifier: LGPL-2.1-or-later
// Pad geometry, colour setup and fill/copy rectangles adapted from pinned FFmpeg libavfilter/vf_pad.c
// (config_input, filter_frame), libavfilter/drawutils.c (ff_draw_init2, ff_draw_color, ff_fill_rectangle,
// ff_copy_rectangle2, ff_draw_round_to_sub, ff_draw_supported_pixel_formats), libavfilter/colorspace.c
// (ff_fill_rgb2yuv_table, ff_matrix_mul_3x3_vec) and libavutil/mathematics.c av_rescale_rnd at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8. See ../NOTICE-PAD.
import {compileExpression,pixelLayout,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational,VideoFrameData} from '@edge-ffmpeg/avutil';
import {VideoFilterParseError} from './video-ops/descriptor.js';
/** ff_draw_supported_pixel_formats(0) of the pinned build in AVPixelFormat order: every format ff_draw_init accepts. */
export const padNativePixelFormats:readonly string[]=Object.freeze('yuv420p rgb24 bgr24 yuv422p yuv444p yuv410p yuv411p gray yuvj420p yuvj422p yuvj444p nv12 nv21 argb rgba abgr bgra gray16le yuv440p yuvj440p yuva420p rgb48le yuv420p16le yuv422p16le yuv444p16le ya8 bgr48le yuv420p9le yuv420p10le yuv422p10le yuv444p9le yuv444p10le yuv422p9le gbrp gbrp9le gbrp10le gbrp16le yuva422p yuva444p yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva420p16le yuva422p16le yuva444p16le nv16 nv20le ya16le gbrap gbrap16le 0rgb rgb0 0bgr bgr0 yuv420p12le yuv420p14le yuv422p12le yuv422p14le yuv444p12le yuv444p14le gbrp12le gbrp14le yuvj411p yuv440p10le yuv440p12le p010le gbrap12le gbrap10le gray12le gray10le p016le gray9le gray14le yuva422p12le yuva444p12le nv24 nv42 p210le p410le p216le p416le vuya vuyx p012le p212le p412le gbrap14le ayuv uyva vyu444 yuv444p10msble yuv444p12msble gbrp10msble gbrp12msble'.split(' '));
/** Per-format draw context: plane pixel steps and chroma shifts, and each descriptor component's plane and byte offset (R, G, B, A for RGB; Y, U, V, A otherwise). */
export interface DrawFormat {readonly rgb:boolean;readonly fullRange?:boolean;readonly hsub:number;readonly vsub:number;readonly planes:readonly {readonly step:number;readonly hsub:number;readonly vsub:number}[];readonly components:readonly (readonly [plane:number,offset:number])[]}
const plane=(step:number,hsub=0,vsub=0)=>({step,hsub,vsub});
const yuv=(hsub:number,vsub:number,alpha:boolean):DrawFormat=>({rgb:false,hsub,vsub,planes:[plane(1),plane(1,hsub,vsub),plane(1,hsub,vsub),...alpha?[plane(1)]:[]],components:[[0,0],[1,0],[2,0],...alpha?[[3,0] as const]:[]]});
const packed=(order:readonly number[]):DrawFormat=>({rgb:true,hsub:0,vsub:0,planes:[plane(order.length)],components:order.map(offset=>[0,offset] as const)});
/** The certified eight-bit layouts: every other ff_draw format is refused at plan time. */
const draws:Readonly<Record<string,DrawFormat>>={
 // The negotiated gray link carries full (JPEG) range in the pinned build, so ff_draw_color skips the MPEG scaling.
 gray:{rgb:false,fullRange:true,hsub:0,vsub:0,planes:[plane(1)],components:[[0,0]]},
 yuv420p:yuv(1,1,false),yuv422p:yuv(1,0,false),yuv444p:yuv(0,0,false),yuva420p:yuv(1,1,true),
 nv12:{rgb:false,hsub:1,vsub:1,planes:[plane(1),plane(2,1,1)],components:[[0,0],[1,0],[1,1]]},
 rgb24:packed([0,1,2]),bgr24:packed([2,1,0]),rgba:packed([0,1,2,3]),bgra:packed([2,1,0,3])
};
export const padPixelFormats:readonly string[]=Object.freeze(Object.keys(draws));
export const padVariables=['in_w','iw','in_h','ih','out_w','ow','out_h','oh','x','y','a','sar','dar','hsub','vsub'] as const;
const OW=4,OH=6,X=8,Y=9;
export interface VideoPadSettings {readonly width:string;readonly height:string;readonly x:string;readonly y:string;readonly color:readonly [number,number,number,number];readonly aspect:{readonly num:number;readonly den:number}}
/** Configured link: output size, the input placement, the subsampling-rounded input size and the colour bytes of each plane. */
export interface VideoPadGeometry {readonly format:string;readonly inputWidth:number;readonly inputHeight:number;readonly width:number;readonly height:number;readonly x:number;readonly y:number;readonly inWidth:number;readonly inHeight:number;readonly fill:readonly (readonly number[])[]}
const native=(message:string)=>new VideoFilterParseError(message,234,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** C (int) conversion of a double: arm64 fcvtzs saturates (NaN gives 0); x86-64 cvttsd2si gives INT_MIN for NaN and out-of-range values. */
export function padIntConversion(value:number,profile:ExpressionNumericProfile):number{
 if(Number.isNaN(value))return profile==='linux-x64'?-2147483648:0;
 if(value>=2147483648)return profile==='linux-x64'?-2147483648:2147483647;
 if(value<=-2147483649)return -2147483648;
 return Math.trunc(value)|0;
}
/** av_rescale_rnd(a, b, c, AV_ROUND_NEAR_INF) for 32-bit a, b, c, with its INT64_MIN result for c <= 0 or b < 0. */
function rescale(a:bigint,b:bigint,c:bigint):bigint{
 if(c<=0n||b<0n)return -(1n<<63n);
 if(a<0n)return -rescale(-a,b,c);
 return (a*b+c/2n)/c;
}
/** Native expression failures: syntax errors are Native EINVAL, while limits of the TypeScript evaluator and functions it does not implement are refusals. */
function evaluator(text:string,profile:ExpressionNumericProfile,constants:readonly string[]=padVariables):((values:Float64Array)=>number)|null{
 try{return compileExpression(text,{numericProfile:profile,constants})as (values:Float64Array)=>number;}
 catch(error){
  const message=error instanceof Error?error.message:'';
  if(message==='Expression length or NUL'&&text!=='')throw refusal('pad expressions longer than 256 characters are not implemented');
  if(/limit|bound|budget/.test(message))throw refusal('pad expression exceeds the implemented evaluator limits');
  if(message==='Unsupported expression token or function'&&/[A-Za-z_]\w*\(/.test(text))throw refusal(`pad expression '${text}' uses a function that is not implemented`);
  return null;
 }
}
/** Validates expression syntax at parse time with the pinned profile: w and h are evaluated before x and y exist, and x and y before their own first assignment, which native reads uninitialized. */
export function checkPadExpressions(settings:Pick<VideoPadSettings,'width'|'height'|'x'|'y'>,profile:ExpressionNumericProfile):void{
 for(const text of [settings.width,settings.height,settings.x,settings.y])evaluator(text,profile);
 const early=padVariables.filter(name=>name!=='x'&&name!=='y');
 for(const text of [settings.width,settings.height])if(evaluator(text,profile)&&!evaluator(text,profile,early))throw refusal(`pad width and height expressions reading x or y are not implemented: '${text}'`);
 // The first x evaluation reads y before y exists; its result matters only when y reads x back.
 const reads=(text:string,name:string)=>evaluator(text,profile)!==null&&evaluator(text,profile,padVariables.filter(variable=>variable!==name))===null;
 if(reads(settings.x,'y')&&reads(settings.y,'x'))throw refusal('pad x and y expressions reading each other are not implemented');
 // The first x evaluation reads x, and the only y evaluation reads y, before either is assigned.
 if(reads(settings.x,'x'))throw refusal(`pad x expressions reading x are not implemented: '${settings.x}'`);
 if(reads(settings.y,'y'))throw refusal(`pad y expressions reading y are not implemented: '${settings.y}'`);
}
export function padDrawFormat(format:string):DrawFormat{const draw=draws[format];if(!draw)throw refusal(`pad pixel format ${format} is not implemented`);return draw;}
/** ff_draw_color for the negotiated link colour properties: BT.601 (SMPTE 170M) luma with MPEG range for YUV and full range for gray, identity and full range for RGB. */
export function padColorBytes(format:string,rgba:readonly [number,number,number,number]):readonly (readonly number[])[]{return drawColorBytes(padDrawFormat(format),rgba);}
/** ff_draw_color for one draw context (the colour conversion of padColorBytes). */
export function drawColorBytes(draw:DrawFormat,rgba:readonly [number,number,number,number]):readonly (readonly number[])[]{
 const rgbad=rgba.map(value=>value/255.),yuvad=[0,0,0,rgbad[3]!];
 if(draw.rgb){yuvad[0]=rgbad[0]!;yuvad[1]=rgbad[1]!;yuvad[2]=rgbad[2]!;}
 else{
  // ff_fill_rgb2yuv_table with AVR(0.299), AVR(0.587), AVR(0.114) through av_q2d.
  const cr=29900/100000,cg=58700/100000,cb=11400/100000,bscale=0.5/(cb-1.0),rscale=0.5/(cr-1.0);
  const matrix=[[cr,cg,cb],[bscale*cr,bscale*cg,0.5],[0.5,rscale*cg,rscale*cb]] as const;
  for(let m=0;m<3;m++)yuvad[m]=rgbad[0]!*matrix[m]![0]+rgbad[1]!*matrix[m]![1]+rgbad[2]!*matrix[m]![2];
  for(let i=0;i<3;i++){const chroma=i>0;if(draw.fullRange){if(chroma)yuvad[i]=yuvad[i]!+0.5;}else{yuvad[i]=yuvad[i]!*((chroma?224.:219.)/255.);yuvad[i]=yuvad[i]!+(chroma?128.:16.)/255.;}}
 }
 const planes=draw.planes.map(p=>new Array<number>(p.step).fill(0));
 for(const [index,[planeIndex,offset]]of draw.components.entries())planes[planeIndex]![offset]=Math.trunc(yuvad[index]!*255+0.5)&255;
 return Object.freeze(planes.map(bytes=>Object.freeze(bytes)));
}
/**
 * config_input with eval=init: w, h, then w again, the zero fallbacks, the aspect adjustment, x, y, then x again,
 * the centring fallback, ff_draw_round_to_sub and Native's two configuration errors. sampleAspectRatio is the link SAR (0/1 when unset).
 */
export function configurePad(settings:VideoPadSettings,input:{readonly format:string;readonly width:number;readonly height:number;readonly sampleAspectRatio?:Rational|undefined},profile:ExpressionNumericProfile):VideoPadGeometry{
 const draw=padDrawFormat(input.format),iw=input.width,ih=input.height,sar=input.sampleAspectRatio??{num:0n,den:1n};
 const values=new Float64Array(padVariables.length);
 values[0]=values[1]=iw;values[2]=values[3]=ih;values[4]=values[5]=values[6]=values[7]=NaN;
 // var_values x and y are uninitialized until evaluated; checkPadExpressions refuses expressions that read them before then.
 values[X]=values[Y]=NaN;
 values[10]=iw/ih;values[11]=sar.num?Number(sar.num)/Number(sar.den):1;values[12]=values[10]!*values[11]!;values[13]=1<<draw.hsub;values[14]=1<<draw.vsub;
 const evaluate=(text:string)=>{const compiled=evaluator(text,profile);return compiled?compiled(values):NaN;};
 const required=(text:string)=>{const value=evaluate(text);if(Number.isNaN(value))throw native(`Error when evaluating the expression '${text}'`);return value;};
 let res=evaluate(settings.width),w=padIntConversion(res,profile);values[OW]=values[OW+1]=res;
 res=required(settings.height);let h=padIntConversion(res,profile);values[OH]=values[OH+1]=res;
 if(!h){h=ih;values[OH]=values[OH+1]=ih;}
 res=required(settings.width);w=padIntConversion(res,profile);values[OW]=values[OW+1]=res;
 if(!w){w=iw;values[OW]=values[OW+1]=iw;}
 if(settings.aspect.num&&settings.aspect.den){
  // av_div_q(aspect, sar) = av_reduce(aspect.num * sar.den, aspect.den * sar.num, INT_MAX).
  const adjusted=reduceBoundedRational(BigInt(settings.aspect.num)*sar.den,BigInt(settings.aspect.den)*sar.num);
  const scaled=rescale(BigInt(w),adjusted.den,adjusted.num);
  if(BigInt(h)<scaled){h=padIntConversion(Number(scaled),profile);values[OH]=values[OH+1]=Number(scaled);}
  else{const widened=rescale(BigInt(h),adjusted.num,adjusted.den);w=padIntConversion(Number(widened),profile);values[OW]=values[OW+1]=Number(widened);}
 }
 res=evaluate(settings.x);let x=padIntConversion(res,profile);values[X]=res;
 res=required(settings.y);let y=padIntConversion(res,profile);values[Y]=res;
 res=required(settings.x);x=padIntConversion(res,profile);values[X]=res;
 if(x<0||(x+iw|0)>w){x=Math.trunc((w-iw|0)/2);values[X]=x;}
 if(y<0||(y+ih|0)>h){y=Math.trunc((h-ih|0)/2);values[Y]=y;}
 const round=(value:number,shift:number)=>shift?(value>>shift)<<shift:value;
 w=round(w,draw.hsub);h=round(h,draw.vsub);
 if(w<iw||h<ih)throw native('Padded dimensions cannot be smaller than input dimensions.');
 x=round(x,draw.hsub);y=round(y,draw.vsub);
 const inWidth=round(iw,draw.hsub),inHeight=round(ih,draw.vsub);
 if(x<0||y<0||w<=0||h<=0||(x>>>0)+iw>(w>>>0)||(y>>>0)+ih>(h>>>0))throw native(`Input area ${x}:${y}:${x+iw|0}:${y+ih|0} not within the padded area 0:0:${w}:${h} or zero-sized`);
 return Object.freeze({format:input.format,inputWidth:iw,inputHeight:ih,width:w,height:h,x,y,inWidth,inHeight,fill:padColorBytes(input.format,settings.color)});
}
export interface VideoPadOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
const ceilShift=(value:number,shift:number)=>-(-value>>shift);
type Layout=ReturnType<typeof pixelLayout>;
const planeOffset=(output:Layout,draw:DrawFormat,index:number,x:number,y:number)=>output.planes[index]!.offset+(y>>draw.planes[index]!.vsub)*output.planes[index]!.rowBytes+(x>>draw.planes[index]!.hsub)*draw.planes[index]!.step;
/** ff_fill_rectangle on packed plane storage: a plane with no rows ends the whole fill, as in Native. */
export function fillRectangle(data:Uint8Array,output:Layout,draw:DrawFormat,colors:readonly (readonly number[])[],x0:number,y0:number,w:number,h:number,signal?:AbortSignal):void{
 for(const [index,p]of draw.planes.entries()){
  const hp=ceilShift(h,p.vsub),wp=ceilShift(w,p.hsub);if(!hp)return;
  const color=colors[index]!,start=planeOffset(output,draw,index,x0,y0),stride=output.planes[index]!.rowBytes;
  for(let x=0;x<wp;x++)for(let c=0;c<p.step;c++)data[start+x*p.step+c]=color[c]!;
  for(let y=1;y<hp;y++){if((y&255)===0)signal?.throwIfAborted();data.copyWithin(start+y*stride,start,start+wp*p.step);}
 }
}
/**
 * ff_get_video_buffer and ff_fill_rectangle(0, 0, w, h) over the whole frame (vf_tpad.c add mode): a new frame of the
 * certified format with every plane in the ff_draw_color bytes of padColorBytes. pts is unset; the caller stamps it.
 */
export function padFilledFrame(format:string,width:number,height:number,fill:readonly (readonly number[])[],options:VideoPadOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const draw=padDrawFormat(format),output=pixelLayout(format,width,height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||output.bytes>maxFrameBytes)throw new Error('Filled frame exceeds allocation limit');
 if(fill.length!==draw.planes.length||output.planes.length!==draw.planes.length)throw new Error('Invalid fill plane count');
 const data=new Uint8Array(output.bytes);
 fillRectangle(data,output,draw,fill,0,0,width,height,signal);
 return {width,height,pixelFormat:output.pixelFormat,planes:output.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:output.planes.map(p=>p.rowBytes),pts:null,metadata:{}};
}
/** filter_frame on a copied frame: top bar, bottom bar, left border, the input copy, then the right border. One owned output frame per input frame. */
export function padVideoFrame(frame:VideoFrameData,geometry:VideoPadGeometry,options:VideoPadOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const draw=padDrawFormat(geometry.format),input=pixelLayout(frame.pixelFormat,frame.width,frame.height),output=pixelLayout(geometry.format,geometry.width,geometry.height);
 if(input.pixelFormat!==geometry.format||frame.width!==geometry.inputWidth||frame.height!==geometry.inputHeight)throw new Error('Pad frame does not match the configured input link');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||output.bytes>maxFrameBytes)throw new Error('Pad frame exceeds allocation limit');
 if(frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length||draw.planes.length!==input.planes.length||geometry.fill.length!==draw.planes.length)throw new Error('Invalid pad plane count');
 for(const [index,layout]of input.planes.entries()){
  const storage=frame.planes[index],stride=frame.linesizes[index];
  if(!(storage instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<layout.rowBytes||BigInt(storage.length)<BigInt(stride!)*BigInt(layout.height-1)+BigInt(layout.rowBytes))throw new Error('Invalid pad plane stride or storage');
 }
 const data=new Uint8Array(output.bytes),strides=output.planes.map(p=>p.rowBytes);
 const at=(index:number,x:number,y:number)=>planeOffset(output,draw,index,x,y);
 const fill=(x0:number,y0:number,w:number,h:number)=>fillRectangle(data,output,draw,geometry.fill,x0,y0,w,h,signal);
 const {x,y,width:w,height:h,inWidth,inHeight}=geometry;
 if(y)fill(0,0,w,y);
 if(h>y+inHeight)fill(0,y+inHeight,w,h-y-inHeight);
 fill(0,y,x,frame.height);
 // ff_copy_rectangle2 from (0, 0) of the input to (x, y).
 for(const [index,p]of draw.planes.entries()){
  const wp=ceilShift(frame.width,p.hsub)*p.step,hp=ceilShift(frame.height,p.vsub),start=at(index,x,y),source=frame.planes[index]!,stride=frame.linesizes[index]!;
  for(let row=0;row<hp;row++){if((row&255)===0)signal?.throwIfAborted();data.set(source.subarray(row*stride,row*stride+wp),start+row*strides[index]!);}
 }
 fill(x+inWidth,y,w-x-inWidth,frame.height);
 signal?.throwIfAborted();
 return {width:w,height:h,pixelFormat:output.pixelFormat,planes:output.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:[...strides],pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
