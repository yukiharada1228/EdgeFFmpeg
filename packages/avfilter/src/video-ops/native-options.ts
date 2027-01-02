// SPDX-License-Identifier: LGPL-2.1-or-later
// AVOption parsing adapted from pinned FFmpeg libavutil/opt.c (set_string_number, write_number, set_string_color) and
// libavutil/parseutils.c (av_parse_color and its color_table). See ../../NOTICE-EDGEDETECT, ../../NOTICE-NORMALIZE and
// ../../NOTICE-AMPLIFY.
import {compileExpression} from '@edge-ffmpeg/avutil';
import {VideoFilterParseError} from './descriptor.js';
/** Native statuses: AVERROR(EINVAL) 234, AVERROR(ERANGE) 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1. */
export const nativeOptionError=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
export const optionRefusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
/** The last line the CLI prints for a failed av_opt_set on a filter: "Error applying option 'x' to filter 'f': <strerror>". */
export const applyingError=(filter:string,name:string,reason:'Invalid argument'|'Result too large'|'Option not found')=>
 nativeOptionError(`Error applying option '${name}' to filter '${filter}': ${reason}`,reason==='Invalid argument'?234:reason==='Result too large'?222:8);
/** The generic AVFilterContext options, which these scoped filters refuse (enable= is refused by each filter). */
export const genericFilterOptions:readonly string[]=Object.freeze(['threads','thread_type','extra_hw_frames']);
interface NumberRange {readonly min:number;readonly max:number;readonly defaultValue:number;readonly constants?:Readonly<Record<string,number>>}
/** set_string_number's expression path: the unit constants, then default/max/min/none/all (all is ~0). A parse failure or a
 * NaN result (av_expr_parse_and_eval returns EINVAL on isnan) is EINVAL. */
function evaluate(filter:string,name:string,text:string,range:NumberRange):number{
 const constants={...range.constants,default:range.defaultValue,max:range.max,min:range.min,none:0,all:-1};
 let value:number;
 try{value=compileExpression(text,{numericProfile:'linux-x64',constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}catch{throw applyingError(filter,name,'Invalid argument');}
 if(Number.isNaN(value))throw applyingError(filter,name,'Invalid argument');
 return value;
}
/** llrint under the default rounding mode: round half to even. */
export const llrint=(value:number)=>{const lower=Math.floor(value),fraction=value-lower;const result=fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1;return result===0?0:result;};
/** write_number's range check for non-flag types: ERANGE outside [min,max]. */
const checked=(filter:string,name:string,value:number,range:NumberRange)=>{if(range.max<value||range.min>value)throw applyingError(filter,name,'Result too large');return value;};
/** AV_OPT_TYPE_INT: stored with llrint after the double range check. */
export const nativeIntOption=(filter:string,name:string,text:string,range:NumberRange)=>llrint(checked(filter,name,evaluate(filter,name,text,range),range));
/** AV_OPT_TYPE_FLOAT: stored as float32 after the double range check. */
export const nativeFloatOption=(filter:string,name:string,text:string,range:NumberRange)=>Math.fround(checked(filter,name,evaluate(filter,name,text,range),range));
/** AV_OPT_TYPE_DOUBLE: stored unrounded after the range check. */
export const nativeDoubleOption=(filter:string,name:string,text:string,range:NumberRange)=>checked(filter,name,evaluate(filter,name,text,range),range);
/**
 * AV_OPT_TYPE_FLAGS: the value is split into terms at '+' and '-'; a term with a leading '+' or '-' is or-ed into or
 * cleared from the current value (intnum = *(unsigned int *)dst), a term without one replaces it. Each term is a unit
 * constant or an expression over them and default/max/min/none/all. write_number skips the declared range for flags and
 * only requires -1.5 <= d <= 0xFFFFFFFF+0.5 with no fractional part at 1/256 resolution (ERANGE otherwise); the int
 * stored is llrint(d) narrowed to 32 bits. current is the option's value before this assignment (its default at first).
 */
export function nativeFlagsOption(filter:string,name:string,text:string,current:number,range:NumberRange):number{
 let position=0;
 for(;;){
  let command='';if(text[position]==='+'||text[position]==='-')command=text[position++]!;
  // buf holds at most 255 characters of the term; the rest is parsed as the next term. An empty term (i == 0) evaluates
  // the whole remaining string instead of buf.
  let length=0;while(length<255&&position+length<text.length&&text[position+length]!=='+'&&text[position+length]!=='-')length++;
  const term=length?text.slice(position,position+length):text.slice(position);
  let d=evaluate(filter,name,term,range);
  if(command){
   // (int64_t)d: truncation, saturating on the arm64 reference outside the int64 range.
   const intnum=BigInt(current>>>0),bits=Number.isNaN(d)?0n:d>=9223372036854775807?(1n<<63n)-1n:d<=-9223372036854775808?-(1n<<63n):BigInt(Math.trunc(d));
   d=Number(command==='+'?intnum|bits:intnum&~bits);
  }
  if(d< -1.5||d>0xFFFFFFFF+0.5||(llrint(d*256)&255)!==0)throw applyingError(filter,name,'Result too large');
  current=Number(BigInt.asIntN(32,BigInt(llrint(d))));
  position+=length;
  // val += i; if (!i || !*val) return 0.
  if(!length||position>=text.length)return current;
 }
}
/** libavutil/parseutils.c color_table: name and 0xRRGGBB, sorted case-insensitively (bsearch with av_strcasecmp). */
const colorTable='AliceBlue F0F8FF,AntiqueWhite FAEBD7,Aqua 00FFFF,Aquamarine 7FFFD4,Azure F0FFFF,Beige F5F5DC,Bisque FFE4C4,Black 000000,BlanchedAlmond FFEBCD,Blue 0000FF,BlueViolet 8A2BE2,Brown A52A2A,BurlyWood DEB887,CadetBlue 5F9EA0,Chartreuse 7FFF00,Chocolate D2691E,Coral FF7F50,CornflowerBlue 6495ED,Cornsilk FFF8DC,Crimson DC143C,Cyan 00FFFF,DarkBlue 00008B,DarkCyan 008B8B,DarkGoldenRod B8860B,DarkGray A9A9A9,DarkGreen 006400,DarkKhaki BDB76B,DarkMagenta 8B008B,DarkOliveGreen 556B2F,Darkorange FF8C00,DarkOrchid 9932CC,DarkRed 8B0000,DarkSalmon E9967A,DarkSeaGreen 8FBC8F,DarkSlateBlue 483D8B,DarkSlateGray 2F4F4F,DarkTurquoise 00CED1,DarkViolet 9400D3,DeepPink FF1493,DeepSkyBlue 00BFFF,DimGray 696969,DodgerBlue 1E90FF,FireBrick B22222,FloralWhite FFFAF0,ForestGreen 228B22,Fuchsia FF00FF,Gainsboro DCDCDC,GhostWhite F8F8FF,Gold FFD700,GoldenRod DAA520,Gray 808080,Green 008000,GreenYellow ADFF2F,HoneyDew F0FFF0,HotPink FF69B4,IndianRed CD5C5C,Indigo 4B0082,Ivory FFFFF0,Khaki F0E68C,Lavender E6E6FA,LavenderBlush FFF0F5,LawnGreen 7CFC00,LemonChiffon FFFACD,LightBlue ADD8E6,LightCoral F08080,LightCyan E0FFFF,LightGoldenRodYellow FAFAD2,LightGreen 90EE90,LightGrey D3D3D3,LightPink FFB6C1,LightSalmon FFA07A,LightSeaGreen 20B2AA,LightSkyBlue 87CEFA,LightSlateGray 778899,LightSteelBlue B0C4DE,LightYellow FFFFE0,Lime 00FF00,LimeGreen 32CD32,Linen FAF0E6,Magenta FF00FF,Maroon 800000,MediumAquaMarine 66CDAA,MediumBlue 0000CD,MediumOrchid BA55D3,MediumPurple 9370D8,MediumSeaGreen 3CB371,MediumSlateBlue 7B68EE,MediumSpringGreen 00FA9A,MediumTurquoise 48D1CC,MediumVioletRed C71585,MidnightBlue 191970,MintCream F5FFFA,MistyRose FFE4E1,Moccasin FFE4B5,NavajoWhite FFDEAD,Navy 000080,OldLace FDF5E6,Olive 808000,OliveDrab 6B8E23,Orange FFA500,OrangeRed FF4500,Orchid DA70D6,PaleGoldenRod EEE8AA,PaleGreen 98FB98,PaleTurquoise AFEEEE,PaleVioletRed D87093,PapayaWhip FFEFD5,PeachPuff FFDAB9,Peru CD853F,Pink FFC0CB,Plum DDA0DD,PowderBlue B0E0E6,Purple 800080,Red FF0000,RosyBrown BC8F8F,RoyalBlue 4169E1,SaddleBrown 8B4513,Salmon FA8072,SandyBrown F4A460,SeaGreen 2E8B57,SeaShell FFF5EE,Sienna A0522D,Silver C0C0C0,SkyBlue 87CEEB,SlateBlue 6A5ACD,SlateGray 708090,Snow FFFAFA,SpringGreen 00FF7F,SteelBlue 4682B4,Tan D2B48C,Teal 008080,Thistle D8BFD8,Tomato FF6347,Turquoise 40E0D0,Violet EE82EE,Wheat F5DEB3,White FFFFFF,WhiteSmoke F5F5F5,Yellow FFFF00,YellowGreen 9ACD32';
export const colorNames:readonly (readonly [string,number])[]=Object.freeze(colorTable.split(',').map(entry=>{const [name,hex]=entry.split(' ') as [string,string];return Object.freeze([name,Number.parseInt(hex,16)] as const);}));
const colorLookup:ReadonlyMap<string,number>=new Map(colorNames.map(([name,rgb])=>[name.toLowerCase(),rgb]));
const SPACE=' \t\n\v\f\r',HEX='0123456789ABCDEFabcdef';
/** strtoul(s, &tail, 16) on LP64: leading isspace, a sign, an optional 0x/0X before a hex digit, saturation at ULONG_MAX
 * and negation modulo 2^64. Returns the value and the index of tail. */
function strtoul16(text:string):{value:bigint;tail:number}{
 let i=0;while(i<text.length&&SPACE.includes(text[i]!))i++;
 let negative=false;if(text[i]==='+'||text[i]==='-'){negative=text[i]==='-';i++;}
 if(text[i]==='0'&&(text[i+1]==='x'||text[i+1]==='X')&&i+2<text.length&&HEX.includes(text[i+2]!))i+=2;
 const start=i;while(i<text.length&&HEX.includes(text[i]!))i++;
 if(i===start)return {value:0n,tail:0};
 let value=BigInt('0x'+text.slice(start,i));if(value>(1n<<64n)-1n)value=(1n<<64n)-1n;else if(negative)value=BigInt.asUintN(64,-value);
 return {value,tail:i};
}
/** strtod's accepted prefix in the C locale: decimal and hexadecimal floats, inf/infinity and nan(...), after isspace. */
const strtodPrefix=/^[ \t\n\v\f\r]*[+-]?(?:0[xX](?:[0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|[nN][aA][nN](?:\([0-9A-Za-z_]*\))?)/;
function strtodValue(prefix:string):number{
 const body=prefix.trim(),negative=body.startsWith('-'),unsigned=body.replace(/^[+-]/,''),sign=negative?-1:1;
 if(/^inf/i.test(unsigned))return sign*Infinity;
 if(/^nan/i.test(unsigned))return NaN;
 const hex=/^0[xX]([0-9a-fA-F]*)\.?([0-9a-fA-F]*)(?:[pP]([+-]?\d+))?$/.exec(unsigned);
 if(hex){const digits=hex[1]!+hex[2]!;return sign*Number(BigInt('0x'+(digits||'0')))*2**(Number(hex[3]??0)-4*hex[2]!.length);}
 return sign*Number(unsigned);
}
/**
 * av_parse_color: an optional '#' or '0x' prefix, the string (truncated to 127 characters) split at the first '@' into the
 * color and an alpha; random/bikeshed (refused here: av_get_random_seed), hex 0xRRGGBB[AA] through strtoul, or a name from
 * color_table (case-insensitive). The alpha is 0x-prefixed strtoul or a strtod fraction in [0,1] scaled by 255. Returns
 * [r,g,b,a]; failures are EINVAL with the AV_OPT_TYPE_COLOR message.
 */
export function nativeColorOption(filter:string,name:string,text:string):readonly [number,number,number,number]{
 const invalid=()=>applyingError(filter,name,'Invalid argument');
 // av_strlcpy and av_strcasecmp work on bytes and ASCII case; other characters are not reproduced.
 if(/[^\x01-\x7f]/.test(text))throw optionRefusal(`Non-ASCII ${filter} ${name} colors are not implemented`);
 const offset=text.startsWith('#')?1:text.startsWith('0x')?2:0;
 let body=text.slice(offset,offset+127),tail:string|null=null;const at=body.indexOf('@');if(at>=0){tail=body.slice(at+1);body=body.slice(0,at);}
 const rgba:[number,number,number,number]=[0,0,0,255];
 if(body.toLowerCase()==='random'||body.toLowerCase()==='bikeshed')throw optionRefusal(`Random ${filter} ${name} colors are not implemented`);
 if(offset||[...body].every(character=>HEX.includes(character))){
  const parsed=strtoul16(body);if(parsed.tail!==body.length||body.length!==6&&body.length!==8)throw invalid();
  let value=Number(BigInt.asUintN(32,parsed.value));if(body.length===8){rgba[3]=value&255;value>>>=8;}
  rgba[0]=value>>>16&255;rgba[1]=value>>>8&255;rgba[2]=value&255;
 }else{
  const rgb=colorLookup.get(body.toLowerCase());if(rgb===undefined)throw invalid();
  rgba[0]=rgb>>>16;rgba[1]=rgb>>>8&255;rgba[2]=rgb&255;
 }
 if(tail!==null){
  let alpha:number;
  if(tail.startsWith('0x')){const parsed=strtoul16(tail);if(parsed.tail===0||parsed.tail!==tail.length)throw invalid();alpha=Number(parsed.value);}
  else{const match=strtodPrefix.exec(tail);if(!match||match[0].length!==tail.length)throw invalid();const norm=strtodValue(match[0]);alpha=norm<0||norm>1?256:255*norm;}
  if(alpha>255||alpha<0)throw invalid();
  // (uint8_t)alpha: NaN converts to 0 on the arm64 reference.
  rgba[3]=Number.isNaN(alpha)?0:Math.trunc(alpha);
 }
 return Object.freeze(rgba);
}
