import {compileExpressionBody} from './parser.js';
import type {NumericProfile} from './numeric-profile.js';
import type {ExpressionLibm} from './parser.js';
export type {ExpressionLibm} from './parser.js';
export type ExpressionNumericProfile=NumericProfile;
export interface ExpressionPrint {readonly value:number;readonly level:number;readonly text:string}
export interface ExpressionOptions {
 readonly numericProfile:ExpressionNumericProfile;
 readonly constants?:readonly string[];
 readonly nowMicroseconds?:()=>bigint;
 readonly onPrint?:(entry:ExpressionPrint)=>void;
 readonly logLevel?:number;
 /** av_expr_parse funcs1: unary functions looked up after the built-in names. */
 readonly functions1?:Readonly<Record<string,(value:number)=>number>>;
 /** av_expr_parse funcs2: binary functions looked up after the built-in names and functions1 (geq's p(), lum(), psum()...). */
 readonly functions2?:Readonly<Record<string,(a:number,b:number)=>number>>;
 /** Platform libm replacements (the darwin-arm64 libsystem_m ports), winning over V8 and glibcLibm. */
 readonly libm?:ExpressionLibm;
 /** Use the glibc ports of log, hypot and the dB suffix's exp2 on the darwin-arm64 profile as well (linux-x64 always does). The
  * V8 stand-ins of the darwin-arm64 profile differ from the reference's libm by an ulp on some inputs; the glibc ports matched it on
  * the probed lut tables. Every other libm function stays V8's. */
 readonly glibcLibm?:boolean;
}
export type CompiledExpression=(values?:ArrayLike<number>)=>number;
/** Compiles once; state variables and generators persist across evaluations. */
export function compileExpression(input:string,options:ExpressionOptions):CompiledExpression{
 if(!options||!['linux-x64','darwin-arm64'].includes(options.numericProfile))throw new Error('An explicit expression numericProfile is required');
 const {constants,numericProfile,...effects}=options;
 return compileExpressionBody(input,{...effects,numericProfile},constants??[]);
}
/** Parses and evaluates with a fresh state context. */
export function evaluateExpression(input:string,options:ExpressionOptions,values?:ArrayLike<number>):number{return compileExpression(input,options)(values);}
