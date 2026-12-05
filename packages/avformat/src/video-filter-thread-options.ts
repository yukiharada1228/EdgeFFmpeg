// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned fftools/ffmpeg_opt.c last string replacement, avfiltergraph.c threads
// AVOption and libavutil/opt.c range/rounding. See NOTICE-PNG.
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';
import {ExecutionError} from '@edge-ffmpeg/core';
/** Streamcopy never constructs a simple filter graph, so its value is ignored.
 * Resolve only the final string: earlier invalid values can be overwritten. */
export function videoFilterThreads(options:readonly Option[],profile:ExpressionNumericProfile,copy=false):number{
 if(copy)return 16;
 const option=options.filter(option=>option.name==='-filter_threads').at(-1);if(!option)return 16;
 const constants={auto:0,default:0,max:2147483647,min:0,none:0,all:-1};let value:number;
 try{value=compileExpression(option.value??'',{numericProfile:profile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}catch{throw new ExecutionError('invalid-arguments','Invalid filter thread count expression',{exitCode:234});}
 if(Number.isNaN(value))throw new ExecutionError('invalid-arguments','Invalid filter thread count expression',{exitCode:234});
 if(value<0||value>2147483647)throw new ExecutionError('invalid-arguments','Filter thread count out of range',{exitCode:222});
 const lower=Math.floor(value),fraction=value-lower,count=fraction<.5?lower:fraction>.5?lower+1:lower%2===0?lower:lower+1;
 return count||16;
}
