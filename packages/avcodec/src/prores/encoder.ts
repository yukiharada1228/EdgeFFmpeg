// SPDX-License-Identifier: LGPL-2.1-or-later
// Apple ProRes encoder (Anatoliy Wasserman version), adapted from pinned
// libavcodec/proresenc_anatoliy.c (prores / prores_aw). See NOTICE-PRORES.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {jpegFdctIslow10} from './fdct.js';
import {PRORES_FIRST_DC_CB,PRORES_FRAME_ID,proresDcCodebook,proresInterlacedScan,proresLevelToCodebook,proresProgressiveScan,proresRunToCodebook} from './data.js';

export type ProresEncoderPixelFormat='yuv422p10le'|'yuv444p10le'|'yuva444p10le';
export type ProresProfile=0|1|2|3|4|5;
export type ProresCodecTag='apco'|'apcs'|'apcn'|'apch'|'ap4h'|'ap4x';
export type ProresErrorCode='invalid-argument'|'unsupported'|'resource-budget'|'invalid-frame';
export class ProresError extends Error {
  constructor(readonly code:ProresErrorCode,message:string){super(message);this.name='ProresError';}
}
export interface ProresEncoderOptions {
  readonly width:number;
  readonly height:number;
  readonly pixelFormat:ProresEncoderPixelFormat;
  /** AVCodecContext.profile; AV_PROFILE_UNKNOWN (-99, the default) selects from the pixel format. */
  readonly profile?:number;
  /** Four-byte vendor ID written to every frame header; defaults to "fmpg". */
  readonly vendor?:string;
  /** AV_CODEC_FLAG_INTERLACED_DCT: two field pictures per frame, top field first. */
  readonly interlaced?:boolean;
  readonly maxPacketBytes:number;
  readonly signal?:AbortSignal;
}
export interface ProresEncoderInfo {
  readonly profile:ProresProfile;
  readonly codecTag:ProresCodecTag;
  /** avctx->bits_per_coded_sample after init: 32 with alpha, otherwise unset (0). */
  readonly bitsPerCodedSample:0|32;
  readonly bitsPerRawSample:10;
  readonly interlaced:boolean;
}
export interface ProresEncoder {
  readonly info:ProresEncoderInfo;
  /** Encodes one frame into an owned packet (every packet is a keyframe). */
  encode(frame:VideoFrameData):Uint8Array;
}

export const PRORES_PROFILE_UNKNOWN=-99;
const SLICE_MB_WIDTH=8;
const codecTags:readonly ProresCodecTag[]=['apco','apcs','apcn','apch','ap4h','ap4x'];
const qpStartTable=[8,3,2,1,1,1],qpEndTable=[13,9,6,6,5,4],bitrateTable=[1000,2100,3500,5400,7000,10000];
// AVCOL_* values written when the frame carries them; rawvideo frames carry UNSPECIFIED (2).
const validPrimaries=[0,1,2,5,6,9,11,12],validTrc=[0,1,2,16,18],validColorspace=[1,2,6,9];

const QMAT_LUMA:readonly (readonly number[])[]=[
  [4,7,9,11,13,14,15,63,7,7,11,12,14,15,63,63,9,11,13,14,15,63,63,63,11,11,13,14,63,63,63,63,11,13,14,63,63,63,63,63,13,14,63,63,63,63,63,63,13,63,63,63,63,63,63,63,63,63,63,63,63,63,63,63],
  [4,5,6,7,9,11,13,15,5,5,7,8,11,13,15,17,6,7,9,11,13,15,15,17,7,7,9,11,13,15,17,19,7,9,11,13,14,16,19,23,9,11,13,14,16,19,23,29,9,11,13,15,17,21,28,35,11,13,16,17,21,28,35,41],
  [4,4,5,5,6,7,7,9,4,4,5,6,7,7,9,9,5,5,6,7,7,9,9,10,5,5,6,7,7,9,9,10,5,6,7,7,8,9,10,12,6,7,7,8,9,10,12,15,6,7,7,9,10,11,14,17,7,7,9,10,11,14,17,21],
  [4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,5,4,4,4,4,4,4,5,5,4,4,4,4,4,5,5,6,4,4,4,4,5,5,6,7,4,4,4,4,5,6,7,7],
  [4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,4,5,4,4,4,4,4,4,5,5,4,4,4,4,4,5,5,6,4,4,4,4,5,5,6,7,4,4,4,4,5,6,7,7],
  [2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,3,2,2,2,2,2,2,3,3,2,2,2,2,2,3,3,3,2,2,2,2,3,3,3,4,2,2,2,2,3,3,4,4]
];
const QMAT_CHROMA:readonly (readonly number[])[]=[
  [4,7,9,11,13,14,63,63,7,7,11,12,14,63,63,63,9,11,13,14,63,63,63,63,11,11,13,14,63,63,63,63,11,13,14,63,63,63,63,63,13,14,63,63,63,63,63,63,13,63,63,63,63,63,63,63,63,63,63,63,63,63,63,63],
  QMAT_LUMA[1]!,QMAT_LUMA[2]!,QMAT_LUMA[3]!,QMAT_LUMA[4]!,QMAT_LUMA[4]!
];

/** MSB-first bit writer equivalent to put_bits.h for the sizes used here (n <= 32). */
class BitWriter {
  private acc=0;private pending=0;position=0;
  constructor(private readonly out:Uint8Array,private readonly start:number){this.position=start;}
  put(n:number,value:number):void{
    if(n===0)return;
    const masked=n>=32?value>>>0:(value&(2**n-1))>>>0;
    this.acc=this.acc*2**n+masked;this.pending+=n;
    while(this.pending>=8){this.pending-=8;const scale=2**this.pending,byte=Math.floor(this.acc/scale);if(this.position>=this.out.length)throw new ProresError('resource-budget','ProRes slice exceeds the encoder buffer');this.out[this.position++]=byte&255;this.acc-=byte*scale;}
  }
  /** put_sbits: low n bits of a signed value. */
  putSigned(n:number,value:number):void{this.put(n,value&(2**n-1));}
  /** flush_put_bits then put_bytes_output. */
  flush():number{
    if(this.pending>0){if(this.position>=this.out.length)throw new ProresError('resource-budget','ProRes slice exceeds the encoder buffer');this.out[this.position++]=(this.acc*2**(8-this.pending))&255;this.acc=0;this.pending=0;}
    return this.position-this.start;
  }
}

function encodeVlcCodeword(pb:BitWriter,codebook:number,value:number):void{
  const switchBits=(codebook&3)+1,riceOrder=codebook>>5,expOrder=(codebook>>2)&7,switchValue=switchBits<<riceOrder;
  if(value>=switchValue){
    value-=switchValue-(1<<expOrder);
    const exponent=31-Math.clz32(value);
    pb.put(exponent-expOrder+switchBits,0);
    pb.put(exponent+1,value);
  }else{
    const exponent=value>>riceOrder;
    if(exponent)pb.put(exponent,0);
    pb.put(1,1);
    if(riceOrder)pb.putSigned(riceOrder,value);
  }
}
const sign=(x:number)=>x>>31,makeCode=(x:number)=>(x*2)^sign(x);

function encodeDcs(pb:BitWriter,blocks:Int16Array,blocksPerSlice:number,scale:number):void{
  let prevDc=Math.trunc((blocks[0]!-0x4000)/scale),codebook=5,signBits=0;
  encodeVlcCodeword(pb,PRORES_FIRST_DC_CB,makeCode(prevDc));
  for(let i=1,at=64;i<blocksPerSlice;i++,at+=64){
    const dc=Math.trunc((blocks[at]!-0x4000)/scale);let delta=dc-prevDc;const newSign=sign(delta);
    delta=(delta^signBits)-signBits;const code=makeCode(delta);
    encodeVlcCodeword(pb,proresDcCodebook[codebook]!,code);
    codebook=Math.min(code,6);signBits=newSign;prevDc=dc;
  }
}
function encodeAcs(pb:BitWriter,blocks:Int16Array,blocksPerSlice:number,qmat:Int32Array,scan:readonly number[]):void{
  let prevRun=4,prevLevel=2,run=0;const maxCoeffs=blocksPerSlice<<6;
  for(let i=1;i<64;i++){
    const position=scan[i]!,quant=qmat[position]!;
    for(let idx=position;idx<maxCoeffs;idx+=64){
      const level=Math.trunc(blocks[idx]!/quant);
      if(level){
        const absLevel=Math.abs(level);
        encodeVlcCodeword(pb,proresRunToCodebook[prevRun]!,run);
        encodeVlcCodeword(pb,proresLevelToCodebook[prevLevel]!,absLevel-1);
        pb.putSigned(1,sign(level));
        prevRun=Math.min(run,15);prevLevel=Math.min(absLevel,9);run=0;
      }else run++;
    }
  }
}

/** Sample source: little-endian 16-bit words read as int16, as get() copies them into int16_t blocks. */
interface Samples {readonly data:Uint8Array|Uint16Array;readonly offset:number;/** Stride in 16-bit samples. */readonly stride:number}
function fdctGet(src:Samples,at:number,block:Int16Array,blockOffset:number):void{
  const {data,stride}=src;
  if(data instanceof Uint16Array){for(let y=0;y<8;y++){const row=at+y*stride;for(let x=0;x<8;x++)block[blockOffset+y*8+x]=data[row+x]!;}}
  else for(let y=0;y<8;y++){const row=(at+y*stride)*2;for(let x=0;x<8;x++)block[blockOffset+y*8+x]=data[row+x*2]!|data[row+x*2+1]!<<8;}
  jpegFdctIslow10(block,blockOffset);
}
function calcPlaneDct(src:Samples,blocks:Int16Array,mbCount:number,chroma:boolean,is422:boolean):void{
  let block=0,at=src.offset;const stride=src.stride;
  if(!chroma){for(let i=0;i<mbCount;i++){fdctGet(src,at,blocks,block);fdctGet(src,at+8,blocks,block+64);fdctGet(src,at+8*stride,blocks,block+128);fdctGet(src,at+8+8*stride,blocks,block+192);block+=256;at+=16;}}
  else if(is422){for(let i=0;i<mbCount;i++){fdctGet(src,at,blocks,block);fdctGet(src,at+8*stride,blocks,block+64);block+=128;at+=8;}}
  else for(let i=0;i<mbCount;i++){fdctGet(src,at,blocks,block);fdctGet(src,at+8*stride,blocks,block+64);fdctGet(src,at+8,blocks,block+128);fdctGet(src,at+8+8*stride,blocks,block+192);block+=256;at+=16;}
}

/** subimage_with_fill_template, including the alpha path's double shift of the replicated last pixel. */
function subimageWithFill(plane:Uint8Array,strideBytes:number,x:number,y:number,width:number,height:number,dst:Uint16Array,dstWidth:number,dstHeight:number,alpha:boolean,interlaced:boolean,topField:boolean):void{
  const boxWidth=Math.min(width-x,dstWidth);let srcStride:number,src:number,boxHeight:number;
  if(!interlaced){srcStride=strideBytes>>1;src=y*srcStride+x;boxHeight=Math.min(height-y,dstHeight);}
  else{srcStride=strideBytes;src=y*srcStride+x;boxHeight=Math.min((height>>>1)-y,dstHeight);if(!topField)src+=strideBytes>>1;}
  if(boxWidth<1||boxHeight<1)throw new ProresError('unsupported','ProRes edge fill would read outside the picture');
  let i=0,d=0;
  for(;i<boxHeight;i++){
    let j=0;
    for(;j<boxWidth;j++){const o=(src+j)*2,value=plane[o]!|plane[o+1]!<<8;dst[d+j]=alpha?value<<6:value;}
    const last=alpha?dst[d+j-1]!<<6:dst[d+j-1]!;
    for(;j<dstWidth;j++)dst[d+j]=last;
    src+=srcStride;d+=dstWidth;
  }
  const lastLine=d-dstWidth;
  for(;i<dstHeight;i++){for(let j=0;j<dstWidth;j++)dst[d+j]=dst[lastLine+j]!;d+=dstWidth;}
}

function putAlphaDiff(pb:BitWriter,cur:number,prev:number):void{
  const abits=16,dbits=7,dsize=1<<(dbits-1);
  let diff=(cur-prev)&0xffff;
  if(diff>=(1<<abits)-dsize)diff-=1<<abits;
  if(diff< -dsize||diff>dsize||!diff){pb.put(1,1);pb.put(abits,diff);}
  else{pb.put(1,0);pb.put(dbits-1,Math.abs(diff)-1);pb.put(1,diff<0?1:0);}
}
function putAlphaRun(pb:BitWriter,run:number):void{
  if(run){pb.put(1,0);if(run<0x10)pb.put(4,run);else pb.put(15,run);}
  else pb.put(1,1);
}
function encodeAlphaSliceData(fill:Uint16Array,mbCount:number,out:Uint8Array,start:number):number{
  const numCoeffs=mbCount*256,pb=new BitWriter(out,start),int16=(v:number)=>v<<16>>16;
  let prev=0xffff,idx=0,run=0,cur=int16(fill[idx++]!);
  putAlphaDiff(pb,cur,prev);prev=cur;
  do{cur=int16(fill[idx++]!);if(cur!==prev){putAlphaRun(pb,run);putAlphaDiff(pb,cur,prev);prev=cur;run=0;}else run++;}while(idx<numCoeffs);
  putAlphaRun(pb,run);
  return pb.flush();
}

function checkPositive(value:number,name:string):void{if(!Number.isSafeInteger(value)||value<1)throw new ProresError('invalid-argument','Invalid ProRes '+name);}
function utf8Bytes(text:string):Uint8Array{return new TextEncoder().encode(text);}

/** prores_encode_init validation and derived state; every refusal happens before any frame is read. */
export function createProresEncoder(options:ProresEncoderOptions):ProresEncoder{
  const settings={...options};settings.signal?.throwIfAborted();
  checkPositive(settings.width,'width');checkPositive(settings.height,'height');
  if(!Number.isSafeInteger(settings.maxPacketBytes)||settings.maxPacketBytes<1||settings.maxPacketBytes>0x7fffffff)throw new ProresError('resource-budget','Invalid ProRes packet budget');
  const pixelFormat=settings.pixelFormat;
  if(!['yuv422p10le','yuv444p10le','yuva444p10le'].includes(pixelFormat))throw new ProresError('unsupported','ProRes encoder supports yuv422p10le, yuv444p10le and yuva444p10le input only');
  const interlaced=!!settings.interlaced,width=settings.width,height=settings.height;
  if(width&1)throw new ProresError('invalid-argument','frame width needs to be multiple of 2');
  if(width>65534||height>65535)throw new ProresError('invalid-argument','The maximum dimensions are 65534x65535');
  const vendorText=settings.vendor??'fmpg',vendor=utf8Bytes(vendorText);
  if(vendorText.includes('\0')||vendor.length!==4)throw new ProresError('invalid-argument','vendor ID should be 4 bytes');
  let profile=settings.profile??PRORES_PROFILE_UNKNOWN;
  if(!Number.isSafeInteger(profile))throw new ProresError('invalid-argument','Invalid ProRes profile');
  if(profile===PRORES_PROFILE_UNKNOWN)profile=pixelFormat==='yuv422p10le'?2:4;
  else if(profile<0||profile>5)throw new ProresError('invalid-argument',`unknown profile ${profile}, use [0 - apco, 1 - apcs, 2 - apcn (default), 3 - apch, 4 - ap4h, 5 - ap4x]`);
  else if(pixelFormat==='yuv422p10le'&&profile>3)throw new ProresError('invalid-argument','encoding with ProRes 444/Xq (ap4h/ap4x) profile, need YUV444P10 input');
  else if(pixelFormat!=='yuv422p10le'&&profile<4)throw new ProresError('invalid-argument','encoding with ProRes Proxy/LT/422/422 HQ (apco, apcs, apcn, ap4h) profile, need YUV422P10 input');
  if(interlaced){
    // Field pictures whose 16-line macroblock rows overrun the frame read beyond
    // the picture natively (or replicate from before the fill buffer), so the
    // reference output is not defined by the frame: refuse them explicitly.
    const topHeight=(height+1)>>1;
    if((height&15)===0&&((height>>1)&15)!==0)throw new ProresError('unsupported','Interlaced ProRes requires a height that is a multiple of 32 when it is a multiple of 16');
    if((height&15)!==0&&(height&1)&&(topHeight&15)===1)throw new ProresError('unsupported','Interlaced ProRes odd height leaves an empty top-field edge row');
  }
  const is422=profile<4,needAlpha=pixelFormat==='yuva444p10le',scan=interlaced?proresInterlacedScan:proresProgressiveScan;
  const qmatLuma:Int32Array[]=[],qmatChroma:Int32Array[]=[];
  for(let q=1;q<=16;q++){qmatLuma.push(Int32Array.from(QMAT_LUMA[profile]!,v=>v*q));qmatChroma.push(Int32Array.from(QMAT_CHROMA[profile]!,v=>v*q));}
  const info:ProresEncoderInfo=Object.freeze({profile:profile as ProresProfile,codecTag:codecTags[profile]!,bitsPerCodedSample:needAlpha?32:0,bitsPerRawSample:10,interlaced});
  const blocksY=new Int16Array(SLICE_MB_WIDTH<<8),blocksU=new Int16Array(SLICE_MB_WIDTH<<8),blocksV=new Int16Array(SLICE_MB_WIDTH<<8);
  const fillY=new Uint16Array(SLICE_MB_WIDTH<<8),fillU=new Uint16Array(SLICE_MB_WIDTH<<8),fillV=new Uint16Array(SLICE_MB_WIDTH<<8),fillA=new Uint16Array(SLICE_MB_WIDTH<<8);
  // Worst-case VLC growth is far below this per-slice scratch size (16 bytes per sample as the upstream packet).
  const sliceBuffer=new Uint8Array((SLICE_MB_WIDTH*256*4)*16+64);
  const chromaShift=is422?1:0,planes=needAlpha?4:3;

  function planeRowBytes(index:number):number{return (index===1||index===2)&&is422?Math.ceil(width/2)*2:width*2;}
  function validate(frame:VideoFrameData):void{
    if(frame.width!==width||frame.height!==height||frame.pixelFormat!==pixelFormat)throw new ProresError('invalid-frame','ProRes frame does not match the encoder parameters');
    if(frame.planes.length!==planes||frame.linesizes.length!==planes)throw new ProresError('invalid-frame','Invalid ProRes input plane count');
    for(let i=0;i<planes;i++){const stride=frame.linesizes[i]!,rowBytes=planeRowBytes(i),plane=frame.planes[i]!;if(!Number.isSafeInteger(stride)||stride<rowBytes||stride%2!==0||!(plane instanceof Uint8Array)||plane.length<stride*(height-1)+rowBytes)throw new ProresError('invalid-frame','Invalid ProRes input plane storage');}
  }

  function encodeSliceData(mbCount:number,qp:number,out:Uint8Array,start:number):[number,number,number]{
    const y=encodeSlicePlane(blocksY,mbCount,out,start,qmatLuma[qp-1]!,0);
    const u=encodeSlicePlane(blocksU,mbCount,out,start+y,qmatChroma[qp-1]!,chromaShift);
    const v=encodeSlicePlane(blocksV,mbCount,out,start+y+u,qmatChroma[qp-1]!,chromaShift);
    return [y,u,v];
  }
  function encodeSlicePlane(blocks:Int16Array,mbCount:number,out:Uint8Array,start:number,qmat:Int32Array,subSampleChroma:number):number{
    const blocksPerSlice=mbCount<<(2-subSampleChroma),pb=new BitWriter(out,start);
    encodeDcs(pb,blocks,blocksPerSlice,qmat[0]!);
    encodeAcs(pb,blocks,blocksPerSlice,qmat,scan);
    return pb.flush();
  }

  /** encode_slice: returns the slice bytes; qp carries across slices of one picture. */
  function encodeSlice(frame:VideoFrameData,mbX:number,mbY:number,mbCount:number,unsafe:boolean,state:{qp:number},topField:boolean):Uint8Array{
    const hdrSize=6+(needAlpha?2:0),tgtBits=(mbCount*bitrateTable[profile]!)>>2,lowBytes=(tgtBits-(tgtBits>>3))>>3,highBytes=(tgtBits+(tgtBits>>3))>>3;
    const lumaStride=frame.linesizes[0]!,chromaStride=frame.linesizes[1]!,out=sliceBuffer;let sizes:[number,number,number];
    if(unsafe){
      subimageWithFill(frame.planes[0]!,lumaStride,mbX<<4,mbY<<4,width,height,fillY,mbCount<<4,16,false,interlaced,topField);
      subimageWithFill(frame.planes[1]!,chromaStride,mbX<<(4-chromaShift),mbY<<4,width>>chromaShift,height,fillU,mbCount<<(4-chromaShift),16,false,interlaced,topField);
      subimageWithFill(frame.planes[2]!,chromaStride,mbX<<(4-chromaShift),mbY<<4,width>>chromaShift,height,fillV,mbCount<<(4-chromaShift),16,false,interlaced,topField);
      calcPlaneDct({data:fillY,offset:0,stride:mbCount<<4},blocksY,mbCount,false,false);
      calcPlaneDct({data:fillU,offset:0,stride:mbCount<<(4-chromaShift)},blocksU,mbCount,true,is422);
      calcPlaneDct({data:fillV,offset:0,stride:mbCount<<(4-chromaShift)},blocksV,mbCount,true,is422);
      sizes=encodeSliceData(mbCount,state.qp,out,hdrSize);
    }else{
      const fieldRows=interlaced?2:1,fieldOffset=(stride:number)=>interlaced&&!topField?stride>>1:0;
      const luma={data:frame.planes[0]!,offset:(mbY<<4)*(lumaStride>>1)*fieldRows+fieldOffset(lumaStride)+(mbX<<4),stride:(lumaStride>>1)*fieldRows};
      const chromaOffset=(mbY<<4)*(chromaStride>>1)*fieldRows+fieldOffset(chromaStride)+(mbX<<(4-chromaShift)),chromaSampleStride=(chromaStride>>1)*fieldRows;
      calcPlaneDct(luma,blocksY,mbCount,false,false);
      calcPlaneDct({data:frame.planes[1]!,offset:chromaOffset,stride:chromaSampleStride},blocksU,mbCount,true,is422);
      calcPlaneDct({data:frame.planes[2]!,offset:chromaOffset,stride:chromaSampleStride},blocksV,mbCount,true,is422);
      sizes=encodeSliceData(mbCount,state.qp,out,hdrSize);
      let sliceSize=sizes[0]+sizes[1]+sizes[2];
      if(sliceSize>highBytes&&state.qp<qpEndTable[profile]!){
        do{state.qp++;sizes=encodeSliceData(mbCount,state.qp,out,hdrSize);sliceSize=sizes[0]+sizes[1]+sizes[2];}while(sliceSize>highBytes&&state.qp<qpEndTable[profile]!);
      }else if(sliceSize<lowBytes&&state.qp>qpStartTable[profile]!){
        do{state.qp--;sizes=encodeSliceData(mbCount,state.qp,out,hdrSize);sliceSize=sizes[0]+sizes[1]+sizes[2];}while(sliceSize<lowBytes&&state.qp>qpStartTable[profile]!);
      }
    }
    const [y,u,v]=sizes,sliceSize=y+u+v;
    out[0]=hdrSize<<3;out[1]=state.qp;out[2]=(y>>8)&255;out[3]=y&255;out[4]=(u>>8)&255;out[5]=u&255;
    let alphaSize=0;
    if(needAlpha){
      out[6]=(v>>8)&255;out[7]=v&255;
      subimageWithFill(frame.planes[3]!,frame.linesizes[3]!,mbX<<4,mbY<<4,width,height,fillA,mbCount<<4,16,true,interlaced,topField);
      alphaSize=encodeAlphaSliceData(fillA,mbCount,out,hdrSize+sliceSize);
    }
    return out.slice(0,hdrSize+sliceSize+alphaSize);
  }

  /** prores_encode_picture: one progressive frame or one field. */
  function encodePicture(frame:VideoFrameData,topField:boolean):Uint8Array[]{
    const mbWidth=(width+15)>>4,pictureHeight=!interlaced?height:topField?(height+1)>>1:height>>1,mbHeight=(pictureHeight+15)>>4;
    let slicePerLine=0,rem=mbWidth;
    for(let i=3;i>=0;--i){slicePerLine+=rem>>i;rem&=(1<<i)-1;}
    const state={qp:qpStartTable[profile]!},slices:Uint8Array[]=[];
    for(let mbY=0;mbY<mbHeight;mbY++){
      let mbX=0,sliceMbCount=SLICE_MB_WIDTH;
      while(mbX<mbWidth){
        settings.signal?.throwIfAborted();
        while(mbWidth-mbX<sliceMbCount)sliceMbCount>>=1;
        const unsafeBottom=(height&15)!==0&&mbY===mbHeight-1,unsafeRight=(width&15)!==0&&mbX+sliceMbCount===mbWidth;
        slices.push(encodeSlice(frame,mbX,mbY,sliceMbCount,unsafeBottom||unsafeRight,state,topField));
        mbX+=sliceMbCount;
      }
    }
    const tableBytes=slicePerLine*mbHeight*2,header=new Uint8Array(8+tableBytes);let total=header.length;
    for(const [index,slice] of slices.entries()){header[8+index*2]=(slice.length>>8)&255;header[9+index*2]=slice.length&255;total+=slice.length;}
    header[0]=8<<3;header[1]=(total>>>24)&255;header[2]=(total>>>16)&255;header[3]=(total>>>8)&255;header[4]=total&255;
    const count=slicePerLine*mbHeight;header[5]=(count>>8)&255;header[6]=count&255;header[7]=3<<4;
    return [header,...slices];
  }

  return Object.freeze({info,encode(frame:VideoFrameData):Uint8Array{
    settings.signal?.throwIfAborted();validate(frame);
    const header=new Uint8Array(156),view=new DataView(header.buffer);
    view.setUint32(4,PRORES_FRAME_ID);view.setUint16(8,148);view.setUint16(10,pixelFormat!=='yuv422p10le'||needAlpha?1:0);header.set(vendor,12);view.setUint16(16,width);view.setUint16(18,height);
    let frameFlags=0x80;if(profile>=4)frameFlags|=0x40;
    // Rawvideo frames are progressive; interlaced encoding then treats them as top field first.
    if(interlaced)frameFlags|=0x04;
    const metadata=frame.metadata as {colorPrimaries?:unknown;colorTransfer?:unknown;colorSpace?:unknown};
    // int_from_list_or_default: frame values outside the accepted lists become 0; absent values are UNSPECIFIED (2).
    const color=(raw:unknown,valid:readonly number[])=>{const value=raw==='linear'?8:raw??2;return typeof value==='number'&&valid.includes(value)?value:0;};
    header[20]=frameFlags;header[21]=0;header[22]=color(metadata.colorPrimaries,validPrimaries);header[23]=color(metadata.colorTransfer,validTrc);header[24]=color(metadata.colorSpace,validColorspace);header[25]=needAlpha?2:0;header[26]=0;header[27]=3;
    header.set(QMAT_LUMA[profile]!,28);header.set(QMAT_CHROMA[profile]!,92);
    const parts=[header,...encodePicture(frame,true),...(interlaced?encodePicture(frame,false):[])];
    const size=parts.reduce((sum,part)=>sum+part.length,0);
    if(size>settings.maxPacketBytes)throw new ProresError('resource-budget','ProRes packet exceeds the configured packet budget');
    const packet=new Uint8Array(size);let at=0;for(const part of parts){packet.set(part,at);at+=part.length;}
    new DataView(packet.buffer).setUint32(0,size);
    return packet;
  }});
}
