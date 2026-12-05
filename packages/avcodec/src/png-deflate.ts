/** Pinned compression-only zlib 1.2.12; see tools/codecs/zlib.
 * Internal PNG foundation. Callers account for retained output chunks separately. */
export interface PngDeflateOptions {
 /** Trusted, build-pinned module supplied by the runtime adapter. */
 readonly module:WebAssembly.Module;readonly rowBytes:number;readonly level?:number;
 readonly reserveExternalMemory:(bytes:number)=>(()=>void);readonly signal?:AbortSignal;
}
const memorySize=8388608;
interface DeflateExports {
 memory:WebAssembly.Memory;_initialize:()=>void;edge_zlib_abi:()=>number;
 edge_zlib_create:(level:number,size:number)=>number;edge_zlib_destroy:(ctx:number)=>void;
 edge_zlib_input:(ctx:number)=>number;edge_zlib_output:(ctx:number)=>number;
 edge_zlib_begin:(ctx:number,size:number,finish:number)=>number;edge_zlib_step:(ctx:number)=>number;
 edge_zlib_remaining:(ctx:number)=>number;edge_zlib_produced:(ctx:number)=>number;
}
/** Compress complete filtered rows. Input is copied before each suspension.
 * Returning/throwing from iteration releases the instance's budget lease. */
export async function* deflatePngRows(rows:AsyncIterable<Uint8Array>|Iterable<Uint8Array>,options:PngDeflateOptions):AsyncGenerator<Uint8Array>{
 const {rowBytes,signal}=options,level=options.level??-1;
 if(!Number.isInteger(rowBytes)||rowBytes<1||rowBytes>2147483647||!Number.isInteger(level)||level< -1||level>9)throw new Error('Invalid PNG deflate configuration');
 signal?.throwIfAborted();
 const release=options.reserveExternalMemory(memorySize+4096);
 let api:DeflateExports|undefined,ctx=0;
 try {
  const module=options.module;
  if(WebAssembly.Module.imports(module).length)throw new Error('PNG deflate module has unexpected imports');
  signal?.throwIfAborted();
  api=new WebAssembly.Instance(module).exports as unknown as DeflateExports;
  api._initialize();
  if(api.memory.buffer.byteLength!==memorySize||api.edge_zlib_abi()!==1)throw new Error('PNG deflate ABI mismatch');
  const capacity=Math.min(rowBytes,1048576);
  ctx=api.edge_zlib_create(level,capacity);if(!ctx)throw new Error('PNG deflate allocation failed');
  const view=(pointer:number,length:number)=>{
   if(!Number.isInteger(pointer)||pointer<=0||!Number.isInteger(length)||length<0||pointer>memorySize-length)throw new Error('PNG deflate pointer out of bounds');
   return new Uint8Array(api!.memory.buffer,pointer,length);
  };
  const output=()=>{const size=api!.edge_zlib_produced(ctx);if(size<0||size>4096)throw new Error('PNG deflate output exceeds budget');return size?new Uint8Array(view(api!.edge_zlib_output(ctx),size)):null;};
  let inputRemainder=0;
  for await(const row of rows){
   signal?.throwIfAborted();if(!(row instanceof Uint8Array)||row.length>rowBytes||!row.length)throw new Error('PNG deflate row exceeds budget');
   // A wide borrowed row must be owned before the first yielded output.
   const releaseRow=row.length>capacity?options.reserveExternalMemory(row.length):undefined;
   try{const owned=releaseRow?new Uint8Array(row):row;
    for(let at=0;at<owned.length;){
     // Stored-block output depends on where a call exhausts input. Intermediate
     // pieces end at zlib window boundaries; genuine row ends stay unchanged.
     signal?.throwIfAborted();const length=Math.min(capacity-(level===0&&owned.length>capacity?inputRemainder:0),owned.length-at),part=owned.subarray(at,at+length);
     view(api.edge_zlib_input(ctx),part.length).set(part);
     if(api.edge_zlib_begin(ctx,part.length,0)!==0)throw new Error('PNG deflate row state error');
     do {
      signal?.throwIfAborted();const before=api.edge_zlib_remaining(ctx);
      if(api.edge_zlib_step(ctx)!==0)throw new Error('PNG deflate failed');
      const chunk=output();if(chunk)yield chunk;
      if(api.edge_zlib_remaining(ctx)===before&&!chunk)throw new Error('PNG deflate made no progress');
     }while(api.edge_zlib_remaining(ctx));
     at+=length;inputRemainder=(inputRemainder+length)%32768;
    }
   }finally{releaseRow?.();}
  }
  signal?.throwIfAborted();if(api.edge_zlib_begin(ctx,0,1)!==0)throw new Error('PNG deflate finish state error');
  for(;;){
   signal?.throwIfAborted();const status=api.edge_zlib_step(ctx);
   if(status!==0&&status!==1)throw new Error('PNG deflate finish failed');
   const chunk=output();if(chunk)yield chunk;
   if(status===1)break;if(!chunk)throw new Error('PNG deflate finish made no progress');
  }
 }finally{try{if(ctx&&api)api.edge_zlib_destroy(ctx);}finally{release();}}
}
