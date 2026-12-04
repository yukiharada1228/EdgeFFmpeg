// SPDX-License-Identifier: LGPL-2.1-or-later
// Ratio dispatch and fresh evaluation retry adapt libavutil/parseutils.c at pinned
// commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8. See ../NOTICE.
import {evaluateExpression} from './expression/index.js';
import type {ExpressionNumericProfile} from './expression/index.js';
import {numberToBoundedRational} from './number-rational.js';
import {reduceBoundedRational} from './bounded-rational.js';
import {rational} from './rational.js';
import type {Rational} from './rational.js';
export class VideoRateError extends Error {}
export function videoFrameRate(rate:Rational):Rational{
  if(typeof rate?.num!=='bigint'||typeof rate?.den!=='bigint'||rate.num<1n||rate.den<1n)throw new VideoRateError('Invalid video frame rate');
  const value=rational(rate.num,rate.den);if(value.num>2147483647n||value.den>2147483647n)throw new VideoRateError('Video frame rate exceeds signed32');return Object.freeze(value);
}
/** Bounded Native rate syntax; numericProfile selects the expression reference environment. */
export function parseVideoFrameRate(text:string,numericProfile:ExpressionNumericProfile='darwin-arm64'):Rational{
  if(numericProfile!=='darwin-arm64'&&numericProfile!=='linux-x64')throw new VideoRateError('Invalid video rate numeric profile');
  const aliases:Record<string,readonly [bigint,bigint]>={ntsc:[30000n,1001n],pal:[25n,1n],qntsc:[30000n,1001n],qpal:[25n,1n],sntsc:[30000n,1001n],spal:[25n,1n],film:[24n,1n],'ntsc-film':[24000n,1001n]};
  const alias=Object.hasOwn(aliases,text)?aliases[text]:undefined;if(alias)return videoFrameRate({num:alias[0],den:alias[1]});
  if(text.length>128)throw new VideoRateError('Invalid video frame rate syntax');
  // av_parse_ratio uses sscanf("%d:%d%c") before expression evaluation. The
  // colon has no leading whitespace directive; whitespace after the second
  // integer produces a third conversion and therefore is not this ratio path.
  const colon=/^[ \t\n\r\v\f]*([+-]?\d+):[ \t\n\r\v\f]*([+-]?\d+)$/.exec(text);
  if(colon&&colon[0].length===text.length){
    const num=BigInt(colon[1]!),den=BigInt(colon[2]!);
    if(num< -2147483648n||num>2147483647n||den< -2147483648n||den>2147483647n)throw new VideoRateError('Colon video rate exceeds signed32');
    let rate=reduceBoundedRational(num,den,1001000n);
    if(rate.num===0n||rate.den===0n)rate=reduceBoundedRational(num,den);
    return videoFrameRate(rate);
  }
  const fraction=/^\d+\/\d+$/.exec(text),decimal=/^(?:\d+(?:\.\d*)?|\.\d+)$/.exec(text);
  let num:bigint,den:bigint;
  if(fraction?.[0]===text){const parts=text.split('/');num=BigInt(parts[0]!);den=BigInt(parts[1]!);}
  else if(decimal?.[0]===text){const parts=text.split('.');den=10n**BigInt(parts[1]?.length??0);num=BigInt((parts[0]||'0')+(parts[1]??''));}
  else{
    const parse=(max:number)=>{try{return numberToBoundedRational(evaluateExpression(text,{numericProfile}),max);}catch(error){throw new VideoRateError(error instanceof Error?error.message:'Invalid video rate expression');}};
    let rate=parse(1001000);
    // Each Native retry parses and evaluates into a fresh expression context.
    if(rate.num===0n||rate.den===0n)rate=parse(2147483647);
    return videoFrameRate(rate);
  }
  if(num<=0n||den<=0n)throw new VideoRateError('Invalid video frame rate');
  const exact=rational(num,den);if(exact.num<=1001000n&&exact.den<=1001000n)return videoFrameRate(exact);
  const parts=text.split('/'),value=parts.length===2?Number(parts[0])/Number(parts[1]):Number(text);
  // av_parse_video_rate retries av_d2q at INT_MAX if the default bound yields
  // zero or infinity. These are reference bounds, not execution-host detection.
  let rate=numberToBoundedRational(value,1001000);
  if(rate.num===0n||rate.den===0n)rate=numberToBoundedRational(value);
  return videoFrameRate(rate);
}
