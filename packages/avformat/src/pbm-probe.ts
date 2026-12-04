// SPDX-License-Identifier: LGPL-2.1-or-later
// Signature recognition adapts pinned libavformat/img2dec.c pnm_probe/pbm_probe.
// See NOTICE-PBM for source and copyright provenance.
import type {ReadHandle} from '@edge-ffmpeg/core';
/** Conservative bounded PBM magic probe. Extensions do not force acceptance.
 * The caller retains this exact handle for decoding after recognition. */
export async function probePbmInput(input:ReadHandle,signal:AbortSignal,maxProbeBytes=4096):Promise<boolean>{
 signal.throwIfAborted();if(!Number.isSafeInteger(maxProbeBytes)||maxProbeBytes<4||maxProbeBytes>65536)throw new RangeError('Invalid PBM probe budget');
 if(typeof input.size!=='bigint'||input.size<0n||input.size>(1n<<63n)-1n)throw new RangeError('Invalid PBM probe size');if(input.size<4n)return false;
 const read=async(at:number):Promise<number>=>{
  signal.throwIfAborted();
  const chunk=await new Promise<Uint8Array>((resolve,reject)=>{
   const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});
   void Promise.resolve().then(()=>input.readAt(BigInt(at),1,signal)).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});
   if(signal.aborted){signal.removeEventListener('abort',abort);abort();}
  });
  signal.throwIfAborted();if(!(chunk instanceof Uint8Array)||chunk.length!==1)throw new Error('Invalid PBM probe read');return chunk[0]!;
 };
 if(await read(0)!==80)return false;const magic=await read(1);if(magic!==49&&magic!==52)return false;
 let at=2;for(;at<maxProbeBytes-1&&BigInt(at+1)<input.size;at++){const byte=await read(at);if(byte===13)continue;if(byte!==10)return false;const next=await read(at+1);return next===35||next>=48&&next<=57;}
 return false;
}
