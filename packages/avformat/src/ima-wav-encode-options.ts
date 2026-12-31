// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped adaptation of libavutil/opt.c set_string_number/write_number for the adpcm encoders' AV_OPT_TYPE_INT
// block_size option (libavcodec/adpcmenc.c: default 1024, range 32..8192). See ../../avcodec/NOTICE-IMA-WAV-ENCODER.
import {ExecutionError} from '@edge-ffmpeg/core';
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {IMA_WAV_BLOCK_SIZE_DEFAULT,IMA_WAV_BLOCK_SIZE_MAX,IMA_WAV_BLOCK_SIZE_MIN} from '@edge-ffmpeg/avcodec';
/** llrint in the default round-to-nearest-even mode. */
function roundHalfEven(value:number):number{
 const lower=Math.floor(value),fraction=value-lower;
 return (fraction<0.5?lower:fraction>0.5?lower+1:lower%2===0?lower:lower+1)||0;
}
/**
 * -block_size as av_opt_set applies it when the encoder opens: an av_expr expression with the constants default, max, min,
 * none and all; a parse failure is AVERROR(EINVAL) (exit 234), a value outside [32, 8192] AVERROR(ERANGE) (exit 222), both
 * reported before the output file is opened. The result is llrint'ed. A NaN result is a parse failure too:
 * av_expr_parse_and_eval returns AVERROR(EINVAL) for NaN (libavutil/eval.c), so set_string_number fails with exit 234.
 */
export function parseImaWavBlockSize(value:string,numericProfile:ExpressionNumericProfile):number{
 const constants={default:IMA_WAV_BLOCK_SIZE_DEFAULT,max:IMA_WAV_BLOCK_SIZE_MAX,min:IMA_WAV_BLOCK_SIZE_MIN,none:0,all:-1};
 const unparsable=()=>new ExecutionError('invalid-arguments',`Unable to parse "block_size" option value "${value}"`,{exitCode:234});
 let parsed:number;
 try{parsed=compileExpression(value,{numericProfile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}
 catch{throw unparsable();}
 if(Number.isNaN(parsed))throw unparsable();
 if(parsed>IMA_WAV_BLOCK_SIZE_MAX||parsed<IMA_WAV_BLOCK_SIZE_MIN)throw new ExecutionError('invalid-arguments',`Value ${parsed.toFixed(6)} for parameter 'block_size' out of range [${IMA_WAV_BLOCK_SIZE_MIN} - ${IMA_WAV_BLOCK_SIZE_MAX}]`,{exitCode:222});
 return roundHalfEven(parsed);
}
