// SPDX-License-Identifier: LGPL-2.1-or-later
// Header tokenisation, maxval scaling, raster decoding and P5/P6/P7 output
// adapt pinned libavcodec/pnm.c (ff_pnm_decode_header), pnmdec.c
// (pnm_decode_frame), pnmenc.c (pnm_encode_frame) and pamenc.c
// (pam_encode_frame). Copyright (c) 2002, 2003 Fabrice Bellard; pamenc.c
// Copyright (c) 2002, 2003 Fabrice Bellard. See NOTICE-NETPBM.
import type {MediaPacket,VideoFrameData} from '@edge-ffmpeg/avutil';
export class PnmError extends Error {}
/** Raised for inputs this port refuses rather than decodes (PFM/PHM float maps). */
export class PnmUnsupportedError extends PnmError {}
/** Decoder/encoder identity: only pgmyuv changes header interpretation (AV_CODEC_ID_PGMYUV). */
export type PnmCodec='pbm'|'pgm'|'ppm'|'pgmyuv'|'pam';
export const pnmCodecs:readonly PnmCodec[]=Object.freeze(['pbm','pgm','ppm','pgmyuv','pam']);
/** Decoded AVPixelFormat names (native-endian 16-bit storage is little-endian on every supported host). */
export type PnmPixelFormat='monow'|'monob'|'gray'|'gray16le'|'ya8'|'ya16le'|'rgb24'|'rgb48le'|'rgba'|'rgba64le'|'yuv420p'|'yuv420p9le'|'yuv420p10le'|'yuv420p16le';
export interface PnmHeaderResult {
 /** ff_pnm_decode_header returned >= 0. */
 readonly ok:boolean;
 /** Bytestream position after the call (absolute index into the data). */
 readonly position:number;
 /** s->type: magic digit, or 'F'/'f'/'H'/'h' minus '0' for float maps. */
 readonly type:number;
 /** PFM/PHM magic (P F, P f, P H, P h). Refused by this port after the dimensions parse. */
 readonly float:boolean;
 readonly pixelFormat:PnmPixelFormat|null;
 readonly width:number;readonly height:number;readonly maxval:number;
}
/**
 * The AVCodecContext fields ff_pnm_decode_header writes as it goes (pix_fmt and
 * ff_set_dimensions). They persist even when the header is then rejected, and
 * the parser's context carries them across calls into the stream parameters.
 */
export interface PnmCodecState {pixelFormat:string|null;width:number;height:number}
export interface PnmOptions {readonly maxFrameBytes:number;readonly maxPacketBytes:number;readonly signal?:AbortSignal}
const space=(c:number)=>c===32||c===10||c===13||c===9;
/** C string view of a pnm_get buffer: strcmp/atoi stop at the first NUL. */
const cString=(token:string)=>{const nul=token.indexOf('\0');return nul<0?token:token.slice(0,nul);};
/** atoi/strtol assigned to int: leading whitespace, sign, digits; long clamps then int truncation. */
function atoi(token:string):number{
 const match=/^[\t\n\v\f\r ]*([+-]?\d+)/.exec(cString(token));if(!match)return 0;let value=BigInt(match[1]!);if(value>(1n<<63n)-1n)value=(1n<<63n)-1n;if(value< -(1n<<63n))value= -(1n<<63n);return Number(BigInt.asIntN(32,value));
}
/** av_image_check_size(w, h, 0, NULL). */
const imageSizeValid=(w:number,h:number)=>w>0&&h>0&&(BigInt(w)+128n)*(BigInt(h)+128n)<BigInt(Math.floor(2147483647/8));
const planarYuv=(format:PnmPixelFormat)=>format.startsWith('yuv420p');
/** Literal ff_pnm_decode_header over data[start, end), for the parser and the decoder. */
export function decodePnmHeader(data:Uint8Array,start:number,end:number,codec:PnmCodec,avctx:PnmCodecState={pixelFormat:null,width:0,height:0}):PnmHeaderResult{
 let pos=start,type=0,float=false,pixelFormat:PnmPixelFormat|null=null,width=0,height=0,maxval=0;
 const fail=():PnmHeaderResult=>Object.freeze({ok:false,position:pos,type,float,pixelFormat,width,height,maxval});
 if(end-pos<3||data[pos]!==80||(data[pos+1]!<49||data[pos+1]!>55&&data[pos+1]!==102&&data[pos+1]!==70&&data[pos+1]!==72&&data[pos+1]!==104)){
  if(end>pos)pos++;if(end>pos)pos++;return fail();
 }
 // pnm_get: skip spaces and '#' comments, then copy up to 31 non-space bytes.
 const get=():string=>{
  let c=-1;
  while(pos<end){c=data[pos++]!;if(c===35){while(c!==10&&pos<end)c=data[pos++]!;}else if(!space(c))break;}
  let s='';
  while(pos<end&&!space(c)&&s.length<31){s+=String.fromCharCode(c);c=data[pos++]!;}
  return s;
 };
 const magic=get(),kind=magic.charCodeAt(1);type=kind-48;
 if(kind===70||kind===72){float=true;avctx.pixelFormat='gbrpf32le';}else if(kind===102||kind===104){float=true;avctx.pixelFormat='grayf32le';}
 else if(type===1||type===4)pixelFormat='monow';
 else if(type===2||type===5)pixelFormat=codec==='pgmyuv'?'yuv420p':'gray';
 else if(type===3||type===6)pixelFormat='rgb24';
 else if(type===7){
  let w=-1,h=-1,depth=-1,tupleType='';maxval=-1;
  for(;;){
   const tag=cString(get());
   if(tag==='WIDTH')w=atoi(get());
   else if(tag==='HEIGHT')h=atoi(get());
   else if(tag==='DEPTH')depth=atoi(get());
   else if(tag==='MAXVAL')maxval=atoi(get());
   else if(tag==='TUPLTYPE'||tag==='TUPLETYPE')tupleType=cString(get());
   else if(tag==='ENDHDR')break;
   else return fail();
  }
  if(!space(data[pos-1]!))return fail();
  if(w<=0||h<=0||maxval<=0||maxval>65535||depth<=0||tupleType===''||!imageSizeValid(w,h)||pos>=end)return fail();
  width=w;height=h;avctx.width=w;avctx.height=h;
  if(depth===1)pixelFormat=maxval===1?'monob':maxval<256?'gray':'gray16le';
  else if(depth===2)pixelFormat=maxval<256?'ya8':'ya16le';
  else if(depth===3)pixelFormat=maxval<256?'rgb24':'rgb48le';
  else if(depth===4)pixelFormat=maxval<256?'rgba':'rgba64le';
  else{pixelFormat=null;return fail();}
  avctx.pixelFormat=pixelFormat;
  return Object.freeze({ok:true,position:pos,type,float,pixelFormat,width,height,maxval});
 }else throw new PnmError('Unreachable PNM magic');
 if(pixelFormat)avctx.pixelFormat=pixelFormat;
 const w=atoi(get()),h=atoi(get());
 if(w<=0||h<=0||!imageSizeValid(w,h)||pos>=end)return fail();
 width=w;height=h;avctx.width=w;avctx.height=h;
 // PFM/PHM: the scale token and float rasters are not ported. The parser and
 // decoder refuse them here, after the dimensions native would also accept.
 if(float)return Object.freeze({ok:true,position:pos,type,float,pixelFormat,width,height,maxval});
 if(pixelFormat!=='monow'){
  maxval=atoi(get());
  if(maxval<=0||maxval>65535)maxval=255; // native logs "Invalid maxval" and continues
  if(maxval>=256){
   if(pixelFormat==='gray')pixelFormat='gray16le';
   else if(pixelFormat==='rgb24')pixelFormat='rgb48le';
   else if(pixelFormat==='yuv420p')pixelFormat=maxval<512?'yuv420p9le':maxval<1024?'yuv420p10le':'yuv420p16le';
   else{pixelFormat=null;avctx.pixelFormat=null;return fail();}
   avctx.pixelFormat=pixelFormat;
  }
 }else maxval=1;
 if(!space(data[pos-1]!))return fail();
 if(planarYuv(pixelFormat!)){
  if(width&1)return fail();
  const stacked=height*2;if(stacked%3)return fail();
  height=stacked/3;avctx.height=height;
 }
 return Object.freeze({ok:true,position:pos,type,float,pixelFormat,width,height,maxval});
}
/** Tight plane geometry (av_image_fill_arrays with align 1) for the formats the PNM family produces or consumes. */
export function pnmPlaneLayout(pixelFormat:string,width:number,height:number):{readonly rowBytes:number;readonly rows:number}[]{
 const halfW=(width+1)>>1,halfH=(height+1)>>1;
 switch(pixelFormat){
  case 'monow':case 'monob':return [{rowBytes:(width+7)>>3,rows:height}];
  case 'gray':return [{rowBytes:width,rows:height}];
  case 'gray16le':case 'gray16be':case 'ya8':return [{rowBytes:width*2,rows:height}];
  case 'ya16le':case 'ya16be':case 'rgba':return [{rowBytes:width*4,rows:height}];
  case 'rgb24':return [{rowBytes:width*3,rows:height}];
  case 'rgb48le':case 'rgb48be':return [{rowBytes:width*6,rows:height}];
  case 'rgba64le':case 'rgba64be':return [{rowBytes:width*8,rows:height}];
  case 'yuv420p':return [{rowBytes:width,rows:height},{rowBytes:halfW,rows:halfH},{rowBytes:halfW,rows:halfH}];
  case 'yuv420p9le':case 'yuv420p10le':case 'yuv420p16le':case 'yuv420p16be':return [{rowBytes:width*2,rows:height},{rowBytes:halfW*2,rows:halfH},{rowBytes:halfW*2,rows:halfH}];
  default:throw new PnmError(`Unsupported PNM pixel format: ${pixelFormat}`);
 }
}
/** av_image_get_buffer_size(pix_fmt, w, h, 1). */
export function pnmFrameBytes(pixelFormat:string,width:number,height:number):number{return pnmPlaneLayout(pixelFormat,width,height).reduce((sum,plane)=>sum+plane.rowBytes*plane.rows,0);}
function budgets(options:PnmOptions){options.signal?.throwIfAborted();for(const n of [options.maxFrameBytes,options.maxPacketBytes])if(!Number.isSafeInteger(n)||n<1||n>2147483647)throw new PnmError('Invalid PNM resource budget');}
/**
 * One pnm_decode_frame call on a whole packet, returning owned tight planes in
 * the native decoded pixel format. Malformed input raises PnmError (native
 * AVERROR_INVALIDDATA); PFM/PHM raise PnmUnsupportedError. `avctx`, when given, receives the codec context fields
 * ff_pnm_decode_header sets (they persist even when the packet is then rejected).
 */
export function decodePnm(packet:MediaPacket,codec:PnmCodec,options:PnmOptions,avctx?:PnmCodecState):VideoFrameData{
 budgets(options);const data=packet.data;
 if(!(data instanceof Uint8Array)||data.length>options.maxPacketBytes)throw new PnmError('PNM packet exceeds budget');
 if(!pnmCodecs.includes(codec))throw new PnmError('Unknown PNM codec');
 if(packet.timeBase.num<=0n||packet.timeBase.den<=0n)throw new PnmError('Invalid PNM time base');
 const end=data.length,header=decodePnmHeader(data,0,end,codec,avctx);
 if(!header.ok)throw new PnmError('Invalid PNM header');
 if(header.float)throw new PnmUnsupportedError('PFM/PHM float maps are not implemented');
 const {width,height,maxval,type}=header,pixelFormat=header.pixelFormat!;let pos=header.position;
 // Out-of-range reads see AV_INPUT_BUFFER_PADDING_SIZE zero bytes.
 const at=(index:number)=>index<end?data[index]!:0;
 if(Math.trunc(width*height/8)>end-pos)throw new PnmError('Truncated PNM raster');
 const layout=pnmPlaneLayout(pixelFormat,width,height),frameBytes=layout.reduce((sum,plane)=>sum+plane.rowBytes*plane.rows,0);
 if(frameBytes>options.maxFrameBytes)throw new PnmError('PNM frame exceeds budget');
 const planes=layout.map(plane=>new Uint8Array(plane.rowBytes*plane.rows)),linesizes=layout.map(plane=>plane.rowBytes);
 const scale16=(v:number,f:number)=>(((Math.imul(v,f)+16384)>>>0)>>>15)&65535;
 if(planarYuv(pixelFormat)){
  let n=width;if(maxval>=256)n*=2;
  if(Math.trunc(n*height*3/2)>end-pos)throw new PnmError('Truncated PNM YUV raster');
  const [luma,cb,cr]=planes as [Uint8Array,Uint8Array,Uint8Array],chromaStride=linesizes[1]!;
  if(pixelFormat==='yuv420p16le'){
   const f=Math.trunc((65535*32768+(maxval>>1))/maxval);
   const copyScaled=(target:Uint8Array,offset:number,bytes:number)=>{for(let j=0;j<bytes>>1;j++){const v=data[pos+2*j]!<<8|data[pos+2*j+1]!,s=scale16(v,f);target[offset+2*j]=s&255;target[offset+2*j+1]=s>>8;}pos+=bytes;};
   for(let i=0;i<height;i++){options.signal?.throwIfAborted();copyScaled(luma,i*linesizes[0]!,n);}
   const half=n>>1;for(let i=0;i<height>>1;i++){copyScaled(cb,i*chromaStride,half);copyScaled(cr,i*chromaStride,half);}
  }else{
   const samplecpy=(target:Uint8Array,offset:number,bytes:number)=>{if(maxval<=255)target.set(data.subarray(pos,pos+bytes),offset);else for(let j=0;j<bytes>>1;j++){target[offset+2*j]=data[pos+2*j+1]!;target[offset+2*j+1]=data[pos+2*j]!;}pos+=bytes;};
   for(let i=0;i<height;i++){options.signal?.throwIfAborted();samplecpy(luma,i*linesizes[0]!,n);}
   const half=n>>1;for(let i=0;i<height>>1;i++){samplecpy(cb,i*chromaStride,half);samplecpy(cr,i*chromaStride,half);}
  }
 }else{
  let n:number,components:number,sampleLen:number,upgrade=0,mono=false;
  switch(pixelFormat){
   case 'rgba64le':n=width*8;components=4;sampleLen=16;if(maxval<65535)upgrade=2;break;
   case 'rgb48le':n=width*6;components=3;sampleLen=16;if(maxval<65535)upgrade=2;break;
   case 'rgba':n=width*4;components=4;sampleLen=8;break;
   case 'rgb24':n=width*3;components=3;sampleLen=8;if(maxval<255)upgrade=1;break;
   case 'gray':n=width;components=1;sampleLen=8;if(maxval<255)upgrade=1;break;
   case 'ya8':n=width*2;components=2;sampleLen=8;break;
   case 'gray16le':n=width*2;components=1;sampleLen=16;if(maxval<65535)upgrade=2;break;
   case 'ya16le':n=width*4;components=2;sampleLen=16;if(maxval<65535)upgrade=2;break;
   default:n=(width+7)>>3;components=1;sampleLen=1;mono=true;
  }
  const target=planes[0]!,linesize=linesizes[0]!;
  if(n*height>end-pos)throw new PnmError('Truncated PNM raster');
  if(type<4||mono&&type===7){
   const full=sampleLen===16?65535:(1<<sampleLen)-1;
   for(let i=0;i<height;i++){
    options.signal?.throwIfAborted();const row=i*linesize;let bit=0;
    for(let j=0;j<width*components;j++){
     let c=0,v=0;
     if(type<4)while(pos<end&&(data[pos]!<48||data[pos]!>57))pos++;
     if(pos>=end)throw new PnmError('Truncated PNM ASCII raster');
     if(mono)v=data[pos++]!&1;
     else{
      for(let k=0;k<6&&c<=9;k++){v=10*v+c;c=(at(pos++)-48)>>>0;}
      if(v>maxval)throw new PnmError(`value ${v} larger than maxval ${maxval}`);
     }
     const sample=Math.floor((full*v+(maxval>>1))/maxval)>>>0;
     if(sampleLen===16){target[row+2*j]=sample&255;target[row+2*j+1]=(sample>>8)&255;}
     else{
      // put_bits: MSB-first, low sampleLen bits of the value.
      const value=sample&full;
      for(let b=sampleLen-1;b>=0;b--){if((value>>b)&1)target[row+(bit>>3)]=target[row+(bit>>3)]!|(128>>(bit&7));bit++;}
     }
    }
   }
  }else{
   for(let i=0;i<height;i++){
    options.signal?.throwIfAborted();const row=i*linesize;
    if(!upgrade){if(maxval<=255)target.set(data.subarray(pos,pos+n),row);else for(let j=0;j<n>>1;j++){target[row+2*j]=data[pos+2*j+1]!;target[row+2*j+1]=data[pos+2*j]!;}}
    else if(upgrade===1){const f=Math.trunc((255*128+Math.trunc(maxval/2))/maxval);for(let j=0;j<n;j++)target[row+j]=((data[pos+j]!*f+64)>>>7)&255;}
    else{const f=Math.trunc((65535*32768+Math.trunc(maxval/2))/maxval);for(let j=0;j<n>>1;j++){const v=data[pos+2*j]!<<8|data[pos+2*j+1]!,s=scale16(v,f);target[row+2*j]=s&255;target[row+2*j+1]=s>>8;}}
    pos+=n;
   }
  }
 }
 return {width,height,pixelFormat,planes,linesizes,pts:packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}},metadata:{}};
}
/** Encoder pix_fmts lists in pinned declaration order (CODEC_PIXFMTS). */
export const pnmEncoderPixelFormats:Readonly<Record<PnmCodec,readonly string[]>>=Object.freeze({
 pbm:Object.freeze(['monow']),
 pgm:Object.freeze(['gray','gray16be']),
 ppm:Object.freeze(['rgb24','rgb48be']),
 pgmyuv:Object.freeze(['yuv420p','yuv420p16be']),
 pam:Object.freeze(['rgb24','rgba','rgb48be','rgba64be','gray','ya8','gray16be','ya16be','monob']),
});
const pamTuple:Readonly<Record<string,readonly [number,number,number,string]>>={monob:[1,1,1,'BLACKANDWHITE'],gray:[1,1,255,'GRAYSCALE'],gray16be:[2,1,65535,'GRAYSCALE'],ya8:[2,2,255,'GRAYSCALE_ALPHA'],ya16be:[4,2,65535,'GRAYSCALE_ALPHA'],rgb24:[3,3,255,'RGB'],rgba:[4,4,255,'RGB_ALPHA'],rgb48be:[6,3,65535,'RGB'],rgba64be:[8,4,65535,'RGB_ALPHA']};
/** pnm_encode_frame's "pgmyuv needs even width and height" AVERROR(EINVAL). */
export class PnmEncoderInputError extends PnmError {}
function frameStorage(frame:VideoFrameData,options:PnmOptions){
 if(!Number.isInteger(frame.width)||!Number.isInteger(frame.height)||!imageSizeValid(frame.width,frame.height))throw new PnmError('Invalid PNM frame dimensions');
 const layout=pnmPlaneLayout(frame.pixelFormat,frame.width,frame.height);
 if(frame.planes.length!==layout.length||frame.linesizes.length!==layout.length)throw new PnmError('Invalid PNM frame planes');
 layout.forEach((plane,index)=>{const source=frame.planes[index]!,stride=frame.linesizes[index]!;if(!(source instanceof Uint8Array)||source.length>options.maxFrameBytes||!Number.isSafeInteger(stride)||stride<plane.rowBytes||source.length<stride*(plane.rows-1)+plane.rowBytes)throw new PnmError('Invalid PNM frame storage');});
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new PnmError('Invalid PNM frame time base');
 if(Object.keys(frame.metadata).length)throw new PnmError('Unsupported PNM frame metadata');
 return layout;
}
/** Native P5/P6 (pnmenc.c), stacked P5 (pgmyuv) and P7 (pamenc.c) packets. P4 stays in encodePbm. */
export function encodePnm(frame:VideoFrameData,codec:Exclude<PnmCodec,'pbm'>,options:PnmOptions):MediaPacket{
 budgets(options);if(!['pgm','ppm','pgmyuv','pam'].includes(codec))throw new PnmError('Unknown PNM encoder');
 if(!pnmEncoderPixelFormats[codec].includes(frame.pixelFormat))throw new PnmError(`The ${codec} encoder does not support ${frame.pixelFormat} input`);
 frameStorage(frame,options);
 const w=frame.width,h=frame.height,format=frame.pixelFormat,text=new TextEncoder();
 const rows:{plane:number;row:number;bytes:number}[]=[];let header:Uint8Array,monob=false;
 if(codec==='pam'){
  const [bytesPerPixel,depth,maxval,tuple]=pamTuple[format]!;monob=format==='monob';
  header=text.encode(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH ${depth}\nMAXVAL ${maxval}\nTUPLTYPE ${tuple}\nENDHDR\n`);
  for(let i=0;i<h;i++)rows.push({plane:0,row:i,bytes:monob?w:w*bytesPerPixel});
 }else{
  let c='5',n=w,h1=h;
  if(format==='gray16be')n=w*2;else if(format==='rgb24'){c='6';n=w*3;}else if(format==='rgb48be'){c='6';n=w*6;}
  else if(format==='yuv420p'){if(w&1||h&1)throw new PnmEncoderInputError('pgmyuv needs even width and height');h1=Math.trunc(h*3/2);}
  else if(format==='yuv420p16be'){n=w*2;h1=Math.trunc(h*3/2);}
  header=text.encode(`P${c}\n${w} ${h1}\n${format.endsWith('be')?65535:255}\n`);
  for(let i=0;i<h;i++)rows.push({plane:0,row:i,bytes:n});
  if(format.startsWith('yuv420p'))for(let i=0;i<h>>1;i++){rows.push({plane:1,row:i,bytes:n>>1});rows.push({plane:2,row:i,bytes:n>>1});}
 }
 const size=header.length+rows.reduce((sum,row)=>sum+row.bytes,0);
 if(size>options.maxPacketBytes)throw new PnmError('PNM encoded packet exceeds budget');
 const data=new Uint8Array(size);data.set(header);let at=header.length;
 for(const {plane,row,bytes} of rows){
  options.signal?.throwIfAborted();const source=frame.planes[plane]!,offset=row*frame.linesizes[plane]!;
  if(monob)for(let j=0;j<bytes;j++)data[at++]=source[offset+(j>>3)]!>>(7-(j&7))&1;
  else{data.set(source.subarray(offset,offset+bytes),at);at+=bytes;}
 }
 const pts=frame.pts?.value??null,timeBase=frame.pts?{...frame.pts.timeBase}:{num:1n,den:25n};
 return {streamIndex:0,data,pts,dts:pts,duration:1n,timeBase,flags:1};
}
