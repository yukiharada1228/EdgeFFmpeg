// SPDX-License-Identifier: LGPL-2.1-or-later
// Scalar port of pinned libavcodec/huffyuvdec.c (decode_init, read_huffman_tables,
// decode_422/plane/gray/bgr_bitstream, decode_slice, decode_frame) with the C
// paths of lossless_videodsp.c and huffyuvdsp.c, restricted to 8-bit samples
// and version 2/3 extradata. See NOTICE-HUFFYUV.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {HuffyuvError,HuffyuvBitReader,buildDecodeTable,generateBitsTable,readLenTable} from './huffman.js';
import type {HuffmanDecodeTable} from './huffman.js';
import {HUFFYUV_LEFT,HUFFYUV_MEDIAN,HUFFYUV_PLANE} from './format.js';
import type {HuffyuvCodec} from './format.js';

export interface HuffyuvDecoderOptions {
 readonly codec:HuffyuvCodec;
 readonly width:number;readonly height:number;
 readonly extradata:Uint8Array;
 /** Container biBitCount (avctx->bits_per_coded_sample). */
 readonly bitsPerCodedSample:number;
 readonly maxFrameBytes:number;
 readonly signal?:AbortSignal;
}
export interface HuffyuvStreamInfo {readonly version:2|3;readonly pixelFormat:string;readonly predictor:number;readonly decorrelate:boolean;readonly interlaced:boolean;readonly context:boolean;readonly bitstreamBpp:number}
export interface HuffyuvDecoder {readonly info:HuffyuvStreamInfo;decode(packet:Uint8Array):VideoFrameData}

/** AV_INPUT_BUFFER_PADDING_SIZE zero bytes follow the swapped bitstream. */
const PADDING=64;
const median3=(a:number,b:number,c:number)=>a>b?(c>b?(c>a?a:c):b):(b>c?(c>a?c:a):b);
const v3Formats:Readonly<Record<number,string>>={0x070:'gray',0x470:'gbrp',0x670:'yuv444p',0x671:'yuv422p',0x675:'yuv420p',0x775:'yuva420p'};
const v3Known=new Set([0x070,0x0F0,0x470,0x480,0x490,0x4B0,0x4D0,0x4F0,0x570,0x670,0x680,0x690,0x6B0,0x6D0,0x6F0,0x671,0x681,0x691,0x6B1,0x6D1,0x6F1,0x672,0x674,0x675,0x685,0x695,0x6B5,0x6D5,0x6F5,0x67A,0x770,0x780,0x790,0x7F0,0x771,0x781,0x791,0x7F1,0x775,0x785,0x795,0x7F5]);

export function createHuffyuvDecoder(options:HuffyuvDecoderOptions):HuffyuvDecoder{
 const {width,height,extradata,codec}=options,signal=options.signal;
 if(codec!=='huffyuv'&&codec!=='ffvhuff')throw new HuffyuvError('unsupported','Unsupported HuffYUV codec');
 if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>65535||height>65535)throw new HuffyuvError('invalid-data','Invalid HuffYUV dimensions');
 if(!(extradata instanceof Uint8Array))throw new HuffyuvError('invalid-data','Invalid HuffYUV extradata');
 const bpcs=options.bitsPerCodedSample|0;
 let version:number;
 if(extradata.length){if((bpcs&7)&&bpcs!==12)version=1;else if(extradata.length>3&&extradata[3]===0)version=2;else version=3;}else version=0;
 if(version<2)throw new HuffyuvError('unsupported','HuffYUV version 0/1 streams (classic tables or odd bit depths) are not implemented');
 if(extradata.length<4)throw new HuffyuvError('invalid-data','Invalid HuffYUV extradata');
 let bps=8,chroma=true,yuv=false,alpha=false,chromaH=0,chromaV=0,bitstreamBpp=0;
 const method=extradata[0]!,decorrelate=(method&64)!==0,predictor=method&63;
 if(version===2){bitstreamBpp=extradata[1]!;if(bitstreamBpp===0)bitstreamBpp=bpcs&~7;}
 else{bps=(extradata[1]!>>4)+1;chromaH=extradata[1]!&3;chromaV=(extradata[1]!>>2)&3;yuv=(extradata[2]!&1)!==0;chroma=(extradata[2]!&3)!==0;alpha=(extradata[2]!&4)!==0;}
 const interlace=(extradata[2]!&0x30)>>4,interlaced=interlace===1?true:interlace===2?false:height>288,context=(extradata[2]!&0x40)!==0;
 if(version===3&&bps>8)throw new HuffyuvError('unsupported',`High bit depth (${bps}-bit) HuffYUV decoding is not implemented`);
 const vlcN=1<<bps;
 const len=Array.from({length:4},()=>new Uint8Array(vlcN)),tables:HuffmanDecodeTable[]=[];
 const tableCount=version>2?1+(alpha?1:0)+2*(chroma?1:0):3;
 const readTables=(src:Uint8Array,start:number,end:number)=>{let at=start;for(let i=0;i<tableCount;i++){at=readLenTable(len[i]!,src,at,end,vlcN);tables[i]=buildDecodeTable(len[i]!,generateBitsTable(len[i]!,vlcN),vlcN);}return at;};
 readTables(extradata,4,extradata.length);
 let pixelFormat:string;
 if(version<=2){
  switch(bitstreamBpp){
   case 12:pixelFormat='yuv420p';yuv=true;break;
   case 16:pixelFormat='yuv422p';yuv=true;break;
   case 24:pixelFormat='bgr0';break;
   case 32:pixelFormat='bgra';alpha=true;break;
   default:throw new HuffyuvError('invalid-data','Invalid HuffYUV bitstream bit depth');
  }
  chromaH=bitstreamBpp<24?1:0;chromaV=bitstreamBpp===12?1:0;
 }else{
  const key=((chroma?1:0)<<10)|((yuv?1:0)<<9)|((alpha?1:0)<<8)|((bps-1)<<4)|chromaH|(chromaV<<2);
  if(!v3Known.has(key))throw new HuffyuvError('invalid-data','Invalid HuffYUV version 3 format descriptor');
  const name=v3Formats[key];
  if(!name)throw new HuffyuvError('unsupported','This HuffYUV version 3 pixel format has no frame layout in this runtime');
  pixelFormat=name;
 }
 if((pixelFormat==='yuv422p'||pixelFormat==='yuv420p')&&(width&1))throw new HuffyuvError('invalid-data','width must be even for this colorspace');
 if(predictor===HUFFYUV_MEDIAN&&pixelFormat==='yuv422p'&&width%4)throw new HuffyuvError('invalid-data','width must be a multiple of 4 for this combination of colorspace and predictor type.');
 if(version===2&&bitstreamBpp>=24&&predictor!==HUFFYUV_LEFT&&predictor!==HUFFYUV_PLANE)throw new HuffyuvError('unsupported','HuffYUV RGB prediction type not supported');
 if(version===2&&bitstreamBpp<24&&predictor>HUFFYUV_MEDIAN)throw new HuffyuvError('unsupported','Unknown HuffYUV predictor leaves the picture undefined');
 if(version===3&&predictor>HUFFYUV_MEDIAN)throw new HuffyuvError('unsupported','Unknown HuffYUV predictor leaves the picture undefined');
 // Pictures whose rows native decoding leaves undefined or writes outside.
 if(version===3&&chroma&&((chromaH&&(width&((1<<chromaH)-1)))||(chromaV&&(height&((1<<chromaV)-1)))))throw new HuffyuvError('unsupported','HuffYUV leaves the last subsampled chroma row/column undefined for these dimensions; refused');
 if(version===2&&bitstreamBpp<24&&predictor===HUFFYUV_MEDIAN&&height>1&&(width<4||bitstreamBpp===12&&height<(interlaced?6:4)))throw new HuffyuvError('unsupported','HuffYUV median prediction writes outside pictures this small; refused');
 const layout=pixelLayout(pixelFormat,width,height);
 if(!Number.isSafeInteger(options.maxFrameBytes)||layout.bytes>options.maxFrameBytes)throw new HuffyuvError('resource-budget','HuffYUV decoded frame exceeds the frame budget');
 const temp=[new Uint8Array(4*width+16),new Uint8Array(4*width+16),new Uint8Array(4*width+16)] as const;
 const info:HuffyuvStreamInfo=Object.freeze({version:version as 2|3,pixelFormat,predictor,decorrelate,interlaced,context,bitstreamBpp});

 function decode(packet:Uint8Array):VideoFrameData{
  signal?.throwIfAborted();
  if(!(packet instanceof Uint8Array))throw new HuffyuvError('invalid-data','Invalid HuffYUV packet');
  const bufSize=packet.length;
  if(bufSize<Math.floor((width*height+7)/8))throw new HuffyuvError('invalid-data','HuffYUV packet is smaller than the minimum frame size');
  // Only whole words are byte-swapped; a partial tail keeps stale buffer bytes natively.
  if(bufSize&3)throw new HuffyuvError('unsupported','HuffYUV packets whose size is not a multiple of four are not supported');
  const buffer=new Uint8Array(bufSize);
  for(let at=0;at<bufSize;at+=4){buffer[at]=packet[at+3]!;buffer[at+1]=packet[at+2]!;buffer[at+2]=packet[at+1]!;buffer[at+3]=packet[at]!;}
  let tableSize=0;
  if(context)tableSize=readTables(buffer,0,bufSize);
  const data=new Uint8Array(layout.bytes),planes=layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),lines=layout.planes.map(plane=>plane.rowBytes);
  const gb=new HuffyuvBitReader(buffer,tableSize,bufSize,bufSize+PADDING);
  /** add_left_pred_c: running sum; only the low byte is observable. */
  const addLeft=(dst:Uint8Array,at:number,src:Uint8Array,srcAt:number,w:number,acc:number)=>{for(let i=0;i<w;i++){acc=(acc+src[srcAt+i]!)&255;dst[at+i]=acc;}return acc;};
  const addBytes=(dst:Uint8Array,at:number,src:Uint8Array,srcAt:number,w:number)=>{for(let i=0;i<w;i++)dst[at+i]=dst[at+i]!+src[srcAt+i]!;};
  /** add_median_pred_c: src is the row above, diff the residual. */
  const addMedian=(dst:Uint8Array,at:number,above:number,diff:Uint8Array,w:number,state:{left:number;top:number})=>{
   let l=state.left&255,lt=state.top&255;
   for(let i=0;i<w;i++){const a=dst[above+i]!;l=(median3(l,a,(l+a-lt)&255)+diff[i]!)&255;lt=a;dst[at+i]=l;}
   state.left=l;state.top=lt;
  };
  const decode422=(count:number)=>{
   const pairs=count>>1,icount=Math.trunc(gb.bitsLeft()/(32*4));
   if(pairs>=icount){
    let i=0;
    for(;i<icount;i++){temp[0][2*i]=gb.decode(tables[0]!);temp[1][i]=gb.decode(tables[1]!);temp[0][2*i+1]=gb.decode(tables[0]!);temp[2][i]=gb.decode(tables[2]!);}
    for(;i<pairs&&gb.bitsLeft()>0;i++){temp[0][2*i]=gb.decode(tables[0]!);temp[1][i]=gb.decode(tables[1]!);if(gb.bitsLeft()<=0)break;temp[0][2*i+1]=gb.decode(tables[0]!);temp[2][i]=gb.decode(tables[2]!);}
    for(;i<pairs;i++){temp[0][2*i]=0;temp[1][i]=0;temp[0][2*i+1]=0;temp[2][i]=0;}
   }else for(let i=0;i<pairs;i++){temp[0][2*i]=gb.decode(tables[0]!);temp[1][i]=gb.decode(tables[1]!);temp[0][2*i+1]=gb.decode(tables[0]!);temp[2][i]=gb.decode(tables[2]!);}
  };
  const decodeGray=(count:number)=>{
   const pairs=count>>1;
   if(pairs>=Math.trunc(gb.bitsLeft()/(32*2))){let i=0;for(;i<pairs&&gb.bitsLeft()>0;i++){temp[0][2*i]=gb.decode(tables[0]!);temp[0][2*i+1]=gb.decode(tables[0]!);}for(;i<pairs;i++){temp[0][2*i]=0;temp[0][2*i+1]=0;}}
   else for(let i=0;i<pairs;i++){temp[0][2*i]=gb.decode(tables[0]!);temp[0][2*i+1]=gb.decode(tables[0]!);}
  };
  const decodePlane=(w:number,plane:number)=>{
   const pairs=w>>1,table=tables[plane]!;
   if(pairs>=Math.trunc(gb.bitsLeft()/(32*2))){for(let i=0;i<pairs&&gb.bitsLeft()>0;i++){temp[0][2*i]=gb.decode(table);temp[0][2*i+1]=gb.decode(table);}}
   else for(let i=0;i<pairs;i++){temp[0][2*i]=gb.decode(table);temp[0][2*i+1]=gb.decode(table);}
   if((w&1)&&gb.bitsLeft()>0)temp[0][w-1]=gb.decode(table);
  };
  const decodeBgr=(count:number)=>{
   const t=temp[0],four=bitstreamBpp===32;
   for(let i=0;i<count&&gb.bitsLeft()>0;i++){
    if(decorrelate){const g=gb.decode(tables[1]!);t[4*i+1]=g;t[4*i]=gb.decode(tables[0]!)+g;t[4*i+2]=gb.decode(tables[2]!)+g;}
    else{t[4*i]=gb.decode(tables[0]!);t[4*i+1]=gb.decode(tables[1]!);t[4*i+2]=gb.decode(tables[2]!);}
    t[4*i+3]=four?gb.decode(tables[2]!):0;
   }
  };
  if(version>2){
   const count=1+2*(chroma?1:0)+(alpha?1:0);
   for(let plane=0;plane<count;plane++){
    let w=width,h=height;
    if(chroma&&(plane===1||plane===2)){w>>=chromaH;h>>=chromaV;}
    const dst=planes[plane]!,stride=lines[plane]!,field=(interlaced?2:1)*stride;
    if(predictor===HUFFYUV_LEFT||predictor===HUFFYUV_PLANE){
     decodePlane(w,plane);let left=addLeft(dst,0,temp[0],0,w,0);
     for(let y=1;y<h;y++){
      if((y&15)===0)signal?.throwIfAborted();
      const row=stride*y;decodePlane(w,plane);left=addLeft(dst,row,temp[0],0,w,left);
      if(predictor===HUFFYUV_PLANE&&y>(interlaced?1:0))addBytes(dst,row,dst,row-field,w);
     }
    }else{
     decodePlane(w,plane);const state={left:addLeft(dst,0,temp[0],0,w,0),top:0};
     let y=1;if(y>=h)continue;
     if(interlaced){decodePlane(w,plane);state.left=addLeft(dst,stride,temp[0],0,w,state.left);y++;if(y>=h)continue;}
     state.top=dst[0]!;
     decodePlane(w,plane);addMedian(dst,field,0,temp[0],w,state);y++;
     for(;y<h;y++){if((y&15)===0)signal?.throwIfAborted();decodePlane(w,plane);const row=stride*y;addMedian(dst,row,row-field,temp[0],w,state);}
    }
   }
  }else if(bitstreamBpp<24){
   const [Y,U,V]=[planes[0]!,planes[1]!,planes[2]!],ls=[lines[0]!,lines[1]!,lines[2]!],width2=width>>1,ys=(interlaced?2:1)*ls[0]!,us=(interlaced?2:1)*ls[1]!,vs=(interlaced?2:1)*ls[2]!,twelve=bitstreamBpp===12;
   let leftv=V[0]=gb.read(8),lefty=Y[1]=gb.read(8),leftu=U[0]=gb.read(8);Y[0]=gb.read(8);
   if(predictor!==HUFFYUV_MEDIAN){
    decode422(width-2);
    lefty=addLeft(Y,2,temp[0],0,width-2,lefty);leftu=addLeft(U,1,temp[1],0,width2-1,leftu);leftv=addLeft(V,1,temp[2],0,width2-1,leftv);
    for(let y=1,cy=1;y<height;y++,cy++){
     if((y&15)===0)signal?.throwIfAborted();
     if(twelve){
      decodeGray(width);const row=ls[0]!*y;lefty=addLeft(Y,row,temp[0],0,width,lefty);
      if(predictor===HUFFYUV_PLANE&&y>(interlaced?1:0))addBytes(Y,row,Y,row-ys,width);
      y++;if(y>=height)break;
     }
     const yr=ls[0]!*y,ur=ls[1]!*cy,vr=ls[2]!*cy;
     decode422(width);
     lefty=addLeft(Y,yr,temp[0],0,width,lefty);leftu=addLeft(U,ur,temp[1],0,width2,leftu);leftv=addLeft(V,vr,temp[2],0,width2,leftv);
     if(predictor===HUFFYUV_PLANE&&cy>(interlaced?1:0)){addBytes(Y,yr,Y,yr-ys,width);addBytes(U,ur,U,ur-us,width2);addBytes(V,vr,V,vr-vs,width2);}
    }
   }else{
    decode422(width-2);
    lefty=addLeft(Y,2,temp[0],0,width-2,lefty);leftu=addLeft(U,1,temp[1],0,width2-1,leftu);leftv=addLeft(V,1,temp[2],0,width2-1,leftv);
    let y=1,cy=1;
    median:if(y<height){
     if(interlaced){
      decode422(width);
      // Native passes linesize[2] for U and linesize[1] for V here; equal for these layouts.
      lefty=addLeft(Y,ls[0]!,temp[0],0,width,lefty);leftu=addLeft(U,ls[2]!,temp[1],0,width2,leftu);leftv=addLeft(V,ls[1]!,temp[2],0,width2,leftv);
      y++;cy++;if(y>=height)break median;
     }
     decode422(4);
     lefty=addLeft(Y,ys,temp[0],0,4,lefty);leftu=addLeft(U,us,temp[1],0,2,leftu);leftv=addLeft(V,vs,temp[2],0,2,leftv);
     const sy={left:lefty,top:Y[3]!};
     decode422(width-4);
     addMedian(Y,ys+4,4,temp[0],width-4,sy);
     const su={left:leftu,top:U[1]!},sv={left:leftv,top:V[1]!};
     addMedian(U,us+2,2,temp[1],width2-2,su);addMedian(V,vs+2,2,temp[2],width2-2,sv);
     y++;cy++;
     for(;y<height;y++,cy++){
      if((y&15)===0)signal?.throwIfAborted();
      if(twelve){
       while(2*cy>y){decodeGray(width);const row=ls[0]!*y;addMedian(Y,row,row-ys,temp[0],width,sy);y++;}
       if(y>=height)break;
      }
      decode422(width);
      const yr=ls[0]!*y,ur=ls[1]!*cy,vr=ls[2]!*cy;
      addMedian(Y,yr,yr-ys,temp[0],width,sy);addMedian(U,ur,ur-us,temp[1],width2,su);addMedian(V,vr,vr-vs,temp[2],width2,sv);
     }
    }
   }
  }else{
   const P=planes[0]!,stride=lines[0]!,last=(height-1)*stride,left=[0,0,0,0];
   if(bitstreamBpp===32){left[3]=P[last+3]=gb.read(8);left[2]=P[last+2]=gb.read(8);left[1]=P[last+1]=gb.read(8);left[0]=P[last]=gb.read(8);}
   else{left[2]=P[last+2]=gb.read(8);left[1]=P[last+1]=gb.read(8);left[0]=P[last]=gb.read(8);left[3]=P[last+3]=255;gb.skip(8);}
   /** add_hfyu_left_pred_bgr32_c with per-component uint8 accumulators. */
   const addLeftBgr32=(at:number,w:number)=>{const t=temp[0];for(let i=0;i<w;i++)for(let c=0;c<4;c++){left[c]=(left[c]!+t[4*i+c]!)&255;P[at+4*i+c]=left[c]!;}};
   decodeBgr(width-1);addLeftBgr32(last+4,width-1);
   for(let y=height-2;y>=0;y--){
    if((y&15)===0)signal?.throwIfAborted();
    decodeBgr(width);const row=stride*y;addLeftBgr32(row,width);
    if(predictor===HUFFYUV_PLANE){
     if(bitstreamBpp!==32)left[3]=0;
     if(y<height-1-(interlaced?1:0))addBytes(P,row,P,row+(interlaced?2:1)*stride,4*width);
    }
   }
  }
  return {width,height,pixelFormat,planes,linesizes:lines,pts:null,metadata:{}};
 }
 return {info,decode};
}
