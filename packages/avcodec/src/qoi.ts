// SPDX-License-Identifier: LGPL-2.1-or-later
// QOI pixel operations and encoder choices adapt pinned qoidec.c, qoienc.c
// and qoi.h. See NOTICE-QOI for upstream provenance and bounded-input scope.
import type {MediaPacket,VideoFrameData} from '@edge-ffmpeg/avutil';
export class QoiError extends Error {}
export interface QoiDecodeOptions extends QoiOptions {/** Mirror Native packet framing, but still require every visible pixel. */readonly nativeFraming?:boolean}
export interface QoiOptions {readonly maxFrameBytes:number;readonly maxPacketBytes:number;readonly maxResidentBytes:number;readonly signal?:AbortSignal}
export interface QoiHeader {readonly width:number;readonly height:number;readonly channels:3|4;readonly colorSpace:0|1;readonly frameBytes:number}
const invalid=(message:string):never=>{throw new QoiError(message);};
const bound=(value:number)=>Number.isSafeInteger(value)&&value>0&&value<=2147483647;
function limits(options:QoiOptions){options.signal?.throwIfAborted();if(![options.maxFrameBytes,options.maxPacketBytes,options.maxResidentBytes].every(bound))invalid('Invalid QOI resource budget');}
function dimensions(width:number,height:number,channels:number){
 if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>2147483647||height>2147483647||(BigInt(width)*8n+1024n)*(BigInt(height)+128n)>=2147483647n)invalid('Invalid QOI dimensions');
 const bytes=width*height*channels;if(!Number.isSafeInteger(bytes))invalid('QOI dimensions overflow');return bytes;
}
/** By default the owned-packet API requires the standard signature and a complete raster.
 * Native accepts some malformed/truncated data with undefined tail pixels;
 * those packets are deliberately rejected rather than manufacturing pixels. */
export function inspectQoiHeader(data:Uint8Array,options:QoiDecodeOptions):QoiHeader{
 limits(options);if(!(data instanceof Uint8Array)||data.length<(options.nativeFraming?20:22)||data.length>options.maxPacketBytes)invalid('Invalid QOI packet size or budget');
 if(!options.nativeFraming&&(data[0]!==113||data[1]!==111||data[2]!==105||data[3]!==102))invalid('Invalid QOI signature');
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength),width=view.getUint32(4),height=view.getUint32(8),channels=data[12],colorSpace=data[13];
 if(channels!==3&&channels!==4||colorSpace!==0&&colorSpace!==1)invalid('Invalid QOI channels or color space');
 const frameBytes=dimensions(width,height,channels!);if(frameBytes>options.maxFrameBytes||data.length+frameBytes+260>options.maxResidentBytes)invalid('QOI decoded payload exceeds budget');
 return {width,height,channels:channels as 3|4,colorSpace:colorSpace as 0|1,frameBytes};
}
const color=(r:number,g:number,b:number,a:number)=>(r|(g<<8)|(b<<16)|(a<<24))>>>0;
const hash=(r:number,g:number,b:number,a:number)=>(r*3+g*5+b*7+a*11)&63;
export function decodeQoi(packet:MediaPacket,options:QoiDecodeOptions):VideoFrameData{
 const header=inspectQoiHeader(packet.data,options),data=packet.data,end=data.length-8,opcodeEnd=options.nativeFraming?data.length-4:end,payloadEnd=options.nativeFraming?data.length:end;
 if(packet.timeBase.num<=0n||packet.timeBase.den<=0n)invalid('Invalid QOI packet time base');
 for(let i=end;!options.nativeFraming&&i<data.length;i++)if(data[i]!==Number(i===data.length-1))invalid('Invalid QOI end marker');
 const pixels=new Uint8Array(header.frameBytes),index=new Uint32Array(64);let r=0,g=0,b=0,a=255,at=14,run=0;
 for(let offset=0;offset<pixels.length;offset+=header.channels){
  if((offset&4095)===0)options.signal?.throwIfAborted();
  if(run)run--;else{
   // Native reserves four bytes before each opcode, but literals may consume them.
   if(at>=opcodeEnd)invalid('Truncated QOI raster');const chunk=data[at++]!;
   if(chunk===254||chunk===255){const size=chunk===254?3:4;if(payloadEnd-at<size)invalid('Truncated QOI literal');r=data[at++]!;g=data[at++]!;b=data[at++]!;if(size===4)a=data[at++]!;}
   else if((chunk&192)===0){const px=index[chunk]!;r=px&255;g=(px>>>8)&255;b=(px>>>16)&255;a=px>>>24;}
   else if((chunk&192)===64){r=(r+((chunk>>>4)&3)-2)&255;g=(g+((chunk>>>2)&3)-2)&255;b=(b+(chunk&3)-2)&255;}
   else if((chunk&192)===128){if(at>=payloadEnd)invalid('Truncated QOI luma');const next=data[at++]!,vg=(chunk&63)-32;r=(r+vg-8+(next>>>4))&255;g=(g+vg)&255;b=(b+vg-8+(next&15))&255;}
   else run=chunk&63;
   index[hash(r,g,b,a)]=color(r,g,b,a);
  }
  pixels[offset]=r;pixels[offset+1]=g;pixels[offset+2]=b;if(header.channels===4)pixels[offset+3]=a;
 }
 if(!options.nativeFraming&&(run||at!==end))invalid('QOI raster does not match dimensions');options.signal?.throwIfAborted();
 return {width:header.width,height:header.height,pixelFormat:header.channels===3?'rgb24':'rgba',planes:[pixels],linesizes:[header.width*header.channels],pts:packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}},metadata:header.colorSpace===1?{colorTransfer:'linear'}:{}};
}
const int8=(value:number)=>(value<<24)>>24;
/** Tight visible rows are encoded with Native run/index/diff/luma selection.
 * A returned subarray owns a bounded packet backing allocation. */
export function encodeQoi(frame:VideoFrameData,options:QoiOptions):MediaPacket{
 limits(options);if(frame.pixelFormat!=='rgb24'&&frame.pixelFormat!=='rgba')invalid('QOI encoding requires rgb24 or rgba');
 const channels=frame.pixelFormat==='rgba'?4:3,frameBytes=dimensions(frame.width,frame.height,channels),rowBytes=frame.width*channels;
 if(frameBytes>options.maxFrameBytes||frame.planes.length!==1||frame.linesizes.length!==1)invalid('Invalid QOI input planes or budget');
 const source=frame.planes[0]!,stride=frame.linesizes[0]!;if(!(source instanceof Uint8Array)||source.length>options.maxFrameBytes||!Number.isSafeInteger(stride)||stride<rowBytes||source.length<stride*(frame.height-1)+rowBytes)invalid('Invalid QOI input stride or storage');
 if(Object.keys(frame.metadata).some(key=>key!=='colorTransfer')||frame.metadata.colorTransfer!==undefined&&frame.metadata.colorTransfer!=='linear')invalid('Unsupported QOI encoder metadata');
 const pts=frame.pts?.value??null,timeBase=frame.pts?{...frame.pts.timeBase}:{num:1n,den:25n};if(timeBase.num<=0n||timeBase.den<=0n)invalid('Invalid QOI frame time base');
 const capacity=Math.min(options.maxPacketBytes,22+frame.width*frame.height*(channels+1));if(capacity<22||source.length+capacity+264>options.maxResidentBytes)invalid('QOI encoded payload exceeds budget');
 const data=new Uint8Array(capacity),index=new Uint32Array(64),view=new DataView(data.buffer);data.set([113,111,105,102]);view.setUint32(4,frame.width);view.setUint32(8,frame.height);data[12]=channels;data[13]=Number(frame.metadata.colorTransfer==='linear');
 let at=14,previous=color(0,0,0,255),pr=0,pg=0,pb=0,pa=255,run=0;
 const put=(byte:number)=>{if(at>=capacity-8)invalid('QOI encoded packet exceeds budget');data[at++]=byte;};
 for(let y=0;y<frame.height;y++)for(let x=0;x<frame.width;x++){
  if((x&1023)===0)options.signal?.throwIfAborted();const offset=y*stride+x*channels,r=source[offset]!,g=source[offset+1]!,b=source[offset+2]!,a=channels===4?source[offset+3]!:255,px=color(r,g,b,a);
  if(px===previous){if(++run===62){put(192|(run-1));run=0;}}
  else{if(run){put(192|(run-1));run=0;}const slot=hash(r,g,b,a);if(index[slot]===px)put(slot);else{index[slot]=px;if(a===pa){const vr=int8(r-pr),vg=int8(g-pg),vb=int8(b-pb),vgr=int8(vr-vg),vgb=int8(vb-vg);
    if(vr> -3&&vr<2&&vg> -3&&vg<2&&vb> -3&&vb<2)put(64|((vr+2)<<4)|((vg+2)<<2)|(vb+2));
    else if(vgr> -9&&vgr<8&&vg> -33&&vg<32&&vgb> -9&&vgb<8){put(128|(vg+32));put(((vgr+8)<<4)|(vgb+8));}
    else{put(254);put(r);put(g);put(b);}
   }else{put(255);put(r);put(g);put(b);put(a);}}}
  previous=px;pr=r;pg=g;pb=b;pa=a;
 }
 if(run)put(192|(run-1));data[at+7]=1;at+=8;options.signal?.throwIfAborted();
 return {streamIndex:0,data:data.subarray(0,at),pts,dts:pts,duration:1n,timeBase:{...timeBase},flags:1};
}
