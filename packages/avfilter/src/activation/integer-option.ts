// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped AV_OPT_TYPE_INT expression/range/rounding adaptation of libavutil/opt.c.
import {compileExpression} from '@edge-ffmpeg/avutil';
/** Thrown when the evaluated value fails write_number's range check or is NaN (set_string_number's EINVAL); the message is shared. */
export class IntegerOptionRangeError extends Error{constructor(readonly notANumber:boolean){super('Integer filter option outside range');}}
export function filterIntegerOption(expression:string,options:{min:number;max:number;defaultValue:number;constants?:Readonly<Record<string,number>>}):number{
 // opt.c lists the option unit's named constants before default/max/min/none/all, and the expression parser takes the
 // first name that matches: a unit constant named all (vf_lut3d.c clut=all) or default wins over the generic one.
 const constants={default:options.defaultValue,max:options.max,min:options.min,none:0,all:-1,...options.constants},names=Object.keys(constants),value=compileExpression(expression,{numericProfile:'linux-x64',constants:names})(Float64Array.from(Object.values(constants)));
 if(!Number.isFinite(value)||value<options.min||value>options.max)throw new IntegerOptionRangeError(Number.isNaN(value));
 const lower=Math.floor(value),fraction=value-lower;const result=fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1;return result||0;
}
