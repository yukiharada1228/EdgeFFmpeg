import type {ReadHandle} from '@edge-ffmpeg/core';
/** Revalidate the accepted original source after all decoding and mux writes,
 * including a seek that left only metadata/EOF, before atomic publication. */
export async function fenceFlacSource(source:ReadHandle,signal:AbortSignal):Promise<void>{
 signal.throwIfAborted();const length=source.size===0n?0:1,bytes=await source.readAt(0n,length,signal);signal.throwIfAborted();
 if(!(bytes instanceof Uint8Array)||bytes.length!==length)throw Error('Invalid FLAC source generation fence read');
}
