/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavcodec/dcadec.c adaptation (dcadec_decode_frame for the core substream, the
 * core_only option, -flags bitexact selecting the fixed-point filter bank). Anything Native would decode beyond the
 * core (an EXSS with XLL/LBR/XBR/X96/XXCH assets, or an XCH/XXCH/X96 extension whose sync word the core search finds)
 * is refused with DcaUnsupportedError unless core_only is set, when Native itself ignores it.
 * See ../../NOTICE-DCA and ../../COPYING.LGPLv2.1.
 */
import {DcaCore,DcaCoreError,dcaConvertBitstream,DCA_SYNCWORD_CORE_BE,DCA_SYNCWORD_SUBSTREAM} from './core.js';
import type {DcaCoreFrame,DcaErrorKind} from './core.js';
const MIN_PACKET_SIZE=16,MAX_PACKET_SIZE=0x104000;
/** A stream feature this port does not decode although Native would. */
export class DcaUnsupportedError extends Error {}
export interface DcaDecoderOptions {
 /** -core_only 1 */readonly coreOnly:boolean;
 /** AV_CODEC_FLAG_BITEXACT: the fixed-point filter bank and S32P output. */readonly bitexact:boolean;
}
export type DcaDecodeResult={readonly frame:DcaCoreFrame;readonly error:null}|{readonly frame:null;readonly error:DcaErrorKind;readonly message:string};
const rb32=(data:Uint8Array,at:number)=>(((data[at]??0)<<24)|((data[at+1]??0)<<16)|((data[at+2]??0)<<8)|(data[at+3]??0))>>>0;
export class DcaDecoder {
 private readonly core:DcaCore;
 private buffer=new Uint8Array(0);
 constructor(readonly options:DcaDecoderOptions){this.core=new DcaCore({coreOnly:options.coreOnly});}
 /** dcadec_decode_frame on one parser packet. */
 decode(packet:Uint8Array):DcaDecodeResult{
  const failed=(error:DcaErrorKind,message:string):DcaDecodeResult=>({frame:null,error,message});
  let input=packet,inputSize=packet.length;
  if(inputSize<MIN_PACKET_SIZE||inputSize>MAX_PACKET_SIZE)return failed('invalid','Invalid packet size');
  const mrk=rb32(input,0);
  if(mrk!==DCA_SYNCWORD_CORE_BE&&mrk!==DCA_SYNCWORD_SUBSTREAM){
   // av_fast_padded_malloc(input_size): the converted words land in a buffer at least input_size + 64 bytes long.
   if(this.buffer.length<inputSize+64)this.buffer=new Uint8Array(inputSize+64);
   let ret=-1;
   for(let i=0;i<inputSize-MIN_PACKET_SIZE+1&&ret<0;i++)ret=dcaConvertBitstream(packet,i,inputSize-i,this.buffer,this.buffer.length);
   if(ret<0)return failed('invalid','Not a valid DCA frame');
   input=this.buffer;inputSize=ret;
  }
  let at=0,core=false;
  if(rb32(input,0)===DCA_SYNCWORD_CORE_BE){
   try{this.core.parse(input,0,inputSize);}catch(error){if(error instanceof DcaCoreError)return failed(error.kind,error.message);throw error;}
   core=true;
   const frameSize=(this.core.frameSize+3)&~3;
   if(inputSize-4>frameSize)at=frameSize;
  }
  if(!this.options.coreOnly){
   if(rb32(input,at)===DCA_SYNCWORD_SUBSTREAM)throw new DcaUnsupportedError('DTS extension substreams (EXSS: DTS-HD XLL lossless, LBR/DTS Express, XBR, X96, XXCH) are not implemented; -core_only 1 decodes the core substream as Native does');
   const extension=core?this.core.extension():null;
   if(extension)throw new DcaUnsupportedError(`The DTS core ${extension.toUpperCase()} extension is not implemented; -core_only 1 decodes the core channels as Native does`);
  }
  if(!core)return failed('invalid','No valid DCA sub-stream found');
  try{return {frame:this.core.filter(this.options.bitexact),error:null};}
  catch(error){if(error instanceof DcaCoreError)return failed(error.kind,error.message);throw error;}
 }
}
