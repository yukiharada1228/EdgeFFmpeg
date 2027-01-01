// SPDX-License-Identifier: LGPL-2.1-or-later
// Signature/header-size recognition follows pinned libavformat/img2dec.c bmp_probe.
import type {ReadHandle} from '@edge-ffmpeg/core';
/** Recognize BMP without buffering a packet. Decoder validation remains separate. */
export async function probeBmpInput(input:ReadHandle,signal:AbortSignal):Promise<boolean>{
 signal.throwIfAborted();if(typeof input.size!=='bigint'||input.size<0n||input.size>(1n<<63n)-1n)throw new RangeError('Invalid BMP probe size');if(input.size<18n)return false;
 const bytes=new Uint8Array(18);
 for(const at of [0,1,14,15,16,17]){
  signal.throwIfAborted();const part=await new Promise<Uint8Array>((resolve,reject)=>{
   const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});
   void Promise.resolve().then(()=>{signal.throwIfAborted();return input.readAt(BigInt(at),1,signal);}).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});
   if(signal.aborted){signal.removeEventListener('abort',abort);abort();}
  });
  signal.throwIfAborted();if(!(part instanceof Uint8Array)||part.length!==1)throw new Error('Invalid BMP probe read');bytes[at]=part[0]!;
  if(at===0&&bytes[0]!==66||at===1&&bytes[1]!==77)return false;
 }
 const size=new DataView(bytes.buffer).getUint32(14,true);return size>=12&&size<=255;
}
/**
 * bmp_probe's score for an input probeBmpInput accepted: AVPROBE_SCORE_EXTENSION + 1 (51) when the reserved
 * 32-bit field at offset 6 is zero, else AVPROBE_SCORE_EXTENSION / 4 (12).
 */
export async function bmpProbeScore(input:ReadHandle,signal:AbortSignal):Promise<number>{
 signal.throwIfAborted();
 const reserved=await input.readAt(6n,4,signal);signal.throwIfAborted();
 if(!(reserved instanceof Uint8Array)||reserved.length!==4)throw new Error('Invalid BMP probe read');
 return reserved.every(value=>value===0)?51:12;
}
