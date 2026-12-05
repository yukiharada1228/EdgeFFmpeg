/** Trusted, build-pinned ancillary-metadata reactor; tools/codecs/zlib-metadata.
 * The caller owns the resident-memory ledger, including returned profile leases. */
interface MetadataExports {
 memory:WebAssembly.Memory;_initialize:()=>void;edge_zmeta_abi:()=>number;
 edge_zmeta_create:(encode:number,level:number,capacity:number)=>number;
 edge_zmeta_destroy:(ctx:number)=>void;edge_zmeta_input:(ctx:number)=>number;
 edge_zmeta_output:(ctx:number)=>number;edge_zmeta_produced:(ctx:number)=>number;
 edge_zmeta_remaining:(ctx:number)=>number;edge_zmeta_begin:(ctx:number,length:number,finish:number)=>number;
 edge_zmeta_step:(ctx:number,limit:number)=>number;
}
export interface PngMetadataOptions {
 readonly module:WebAssembly.Module;
 readonly reserveExternalMemory:(bytes:number)=>(()=>void);
 readonly signal?:AbortSignal;
}
export interface OwnedPngMetadata {readonly data:Uint8Array;readonly release:()=>void}
const memoryBytes=8388608,capacity=1048576;
/** One instance per frame, reusable across independently compressed chunks.
 * Closing the session never releases a returned profile's separate ownership. */
export class PngMetadataInflater {
 private api:MetadataExports|undefined;
 private releaseInstance:(()=>void)|undefined;
 constructor(private readonly options:PngMetadataOptions){
  options.signal?.throwIfAborted();
  if(WebAssembly.Module.imports(options.module).length)throw new Error('PNG metadata module has unexpected imports');
  const release=options.reserveExternalMemory(memoryBytes);
  try{
   options.signal?.throwIfAborted();
   const api=new WebAssembly.Instance(options.module).exports as unknown as MetadataExports;
   api._initialize();if(api.memory.buffer.byteLength!==memoryBytes||api.edge_zmeta_abi()!==1)throw new Error('PNG metadata ABI mismatch');
   this.api=api;this.releaseInstance=release;
  }catch(error){release();throw error;}
 }
 close():void{this.api=undefined;const release=this.releaseInstance;this.releaseInstance=undefined;release?.();}
 /** Reproduce pngdec's partial-stream policy and AVBPrint logical output windows.
  * Input is borrowed for this synchronous call and is never retained. The bound
  * applies to every produced byte, including output from an unfinished stream. */
 inflate(input:Uint8Array,maxOutputBytes:number):OwnedPngMetadata{
  const api=this.api,{signal,reserveExternalMemory:reserve}=this.options;
  if(!api)throw new Error('PNG metadata session is closed');
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(maxOutputBytes)||maxOutputBytes<0||maxOutputBytes>2147483647)throw new Error('Invalid PNG metadata bounds');
  signal?.throwIfAborted();const ctx=api.edge_zmeta_create(0,-1,Math.min(capacity,Math.max(1,input.length)));
  if(!ctx)throw new Error('PNG metadata allocation failed');
  const chunks:{data:Uint8Array;release:()=>void}[]=[];let total=0,at=0,logicalSize=1004,logicalRemaining=1003,logicalProgress=false;
  const view=(pointer:number,size:number)=>{
   if(!Number.isInteger(pointer)||pointer<=0||!Number.isInteger(size)||size<0||pointer>memoryBytes-size)throw new Error('PNG metadata pointer out of bounds');
   return new Uint8Array(api.memory.buffer,pointer,size);
  };
  try{
   while(at<input.length||api.edge_zmeta_remaining(ctx)>0){
    signal?.throwIfAborted();
    // Native checks its historical expansion ceiling before each logical call.
    if(total>16777216)throw new Error('PNG metadata exceeds Native expansion limit');
    let ended=false;
    for(;;){
     signal?.throwIfAborted();
     if(!api.edge_zmeta_remaining(ctx)&&at<input.length){const size=Math.min(capacity,input.length-at);view(api.edge_zmeta_input(ctx),size).set(input.subarray(at,at+size));if(api.edge_zmeta_begin(ctx,size,0)!==0)throw new Error('PNG metadata input state error');at+=size;}
     const before=api.edge_zmeta_remaining(ctx),limit=Math.min(4096,logicalRemaining),status=api.edge_zmeta_step(ctx,limit),size=api.edge_zmeta_produced(ctx),remaining=api.edge_zmeta_remaining(ctx);
     if(!Number.isInteger(size)||size<0||size>limit||!Number.isInteger(remaining)||remaining<0||remaining>before)throw new Error('PNG metadata invalid output extent');
     const progress=size>0||remaining<before;logicalProgress||=progress;
     if(size>maxOutputBytes-total)throw new Error('PNG metadata expansion exceeds budget');
     if(size){const release=reserve(size);try{chunks.push({data:new Uint8Array(view(api.edge_zmeta_output(ctx),size)),release});}catch(error){release();throw error;}total+=size;logicalRemaining-=size;}
     if(status===1){ended=true;break;}
     // Splitting one Native output window into 4 KiB calls can produce a final
     // synthetic BUF_ERROR after an earlier physical call already made progress.
     if(status!==0&&!(status===-5&&logicalProgress))throw new Error('PNG metadata decompression failed');
     if(!logicalRemaining)break;
     if(!remaining&&at===input.length&&size<limit){ended=true;break;}
     if(!progress&&!(at<input.length&&!remaining))throw new Error('PNG metadata decompression made no progress');
    }
    if(ended)break;
    // AVBPrint keeps a byte for its trailing NUL. Each full window doubles the
    // allocation; its next free extent equals the previous allocation size.
    logicalRemaining=logicalSize;logicalSize*=2;logicalProgress=false;
   }
   signal?.throwIfAborted();const release=reserve(total);let owned:Uint8Array;
   try{signal?.throwIfAborted();owned=new Uint8Array(total);let offset=0;for(const chunk of chunks){owned.set(chunk.data,offset);offset+=chunk.data.length;}}catch(error){release();throw error;}
   let live=true;return {data:owned,release:()=>{if(live){live=false;release();}}};
  }finally{try{api.edge_zmeta_destroy(ctx);}finally{for(const chunk of chunks)chunk.release();}}
 }
}

/** Compress an owned profile with Native's one-call metadata layout. Stored
 * blocks use the full 65535-byte wire extent, independent of reactor buffers.
 * The caller retains input and accounts for the yielded output copy. */
export async function* deflatePngMetadata(input:Uint8Array,level:number,options:PngMetadataOptions):AsyncGenerator<Uint8Array>{
 const {signal}=options;signal?.throwIfAborted();
 if(!Number.isInteger(level)||level< -1||level>9)throw new Error('Invalid PNG metadata compression level');
 if(level===0){
  yield Uint8Array.of(0x78,0x01);let first=1,second=0;
  for(let at=0;at<input.length||at===0;){
   signal?.throwIfAborted();const count=Math.min(65535,input.length-at),last=at+count===input.length;
   yield Uint8Array.of(last?1:0,count&255,count>>>8,(~count)&255,((~count)>>>8)&255);
   const part=input.subarray(at,at+count);for(let i=0;i<part.length;i++){if((i&4095)===0)signal?.throwIfAborted();first=(first+part[i]!)%65521;second=(second+first)%65521;}
   if(count)yield part;at+=count;if(last)break;
  }
  signal?.throwIfAborted();yield Uint8Array.of(second>>>8,second&255,first>>>8,first&255);return;
 }
 const release=options.reserveExternalMemory(memoryBytes+4096);let api:MetadataExports|undefined,ctx=0;
 try{
  signal?.throwIfAborted();if(WebAssembly.Module.imports(options.module).length)throw new Error('PNG metadata module has unexpected imports');
  api=new WebAssembly.Instance(options.module).exports as unknown as MetadataExports;api._initialize();
  if(api.memory.buffer.byteLength!==memoryBytes||api.edge_zmeta_abi()!==1)throw new Error('PNG metadata ABI mismatch');
  const size=Math.min(capacity,Math.max(1,input.length));ctx=api.edge_zmeta_create(1,level,size);if(!ctx)throw new Error('PNG metadata compression allocation failed');
  const view=(pointer:number,length:number)=>{if(!Number.isInteger(pointer)||pointer<=0||!Number.isInteger(length)||length<0||pointer>memoryBytes-length)throw new Error('PNG metadata pointer out of bounds');return new Uint8Array(api!.memory.buffer,pointer,length);};
  let at=0;
  do{
   signal?.throwIfAborted();const count=Math.min(size,input.length-at),finish=at+count===input.length;
   view(api.edge_zmeta_input(ctx),count).set(input.subarray(at,at+count));at+=count;
   if(api.edge_zmeta_begin(ctx,count,finish?1:0)!==0)throw new Error('PNG metadata compression state error');
   for(;;){
    signal?.throwIfAborted();const before=api.edge_zmeta_remaining(ctx),status=api.edge_zmeta_step(ctx,4096),produced=api.edge_zmeta_produced(ctx),remaining=api.edge_zmeta_remaining(ctx);
    if((status!==0&&status!==1)||!Number.isInteger(produced)||produced<0||produced>4096||!Number.isInteger(remaining)||remaining<0||remaining>before)throw new Error('PNG metadata compression failed');
    if(produced)yield new Uint8Array(view(api.edge_zmeta_output(ctx),produced));
    if(status===1)return;if(!remaining&&!finish)break;
    if(!produced&&before===remaining)throw new Error('PNG metadata compression made no progress');
   }
  }while(at<input.length);
 }finally{try{if(ctx&&api)api.edge_zmeta_destroy(ctx);}finally{release();}}
}
