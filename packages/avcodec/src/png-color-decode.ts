// SPDX-License-Identifier: LGPL-2.1-or-later
// PNG color population and gamma lifetime adapt pinned pngdec.c/csp.c. See NOTICE-PNG.
import {PngError} from './png-error.js';
import {pngCrc32} from './png-crc.js';
import {pngColorPrimaryFromCoordinates} from './png-color.js';
export interface PngColorState {readonly colorPrimaries:number;readonly colorTransfer:number;readonly gamma:number}
export interface PngColorInspectionOptions {
 /** Actual decode only; stream probing intentionally leaves this false. */readonly hasIccProfile?:boolean;
 readonly maxPacketBytes:number;readonly maxChunks?:number;readonly verifyCrc?:boolean;readonly signal?:AbortSignal;readonly state?:PngColorState;
}
export interface PngColorInspection {
 readonly metadata:{colorPrimaries:number;colorTransfer:number;colorSpace:0;colorRange:0|1|2;gamma?:string};readonly state:PngColorState;
}
const signature=[137,80,78,71,13,10,26,10];
/** Bounded color-header inspection, not pixel/IDAT validation. State is a value
 * snapshot: callers commit it only after a successful image decode. ICC side
 * data is not inflated by this path. Actual decoding supplies validated early
 * profile presence; probing omits it to match Native AVDISCARD_ALL. */
export function inspectPngColor(data:Uint8Array,options:PngColorInspectionOptions):PngColorInspection{
 const {signal}=options;signal?.throwIfAborted();const maxChunks=options.maxChunks??4096;
 if(!Number.isInteger(options.maxPacketBytes)||options.maxPacketBytes<1||options.maxPacketBytes>2147483647||!Number.isInteger(maxChunks)||maxChunks<1||maxChunks>1048576||options.verifyCrc!==undefined&&typeof options.verifyCrc!=='boolean'||options.hasIccProfile!==undefined&&typeof options.hasIccProfile!=='boolean')throw new PngError('Invalid PNG color inspection budget');
 if(!(data instanceof Uint8Array)||data.length>options.maxPacketBytes||data.length<8||signature.some((byte,i)=>data[i]!==byte))throw new PngError('Invalid PNG color packet');
 const state=options.state;if(state!==undefined&&(!state||typeof state!=='object'))throw new PngError('Invalid PNG decoder color state');let primaries=state===undefined?2:state.colorPrimaries,transfer=state===undefined?2:state.colorTransfer,gamma=state===undefined?0:state.gamma;
 if(!Number.isInteger(primaries)||(primaries<0||primaries>2147483647)||!Number.isInteger(transfer)||(transfer<0||transfer>2147483647)||!Number.isInteger(gamma)||gamma< -2147483648||gamma>2147483647)throw new PngError('Invalid PNG decoder color state');
 let count=0,header=false,ended=false,srgb=false,cicp:readonly number[]|undefined,chrm:readonly number[]|undefined,tag:string|undefined,metadata:PngColorInspection['metadata']|undefined;
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength);
 for(let at=8;at<data.length;){signal?.throwIfAborted();if(++count>maxChunks)throw new PngError('PNG color chunk budget exceeded');if(data.length-at<12)throw new PngError('Truncated PNG color chunk');const length=view.getUint32(at),end=at+12+length;if(end>data.length)throw new PngError('PNG color chunk exceeds packet');const name=String.fromCharCode(...data.subarray(at+4,at+8)),body=at+8;if(!/^[A-Za-z]{4}$/.test(name))throw new PngError('Invalid PNG color chunk type');if((options.verifyCrc??true)&&pngCrc32(data,at+4,end-4,signal)!==view.getUint32(end-4))throw new PngError('PNG color chunk CRC mismatch');
  if(!header&&name!=='IHDR')throw new PngError('PNG color IHDR must be first');
  if(name==='IHDR'){if(header||length!==13)throw new PngError('Invalid PNG color IHDR');header=true;}
  else if(name==='gAMA'){gamma=length>=4?view.getInt32(body):0;tag=String(gamma)+'/100000';}
  else if(!metadata&&name==='sRGB')srgb=true;
  else if(!metadata&&name==='cICP')cicp=Array.from({length:4},(_,i)=>i<length?data[body+i]!:0);
  else if(!metadata&&name==='cHRM')chrm=Array.from({length:8},(_,i)=>length>=4*(i+1)?view.getUint32(body+4*i):0);
  else if(name==='IDAT'&&!metadata){let range:0|1|2=2;
   if(cicp){if(cicp[0]!<23)primaries=cicp[0]!;if(cicp[1]!<19)transfer=cicp[1]!;range=cicp[3]===0?1:cicp[3]===1?2:0;}
   else if(options.hasIccProfile){/* ICC retains existing codec colors. */}
   else if(srgb){primaries=1;transfer=13;}
   else if(chrm){const primary=pngColorPrimaryFromCoordinates(chrm);if(primary!==2)primaries=primary;}
   if(cicp||options.hasIccProfile||srgb)tag=undefined;
   else if(gamma>45355&&gamma<45555)transfer=4;
   else if(gamma>35614&&gamma<35814)transfer=5;
   else if(gamma>38362&&gamma<38562)transfer=17;
   else if(gamma>99900&&gamma<100100)transfer=8;
   metadata={colorPrimaries:primaries,colorTransfer:transfer,colorSpace:0,colorRange:range};
  }else if(name==='IEND'){if(length||!metadata)throw new PngError('Invalid PNG color IEND');ended=true;break;}
  at=end;
 }
 if(!ended||!metadata)throw new PngError('Incomplete PNG color packet');
 return {metadata:{...metadata,...(tag===undefined?{}:{gamma:tag})},state:{colorPrimaries:primaries,colorTransfer:transfer,gamma}};
}
