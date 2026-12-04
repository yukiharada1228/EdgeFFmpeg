// SPDX-License-Identifier: LGPL-2.1-or-later
// Signature recognition follows pinned libavformat/img2dec.c qoi_probe.
// See NOTICE-QOI for source provenance.
import type {ReadHandle} from '@edge-ffmpeg/core';
/** Recognize a complete QOI header using at most fourteen one-byte reads.
 * The dispatcher retains this exact source for subsequent decoding. */
export async function probeQoiInput(input:ReadHandle,signal:AbortSignal):Promise<boolean>{
 signal.throwIfAborted();
 if(typeof input.size!=='bigint'||input.size<0n||input.size>(1n<<63n)-1n)throw new RangeError('Invalid QOI probe size');
 if(input.size<14n)return false;
 const header=new Uint8Array(14);
 for(let at=0;at<header.length;at++){
  signal.throwIfAborted();
  const bytes=await new Promise<Uint8Array>((resolve,reject)=>{
   const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});
   void Promise.resolve().then(()=>{signal.throwIfAborted();return input.readAt(BigInt(at),1,signal);}).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});
   if(signal.aborted){signal.removeEventListener('abort',abort);abort();}
  });
  signal.throwIfAborted();if(!(bytes instanceof Uint8Array)||bytes.length!==1)throw new Error('Invalid QOI probe read');
  header[at]=bytes[0]!;
  if(at<4&&header[at]!==[113,111,105,102][at])return false;
 }
 const view=new DataView(header.buffer);
 return view.getUint32(4)!==0&&view.getUint32(8)!==0&&(header[12]===3||header[12]===4)&&header[13]!<=1;
}
