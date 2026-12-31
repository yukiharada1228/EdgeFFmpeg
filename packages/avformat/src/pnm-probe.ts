// SPDX-License-Identifier: LGPL-2.1-or-later
// Signature recognition adapts pinned libavformat/img2dec.c pnm_magic_check,
// pnm_probe, pgm_probe, pgmyuv_probe, ppm_probe and pam_probe. See NOTICE-NETPBM.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {PnmCodec} from '@edge-ffmpeg/avcodec';
/** av_match_ext(filename, "pgmyuv"): the text after the last '.', ASCII case-insensitive. */
export const matchesPgmyuvExtension=(url:string)=>{const dot=url.lastIndexOf('.');return dot>=0&&url.slice(dot+1).toLowerCase()==='pgmyuv';};
/**
 * The *_pipe demuxer (pgm, pgmyuv, ppm or pam) whose read_probe accepts the
 * first bytes, or null. P1/P4 stay with probePbmInput; PFM/PHM are not probed
 * here. pgmyuv differs from pgm only by the URL extension, as in native.
 */
export async function probePnmInput(input:ReadHandle,url:string,signal:AbortSignal,maxProbeBytes=4096):Promise<Exclude<PnmCodec,'pbm'>|null>{
 signal.throwIfAborted();if(!Number.isSafeInteger(maxProbeBytes)||maxProbeBytes<4||maxProbeBytes>65536)throw new RangeError('Invalid PNM probe budget');
 if(typeof input.size!=='bigint'||input.size<0n||input.size>(1n<<63n)-1n)throw new RangeError('Invalid PNM probe size');if(input.size<4n)return null;
 const length=Number(input.size<BigInt(maxProbeBytes)?input.size:BigInt(maxProbeBytes));
 // Single-byte reads, as in probePbmInput: hosts may cap a read below the probe window.
 const byte=async(index:number):Promise<number>=>{
  if(index>=length)return 0;signal.throwIfAborted();const chunk=await input.readAt(BigInt(index),1,signal);signal.throwIfAborted();
  if(!(chunk instanceof Uint8Array)||chunk.length!==1)throw new Error('Invalid PNM probe read');return chunk[0]!;
 };
 if(await byte(0)!==80)return null;
 const magic=await byte(1);let codec:Exclude<PnmCodec,'pbm'>;
 if(magic===50||magic===53)codec=matchesPgmyuvExtension(url)?'pgmyuv':'pgm';else if(magic===51||magic===54)codec='ppm';else if(magic===55)codec='pam';else return null;
 // pnm_probe: skip CRs at b[2], then require LF followed by '#' or a digit.
 // AVProbeData carries zero padding, so reads past the probe window see 0.
 let at=2;
 while(await byte(at)===13)at++;
 const lf=await byte(at),next=await byte(at+1);
 return lf===10&&(next===35||next>=48&&next<=57)?codec:null;
}
