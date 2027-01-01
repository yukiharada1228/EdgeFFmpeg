// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorkey.c and libavutil/parseutils.c av_parse_color.
// See ../../NOTICE-COLORKEY and ../../NOTICE-COLORS.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {hexFloatLiteral} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterFloatOption} from './options.js';
import {colorNameLookup} from '@edge-ffmpeg/avutil';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type ColorkeyStep={readonly name:'colorkey'|'colorhold';readonly color:readonly [number,number,number];readonly similarity:number;readonly blend:number};
/** The pinned pix_fmts in declared order (native-endian names): packed RGBA at 8/16-bit. */
export const colorkeyPixelFormats:readonly string[]=Object.freeze('argb rgba abgr bgra rgba64le bgra64le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(colorkeyPixelFormats.filter(executableFormat));
/** ff_fill_rgba_map byte offsets for the four packed eight-bit layouts: component order, alpha last or first. */
const packedMaps:Readonly<Record<string,readonly [number,number,number,number]>>=Object.freeze({argb:[1,2,3,0],rgba:[0,1,2,3],abgr:[3,2,1,0],bgra:[2,1,0,3]});
const isSpace=(character:string|undefined)=>character===' '||character==='\t'||character==='\n'||character==='\v'||character==='\f'||character==='\r';
const isHex=(character:string|undefined)=>character!==undefined&&/[0-9a-fA-F]/.test(character);
/** strtoul base 16: whitespace, optional sign, optional 0x prefix (only before a hex digit), hex digits.
 * Returns the digit span and end index, or null when no conversion is possible (endptr=nptr). */
function scanUintHex(text:string):{readonly digits:string;readonly negative:boolean;readonly end:number}|null{
 let i=0;while(i<text.length&&isSpace(text[i]))i++;
 let negative=false;
 if(text[i]==='+'||text[i]==='-'){negative=text[i]==='-';i++;}
 if(text[i]==='0'&&(text[i+1]==='x'||text[i+1]==='X')&&isHex(text[i+2]))i+=2;
 const digitsStart=i;while(i<text.length&&isHex(text[i]))i++;
 if(i===digitsStart)return null;
 return {digits:text.slice(digitsStart,i),negative,end:i};
}
/** The low 32 bits of the strtoul result, matching the unsigned int narrowing in av_parse_color. */
const uint32=(digits:string,negative:boolean)=>{let value=0;for(const character of digits)value=(value*16+parseInt(character,16))>>>0;return negative?(0x100000000-value)>>>0:value;};
/** strtod: whitespace, sign, infinity/infinity, nan(n-char-sequence), hexadecimal or decimal float.
 * Returns the binary64 value and the end index, or null when no conversion is possible. */
function scanDouble(text:string):{readonly value:number;readonly end:number}|null{
 let i=0;while(i<text.length&&isSpace(text[i]))i++;
 const rest=text.slice(i),sign=rest.startsWith('-')?-1:1,body=rest.replace(/^[+-]/,'');
 const lowered=body.toLowerCase();
 if(lowered.startsWith('infinity'))return {value:sign*Infinity,end:i+(rest.length-body.length)+8};
 if(lowered.startsWith('inf'))return {value:sign*Infinity,end:i+(rest.length-body.length)+3};
 if(lowered.startsWith('nan')){
  let end=i+(rest.length-body.length)+3;
  if(text[end]==='('){let k=end+1;while(k<text.length&&/[A-Za-z0-9_]/.test(text[k]!))k++;if(text[k]===')')end=k+1;}
  return {value:NaN,end};
 }
 const hex=/^0[xX](?:[0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?/.exec(body);
 if(hex)return {value:sign*hexFloatLiteral(hex[0],'linux-x64'),end:i+(rest.length-body.length)+hex[0].length};
 const decimal=/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(body);
 if(decimal)return {value:sign*Number(decimal[0]),end:i+(rest.length-body.length)+decimal[0].length};
 return null;
}
/** av_parse_color for an AV_OPT_TYPE_COLOR option: '#' or '0x' hex prefixes, bare six/eight-digit hex,
 * the 140-entry case-insensitive name table, and an '@' alpha suffix (0x hex or strtod in [0,1]).
 * random/bikeshed are refused: native draws from the random seed, so no byte-exact output exists. */
export function parseAvColor(text:string,filter='colorkey'):readonly [number,number,number,number]{
 const title=filter[0]!.toUpperCase()+filter.slice(1);
 const hexOffset=text[0]==='#'?1:text.startsWith('0x')?2:0;
 const body=text.slice(hexOffset).slice(0,127),at=body.indexOf('@'),name=at<0?body:body.slice(0,at),alpha=at<0?undefined:body.slice(at+1);
 const rgba:[number,number,number,number]=[0,0,0,255];
 if(name.toLowerCase()==='random'||name.toLowerCase()==='bikeshed')throw new VideoFilterParseError(`${title} random colors are not implemented`);
 if(hexOffset||[...name].every(isHex)){
  const scanned=scanUintHex(name);
  if(!scanned||scanned.end!==name.length||(name.length!==6&&name.length!==8))throw new VideoFilterParseError(`Invalid ${filter} color: malformed hex string`);
  const value=uint32(scanned.digits,scanned.negative);
  if(name.length===8){rgba[3]=value&255;const shifted=value>>>8;rgba[0]=shifted>>>16&255;rgba[1]=shifted>>>8&255;rgba[2]=shifted&255;}
  else{rgba[0]=value>>>16&255;rgba[1]=value>>>8&255;rgba[2]=value&255;}
 }else{
  const named=colorNameLookup(name);
  if(!named)throw new VideoFilterParseError(`Invalid ${filter} color: cannot find color '${name}'`);
  rgba[0]=named[0];rgba[1]=named[1];rgba[2]=named[2];
 }
 if(alpha!==undefined){
  let a:number;
  if(alpha.startsWith('0x')){
   const scanned=scanUintHex(alpha);
   if(!scanned||scanned.end!==alpha.length)throw new VideoFilterParseError(`Invalid ${filter} color: malformed alpha`);
   // strtoul saturates at ULONG_MAX; only values <=255 matter, larger results all fail the range check.
   let value=0,overflow=false;for(const character of scanned.digits){value=value*16+parseInt(character,16);if(value>255){overflow=true;break;}}
   if(scanned.negative||overflow)throw new VideoFilterParseError(`Invalid ${filter} color: alpha out of range`);
   a=value;
  }else{
   const scanned=scanDouble(alpha);
   if(!scanned||scanned.end!==alpha.length)throw new VideoFilterParseError(`Invalid ${filter} color: malformed alpha`);
   const normalized=scanned.value,alphaValue=normalized<0||normalized>1?256:255*normalized;
   if(alphaValue>255||alphaValue<0)throw new VideoFilterParseError(`Invalid ${filter} color: alpha out of range`);
   // double -> uint8_t truncation; NaN slips the range checks in native and lands as 0 on arm64.
   a=Number.isNaN(alphaValue)?0:Math.trunc(alphaValue);
  }
  rgba[3]=a;
 }
 return rgba;
}
/** config_input: color is AV_OPT_TYPE_COLOR, similarity and blend AV_OPT_TYPE_FLOAT with unit constants. */
export function parseColorkeyOptions(options:string|null,filter:'colorkey'|'colorhold'):ColorkeyStep{
 // AV_OPT_TYPE_FLOAT stores the 0.01 default as float32.
 let color:readonly [number,number,number,number]=[0,0,0,255],similarity=Math.fround(0.01),blend=0;
 for(const option of filterOptions(options,['color','similarity','blend'])){
  if(option.key==='color')color=parseAvColor(option.value);
  else if(option.key==='similarity')similarity=filterFloatOption(option.value,{min:0.00001,max:1,defaultValue:0.01},`${filter} similarity`);
  else if(option.key==='blend')blend=filterFloatOption(option.value,{min:0,max:1,defaultValue:0},`${filter} blend`);
  else if(option.key==='enable')throw new VideoFilterParseError(`${filter==='colorkey'?'Colorkey':'Colorhold'} timeline expressions are not implemented`);
  else throw new VideoFilterParseError(`Unsupported ${filter} option`);
 }
 return Object.freeze({name:filter,color:Object.freeze([color[0],color[1],color[2]]) as readonly [number,number,number],similarity,blend});
}
const f=Math.fround;
/** do_colorkey_pixel(): double distance in the 0..1 normalized space; similarity is the stored float32,
 * iblend is the float32 1.f/blend; the blend path clips in double and truncates to int. scale is 1.0 (255/255). */
const colorkeyPixel=(key:readonly [number,number,number],r:number,g:number,b:number,similarity:number,iblend:number):number=>{
 const dr=r-key[0],dg=g-key[1],db=b-key[2];
 const diff=Math.sqrt((dr*dr+dg*dg+db*db)/195075);
 if(iblend<10000)return Math.trunc(Math.min(1,Math.max(0,(diff-similarity)*iblend))*255);
 return diff>similarity?255:0;
};
export function colorkeyVideoFrame(frame:VideoFrameData,step:ColorkeyStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),map=packedMaps[layout.pixelFormat];
 if(!map||!executable.includes(layout.pixelFormat)||layout.planes.length!==1)throw new Error('Colorkey pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Colorkey frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid colorkey plane count');
 const {color,similarity,blend}=step;
 if(color.length!==3||!color.every(c=>Number.isInteger(c)&&c>=0&&c<=255)||!Number.isFinite(similarity)||similarity<Math.fround(0.00001)||similarity>1||!Number.isFinite(blend)||blend<0||blend>1)throw new Error('Invalid colorkey settings');
 const input=frame.planes[0],stride=frame.linesizes[0]!;
 if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<layout.planes[0]!.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(frame.height-1)+BigInt(layout.planes[0]!.rowBytes))throw new Error('Invalid colorkey plane stride or storage');
 if(BigInt(input.length)>BigInt(maxFrameBytes))throw new Error('Colorkey input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid colorkey timestamp time base');
 const [ro,go,bo,ao]=map,stepBytes=4,plane=layout.planes[0]!,out=new Uint8Array(layout.bytes),iblend=f(1/step.blend);
 const hold=step.name==='colorhold';
 for(let y=0;y<frame.height;y++){
  signal?.throwIfAborted();
  const srcBase=y*stride,outBase=y*plane.rowBytes;
  for(let x=0;x<frame.width;x++){
   const base=srcBase+x*stepBytes,o=outBase+x*stepBytes;
   const r=input[base+ro]!,g=input[base+go]!,b=input[base+bo]!;
   const t=colorkeyPixel(step.color,r,g,b,step.similarity,iblend);
   if(!hold){out[o+ro]=r;out[o+go]=g;out[o+bo]=b;out[o+ao]=t;continue;}
   if(t>0){
    const a=Math.trunc((r+g+b)/3),rt=255-t;
    out[o+ro]=(a*t+r*rt+127)>>8;out[o+go]=(a*t+g*rt+127)>>8;out[o+bo]=(a*t+b*rt+127)>>8;
   }else{out[o+ro]=r;out[o+go]=g;out[o+bo]=b;}
   out[o+ao]=input[base+ao]!;
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(p=>out.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
const parseColorkey=(token:FilterToken)=>singlePad(parseColorkeyOptions(token.options,'colorkey'));
const parseColorhold=(token:FilterToken)=>singlePad(parseColorkeyOptions(token.options,'colorhold'));
/** enable= timelines are refused; both filters declare TIMELINE_GENERIC with process_command, refused with the unsupported code. */
export const colorkeyOperator=defineVideoOperator<ColorkeyStep>({name:'colorkey',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=argb,colorkey=color=red:similarity=0.1','format=rgba,colorkey=0x00ff00:blend=0.5'],
 parse:parseColorkey,formats:()=>colorkeyPixelFormats,frame:(frame,step,options)=>colorkeyVideoFrame(frame,step,options)});
export const colorholdOperator=defineVideoOperator<ColorkeyStep>({name:'colorhold',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['format=argb,colorhold=color=red:similarity=0.1','format=bgra,colorhold=green:blend=0.2'],
 parse:parseColorhold,formats:()=>colorkeyPixelFormats,frame:(frame,step,options)=>colorkeyVideoFrame(frame,step,options)});
