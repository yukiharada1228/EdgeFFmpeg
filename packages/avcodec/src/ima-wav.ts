/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/adpcm.c/adpcm_data.{c,h} adaptation:
 * ADPCM_IMA_WAV sample count, striping, quantizer and consumed-byte rules.
 * See ../NOTICE-IMA-WAV and ../COPYING.LGPLv2.1.
 */
import type {AudioFrameData,MediaPacket} from '@edge-ffmpeg/avutil';
export interface ImaWavFormat {
 readonly channels:number;readonly sampleRate:number;readonly bitsPerCode:2|3|4|5;
 /** Zero/omitted means the supplied packet bounds the block. */
 readonly blockAlign?:number;readonly channelLayout?:string;
}
export interface ImaWavOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
export interface ImaWavDecodedBlock {readonly frame:AudioFrameData;readonly bytesConsumed:number}
export class ImaWavError extends Error {
 constructor(readonly code:'invalid-data'|'resource-limit',message:string){super(message);}
}
const steps=[7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767] as const;
const gains=[[-1,2],[-1,-1,1,2],[-1,-1,-1,-1,2,4,6,8],[-1,-1,-1,-1,-1,-1,-1,-1,1,2,4,6,8,10,13,16]] as const;
const groupBytes=[4,12,4,20] as const,groupSamples=[16,32,8,32] as const;
const invalid=(message:string):never=>{throw new ImaWavError('invalid-data',message);};
/** One independently initialized block. Output planes are owned little-endian
 * s16p, never views into encoded input. bytesConsumed lets a caller handle the
 * remaining bytes explicitly; packet duration does not replace decoded length.
 */
export function decodeImaWavBlock(packet:MediaPacket,format:ImaWavFormat,options:ImaWavOptions):ImaWavDecodedBlock {
 const {channels,sampleRate,bitsPerCode,blockAlign=0,channelLayout}=format,{maxFrameBytes,signal}=options;
 signal?.throwIfAborted();
 if(!Number.isSafeInteger(channels)||channels<1||channels>2||!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647||![2,3,4,5].includes(bitsPerCode)||!Number.isSafeInteger(blockAlign)||blockAlign<0||blockAlign>2147483647)invalid('Invalid IMA WAV format');
 if(!(packet.data instanceof Uint8Array)||typeof packet.timeBase?.num!=='bigint'||typeof packet.timeBase.den!=='bigint'||packet.timeBase.num<=0n||packet.timeBase.den<=0n||packet.pts!==null&&typeof packet.pts!=='bigint')invalid('Invalid IMA WAV packet');
 const bytes=blockAlign>0?Math.min(packet.data.length,blockAlign):packet.data.length,headerBytes=channels*4;
 if(bytes<headerBytes)invalid('Truncated IMA WAV channel headers');
 const group=groupBytes[bitsPerCode-2]!,count=groupSamples[bitsPerCode-2]!,groups=Math.floor((bytes-headerBytes)/(group*channels)),samples=1+groups*count,outputBytes=samples*channels*2;
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||!Number.isSafeInteger(outputBytes)||outputBytes>maxFrameBytes)throw new ImaWavError('resource-limit','IMA WAV frame exceeds allocation limit');
 const input=new DataView(packet.data.buffer,packet.data.byteOffset,bytes),predictors:number[]=[],indices:number[]=[];
 for(let c=0;c<channels;c++){predictors.push(input.getInt16(c*4,true));const index=input.getUint8(c*4+2);if(index>88)invalid('Invalid IMA WAV step index');indices.push(index);}
 signal?.throwIfAborted();
 const data=new Uint8Array(outputBytes),planes=Array.from({length:channels},(_,c)=>data.subarray(c*samples*2,(c+1)*samples*2)),views=planes.map(p=>new DataView(p.buffer,p.byteOffset,p.byteLength));
 const shift=bitsPerCode-1,signBit=1<<shift,gain=gains[bitsPerCode-2]!;
 for(let c=0;c<channels;c++)views[c]!.setInt16(0,predictors[c]!,true);
 for(let n=0;n<groups;n++)for(let c=0;c<channels;c++){
  signal?.throwIfAborted();let predictor=predictors[c]!,index=indices[c]!;
  for(let m=0;m<count;m++){
   let code=0;for(let b=0;b<bitsPerCode;b++){const bit=m*bitsPerCode+b,j=bit>>3,at=headerBytes+group*n*channels+(j%4)+Math.floor(j/4)*channels*4+c*4;code|=((packet.data[at]!>>(bit&7))&1)<<b;}
   const step=steps[index]!,delta=code&(signBit-1);let diff=step>>shift;
   for(let b=0;b<shift;b++)if(delta&(1<<b))diff+=step>>(shift-1-b);
   predictor=Math.max(-32768,Math.min(32767,predictor+(code&signBit?-diff:diff)));
   index=Math.max(0,Math.min(88,index+gain[delta]!));
   views[c]!.setInt16((1+n*count+m)*2,predictor,true);
  }
  predictors[c]=predictor;indices[c]=index;
 }
 const pts=packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}};
 // Non-four-bit Native paths skip the rest of block_align, bounded by packet;
 // four-bit paths consume only complete channel groups after the headers.
 return {bytesConsumed:bitsPerCode===4?headerBytes+groups*group*channels:bytes,frame:{channels,sampleRate,channelLayout:channelLayout??(channels===1?'mono':'stereo'),sampleFormat:'s16p',samples,planes,pts}};
}
