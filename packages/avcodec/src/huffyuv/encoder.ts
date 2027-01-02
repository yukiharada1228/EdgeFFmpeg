// SPDX-License-Identifier: LGPL-2.1-or-later
// Scalar port of pinned libavcodec/huffyuvenc.c (encode_init, store_huffman_tables,
// encode_422/plane/gray/bgra_bitstream, encode_frame) with the C paths of
// lossless_videoencdsp.c (diff_bytes, sub_median_pred) and huffyuvencdsp.c,
// restricted to 8-bit samples. See NOTICE-HUFFYUV.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {HuffyuvError,huffGenLenTable,generateBitsTable,storeTable} from './huffman.js';
import {huffyuvEncoderFormat,HUFFYUV_MEDIAN,HUFFYUV_PLANE} from './format.js';
import type {HuffyuvCodec,HuffyuvFormatInfo,HuffyuvPredictor} from './format.js';

export interface HuffyuvEncoderOptions {
 readonly codec:HuffyuvCodec;
 readonly width:number;readonly height:number;readonly pixelFormat:string;
 /** -pred: 0 left (default), 1 plane, 2 median. */
 readonly predictor?:HuffyuvPredictor;
 /** -context (ffvhuff only): per-frame adaptive tables. */
 readonly context?:boolean;
 /** AV_CODEC_FLAG_INTERLACED_ME: predict from the same field. */
 readonly interlaced?:boolean;
 readonly maxPacketBytes:number;
 readonly signal?:AbortSignal;
}
export interface HuffyuvEncoder {
 readonly codec:HuffyuvCodec;readonly format:HuffyuvFormatInfo;
 readonly extradata:Uint8Array;
 /** avctx->bits_per_coded_sample after encode_init. */
 readonly bitsPerCodedSample:number;
 encode(frame:VideoFrameData):Uint8Array;
}

/** put_bits MSB-first writer; the packet is byte-swapped per 32-bit word at the end. */
class BitWriter {
 data:Uint8Array;position=0;private accumulator=0;private pending=0;
 constructor(capacity:number,private readonly limit:number){this.data=new Uint8Array(Math.min(capacity,limit));}
 private ensure(extra:number){
  if(this.position+extra<=this.data.length)return;
  const needed=this.position+extra;if(needed>this.limit)throw new HuffyuvError('resource-budget','HuffYUV encoded packet exceeds the packet budget');
  const grown=new Uint8Array(Math.min(this.limit,Math.max(needed,this.data.length*2)));grown.set(this.data.subarray(0,this.position));this.data=grown;
 }
 bytes(values:readonly number[]){this.ensure(values.length);for(const value of values)this.data[this.position++]=value;}
 put(n:number,value:number){
  if(n>24){this.put(n-16,Math.floor(value/65536));this.put(16,value&65535);return;}
  this.accumulator=(this.accumulator<<n)|value;this.pending+=n;
  if(this.pending>=8){this.ensure(4);while(this.pending>=8){this.pending-=8;this.data[this.position++]=(this.accumulator>>>this.pending)&255;}this.accumulator&=(1<<this.pending)-1;}
 }
 bitCount(tableBytes:number){return (this.position-tableBytes)*8+this.pending;}
 flush(){if(this.pending>0){this.ensure(1);this.data[this.position++]=(this.accumulator<<(8-this.pending))&255;this.pending=0;this.accumulator=0;}}
}

const median3=(a:number,b:number,c:number)=>a>b?(c>b?(c>a?a:c):b):(b>c?(c>a?c:a):b);

export function createHuffyuvEncoder(options:HuffyuvEncoderOptions):HuffyuvEncoder{
 const {codec,width,height}=options,predictor=options.predictor??0,context=options.context===true,interlaced=options.interlaced===true;
 if(codec!=='huffyuv'&&codec!=='ffvhuff')throw new HuffyuvError('unsupported','Unsupported HuffYUV codec');
 if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>65535||height>65535)throw new HuffyuvError('invalid-arguments','Invalid HuffYUV dimensions');
 if(![0,1,2].includes(predictor))throw new HuffyuvError('invalid-arguments','Invalid HuffYUV predictor');
 if(context&&codec!=='ffvhuff')throw new HuffyuvError('invalid-arguments','The huffyuv encoder has no context option');
 if(!Number.isSafeInteger(options.maxPacketBytes)||options.maxPacketBytes<1)throw new HuffyuvError('resource-budget','Invalid HuffYUV packet budget');
 const format=huffyuvEncoderFormat(codec,options.pixelFormat),signal=options.signal;
 const legacyYuv=format.version===2&&format.yuv;
 if(legacyYuv&&(width&1))throw new HuffyuvError('invalid-arguments','Width must be even for this colorspace.');
 if(format.bitstreamBpp>=24&&predictor===HUFFYUV_MEDIAN)throw new HuffyuvError('invalid-arguments','Error: RGB is incompatible with median predictor');
 // encode_frame reads rows/columns outside the frame for these small median
 // legacy pictures; native output then depends on buffer padding.
 if(legacyYuv&&predictor===HUFFYUV_MEDIAN&&(width<4||height<(format.bitstreamBpp===12?4:interlaced?3:2)||interlaced&&format.bitstreamBpp===12))throw new HuffyuvError('unsupported','HuffYUV median prediction reads outside pictures this small; refused');
 if(interlaced&&height<6)throw new HuffyuvError('unsupported','Interlaced HuffYUV prediction reads outside pictures this small; refused');
 const vlcN=256,extradata:number[]=[predictor|(format.decorrelate?64:0),0,interlaced?0x10:0x20,0];
 if(context)extradata[2]!|=0x40;
 if(format.version<3){extradata[1]=format.bitstreamBpp;extradata[3]=0;}
 else{
  extradata[1]=(7<<4)|format.chromaHShift|(format.chromaVShift<<2);
  if(format.chroma)extradata[2]!|=format.yuv?1:2;
  if(format.alpha)extradata[2]!|=4;
  extradata[3]=1;
 }
 const tableCount=format.version>2?1+(format.alpha?1:0)+2*(format.chroma?1:0):3;
 const stats=Array.from({length:4},()=>new Float64Array(vlcN)),len:Uint8Array[]=Array.from({length:4},()=>new Uint8Array(vlcN)),bits:Uint32Array[]=Array.from({length:4},()=>new Uint32Array(vlcN));
 for(let i=0;i<4;i++)for(let j=0;j<vlcN;j++){const d=Math.min(j,vlcN-j);stats[i]![j]=Math.trunc(100000000/(d*d+1));}
 const storeHuffmanTables=(out:number[])=>{for(let i=0;i<tableCount;i++){len[i]=huffGenLenTable(stats[i]!,vlcN);bits[i]=generateBitsTable(len[i]!,vlcN);storeTable(len[i]!,vlcN,out);}};
 storeHuffmanTables(extradata);
 for(let i=0;i<4;i++){const pels=Math.trunc(width*height/(i?40:10));for(let j=0;j<vlcN;j++){const d=Math.min(j,vlcN-j);stats[i]![j]=context?Math.trunc(pels/(d*d+1)):0;}}
 const temp=[new Uint8Array(4*width+16),new Uint8Array(4*width+16),new Uint8Array(4*width+16)] as const;
 const extradataBytes=Uint8Array.from(extradata);
 const layout=pixelLayout(format.pixelFormat,width,height);

 function encode(frame:VideoFrameData):Uint8Array{
  signal?.throwIfAborted();
  if(!frame||frame.width!==width||frame.height!==height||frame.pixelFormat!==format.pixelFormat)throw new HuffyuvError('invalid-arguments','HuffYUV frame does not match the encoder parameters');
  const planes=frame.planes,lines=frame.linesizes;
  if(!Array.isArray(planes)||!Array.isArray(lines)||planes.length!==layout.planes.length||lines.length!==layout.planes.length)throw new HuffyuvError('invalid-arguments','Invalid HuffYUV frame plane count');
  for(const [index,plane]of layout.planes.entries()){const data=planes[index],stride=lines[index]!;if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||data.length<stride*(plane.height-1)+plane.rowBytes)throw new HuffyuvError('invalid-arguments','Invalid HuffYUV frame plane stride or storage');}
  const tables:number[]=[];
  if(context){storeHuffmanTables(tables);for(let i=0;i<4;i++){const s=stats[i]!;for(let j=0;j<vlcN;j++)s[j]=Math.floor(s[j]!/2);}}
  const writer=new BitWriter(tables.length+4*width*height+4096,options.maxPacketBytes+8);writer.bytes(tables);
  const put=(plane:number,symbol:number)=>{if(context)stats[plane]![symbol]!++;writer.put(len[plane]![symbol]!,bits[plane]![symbol]!);};
  /** sub_left_prediction (8-bit): byte-wise left difference; returns the last source sample. */
  const subLeft=(dst:Uint8Array,dstAt:number,src:Uint8Array,srcAt:number,w:number,left:number)=>{for(let i=0;i<w;i++){const value=src[srcAt+i]!;dst[dstAt+i]=value-left;left=value;}return left;};
  const diffBytes=(dst:Uint8Array,dstAt:number,src1:Uint8Array,at1:number,src2:Uint8Array,at2:number,w:number)=>{for(let i=0;i<w;i++)dst[dstAt+i]=src1[at1+i]!-src2[at2+i]!;};
  /** sub_median_pred_c: src1 is the row above, src2 the current row. */
  const subMedian=(dst:Uint8Array,src:Uint8Array,at1:number,at2:number,w:number,state:{left:number;top:number})=>{
   let l=state.left&255,lt=state.top&255;
   for(let i=0;i<w;i++){const above=src[at1+i]!,pred=median3(l,above,(l+above-lt)&255);lt=above;l=src[at2+i]!;dst[i]=l-pred;}
   state.left=l;state.top=lt;
  };
  const encode422=(offset:number,count:number)=>{const y=offset,uv=offset>>1,pairs=count>>1;for(let i=0;i<pairs;i++){put(0,temp[0][y+2*i]!);put(1,temp[1][uv+i]!);put(0,temp[0][y+2*i+1]!);put(2,temp[2][uv+i]!);}};
  const encodeGray=(count:number)=>{const pairs=count>>1;for(let i=0;i<pairs;i++){put(0,temp[0][2*i]!);put(0,temp[0][2*i+1]!);}};
  const encodePlane=(w:number,plane:number)=>{const pairs=w>>1;for(let i=0;i<pairs;i++){put(plane,temp[0][2*i]!);put(plane,temp[0][2*i+1]!);}if(w&1)put(plane,temp[0][w-1]!);};
  const encodeBgra=(count:number,components:3|4)=>{
   const t=temp[0];
   for(let i=0;i<count;i++){
    const g=t[components===3?3*i+1:4*i+1]!,b=(t[components===3?3*i+2:4*i]!-g)&255,r=(t[components===3?3*i:4*i+2]!-g)&255;
    put(1,g);put(0,b);put(2,r);if(components===4)put(2,t[4*i+3]!);
   }
  };
  const fieldStride=(plane:number)=>(interlaced?2:1)*lines[plane]!;
  if(legacyYuv){
   const [Y,U,V]=[planes[0]!,planes[1]!,planes[2]!],ls=[lines[0]!,lines[1]!,lines[2]!],width2=width>>1,ys=fieldStride(0),us=fieldStride(1),vs=fieldStride(2),twelve=format.bitstreamBpp===12;
   writer.put(8,V[0]!);writer.put(8,Y[1]!);writer.put(8,U[0]!);writer.put(8,Y[0]!);
   let lefty=subLeft(temp[0],0,Y,0,width,0),leftu=subLeft(temp[1],0,U,0,width2,0),leftv=subLeft(temp[2],0,V,0,width2,0);
   encode422(2,width-2);
   if(predictor===HUFFYUV_MEDIAN){
    let y=1,cy=1;
    if(interlaced){lefty=subLeft(temp[0],0,Y,ls[0]!,width,lefty);leftu=subLeft(temp[1],0,U,ls[1]!,width2,leftu);leftv=subLeft(temp[2],0,V,ls[2]!,width2,leftv);encode422(0,width);y++;cy++;}
    lefty=subLeft(temp[0],0,Y,ys,4,lefty);leftu=subLeft(temp[1],0,U,us,2,leftu);leftv=subLeft(temp[2],0,V,vs,2,leftv);
    encode422(0,4);
    const sy={left:lefty,top:Y[3]!},su={left:leftu,top:U[1]!},sv={left:leftv,top:V[1]!};
    subMedian(temp[0],Y,4,ys+4,width-4,sy);subMedian(temp[1],U,2,us+2,width2-2,su);subMedian(temp[2],V,2,vs+2,width2-2,sv);
    encode422(0,width-4);
    y++;cy++;
    for(;y<height;y++,cy++){
     if((y&15)===0)signal?.throwIfAborted();
     if(twelve){
      while(2*cy>y){const row=ls[0]!*y;subMedian(temp[0],Y,row-ys,row,width,sy);encodeGray(width);y++;}
      if(y>=height)break;
     }
     const yr=ls[0]!*y,ur=ls[1]!*cy,vr=ls[2]!*cy;
     subMedian(temp[0],Y,yr-ys,yr,width,sy);subMedian(temp[1],U,ur-us,ur,width2,su);subMedian(temp[2],V,vr-vs,vr,width2,sv);
     encode422(0,width);
    }
   }else{
    for(let y=1,cy=1;y<height;y++,cy++){
     if((y&15)===0)signal?.throwIfAborted();
     if(twelve){
      const row=ls[0]!*y;
      if(predictor===HUFFYUV_PLANE&&(interlaced?1:0)<y){diffBytes(temp[1],0,Y,row,Y,row-ys,width);lefty=subLeft(temp[0],0,temp[1],0,width,lefty);}
      else lefty=subLeft(temp[0],0,Y,row,width,lefty);
      encodeGray(width);
      y++;if(y>=height)break;
     }
     const yr=ls[0]!*y,ur=ls[1]!*cy,vr=ls[2]!*cy;
     if(predictor===HUFFYUV_PLANE&&(interlaced?1:0)<cy){
      diffBytes(temp[1],0,Y,yr,Y,yr-ys,width);diffBytes(temp[2],0,U,ur,U,ur-us,width2);diffBytes(temp[2],width2,V,vr,V,vr-vs,width2);
      lefty=subLeft(temp[0],0,temp[1],0,width,lefty);leftu=subLeft(temp[1],0,temp[2],0,width2,leftu);leftv=subLeft(temp[2],0,temp[2],width2,width2,leftv);
     }else{lefty=subLeft(temp[0],0,Y,yr,width,lefty);leftu=subLeft(temp[1],0,U,ur,width2,leftu);leftv=subLeft(temp[2],0,V,vr,width2,leftv);}
     encode422(0,width);
    }
   }
  }else if(format.version===2){
   // Packed RGB is coded bottom-up with a negative stride.
   const components=format.bitstreamBpp===32?4:3,data=planes[0]!,stride=lines[0]!,last=(height-1)*stride,rowBytes=width*components;
   const left=[0,0,0,0];
   /** sub_left_prediction_bgr32/rgb24: per-component left differences; keeps the last source pixel. */
   const subLeftPacked=(src:Uint8Array,at:number,w:number)=>{
    const t=temp[0];for(let i=0;i<w*components;i++){const c=i%components,value=src[at+i]!;t[i]=value-left[c]!;left[c]=value;}
   };
   if(components===4){writer.put(8,data[last+3]!);writer.put(8,data[last+2]!);writer.put(8,data[last+1]!);writer.put(8,data[last]!);for(let c=0;c<4;c++)left[c]=data[last+c]!;}
   else{writer.put(8,data[last]!);writer.put(8,data[last+1]!);writer.put(8,data[last+2]!);writer.put(8,0);for(let c=0;c<3;c++)left[c]=data[last+c]!;}
   subLeftPacked(data,last+components,width-1);
   encodeBgra(width-1,components);
   const field=(interlaced?2:1)*stride;
   for(let y=1;y<height;y++){
    if((y&15)===0)signal?.throwIfAborted();
    const row=last-y*stride;
    if(predictor===HUFFYUV_PLANE&&(interlaced?1:0)<y){diffBytes(temp[1],0,data,row,data,row+field,rowBytes);subLeftPacked(temp[1],0,width);}
    else subLeftPacked(data,row,width);
    encodeBgra(width,components);
   }
  }else{
   const count=1+2*(format.chroma?1:0)+(format.alpha?1:0);
   for(let plane=0;plane<count;plane++){
    let w=width,h=height;
    if(format.chroma&&(plane===1||plane===2)){w>>=format.chromaHShift;h>>=format.chromaVShift;}
    const data=planes[plane]!,stride=lines[plane]!,field=fieldStride(plane);
    let left=subLeft(temp[0],0,data,0,w,0);
    encodePlane(w,plane);
    if(predictor===HUFFYUV_MEDIAN){
     let y=1;
     if(interlaced){left=subLeft(temp[0],0,data,stride,w,left);encodePlane(w,plane);y++;}
     const state={left,top:data[0]!};
     for(;y<h;y++){if((y&15)===0)signal?.throwIfAborted();const row=stride*y;subMedian(temp[0],data,row-field,row,w,state);encodePlane(w,plane);}
    }else{
     for(let y=1;y<h;y++){
      if((y&15)===0)signal?.throwIfAborted();
      const row=stride*y;
      if(predictor===HUFFYUV_PLANE&&(interlaced?1:0)<y){diffBytes(temp[1],0,data,row,data,row-field,w);left=subLeft(temp[0],0,temp[1],0,w,left);}
      else left=subLeft(temp[0],0,data,row,w,left);
      encodePlane(w,plane);
     }
    }
   }
  }
  // size counts whole bytes of (bits+31), then truncates to 32-bit words.
  const words=Math.floor((tables.length+Math.floor((writer.bitCount(tables.length)+31)/8))/4);
  writer.put(16,0);writer.put(15,0);writer.flush();
  const size=words*4;if(size>options.maxPacketBytes)throw new HuffyuvError('resource-budget','HuffYUV encoded packet exceeds the packet budget');
  const source=writer.data,packet=new Uint8Array(size);
  for(let at=0;at<size;at+=4){packet[at]=source[at+3]!;packet[at+1]=source[at+2]!;packet[at+2]=source[at+1]!;packet[at+3]=source[at]!;}
  return packet;
 }
 return {codec,format,extradata:extradataBytes,bitsPerCodedSample:format.bitstreamBpp,encode};
}
