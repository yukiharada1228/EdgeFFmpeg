// SPDX-License-Identifier: LGPL-2.1-or-later
// Signature recognition follows pinned libavformat/img2dec.c png_probe.
// See NOTICE-PNG for source provenance.
import type {ReadHandle} from '@edge-ffmpeg/core';
/** Eight-byte PNG recognition; decoding retains this same accepted handle. */
export async function probePngInput(input:ReadHandle,signal:AbortSignal):Promise<boolean>{
 signal.throwIfAborted();if(typeof input.size!=='bigint'||input.size<0n||input.size>(1n<<63n)-1n)throw new RangeError('Invalid PNG probe size');if(input.size<8n)return false;
 const signature=[137,80,78,71,13,10,26,10];
 for(let at=0;at<signature.length;at++){
  signal.throwIfAborted();const bytes=await new Promise<Uint8Array>((resolve,reject)=>{
   const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});
   void Promise.resolve().then(()=>{signal.throwIfAborted();return input.readAt(BigInt(at),1,signal);}).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});
   if(signal.aborted){signal.removeEventListener('abort',abort);abort();}
  });
  signal.throwIfAborted();if(!(bytes instanceof Uint8Array)||bytes.length!==1)throw new Error('Invalid PNG probe read');if(bytes[0]!==signature[at])return false;
 }return true;
}
