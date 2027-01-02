// SPDX-License-Identifier: LGPL-2.1-or-later
// The ProRes decoder, adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/proresdec.c
// (decode_init, decode_frame_header, decode_picture_header, DECODE_CODEWORD, decode_dc_coeffs, decode_ac_coeffs,
// decode_slice_luma, decode_slice_chroma, decode_slice_thread, decode_picture and decode_frame) over the checked
// big-endian GetBitContext of libavcodec/get_bits.h (UPDATE_CACHE_32, SKIP_BITS/LAST_SKIP_BITS with the index clamped to
// size_in_bits_plus8, and the stale cache decode_ac_coeffs tests its end condition against), reading the packet with the
// AV_INPUT_BUFFER_PADDING_SIZE zero bytes after it. The transform is ./idct.ts. Alpha planes (yuva formats), the gray
// flag and hardware acceleration are not ported: alpha streams raise ProresDecodeError kind 'unsupported'. Damaged data
// raises kind 'packet' where Native drops the packet and kind 'slice' where Native outputs the picture with undecoded
// slices. See ../../NOTICE-PRORES-DECODER.
import {PRORES_IDCT_10,PRORES_IDCT_12,proresIdctPut} from './idct.js';
import {DC_CODEBOOK,FIRST_DC_CB,LEV_TO_CB,PRORES_INTERLACED_SCAN,PRORES_PROGRESSIVE_SCAN,RUN_TO_CB} from './tables.js';

/** Data the port does not decode like Native (see `kind`). */
export class ProresDecodeError extends Error{
  /**
   * 'packet': decode_frame fails before or instead of producing the picture (the CLI drops the packet);
   * 'slice': at least one slice fails while others decode, so Native outputs the picture with those slices partly
   * written (decode_error_flags set), or an interlaced frame carries a single field (the other field stays unwritten);
   * 'unsupported': valid data outside the ported subset (alpha planes).
   */
  constructor(message:string,readonly kind:'packet'|'slice'|'unsupported'='packet'){super(message);this.name='ProresDecodeError';}
}
class SliceError extends Error{}

export type ProresPixelFormat='yuv422p10le'|'yuv444p10le'|'yuv422p12le'|'yuv444p12le';
/** The six sample entry fourccs isom_tags.c maps to AV_CODEC_ID_PRORES. */
export const PRORES_CODEC_TAGS:readonly string[]=Object.freeze(['apch','apcn','apcs','apco','ap4h','ap4x']);
/** decode_init's profile names (AV_PROFILE_PRORES_*), by codec tag. */
export const PRORES_PROFILE_NAMES:Readonly<Record<string,string>>=Object.freeze({apco:'Proxy',apcs:'LT',apcn:'Standard',apch:'HQ',ap4h:'4444',ap4x:'XQ'});

export interface ProresDecoderOptions {
  /** The stream codec tag (the MOV sample entry fourcc): ap4h/ap4x select 12-bit decoding, any other 10-bit. */
  readonly codecTag:string;
  /** The codec parameters' dimensions before the first frame header (the sample entry's). */
  readonly width:number;readonly height:number;
  /** Upper bound on width * height. */
  readonly maxPixels:number;
}
export interface ProresFrame {
  readonly width:number;readonly height:number;readonly pixelFormat:ProresPixelFormat;
  /** frame_type: 0 progressive, 1 top field first, 2 bottom field first (3 decodes like 2). */
  readonly frameType:number;
  /** Tight Y, U, V sample planes (width or the chroma width by height). */
  readonly planes:readonly [Uint16Array,Uint16Array,Uint16Array];
  /** The frame header's colour fields (buf[14], buf[15], buf[16]); the range is always limited. */
  readonly colorPrimaries:number;readonly colorTransfer:number;readonly colorSpace:number;
}

interface Slice {data:number;mbX:number;mbY:number;mbCount:number;dataSize:number}
/** AV_INPUT_BUFFER_PADDING_SIZE. */
const PADDING=64;

/** The checked GetBitContext with an explicit 32-bit cache, over the padded packet starting at byte `start`. */
class BitReader{
  index=0;cache=0;
  readonly sizeBits:number;readonly sizePlus8:number;
  constructor(readonly data:Uint8Array,readonly start:number,sizeBytes:number){this.sizeBits=sizeBytes<<3;this.sizePlus8=this.sizeBits+8;}
  /** UPDATE_CACHE_32: AV_RB64 at index >> 3, shifted left by index & 7, top 32 bits. */
  refill():void{
    const p=this.start+(this.index>>>3),s=this.index&7,d=this.data;
    const word=((d[p]??0)<<24|(d[p+1]??0)<<16|(d[p+2]??0)<<8|(d[p+3]??0))>>>0;
    this.cache=s?((word<<s)|((d[p+4]??0)>>>(8-s)))>>>0:word;
  }
  /** LAST_SKIP_BITS / SKIP_COUNTER. */
  count(n:number):void{const next=this.index+n;this.index=next<this.sizePlus8?next:this.sizePlus8;}
  /** SKIP_BITS: the cache shift and the counter. */
  skip(n:number):void{this.cache=n>=32?0:(this.cache<<n)>>>0;this.count(n);}
  /**
   * DECODE_CODEWORD: refill, then the exp-Golomb (q > switch_bits), Rice or unary branch of `codebook`. `shift` is the SKIP
   * of the last read (SKIP_BITS when true, LAST_SKIP_BITS otherwise). Returns the unsigned value.
   */
  codeword(codebook:number,shift:boolean):number{
    this.refill();
    const buf=this.cache,switchBits=codebook&3,riceOrder=codebook>>5,expOrder=(codebook>>2)&7;
    const q=buf?Math.clz32(buf):31;
    if(q>switchBits){
      const bits=expOrder-switchBits+(q<<1);
      if(bits>31)throw new SliceError('codeword longer than 31 bits');
      const value=((this.cache>>>(32-bits))-(1<<expOrder)+((switchBits+1)<<riceOrder))>>>0;
      if(shift)this.skip(bits);else this.count(bits);
      return value;
    }
    if(riceOrder){
      this.skip(q+1);
      const value=((q<<riceOrder)+(this.cache>>>(32-riceOrder)))>>>0;
      if(shift)this.skip(riceOrder);else this.count(riceOrder);
      return value;
    }
    if(shift)this.skip(q+1);else this.count(q+1);
    return q;
  }
}

const av_log2=(v:number)=>31-Math.clz32(v|1);

/** decode_dc_coeffs: the first DC with FIRST_DC_CB, then the sign-switched differences with the adaptive dc_codebook. */
function decodeDcCoeffs(gb:BitReader,out:Int16Array,blocksPerSlice:number):void{
  let code=gb.codeword(FIRST_DC_CB,false)|0;
  let prevDc=((code>>1)^-(code&1))<<16>>16;
  out[0]=prevDc;
  code=5;let sign=0;
  for(let i=1,at=64;i<blocksPerSlice;i++,at+=64){
    code=gb.codeword(DC_CODEBOOK[(code>>>0)<6?code:6]!,false)|0;
    if(code)sign^=-(code&1);else sign=0;
    prevDc=(prevDc+(((((code+1)|0)>>1)^sign)-sign))<<16>>16;
    out[at]=prevDc;
  }
}

/** decode_ac_coeffs: run/level pairs with the adaptive codebooks until the bits run out or only zero bits remain. */
function decodeAcCoeffs(gb:BitReader,out:Int16Array,blocksPerSlice:number,scan:Uint8Array):void{
  const log2BlockCount=av_log2(blocksPerSlice);
  gb.refill();
  let run=4,level=2;
  const maxCoeffs=64<<log2BlockCount,blockMask=blocksPerSlice-1;
  for(let pos=blockMask;;){
    const bitsLeft=gb.sizeBits-gb.index;
    // SHOW_UBITS of the current cache, which after a level is the shifted (not refilled) cache of that codeword.
    if(bitsLeft<=0||bitsLeft<32&&!(gb.cache>>>(32-bitsLeft)))break;
    run=gb.codeword(RUN_TO_CB[run<15?run:15]!,false);
    pos=(pos+run+1)>>>0;
    if(pos>=maxCoeffs)throw new SliceError(`ac tex damaged ${pos}, ${maxCoeffs}`);
    level=gb.codeword(LEV_TO_CB[level<9?level:9]!,true);
    level=(level+1)>>>0;
    const i=pos>>>log2BlockCount;
    const sign=gb.cache>>31;
    gb.skip(1);
    out[((pos&blockMask)<<6)+scan[i]!]=((level^sign)-sign);
  }
}

/** The ProRes decoder of one stream: decode() each packet in order. */
export class ProresDecoder{
  readonly bitsPerRawSample:10|12;
  readonly profile:string|null;
  private width:number;private height:number;
  private readonly maxPixels:number;
  private pixelFormat:ProresPixelFormat|null=null;
  private frameType=0;
  private readonly qmatLuma=new Uint8Array(64);
  private readonly qmatChroma=new Uint8Array(64);
  private scan=PRORES_PROGRESSIVE_SCAN;
  private readonly blocks=new Int16Array(8*4*64);
  private readonly qmatLumaScaled=new Int16Array(64);
  private readonly qmatChromaScaled=new Int16Array(64);

  constructor(options:ProresDecoderOptions){
    if(!Number.isSafeInteger(options.maxPixels)||options.maxPixels<1)throw new RangeError('Invalid ProRes pixel budget');
    this.bitsPerRawSample=options.codecTag==='ap4h'||options.codecTag==='ap4x'?12:10;
    this.profile=PRORES_PROFILE_NAMES[options.codecTag]??null;
    this.width=options.width;this.height=options.height;this.maxPixels=options.maxPixels;
  }

  /** decode_frame for one packet: the frame header, one picture (progressive) or two field pictures, and the crop. */
  decode(packet:Uint8Array):ProresFrame{
    if(packet.length<28||packet[4]!==0x69||packet[5]!==0x63||packet[6]!==0x70||packet[7]!==0x66)throw new ProresDecodeError('invalid frame header');
    const data=new Uint8Array(packet.length+PADDING);data.set(packet);
    let buf=8,bufSize=packet.length-8;
    const header=this.decodeFrameHeader(data,buf,bufSize);
    buf+=header;bufSize-=header;
    const width=this.width,height=this.height,mbWidth=(width+15)>>4;
    const interlaced=this.frameType!==0;
    const mbHeight=interlaced?(height+31)>>5:(height+15)>>4;
    const is444=this.pixelFormat==='yuv444p10le'||this.pixelFormat==='yuv444p12le';
    // The picture buffer covers every written macroblock (avcodec_align_dimensions2 pads the pool frames likewise).
    const lumaStride=mbWidth*16,chromaStride=is444?lumaStride:lumaStride>>1,rows=mbHeight*16*(interlaced?2:1);
    const planes:[Uint16Array,Uint16Array,Uint16Array]=[new Uint16Array(lumaStride*rows),new Uint16Array(chromaStride*rows),new Uint16Array(chromaStride*rows)];
    const topFieldFirst=this.frameType===1;
    let firstField=true,fields=0;
    for(;;){
      const slices=this.decodePictureHeader(data,buf,bufSize,mbWidth,mbHeight);
      const picSize=slices.picDataSize;
      let errors=0,firstError:unknown=null;
      for(const slice of slices.list){
        try{this.decodeSlice(data,slice,planes,{lumaStride,chromaStride,interlaced,is444,second:interlaced&&firstField!==topFieldFirst});}
        catch(error){if(!(error instanceof SliceError))throw error;errors++;firstError??=error;}
      }
      if(errors===slices.list.length)throw new ProresDecodeError(`error decoding picture (${(firstError as Error).message})`);
      if(errors)throw new ProresDecodeError(`${errors} of ${slices.list.length} slices are damaged (${(firstError as Error).message})`,'slice');
      fields++;
      buf+=picSize;bufSize-=picSize;
      if(interlaced&&bufSize>0&&firstField){firstField=false;continue;}
      break;
    }
    if(interlaced&&fields<2)throw new ProresDecodeError('interlaced frame with a single field picture: Native leaves the other field unwritten','slice');
    const chromaWidth=is444?width:(width+1)>>1;
    const crop=(plane:Uint16Array,stride:number,w:number)=>{const out=new Uint16Array(w*height);for(let y=0;y<height;y++)out.set(plane.subarray(y*stride,y*stride+w),y*w);return out;};
    return {width,height,pixelFormat:this.pixelFormat!,frameType:this.frameType,
      planes:[crop(planes[0],lumaStride,width),crop(planes[1],chromaStride,chromaWidth),crop(planes[2],chromaStride,chromaWidth)],
      colorPrimaries:data[8+14]!,colorTransfer:data[8+15]!,colorSpace:data[8+16]!};
  }

  /** decode_frame_header; returns hdr_size. */
  private decodeFrameHeader(data:Uint8Array,at:number,dataSize:number):number{
    const rb16=(o:number)=>(data[at+o]!<<8)|data[at+o+1]!;
    const hdrSize=rb16(0);
    if(hdrSize>dataSize)throw new ProresDecodeError('error, wrong header size');
    const version=rb16(2);
    if(version>1)throw new ProresDecodeError(`unsupported version: ${version}`);
    const width=rb16(8),height=rb16(10);
    if(width!==this.width||height!==this.height){
      // ff_set_dimensions: av_image_check_size2 refuses empty pictures.
      if(!width||!height)throw new ProresDecodeError(`invalid picture dimensions ${width}x${height}`);
      if(width*height>this.maxPixels)throw new RangeError('ProRes picture exceeds the pixel budget');
      this.width=width;this.height=height;
    }
    if(width*height>this.maxPixels)throw new RangeError('ProRes picture exceeds the pixel budget');
    this.frameType=(data[at+12]!>>2)&3;
    const alphaInfo=data[at+17]!&0xf;
    if(alphaInfo>2)throw new ProresDecodeError(`Invalid alpha mode ${alphaInfo}`);
    this.scan=this.frameType===0?PRORES_PROGRESSIVE_SCAN:PRORES_INTERLACED_SCAN;
    const chroma444=(data[at+12]!&0xc0)===0xc0;
    if(alphaInfo)throw new ProresDecodeError(`ProRes alpha planes (alpha_info ${alphaInfo}, yuva${chroma444?'444':'422'}p${this.bitsPerRawSample}) are not implemented`,'unsupported');
    this.pixelFormat=this.bitsPerRawSample===10?(chroma444?'yuv444p10le':'yuv422p10le'):(chroma444?'yuv444p12le':'yuv422p12le');
    const flags=data[at+19]!;
    let ptr=at+20;
    if(flags&2){
      if(at+dataSize-ptr<64)throw new ProresDecodeError('Header truncated');
      this.qmatLuma.set(data.subarray(ptr,ptr+64));
      ptr+=64;
    }else this.qmatLuma.fill(4);
    if(flags&1){
      if(at+dataSize-ptr<64)throw new ProresDecodeError('Header truncated');
      this.qmatChroma.set(data.subarray(ptr,ptr+64));
    }else this.qmatChroma.set(this.qmatLuma);
    return hdrSize;
  }

  /** decode_picture_header: the slice layout and the slice index; returns the slices and pic_data_size. */
  private decodePictureHeader(data:Uint8Array,at:number,bufSize:number,mbWidth:number,mbHeight:number):{list:Slice[];picDataSize:number}{
    const hdrSize=data[at]!>>3;
    if(hdrSize<8||hdrSize>bufSize)throw new ProresDecodeError('error, wrong picture header size');
    const picDataSize=((data[at+1]!<<24)|(data[at+2]!<<16)|(data[at+3]!<<8)|data[at+4]!)>>>0;
    if(picDataSize>bufSize)throw new ProresDecodeError('error, wrong picture data size');
    const log2SliceMbWidth=data[at+7]!>>4,log2SliceMbHeight=data[at+7]!&0xf;
    if(log2SliceMbWidth>3||log2SliceMbHeight)throw new ProresDecodeError(`unsupported slice resolution: ${1<<log2SliceMbWidth}x${1<<log2SliceMbHeight}`);
    const sliceMbWidth=1<<log2SliceMbWidth;
    let popcount=0;for(let v=mbWidth&(sliceMbWidth-1);v;v&=v-1)popcount++;
    const sliceCount=mbHeight*((mbWidth>>log2SliceMbWidth)+popcount);
    if(!sliceCount)throw new ProresDecodeError('no slices');
    if(hdrSize+sliceCount*2>bufSize)throw new ProresDecodeError('error, wrong slice count');
    const index=at+hdrSize;
    let dataPtr=index+sliceCount*2,sliceMbCount=sliceMbWidth,mbX=0,mbY=0;
    const list:Slice[]=[];
    for(let i=0;i<sliceCount;i++){
      const start=dataPtr;
      dataPtr+=(data[index+i*2]!<<8)|data[index+i*2+1]!;
      while(mbWidth-mbX<sliceMbCount)sliceMbCount>>=1;
      const slice={data:start,mbX,mbY,mbCount:sliceMbCount,dataSize:dataPtr-start};
      if(slice.dataSize<6)throw new ProresDecodeError('error, wrong slice data size');
      list.push(slice);
      mbX+=sliceMbCount;
      if(mbX===mbWidth){sliceMbCount=sliceMbWidth;mbX=0;mbY++;}
      if(dataPtr>at+bufSize)throw new ProresDecodeError('error, slice out of bounds');
    }
    if(mbX||mbY!==mbHeight)throw new ProresDecodeError(`error wrong mb count y ${mbY} h ${mbHeight}`);
    return {list,picDataSize};
  }

  /** decode_slice_thread: the slice header, the scaled matrices and the luma and chroma planes of one slice. */
  private decodeSlice(data:Uint8Array,slice:Slice,planes:readonly [Uint16Array,Uint16Array,Uint16Array],layout:{readonly lumaStride:number;readonly chromaStride:number;readonly interlaced:boolean;readonly is444:boolean;readonly second:boolean}):void{
    let buf=slice.data;
    const hdrSize=data[buf]!>>3;
    let qscale=data[buf+1]!;qscale=qscale<1?1:qscale>224?224:qscale;
    qscale=qscale>128?(qscale-96)<<2:qscale;
    const yDataSize=(data[buf+2]!<<8)|data[buf+3]!,uDataSize=(data[buf+4]!<<8)|data[buf+5]!;
    let vDataSize=slice.dataSize-yDataSize-uDataSize-hdrSize;
    if(hdrSize>7)vDataSize=(data[buf+6]!<<8)|data[buf+7]!;
    if(vDataSize<0||hdrSize+yDataSize+uDataSize+vDataSize>slice.dataSize)throw new SliceError('invalid plane data size');
    buf+=hdrSize;
    for(let i=0;i<64;i++){this.qmatLumaScaled[i]=this.qmatLuma[i]!*qscale;this.qmatChromaScaled[i]=this.qmatChroma[i]!*qscale;}
    // Strides in samples; field pictures use every other row.
    const lumaStride=layout.interlaced?layout.lumaStride<<1:layout.lumaStride,chromaStride=layout.interlaced?layout.chromaStride<<1:layout.chromaStride;
    const mbXShift=layout.is444?4:3,log2ChromaBlocksPerMb=layout.is444?2:1;
    let destY=(slice.mbY<<4)*lumaStride+(slice.mbX<<4);
    let destC=(slice.mbY<<4)*chromaStride+(slice.mbX<<mbXShift);
    if(layout.second){destY+=layout.lumaStride;destC+=layout.chromaStride;}
    this.decodeSliceLuma(data,slice,planes[0],destY,lumaStride,buf,yDataSize);
    this.decodeSliceChroma(data,slice,planes[1],destC,chromaStride,buf+yDataSize,uDataSize,log2ChromaBlocksPerMb);
    this.decodeSliceChroma(data,slice,planes[2],destC,chromaStride,buf+yDataSize+uDataSize,vDataSize,log2ChromaBlocksPerMb);
  }

  private decodeSliceLuma(data:Uint8Array,slice:Slice,dst:Uint16Array,at:number,stride:number,buf:number,bufSize:number):void{
    const blocks=this.blocks,blocksPerSlice=slice.mbCount<<2,idct=this.bitsPerRawSample===10?PRORES_IDCT_10:PRORES_IDCT_12;
    blocks.fill(0,0,blocksPerSlice<<6);
    const gb=new BitReader(data,buf,bufSize);
    decodeDcCoeffs(gb,blocks,blocksPerSlice);
    decodeAcCoeffs(gb,blocks,blocksPerSlice,this.scan);
    let block=0;
    for(let i=0;i<slice.mbCount;i++){
      proresIdctPut(dst,at,stride,blocks,block,this.qmatLumaScaled,idct);
      proresIdctPut(dst,at+8,stride,blocks,block+64,this.qmatLumaScaled,idct);
      proresIdctPut(dst,at+8*stride,stride,blocks,block+128,this.qmatLumaScaled,idct);
      proresIdctPut(dst,at+8*stride+8,stride,blocks,block+192,this.qmatLumaScaled,idct);
      block+=4*64;at+=16;
    }
  }

  private decodeSliceChroma(data:Uint8Array,slice:Slice,dst:Uint16Array,at:number,stride:number,buf:number,bufSize:number,log2BlocksPerMb:number):void{
    const blocks=this.blocks,blocksPerSlice=slice.mbCount<<log2BlocksPerMb,idct=this.bitsPerRawSample===10?PRORES_IDCT_10:PRORES_IDCT_12;
    blocks.fill(0,0,blocksPerSlice<<6);
    // Some encodes have empty chroma scans to simulate grayscale.
    if(bufSize){
      const gb=new BitReader(data,buf,bufSize);
      decodeDcCoeffs(gb,blocks,blocksPerSlice);
      decodeAcCoeffs(gb,blocks,blocksPerSlice,this.scan);
    }
    let block=0;
    for(let i=0;i<slice.mbCount;i++)for(let j=0;j<log2BlocksPerMb;j++){
      proresIdctPut(dst,at,stride,blocks,block,this.qmatChromaScaled,idct);
      proresIdctPut(dst,at+8*stride,stride,blocks,block+64,this.qmatChromaScaled,idct);
      block+=2*64;at+=8;
    }
  }
}
