import type {ReadHandle} from '@edge-ffmpeg/core';
/** Revalidate the accepted generation after buffered reads, before publication. */
export async function fencePbmSource(source:ReadHandle,signal:AbortSignal){
 signal.throwIfAborted();if(source.size>0n){const bytes=await source.readAt(0n,1,signal);signal.throwIfAborted();if(!(bytes instanceof Uint8Array)||bytes.length!==1)throw new Error('Invalid PBM source generation fence read');}
}
