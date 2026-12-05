// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped av_parse_ratio, av_mul_q and av_image_check_sar behavior from pinned
// libavutil/parseutils.c, rational.c and imgutils.c; see ../../NOTICE.
import {compileExpression,numberToBoundedRational,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,Rational} from '@edge-ffmpeg/avutil';
import {ExecutionError} from '@edge-ffmpeg/core';
/** LP64 scanf("%d") uses saturating strtol then signed32 storage. */
function scanInt32(text:string):bigint{
 const negative=text[0]==='-',limit=negative?1n<<63n:(1n<<63n)-1n;let value=0n;
 for(let at=text[0]==='-'||text[0]==='+'?1:0;at<text.length;at++){value=value*10n+BigInt(text.charCodeAt(at)-48);if(value>=limit){value=limit;break;}}
 return BigInt.asIntN(32,negative?-value:value);
}
/** Output -aspect is a display ratio reduced to 255 before dimensions are known. */
export function parseVideoDisplayAspect(text:string,profile:ExpressionNumericProfile):Rational{
 try{
  for(const character of text)if(character.charCodeAt(0)>127)throw Error('Invalid aspect character');
  const colon=/^[\t\n\v\f\r ]*([+-]?\d+):[\t\n\v\f\r ]*([+-]?\d+)$/.exec(text);let ratio:Rational;
  if(colon){const reduced=reduceBoundedRational(scanInt32(colon[1]!),scanInt32(colon[2]!),255n);ratio={num:reduced.num,den:reduced.den};}
  else ratio=numberToBoundedRational(compileExpression(text,{numericProfile:profile})(new Float64Array(0)),255);
  if(ratio.num<=0n||ratio.den<=0n)throw Error('Nonpositive aspect');return Object.freeze({...ratio});
 }catch{throw new ExecutionError('invalid-arguments','Invalid video display aspect ratio',{exitCode:234});}
}
/** Stream copy retains the ratio, including 0/0 for unknown dimensions.
 * Encoders discard sample ratios that collapse a scaled dimension to zero. */
export function videoSampleAspect(display:Rational|undefined,width:number,height:number,copy=false,input:Rational={num:0n,den:1n}):Rational{
 const reduced=display?reduceBoundedRational(display.num*BigInt(height),display.den*BigInt(width)):input,sar={num:reduced.num,den:reduced.den};
 if(!copy&&(sar.den<=0n||sar.num<0n||sar.num>0n&&sar.num<sar.den&&BigInt(width)*sar.num/sar.den===0n||sar.num>sar.den&&BigInt(height)*sar.den/sar.num===0n))return {num:0n,den:1n};
 return sar;
}
