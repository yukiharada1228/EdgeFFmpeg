import type {ReadHandle} from '@edge-ffmpeg/core';
/** Check the accepted source generation after buffered reads and before publication. */
export async function fenceImageSource(source:ReadHandle,signal:AbortSignal):Promise<void>{
 signal.throwIfAborted();if(source.size===0n)return;
 const bytes=await source.readAt(0n,1,signal);signal.throwIfAborted();
 if(!(bytes instanceof Uint8Array)||bytes.length!==1)throw new Error('Invalid image source generation fence read');
}
