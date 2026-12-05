import {compileVideoFilterChain,VideoFilterError} from '@edge-ffmpeg/avfilter';
import {ExecutionError} from '@edge-ffmpeg/core';
/** Preserve Native filter initialization statuses at the command boundary. */
export function compileVideoCommandFilters(description:string):ReturnType<typeof compileVideoFilterChain>{
 try{return compileVideoFilterChain(description);}catch(error){throw new ExecutionError('invalid-arguments',error instanceof Error?error.message:String(error),{exitCode:error instanceof VideoFilterError?error.exitCode:234});}
}
export function assertVideoCopyFilterCompatibility(codec:string|null,filter:string|null):void{
 if(codec==='copy'&&filter!==null)throw new ExecutionError('invalid-arguments','Video filtering and streamcopy cannot be combined',{exitCode:234});
}
