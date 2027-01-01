// SPDX-License-Identifier: LGPL-2.1-or-later
// Baseline sequential Huffman subset of the pinned libavcodec/mjpegdec.c (ff_mjpeg_decode_frame_from_buf,
// ff_mjpeg_find_marker, ff_mjpeg_decode_dqt/dht/sof/sos, mjpeg_decode_dri/app/com, ff_mjpeg_unescape_sos,
// ff_mjpeg_should_restart, mjpeg_decode_scan, decode_block) with libavcodec/mjpegdec_common.c
// ff_mjpeg_build_vlc, libavcodec/vlc.c ff_vlc_init_from_lengths and the get_bits.h reader semantics.
// Decoder state (tables, restart interval, JFIF aspect, CS=ITU601) persists across packets as in the
// codec context. Progressive, lossless, arithmetic, hierarchical and JPEG-LS coding, precisions other
// than 8 bits, RGB/CMYK/Adobe-transformed and upsampled layouts, flipped or MULTISCOPE streams are refused
// with MjpegUnsupportedError. See ../NOTICE-MJPEG.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {mjpegIdctPermutation,simpleIdctPutC,simpleIdctPutNeon} from './mjpeg-idct.js';
import type {MjpegIdct} from './mjpeg-idct.js';
import {mjpegBitsAcChrominance,mjpegBitsAcLuminance,mjpegBitsDcChrominance,mjpegBitsDcLuminance,mjpegValAcChrominance,mjpegValAcLuminance,mjpegValDc,zigzagDirect} from './mjpeg-tables.js';
export type {MjpegIdct} from './mjpeg-idct.js';

/** A packet the native decoder rejects (AVERROR_INVALIDDATA and friends): the CLI counts a decode error. */
export class MjpegError extends Error {}
/** Coding or layout this port does not implement; refused instead of approximated. */
export class MjpegUnsupportedError extends Error {}

export type MjpegPixelFormat='gray'|'yuvj420p'|'yuvj422p'|'yuvj444p'|'yuvj440p'|'yuvj411p'|'yuv420p'|'yuv422p'|'yuv444p'|'yuv440p'|'yuv411p';
/** Chroma shifts (log2 subsampling) of the formats the decoder can select. */
export const mjpegChromaShift:Readonly<Record<MjpegPixelFormat,readonly [number,number]>>=Object.freeze({gray:[0,0],yuvj420p:[1,1],yuvj422p:[1,0],yuvj444p:[0,0],yuvj440p:[0,1],yuvj411p:[2,0],yuv420p:[1,1],yuv422p:[1,0],yuv444p:[0,0],yuv440p:[0,1],yuv411p:[2,0]});
/** Tight plane geometry of a decoded picture (av_image_copy_to_buffer with align 1). */
export function mjpegPlaneLayout(pixelFormat:MjpegPixelFormat,width:number,height:number):readonly {readonly width:number;readonly height:number}[]{
 if(pixelFormat==='gray')return [{width,height}];
 const [h,v]=mjpegChromaShift[pixelFormat],cw=-((-width)>>h),ch=-((-height)>>v);
 return [{width,height},{width:cw,height:ch},{width:cw,height:ch}];
}
/** EXIF facts the demuxing layer needs: the IFD0 Orientation the CLI's autorotation would act on. */
export interface MjpegExif {
 /** IFD0 Orientation (SHORT), or null when IFD0 has none. */
 readonly orientation:number|null;
 /** True when the TIFF structure was not parsed with certainty, so Native's av_exif_parse_buffer result is unknown. */
 readonly uncertain:boolean;
}
export interface MjpegDecoderOptions {
 readonly idct:MjpegIdct;
 /** Largest picture (padded planes) the decoder may allocate. */
 readonly maxFrameBytes:number;
 /** avctx->coded_height when the decoder opens (the probed stream height); 0 when unknown. */
 readonly originalHeight?:number;
 readonly signal?:AbortSignal;
}
/** Side information of the picture returned by decode(). */
export interface MjpegPictureInfo {
 readonly sampleAspectRatio:{readonly num:bigint;readonly den:bigint};
 /** AVCOL_RANGE_*: 2 (JPEG) for yuvj formats, 1 (MPEG) with CS=ITU601, 0 for gray. */
 readonly colorRange:number;
 readonly exif:MjpegExif|null;
 readonly iccProfile:boolean;
 readonly stereo3d:boolean;
 /** False when a scan stopped early or a component was never scanned (the undecoded area keeps the buffer contents). */
 readonly complete:boolean;
 readonly profile:'baseline'|'extended';
}
export interface MjpegDecoder {
 /** Decodes one packet (one avcodec_send_packet). Throws MjpegError for a rejected packet. */
 decode(packet:Uint8Array):{readonly frame:VideoFrameData;readonly info:MjpegPictureInfo};
}

const SOF0=0xc0,SOF1=0xc1,SOF2=0xc2,SOF3=0xc3,DHT=0xc4,SOF5=0xc5,SOF6=0xc6,SOF7=0xc7,JPG=0xc8,SOF9=0xc9,SOF10=0xca,SOF11=0xcb,SOF13=0xcd,SOF14=0xce,SOF15=0xcf;
const RST0=0xd0,RST7=0xd7,SOI=0xd8,EOI=0xd9,SOS=0xda,DQT=0xdb,DRI=0xdd,APP0=0xe0,APP1=0xe1,APP2=0xe2,APP3=0xe3,APP15=0xef,SOF48=0xf7,LSE=0xf8,COM=0xfe;

/** ff_vlc_init_from_lengths over the canonical lengths of a DHT bits table, as a 9-bit first-level table plus long codes. */
interface HuffmanTable {readonly length:Int8Array;readonly symbol:Int32Array;readonly long:readonly {readonly length:number;readonly code:number;readonly symbol:number}[]}
function buildHuffman(bits:Uint8Array,values:Uint8Array,isAc:boolean):HuffmanTable|null{
 const length=new Int8Array(512),symbol=new Int32Array(512).fill(-1),long:{length:number;code:number;symbol:number}[]=[];
 let code=0,index=0;
 for(let len=1;len<=16;len++){
  for(let n=0;n<bits[len]!;n++,index++){
   // huff_sym = val + 16 * is_ac; an AC value 0 (EOB) becomes 16 * 256.
   const value=values[index]!,sym=isAc?(value?value+16:4096):value;
   // code += 1 << (32 - len) in 64 bits; more than 2^32 is an overdetermined tree.
   const shifted=code/2**(32-len);
   if(len<=9){const start=shifted*2**(9-len),span=2**(9-len);for(let at=start;at<start+span;at++){length[at]=len;symbol[at]=sym;}}
   else{const prefix=Math.floor(shifted/2**(len-9));length[prefix]=-1;long.push({length:len,code:shifted,symbol:sym});}
   code+=2**(32-len);
   if(code>2**32)return null;
  }
 }
 return {length,symbol,long};
}
function defaultTables():(HuffmanTable|null)[][]{
 const tables:(HuffmanTable|null)[][]=[[null,null,null,null],[null,null,null,null],[null,null,null,null]];
 tables[0]![0]=buildHuffman(mjpegBitsDcLuminance,mjpegValDc,false);tables[0]![1]=buildHuffman(mjpegBitsDcChrominance,mjpegValDc,false);
 tables[1]![0]=buildHuffman(mjpegBitsAcLuminance,mjpegValAcLuminance,true);tables[1]![1]=buildHuffman(mjpegBitsAcChrominance,mjpegValAcChrominance,true);
 tables[2]![0]=buildHuffman(mjpegBitsAcLuminance,mjpegValAcLuminance,false);tables[2]![1]=buildHuffman(mjpegBitsAcChrominance,mjpegValAcChrominance,false);
 return tables;
}

/** get_bits.h over an unescaped scan segment; bytes past the end read as the zero padding. */
class BitReader {
 index=0;
 constructor(readonly data:Uint8Array){}
 get left():number{return this.data.length*8-this.index;}
 private byte(at:number):number{return at<this.data.length?this.data[at]!:0;}
 peek32():number{
  const at=this.index>>3,shift=this.index&7,value=((this.byte(at)<<24)|(this.byte(at+1)<<16)|(this.byte(at+2)<<8)|this.byte(at+3))>>>0;
  return shift?((value<<shift)|(this.byte(at+4)>>>(8-shift)))>>>0:value;
 }
 show(n:number):number{return this.peek32()>>>(32-n);}
 skip(n:number):void{this.index+=n;}
 /** get_xbits: the JPEG magnitude category value of n bits. */
 xbits(n:number):number{const value=this.show(n);this.skip(n);return value>>>(n-1)?value:value-(2**n-1);}
 /** get_vlc2(table, 9, 2); -1 for a code outside the table. */
 vlc(table:HuffmanTable):number{
  const first=this.show(9),len=table.length[first]!;
  if(len>0){this.skip(len);return table.symbol[first]!;}
  if(len===0)return -1;
  const peek=this.show(16);
  for(const entry of table.long)if(peek>>>(16-entry.length)===entry.code){this.skip(entry.length);return entry.symbol;}
  return -1;
 }
}

/** The bytestream2 reader over the rest of the packet; unchecked reads past the end see the zero padding. */
class ByteCursor {
 position:number;
 constructor(readonly data:Uint8Array,readonly start:number){this.position=start;}
 get left():number{return this.data.length-this.position;}
 get tell():number{return this.position-this.start;}
 u8():number{const value=this.position<this.data.length?this.data[this.position]!:0;this.position++;return value;}
 peek8():number{return this.position<this.data.length?this.data[this.position]!:0;}
 be16():number{return (this.u8()<<8)|this.u8();}
 be32():number{return ((this.u8()<<24)|(this.u8()<<16)|(this.u8()<<8)|this.u8())>>>0;}
 peekBe32():number{const at=this.position,value=this.be32();this.position=at;return value;}
 skip(n:number):void{this.position+=n;}
}
const tag=(text:string)=>((text.charCodeAt(0)<<24)|(text.charCodeAt(1)<<16)|(text.charCodeAt(2)<<8)|text.charCodeAt(3))>>>0;
const tagLe=(text:string)=>((text.charCodeAt(3)<<24)|(text.charCodeAt(2)<<16)|(text.charCodeAt(1)<<8)|text.charCodeAt(0))>>>0;

/** ff_mjpeg_find_marker: the next 0xFF xx with SOF0 <= xx <= COM after any 0xFF fill, and the position after it. */
export function findMjpegMarker(data:Uint8Array,start:number,end:number):{readonly code:number;readonly position:number}{
 let at=start;
 for(;;){
  const ff=data.indexOf(0xff,at);
  if(ff<0||ff>=end)return {code:-1,position:end};
  at=ff+1;
  while(at<end){const value=data[at++]!;if(value!==0xff){if(value>=SOF0&&value<=COM)return {code:value,position:at};break;}}
 }
}

/**
 * The minimal TIFF walk that decides whether an APP1 Exif payload carries an IFD0 Orientation. Anything that is not a
 * cleanly bounded IFD0 is uncertain, because av_exif_parse_buffer might still accept it.
 */
export function inspectMjpegExif(data:Uint8Array):MjpegExif{
 if(data.length<8)return {orientation:null,uncertain:true};
 const little=data[0]===0x49&&data[1]===0x49,big=data[0]===0x4d&&data[1]===0x4d;
 if(!little&&!big)return {orientation:null,uncertain:true};
 const u16=(at:number)=>little?data[at]!|(data[at+1]!<<8):(data[at]!<<8)|data[at+1]!;
 const u32=(at:number)=>(little?(data[at]!|(data[at+1]!<<8)|(data[at+2]!<<16)|(data[at+3]!<<24)):((data[at]!<<24)|(data[at+1]!<<16)|(data[at+2]!<<8)|data[at+3]!))>>>0;
 if(u16(2)!==42)return {orientation:null,uncertain:true};
 const ifd=u32(4);
 if(ifd<8||ifd+2>data.length)return {orientation:null,uncertain:true};
 const count=u16(ifd);
 if(ifd+2+count*12+4>data.length)return {orientation:null,uncertain:true};
 let orientation:number|null=null;
 for(let n=0;n<count;n++){
  const at=ifd+2+n*12,id=u16(at),type=u16(at+2),items=u32(at+4);
  if(id===0x112){
   if(type!==3||items!==1)return {orientation:null,uncertain:true};
   if(orientation===null)orientation=u16(at+8);
  }
 }
 return {orientation,uncertain:false};
}

interface Picture {readonly planes:Uint8Array[];readonly strides:number[];readonly heights:number[];readonly reused:boolean}

export function createMjpegDecoder(options:MjpegDecoderOptions):MjpegDecoder{
 const {idct,signal}=options;
 if(idct!=='c'&&idct!=='neon')throw new RangeError('Invalid MJPEG IDCT');
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1)throw new RangeError('Invalid MJPEG frame budget');
 const originalHeight=options.originalHeight??0;
 const permutation=mjpegIdctPermutation(idct),scantable=new Uint8Array(64);
 for(let i=0;i<64;i++)scantable[i]=permutation[zigzagDirect[i]!]!;
 const idctPut=idct==='neon'?simpleIdctPutNeon:simpleIdctPutC;
 // MJpegDecodeContext fields that persist across packets.
 const quant=[new Uint16Array(64),new Uint16Array(64),new Uint16Array(64),new Uint16Array(64)];
 const vlcs=defaultTables();
 let restartInterval=0,width=0,height=0,bits=0,nbComponents=0,hMax=1,vMax=1,firstPicture=true,gotPicture=false,csItu601=false,pegasusRct=false,rgb=false;
 let hCount=[0,0,0,0],vCount=[0,0,0,0];
 const componentId=[0,0,0,0],quantIndex=[0,0,0,0];
 let sar={num:0n,den:1n},pixelFormat:MjpegPixelFormat|null=null,picture:Picture|null=null,allocations=0,profile:'baseline'|'extended'='baseline';
 let scanned=[false,false,false,false],nbSeqComponentScans=0,curScan=0;
 // Per packet.
 let adobeTransform=-1,exif:MjpegExif|null=null,iccProfile=false,stereo3d=false;
 const unsupported=(message:string):never=>{throw new MjpegUnsupportedError(message);};
 const invalid=(message:string):never=>{throw new MjpegError(message);};
 const parseLength=(gB:ByteCursor,name:string):number=>{const len=gB.be16();if(len<2||gB.left<len-2)invalid(`${name}: invalid len ${len}`);return len-2;};

 const decodeDqt=(gB:ByteCursor)=>{
  let len=parseLength(gB,'dqt');
  while(len>=65){
   const b=gB.u8(),pr=b>>4;
   if(pr>1)invalid('dqt: invalid precision');
   if(len<1+64*(1+pr))invalid('dqt: short table');
   const index=b&15;
   if(index>=4)invalid('dqt: invalid index');
   for(let i=0;i<64;i++)quant[index]![i]=pr?gB.be16():gB.u8();
   len-=1+64*(1+pr);
  }
 };
 const decodeDht=(gB:ByteCursor)=>{
  let len=parseLength(gB,'dht');
  while(len>0){
   if(len<17)invalid('dht: short table');
   const b=gB.u8(),klass=b>>4;
   if(klass>=2)invalid('dht: invalid class');
   const index=b&15;
   if(index>=4)invalid('dht: invalid index');
   const table=new Uint8Array(17);let n=0;
   for(let i=1;i<=16;i++){table[i]=gB.u8();n+=table[i]!;}
   len-=17;
   if(len<n||n>256)invalid('dht: invalid code count');
   const values=new Uint8Array(256);
   for(let i=0;i<n;i++)values[i]=gB.u8();
   len-=n;
   // ff_vlc_free then build: a failed build leaves the slot empty.
   vlcs[klass]![index]=buildHuffman(table,values,klass>0);
   if(!vlcs[klass]![index])invalid('huffman table decode error');
   if(klass>0){vlcs[2]![index]=buildHuffman(table,values,false);if(!vlcs[2]![index])invalid('huffman table decode error');}
  }
 };
 const decodeSof=(gB:ByteCursor,bufSize:number)=>{
  curScan=0;
  let len=parseLength(gB,'sof');
  if(len<6)invalid('sof: short header');
  let sampleBits=gB.u8();
  if(sampleBits>16||sampleBits<1)invalid(`bits ${sampleBits} is invalid`);
  if(pegasusRct)sampleBits=9;
  if(sampleBits!==8)unsupported(`MJPEG with ${sampleBits}-bit samples is not implemented (only 8-bit baseline)`);
  const newHeight=gB.be16(),newWidth=gB.be16();
  // av_image_check_size
  if(newWidth<1||newHeight<1||8*(newWidth+128)*(newHeight+128)>=2147483647)invalid(`Picture size ${newWidth}x${newHeight} is invalid`);
  if(bufSize&&Math.floor((newWidth+7)/8)*Math.floor((newHeight+7)/8)>bufSize*4)invalid('sof: picture too large for the packet');
  const components=gB.u8();
  if(components<=0||components>4)invalid('sof: invalid component count');
  len-=6;
  if(len!==3*components)invalid(`decode_sof0: error, len(${len}) mismatch ${components} components`);
  nbComponents=components;nbSeqComponentScans=0;hMax=1;vMax=1;
  const h=[0,0,0,0],v=[0,0,0,0];
  for(let i=0;i<components;i++){
   componentId[i]=gB.u8();const b=gB.u8();h[i]=b>>4;v[i]=b&15;
   if(h[i]!>hMax)hMax=h[i]!;if(v[i]!>vMax)vMax=v[i]!;
   quantIndex[i]=gB.u8();
   if(quantIndex[i]!>=4)invalid('quant_index is invalid');
   if(!h[i]||!v[i])invalid(`Invalid sampling factor in component ${i} ${h[i]}:${v[i]}`);
  }
  rgb=false;// !lossless
  if(components===4&&componentId[0]===0x43&&componentId[1]===0x4d&&componentId[2]===0x59&&componentId[3]===0x4b)adobeTransform=0;
  if(newWidth!==width||newHeight!==height||sampleBits!==bits||h.some((value,i)=>value!==hCount[i])||v.some((value,i)=>value!==vCount[i])){
   width=newWidth;height=newHeight;bits=sampleBits;hCount=h;vCount=v;gotPicture=false;
   // The interlaced test only fires for a first picture shorter than 3/4 of the opened coded height.
   if(firstPicture&&originalHeight!==0&&height<Math.floor(originalHeight*3/4))unsupported('Interlaced (field-pair) MJPEG pictures are not implemented');
   firstPicture=false;
  }
  let id=((hCount[0]!<<28)|(vCount[0]!<<24)|(hCount[1]!<<20)|(vCount[1]!<<16)|(hCount[2]!<<12)|(vCount[2]!<<8)|(hCount[3]!<<4)|vCount[3]!)>>>0;
  if(!(id&0xd0d0d0d0))id=(id-((id&0xf0f0f0f0)>>>1))>>>0;
  if(!(id&0x0d0d0d0d))id=(id-((id&0x0f0f0f0f)>>>1))>>>0;
  const upscaleH=[0,0,0,0],upscaleV=[0,0,0,0];
  for(let i=0;i<8;i++){
   const j=6+(i&1)-(i&6),is=(id>>>(4*i))&15;let js=(id>>>(4*j))&15;
   if(is===1&&js!==2&&(i<2||i>5))js=(id>>>(8+4*(i&1)))&15;
   if(is===1&&js!==2&&(i<2||i>5))js=(id>>>(16+4*(i&1)))&15;
   if(is===1&&js===2){if(i&1)upscaleH[j>>1]=1;else upscaleV[j>>1]=1;}
  }
  const rgbIds=componentId[0]===0x52&&componentId[1]===0x47&&componentId[2]===0x42,hex=id.toString(16);
  const layout=(message:string):never=>unsupported(`MJPEG ${message} (pixel format id 0x${hex}) is not implemented`);
  let format:MjpegPixelFormat|null=null;
  switch(id){
  case 0x11111100:
   if(adobeTransform===0||rgbIds)layout('RGB (GBRP) coding');
   format=csItu601?'yuv444p':'yuvj444p';break;
  case 0x12121100:case 0x22122100:case 0x21211100:case 0x21112100:case 0x22211200:case 0x22221100:case 0x22112200:case 0x11222200:
   if(adobeTransform===0||rgbIds)layout('RGB (GBRP) coding');
   format=csItu601?'yuv444p':'yuvj444p';break;
  case 0x11000000:case 0x13000000:case 0x14000000:case 0x31000000:case 0x33000000:case 0x34000000:case 0x41000000:case 0x43000000:case 0x44000000:
   format='gray';break;
  case 0x12111100:case 0x14121200:case 0x14111100:case 0x22211100:case 0x22112100:
   if(rgbIds)layout('RGB (GBRP) coding');
   if(id===0x14111100){upscaleV[1]=1;upscaleV[2]=1;}
   format=csItu601?'yuv440p':'yuvj440p';break;
  case 0x21111100:
   if(rgbIds)layout('RGB (GBRP) coding');
   format=csItu601?'yuv422p':'yuvj422p';break;
  case 0x22121100:case 0x22111200:case 0x41211100:
   format=csItu601?'yuv422p':'yuvj422p';break;
  case 0x22111100:case 0x23111100:case 0x42111100:case 0x24111100:
   if(id===0x42111100){upscaleH[1]=1;upscaleH[2]=1;}else if(id===0x24111100){upscaleV[1]=1;upscaleV[2]=1;}else if(id===0x23111100){upscaleV[1]=2;upscaleV[2]=2;}
   format=csItu601?'yuv420p':'yuvj420p';break;
  case 0x41111100:
   format=csItu601?'yuv411p':'yuvj411p';break;
  default:
   if(components===4)layout('four-component (CMYK, YCCK or alpha) coding');
   layout('sampling layout');
  }
  if(upscaleH.some(Boolean)||upscaleV.some(Boolean))layout('upsampled chroma layout');
  pixelFormat=format;
  // av_frame_unref + ff_get_buffer: the pool hands the first buffer out zeroed and later ones with old contents.
  const planes=mjpegPlaneLayout(format!,width,height),strides=planes.map(plane=>Math.ceil(plane.width/8)*8),heights=planes.map(plane=>Math.ceil(plane.height/8)*8);
  const total=strides.reduce((sum,stride,i)=>sum+stride*heights[i]!,0);
  if(total>options.maxFrameBytes)throw new RangeError('MJPEG picture exceeds the frame budget');
  picture={planes:strides.map((stride,i)=>new Uint8Array(stride*heights[i]!)),strides,heights,reused:allocations>0};
  allocations++;gotPicture=true;scanned=[false,false,false,false];
 };
 const unescape=(gB:ByteCursor):BitReader=>{
  const data=gB.data,begin=gB.position,end=data.length,out=new Uint8Array(Math.max(0,end-begin));
  let written=0,src=begin,ptr=begin,stop=end;
  for(;;){
   const ff=ptr<end?data.indexOf(0xff,ptr):-1;
   if(ff<0){stop=end;if(end-src>0){out.set(data.subarray(src,end),written);written+=end-src;}break;}
   ptr=ff+1;
   if(ptr<end){
    const length=ptr-1-src;
    if(length>0){out.set(data.subarray(src,ptr-1),written);written+=length;}
    let x=data[ptr++]!;
    while(x===0xff&&ptr<end)x=data[ptr++]!;
    src=ptr;
    if(x===0){out[written++]=0xff;continue;}
    if(x>=RST0&&x<=RST7){stop=ptr;break;}
    ptr-=2;stop=ptr;break;
   }
  }
  gB.position=stop;
  return new BitReader(out.subarray(0,written));
 };
 const decodeSos=(gB:ByteCursor)=>{
  if(!gotPicture)invalid('Can not process SOS before SOF, skipping');
  const len=parseLength(gB,'sos');
  if(len<1)invalid('sos: short header');
  const count=gB.u8();
  if(count===0||count>4)invalid(`decode_sos: nb_components (${count})`);
  if(len!==4+2*count)invalid(`decode_sos: len(${len}) mismatch ${count} components`);
  const compIndex:number[]=[],dcIndex:number[]=[],acIndex:number[]=[],hs:number[]=[],vs:number[]=[],blocks:number[]=[],qs:number[]=[];
  for(let i=0;i<count;i++){
   const id=gB.u8();let index=0;
   while(index<nbComponents&&componentId[index]!==id)index++;
   if(index===nbComponents)invalid(`decode_sos: index(${index}) out of components`);
   qs[i]=quantIndex[index]!;blocks[i]=hCount[index]!*vCount[index]!;hs[i]=hCount[index]!;vs[i]=vCount[index]!;compIndex[i]=index;
   const b=gB.u8();dcIndex[i]=b>>4;acIndex[i]=b&15;
   if(dcIndex[i]!>=4||acIndex[i]!>=4)invalid('decode_sos: ac/dc index out of range');
   if(!vlcs[0]![dcIndex[i]!]||!vlcs[1]![acIndex[i]!])invalid('decode_sos: ac/dc index out of range');
  }
  gB.u8();gB.u8();gB.u8();// Ss, Se, Ah/Al: unused by sequential DCT scans.
  let mbWidth:number,mbHeight:number;
  if(count>1){mbWidth=Math.floor((width+hMax*8-1)/(hMax*8));mbHeight=Math.floor((height+vMax*8-1)/(vMax*8));}
  else{const h=Math.floor(hMax/hs[0]!),v=Math.floor(vMax/vs[0]!);mbWidth=Math.floor((width+h*8-1)/(h*8));mbHeight=Math.floor((height+v*8-1)/(v*8));blocks[0]=1;hs[0]=1;vs[0]=1;}
  nbSeqComponentScans+=count;
  if(nbSeqComponentScans>nbComponents)invalid('too many scans for a sequential image');
  // mjpeg_decode_scan
  const pic=picture!,format=pixelFormat!,[chromaH,chromaV]=mjpegChromaShift[format],chromaWidth=-((-width)>>chromaH),chromaHeight=-((-height)>>chromaV);
  const block=new Int16Array(64),lastDc=[0,0,0,0];
  let restartCount=-1,reader=new BitReader(new Uint8Array(0));
  for(let mbY=0;mbY<mbHeight;mbY++){
   signal?.throwIfAborted();
   for(let mbX=0;mbX<mbWidth;mbX++){
    let restart=false;
    if(restartInterval){if(restartCount<=0){restartCount=restartInterval;restart=true;}restartCount--;}
    else if(restartCount<0){restartCount=0;restart=true;}
    if(restart){reader=unescape(gB);for(let i=0;i<count;i++)lastDc[i]=4<<bits;}
    if(reader.left<0)invalid(`overread ${-reader.left}`);
    for(let i=0;i<count;i++){
     const c=compIndex[i]!,h=hs[i]!,v=vs[i]!,q=quant[qs[i]!]!,dcTable=vlcs[0]![dcIndex[i]!]!,acTable=vlcs[1]![acIndex[i]!]!;
     const planeWidth=c===1||c===2?chromaWidth:width,planeHeight=c===1||c===2?chromaHeight:height,stride=pic.strides[c]!;
     let x=0,y=0;
     for(let j=0;j<blocks[i]!;j++){
      const bx=8*(h*mbX+x),by=8*(v*mbY+y),visible=bx<planeWidth&&by<planeHeight;
      block.fill(0);
      // decode_block
      const dc=reader.vlc(dcTable);
      if(dc<0||dc>16)invalid(`mjpeg_decode_dc: bad vlc: ${dcIndex[i]}; error y=${mbY} x=${mbX}`);
      const diff=dc?reader.xbits(dc):0,value=(Math.imul(diff,q[0]!)+lastDc[i]!)|0;
      lastDc[i]=value;block[0]=value<-32768?-32768:value>32767?32767:value;
      let k=0;
      do{
       let code=reader.vlc(acTable);
       k+=code>>>4;code&=15;
       if(code){
        const level=reader.xbits(code);
        if(k>63)invalid(`error count: ${k}; error y=${mbY} x=${mbX}`);
        block[scantable[k]!]=Math.imul(level,q[k]!);
       }
      }while(k<63);
      if(visible)idctPut(block,pic.planes[c]!,by*stride+bx,stride);
      if(++x===h){x=0;y++;}
     }
    }
   }
  }
  for(let i=0;i<count;i++)scanned[compIndex[i]!]=true;
 };
 const decodeApp=(gB:ByteCursor,code:number)=>{
  let len=parseLength(gB,'app');
  if(len<4){if(len>0)gB.skip(len);return;}
  let id=gB.be32();len-=4;
  out:{
   if(id===tag('AVI1')){if(len<1)break out;gB.u8();len--;break out;}
   if(id===tag('JFIF')){
    if(len<8)break out;
    gB.skip(1);gB.u8();gB.u8();gB.skip(1);
    const num=gB.be16(),den=gB.be16();
    sar=num<=0||den<=0?{num:0n,den:1n}:{num:BigInt(num),den:BigInt(den)};
    len-=8;
    if(len>=2){const tw=gB.u8(),th=gB.u8();if(tw&&th&&len-10-tw*th*3>0)len-=tw*th*3;len-=2;}
    break out;
   }
   if(id===tag('Adob')&&len>=8&&gB.peek8()===0x65&&gB.peekBe32()!==tag('e_CM')){gB.skip(7);adobeTransform=gB.u8();len-=8;break out;}
   if(id===tag('LJIF')){
    if(len<9)break out;
    gB.skip(8);const space=gB.u8();len-=9;
    let nextRgb=rgb,nextRct=pegasusRct;
    if(space===1){nextRgb=true;nextRct=false;}else if(space===2){nextRgb=true;nextRct=true;}
    // A mismatching tag after SOF is ignored; baseline SOF clears rgb again and a Pegasus RCT makes bits 9.
    if(gotPicture&&(nextRgb!==rgb||nextRct!==pegasusRct))break out;
    rgb=nextRgb;pegasusRct=nextRct;
    break out;
   }
   if(id===tagLe('colr')&&len>0){gB.u8();len--;break out;}
   if(id===tagLe('xfrm')&&len>0){gB.u8();len--;break out;}
   if(code===APP3&&id===tag('_JPS')&&len>=10){gB.skip(7);gB.u8();gB.u8();gB.u8();len-=10;stereo3d=true;break out;}
   if(code===APP1&&id===tag('Exif')&&len>=2){
    gB.skip(2);len-=2;
    // "multiple EXIF": only the first parsed one counts; which one that is depends on av_exif_parse_buffer.
    if(exif){exif={orientation:exif.orientation,uncertain:true};break out;}
    exif=inspectMjpegExif(gB.data.subarray(gB.position,gB.position+len));
    // av_exif_parse_buffer consumes what it parsed; the rest is skipped below either way.
    break out;
   }
   if(code===APP1&&len>0x28-8){id=gB.be32();len-=4;}
   if(code===APP2&&id===tag('ICC_')&&len>=10){iccProfile=true;}
  }
  if(len>0)gB.skip(len);
 };
 const decodeCom=(gB:ByteCursor)=>{
  const len=parseLength(gB,'com');
  if(!len)return;
  const bytes=gB.data.subarray(gB.position,gB.position+len);gB.skip(len);
  let end=bytes.indexOf(0);if(end<0)end=bytes.length;
  let text='';for(let i=0;i<end;i++)text+=String.fromCharCode(bytes[i]!);
  if(bytes[len-1]===10&&end===len)text=text.slice(0,-1);
  if(text.startsWith('AVID'))return;// parse_avid: interlace polarity only.
  if(text==='CS=ITU601')csItu601=true;
  else if(text.startsWith('Metasoft MJPEG Codec'))unsupported('Flipped (Metasoft MJPEG) pictures are not implemented');
  else if(text==='MULTISCOPE II')unsupported('MULTISCOPE II MJPEG is not implemented');
 };
 const output=()=>{
  const format=pixelFormat!,pic=picture!,layout=mjpegPlaneLayout(format,width,height);
  const planes=layout.map((plane,i)=>{
   const data=new Uint8Array(plane.width*plane.height),source=pic.planes[i]!,stride=pic.strides[i]!;
   for(let row=0;row<plane.height;row++)data.set(source.subarray(row*stride,row*stride+plane.width),row*plane.width);
   return data;
  });
  const complete=scanned.slice(0,nbComponents).every(Boolean);
  const info:MjpegPictureInfo=Object.freeze({sampleAspectRatio:{...sar},colorRange:format==='gray'?0:csItu601?1:2,exif,iccProfile,stereo3d,complete,profile});
  const frame:VideoFrameData={width,height,pixelFormat:format,planes,linesizes:layout.map(plane=>plane.width),pts:null,metadata:{sampleAspectRatio:{...sar},colorRange:info.colorRange,colorSpace:5,chromaLocation:'center',pictureReused:pic.reused}};
  gotPicture=false;
  return {frame,info};
 };
 return {decode(packet){
  if(!(packet instanceof Uint8Array))throw new TypeError('MJPEG packet must be bytes');
  signal?.throwIfAborted();
  const bufSize=packet.length;
  adobeTransform=-1;exif=null;iccProfile=false;stereo3d=false;
  let at=0;
  {
   while(at<bufSize){
    const marker=findMjpegMarker(packet,at,bufSize);
    if(marker.code<0)break;
    at=marker.position;
    const code=marker.code,gB=new ByteCursor(packet,at);
    if(code>=APP0&&code<=APP15){try{decodeApp(gB,code);}catch(error){if(!(error instanceof MjpegError))throw error;}}
    else if(code===COM)decodeCom(gB);
    else if(code===DQT)decodeDqt(gB);
    if(code===SOF48||code===LSE)unsupported('JPEG-LS is not implemented');
    switch(code){
    case SOI:restartInterval=0;break;
    case DHT:try{decodeDht(gB);}catch(error){if(error instanceof MjpegError)gotPicture=false;throw error;}break;
    case SOF0:case SOF1:
     profile=code===SOF0?'baseline':'extended';
     try{decodeSof(gB,bufSize);}catch(error){if(error instanceof MjpegError)gotPicture=false;throw error;}
     break;
    case SOF2:unsupported('Progressive JPEG (SOF2) is not implemented');break;
    case SOF3:unsupported('Lossless JPEG (SOF3) is not implemented');break;
    case EOI:
     curScan=0;
     if(!gotPicture)break;
     return output();
    case SOS:
     curScan++;
     try{decodeSos(gB);}catch(error){if(!(error instanceof MjpegError))throw error;}
     break;
    case DRI:
     if(gB.be16()!==4)invalid('dri: invalid length');
     restartInterval=gB.be16();
     break;
    case SOF5:case SOF6:case SOF7:case SOF13:case SOF14:case SOF15:unsupported(`Hierarchical (differential) JPEG (SOF${code-SOF0}) is not implemented`);break;
    case SOF9:case SOF10:case SOF11:unsupported(`Arithmetic-coded JPEG (SOF${code-SOF0}) is not implemented`);break;
    case JPG:unsupported('JPEG extension marker (JPG) coding is not implemented');break;
    }
    at+=gB.tell;
   }
  }
  if(gotPicture&&curScan){curScan=0;return output();}
  return invalid('No JPEG data found in image');
 }};
}
export {mjpegIdctPermutation,simpleIdctPutC,simpleIdctPutNeon} from './mjpeg-idct.js';
