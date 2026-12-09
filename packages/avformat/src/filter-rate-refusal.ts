import {AudioFilterError} from '@edge-ffmpeg/avfilter';
import {ExecutionError} from '@edge-ffmpeg/core';
/** Rate negotiation refusals (a filter without sample rate conversion support) are explicit filter refusals, not runtime failures. */
export function negotiateFilterRate<T>(negotiate:()=>T):T {
  try{return negotiate();}catch(error){if(error instanceof AudioFilterError)throw new ExecutionError('unsupported-filter',error.message);throw error;}
}
