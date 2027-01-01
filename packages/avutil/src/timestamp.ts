// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavutil/timestamp.c av_ts_make_time_string2 (FFmpeg 9.0.2). See ../NOTICE.
import type {Rational} from './rational.js';
/** AV_TS_MAX_STRING_SIZE: snprintf keeps at most 31 characters. */
const AV_TS_MAX_STRING_SIZE=32;
/** C printf `%.*f` of a double under round-to-nearest/even on the exact binary value (what the host libc prints). */
export function formatFixed(value:number,precision:number):string{
  if(!Number.isInteger(precision)||precision<0||precision>1100)throw new RangeError('Invalid %f precision');
  const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value,false);
  const bits=view.getBigUint64(0,false),sign=(bits>>63n)!==0n?'-':'';
  if(Number.isNaN(value))return sign+'nan';
  if(!Number.isFinite(value))return sign+'inf';
  const exponent=Number((bits>>52n)&2047n),fraction=bits&((1n<<52n)-1n),mantissa=exponent?fraction+(1n<<52n):fraction,power=exponent?exponent-1075:-1074;
  let scaled=mantissa*10n**BigInt(precision);
  if(power>=0)scaled<<=BigInt(power);
  else{
    const divisor=1n<<BigInt(-power),quotient=scaled/divisor,twice=(scaled%divisor)*2n;
    scaled=quotient+(twice>divisor||(twice===divisor&&(quotient&1n)===1n)?1n:0n);
  }
  const digits=scaled.toString().padStart(precision+1,'0');
  return sign+(precision?digits.slice(0,-precision)+'.'+digits.slice(-precision):digits);
}
/**
 * av_ts2timestr / av_ts_make_time_string2: "NOPTS" for AV_NOPTS_VALUE (null), otherwise av_q2d(tb)*ts printed with six significant
 * fractional digits below 1 (precision -floor(log10|val|)+5) or six decimals, then trailing zeros and the trailing non-digits are cut
 * exactly as the C loop does (including its buf[0] test and the 31-character snprintf limit).
 */
export function timestampString(ts:bigint|null,timeBase:Rational):string{
  if(ts===null)return 'NOPTS';
  const val=Number(timeBase.num)/Number(timeBase.den)*Number(ts);
  const log=val===0?-Infinity:Math.floor(Math.log10(Math.abs(val)));
  const precision=Number.isFinite(log)&&log<0?-log+5:6;
  const full=formatFixed(val,precision),buf=full.slice(0,AV_TS_MAX_STRING_SIZE-1);
  let last=Math.min(full.length,AV_TS_MAX_STRING_SIZE-1)-1;
  for(;last&&buf[last]==='0';last--);
  for(;last&&buf[last]!=='f'&&(buf[last]!<'0'||buf[0]!>'9');last--);
  return buf.slice(0,last+1);
}
