/** Inflate owned PNG IDAT ranges with an exact, prevalidated output extent. */
export async function inflatePng(data:Uint8Array<ArrayBuffer>,ranges:readonly {offset:number;length:number}[],expected:number,maxChunkBytes:number,signal?:AbortSignal):Promise<Uint8Array>{
 signal?.throwIfAborted();let index=0,offset=0;
 const compressed=new ReadableStream<BufferSource>({pull(controller){
  signal?.throwIfAborted();
  while(index<ranges.length){const range=ranges[index]!;if(offset===range.length){index++;offset=0;continue;}const count=Math.min(maxChunkBytes,range.length-offset);controller.enqueue(data.subarray(range.offset+offset,range.offset+offset+count));offset+=count;return;}
  controller.close();
 }});
 const reader=compressed.pipeThrough(new DecompressionStream('deflate')).getReader(),output=new Uint8Array(expected);let written=0;
 const abort=()=>{void reader.cancel(signal?.reason).catch(()=>{});};signal?.addEventListener('abort',abort,{once:true});
 try{
  for(;;){signal?.throwIfAborted();const next=await reader.read();signal?.throwIfAborted();if(next.done)break;
   if(next.value.length>maxChunkBytes||next.value.length>expected-written)throw new Error('PNG inflation exceeds the configured extent or chunk budget');
   output.set(next.value,written);written+=next.value.length;
  }
  if(written!==expected)throw new Error('Truncated PNG scanline data');return output;
 }finally{signal?.removeEventListener('abort',abort);try{await reader.cancel();}catch{/* Preserve the decoding error. */}reader.releaseLock();}
}
