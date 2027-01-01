// MPEG audio Layer I/II/III decoding after the pinned FFmpeg 9.0.2
// libavcodec/mpegaudiodec_template.c (the mp1/mp2/mp3 decoders and their float
// instantiations). LGPL-2.1-or-later.
import {BitReader} from './bits.js';
import {decodeMpaHeader,emptyMpaHeader,MODE_EXT_I_STEREO,MODE_EXT_MS_STEREO,MPA_JSTEREO} from './header.js';
import type {MpaHeader} from './header.js';
import {bandIndexLong,bandSizeLong,bandSizeShort,csaTableFixed,csaTableFloat,huffBooks,isTableFixed,isTableFloat,lsfNsfTable,mpaHuffData,mpaPretab,quadBooks,slenTable} from './tables.js';
import {mp3DerivedTables} from './derived-tables.js';
import {decodeLayer1,decodeLayer2} from './layer12.js';
import {antialiasFloat,applyWindowFloatC,applyWindowFloatNeon,computeImdctFloat,dct32Float} from './dsp-float.js';
import {antialiasFixed,applyWindowFixed,computeImdctFixed,dct32Fixed,mull} from './dsp-fixed.js';

export class Mp3Error extends Error {}
const BACKSTEP_SIZE=512,EXTRABYTES=24,LAST_BUF_SIZE=2*BACKSTEP_SIZE+EXTRABYTES,HEADER_SIZE=4;
/** 'float' is mp1float/mp2float/mp3float (fltp); 'fixed' is mp1/mp2/mp3
 * (s16p). Every instantiation decodes all three layers. The float synthesis
 * window is the reference's NEON routine unless `scalar` (-cpuflags 0). */
export interface Mp3DecoderOptions {readonly arithmetic:'float'|'fixed';readonly scalar?:boolean}
interface Granule {
 scfsi:number;part23Length:number;bigValues:number;globalGain:number;scalefacCompress:number;blockType:number;switchPoint:number;
 tableSelect:Int32Array;subblockGain:Int32Array;scalefacScale:number;count1tableSelect:number;regionSize:Int32Array;preflag:number;
 shortStart:number;longEnd:number;scaleFactors:Uint8Array;sbHybrid:Float32Array|Int32Array;
}
export interface Mp3DecodedFrame {
 /** Planar samples: Float32Array (mp3float) or Int16Array (mp3) per channel. */
 readonly planes:readonly (Float32Array|Int16Array)[];
 readonly samples:number;readonly channels:number;readonly sampleRate:number;readonly bitRate:number;
}
const crcTable=(()=>{const table=new Uint16Array(256);for(let i=0;i<256;i++){let c=i<<8;for(let j=0;j<8;j++)c=(c<<1)^(c&0x8000?0x8005:0);table[i]=c&0xffff;}return table;})();
function crc16(crc:number,data:Uint8Array,start:number,length:number):number{for(let i=0;i<length;i++)crc=((crc<<8)^crcTable[((crc>>8)^data[start+i]!)&0xff]!)&0xffff;return crc;}
const idxtab=[3,3,2,2,1,1,1,1,0,0,0,0,0,0,0,0];

/** One MPADecodeContext: Layer I, II and III frames, float or fixed. */
export class Mp3Decoder {
 readonly float:boolean;private readonly neon:boolean;
 private readonly header:MpaHeader=emptyMpaHeader();
 private readonly lastBuf=new Uint8Array(LAST_BUF_SIZE+16);private lastBufSize=0;private extrasize=0;
 private readonly gb=new BitReader();private readonly inGb=new BitReader();private inGbSet=false;
 private readonly synthBuf:(Float32Array|Int32Array)[];private readonly synthBufOffset=[0,0];
 private readonly sbSamples:(Float32Array|Int32Array)[];private readonly mdctBuf:(Float32Array|Int32Array)[];
 private readonly granules:Granule[][];private ditherState=0;private crc=0;
 private readonly exponents=new Int16Array(576);private readonly tables=mp3DerivedTables();
 private frameBytes=new Uint8Array(0);
 constructor(options:Mp3DecoderOptions){
  if(options.arithmetic!=='float'&&options.arithmetic!=='fixed')throw new Mp3Error('Invalid MP3 decoder arithmetic');
  this.float=options.arithmetic==='float';this.neon=this.float&&!options.scalar;
  const array=(length:number)=>this.float?new Float32Array(length):new Int32Array(length);
  this.synthBuf=[array(1024),array(1024)];this.sbSamples=[array(36*32),array(36*32)];this.mdctBuf=[array(576),array(576)];
  this.granules=[0,1].map(()=>[0,1].map(()=>({scfsi:0,part23Length:0,bigValues:0,globalGain:0,scalefacCompress:0,blockType:0,switchPoint:0,tableSelect:new Int32Array(3),subblockGain:new Int32Array(3),scalefacScale:0,count1tableSelect:0,regionSize:new Int32Array(3),preflag:0,shortStart:0,longEnd:0,scaleFactors:new Uint8Array(40),sbHybrid:array(576)})));
 }
 /** mp_flush */
 flush():void{for(const b of this.synthBuf)b.fill(0);for(const b of this.mdctBuf)b.fill(0);this.lastBufSize=0;this.ditherState=0;}
 /** decode_frame for one parsed packet. Returns null when the packet is a
  * discarded ID3v1 tag. Errors native would log and conceal are refused. */
 decode(packet:Uint8Array):Mp3DecodedFrame|null{
  let start=0;
  while(start<packet.length&&!packet[start])start++;
  let bufSize=packet.length-start;
  if(bufSize<HEADER_SIZE)throw new Mp3Error('MP3 packet is smaller than a frame header');
  const header=((packet[start]!<<24)|(packet[start+1]!<<16)|(packet[start+2]!<<8)|packet[start+3]!)>>>0;
  if(header>>>8===0x544147)return null;
  const s=this.header,ret=decodeMpaHeader(s,header);
  if(ret<0)throw new Mp3Error('MP3 header missing');
  if(ret===1)throw new Mp3Error('Free-format MP3 bitrate is not supported');
  if(s.frameSize<bufSize)bufSize=s.frameSize;
  if(this.frameBytes.length<bufSize+64)this.frameBytes=new Uint8Array(bufSize+64);
  this.frameBytes.fill(0);this.frameBytes.set(packet.subarray(start,start+bufSize));
  const samples=this.decodeFrame(this.frameBytes,bufSize);
  return {planes:samples,samples:s.layer===1?384:s.layer===2||!s.lsf?1152:576,channels:s.nbChannels,sampleRate:s.sampleRate,bitRate:s.bitRate};
 }
 private handleCrc(secLen:number):void{
  const s=this.header;if(!s.errorProtection)return;
  const buf=this.gb.data,base=this.gb.offset-HEADER_SIZE,byteLen=secLen>>3,remBits=secLen&7;
  let crc=crc16(0xffff,buf,base+2,2);crc=crc16(crc,buf,base+6,byteLen);
  const word=(((buf[base+6+byteLen]??0)&(0xff00>>>remBits))*2**24+(((this.crc<<16)>>>0)>>>remBits))%4294967296;
  crc=crc16(crc,Uint8Array.of(word>>>24,(word>>>16)&0xff,(word>>>8)&0xff),0,3);
  if(crc)throw new Mp3Error('MP3 CRC mismatch; error concealment is not supported');
 }
 private decodeFrame(buf:Uint8Array,bufSize:number):(Float32Array|Int16Array)[]{
  const s=this.header;
  this.gb.init(buf,HEADER_SIZE,(bufSize-HEADER_SIZE)*8);
  if(s.errorProtection)this.crc=this.gb.getBits(16);
  if(s.layer!==3){
   const context={header:s,gb:this.gb,float:this.float,sbSamples:this.sbSamples,handleCrc:(secLen:number)=>this.handleCrc(secLen)};
   const nbFrames=s.layer===1?decodeLayer1(context):decodeLayer2(context);
   return this.synthesize(nbFrames,nbFrames*32);
  }
  const nbFrames=this.decodeLayer3();
  this.lastBufSize=0;
  if(this.inGbSet){
   this.gb.align();
   const i=(this.gb.left>>3)-this.extrasize;
   if(i>=0&&i<=BACKSTEP_SIZE){const from=this.gb.offset+(this.gb.count>>3);this.lastBuf.set(this.gb.data.subarray(from,from+i),0);this.lastBufSize=i;}
   this.gb.copyFrom(this.inGb);this.inGbSet=false;this.extrasize=0;
  }
  this.gb.align();
  let i=(this.gb.left>>3)-this.extrasize;
  // Native logs "invalid new backstep" for i < 0 and continues likewise.
  if(i<0||i>BACKSTEP_SIZE||nbFrames<0)i=Math.min(BACKSTEP_SIZE,bufSize-HEADER_SIZE);
  const from=this.gb.offset+bufSize-HEADER_SIZE-i;
  this.lastBuf.set(this.gb.data.subarray(from,from+i),this.lastBufSize);this.lastBufSize+=i;
  return this.synthesize(nbFrames,s.lsf?576:1152);
 }
 private synthesize(nbFrames:number,frameSize:number):(Float32Array|Int16Array)[]{
  const s=this.header,planes:(Float32Array|Int16Array)[]=[];
  for(let ch=0;ch<s.nbChannels;ch++){
   const out=this.float?new Float32Array(frameSize):new Int16Array(frameSize);planes.push(out);
   for(let n=0;n<nbFrames;n++)this.synthFilter(ch,n,out,32*n);
  }
  return planes;
 }
 private synthFilter(ch:number,row:number,out:Float32Array|Int16Array,outOffset:number):void{
  const offset=this.synthBufOffset[ch]!;
  if(this.float){
   const synth=this.synthBuf[ch] as Float32Array;
   dct32Float(synth,offset,this.sbSamples[ch] as Float32Array,row*32);
   (this.neon?applyWindowFloatNeon:applyWindowFloatC)(synth,offset,this.tables.synthWindowFloat,out as Float32Array,outOffset,1);
  }else{
   const synth=this.synthBuf[ch] as Int32Array;
   dct32Fixed(synth,offset,this.sbSamples[ch] as Int32Array,row*32);
   this.ditherState=applyWindowFixed(synth,offset,this.tables.synthWindowFixed,this.ditherState,out as Int16Array,outOffset,1);
  }
  this.synthBufOffset[ch]=(offset-32)&511;
 }
 private decodeLayer3():number{
  const s=this.header,gb=this.gb;
  let mainDataBegin:number,nbGranules:number;
  if(s.lsf){
   this.handleCrc(s.nbChannels===1?8*9:8*17);
   mainDataBegin=gb.getBits(8);gb.skipBits(s.nbChannels);nbGranules=1;
  }else{
   this.handleCrc(s.nbChannels===1?8*17:8*32);
   mainDataBegin=gb.getBits(9);gb.skipBits(s.nbChannels===2?3:5);nbGranules=2;
   for(let ch=0;ch<s.nbChannels;ch++){this.granules[ch]![0]!.scfsi=0;this.granules[ch]![1]!.scfsi=gb.getBits(4);}
  }
  for(let gr=0;gr<nbGranules;gr++)for(let ch=0;ch<s.nbChannels;ch++){
   const g=this.granules[ch]![gr]!;
   g.part23Length=gb.getBits(12);g.bigValues=gb.getBits(9);
   if(g.bigValues>288)throw new Mp3Error('MP3 big_values too big');
   g.globalGain=gb.getBits(8);
   if((s.modeExt&(MODE_EXT_MS_STEREO|MODE_EXT_I_STEREO))===MODE_EXT_MS_STEREO)g.globalGain-=2;
   g.scalefacCompress=gb.getBits(s.lsf?9:4);
   if(gb.getBits1()){
    g.blockType=gb.getBits(2);
    if(g.blockType===0)throw new Mp3Error('Invalid MP3 block type');
    g.switchPoint=gb.getBits1();
    for(let i=0;i<2;i++)g.tableSelect[i]=gb.getBits(5);
    for(let i=0;i<3;i++)g.subblockGain[i]=gb.getBits(3);
    if(g.blockType===2)g.regionSize[0]=s.sampleRateIndex!==8?18:36;
    else g.regionSize[0]=s.sampleRateIndex<=2?18:s.sampleRateIndex!==8?27:54;
    g.regionSize[1]=288;
   }else{
    g.blockType=0;g.switchPoint=0;
    for(let i=0;i<3;i++)g.tableSelect[i]=gb.getBits(5);
    const ra1=gb.getBits(4),ra2=gb.getBits(3);
    g.regionSize[0]=bandIndexLong[s.sampleRateIndex]![ra1+1]!;
    g.regionSize[1]=bandIndexLong[s.sampleRateIndex]![Math.min(ra1+ra2+2,22)]!;
   }
   g.regionSize[2]=288;
   for(let i=0,j=0;i<3;i++){const k=Math.min(g.regionSize[i]!,g.bigValues);g.regionSize[i]=k-j;j=k;}
   if(g.blockType===2){
    if(g.switchPoint){
     g.longEnd=s.sampleRateIndex<=2?8:6;g.shortStart=3;
    }else{g.longEnd=0;g.shortStart=0;}
   }else{g.shortStart=13;g.longEnd=22;}
   g.preflag=s.lsf?0:gb.getBits1();
   g.scalefacScale=gb.getBits1();g.count1tableSelect=gb.getBits1();
  }
  let gr=0;
  {
   const ptr=gb.offset+(gb.count>>3);
   this.extrasize=Math.min(Math.max((gb.left>>3)-this.extrasize,0),Math.max(0,LAST_BUF_SIZE-this.lastBufSize));
   this.lastBuf.set(gb.data.subarray(ptr,ptr+this.extrasize),this.lastBufSize);
   this.inGb.copyFrom(gb);this.inGbSet=true;
   gb.init(this.lastBuf,0,(this.lastBufSize+this.extrasize)*8);
   this.lastBufSize<<=3;
   for(gr=0;gr<nbGranules&&(this.lastBufSize>>3)<mainDataBegin;gr++)for(let ch=0;ch<s.nbChannels;ch++){
    const g=this.granules[ch]![gr]!;
    this.lastBufSize+=g.part23Length;g.sbHybrid.fill(0);
    this.imdct(g,ch,18*gr);
   }
   const skip=this.lastBufSize-8*mainDataBegin;
   if(skip>=gb.sizeInBits-this.extrasize*8&&this.inGbSet){
    this.inGb.skipBitsLong(skip-gb.sizeInBits+this.extrasize*8);
    gb.copyFrom(this.inGb);this.inGbSet=false;this.extrasize=0;
   }else gb.skipBitsLong(skip);
  }
  for(;gr<nbGranules;gr++){
   for(let ch=0;ch<s.nbChannels;ch++){
    const g=this.granules[ch]![gr]!,bitsPos=gb.count;
    if(!s.lsf){
     const slen1=slenTable[0]![g.scalefacCompress]!,slen2=slenTable[1]![g.scalefacCompress]!;
     if(g.blockType===2){
      const n=g.switchPoint?17:18;let j=0;
      for(let i=0;i<n;i++)g.scaleFactors[j++]=slen1?gb.getBits(slen1):0;
      if(slen2){for(let i=0;i<18;i++)g.scaleFactors[j++]=gb.getBits(slen2);for(let i=0;i<3;i++)g.scaleFactors[j++]=0;}
      else for(let i=0;i<21;i++)g.scaleFactors[j++]=0;
     }else{
      const sc=this.granules[ch]![0]!.scaleFactors;let j=0;
      for(let k=0;k<4;k++){
       const n=k===0?6:5;
       if((g.scfsi&(0x8>>k))===0){const slen=k<2?slen1:slen2;for(let i=0;i<n;i++)g.scaleFactors[j++]=slen?gb.getBits(slen):0;}
       else for(let i=0;i<n;i++){g.scaleFactors[j]=sc[j]!;j++;}
      }
      g.scaleFactors[j++]=0;
     }
    }else{
     const tindex=g.blockType===2?(g.switchPoint?2:1):0,slen=[0,0,0,0];
     let sf=g.scalefacCompress,tindex2:number;
     const expand=(value:number,n1:number,n2:number,n3:number)=>{
      const split=(n:number)=>{let dst:number;if(n===3){const m=(value*171)>>9;dst=value-3*m;value=m;}else if(n===4){dst=value&3;value>>=2;}else if(n===5){const m=(value*205)>>10;dst=value-5*m;value=m;}else if(n===6){const m=(value*171)>>10;dst=value-6*m;value=m;}else dst=0;return dst;};
      slen[3]=split(n3);slen[2]=split(n2);slen[1]=split(n1);slen[0]=value;
     };
     if((s.modeExt&MODE_EXT_I_STEREO)&&ch===1){
      sf>>=1;
      if(sf<180){expand(sf,6,6,0);tindex2=3;}else if(sf<244){expand(sf-180,4,4,0);tindex2=4;}else{expand(sf-244,3,0,0);tindex2=5;}
     }else{
      if(sf<400){expand(sf,5,4,4);tindex2=0;}else if(sf<500){expand(sf-400,5,4,0);tindex2=1;}else{expand(sf-500,3,0,0);tindex2=2;g.preflag=1;}
     }
     let j=0;
     for(let k=0;k<4;k++){const n=lsfNsfTable[tindex2]![tindex]![k]!,sl=slen[k]!;for(let i=0;i<n;i++)g.scaleFactors[j++]=sl?gb.getBits(sl):0;}
     for(;j<40;j++)g.scaleFactors[j]=0;
    }
    this.exponentsFromScaleFactors(g);
    this.huffmanDecode(g,bitsPos+g.part23Length);
   }
   if(s.mode===MPA_JSTEREO)this.computeStereo(this.granules[0]![gr]!,this.granules[1]![gr]!);
   for(let ch=0;ch<s.nbChannels;ch++){
    const g=this.granules[ch]![gr]!;
    this.reorderBlock(g);
    if(this.float)antialiasFloat(g.sbHybrid as Float32Array,g.blockType,g.switchPoint,csaTableFloat);
    else antialiasFixed(g.sbHybrid as Int32Array,g.blockType,g.switchPoint,csaTableFixed);
    this.imdct(g,ch,18*gr);
   }
  }
  if(gb.count<0)gb.skipBitsLong(-gb.count);
  return nbGranules*18;
 }
 private imdct(g:Granule,ch:number,row:number):void{
  if(this.float)computeImdctFloat(g.sbHybrid as Float32Array,g.blockType,g.switchPoint,this.sbSamples[ch] as Float32Array,row*32,this.mdctBuf[ch] as Float32Array,this.tables.mdctWinFloat);
  else computeImdctFixed(g.sbHybrid as Int32Array,g.blockType,g.switchPoint,this.sbSamples[ch] as Int32Array,row*32,this.mdctBuf[ch] as Int32Array,this.tables.mdctWinFixed);
 }
 private exponentsFromScaleFactors(g:Granule):void{
  const s=this.header,exponents=this.exponents,gain=g.globalGain-210,shift=g.scalefacScale+1;
  let bstab=bandSizeLong[s.sampleRateIndex]!,e=0;const pretab=mpaPretab[g.preflag]!;
  for(let i=0;i<g.longEnd;i++){const v0=gain-((g.scaleFactors[i]!+pretab[i]!)<<shift)+400;for(let j=bstab[i]!;j>0;j--)exponents[e++]=v0;}
  if(g.shortStart<13){
   bstab=bandSizeShort[s.sampleRateIndex]!;
   const gains=[gain-(g.subblockGain[0]!<<3),gain-(g.subblockGain[1]!<<3),gain-(g.subblockGain[2]!<<3)];
   let k=g.longEnd;
   for(let i=g.shortStart;i<13;i++){const len=bstab[i]!;for(let l=0;l<3;l++){const v0=gains[l]!-(g.scaleFactors[k++]!<<shift)+400;for(let j=len;j>0;j--)exponents[e++]=v0;}}
  }
 }
 /** switch_buffer: leave last_buf for the packet once its bits are used. */
 private switchBuffer(pos:{pos:number;end:number;end2:number}):void{
  const gb=this.gb;
  if(this.inGbSet&&pos.pos>=gb.sizeInBits-this.extrasize*8){
   gb.copyFrom(this.inGb);this.inGbSet=false;this.extrasize=0;
   gb.skipBitsLong(pos.pos-pos.end);
   pos.end2=pos.end=pos.end2+gb.count-pos.pos;
   pos.pos=gb.count;
  }
 }
 private l3Unscale(value:number,exponent:number):number{
  const t=this.tables,index=4*value+(exponent&3);
  if(index<0||index>=t.table43Value.length)throw new Mp3Error('MP3 escape value out of range');
  let e=t.table43Exp[index]!;let m=t.table43Value[index]!;
  e-=exponent>>2;
  if(e<0||e>31)return 0;
  m=Math.floor((m+Math.floor(2**e/2))/2**e);
  return m|0;
 }
 private huffmanDecode(g:Granule,endPos2:number):void{
  const gb=this.gb,sb=g.sbHybrid,exponents=this.exponents,float=this.float,t=this.tables;
  const expval=float?t.expvalFloat:t.expvalFixed;
  const state={pos:0,end:Math.min(endPos2,gb.sizeInBits-this.extrasize*8),end2:endPos2};
  let sIndex=0;
  const flip=(dst:number,value:number)=>{const bit=gb.getBits1();sb[dst]=float?(bit?-value:value):(bit?(-value|0):(value|0));};
  const escaped=(dst:number,x:number,linbits:number,exponent:number)=>{x+=gb.getBitsz(linbits);let v=this.l3Unscale(x,exponent);if(gb.getBits1())v=-v|0;sb[dst]=v;};
  for(let i=0;i<3;i++){
   let j=g.regionSize[i]!;
   if(j===0)continue;
   const k=g.tableSelect[i]!,l=mpaHuffData[k]![0],linbits=mpaHuffData[k]![1];
   if(!l){sb.fill(0,sIndex,sIndex+2*j);sIndex+=2*j;continue;}
   const book=huffBooks[l]!;
   for(;j>0;j--){
    state.pos=gb.count;
    if(state.pos>=state.end){this.switchBuffer(state);if(state.pos>=state.end)break;}
    let y=gb.readCode(book);
    if(!y){sb[sIndex]=0;sb[sIndex+1]=0;sIndex+=2;continue;}
    const exponent=exponents[sIndex]!,row=exponent*16;
    if(y&16){
     const x=y>>5;y&=0x0f;
     if(x<15)flip(sIndex,expval[row+x]!);else escaped(sIndex,x,linbits,exponent);
     if(y<15)flip(sIndex+1,expval[row+y]!);else escaped(sIndex+1,y,linbits,exponent);
    }else{
     let x=y>>5;y&=0x0f;x+=y;
     const at=sIndex+(y?1:0);
     if(x<15)flip(at,expval[row+x]!);else escaped(at,x,linbits,exponent);
     sb[sIndex+(y?0:1)]=0;
    }
    sIndex+=2;
   }
  }
  const quad=quadBooks[g.count1tableSelect]!,expTable=float?t.expvalFloat:t.expvalFixed;
  let lastPos=0;
  while(sIndex<=572){
   state.pos=gb.count;
   if(state.pos>=state.end){
    if(state.pos>state.end2&&lastPos){
     sIndex-=4;gb.skipBitsLong(lastPos-state.pos);
     break;
    }
    this.switchBuffer(state);
    if(state.pos>=state.end)break;
   }
   lastPos=state.pos;
   let code=gb.readCode(quad);
   sb[sIndex]=0;sb[sIndex+1]=0;sb[sIndex+2]=0;sb[sIndex+3]=0;
   while(code){
    const pos=sIndex+idxtab[code]!;
    code^=8>>idxtab[code]!;
    flip(pos,expTable[exponents[pos]!*16+1]!);
   }
   sIndex+=4;
  }
  const bitsLeft=state.end2-gb.count;
  sb.fill(0,sIndex,576);
  gb.skipBitsLong(bitsLeft);
  state.pos=gb.count;
  this.switchBuffer(state);
 }
 private reorderBlock(g:Granule):void{
  const s=this.header;
  if(g.blockType!==2)return;
  const sb=g.sbHybrid,tmp=this.float?new Float32Array(576):new Int32Array(576);
  let ptr=g.switchPoint?(s.sampleRateIndex!==8?36:72):0;
  for(let i=g.shortStart;i<13;i++){
   const len=bandSizeShort[s.sampleRateIndex]![i]!,ptr1=ptr;let dst=0;
   for(let j=len;j>0;j--){tmp[dst++]=sb[ptr]!;tmp[dst++]=sb[ptr+len]!;tmp[dst++]=sb[ptr+2*len]!;ptr++;}
   ptr+=2*len;
   sb.set(tmp.subarray(0,len*3),ptr1);
  }
 }
 private computeStereo(g0:Granule,g1:Granule):void{
  const s=this.header,float=this.float;
  const isqrt2=float?Math.fround(0.70710678118654752440):Math.trunc(0.70710678118654752440*(1<<23)+0.5);
  const mul=float?(a:number,b:number)=>Math.fround(b*a):(a:number,b:number)=>mull(a|0,b,23);
  const sum=float?(a:number,b:number)=>Math.fround(a+b):(a:number,b:number)=>(a+b)|0;
  const diff=float?(a:number,b:number)=>Math.fround(a-b):(a:number,b:number)=>(a-b)|0;
  const tab0=g0.sbHybrid,tab1=g1.sbHybrid;
  if(s.modeExt&MODE_EXT_I_STEREO){
   let isTab:readonly ArrayLike<number>[],sfMax:number;
   if(!s.lsf){isTab=float?isTableFloat:isTableFixed;sfMax=7;}
   else{const lsf=float?this.tables.isTableLsfFloat:this.tables.isTableLsfFixed;isTab=lsf[g1.scalefacCompress&1]!;sfMax=16;}
   let p=576;
   const nonZeroShort=[0,0,0];
   let k=(13-g1.shortStart)*3+g1.longEnd-3;
   const ms=(len:number)=>{if(s.modeExt&MODE_EXT_MS_STEREO)for(let j=0;j<len;j++){const a=tab0[p+j]!,b=tab1[p+j]!;tab0[p+j]=mul(sum(a,b),isqrt2);tab1[p+j]=mul(diff(a,b),isqrt2);}};
   const intensity=(len:number,sf:number)=>{const v1=isTab[0]![sf]!,v2=isTab[1]![sf]!;for(let j=0;j<len;j++){const a=tab0[p+j]!;tab0[p+j]=mul(a,v1);tab1[p+j]=mul(a,v2);}};
   const nonZero=(len:number)=>{for(let j=0;j<len;j++)if(tab1[p+j]!!==0)return true;return false;};
   for(let i=12;i>=g1.shortStart;i--){
    if(i!==11)k-=3;
    const len=bandSizeShort[s.sampleRateIndex]![i]!;
    for(let l=2;l>=0;l--){
     p-=len;
     let found=true;
     if(!nonZeroShort[l]){
      if(nonZero(len))nonZeroShort[l]=1;
      else{const sf=g1.scaleFactors[k+l]!;if(sf<sfMax){intensity(len,sf);found=false;}}
     }
     if(found)ms(len);
    }
   }
   let nonZeroFound=nonZeroShort[0]!|nonZeroShort[1]!|nonZeroShort[2]!;
   for(let i=g1.longEnd-1;i>=0;i--){
    const len=bandSizeLong[s.sampleRateIndex]![i]!;
    p-=len;
    let found=true;
    if(!nonZeroFound){
     if(nonZero(len))nonZeroFound=1;
     else{const sf=g1.scaleFactors[i===21?20:i]!;if(sf<sfMax){intensity(len,sf);found=false;}}
    }
    if(found)ms(len);
   }
  }else if(s.modeExt&MODE_EXT_MS_STEREO){
   for(let i=0;i<576;i++){const a=tab0[i]!,b=tab1[i]!;tab0[i]=sum(a,b);tab1[i]=diff(a,b);}
  }
 }
}
