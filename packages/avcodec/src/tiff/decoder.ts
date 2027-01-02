// SPDX-License-Identifier: LGPL-2.1-or-later
// The TIFF decoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/tiff.c
// (decode_frame, tiff_decode_tag, init_image, set_sar, tiff_unpack_strip with the raw, PackBits and LZW paths,
// horizontal_fill, deinvert_buffer, unpack_gray, the horizontal predictor and the WhiteIsZero inversion),
// libavcodec/tiff_common.c (ff_tdecode_header, ff_tread_tag, ff_tget*) with the bytestream2 reader semantics of
// libavcodec/bytestream.h, libavcodec/lzw.c in TIFF mode (./lzw.ts) and libavformat/img2dec.c tiff_probe.
// tiff.c: Copyright (c) 2006 Konstantin Shishkov; tiff_common.c: Copyright (c) 2013 Thilo Borgmann.
// See ../../NOTICE-TIFF.
import type {Rational} from '@edge-ffmpeg/avutil';
import {reduceBoundedRational} from '@edge-ffmpeg/avutil';
import {TiffLzwDecoder} from './lzw.js';

/** A Native decode error: the status (INVALIDDATA, EINVAL, ENOSYS, PATCHWELCOME) the CLI reports for the packet. */
export class TiffDecodeError extends Error {constructor(readonly status:'INVALIDDATA'|'EINVAL'|'ENOSYS'|'PATCHWELCOME',message:string){super(message);}}
/** A file whose Native output this port does not reproduce (JPEG, fax, DNG, CMYK, YCbCr, float, GeoTIFF...). */
export class TiffUnsupportedError extends Error {}
export class TiffBudgetError extends Error {}

export type TiffPixelFormat='monob'|'pal8'|'gray'|'gray12le'|'gray16le'|'gray16be'|'ya8'|'ya16le'|'ya16be'|'rgb24'|'rgba'|'rgb48le'|'rgb48be'|'rgba64le'|'rgba64be'|'gbrp'|'gbrap'|'gbrp16le'|'gbrp16be'|'gbrap16le'|'gbrap16be';
/** avctx->width/height/pix_fmt/sample_aspect_ratio as tiff.c sets them; they persist across packets. */
export interface TiffCodecContext {width:number;height:number;pixelFormat:TiffPixelFormat|null;sampleAspectRatio:Rational}
export interface TiffPicture {
 readonly width:number;readonly height:number;readonly pixelFormat:TiffPixelFormat;
 /** Planes in output order (pal8: indices then the 256-entry B, G, R, A palette). */
 readonly planes:readonly Uint8Array[];readonly linesizes:readonly number[];
 readonly sampleAspectRatio:Rational;
 /**
  * False when some visible bytes were never written (a strip that failed to decode, a tiled file, fill order 2
  * raw sub-byte palette rows): they keep the frame buffer's previous content, zero only for a freshly pooled buffer.
  */
 readonly complete:boolean;
 /** Palette entries written into the pooled palette buffer (256 for a file palette, 1 << bpp for the generated grey one). */
 readonly paletteEntries:number;
 /** True when init_image generated the default grey palette (entries past 1 << bpp keep the buffer's content). */
 readonly generatedPalette:boolean;
}
export interface TiffDecodeOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
export interface TiffDecoder {
 /** decode_frame for one packet (the whole TIFF file). Throws TiffDecodeError, TiffUnsupportedError or TiffBudgetError. */
 decode(packet:Uint8Array):TiffPicture;
 readonly context:TiffCodecContext;
 /** Palette entries a failed packet wrote after ff_get_buffer (the pooled buffer keeps them), or 0. */
 readonly lastFailedPaletteEntries:number;
}
/** Output rows per plane ([row bytes, rows]), av_image_copy_to_buffer with align 1. */
export function tiffPlaneRows(pixelFormat:TiffPixelFormat,width:number,height:number):readonly (readonly [number,number])[]{
 switch(pixelFormat){
  case 'monob':return [[(width+7)>>3,height]];
  case 'pal8':return [[width,height],[1024,1]];
  case 'gray':return [[width,height]];
  case 'gray12le':case 'gray16le':case 'gray16be':case 'ya8':return [[2*width,height]];
  case 'ya16le':case 'ya16be':case 'rgba':return [[4*width,height]];
  case 'rgb24':return [[3*width,height]];
  case 'rgb48le':case 'rgb48be':return [[6*width,height]];
  case 'rgba64le':case 'rgba64be':return [[8*width,height]];
  case 'gbrp':return [[width,height],[width,height],[width,height]];
  case 'gbrap':return [[width,height],[width,height],[width,height],[width,height]];
  case 'gbrp16le':case 'gbrp16be':return [[2*width,height],[2*width,height],[2*width,height]];
  case 'gbrap16le':case 'gbrap16be':return [[2*width,height],[2*width,height],[2*width,height],[2*width,height]];
 }
}
/** tiff_probe (libavformat/img2dec.c): "II*\0" or "MM\0*" scores AVPROBE_SCORE_EXTENSION + 1. */
export function tiffProbeScore(head:Uint8Array):number{
 if(head.length<4)return 0;
 const b=((head[0]!<<24)|(head[1]!<<16)|(head[2]!<<8)|head[3]!)>>>0;
 return b===0x49492a00||b===0x4d4d002a?51:0;
}

// Tags.
const SUBFILE=0xfe,WIDTH=0x100,HEIGHT=0x101,BPP=0x102,COMPR=0x103,PHOTOMETRIC=0x106,FILL_ORDER=0x10a,STRIP_OFFS=0x111,SAMPLES_PER_PIXEL=0x115,ROWSPERSTRIP=0x116,STRIP_SIZE=0x117,XRES=0x11a,YRES=0x11b,PLANAR=0x11c,GRAY_RESPONSE_CURVE=0x123,PREDICTOR=0x13d,PAL=0x140,TILE_WIDTH=0x142,TILE_LENGTH=0x143,TILE_OFFSETS=0x144,TILE_BYTE_COUNTS=0x145,SUB_IFDS=0x14a,YCBCR_SUBSAMPLING=0x212,CFA_PATTERN_DIM=0x828d,CFA_PATTERN=0x828e,ICC_PROFILE=0x8773,GEO_KEY_DIRECTORY=0x87af,GEO_DOUBLE_PARAMS=0x87b0,GEO_ASCII_PARAMS=0x87b1;
const DNG_TAGS=new Set([0xc612,0xc613,0xc618,0xc61a,0xc61d,0xc621,0xc622,0xc623,0xc624,0xc627,0xc628,0xc629,0xc763,0xc764,0xc772,0xc789,0xc7a1]);
const IFD_TAGS=[0x8769,0x8825,0xa005];
// Field types and compressions.
const BYTE=1,STRING=2,SHORT=3,LONG=4,RATIONAL=5;
const TYPE_SIZES=[0,1,100,2,4,8,1,1,2,4,8,4,8,4];
const RAW=1,CCITT_RLE=2,G3=3,G4=4,LZW=5,JPEG=6,NEWJPEG=7,ADOBE_DEFLATE=8,PACKBITS=0x8005,DEFLATE=0x80b2,LZMA=0x886d;
const PHOTOMETRIC_NONE=-1,WHITE_IS_ZERO=0,BLACK_IS_ZERO=1,RGB=2,PALETTE=3,ALPHA_MASK=4,SEPARATED=5,YCBCR=6,CIE_LAB=8,ICC_LAB=9,ITU_LAB=10,CFA=32803,LOG_L=32844,LOG_LUV=32845,LINEAR_RAW=34892;
const UINT_MAX=0xffffffff,INT_MAX=2147483647;
const REVERSE=(()=>{const table=new Uint8Array(256);for(let i=0;i<256;i++){let r=0;for(let b=0;b<8;b++)if(i&(1<<b))r|=0x80>>b;table[i]=r;}return table;})();
const invalid=(message:string):never=>{throw new TiffDecodeError('INVALIDDATA',message);};

/** GetByteContext over data[start, end): reads past the end return 0 and leave the cursor at the end. */
class ByteReader {
 pos:number;
 constructor(readonly data:Uint8Array,readonly start:number,readonly end:number){this.pos=start;}
 get left():number{return this.end-this.pos;}
 tell():number{return this.pos-this.start;}
 /** bytestream2_seek(SEEK_SET) with an int offset (unsigned values past INT_MAX are negative and clip to 0). */
 seek(offset:number):void{const signed=offset|0;this.pos=this.start+Math.min(Math.max(signed,0),this.end-this.start);}
 seekCur(delta:number):void{this.pos+=Math.min(Math.max(delta,this.start-this.pos),this.end-this.pos);}
 skip(size:number):void{this.pos+=Math.min(this.end-this.pos,Math.max(0,size));}
 u8():number{if(this.end-this.pos<1){this.pos=this.end;return 0;}return this.data[this.pos++]!;}
 u16(le:boolean):number{if(this.end-this.pos<2){this.pos=this.end;return 0;}const a=this.data[this.pos]!,b=this.data[this.pos+1]!;this.pos+=2;return le?a|(b<<8):(a<<8)|b;}
 u32(le:boolean):number{
  if(this.end-this.pos<4){this.pos=this.end;return 0;}
  const d=this.data,p=this.pos;this.pos+=4;
  return (le?(d[p]!|(d[p+1]!<<8)|(d[p+2]!<<16)|(d[p+3]!<<24)):((d[p]!<<24)|(d[p+1]!<<16)|(d[p+2]!<<8)|d[p+3]!))>>>0;
 }
 clone():ByteReader{const copy=new ByteReader(this.data,this.start,this.end);copy.pos=this.pos;return copy;}
}
/** ff_tget: BYTE, SHORT and LONG values, UINT_MAX (no read) for other types. */
function tget(reader:ByteReader,type:number,le:boolean):number{
 switch(type){case BYTE:return reader.u8();case SHORT:return reader.u16(le);case LONG:return reader.u32(le);default:return UINT_MAX;}
}

/** TiffContext fields. The ones not reset by decode_frame keep the values of earlier packets. */
interface State {
 width:number;height:number;bpp:number;bppcount:number;palette:Uint32Array;paletteIsSet:boolean;le:boolean;compr:number;photometric:number;
 planar:boolean;subsampling:[number,number];predictor:number;fillOrder:number;res:[number,number,number,number];isThumbnail:boolean;lastTag:number;
 isBayer:boolean;dng:boolean;subIfd:number;strips:number;rps:number;sstype:number;sot:number;stripsizesoff:number;stripsize:number;stripoff:number;strippos:number;
 isTiled:boolean;tileByteCountsOffset:number;tileOffsetsOffset:number;tileWidth:number;tileLength:number;isJpeg:boolean;
}
const freshState=():State=>({width:0,height:0,bpp:0,bppcount:0,palette:new Uint32Array(256),paletteIsSet:false,le:false,compr:0,photometric:0,planar:false,subsampling:[1,1],predictor:0,fillOrder:0,res:[0,0,0,0],isThumbnail:false,lastTag:0,isBayer:false,dng:false,subIfd:0,strips:0,rps:0,sstype:0,sot:0,stripsizesoff:0,stripsize:0,stripoff:0,strippos:0,isTiled:false,tileByteCountsOffset:0,tileOffsetsOffset:0,tileWidth:0,tileLength:0,isJpeg:false});

/** Bytes per row of each plane in the frame buffer this port allocates (room for horizontal_fill's sub-byte expansion). */
function allocate(pixelFormat:TiffPixelFormat,width:number,height:number,bpp:number,maxFrameBytes:number):{planes:Uint8Array[];linesizes:number[]}{
 const rows=tiffPlaneRows(pixelFormat,width,height),planes:Uint8Array[]=[],linesizes:number[]=[];
 let total=0;
 rows.forEach(([rowBytes,count],index)=>{
  let linesize=rowBytes;
  if(pixelFormat==='pal8'&&index===0)linesize=Math.max(linesize,(((width*bpp)+7)>>3)*8);
  if(pixelFormat==='pal8'&&index===1)linesize=1024;
  linesize=(linesize+63)&~63;
  total+=linesize*count;
  if(!Number.isSafeInteger(total)||total>maxFrameBytes)throw new TiffBudgetError(`TIFF frame (${width}x${height} ${pixelFormat}) exceeds the frame budget`);
  linesizes.push(linesize);
 });
 rows.forEach(([,count],index)=>planes.push(new Uint8Array(linesizes[index]!*count)));
 return {planes,linesizes};
}

export function createTiffDecoder(options:TiffDecodeOptions):TiffDecoder{
 if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1)throw new RangeError('Invalid TIFF frame budget');
 const s=freshState(),lzw=new TiffLzwDecoder(),signal=options.signal;
 const context:TiffCodecContext={width:0,height:0,pixelFormat:null,sampleAspectRatio:{num:0n,den:1n}};
 let lastFailedPaletteEntries=0;

 /** set_sar: the sample aspect ratio from XResolution and YResolution once all four values are nonzero. */
 const setSar=(tag:number,numerator:number,denominator:number)=>{
  let offset=tag===YRES?2:0;
  s.res[offset++]=numerator>>>0;s.res[offset]=denominator>>>0;
  if(s.res[0]&&s.res[1]&&s.res[2]&&s.res[3]){
   let num=BigInt(s.res[2])*BigInt(s.res[1]),den=BigInt(s.res[0])*BigInt(s.res[3]);
   const INT64_MAX=(1n<<63n)-1n;
   if(num>INT64_MAX||den>INT64_MAX){num>>=1n;den>>=1n;}
   const reduced=reduceBoundedRational(num,den);
   context.sampleAspectRatio=reduced.den?{num:reduced.num,den:reduced.den}:{num:0n,den:1n};
  }
 };

 /** tiff_decode_tag for the entry at gb's position (gb returns to the next entry). */
 const decodeTag=(gb:ByteReader)=>{
  const le=s.le;
  // ff_tread_tag
  const tag=gb.u16(le),type=gb.u16(le),count=gb.u32(le);
  const ifdTag=IFD_TAGS.includes(tag),validType=type!==0&&type<TYPE_SIZES.length;
  const start=gb.tell()+4;
  const end=()=>{
   if(s.bpp>128){s.bpp=0;invalid(`This format is not supported (bpp=${s.bpp|0}, ${count|0} components)`);}
   gb.seek(start);
  };
  // An invalid type skips the entry (tiff_decode_tag's goto end with the error ignored).
  if(!validType){end();return;}
  if(ifdTag||count>4||!(TYPE_SIZES[type]!*count<=4||type===STRING))gb.seek(gb.u32(le));
  if(tag<=s.lastTag)invalid('TIFF tags out of order');
  if(tag!==STRIP_SIZE)s.lastTag=tag;
  const off=gb.tell();
  let value=0,value2=1;
  if(count===1){
   switch(type){
    case BYTE:case SHORT:case LONG:value=tget(gb,type,le);break;
    case RATIONAL:value=gb.u32(le);value2=gb.u32(le);if(!value2)value2=1;break;
    case STRING:break;
    default:value=UINT_MAX;
   }
  }
  if(DNG_TAGS.has(tag))throw new TiffUnsupportedError('DNG and CinemaDNG TIFF files are not implemented');
  switch(tag){
   case SUBFILE:s.isThumbnail=value!==0;break;
   case WIDTH:if(value>INT_MAX)invalid('width too large');s.width=value;break;
   case HEIGHT:if(value>INT_MAX)invalid('height too large');s.height=value;break;
   case BPP:
    if(count>5||count<=0)invalid(`This format is not supported (bpp=${value|0}, ${count|0} components)`);
    s.bppcount=count;
    if(count===1)s.bpp=value;
    else if(type===BYTE||type===SHORT||type===LONG){
     s.bpp=0;
     if(gb.left<TYPE_SIZES[type]!*count)invalid('BitsPerSample values past the end');
     for(let i=0;i<count;i++)s.bpp=(s.bpp+tget(gb,type,le))>>>0;
    }else s.bpp=UINT_MAX;
    break;
   case SAMPLES_PER_PIXEL:
    if(count!==1)invalid('Samples per pixel requires a single value, many provided');
    if(value>5||value<=0)invalid(`Invalid samples per pixel ${value|0}`);
    if(s.bppcount===1)s.bpp=Math.imul(s.bpp,value)>>>0;
    s.bppcount=value;
    break;
   case COMPR:
    s.compr=value;s.predictor=0;
    switch(value){
     case RAW:case PACKBITS:case LZW:break;
     case CCITT_RLE:case G3:case G4:throw new TiffUnsupportedError('CCITT (fax) compressed TIFF is not implemented');
     case DEFLATE:case ADOBE_DEFLATE:throw new TiffDecodeError('ENOSYS','Deflate: ZLib not compiled in');
     case JPEG:case NEWJPEG:throw new TiffUnsupportedError('JPEG compressed TIFF is not implemented');
     case LZMA:throw new TiffDecodeError('ENOSYS','LZMA not compiled in');
     default:invalid(`Unknown compression method ${value|0}`);
    }
    break;
   case ROWSPERSTRIP:{
    let rows=value;
    if(!rows||(type===LONG&&rows===UINT_MAX))rows=s.height;
    // FFMIN(unsigned value, int height) compares as unsigned, then assigns to an int.
    s.rps=Math.min(rows>>>0,s.height>>>0)|0;
    break;
   }
   case STRIP_OFFS:
    if(count===1){if(value>INT_MAX)invalid(`strippos ${value} too large`);s.strippos=0;s.stripoff=value;}
    else s.strippos=off;
    s.strips=count|0;
    if(s.strips===s.bppcount)s.rps=s.height;
    s.sot=type;
    break;
   case STRIP_SIZE:
    if(count===1){if(value>INT_MAX)invalid(`stripsize ${value} too large`);s.stripsizesoff=0;s.stripsize=value;s.strips=1;}
    else s.stripsizesoff=off;
    s.strips=count|0;s.sstype=type;
    break;
   case XRES:case YRES:setSar(tag,value,value2);break;
   case TILE_OFFSETS:s.tileOffsetsOffset=off;s.isTiled=true;break;
   case TILE_BYTE_COUNTS:s.tileByteCountsOffset=off;break;
   case TILE_LENGTH:if(value>INT_MAX)invalid('tile length too large');s.tileLength=value;break;
   case TILE_WIDTH:if(value>INT_MAX)invalid('tile width too large');s.tileWidth=value;break;
   case PREDICTOR:if(value>INT_MAX)invalid('predictor too large');s.predictor=value;break;
   case SUB_IFDS:if(count===1)s.subIfd=value;else if(count>1)s.subIfd=gb.u32(le);break;
   case GRAY_RESPONSE_CURVE:if(count<1||count>65536)invalid('GrayResponseCurve count');break;
   case CFA_PATTERN_DIM:case CFA_PATTERN:throw new TiffUnsupportedError('CFA (Bayer) TIFF files are not implemented');
   case PHOTOMETRIC:
    switch(value){
     case WHITE_IS_ZERO:case BLACK_IS_ZERO:case RGB:case PALETTE:s.photometric=value;break;
     case SEPARATED:throw new TiffUnsupportedError('CMYK (PhotometricInterpretation separated) TIFF is not implemented');
     case YCBCR:throw new TiffUnsupportedError('YCbCr TIFF is not implemented');
     case CFA:case LINEAR_RAW:throw new TiffUnsupportedError('CFA and LinearRaw (DNG) TIFF files are not implemented');
     case ALPHA_MASK:case CIE_LAB:case ICC_LAB:case ITU_LAB:case LOG_L:case LOG_LUV:throw new TiffDecodeError('PATCHWELCOME',`PhotometricInterpretation 0x${value.toString(16).toUpperCase().padStart(4,'0')}`);
     default:invalid(`PhotometricInterpretation ${value} is unknown`);
    }
    break;
   case FILL_ORDER:{let order=value;if(order<1||order>2)order=1;s.fillOrder=order-1;break;}
   case PAL:{
    let size=TYPE_SIZES[type]!;
    const n=Math.floor(count/3);
    if(n>256||gb.left<n*size*3)invalid('palette past the end');
    const channels=[gb.clone(),gb.clone(),gb.clone()];
    channels[1]!.skip(n*size);channels[2]!.skip(n*size*2);
    size=(TYPE_SIZES[type]!-1)<<3;
    if(size>31)invalid(`palette shift ${size} is out of range`);
    for(let i=0;i<n;i++){
     let p=0xff000000;
     p|=((tget(channels[0]!,type,le)>>>size)<<16)>>>0;
     p|=((tget(channels[1]!,type,le)>>>size)<<8)>>>0;
     p|=tget(channels[2]!,type,le)>>>size;
     s.palette[i]=p>>>0;
    }
    s.paletteIsSet=true;
    break;
   }
   case PLANAR:s.planar=value===2;break;
   case YCBCR_SUBSAMPLING:
    if(count!==2)invalid('subsample count invalid');
    for(let i=0;i<2;i++){const v=tget(gb,type,le)|0;s.subsampling[i]=v;if(v<=0){s.subsampling[i]=1;invalid(`subsampling ${v} is invalid`);}}
    break;
   case ICC_PROFILE:{const temp=gb.clone();temp.seek(off);if(temp.left<count)invalid('ICC profile past the end');break;}
   case GEO_KEY_DIRECTORY:case GEO_DOUBLE_PARAMS:case GEO_ASCII_PARAMS:throw new TiffUnsupportedError('GeoTIFF metadata (exported as frame metadata) is not implemented');
   default:break;
  }
  end();
 };

 const decode=(packet:Uint8Array):TiffPicture=>{
  signal?.throwIfAborted();
  lastFailedPaletteEntries=0;
  const size=packet.length,gb=new ByteReader(packet,0,size);
  // ff_tdecode_header
  if(gb.left<8)invalid('Invalid TIFF header');
  const byteOrder=gb.u16(true);
  let le:boolean;
  if(byteOrder===0x4949)le=true;else if(byteOrder===0x4d4d)le=false;else return invalid('Invalid TIFF header');
  if(gb.u16(le)!==42)invalid('Invalid TIFF header');
  let off=gb.u32(le);
  if(off>=UINT_MAX-14||size<off+14)invalid('IFD offset is greater than image size');
  s.le=le;s.dng=false;
  let lastOff=0;
  for(;;){
   s.isThumbnail=false;s.bppcount=s.bpp=1;s.photometric=PHOTOMETRIC_NONE;s.compr=RAW;s.fillOrder=0;s.isBayer=false;s.isTiled=false;s.isJpeg=false;s.lastTag=0;
   s.stripsizesoff=s.strippos=0;
   gb.seek(off);
   const entries=gb.u16(le);
   if(gb.left<entries*12)invalid('IFD entries past the end');
   for(let i=0;i<entries;i++)decodeTag(gb);
   // Default options: no subimage, thumbnail or page; a thumbnail IFD with a SubIFD decodes the SubIFD instead.
   const retryForSubIfd=s.subIfd!==0&&s.isThumbnail;
   if(!retryForSubIfd)break;
   off=s.subIfd;
   if(!off)invalid('Requested entry not found');
   if(off<=lastOff)invalid('non increasing IFD offset');
   lastOff=off;
   if(off>=UINT_MAX-14||size<off+14)invalid('IFD offset is greater than image size');
   s.subIfd=0;
  }
  if(!s.isTiled&&!s.strippos&&!s.stripoff)invalid('Image data is missing');
  const hasTileBits=s.isTiled||!!s.tileByteCountsOffset||!!s.tileOffsetsOffset||!!s.tileWidth||!!s.tileLength;
  const hasStripBits=!!s.strippos||!!s.strips||!!s.stripoff||!!s.rps||!!s.sot||!!s.sstype||!!s.stripsize||!!s.stripsizesoff;
  if(hasTileBits&&hasStripBits)invalid('Tiled TIFF is not allowed to strip');
  // init_image
  if(s.bpp>128||s.bppcount>=10)invalid(`Unsupported image parameters: bpp=${s.bpp|0}, bppcount=${s.bppcount}`);
  let pixelFormat:TiffPixelFormat,createGrayPalette=false;
  const key=(s.planar?10000:0)+s.bpp*10+s.bppcount+(s.isBayer?100000:0);
  switch(key){
   case 11:if(!s.paletteIsSet){pixelFormat='monob';break;}pixelFormat='pal8';break;
   case 21:case 41:pixelFormat='pal8';if(!s.paletteIsSet)createGrayPalette=true;break;
   case 81:pixelFormat=s.paletteIsSet?'pal8':'gray';break;
   case 121:pixelFormat='gray12le';break;
   case 243:pixelFormat='rgb24';break;
   case 161:pixelFormat=s.le?'gray16le':'gray16be';break;
   case 162:pixelFormat='ya8';break;
   case 322:pixelFormat=s.le?'ya16le':'ya16be';break;
   case 324:pixelFormat='rgba';break;
   case 405:throw new TiffDecodeError('PATCHWELCOME','bpp=40 without PHOTOMETRIC_SEPARATED is unsupported');
   case 483:pixelFormat=s.le?'rgb48le':'rgb48be';break;
   case 644:pixelFormat=s.le?'rgba64le':'rgba64be';break;
   case 10243:pixelFormat='gbrp';break;
   case 10324:pixelFormat='gbrap';break;
   case 10483:pixelFormat=s.le?'gbrp16le':'gbrp16be';break;
   case 10644:pixelFormat=s.le?'gbrap16le':'gbrap16be';break;
   case 963:case 1284:case 10963:case 11284:throw new TiffUnsupportedError('Floating point TIFF samples are not implemented');
   default:return invalid(`This format is not supported (bpp=${s.bpp}, bppcount=${s.bppcount})`);
  }
  context.pixelFormat=pixelFormat;
  if(s.width!==context.width||s.height!==context.height){
   // ff_set_dimensions: av_image_check_size2 (positive, (w + 128) * (h + 128) < INT_MAX / 8), zero on failure.
   const valid=s.width>0&&s.height>0&&8*s.width+1024<INT_MAX&&(8*s.width+1024)*(s.height+128)<INT_MAX;
   if(!valid){context.width=0;context.height=0;throw new TiffDecodeError('EINVAL',`Invalid image size ${s.width}x${s.height}`);}
   context.width=s.width;context.height=s.height;
  }else if(!(s.width>0&&s.height>0))throw new TiffDecodeError('EINVAL','video_get_buffer: image parameters invalid');
  const width=s.width,height=s.height;
  // ff_thread_get_buffer
  const {planes,linesizes}=allocate(pixelFormat,width,height,s.bpp,options.maxFrameBytes);
  let paletteEntries=0;
  if(pixelFormat==='pal8'){
   const palette=planes[1]!;
   const put=(i:number,value:number)=>{palette[4*i]=value&0xff;palette[4*i+1]=(value>>>8)&0xff;palette[4*i+2]=(value>>>16)&0xff;palette[4*i+3]=value>>>24;};
   if(!createGrayPalette){for(let i=0;i<256;i++)put(i,s.palette[i]!);paletteEntries=256;}
   else{const n=1<<s.bpp;for(let i=0;i<n;i++)put(i,(0xff000000|(Math.floor(i*255/(n-1))*0x010101))>>>0);paletteEntries=n;}
  }
  const fail=(error:unknown):never=>{lastFailedPaletteEntries=paletteEntries;throw error;};
  let stripsizes:ByteReader|null=null,stripdata:ByteReader|null=null;
  if(!s.isTiled||hasStripBits){
   if(s.strips===1&&!s.stripsize)s.stripsize=size-s.stripoff;
   if(s.stripsizesoff){if(s.stripsizesoff>=size)fail(new TiffDecodeError('INVALIDDATA','strip sizes past the end'));stripsizes=new ByteReader(packet,s.stripsizesoff,size);}
   if(s.strippos){if(s.strippos>=size)fail(new TiffDecodeError('INVALIDDATA','strip offsets past the end'));stripdata=new ByteReader(packet,s.strippos,size);}
   if(s.rps<=0||s.rps%s.subsampling[1])fail(new TiffDecodeError('INVALIDDATA',`rps ${s.rps} invalid`));
  }
  let complete=true;
  // fill order 2 raw strips of sub-byte palette pictures copy the packed bytes without expanding them.
  if(s.fillOrder&&s.compr===RAW&&pixelFormat==='pal8'&&s.bpp<8)complete=false;
  const planeCount=s.planar?s.bppcount:1;
  const order=s.planar&&s.bppcount>2?(s.bppcount===3?[2,0,1]:[2,0,1,3]):[0,1,2,3];
  const bytesWidth=((width*s.bpp)+7)>>3;
  const stripWidth=s.planar?Math.trunc(bytesWidth/s.bppcount):bytesWidth;
  const grayLine=pixelFormat==='gray12le'?new Uint8Array(stripWidth+64):null;
  for(let plane=0;plane<planeCount;plane++){
   const target=planes[order[plane]!]!,stride=linesizes[order[plane]!]!;
   let remaining=size,i=0;
   for(i=0;i<height;i+=s.rps){
    signal?.throwIfAborted();
    const ssize=stripsizes?tget(stripsizes,s.sstype,le):s.stripsize>>>0;
    const soff=stripdata?tget(stripdata,s.sot,le):s.stripoff>>>0;
    if(soff>size||ssize>size-soff||ssize>remaining)fail(new TiffDecodeError('INVALIDDATA','Invalid strip size/offset'));
    remaining-=ssize;
    const ok=unpackStrip(target,i*stride,stride,packet,soff,ssize,i,Math.min(s.rps,height-i),stripWidth,pixelFormat,grayLine);
    if(!ok)break;
    if(s.rps<=0)break;
   }
   const decodedHeight=Math.min(i,height);
   if(decodedHeight<height)complete=false;
   if(s.predictor===2){
    let step=s.bpp>>3;
    if(s.planar)step=Math.max(Math.trunc(step/s.bppcount),1);
    const rowBytes=width*step;
    const le16=['rgb48le','rgba64le','gray16le','ya16le','gbrp16le','gbrap16le'].includes(pixelFormat),be16=['rgb48be','rgba64be','gray16be','ya16be','gbrp16be','gbrap16be'].includes(pixelFormat);
    for(let y=0;y<decodedHeight;y++){
     const base=y*stride;
     if(le16)for(let j=step;j<rowBytes;j+=2){const v=(target[base+j]!|(target[base+j+1]!<<8))+(target[base+j-step]!|(target[base+j-step+1]!<<8));target[base+j]=v&0xff;target[base+j+1]=(v>>8)&0xff;}
     else if(be16)for(let j=step;j<rowBytes;j+=2){const v=((target[base+j]!<<8)|target[base+j+1]!)+((target[base+j-step]!<<8)|target[base+j-step+1]!);target[base+j]=(v>>8)&0xff;target[base+j+1]=v&0xff;}
     else for(let j=step;j<rowBytes;j++)target[base+j]=(target[base+j]!+target[base+j-step]!)&0xff;
    }
   }
   if(s.photometric===WHITE_IS_ZERO){
    const c=pixelFormat==='pal8'?(1<<s.bpp)-1:255;
    for(let y=0;y<height;y++){const base=y*stride;for(let j=0;j<stride;j++)target[base+j]=(c-target[base+j]!)&0xff;}
   }
  }
  const picture:TiffPicture={width,height,pixelFormat,planes,linesizes,sampleAspectRatio:{...context.sampleAspectRatio},complete,paletteEntries,generatedPalette:createGrayPalette};
  return picture;
 };

 /**
  * tiff_unpack_strip for one strip of `lines` rows into dst (row `stripStart` of the picture); false where Native's
  * error return makes decode_frame stop the plane (the rows after it keep the buffer content).
  */
 const unpackStrip=(dst:Uint8Array,dstOffset:number,stride:number,packet:Uint8Array,srcOffset:number,size:number,stripStart:number,lines:number,width:number,pixelFormat:TiffPixelFormat,grayLine:Uint8Array|null):boolean=>{
  if(size<=0)return false;
  const pal8=pixelFormat==='pal8',gray12=grayLine!==null;
  let out=dst,outOffset=dstOffset,outStride=stride;
  if(gray12){out=grayLine;outOffset=0;outStride=0;}
  const unpackGray=(line:number)=>{
   // unpack_gray: 12-bit big-endian bit fields into native 16-bit samples.
   let bit=0;const row=line*stride,limit=width*8;
   for(let x=0;x<s.width;x++){
    let v=0;
    for(let k=0;k<s.bpp;k++){const b=bit<limit?(grayLine![bit>>3]!>>(7-(bit&7)))&1:0;v=(v<<1)|b;bit++;}
    dst[row+2*x]=v&0xff;dst[row+2*x+1]=v>>8;
   }
  };
  if(s.compr===LZW){
   let src=packet,start=srcOffset;
   if(s.fillOrder){src=new Uint8Array(size);for(let k=0;k<size;k++)src[k]=REVERSE[packet[srcOffset+k]!]!;start=0;}
   if(!lzw.init(8,src,start,size))return false;
   for(let line=0;line<lines;line++){
    const pixels=lzw.decode(out,outOffset,width);
    if(pixels<width)return false;
    if(s.bpp<8&&pal8)horizontalFill(s.bpp,out,outOffset,true,out,outOffset,0,width,0);
    if(gray12)unpackGray(stripStart+line);
    outOffset+=outStride;
   }
   return true;
  }
  const end=srcOffset+size;let src=srcOffset;
  for(let line=0;line<lines;line++){
   if(src-srcOffset>size)return false;
   if(s.compr===RAW){
    if(end-src<width)return false;
    if(!s.fillOrder)horizontalFill(pal8?s.bpp:0,out,outOffset,true,packet,src,0,width,0);
    else for(let k=0;k<width;k++)out[outOffset+k]=REVERSE[packet[src+k]!]!;
    src+=width;
   }else if(s.compr===PACKBITS){
    for(let pixels=0;pixels<width;){
     if(end-src<2)return false;
     const byte=packet[src++]!,code=((s.fillOrder?REVERSE[byte]!:byte)<<24)>>24;
     if(code>=0){
      const n=code+1;
      if(pixels+n>width||end-src<n)return false;
      horizontalFill(pal8?s.bpp:0,out,outOffset,true,packet,src,0,n,pixels);
      src+=n;pixels+=n;
     }else if(code!==-128){
      const n=-code+1;
      if(pixels+n>width)return false;
      const c=packet[src++]!;
      horizontalFill(pal8?s.bpp:0,out,outOffset,false,packet,0,c,n,pixels);
      pixels+=n;
     }
    }
    if(s.fillOrder)for(let k=0;k<width;k++)out[outOffset+k]=REVERSE[out[outOffset+k]!]!;
   }
   if(gray12)unpackGray(stripStart+line);
   outOffset+=outStride;
  }
  return true;
 };
 return {decode:(packet)=>decode(packet),context,get lastFailedPaletteEntries(){return lastFailedPaletteEntries;}};
}

/** horizontal_fill for bpp 1, 2, 4 (sub-byte palette indices expanded to bytes) or a plain copy/fill. */
function horizontalFill(bpp:number,dst:Uint8Array,dstOffset:number,usePtr:boolean,src:Uint8Array,srcOffset:number,c:number,width:number,offset:number):void{
 const value=(index:number)=>usePtr?src[srcOffset+index]!:c;
 switch(bpp){
  case 1:
   while(--width>=0){const v=value(width),base=dstOffset+(width+offset)*8;for(let k=0;k<8;k++)dst[base+k]=(v>>(7-k))&1;}
   break;
  case 2:
   while(--width>=0){const v=value(width),base=dstOffset+(width+offset)*4;dst[base+3]=v&3;dst[base+2]=(v>>2)&3;dst[base+1]=(v>>4)&3;dst[base]=v>>6;}
   break;
  case 4:
   while(--width>=0){const v=value(width),base=dstOffset+(width+offset)*2;dst[base+1]=v&0xf;dst[base]=v>>4;}
   break;
  default:
   if(usePtr)dst.set(src.subarray(srcOffset,srcOffset+width),dstOffset+offset);
   else dst.fill(c,dstOffset+offset,dstOffset+offset+width);
 }
}
