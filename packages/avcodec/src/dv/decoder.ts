// SPDX-License-Identifier: LGPL-2.1-or-later
// DV video decoder (dvvideo), adapted from FFmpeg 9.0.2 at 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavcodec/dvdec.c
// (dv_init_static's run/level VLC with the sign bit folded in, dv_init_weight_tables, dv_decode_ac with partial codes
// carried between passes, the three-pass video segment decode with its bit-buffer spill and error-concealment retry, the
// DV100 last-row field blocks and the per-format block placement, dvvideo_decode_frame's profile, aspect ratio and field
// order) over ./profile.ts and ./idct.ts. Decoding is deterministic per video segment, so the slice and frame threads of
// the reference do not change the pictures. lowres is not ported. See ../../NOTICE-DV.
import {zigzagDirect} from '../mjpeg-tables.js';
import {DV_IWEIGHT_1080_C,DV_IWEIGHT_1080_Y,DV_IWEIGHT_248,DV_IWEIGHT_720_C,DV_IWEIGHT_720_Y,DV_IWEIGHT_88,DV_QUANT_OFFSET,DV_QUANT_SHIFTS,DV_VLC_LEN,DV_VLC_LEVEL,DV_VLC_RUN,DV_ZIGZAG248_DIRECT,DV100_QSTEP,NB_DV_VLC} from './tables.js';
import {DV_VIDEO_CONTROL,dvFrameProfile,dvMbXY,dvProfileIsHd,dvWorkChunks,dvWorkPoolSize} from './profile.js';
import type {DvPixelFormat,DvProfile,DvRational,DvWorkChunk} from './profile.js';
import {dvIdctPermutation,dvIdctPut,simpleIdct248Put} from './idct.js';
import type {DvIdct} from './idct.js';

/** A packet the decoder rejects the way dvvideo_decode_frame does (Native logs it and drops the packet). */
export class DvDecodeError extends Error {constructor(message:string){super(message);this.name='DvDecodeError';}}

export interface DvDecoderOptions {
 /** The IDCT idctdsp installs: 'neon' for -idct auto on darwin-arm64, 'c' for -idct simple or -cpuflags 0. */
 readonly idct:DvIdct;
 /** Largest picture (luma samples) a frame may allocate. */
 readonly maxPixels?:number;
}
export interface DvDecodedFrame {
 readonly profile:DvProfile;
 readonly width:number;
 readonly height:number;
 readonly pixelFormat:DvPixelFormat;
 /** Y, U, V planes without padding (linesize = plane width). */
 readonly planes:readonly [Uint8Array,Uint8Array,Uint8Array];
 /** avctx->sample_aspect_ratio after the packet (unchanged when the VAUX source control pack is absent). */
 readonly sampleAspectRatio:DvRational|null;
 /** AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST (null when the pack is absent). */
 readonly interlaced:boolean|null;
 readonly topFieldFirst:boolean|null;
 /** Video segments whose bitstream errors were concealed ("Concealing bitstream errors"). */
 readonly concealedSegments:number;
 /** Blocks logged with "AC EOB marker is absent". */
 readonly missingEob:number;
}

const TEX_VLC_BITS=16;
/** dvdec.c TEX_VLC_BITS: the first-level table width of Native's two-level dv_rl_vlc. */
const NATIVE_TEX_VLC_BITS=10;
interface Vlc {readonly len:Uint8Array;readonly run:Uint8Array;readonly level:Int16Array}
let vlcTable:Vlc|null=null;
/**
 * dv_init_static: each (run, level) with a nonzero level becomes two codes one bit longer (+level, -level), the codes are
 * assigned in table order as ff_vlc_init_from_lengths does, and the stored run is run + 1. Indexed by the next 16 bits
 * (the longest code); the code is complete, so every index decodes.
 *
 * `len` is the number of bits dv_decode_ac consumes, not always the code length: Native's table has TEX_VLC_BITS = 10
 * first-level bits and, for a second-level entry, uses vlc_len = TEX_VLC_BITS - len8, i.e. the longest code under that
 * 10-bit prefix. The only prefix whose codes differ in length is 1111111000: the 15-bit level-0 escape
 * (111111100000000, run 0) shares it with the 16-bit signed escapes, so it consumes 16 bits (also in the partial check).
 */
export function dvRunLevelVlc():Vlc{
 if(vlcTable)return vlcTable;
 const size=1<<TEX_VLC_BITS,len=new Uint8Array(size),run=new Uint8Array(size),level=new Int16Array(size);
 const entries:[number,number,number][]=[];
 for(let i=0;i<NB_DV_VLC;i++){
  const l=DV_VLC_LEN[i]!,r=DV_VLC_RUN[i]!,v=DV_VLC_LEVEL[i]!;
  if(v){entries.push([l+1,r,v],[l+1,r,-v]);}
  else entries.push([l,r,v]);
 }
 let code=0;
 for(const [l,r,v] of entries){
  const first=code/2**(32-TEX_VLC_BITS),count=2**(TEX_VLC_BITS-l);
  for(let k=0;k<count;k++){len[first+k]=l;run[first+k]=r+1;level[first+k]=v;}
  code+=2**(32-l);
 }
 if(code!==2**32)throw new Error('DV VLC is not complete');
 const subBits=TEX_VLC_BITS-NATIVE_TEX_VLC_BITS;
 for(let prefix=0;prefix<1<<NATIVE_TEX_VLC_BITS;prefix++){
  const from=prefix<<subBits,to=from+(1<<subBits);
  let longest=0;
  for(let i=from;i<to;i++)longest=Math.max(longest,len[i]!);
  if(longest<=NATIVE_TEX_VLC_BITS)continue;
  for(let i=from;i<to;i++)len[i]=longest;
 }
 vlcTable={len,run,level};
 return vlcTable;
}

/** The next 16 bits of `buf` from bit `pos` (MSB first), zero past the end of the array. */
function peek16(buf:Uint8Array,pos:number):number{
 const byte=pos>>3,shift=pos&7;
 const v=((buf[byte]??0)<<16)|((buf[byte+1]??0)<<8)|(buf[byte+2]??0);
 return (v>>(8-shift))&0xffff;
}
/** GetBitContext over `buf`: `index` and `size` in bits. */
class BitReader {
 index=0;
 constructor(readonly buf:Uint8Array,readonly size:number){}
 get left(){return this.size-this.index;}
 bits(n:number):number{let value=0;for(let i=0;i<n;i++){const pos=this.index++;value=(value<<1)|(((this.buf[pos>>3]??0)>>(7-(pos&7)))&1);}return value>>>0;}
}
/** PutBitContext over a zero-filled buffer of `capacity` bytes. */
class BitWriter {
 readonly buf:Uint8Array;count=0;
 constructor(readonly capacity:number){this.buf=new Uint8Array(capacity+8);}
 put(n:number,value:number):void{
  if(this.count+n>this.capacity*8)throw new DvDecodeError('put_bits buffer too small');
  for(let i=n-1;i>=0;i--){if((value>>>i)&1){const pos=this.count;this.buf[pos>>3]=this.buf[pos>>3]!|(0x80>>(pos&7));}this.count++;}
 }
}
/** BlockInfo. */
interface BlockInfo {factorTable:Uint32Array;factorOffset:number;scanTable:Uint8Array|readonly number[];pos:number;idct248:boolean;partialBitCount:number;partialBitBuffer:number}

/** bit_copy: the reader's remaining bits appended to the writer. */
function bitCopy(pb:BitWriter,gb:BitReader):void{
 let left=gb.left;
 while(left>=25){pb.put(25,gb.bits(25));left-=25;}
 if(left>0)pb.put(left,gb.bits(left));
}

/**
 * dv_decode_ac: AC coefficients until the reader's end; a code cut by the end is kept as partial bits and prefixed to the
 * next reader the block continues in.
 */
function decodeAc(gb:BitReader,mb:BlockInfo,block:Int16Array,vlc:Vlc):void{
 const last=gb.size,scan=mb.scanTable,factors=mb.factorTable,factorOffset=mb.factorOffset;
 let pos=mb.pos;
 const partial=mb.partialBitCount,partialBits=mb.partialBitBuffer;
 mb.partialBitCount=0;
 // Bit positions in the reader; the carried partial bits sit just before gb.index.
 const start=gb.index;
 let index=start-partial;
 const show=(at:number)=>at>=start?peek16(gb.buf,at):((partialBits<<(16-partial))|(peek16(gb.buf,start)>>partial))&0xffff;
 for(;;){
  const bits=index>=start?peek16(gb.buf,index):show(index);
  const vlcLen=vlc.len[bits]!,run=vlc.run[bits]!,level=vlc.level[bits]!;
  if(index+vlcLen>last){
   // Fewer than 16 bits, or a codeword would have been parsed.
   const count=last-index;
   mb.partialBitCount=count;
   mb.partialBitBuffer=count?(index>=start?peek16(gb.buf,index):show(index))>>(16-count):0;
   index=last;
   break;
  }
  index+=vlcLen;
  pos+=run;
  if(pos>=64)break;
  // (level * factor_table[pos] + (1 << 13)) >> 14 in unsigned 32-bit arithmetic, stored as int16.
  const value=((Math.imul(level,factors[factorOffset+pos]!)+(1<<13))>>14);
  block[scan[pos]!]=value<<16>>16;
 }
 gb.index=index;
 mb.pos=pos;
}

/** dv_init_weight_tables: idct_factor for the profile. */
function weightTables(d:DvProfile):Uint32Array{
 const factors=new Uint32Array(2*4*16*64);
 let f1=0,f2=dvProfileIsHd(d)?4096:2816;
 if(dvProfileIsHd(d)){
  const [w1,w2]=d.height===720?[DV_IWEIGHT_720_Y,DV_IWEIGHT_720_C]:[DV_IWEIGHT_1080_Y,DV_IWEIGHT_1080_C];
  for(let c=0;c<4;c++)for(let s=0;s<16;s++)for(let i=0;i<64;i++){
   factors[f1++]=Math.imul(DV100_QSTEP[s]!<<(c+9),w1[i]!)>>>0;
   factors[f2++]=Math.imul(DV100_QSTEP[s]!<<(c+9),w2[i]!)>>>0;
  }
 }else{
  const areas=[6,21,43,64];
  for(let j=0;j<2;j++){
   const w=j?DV_IWEIGHT_248:DV_IWEIGHT_88;
   for(let s=0;s<22;s++)for(let i=0,c=0;c<4;c++)for(;i<areas[c]!;i++){
    factors[f1]=(w[i]!<<(DV_QUANT_SHIFTS[s]![c]!+1))>>>0;
    factors[f2++]=(factors[f1++]!<<1)>>>0;
   }
  }
 }
 return factors;
}

const MAX_BPM=8;
/** put_block_8x4: four rows of eight clipped samples, `stride` apart. */
function putBlock8x4(src:Uint8Array,srcOffset:number,dest:Uint8Array,at:number,stride:number):void{
 for(let i=0;i<4;i++)for(let j=0;j<8;j++)dest[at+i*stride+j]=src[srcOffset+i*8+j]!;
}

export class DvVideoDecoder {
 private readonly idct:DvIdct;
 private readonly maxPixels:number;
 private readonly zigzag88:Uint8Array;
 private readonly put88:(dest:Uint8Array,offset:number,lineSize:number,block:Int16Array)=>void;
 private sys:DvProfile|null=null;
 private chunks:readonly DvWorkChunk[]=[];
 private factors:Uint32Array=new Uint32Array(0);
 private sar:DvRational|null=null;
 constructor(options:DvDecoderOptions){
  this.idct=options.idct;
  this.maxPixels=options.maxPixels??1440*1080;
  // dv_zigzag[0] = idct_permutation[ff_zigzag_direct]; dv_zigzag[1] is ff_dv_zigzag248_direct (lowres 0).
  const permutation=dvIdctPermutation(this.idct);
  this.zigzag88=Uint8Array.from(zigzagDirect,index=>permutation[index]!);
  this.put88=dvIdctPut(this.idct);
  dvRunLevelVlc();
 }
 /** The profile of the last decoded frame. */
 get profile():DvProfile|null{return this.sys;}

 /** dvvideo_decode_frame on one packet: exactly one frame, or DvDecodeError ("could not find dv frame profile"). */
 decode(buf:Uint8Array):DvDecodedFrame{
  const sys=dvFrameProfile(this.sys,buf,buf.length);
  if(!sys||buf.length<sys.frameSize)throw new DvDecodeError('could not find dv frame profile');
  if(sys!==this.sys){
   this.chunks=dvWorkChunks(sys);
   this.factors=weightTables(sys);
   this.sys=sys;
  }
  if(sys.width*sys.height>this.maxPixels)throw new RangeError('DV picture exceeds the configured pixel budget');
  // The codec's sample aspect ratio from the VAUX source control pack.
  const vsc=80*5+48+5;
  let interlaced:boolean|null=null,topFieldFirst:boolean|null=null;
  if(buf[vsc]===DV_VIDEO_CONTROL){
   const apt=buf[4]!&0x07,is169=(buf[vsc+2]!&0x07)===0x02||(!apt&&(buf[vsc+2]!&0x07)===0x07);
   this.sar=sys.sar[is169?1:0];
   if(sys.height===720){interlaced=false;topFieldFirst=false;}
   else if(sys.height===1080){interlaced=true;topFieldFirst=(buf[vsc+3]!&0x40)===0x40;}
   else{interlaced=(buf[vsc+3]!&0x10)===0x10;topFieldFirst=!(buf[vsc+3]!&0x40);}
  }
  const cw=sys.pixelFormat==='yuv411p'?sys.width>>2:sys.width>>1,ch=sys.pixelFormat==='yuv420p'?sys.height>>1:sys.height;
  const planes:[Uint8Array,Uint8Array,Uint8Array]=[new Uint8Array(sys.width*sys.height),new Uint8Array(cw*ch),new Uint8Array(cw*ch)];
  const linesize=[sys.width,cw,cw];
  const state={concealed:0,missingEob:0};
  const count=dvWorkPoolSize(sys);
  for(let i=0;i<count;i++)this.segment(sys,buf,this.chunks[i]!,planes,linesize,state);
  return Object.freeze({profile:sys,width:sys.width,height:sys.height,pixelFormat:sys.pixelFormat,planes,sampleAspectRatio:this.sar,interlaced,topFieldFirst,concealedSegments:state.concealed,missingEob:state.missingEob});
 }

 /** dv_decode_video_segment (log2_blocksize 3). */
 private segment(sys:DvProfile,buf:Uint8Array,chunk:DvWorkChunk,planes:readonly Uint8Array[],linesize:readonly number[],state:{concealed:number;missingEob:number}):void{
  const vlc=vlcTable!,bpm=sys.bpm,hd=dvProfileIsHd(sys);
  const sblock=new Int16Array(5*MAX_BPM*64);
  const mbData:BlockInfo[]=Array.from({length:5*MAX_BPM},()=>({factorTable:this.factors,factorOffset:0,scanTable:this.zigzag88,pos:0,idct248:false,partialBitCount:0,partialBitBuffer:0}));
  const isFieldMode=[0,0,0,0,0];
  let vsDamaged=false,retried=false,sta=0;
  const mbDamaged=[0,0,0,0,0];
  const blockAt=(n:number)=>sblock.subarray(n*64,n*64+64);
  for(;;){
   sblock.fill(0);
   // Pass 1: DC and AC coefficients of each block.
   let bufPtr=chunk.bufOffset*80;
   const vsPb=new BitWriter(5*80);
   for(let mbIndex=0;mbIndex<5;mbIndex++){
    const first=mbIndex*bpm;
    const quant=buf[bufPtr+3]!&0x0f;
    // avctx->error_concealment (FF_EC_GUESS_MVS | FF_EC_DEBLOCK by default): the STA nibbles.
    if(buf[bufPtr+3]!>>4===0x0e)vsDamaged=true;
    if(!mbIndex)sta=buf[bufPtr+3]!>>4;
    else if(sta!==buf[bufPtr+3]!>>4)vsDamaged=true;
    bufPtr+=4;
    const pb=new BitWriter(80);
    isFieldMode[mbIndex]=0;
    for(let j=0;j<bpm;j++){
     const mb=mbData[first+j]!,block=blockAt(first+j),lastIndex=sys.blockSizes[j]!;
     const gb=new BitReader(buf.subarray(bufPtr),lastIndex);
     const dc=(gb.bits(9)<<23)>>23,dctMode=gb.bits(1),class1=gb.bits(2);
     if(hd){
      mb.idct248=false;
      mb.scanTable=this.zigzag88;
      mb.factorOffset=(j>=4?1:0)*4*16*64+class1*16*64+quant*64;
      if(!j&&dctMode)isFieldMode[mbIndex]=1;
     }else{
      mb.idct248=dctMode===1;
      mb.scanTable=dctMode?DV_ZIGZAG248_DIRECT:this.zigzag88;
      mb.factorOffset=(class1===3?1:0)*2*22*64+dctMode*22*64+(quant+DV_QUANT_OFFSET[class1]!)*64;
     }
     mb.factorTable=this.factors;
     // Unsigned, since 128 is not added in the standard IDCT.
     block[0]=dc*4+1024;
     bufPtr+=lastIndex>>3;
     mb.pos=0;mb.partialBitCount=0;
     decodeAc(gb,mb,block,vlc);
     // The remaining bits go to the macroblock buffer only if the block is finished.
     if(mb.pos>=64)bitCopy(pb,gb);
     if(mb.pos>=64&&mb.pos<127){vsDamaged=true;mbDamaged[mbIndex]=1;}
    }
    if(mbDamaged[mbIndex]!>0)continue;
    // Pass 2: the macroblock's spilled bits.
    const gb=new BitReader(pb.buf,pb.count);
    let j=0;
    for(;j<bpm;j++){
     const mb=mbData[first+j]!;
     if(mb.pos<64&&gb.left>0){
      decodeAc(gb,mb,blockAt(first+j),vlc);
      // Still not finished: no need to parse the other blocks.
      if(mb.pos<64)break;
      if(mb.pos<127){vsDamaged=true;mbDamaged[mbIndex]=1;}
     }
    }
    // Every block finished: the extra bits are used at the video segment level.
    if(j>=bpm)bitCopy(vsPb,gb);
   }
   // Pass 3: the whole video segment.
   const gb=new BitReader(vsPb.buf,vsPb.count);
   for(let n=0;n<5*bpm;n++){
    const mb=mbData[n]!;
    if(mb.pos<64&&gb.left>0&&!vsDamaged)decodeAc(gb,mb,blockAt(n),vlc);
    if(mb.pos>=64&&mb.pos<127){state.missingEob++;vsDamaged=true;}
   }
   if(vsDamaged&&!retried){state.concealed++;retried=true;continue;}
   break;
  }
  // IDCT and block placement.
  const [y,u,v]=planes as [Uint8Array,Uint8Array,Uint8Array],l0=linesize[0]!;
  let n=0;
  const put=(dest:Uint8Array,at:number,lineSize:number)=>{const mb=mbData[n]!,block=blockAt(n);n++;if(mb.idct248)simpleIdct248Put(dest,at,lineSize,block);else this.put88(dest,at,lineSize,block);};
  const temp=new Uint8Array(64);
  const putTemp=()=>{this.put88(temp,0,8,blockAt(n));n++;};
  for(let mbIndex=0;mbIndex<5;mbIndex++){
   n=mbIndex*bpm;
   const [mbX,mbY]=dvMbXY(sys,buf,chunk,mbIndex);
   const field=isFieldMode[mbIndex]!;
   let yStride:number;
   if(sys.pixelFormat==='yuv420p'||sys.pixelFormat==='yuv411p'&&mbX>=704/8||sys.height>=720&&mbY!==134)yStride=l0<<((field?0:1)*3);
   else yStride=2<<3;
   const yPtr=(mbY*l0+mbX)<<3;
   if(mbY===134&&field){
    // dv100_idct_put_last_row_field_luma: idsp.idct in place, then put_block_8x4 (the clipped put of the same IDCT).
    const at=[[yPtr,yPtr+16],[yPtr+8,yPtr+24],[yPtr+l0,yPtr+16+l0],[yPtr+8+l0,yPtr+24+l0]];
    for(let b=0;b<4;b++){putTemp();putBlock8x4(temp,0,y,at[b]![0]!,l0<<1);putBlock8x4(temp,32,y,at[b]![1]!,l0<<1);}
   }else{
    const ls=l0<<field;
    put(y,yPtr,ls);
    if(sys.videoStype===4){
     // SD 4:2:2: blocks 0 and 2.
     n=mbIndex*bpm+2;put(y,yPtr+8,ls);
    }else{
     put(y,yPtr+8,ls);
     put(y,yPtr+yStride,ls);
     put(y,yPtr+8+yStride,ls);
    }
   }
   n=mbIndex*bpm+4;
   // Chrominance: V (data[2]) first, then U.
   const cOffset=((mbY>>(sys.pixelFormat==='yuv420p'?1:0))*linesize[1]!+(mbX>>(sys.pixelFormat==='yuv411p'?2:1)))<<3;
   for(let j=2;j;j--){
    const plane=j===2?v:u,lc=linesize[j]!;
    let cPtr=cOffset;
    if(sys.pixelFormat==='yuv411p'&&mbX>=704/8){
     // The rightmost 4:1:1 macroblocks: an 8x8 block (either IDCT) split into two 4x8 halves stacked vertically.
     put(temp,0,8);
     for(let row=0;row<8;row++,cPtr+=lc){
      const below=cPtr+(lc<<3);
      for(let x=0;x<4;x++){plane[cPtr+x]=temp[row*8+x]!;plane[below+x]=temp[row*8+4+x]!;}
     }
    }else{
     const cStride=mbY===134?8:lc<<((field?0:1)*3);
     if(mbY===134&&field){
      // dv100_idct_put_last_row_field_chroma.
      putTemp();putBlock8x4(temp,0,plane,cPtr,lc<<1);putBlock8x4(temp,32,plane,cPtr+8,lc<<1);
      putTemp();putBlock8x4(temp,0,plane,cPtr+lc,lc<<1);putBlock8x4(temp,32,plane,cPtr+8+lc,lc<<1);
     }else{
      const ls=lc<<field;
      put(plane,cPtr,ls);
      if(bpm===8)put(plane,cPtr+cStride,ls);
     }
    }
   }
  }
 }
}
