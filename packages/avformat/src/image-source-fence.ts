import type {ReadHandle} from '@edge-ffmpeg/core';
/** Revalidate the accepted generation, including empty inputs, before publication. */
export async function fenceImageSource(source:ReadHandle,signal:AbortSignal):Promise<void>{
 signal.throwIfAborted();const length=source.size===0n?0:1,bytes=await source.readAt(0n,length,signal);signal.throwIfAborted();
 if(!(bytes instanceof Uint8Array)||bytes.length!==length)throw new Error('Invalid image source generation fence read');
}
