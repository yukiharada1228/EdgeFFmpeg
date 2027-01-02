// SPDX-License-Identifier: LGPL-2.1-or-later
// The WebP still-image decoder adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/webp.c
// webp_decode_frame (the RIFF chunk walk: VP8, VP8L, VP8X, ALPH, ICCP, XMP, EXIF, ANIM/ANMF and unknown chunks),
// vp8_lossy_decode_frame through the VP8 decoder (../vp8/decoder.ts, VP8 in WebP is key frames only),
// vp8_lossy_decode_alpha and alpha_inverse_prediction, and vp8_lossless_decode_frame (./lossless.ts).
// Copyright (c) 2013 Aneesh Dogra, (c) 2013 Justin Ruggles; see ../../NOTICE-WEBP-DECODER.
import {Vp8DecodeError,Vp8Decoder,vp8FrameHeaderInfo} from '../vp8/decoder.js';
import {WebpBudgetError,WebpDecodeError,WebpUnsupportedError,decodeWebpLossless,imageSizeValid} from './lossless.js';
export {WebpBudgetError,WebpDecodeError,WebpUnsupportedError} from './lossless.js';

const VP8X_FLAG_ANIMATION=0x02;
const tag=(text:string)=>text.charCodeAt(0)|(text.charCodeAt(1)<<8)|(text.charCodeAt(2)<<16)|(text.charCodeAt(3)<<24);
const RIFF=tag('RIFF'),WEBP=tag('WEBP'),VP8=tag('VP8 '),VP8L=tag('VP8L'),VP8X=tag('VP8X'),ALPH=tag('ALPH'),EXIF=tag('EXIF'),ICCP=tag('ICCP'),ANIM=tag('ANIM'),ANMF=tag('ANMF'),XMP=tag('XMP ');
export type WebpPixelFormat='yuv420p'|'yuva420p'|'argb';
export interface WebpDecodeOptions {
  /** Largest accepted picture (luma samples or pixels), the caller's buffer budget. */
  readonly maxPixels:number;
  /** The VP8 DSP of the reference build ('neon' on darwin-arm64, 'c' for builds without SIMD). */
  readonly arithmetic?:'neon'|'c';
  readonly signal?:AbortSignal;
  /**
   * The codec context fields the decoder sets while it runs (avctx->width, height and pix_fmt), kept across packets:
   * after a failed packet they are what avformat_find_stream_info reports and the CLI falls back to.
   */
  readonly context?:WebpCodecContext;
}
/** avctx->width/height/pix_fmt as webp.c and vp8.c set them. */
export interface WebpCodecContext {width:number;height:number;pixelFormat:WebpPixelFormat|null}
/** A decoded picture: tight planes (Y, U, V[, A] for the lossy formats, one ARGB plane for lossless). */
export interface WebpPicture {
  readonly width:number;readonly height:number;readonly pixelFormat:WebpPixelFormat;
  readonly planes:readonly Uint8Array[];readonly linesizes:readonly number[];
  /** What the packet carried, for diagnostics and tests. */
  readonly info:{readonly kind:'lossy'|'lossless';readonly alpha:null|{readonly compression:0|1;readonly filter:number};readonly iccProfile:Uint8Array|null;readonly xmp:string|null;readonly canvas:{readonly width:number;readonly height:number}|null};
}
const le32=(data:Uint8Array,at:number)=>(data[at]!|(data[at+1]!<<8)|(data[at+2]!<<16)|(data[at+3]!<<24))>>>0;
const le24=(data:Uint8Array,at:number)=>data[at]!|(data[at+1]!<<8)|(data[at+2]!<<16);

/** webp_probe (libavformat/img2dec.c): "RIFF" then "WEBP" at offset 8 scores AVPROBE_SCORE_MAX - 1. */
export function webpProbeScore(head:Uint8Array):number{
  return head.length>=12&&le32(head,0)===RIFF>>>0&&le32(head,8)===WEBP>>>0?99:0;
}
/** webp_anim_probe (libavformat/webp_anim_dec.c): a first VP8X chunk of size 10 with the animation flag scores 100. */
export function webpAnimProbeScore(head:Uint8Array):number{
  return head.length>=21&&le32(head,0)===RIFF>>>0&&le32(head,8)===WEBP>>>0&&le32(head,12)===VP8X>>>0&&le32(head,16)===10&&(head[20]!&VP8X_FLAG_ANIMATION)?100:0;
}

/**
 * webp_decode_frame for one packet (the bytes after `packet` are the zero AV_INPUT_BUFFER_PADDING_SIZE padding).
 * Throws WebpDecodeError with Native's status, WebpUnsupportedError where the output is not reproduced, and
 * WebpBudgetError past the pixel budget.
 */
export function decodeWebp(packet:Uint8Array,options:WebpDecodeOptions):WebpPicture{
  const size=packet.length,signal=options.signal;
  let pos=0,width=0,height=0,vp8xFlags=0,picture:WebpPicture|null=null;
  let alpha:{compression:0|1;filter:number;start:number;size:number}|null=null;
  let iccProfile:Uint8Array|null=null,xmp:string|null=null,canvas:{width:number;height:number}|null=null;
  if(size<12)throw new WebpDecodeError('WebP packet shorter than 12 bytes');
  if(le32(packet,0)!==RIFF>>>0)throw new WebpDecodeError('missing RIFF tag');
  const riffSize=le32(packet,4);pos=8;
  if(size-pos<riffSize)throw new WebpDecodeError('RIFF chunk larger than the packet');
  if(le32(packet,8)!==WEBP>>>0)throw new WebpDecodeError('missing WEBP tag');
  pos=12;
  while(size-pos>8){
    signal?.throwIfAborted();
    const type=le32(packet,pos)|0;let chunkSize=le32(packet,pos+4);pos+=8;
    if(chunkSize===0xffffffff)throw new WebpDecodeError('Invalid WebP chunk size');
    chunkSize+=chunkSize&1;
    // we seem to be running out of data, but it could also be that the bitstream has trailing junk leading to bogus chunk_size
    if(size-pos<chunkSize)break;
    switch(type){
      case VP8:
        if(!picture)picture=decodeLossy(packet,pos,chunkSize,alpha,options);
        pos+=chunkSize;break;
      case VP8L:
        if(!picture){
          const context=options.context;
          if(context)context.pixelFormat='argb';
          const image=decodeWebpLossless(packet,pos,chunkSize,{maxPixels:options.maxPixels,signal,setDimensions:context?(w,h)=>{context.width=w;context.height=h;}:undefined});
          picture={width:image.width,height:image.height,pixelFormat:'argb',planes:[image.pixels],linesizes:[image.width*4],info:{kind:'lossless',alpha:null,iccProfile:null,xmp:null,canvas:null}};
        }
        pos+=chunkSize;break;
      case VP8X:
        if(width||height||picture)throw new WebpDecodeError('Canvas dimensions are already set');
        // The VP8X fields are read with bytestream2 whatever the chunk size says (other sizes misalign the walk;
        // reads past the packet return zero and stop at its end).
        vp8xFlags=pos<size?packet[pos++]!:0;
        pos=Math.min(size,pos+3);
        {const read24=()=>{if(size-pos<3){pos=size;return 0;}const value=le24(packet,pos);pos+=3;return value;};width=read24()+1;height=read24()+1;}
        if(!imageSizeValid(width,height))throw new WebpDecodeError(`Invalid WebP canvas size ${width}x${height}`,'EINVAL');
        canvas={width,height};
        if(vp8xFlags&VP8X_FLAG_ANIMATION)throw new WebpUnsupportedError('Animated WebP (the VP8X animation flag) is not implemented: the webp_anim demuxer and decoder are out of scope');
        break;
      case ALPH:{
        if(chunkSize===0)throw new WebpDecodeError('invalid ALPHA chunk size');
        const header=packet[pos]!,compression=header&3,filter=(header>>2)&3;
        // s->alpha_data and alpha_data_size follow every ALPH chunk; only has_alpha, the compression and the filter
        // are left alone when the compression value is above 1 ("skipping unsupported ALPHA chunk").
        if(compression<=1)alpha={compression:compression as 0|1,filter,start:pos+1,size:chunkSize-1};
        else if(alpha!==null){const kept:{compression:0|1;filter:number}=alpha;alpha={compression:kept.compression,filter:kept.filter,start:pos+1,size:chunkSize-1};}
        pos+=chunkSize;break;
      }
      case EXIF:
        // ff_decode_exif_attach_buffer exports the EXIF orientation, which the CLI's autorotation then applies.
        throw new WebpUnsupportedError('WebP EXIF chunks are not implemented (Native attaches the EXIF metadata, whose orientation the CLI applies)');
      case ICCP:
        if(!iccProfile)iccProfile=packet.slice(pos,pos+chunkSize);
        pos+=chunkSize;break;
      case ANIM:case ANMF:
        throw new WebpUnsupportedError('Animated WebP (ANIM/ANMF chunks) is not implemented: the webp_anim demuxer and decoder are out of scope');
      case XMP:
        if(xmp===null)xmp=new TextDecoder('latin1').decode(packet.subarray(pos,pos+chunkSize));
        pos+=chunkSize;break;
      default:
        pos+=chunkSize;break;
    }
  }
  if(!picture)throw new WebpDecodeError('image data not found');
  return {...picture,info:{...picture.info,iccProfile,xmp,canvas}};
}

function decodeLossy(packet:Uint8Array,start:number,size:number,alpha:{compression:0|1;filter:number;start:number;size:number}|null,options:WebpDecodeOptions):WebpPicture{
  const data=packet.subarray(start,start+size),header=vp8FrameHeaderInfo(data);
  if(header?.width&&header.height&&header.width*header.height>options.maxPixels)throw new WebpBudgetError(`WebP picture ${header.width}x${header.height} exceeds the pixel budget`);
  const decoder=new Vp8Decoder({maxPixels:options.maxPixels,arithmetic:options.arithmetic??'c'});
  const context=options.context;
  if(context)context.pixelFormat=alpha?'yuva420p':'yuv420p';
  // vp8_update_dimensions sets the codec context size once the frame header is parsed.
  const track=()=>{if(context&&decoder.width>0&&decoder.height>0){context.width=decoder.width;context.height=decoder.height;}};
  let result;
  try{
    // VP8 in WebP is supposed to be intra-only: an inter frame header is parsed, then refused with AVERROR_INVALIDDATA.
    result=decoder.decode(data,packet.subarray(start+size,start+size+64));
  }catch(error){
    if(error instanceof Vp8DecodeError){
      if(error.kind==='partial')throw new WebpUnsupportedError(`Damaged VP8 data in WebP (${error.message}): Native outputs the picture with its remaining macroblock rows undecoded, which is not implemented`);
      // update_dimensions: ff_set_dimensions fails with AVERROR(EINVAL); the other header failures are AVERROR_INVALIDDATA.
      throw new WebpDecodeError(error.message,/dimensions/.test(error.message)?'EINVAL':'INVALIDDATA');
    }
    throw error;
  }finally{track();}
  if(!result.keyFrame)throw new WebpDecodeError('VP8 inter frame in WebP');
  // vp8_decode_mb_row_no_filter inherits segment ids from the previous frame of the same (frame thread) context.
  if(result.features.segmentation&&!result.features.updateMap)throw new WebpUnsupportedError('WebP VP8 key frames with segmentation but no segment map update are not implemented (the segment ids then come from the previous picture of the decoding thread)');
  if(result.features.fullRange)throw new WebpUnsupportedError('WebP VP8 data with the clamping_type (full range) bit is not implemented');
  if(!result.frame)throw new WebpDecodeError('invisible VP8 frame in WebP');
  const frame=result.frame,w=frame.width,h=frame.height,cw=(w+1)>>1;
  if(!alpha)return {width:w,height:h,pixelFormat:'yuv420p',planes:[...frame.planes],linesizes:[w,cw,cw],info:{kind:'lossy',alpha:null,iccProfile:null,xmp:null,canvas:null}};
  const plane=new Uint8Array(w*h);
  if(alpha.compression===0){
    // bytestream2_get_buffer row by row: rows past the chunk data keep the frame buffer's previous contents.
    if(alpha.size<w*h)throw new WebpUnsupportedError(`A raw WebP alpha chunk shorter than the picture (${alpha.size} < ${w*h} bytes) is not implemented (Native leaves the rest of the alpha plane uninitialised)`);
    plane.set(packet.subarray(alpha.start,alpha.start+w*h));
  }else{
    const image=decodeWebpLossless(packet,alpha.start,alpha.size,{maxPixels:options.maxPixels,signal:options.signal},{width:w,height:h});
    for(let i=0;i<w*h;i++)plane[i]=image.pixels[i*4+2]!;
  }
  if(alpha.filter)alphaInversePrediction(plane,w,h,alpha.filter);
  return {width:w,height:h,pixelFormat:'yuva420p',planes:[...frame.planes,plane],linesizes:[w,cw,cw,w],info:{kind:'lossy',alpha:{compression:alpha.compression,filter:alpha.filter},iccProfile:null,xmp:null,canvas:null}};
}

/** alpha_inverse_prediction: the first row horizontally, the first column vertically, the rest by the filter method. */
export function alphaInversePrediction(a:Uint8Array,w:number,h:number,filter:number):void{
  for(let x=1;x<w;x++)a[x]=(a[x]!+a[x-1]!)&255;
  for(let y=1;y<h;y++)a[y*w]=(a[y*w]!+a[(y-1)*w]!)&255;
  for(let y=1;y<h;y++)for(let x=1;x<w;x++){
    const at=y*w+x;
    if(filter===1)a[at]=(a[at]!+a[at-1]!)&255;
    else if(filter===2)a[at]=(a[at]!+a[at-w]!)&255;
    else{const g=a[at-1]!+a[at-w]!-a[at-w-1]!;a[at]=(a[at]!+(g<0?0:g>255?255:g))&255;}
  }
}
