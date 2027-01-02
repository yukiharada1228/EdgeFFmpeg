// SPDX-License-Identifier: LGPL-2.1-or-later
// WebP lossless (VP8L) decoding adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
// libavcodec/webp.c (read_huffman_code_simple/_normal, huff_reader_build_canonical, decode_entropy_image, the
// transform parsers, decode_entropy_coded_image with its LZ77 and colour cache, the inverse predictors, the colour,
// subtract-green and colour-indexing transforms and vp8_lossless_decode_frame), over the little-endian checked
// bitstream reader of libavcodec/get_bits.h and the ff_vlc_init_from_lengths/build_table/get_vlc2 tables of
// libavcodec/vlc.c (8-bit first level, VLC_INIT_OUTPUT_LE, two levels). Copyright (c) 2013 Justin Ruggles; see
// ../../NOTICE-WEBP-DECODER.

/** A decoding failure that Native reports as the decoder's return status (AVERROR_INVALIDDATA or AVERROR(EINVAL)). */
export class WebpDecodeError extends Error{
  constructor(message:string,readonly status:'INVALIDDATA'|'EINVAL'='INVALIDDATA'){super(message);this.name='WebpDecodeError';}
  /** The process status ffmpeg derives from the error code (AVERROR & 255). */
  get exitCode():number{return this.status==='EINVAL'?234:183;}
}
/** Input whose Native output this port does not reproduce (uninitialised memory, CLI side effects, animation). */
export class WebpUnsupportedError extends Error{constructor(message:string){super(message);this.name='WebpUnsupportedError';}}
/** Input that exceeds the caller's pixel or memory budget. */
export class WebpBudgetError extends Error{constructor(message:string){super(message);this.name='WebpBudgetError';}}

const invalid=(message:string):never=>{throw new WebpDecodeError(message);};

const NUM_CODE_LENGTH_CODES=19,HUFFMAN_CODES_PER_META_CODE=5,NUM_LITERAL_CODES=256,NUM_LENGTH_CODES=24,NUM_DISTANCE_CODES=40,NUM_SHORT_DISTANCES=120,MAX_HUFFMAN_CODE_LENGTH=15;
const ALPHABET_SIZES=[NUM_LITERAL_CODES+NUM_LENGTH_CODES,NUM_LITERAL_CODES,NUM_LITERAL_CODES,NUM_LITERAL_CODES,NUM_DISTANCE_CODES] as const;
const CODE_LENGTH_CODE_ORDER=[17,18,0,1,2,3,4,5,16,6,7,8,9,10,11,12,13,14,15] as const;
const LZ77_DISTANCE_OFFSETS=[
  0,1,1,0,1,1,-1,1,0,2,2,0,1,2,-1,2,2,1,-2,1,2,2,-2,2,0,3,3,0,1,3,-1,3,3,1,-3,1,2,3,-2,3,3,2,-3,2,0,4,4,0,
  1,4,-1,4,4,1,-4,1,3,3,-3,3,2,4,-2,4,4,2,-4,2,0,5,3,4,-3,4,4,3,-4,3,5,0,1,5,-1,5,5,1,-5,1,2,5,-2,5,5,2,-5,2,
  4,4,-4,4,3,5,-3,5,5,3,-5,3,0,6,6,0,1,6,-1,6,6,1,-6,1,2,6,-2,6,6,2,-6,2,4,5,-4,5,5,4,-5,4,3,6,-3,6,6,3,-6,3,
  0,7,7,0,1,7,-1,7,5,5,-5,5,7,1,-7,1,4,6,-4,6,6,4,-6,4,2,7,-2,7,7,2,-7,2,3,7,-3,7,7,3,-7,3,5,6,-5,6,6,5,-6,5,
  8,0,4,7,-4,7,7,4,-7,4,8,1,8,2,6,6,-6,6,8,3,5,7,-5,7,7,5,-7,5,8,4,6,7,-6,7,7,6,-7,6,8,5,7,7,-7,7,8,6,8,7,
] as const;
export const enum TransformType {PREDICTOR=0,COLOR=1,SUBTRACT_GREEN=2,COLOR_INDEXING=3}

/**
 * The checked little-endian GetBitContext (BITSTREAM_READER_LE, CONFIG_SAFE_BITSTREAM_READER): 32-bit unaligned
 * loads, the index clamped to size_in_bits + 8. Bytes past `start + size` are the ones that follow in the packet,
 * then the zero AV_INPUT_BUFFER_PADDING_SIZE bytes (reads past the array return zero).
 */
export class WebpBitReader{
  index=0;
  readonly sizeInBits:number;private readonly sizePlus8:number;
  constructor(private readonly buffer:Uint8Array,private readonly start:number,size:number){this.sizeInBits=size*8;this.sizePlus8=this.sizeInBits+8;}
  show32():number{
    const b=this.buffer,at=this.start+(this.index>>>3);
    const value=((b[at]??0)|((b[at+1]??0)<<8)|((b[at+2]??0)<<16)|((b[at+3]??0)<<24))>>>0;
    return value>>>(this.index&7);
  }
  skip(n:number):void{this.index=Math.min(this.sizePlus8,this.index+n);}
  /** get_bits(n), 0 <= n <= 25. */
  bits(n:number):number{const value=this.show32()&((1<<n)-1);this.skip(n);return value;}
  bit():number{const value=this.show32()&1;this.skip(1);return value;}
  /** get_bits_left. */
  left():number{return this.sizeInBits-this.index;}
}

/** A VLC table: entries of the 8-bit root and the subtables (sym -1 with len 0 for unused codes). */
export interface WebpVlc {readonly sym:Int32Array;readonly len:Int8Array}
interface VlcCode {bits:number;code:number;symbol:number}
const reverseBits=(value:number,width:number)=>{let out=0;for(let i=0;i<width;i++)out|=((value>>>i)&1)<<(width-1-i);return out;};

/**
 * ff_vlc_init_from_lengths(nb_bits 8, VLC_INIT_OUTPUT_LE) over lengths sorted by length (the canonical order the
 * WebP decoder builds). Codes are kept left-aligned in 16 bits, which holds the 15-bit maximum exactly.
 */
export function buildWebpVlc(lens:ArrayLike<number>,syms:ArrayLike<number>,count:number):WebpVlc{
  const codes:VlcCode[]=[];let code=0;
  for(let i=0;i<count;i++){
    const len=lens[i]!;
    if(len<=0)continue;
    codes.push({bits:len,code,symbol:syms[i]!});
    if(len>24||code&((1<<(16-len))-1))invalid(`Invalid VLC (length ${len})`);
    code+=1<<(16-len);
    if(code>65536)invalid('Overdetermined VLC tree');
  }
  const sym:number[]=[],len:number[]=[];
  const build=(tableBits:number,start:number,end:number):number=>{
    const size=1<<tableBits,index=sym.length;
    for(let i=0;i<size;i++){sym.push(0);len.push(0);}
    for(let i=start;i<end;i++){
      let n=codes[i]!.bits;const value=codes[i]!.code,symbol=codes[i]!.symbol;
      if(n<=tableBits){
        let j=reverseBits(value,16);const nb=1<<(tableBits-n),inc=1<<n;
        for(let k=0;k<nb;k++){
          const bits=len[index+j]!,old=sym[index+j]!;
          if((bits||old)&&(bits!==n||old!==symbol))invalid('incorrect codes');
          len[index+j]=n;sym[index+j]=symbol;j+=inc;
        }
      }else{
        n-=tableBits;
        const prefix=value>>>(16-tableBits);let subtableBits=n;
        codes[i]!.bits=n;codes[i]!.code=(value<<tableBits)&0xffff;
        let k=i+1;
        for(;k<end;k++){
          const m=codes[k]!.bits-tableBits;
          if(m<=0)break;
          const other=codes[k]!.code;
          if(other>>>(16-tableBits)!==prefix)break;
          codes[k]!.bits=m;codes[k]!.code=(other<<tableBits)&0xffff;
          subtableBits=Math.max(subtableBits,m);
        }
        subtableBits=Math.min(subtableBits,tableBits);
        const j=reverseBits(prefix,tableBits);
        len[index+j]=-subtableBits;
        sym[index+j]=build(subtableBits,i,k);
        i=k-1;
      }
    }
    for(let i=0;i<size;i++)if(len[index+i]===0)sym[index+i]=-1;
    return index;
  };
  build(8,0,codes.length);
  return {sym:Int32Array.from(sym),len:Int8Array.from(len)};
}
/** get_vlc2(gb, table, 8, 2) on the little-endian reader. */
export function readWebpVlc(reader:WebpBitReader,vlc:WebpVlc):number{
  let index=reader.show32()&0xff,code=vlc.sym[index]!,n=vlc.len[index]!;
  if(n<0){
    reader.skip(8);
    const bits=-n;
    index=(reader.show32()&((1<<bits)-1))+code;
    code=vlc.sym[index]!;n=vlc.len[index]!;
  }
  reader.skip(n);
  return code;
}

interface HuffReader {simple:boolean;nbSymbols:number;symbols:[number,number];vlc:WebpVlc|null}
const emptyReader=():HuffReader=>({simple:false,nbSymbols:0,symbols:[0,0],vlc:null});
function huffSymbol(reader:HuffReader,gb:WebpBitReader):number{
  if(reader.simple)return reader.nbSymbols===1?reader.symbols[0]:reader.symbols[gb.bit()]!;
  return readWebpVlc(gb,reader.vlc!);
}
function buildCanonical(reader:HuffReader,codeLengths:ArrayLike<number>,lenCounts:Uint16Array,alphabetSize:number):void{
  let nbCodes=0;
  for(let len=1;len<=MAX_HUFFMAN_CODE_LENGTH;len++){const count=lenCounts[len]!;lenCounts[len]=nbCodes;nbCodes+=count;}
  const lens=new Uint8Array(Math.max(nbCodes,1)),syms=new Uint16Array(Math.max(nbCodes,1));
  for(let sym=0;sym<alphabetSize;sym++){
    const length=codeLengths[sym]!;
    if(length){const index=lenCounts[length]!;lenCounts[length]=index+1;syms[index]=sym;lens[index]=length;}
  }
  if(nbCodes===0)invalid('No symbols');
  if(nbCodes===1){reader.nbSymbols=1;reader.simple=true;reader.symbols[0]=syms[0]!;return;}
  reader.vlc=buildWebpVlc(lens,syms,nbCodes);
  reader.simple=false;
}

interface ImageContext {
  pixels:Uint8Array;width:number;height:number;
  colorCacheBits:number;colorCache:Uint32Array|null;
  groups:HuffReader[];
  sizeReduction:number;
}
export interface WebpLosslessOptions {
  readonly maxPixels:number;readonly signal?:AbortSignal|undefined;
  /** ff_set_dimensions on the codec context: called with the header size (0x0 when it is invalid). */
  readonly setDimensions?:((width:number,height:number)=>void)|undefined;
}
/** The decoded VP8L image: ARGB bytes (A, R, G, B per pixel) in rows of 4 * width bytes. */
export interface WebpLosslessImage {readonly width:number;readonly height:number;readonly pixels:Uint8Array;readonly hasAlpha:boolean;readonly transforms:readonly TransformType[]}

/** vp8_lossless_decode_frame over one VP8L chunk (or, headerless, an ALPH chunk's VP8L data of the canvas size). */
export function decodeWebpLossless(buffer:Uint8Array,start:number,size:number,options:WebpLosslessOptions,alpha:{readonly width:number;readonly height:number}|null=null):WebpLosslessImage{
  return new LosslessDecoder(buffer,start,size,options).decode(alpha);
}

/** av_image_check_size (av_image_check_size2 with INT64_MAX max_pixels): the dimension limit of ff_set_dimensions. */
export function imageSizeValid(width:number,height:number):boolean{
  return width>0&&height>0&&(width+128)*(height+128)<Math.floor(2147483647/8);
}

class LosslessDecoder{
  private readonly gb:WebpBitReader;
  private width=0;private height=0;private reducedWidth=0;private nbHuffmanGroups=0;
  private readonly images:(ImageContext|null)[]=[null,null,null,null,null];
  /** Set when a predictor read the unwritten pixel past the packed width of the previous row. */
  private readsUninitialised=false;
  constructor(buffer:Uint8Array,start:number,size:number,private readonly options:WebpLosslessOptions){this.gb=new WebpBitReader(buffer,start,size);}

  decode(alpha:{readonly width:number;readonly height:number}|null):WebpLosslessImage{
    const gb=this.gb;let w:number,h:number,hasAlpha=false;
    if(!alpha){
      if(gb.bits(8)!==0x2f)invalid('Invalid WebP Lossless signature');
      w=gb.bits(14)+1;h=gb.bits(14)+1;
      if(!imageSizeValid(w,h)){this.options.setDimensions?.(0,0);throw new WebpDecodeError(`Invalid WebP Lossless dimensions ${w}x${h}`,'EINVAL');}
      this.options.setDimensions?.(w,h);
      hasAlpha=!!gb.bit();
      if(gb.bits(3)!==0)invalid('Invalid WebP Lossless version');
    }else{w=alpha.width;h=alpha.height;}
    if(w*h>this.options.maxPixels)throw new WebpBudgetError(`WebP lossless picture ${w}x${h} exceeds the pixel budget`);
    this.width=w;this.height=h;this.reducedWidth=w;
    const transforms:TransformType[]=[];let used=0;
    while(gb.bit()){
      const transform=gb.bits(2) as TransformType;
      if(used&(1<<transform))invalid(`Transform ${transform} used more than once`);
      used|=1<<transform;transforms.push(transform);
      if(transform===TransformType.PREDICTOR)this.parseBlockImage(2);
      else if(transform===TransformType.COLOR)this.parseBlockImage(3);
      else if(transform===TransformType.COLOR_INDEXING)this.parseColorIndexing();
    }
    const primary=this.decodeEntropyCodedImage(0,w,h);
    for(let i=transforms.length-1;i>=0;i--){
      this.options.signal?.throwIfAborted();
      const transform=transforms[i]!;
      if(transform===TransformType.PREDICTOR)this.applyPredictor(primary);
      else if(transform===TransformType.COLOR)this.applyColor(primary);
      else if(transform===TransformType.SUBTRACT_GREEN)this.applySubtractGreen(primary);
      else this.applyColorIndexing(primary);
    }
    if(this.readsUninitialised)throw new WebpUnsupportedError('WebP lossless images whose predictor transform runs on colour-index-packed pixels and reads the top-right pixel past the packed width (uninitialised frame memory in Native) are not implemented');
    return {width:w,height:h,pixels:primary.pixels,hasAlpha,transforms};
  }

  /** PARSE_BLOCK_SIZE and the predictor (role 2) or colour transform (role 3) image. */
  private parseBlockImage(role:2|3):void{
    const blockBits=this.gb.bits(3)+2,align=(value:number)=>((value+(1<<blockBits)-1)>>blockBits);
    const image=this.decodeEntropyCodedImage(role,align(this.reducedWidth),align(this.height));
    image.sizeReduction=blockBits;
  }
  private parseColorIndexing():void{
    const indexSize=this.gb.bits(8)+1;
    const widthBits=indexSize<=2?3:indexSize<=4?2:indexSize<=16?1:0;
    const image=this.decodeEntropyCodedImage(4,indexSize,1);
    image.sizeReduction=widthBits;
    if(widthBits>0)this.reducedWidth=(this.width+((1<<widthBits)-1))>>widthBits;
    // colour index values are delta-coded
    const p=image.pixels;
    for(let x=4;x<image.width*4;x++)p[x]=(p[x]!+p[x-4]!)&255;
  }
  private decodeEntropyImage():void{
    const blockBits=this.gb.bits(3)+2,align=(value:number)=>((value+(1<<blockBits)-1)>>blockBits);
    const image=this.decodeEntropyCodedImage(1,align(this.reducedWidth),align(this.height));
    image.sizeReduction=blockBits;
    let max=0;const p=image.pixels;
    for(let i=0;i<image.width*image.height;i++)max=Math.max(max,(p[i*4+1]!<<8)|p[i*4+2]!);
    this.nbHuffmanGroups=max+1;
  }

  private readHuffmanCodeSimple(reader:HuffReader):void{
    const gb=this.gb;
    reader.nbSymbols=gb.bit()+1;
    reader.symbols[0]=gb.bit()?gb.bits(8):gb.bit();
    if(reader.nbSymbols===2)reader.symbols[1]=gb.bits(8);
    reader.simple=true;
  }
  private readHuffmanCodeNormal(reader:HuffReader,alphabetSize:number):void{
    const gb=this.gb,codeLenReader=emptyReader();
    const codeLengthCodeLengths=new Uint8Array(NUM_CODE_LENGTH_CODES),lenCounts=new Uint16Array(MAX_HUFFMAN_CODE_LENGTH+1);
    const numCodes=4+gb.bits(4);
    for(let i=0;i<numCodes;i++){const len=gb.bits(3);codeLengthCodeLengths[CODE_LENGTH_CODE_ORDER[i]!]=len;lenCounts[len]!++;}
    let maxSymbol:number;
    if(gb.bit()){
      const bits=2+2*gb.bits(3);
      maxSymbol=2+gb.bits(bits);
      if(maxSymbol>alphabetSize)invalid(`max symbol ${maxSymbol} > alphabet size ${alphabetSize}`);
    }else maxSymbol=alphabetSize;
    buildCanonical(codeLenReader,codeLengthCodeLengths,lenCounts,NUM_CODE_LENGTH_CODES);
    const codeLengths=new Uint8Array(alphabetSize);
    let prevCodeLen=8,symbol=0;
    lenCounts.fill(0);
    while(symbol<alphabetSize){
      if(!maxSymbol--)break;
      const codeLen=huffSymbol(codeLenReader,gb);
      if(codeLen>=0&&codeLen<16){
        codeLengths[symbol++]=codeLen;lenCounts[codeLen]!++;
        if(codeLen)prevCodeLen=codeLen;
      }else{
        let repeat=0,length=0;
        if(codeLen===16){repeat=3+gb.bits(2);length=prevCodeLen;lenCounts[length]=lenCounts[length]!+repeat;}
        else if(codeLen===17)repeat=3+gb.bits(3);
        else if(codeLen===18)repeat=11+gb.bits(7);
        else invalid('Invalid WebP code length code');
        if(symbol+repeat>alphabetSize)invalid(`invalid symbol ${symbol} + repeat ${repeat} > alphabet size ${alphabetSize}`);
        while(repeat-->0)codeLengths[symbol++]=length;
      }
    }
    buildCanonical(reader,codeLengths,lenCounts,symbol);
  }

  private huffmanGroup(image:ImageContext,x:number,y:number):number{
    const entropy=this.images[1];
    if(entropy&&entropy.sizeReduction>0){
      const gx=x>>entropy.sizeReduction,gy=y>>entropy.sizeReduction,at=(gy*entropy.width+gx)*4;
      return ((entropy.pixels[at+1]!<<8)|entropy.pixels[at+2]!)*HUFFMAN_CODES_PER_META_CODE;
    }
    return 0;
  }

  /** decode_entropy_coded_image for one role (0 ARGB, 1 entropy, 2 predictor, 3 colour transform, 4 colour index). */
  private decodeEntropyCodedImage(role:number,w:number,h:number):ImageContext{
    const gb=this.gb,signal=this.options.signal;
    if(w*h>this.options.maxPixels)throw new WebpBudgetError(`WebP lossless image ${w}x${h} exceeds the pixel budget`);
    const image:ImageContext={pixels:new Uint8Array(w*h*4),width:w,height:h,colorCacheBits:0,colorCache:null,groups:[],sizeReduction:0};
    this.images[role]=image;
    if(gb.bit()){
      image.colorCacheBits=gb.bits(4);
      if(image.colorCacheBits<1||image.colorCacheBits>11)invalid(`invalid color cache bits: ${image.colorCacheBits}`);
      image.colorCache=new Uint32Array(1<<image.colorCacheBits);
    }
    let groups=1;
    if(role===0&&gb.bit()){this.decodeEntropyImage();groups=this.nbHuffmanGroups;}
    if(groups*HUFFMAN_CODES_PER_META_CODE>this.options.maxPixels)throw new WebpBudgetError(`WebP lossless image with ${groups} Huffman groups exceeds the budget`);
    for(let i=0;i<groups;i++){
      if((i&63)===0)signal?.throwIfAborted();
      for(let j=0;j<HUFFMAN_CODES_PER_META_CODE;j++){
        let alphabetSize:number=ALPHABET_SIZES[j]!;
        if(!j&&image.colorCacheBits>0)alphabetSize+=1<<image.colorCacheBits;
        const reader=emptyReader();
        if(gb.bit())this.readHuffmanCodeSimple(reader);else this.readHuffmanCodeNormal(reader,alphabetSize);
        image.groups.push(reader);
      }
    }
    const width=role===0?this.reducedWidth:w,p=image.pixels,cacheBits=image.colorCacheBits,cache=image.colorCache;
    const put=(at:number)=>{if(cacheBits){const c=((p[at]!<<24)|(p[at+1]!<<16)|(p[at+2]!<<8)|p[at+3]!)>>>0;cache![Math.imul(0x1e35a7bd,c)>>>(32-cacheBits)]=c;}};
    let x=0,y=0,steps=0;
    while(y<h){
      if((++steps&4095)===0)signal?.throwIfAborted();
      if(gb.left()<0)invalid('WebP lossless bitstream overread');
      const g=this.huffmanGroup(image,x,y),hg=image.groups;
      const v=huffSymbol(hg[g]!,gb);
      if(v<NUM_LITERAL_CODES){
        const at=(y*w+x)*4;
        p[at+2]=v;
        p[at+1]=huffSymbol(hg[g+1]!,gb);
        p[at+3]=huffSymbol(hg[g+2]!,gb);
        p[at]=huffSymbol(hg[g+3]!,gb);
        put(at);
        if(++x===width){x=0;y++;}
      }else if(v<NUM_LITERAL_CODES+NUM_LENGTH_CODES){
        let prefix=v-NUM_LITERAL_CODES,length:number,distance:number;
        if(prefix<4)length=prefix+1;
        else{const extra=(prefix-2)>>1,offset=(2+(prefix&1))<<extra;length=offset+gb.bits(extra)+1;}
        prefix=huffSymbol(hg[g+4]!,gb);
        if(prefix<0||prefix>39)invalid(`distance prefix code too large: ${prefix}`);
        if(prefix<4)distance=prefix+1;
        else{const extra=(prefix-2)>>1,offset=(2+(prefix&1))<<extra;distance=offset+gb.bits(extra)+1;}
        if(distance<=NUM_SHORT_DISTANCES){
          const xi=LZ77_DISTANCE_OFFSETS[(distance-1)*2]!,yi=LZ77_DISTANCE_OFFSETS[(distance-1)*2+1]!;
          distance=Math.max(1,xi+yi*width);
        }else distance-=NUM_SHORT_DISTANCES;
        let refX=x,refY=y;
        if(distance<=x){refX-=distance;distance=0;}
        else{refX=0;distance-=x;}
        while(distance>=width){refY--;distance-=width;}
        if(distance>0){refX=width-distance;refY--;}
        refX=Math.max(0,refX);refY=Math.max(0,refY);
        if(refY===y&&refX>=x)invalid('WebP lossless backward reference past the current pixel');
        for(let i=0;i<length;i++){
          const from=(refY*w+refX)*4,at=(y*w+x)*4;
          p[at]=p[from]!;p[at+1]=p[from+1]!;p[at+2]=p[from+2]!;p[at+3]=p[from+3]!;
          put(at);
          x++;refX++;
          if(x===width){x=0;y++;}
          if(refX===width){refX=0;refY++;}
          if(y===h||refY===h)break;
        }
      }else{
        const at=(y*w+x)*4,index=v-(NUM_LITERAL_CODES+NUM_LENGTH_CODES);
        if(!cacheBits)invalid('color cache not found');
        if(index>=1<<cacheBits)invalid('color cache index out-of-bounds');
        const c=cache![index]!;
        p[at]=c>>>24;p[at+1]=(c>>>16)&255;p[at+2]=(c>>>8)&255;p[at+3]=c&255;
        if(++x===width){x=0;y++;}
      }
    }
    return image;
  }

  private applyPredictor(image:ImageContext):void{
    const predictor=this.images[2]!,p=image.pixels,w=image.width,reduction=predictor.sizeReduction;
    const pred=new Uint8Array(4);
    for(let y=0;y<image.height;y++){
      for(let x=0;x<this.reducedWidth;x++){
        let m=predictor.pixels[((y>>reduction)*predictor.width+(x>>reduction))*4+2]!;
        if(x===0)m=y===0?0:2;
        else if(y===0)m=1;
        if(m>13)invalid(`invalid predictor mode: ${m}`);
        const dec=(y*w+x)*4,l=dec-4,t=dec-w*4,tl=t-4;
        let tr:number;
        if(x===w-1)tr=y*w*4;
        else{
          tr=t+4;
          // The pixel past the packed width of the previous row is never written in Native's frame buffer.
          if(x+1>=this.reducedWidth&&y>0&&(m===3||m===5||m===9||m===10))this.readsUninitialised=true;
        }
        inversePredict(m,pred,p,l,tl,t,tr);
        p[dec]=(p[dec]!+pred[0]!)&255;p[dec+1]=(p[dec+1]!+pred[1]!)&255;p[dec+2]=(p[dec+2]!+pred[2]!)&255;p[dec+3]=(p[dec+3]!+pred[3]!)&255;
      }
    }
  }
  private applyColor(image:ImageContext):void{
    const transform=this.images[3]!,p=image.pixels,w=image.width,reduction=transform.sizeReduction,c=transform.pixels;
    for(let y=0;y<image.height;y++)for(let x=0;x<this.reducedWidth;x++){
      const cp=((y>>reduction)*transform.width+(x>>reduction))*4,at=(y*w+x)*4;
      p[at+1]=(p[at+1]!+colorDelta(c[cp+3]!,p[at+2]!))&255;
      p[at+3]=(p[at+3]!+colorDelta(c[cp+2]!,p[at+2]!)+colorDelta(c[cp+1]!,p[at+1]!))&255;
    }
  }
  private applySubtractGreen(image:ImageContext):void{
    const p=image.pixels,w=image.width;
    for(let y=0;y<image.height;y++)for(let x=0;x<this.reducedWidth;x++){const at=(y*w+x)*4;p[at+1]=(p[at+1]!+p[at+2]!)&255;p[at+3]=(p[at+3]!+p[at+2]!)&255;}
  }
  private applyColorIndexing(image:ImageContext):void{
    const palette=this.images[4]!,p=image.pixels,w=image.width;
    if(palette.sizeReduction>0){
      // undo pixel packing: the green byte of each packed pixel holds 1 << size_reduction indices, lowest bits first
      const pixelBits=8>>palette.sizeReduction,per=1<<palette.sizeReduction,mask=(1<<pixelBits)-1,line=new Uint8Array(w*4);
      for(let y=0;y<image.height;y++){
        const row=y*w*4;line.set(p.subarray(row,row+w*4));
        for(let x=0;x<w;x++){
          const packed=line[((x/per)|0)*4+2]!,shift=(x%per)*pixelBits;
          p[row+x*4+2]=(packed>>shift)&mask;
        }
      }
      this.reducedWidth=this.width;
    }
    const entries=palette.width,c=palette.pixels;
    for(let i=0;i<w*image.height;i++){
      const at=i*4,index=p[at+2]!;
      if(index>=entries){p[at]=0;p[at+1]=0;p[at+2]=0;p[at+3]=0;}
      else{p[at]=c[index*4]!;p[at+1]=c[index*4+1]!;p[at+2]=c[index*4+2]!;p[at+3]=c[index*4+3]!;}
    }
  }
}

/** color_transform_delta: (int8)pred * (int8)color >> 5, truncated to uint8 by the caller's addition. */
const colorDelta=(pred:number,color:number)=>(((pred<<24)>>24)*((color<<24)>>24))>>5;
const clip8=(value:number)=>value<0?0:value>255?255:value;

/** The inverse_predict table (modes 0..13) into `out`, over byte offsets of the left, top-left, top and top-right pixels. */
export function inversePredict(m:number,out:Uint8Array,p:Uint8Array,l:number,tl:number,t:number,tr:number):void{
  for(let c=0;c<4;c++){
    const L=p[l+c]!,TL=p[tl+c]!,T=p[t+c]!,TR=p[tr+c]!;
    let v:number;
    switch(m){
      case 0:v=c===0?0xff:0;break;
      case 1:v=L;break;
      case 2:v=T;break;
      case 3:v=TR;break;
      case 4:v=TL;break;
      case 5:v=(T+((L+TR)>>1))>>1;break;
      case 6:v=(L+TL)>>1;break;
      case 7:v=(L+T)>>1;break;
      case 8:v=(TL+T)>>1;break;
      case 9:v=(T+TR)>>1;break;
      case 10:v=(((L+TL)>>1)+((T+TR)>>1))>>1;break;
      case 11:v=-1;break;
      case 12:v=clip8(L+T-TL);break;
      default:{const d=(L+T)>>1;v=clip8(d+Math.trunc((d-TL)/2));}
    }
    out[c]=v;
  }
  if(m===11){
    let diff=0;
    for(let c=0;c<4;c++)diff+=Math.abs(p[l+c]!-p[tl+c]!)-Math.abs(p[t+c]!-p[tl+c]!);
    const from=diff<=0?t:l;
    for(let c=0;c<4;c++)out[c]=p[from+c]!;
  }
}
