// SPDX-License-Identifier: LGPL-2.1-or-later
// Defined IHDR rejections follow pinned pngdec.c decode_ihdr_chunk. See NOTICE-PNG.
import {ExecutionError} from '@edge-ffmpeg/core';
export class PngDecodeFailure extends ExecutionError {constructor(message:string,exitCode:number,readonly publishedOutputs:readonly string[]){super('invalid-data',message,{exitCode});}}
/** Only defined Native header failures; unsupported owned decoding stays fatal. */
export function pngRejectedHeader(data:Uint8Array):boolean{
 if(data.length<33)return false;const view=new DataView(data.buffer,data.byteOffset,data.byteLength);
 if(view.getUint32(8)!==13||view.getUint32(12)!==0x49484452)return false;
 const width=view.getUint32(16),height=view.getUint32(20);
 return !width||!height||width>2147483647||height>2147483647||(8*width+1024)*(height+128)>=2147483647||![1,2,4,8,16].includes(data[24]!)||data[26]!==0;
}
