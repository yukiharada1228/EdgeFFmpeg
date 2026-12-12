// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_selectivecolor.c. See ../../NOTICE-SELECTIVECOLOR.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {hexFloatLiteral} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type SelectivecolorStep={readonly name:'selectivecolor';readonly relative:boolean;readonly ranges:readonly {readonly mask:number;readonly kind:number;readonly cmyk:readonly [number,number,number,number]}[]};
/** The pinned pix_fmts in declared order (native-endian names): packed RGB/RGBA at 8/16/64-bit plus the padded-RGB formats. */
export const selectivecolorPixelFormats:readonly string[]=Object.freeze('rgb24 bgr24 rgba bgra argb abgr 0rgb 0bgr rgb0 bgr0 rgb48le bgr48le rgba64le bgra64le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(selectivecolorPixelFormats.filter(executableFormat));
/** ff_fill_rgba_map byte offsets for the six packed eight-bit layouts: component order, alpha last or first. */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({rgb24:[0,1,2,-1],bgr24:[2,1,0,-1],rgba:[0,1,2,3],bgra:[2,1,0,3],argb:[1,2,3,0],abgr:[3,2,1,0]});
const rangeNames=['reds','yellows','greens','cyans','blues','magentas','whites','neutrals','blacks'] as const;
/** scale-function kinds: 0 get_rgb_scale (reds/greens/blues), 1 get_cmy_scale (yellows/cyans/magentas),
 * 2 get_whites_scale8, 3 get_neutrals_scale8, 4 get_blacks_scale8 — the eight-bit register_range branches. */
const scaleKinds:readonly number[]=[0,1,0,1,0,1,2,3,4];
const isSpace=(character:string|undefined)=>character===' '||character==='\t'||character==='\n'||character==='\v'||character==='\f'||character==='\r';
/** One sscanf "%f" conversion: skip whitespace, then the longest strtof subject sequence — inf/infinity,
 * nan(n-char-sequence), hexadecimal float or decimal float — returned as float32. Decimal literals go through
 * binary64 first, so a decimal sitting exactly on a float32 rounding boundary can differ from direct strtof
 * rounding; crafted midpoints only. */
function scanFloat(text:string,position:number):{readonly value:number;readonly next:number}|null{
 let i=position;while(i<text.length&&isSpace(text[i]))i++;
 const sign=text[i]==='-'?-1:1;if(text[i]==='+'||text[i]==='-')i++;
 const tail=text.slice(i);
 const special=/^(?:inf(?:inity)?|nan(?:\([^)]*\))?)/i.exec(tail);
 if(special){const literal=special[0],value=/^nan/i.test(literal)?NaN:/^inf/i.test(literal)?sign*Infinity:NaN;return {value:Math.fround(value),next:i+literal.length};}
 const hex=/^0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?/.exec(tail);
 if(hex){try{return {value:Math.fround(hexFloatLiteral((sign<0?'-':'')+hex[0],'linux-x64')),next:i+hex[0].length};}catch{return null;}}
 const decimal=/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(tail);
 if(decimal)return {value:Math.fround(sign*Number(decimal[0])),next:i+decimal[0].length};
 return null;
}
/** sscanf(text,"%f %f %f %f"): up to four conversions; the first failure stops the scan and the rest stay zero. */
const scanCmyk=(text:string):readonly [number,number,number,number]=>{
 const values:[number,number,number,number]=[0,0,0,0];let position=0;
 for(let index=0;index<4;index++){const scanned=scanFloat(text,position);if(!scanned)break;values[index]=scanned.value;position=scanned.next;}
 return values;
};
/** config_input: every range with any nonzero CMYK component registers in declaration order, each component
 * range-checked against [-1,1] (NaN passes, as in native). psfile is refused: no filesystem here. */
export function parseSelectivecolorOptions(options:string|null):SelectivecolorStep{
 let relative=false;const cmyk:string[]=[];
 for(const option of filterOptions(options,['correction_method',...rangeNames,'psfile'])){
  if(option.key==='correction_method'){try{relative=filterIntegerOption(option.value,{min:0,max:1,defaultValue:0,constants:{absolute:0,relative:1}})===1;}catch(error){throw new VideoFilterParseError(`Invalid selectivecolor correction_method: ${(error as Error).message}`);}}
  else if((rangeNames as readonly string[]).includes(option.key))cmyk[rangeNames.indexOf(option.key as (typeof rangeNames)[number])]=option.value;
  else if(option.key==='psfile')throw new VideoFilterParseError('Selectivecolor psfile loading is not implemented');
  else if(option.key==='enable')throw new VideoFilterParseError('Selectivecolor timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported selectivecolor option');
 }
 const ranges:{mask:number;kind:number;cmyk:readonly [number,number,number,number]}[]=[];
 for(const [index,name]of rangeNames.entries()){
  const text=cmyk[index];if(text===undefined)continue;
  const adjust=scanCmyk(text);
  if(adjust[0]||adjust[1]||adjust[2]||adjust[3]){
   for(const value of adjust)if(value!<-1||value>1)throw new VideoFilterParseError(`Invalid selectivecolor ${name} adjustments (${adjust.join(' ')}). Settings must be set in [-1;1] range`);
   ranges.push(Object.freeze({mask:1<<index,kind:scaleKinds[index]!,cmyk:Object.freeze(adjust) as readonly [number,number,number,number]}));
  }
 }
 return Object.freeze({name:'selectivecolor',relative,ranges:Object.freeze(ranges)});
}
const f=Math.fround;
/** mid_pred() of libavcodec/mathops.h: the median of three ints. */
const mid=(a:number,b:number,c:number)=>a>b?(b>c?b:a>c?c:a):(a>c?a:b>c?c:b);
/** lrintf: round half to even; NaN has no defined native result and maps to 0 here (monochrome precedent). */
const lrintf=(value:number)=>{if(Number.isNaN(value))return 0;const floor=Math.floor(value),diff=value-floor;return diff>0.5||diff===0.5&&floor%2!==0?floor+1:floor;};
const clip8=(value:number)=>value<0?0:value>255?255:value;
const INV255=f(1/255);
/** comp_adjust(): float32 ops, av_clipf clamp, float32 multiply by the int scale, lrintf. */
const compAdjust=(weight:number,value:number,adjust:number,k:number,relative:boolean)=>{
 const min=-value,max=f(1-value);
 let res=f(f(f(-1-adjust)*k)-adjust);
 if(relative)res=f(res*max);
 const clipped=res>max?max:res<min?min:res;
 return lrintf(f(clipped*weight));
};
/** get_*_scale of the eight-bit register_range variants; returns the int scale (may be <=0, filtered by the caller). */
const rangeScale=(kind:number,r:number,g:number,b:number,minColor:number,maxColor:number)=>{
 const median=mid(r,g,b);
 switch(kind){
  case 0:return maxColor-median;
  case 1:return median-minColor;
  case 2:return (minColor<<1)-255;
  case 3:return (510-(Math.abs((maxColor<<1)-255)+Math.abs((minColor<<1)-255))+1)>>1;
  default:return 255-(maxColor<<1);
 }
};
export function selectivecolorVideoFrame(frame:VideoFrameData,step:SelectivecolorStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),map=packedMaps[layout.pixelFormat];
 if(!map||!executable.includes(layout.pixelFormat)||layout.planes.length!==1)throw new Error('Selectivecolor pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Selectivecolor frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid selectivecolor plane count');
 const input=frame.planes[0],stride=frame.linesizes[0]!;
 if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<layout.planes[0]!.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(frame.height-1)+BigInt(layout.planes[0]!.rowBytes))throw new Error('Invalid selectivecolor plane stride or storage');
 if(BigInt(input.length)>BigInt(maxFrameBytes))throw new Error('Selectivecolor input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid selectivecolor timestamp time base');
 const [ro,go,bo,ao]=map,stepBytes=layout.planes[0]!.rowBytes/frame.width,out=new Uint8Array(layout.bytes),luma=layout.planes[0]!;
 const hasAlpha=stepBytes===4;
 for(let y=0;y<frame.height;y++){
  signal?.throwIfAborted();
  const srcBase=y*stride,outBase=y*luma.rowBytes;
  for(let x=0;x<frame.width;x++){
   const base=srcBase+x*stepBytes,o=outBase+x*stepBytes;
   const r=input[base+ro]!,g=input[base+go]!,b=input[base+bo]!;
   const minColor=Math.min(r,g,b),maxColor=Math.max(r,g,b);
   const isWhite=r>128&&g>128&&b>128?1:0,isNeutral=(r||g||b)&&(r!==maxColor||g!==maxColor||b!==maxColor)?1:0,isBlack=r<128&&g<128&&b<128?1:0;
   const flags=(r===maxColor?1:0)|(r===minColor?8:0)|(g===maxColor?4:0)|(g===minColor?32:0)|(b===maxColor?16:0)|(b===minColor?2:0)|isWhite<<6|isNeutral<<7|isBlack<<8;
   const rnorm=f(r*INV255),gnorm=f(g*INV255),bnorm=f(b*INV255);
   let adjustR=0,adjustG=0,adjustB=0;
   for(const range of step.ranges){
    if(flags&range.mask){
     const weight=rangeScale(range.kind,r,g,b,minColor,maxColor);
     if(weight>0){const [adjC,adjM,adjY,k]=range.cmyk;
      adjustR+=compAdjust(weight,rnorm,adjC,k,step.relative);
      adjustG+=compAdjust(weight,gnorm,adjM,k,step.relative);
      adjustB+=compAdjust(weight,bnorm,adjY,k,step.relative);}
    }
   }
   out[o+ro]=clip8(r+adjustR);out[o+go]=clip8(g+adjustG);out[o+bo]=clip8(b+adjustB);
   if(hasAlpha)out[o+ao]=input[base+ao]!;
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= timelines are refused; native declares TIMELINE_GENERIC but no process_command, so runtime commands fail there too. */
export const selectivecolorOperator=defineVideoOperator<SelectivecolorStep>({name:'selectivecolor',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=rgb24,selectivecolor=reds=0.2','format=rgba,selectivecolor=correction_method=relative:whites=0.1','format=bgr24,selectivecolor=neutrals=0.1:greens=-0.2'],
 parse:(token:FilterToken)=>singlePad(parseSelectivecolorOptions(token.options)),
 formats:()=>selectivecolorPixelFormats,
 frame:(frame,step,options)=>selectivecolorVideoFrame(frame,step,options)});
