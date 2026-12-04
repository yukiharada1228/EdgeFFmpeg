// SPDX-License-Identifier: LGPL-2.1-or-later
// Header/token, monochrome raster and P4 output semantics adapt pinned pnm.c,
// pnmdec.c and pnmenc.c. Copyright (c) 2002, 2003 Fabrice Bellard. See NOTICE-PBM.
import type {MediaPacket,VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
export class PbmError extends Error {}
export interface PbmOptions {readonly maxFrameBytes:number;readonly maxPacketBytes:number;readonly maxHeaderBytes?:number;readonly signal?:AbortSignal}
export interface PbmHeader {readonly type:1|4;readonly width:number;readonly height:number;readonly rowBytes:number;readonly frameBytes:number;readonly headerBytes:number}
const space=(c:number)=>c===32||c===10||c===13||c===9;
const limit=(n:number)=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
function dimensions(width:number,height:number){if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>2147483647||height>2147483647||(8n*BigInt(width)+1024n)*(BigInt(height)+128n)>=2147483647n)throw new PbmError('Invalid PBM dimensions');}
function atoi(token:string):number{
 const match=/^[\t\n\v\f\r ]*([+-]?\d+)/.exec(token);if(!match)return 0;let value=BigInt(match[1]!);if(value>(1n<<63n)-1n)value=(1n<<63n)-1n;if(value< -(1n<<63n))value= -(1n<<63n);return Number(BigInt.asIntN(32,value));
}
/** Incremental bounded equivalent of the three pnm_get tokens for P1/P4.
 * The final header consumes exactly one delimiter, including CR without LF. */
export class PbmHeaderParser {
 #count=0;#stage=0;#token='';#mode:'skip'|'comment'|'token'='skip';#type:1|4=4;#width=0;#done:PbmHeader|null=null;
 constructor(readonly maxHeaderBytes=4096,readonly signal?:AbortSignal){if(!limit(maxHeaderBytes)||maxHeaderBytes>65536)throw new PbmError('Invalid PBM header budget');}
 push(byte:number):PbmHeader|null{
  this.signal?.throwIfAborted();if(this.#done)throw new PbmError('PBM header already complete');if(!Number.isInteger(byte)||byte<0||byte>255)throw new PbmError('Invalid PBM header byte');
  if(++this.#count>this.maxHeaderBytes)throw new PbmError('PBM header exceeds budget');
  if(this.#count===1&&byte!==80||this.#count===2&&byte!==49&&byte!==52)throw new PbmError('Unsupported PBM signature');
  if(this.#mode==='comment'){if(byte===10)this.#mode='skip';return null;}
  if(this.#mode==='skip'){if(byte===35){this.#mode='comment';return null;}if(space(byte))return null;this.#mode='token';this.#token=String.fromCharCode(byte);return null;}
  if(!space(byte)&&this.#token.length<31){this.#token+=String.fromCharCode(byte);return null;}
  const token=this.#token;this.#token='';this.#mode='skip';
  if(this.#stage++===0){this.#type=token[1]==='1'?1:4;return null;}
  if(this.#stage===2){this.#width=atoi(token);return null;}
  const width=this.#width,height=atoi(token);
  if(!space(byte))throw new PbmError('Invalid PBM header delimiter');dimensions(width,height);
  const layout=pixelLayout('monow',width,height);this.#done=Object.freeze({type:this.#type,width,height,rowBytes:layout.planes[0]!.rowBytes,frameBytes:layout.bytes,headerBytes:this.#count});return this.#done;
 }
}
export function inspectPbmHeader(data:Uint8Array,options:{readonly maxHeaderBytes?:number;readonly signal?:AbortSignal}={}):PbmHeader{
 const parser=new PbmHeaderParser(options.maxHeaderBytes,options.signal);for(const byte of data){const header=parser.push(byte);if(header)return header;}throw new PbmError('Truncated PBM header');
}
function budgets(options:PbmOptions){options.signal?.throwIfAborted();if(!limit(options.maxFrameBytes)||!limit(options.maxPacketBytes)||!limit(options.maxHeaderBytes??4096)||(options.maxHeaderBytes??4096)>65536)throw new PbmError('Invalid PBM resource budget');}
/** One PBM image (P1 ASCII or P4 binary), with owned tight monow pixels.
 * Trailing packet bytes are not interpreted as a second image by this API. */
export function decodePbm(packet:MediaPacket,options:PbmOptions):VideoFrameData{
 budgets(options);const data=packet.data;if(!(data instanceof Uint8Array)||data.length>options.maxPacketBytes)throw new PbmError('PBM packet exceeds budget');
 if(packet.timeBase.num<=0n||packet.timeBase.den<=0n)throw new PbmError('Invalid PBM time base');
 const header=inspectPbmHeader(data,options);if(header.frameBytes>options.maxFrameBytes)throw new PbmError('PBM frame exceeds budget');
 if(data.length-header.headerBytes<header.frameBytes)throw new PbmError('Truncated PBM raster');
 const pixels=new Uint8Array(header.frameBytes);let at=header.headerBytes;
 if(header.type===4){for(let row=0;row<header.height;row++){options.signal?.throwIfAborted();pixels.set(data.subarray(at,at+header.rowBytes),row*header.rowBytes);at+=header.rowBytes;}}
 else for(let row=0;row<header.height;row++)for(let x=0;x<header.width;x++){
  if((x&4095)===0)options.signal?.throwIfAborted();while(at<data.length&&(data[at]!<48||data[at]!>57)){if((at&4095)===0)options.signal?.throwIfAborted();at++;}if(at>=data.length)throw new PbmError('Truncated PBM ASCII raster');const value=data[at++]!&1;pixels[row*header.rowBytes+(x>>3)]=pixels[row*header.rowBytes+(x>>3)]!|(value<<(7-(x&7)));
 }
 return {width:header.width,height:header.height,pixelFormat:'monow',planes:[pixels],linesizes:[header.rowBytes],pts:packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}},metadata:{}};
}
/** Native P4 header and visible packed row bytes, including unused tail bits. */
export function encodePbm(frame:VideoFrameData,options:PbmOptions):MediaPacket{
 budgets(options);if(frame.pixelFormat!=='monow')throw new PbmError('PBM encoding requires monow input');
 dimensions(frame.width,frame.height);const layout=pixelLayout('monow',frame.width,frame.height),rowBytes=layout.planes[0]!.rowBytes;
 if(layout.bytes>options.maxFrameBytes||frame.planes.length!==1||frame.linesizes.length!==1)throw new PbmError('Invalid PBM frame budget or planes');
 const source=frame.planes[0]!,stride=frame.linesizes[0]!;if(!(source instanceof Uint8Array)||source.length>options.maxFrameBytes||!Number.isSafeInteger(stride)||stride<rowBytes||source.length<stride*(frame.height-1)+rowBytes)throw new PbmError('Invalid PBM frame storage');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new PbmError('Invalid PBM frame time base');
 if(Object.keys(frame.metadata).length)throw new PbmError('Unsupported PBM frame metadata');
 const header=new TextEncoder().encode(`P4\n${frame.width} ${frame.height}\n`),size=header.length+layout.bytes;
 if(header.length>(options.maxHeaderBytes??4096))throw new PbmError('PBM encoded header exceeds budget');if(size>options.maxPacketBytes)throw new PbmError('PBM encoded packet exceeds budget');const data=new Uint8Array(size);data.set(header);
 for(let row=0;row<frame.height;row++){options.signal?.throwIfAborted();data.set(source.subarray(row*stride,row*stride+rowBytes),header.length+row*rowBytes);}
 const pts=frame.pts?.value??null,timeBase=frame.pts?{...frame.pts.timeBase}:{num:1n,den:25n};return {streamIndex:0,data,pts,dts:pts,duration:1n,timeBase,flags:1};
}
