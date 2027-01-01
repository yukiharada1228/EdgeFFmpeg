// SPDX-License-Identifier: LGPL-2.1-or-later
// The libm calls of libavutil/eval.c on the pinned darwin-arm64 reference (libsystem_m), for expression filters whose results
// reach the output directly (aevalsrc, aeval, geq). See ../NOTICE-DARWIN-LIBM.
import type {ExpressionLibm,ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {darwinAtan2,darwinCos,darwinExp,darwinHypot,darwinLog,darwinSin,darwinTan} from '@edge-ffmpeg/swresample';
/** The trigonometric ports cover |x| below libsystem_m's large-argument threshold; NaN and infinities give NaN as the libm does,
 * and larger arguments (the Payne-Hanek reduction, not reproduced) fail instead of returning a guess. */
const periodic=(name:string,run:(x:number)=>number)=>(x:number)=>{
 if(!Number.isFinite(x))return Number.NaN;
 try{return run(x);}catch{throw new Error(`Expression ${name}() of ${x} is beyond the reproduced libsystem_m range`);}
};
const darwin:ExpressionLibm=Object.freeze({sin:periodic('sin',darwinSin),cos:periodic('cos',darwinCos),tan:periodic('tan',darwinTan),exp:darwinExp,log:darwinLog,hypot:darwinHypot,atan2:darwinAtan2});
/** The libm of a run's profile: the libsystem_m ports on darwin-arm64; none on linux-x64 (the evaluator's glibc profile). */
export const expressionLibm=(profile:ExpressionNumericProfile):ExpressionLibm|undefined=>profile==='darwin-arm64'?darwin:undefined;
/** eval.c libm calls without a libsystem_m port here: V8's results differ from the reference's in the last bit on a few percent of
 * arguments (measured on aevalsrc outputs), so expressions whose values reach the output refuse them. pow (and ^) agreed with the
 * reference on every probed argument and is kept. */
const unported=new Set(['sinh','cosh','tanh','atan','asin','acos']);
/** The text av_expr_parse parses: it copies the expression without its av_isspace characters first, so 'sin h(x)' is sinh(x)
 * and text checks must run on this form, not on the raw option value. */
export const expressionSource=(text:string):string=>text.replace(/[ \t\n\r\v\f]/g,'');
/** The identifiers of an expression as av_expr_parse sees them (after whitespace removal). */
export const expressionIdentifiers=(text:string):string[]=>expressionSource(text).match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*/g)??[];
/** The first call of `text` to an eval.c libm function that has no port here, or undefined. */
export const unportedLibmCall=(text:string):string|undefined=>(expressionSource(text).match(/(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z_0-9]*(?=\()/g)??[]).find(name=>unported.has(name));
