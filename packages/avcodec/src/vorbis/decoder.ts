// SPDX-License-Identifier: LGPL-2.1-or-later
// Vorbis I decoding adapted from pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavcodec/vorbisdec.c
// (vorbis_decode_init, the identification and setup header parsers, vorbis_floor1_decode, setup_classifs,
// vorbis_residue_decode_internal, vorbis_parse_audio_packet and vorbis_decode_frame), libavcodec/vorbis.c
// (ff_vorbis_nth_root, ff_vorbis_len2vlc, ff_vorbis_ready_floor1_list, ff_vorbis_floor1_render_list), libavcodec/xiph.c
// (avpriv_split_xiph_headers) and libavcodec/vorbis_data.c (ff_vorbis_channel_layout_offsets, ff_vorbis_ch_layouts).
// The output is fltp in the reference's channel order. Floor type 0 is parsed and validated but refused: its
// synthesis calls the host libm (cos, exp, sqrt, atan), which has no bit-exact counterpart here. See ../../NOTICE-VORBIS.
import {fma32} from '@edge-ffmpeg/swresample';
import {InverseMdct,vectorFmulWindow} from '../aac/dsp.js';
import {LeBitReader,VlcInitError,getVlc,initVlc} from './bits.js';
import type {VorbisVlc} from './bits.js';
import {inverseCoupling,vectorFmul} from './dsp.js';
import {fastDivInverse,floor1InverseDbTable,vorbisWindows} from './tables.js';

/** Decoder failures: 'invalid-data' where the reference returns AVERROR_INVALIDDATA (with its log line), 'unsupported' for the unported floor 0. */
export class VorbisError extends Error {constructor(readonly code:'invalid-data'|'unsupported',message:string){super(message);}}
const invalid=(message:string):never=>{throw new VorbisError('invalid-data',message);};

/** ff_vorbis_channel_layout_offsets: output plane i carries Vorbis channel OFFSETS[channels - 1][i]. */
const OFFSETS=[[0],[0,1],[0,2,1],[0,1,2,3],[0,2,1,3,4],[0,2,1,5,3,4],[0,2,1,6,5,3,4],[0,2,1,7,5,6,3,4]] as const;
/** ff_vorbis_ch_layouts masks: mono, stereo, surround, quad, 5.0(back), 5.1(back), 6.1 (5.1 + back center), 7.1. */
export const VORBIS_CHANNEL_MASKS=[0x4n,0x3n,0x7n,0x33n,0x37n,0x3fn,0x70fn,0x63fn] as const;

const V_NB_BITS=8,V_NB_BITS2=11,V_MAX_VLCS=1<<16,V_MAX_PARTITIONS=1<<20;
/** av_log2(2 * i) for the unsigned values ilog() is applied to. */
const ilog=(i:number)=>{const value=(2*i)>>>0;return value?31-Math.clz32(value):0;};
const clipUint16=(a:number)=>{a|=0;return a&~0xffff?((~a)>>31)&0xffff:a;};
const clipUint8=(a:number)=>{a|=0;return a&~0xff?((~a)>>31)&0xff:a;};
/** FASTDIV(a, b): ((uint64_t)a * ff_inverse[b]) >> 32 for a < 2^32. */
const fastDiv=(a:number,b:number)=>{const inv=fastDivInverse[b]!,high=Math.floor(inv/65536),low=inv%65536;return Math.floor((a*high+Math.floor(a*low/65536))/65536)>>>0;};

/** vorbisfloat2float: ldexpf of the 21-bit mantissa (one rounding, as the product of a binary32 and a power of two). */
function vorbisFloat(value:number):number{
 let mant=value&0x1fffff;const exp=(value&0x7fe00000)>>>21;
 if(value&0x80000000)mant=-mant;
 return Math.fround(mant*2**(exp-20-768));
}
/** ff_vorbis_nth_root with unsigned 32-bit wraparound. */
export function nthRoot(x:number,n:number):number{
 let ret=0,j:number;
 do{++ret;j=ret;for(let i=0;i<n-1;i++)j=Math.imul(j,ret)>>>0;}while(j<=x);
 return ret-1;
}
/** ff_vorbis_len2vlc: codes from lengths; false where the reference returns an error. */
export function lengthsToCodes(bits:Uint8Array,codes:Uint32Array,num:number):boolean{
 const exitAtLevel=new Uint32Array(33);exitAtLevel[0]=404;
 let p=0;
 for(;p<num&&bits[p]===0;++p);
 if(p===num)return true;
 codes[p]=0;
 if(bits[p]!>32)return false;
 for(let i=0;i<bits[p]!;++i)exitAtLevel[i+1]=2**i;
 ++p;
 let i=p;for(;i<num&&bits[i]===0;++i);
 if(i===num)return true;
 for(;p<num;++p){
  if(bits[p]!>32)return false;
  if(bits[p]===0)continue;
  for(i=bits[p]!;i>0;--i)if(exitAtLevel[i])break;
  if(!i)return false;
  const code=exitAtLevel[i]!;exitAtLevel[i]=0;
  for(let j=i+1;j<=bits[p]!;++j)exitAtLevel[j]=(code+2**(j-1))>>>0;
  codes[p]=code;
 }
 for(p=1;p<33;p++)if(exitAtLevel[p])return false;
 return true;
}

interface Codebook {dimensions:number;lookupType:number;vlc:VorbisVlc|null;codevectors:Float32Array|null;nbBits:number}
interface Floor1Entry {x:number;sort:number;low:number;high:number}
interface Floor1 {type:1;partitions:number;partitionClass:Uint8Array;classDimensions:Uint8Array;classSubclasses:Uint8Array;classMasterbook:Uint8Array;subclassBooks:Int16Array[];multiplier:number;list:Floor1Entry[]}
interface Floor0 {type:0}
interface Residue {type:number;begin:number;end:number;partitionSize:number;classifications:number;classbook:number;books:Int16Array[];maxpass:number;ptnsToRead:number;classifs:Uint8Array}
interface Mapping {submaps:number;couplingSteps:number;magnitude:Uint8Array;angle:Uint8Array;mux:Uint8Array|null;submapFloor:Uint8Array;submapResidue:Uint8Array}
interface Mode {blockflag:number;mapping:number}

/** avpriv_split_xiph_headers for a first header of 30 bytes: [start, length] of the three headers, or null. */
export function splitVorbisHeaders(extradata:Uint8Array):[number,number][]|null{
 const size=extradata.length;
 if(size>=6&&((extradata[0]!<<8)|extradata[1]!)===30){
  let at=0,overall=6;const out:[number,number][]=[];
  for(let i=0;i<3;i++){
   const length=((extradata[at]??0)<<8)|(extradata[at+1]??0);at+=2;
   out.push([at,length]);at+=length;
   if(overall>size-length)return null;
   overall+=length;
  }
  return out;
 }
 if(size>=3&&extradata[0]===2){
  let overall=3,at=1;const lengths=[0,0];
  for(let i=0;i<2;i++,at++){
   for(;overall<size&&extradata[at]===0xff;at++){lengths[i]!+=0xff;overall+=0xff+1;}
   lengths[i]!+=extradata[at]??0;overall+=extradata[at]??0;
   if(overall>size)return null;
  }
  return [[at,lengths[0]!],[at+lengths[0]!,lengths[1]!],[at+lengths[0]!+lengths[1]!,size-overall]];
 }
 return null;
}

/** One decoded frame: `samples` fltp samples per output plane (the reference's channel order). */
export interface VorbisDecodedFrame {
 readonly samples:number;readonly planes:readonly Float32Array[];
 /** avctx->internal->skip_samples the decoder sets on its first frame (the frame length), else 0. */
 readonly skipSamples:number;
}

/** The Vorbis decoder of one stream, opened from xiph-laced extradata like vorbis_decode_init. */
export class VorbisDecoder {
 readonly channels:number;readonly sampleRate:number;readonly channelMask:bigint;
 readonly blocksize:readonly [number,number];
 private codebooks:Codebook[]=[];private floors:(Floor0|Floor1)[]=[];private residues:Residue[]=[];private mappings:Mapping[]=[];private modes:Mode[]=[];
 private hasFloor0=false;
 private readonly mdct:[InverseMdct,InverseMdct];private readonly windows:[Float32Array,Float32Array];
 private previousWindow=-1;private firstFrame=false;
 private readonly channelResidues:Float32Array;private readonly saved:Float32Array;private readonly floorBuffers:Float32Array[];
 private reader!:LeBitReader;private modeNumber=0;

 constructor(extradata:Uint8Array){
  if(!extradata.length)invalid('Extradata missing.');
  const headers=splitVorbisHeaders(extradata);
  if(!headers)throw new VorbisError('invalid-data','Extradata corrupt.');
  const [idStart,idLength]=headers[0]!,[setupStart,setupLength]=headers[2]!;
  let gb=this.reader=new LeBitReader(extradata.subarray(idStart),idLength);
  if(gb.bits(8)!==1)invalid('First header is not the id header.');
  const id=this.parseIdHeader();
  this.channels=id.channels;this.sampleRate=id.sampleRate;this.blocksize=id.blocksize;
  this.windows=[vorbisWindows[id.bl0-6]!,vorbisWindows[id.bl1-6]!];
  // vorbis_parse_id_hdr: av_tx AV_TX_FLOAT_MDCT inverse with scale -1 of blocksize / 2 coefficients.
  this.mdct=[new InverseMdct(id.blocksize[0]>>1,-1),new InverseMdct(id.blocksize[1]>>1,-1)];
  this.channelResidues=new Float32Array((id.blocksize[1]>>1)*id.channels);
  this.saved=new Float32Array((id.blocksize[1]>>2)*id.channels);
  this.floorBuffers=Array.from({length:id.channels},()=>new Float32Array(id.blocksize[1]>>1));
  gb=this.reader=new LeBitReader(extradata.subarray(setupStart),setupLength);
  if(gb.bits(8)!==5)invalid('Third header is not the setup header.');
  this.parseSetupHeader();
  if(this.hasFloor0)throw new VorbisError('unsupported','Vorbis floor type 0 is not implemented (its LSP synthesis depends on the reference libm); floor type 1 streams are supported');
  if(this.channels>8)throw new VorbisError('unsupported','Vorbis streams with more than eight channels (unspecified channel order) are not implemented');
  this.channelMask=VORBIS_CHANNEL_MASKS[this.channels-1]!;
 }

 private parseIdHeader(){
  const gb=this.reader;
  const signature=[0x76,0x6f,0x72,0x62,0x69,0x73];
  for(const byte of signature)if(gb.bits(8)!==byte)invalid(' Vorbis id header packet corrupt (no vorbis signature). ');
  gb.bitsLong(32);
  const channels=gb.bits(8);
  if(channels<=0)invalid('Invalid number of channels');
  const sampleRate=gb.bitsLong(32);
  if(sampleRate<=0)invalid('Invalid samplerate');
  gb.bitsLong(32);gb.bitsLong(32);gb.bitsLong(32);
  const bl0=gb.bits(4),bl1=gb.bits(4);
  if(bl0>13||bl0<6||bl1>13||bl1<6||bl1<bl0)invalid(' Vorbis id header packet corrupt (illegal blocksize). ');
  if(gb.bit1()===0)invalid(' Vorbis id header packet corrupt (framing flag not set). ');
  // The AVCodecContext sample rate is an int: rates of 2^31 and above wrap.
  return {channels,sampleRate:sampleRate|0,bl0,bl1,blocksize:[1<<bl0,1<<bl1] as [number,number]};
 }

 private validate(index:number,limit:number,name:string):number{
  if(index>=limit)invalid(`Index value ${index|0} out of range (0 - ${limit-1}) for ${name}`);
  return index;
 }

 private parseSetupHeader(){
  const gb=this.reader;
  for(const byte of [0x76,0x6f,0x72,0x62,0x69,0x73])if(gb.bits(8)!==byte)invalid(' Vorbis setup header packet corrupt (no vorbis signature). ');
  const stage=(label:string,parse:()=>void)=>{try{parse();}catch(error){if(error instanceof VorbisError)throw new VorbisError(error.code,`${error.message.trim()}; Vorbis setup header packet corrupt (${label})`);throw error;}};
  stage('codebooks',()=>this.parseCodebooks());
  stage('time domain transforms',()=>{
   const count=gb.bits(6)+1;
   for(let i=0;i<count;i++)if(gb.bits(16))invalid('Vorbis time domain transform data nonzero. ');
  });
  stage('floors',()=>this.parseFloors());
  stage('residues',()=>this.parseResidues());
  stage('mappings',()=>this.parseMappings());
  stage('modes',()=>this.parseModes());
  if(!gb.bit1())invalid(' Vorbis setup header packet corrupt (framing flag). ');
 }

 private parseCodebooks(){
  const gb=this.reader,count=gb.bits(8)+1;
  // The work arrays persist across codebooks, as the reference allocates them once.
  const bits=new Uint8Array(V_MAX_VLCS),codes=new Uint32Array(V_MAX_VLCS),multiplicands=new Uint16Array(V_MAX_VLCS);
  for(let cb=0;cb<count;cb++){
   if(gb.bits(24)!==0x564342)invalid(` ${cb}. Codebook setup data corrupt.`);
   const dimensions=gb.bits(16)&0xff;
   if(dimensions>16||dimensions===0)invalid(` ${cb}. Codebook's dimension is invalid (${dimensions}).`);
   let entries=gb.bits(24);
   if(entries>V_MAX_VLCS)invalid(` ${cb}. Codebook has too many entries (${entries}).`);
   const ordered=gb.bit1();let usedEntries=0;
   if(!ordered){
    const sparse=gb.bit1();
    if(sparse){
     usedEntries=0;
     for(let ce=0;ce<entries;ce++){if(gb.bit1()){bits[ce]=gb.bits(5)+1;++usedEntries;}else bits[ce]=0;}
    }else{
     usedEntries=entries;
     for(let ce=0;ce<entries;ce++)bits[ce]=gb.bits(5)+1;
    }
   }else{
    let currentEntry=0,currentLength=gb.bits(5)+1;
    usedEntries=entries;
    for(;currentEntry<usedEntries&&currentLength<=32;++currentLength){
     const number=gb.bits(ilog(entries-currentEntry));
     for(let i=currentEntry;i<number+currentEntry;++i)if(i<usedEntries)bits[i]=currentLength;
     currentEntry+=number;
    }
    if(currentEntry>usedEntries)invalid(' More codelengths than codes in codebook. ');
   }
   const lookupType=gb.bits(4);let codevectors:Float32Array|null=null;
   if(lookupType===1){
    const lookupValues=nthRoot(entries,dimensions);
    const minimum=vorbisFloat(gb.bitsLong(32)),delta=vorbisFloat(gb.bitsLong(32));
    const valueBits=gb.bits(4)+1,sequenceP=gb.bit1();
    if(!Number.isFinite(minimum)||!Number.isFinite(delta))invalid(` ${cb}. Codebook minimum or delta value is not finite.`);
    for(let i=0;i<lookupValues;i++)multiplicands[i]=gb.bits(valueBits);
    codevectors=usedEntries?new Float32Array(usedEntries*dimensions):null;
    let j=0;
    for(let i=0;i<entries;i++){
     if(!bits[i])continue;
     let last=0,lookupOffset=i;
     for(let k=0;k<dimensions;k++){
      const offset=lookupOffset%lookupValues;
      // ucvtf, fmadd (multiplicand * delta + minimum) and fadd (+ last) in vorbisdec.o.
      const value=Math.fround(fma32(multiplicands[offset]!,delta,minimum)+last);
      codevectors![j*dimensions+k]=value;
      if(sequenceP)last=codevectors![j*dimensions+k]!;
      lookupOffset=Math.floor(lookupOffset/lookupValues);
     }
     bits[j]=bits[i]!;
     ++j;
    }
    if(j!==usedEntries)invalid('Bug in codevector vector building code. ');
    entries=usedEntries;
   }else if(lookupType>=2)invalid('Codebook lookup type not supported. ');
   if(!lengthsToCodes(bits,codes,entries))invalid(' Invalid code lengths while generating vlcs. ');
   let maxdepth=0;
   for(let t=0;t<entries;t++)if(bits[t]!>=maxdepth)maxdepth=bits[t]!;
   const nbBits=maxdepth>3*V_NB_BITS?V_NB_BITS2:V_NB_BITS;
   let vlc:VorbisVlc;
   try{vlc=initVlc(nbBits,bits,codes,entries);}catch(error){if(error instanceof VlcInitError)invalid(' Error generating vlc tables. ');throw error;}
   this.codebooks.push({dimensions,lookupType,vlc,codevectors,nbBits});
  }
 }

 private parseFloors(){
  const gb=this.reader,count=gb.bits(6)+1,books=this.codebooks.length;
  for(let i=0;i<count;i++){
   const type=gb.bits(16);
   if(type===1){
    let maximumClass=-1;
    const partitions=gb.bits(5),partitionClass=new Uint8Array(32);
    for(let j=0;j<partitions;j++){partitionClass[j]=gb.bits(4);if(partitionClass[j]!>maximumClass)maximumClass=partitionClass[j]!;}
    const classDimensions=new Uint8Array(16),classSubclasses=new Uint8Array(16),classMasterbook=new Uint8Array(16),subclassBooks=Array.from({length:16},()=>new Int16Array(8));
    for(let j=0;j<=maximumClass;j++){
     classDimensions[j]=gb.bits(3)+1;classSubclasses[j]=gb.bits(2);
     if(classSubclasses[j])classMasterbook[j]=this.validate(gb.bits(8),books,'floor_setup->data.t1.class_masterbook[j]');
     for(let k=0;k<(1<<classSubclasses[j]!);k++){
      const book=gb.bits(8)-1;
      if(book!==-1)this.validate(book,books,'bits');
      subclassBooks[j]![k]=book;
     }
    }
    const multiplier=gb.bits(2)+1;
    let dim=2;for(let j=0;j<partitions;j++)dim+=classDimensions[partitionClass[j]!]!;
    const list:Floor1Entry[]=Array.from({length:dim},()=>({x:0,sort:0,low:0,high:0}));
    const rangebits=gb.bits(4);
    if(!rangebits&&partitions)invalid('A rangebits value of 0 is not compliant with the Vorbis I specification.');
    const rangemax=1<<rangebits;
    if(rangemax>this.blocksize[1]/2)invalid(`Floor value is too large for blocksize: ${rangemax} (${this.blocksize[1]/2})`);
    list[0]!.x=0;list[1]!.x=rangemax;
    let values=2;
    for(let j=0;j<partitions;j++)for(let k=0;k<classDimensions[partitionClass[j]!]!;k++,values++)list[values]!.x=gb.bits(rangebits);
    // ff_vorbis_ready_floor1_list.
    list[0]!.sort=0;list[1]!.sort=1;
    for(let a=2;a<dim;a++){
     const entry=list[a]!;entry.low=0;entry.high=1;entry.sort=a;
     for(let b=2;b<a;b++){
      const tmp=list[b]!.x;
      if(tmp<entry.x){if(tmp>list[entry.low]!.x)entry.low=b;}
      else if(tmp<list[entry.high]!.x)entry.high=b;
     }
    }
    for(let a=0;a<dim-1;a++)for(let b=a+1;b<dim;b++){
     if(list[a]!.x===list[b]!.x)invalid('Duplicate value found in floor 1 X coordinates');
     if(list[list[a]!.sort]!.x>list[list[b]!.sort]!.x){const tmp=list[a]!.sort;list[a]!.sort=list[b]!.sort;list[b]!.sort=tmp;}
    }
    this.floors.push({type:1,partitions,partitionClass,classDimensions,classSubclasses,classMasterbook,subclassBooks,multiplier,list});
   }else if(type===0){
    if(!gb.bits(8))invalid('Floor 0 order is 0.');
    if(!gb.bits(16))invalid('Floor 0 rate is 0.');
    if(!gb.bits(16))invalid('Floor 0 bark map size is 0.');
    gb.bits(6);gb.bits(8);
    const numBooks=gb.bits(4)+1;
    for(let idx=0;idx<numBooks;idx++)this.validate(gb.bits(8),books,'book_idx');
    this.hasFloor0=true;this.floors.push({type:0});
   }else invalid('Invalid floor type!');
  }
 }

 private parseResidues(){
  const gb=this.reader,count=gb.bits(6)+1,books=this.codebooks.length;
  for(let i=0;i<count;i++){
   const type=gb.bits(16),begin=gb.bits(24),end=gb.bits(24),partitionSize=gb.bits(24)+1;
   if(begin>end||Math.floor((end-begin)/partitionSize)>Math.min(V_MAX_PARTITIONS,65535))invalid(`partition out of bounds: type, begin, end, size, blocksize: ${type}, ${begin}, ${end}, ${partitionSize}, ${this.blocksize[1]/2}`);
   const classifications=gb.bits(6)+1,classbook=this.validate(gb.bits(8),books,'res_setup->classbook');
   const ptnsToRead=Math.floor((end-begin)/partitionSize);
   const cascade=new Uint8Array(64);
   for(let j=0;j<classifications;j++){let high=0;const low=gb.bits(3);if(gb.bit1())high=gb.bits(5);cascade[j]=(high<<3)+low;}
   let maxpass=0;const bookTable=Array.from({length:64},()=>new Int16Array(8));
   for(let j=0;j<classifications;j++)for(let k=0;k<8;k++){
    if(cascade[j]!&(1<<k)){bookTable[j]![k]=this.validate(gb.bits(8),books,'res_setup->books[j][k]');if(k>maxpass)maxpass=k;}
    else bookTable[j]![k]=-1;
   }
   this.residues.push({type,begin,end,partitionSize,classifications,classbook,books:bookTable,maxpass,ptnsToRead,classifs:new Uint8Array(ptnsToRead*this.channels)});
  }
 }

 private parseMappings(){
  const gb=this.reader,count=gb.bits(6)+1;
  for(let i=0;i<count;i++){
   if(gb.bits(16))invalid('Other mappings than type 0 are not compliant with the Vorbis I specification. ');
   const submaps=gb.bit1()?gb.bits(4)+1:1;
   let couplingSteps=0,magnitude=new Uint8Array(0),angle=new Uint8Array(0);
   if(gb.bit1()){
    couplingSteps=gb.bits(8)+1;
    if(this.channels<2)invalid('Square polar channel mapping with less than two channels is not compliant with the Vorbis I specification.');
    magnitude=new Uint8Array(couplingSteps);angle=new Uint8Array(couplingSteps);
    for(let j=0;j<couplingSteps;j++){
     magnitude[j]=this.validate(gb.bits(ilog(this.channels-1)),this.channels,'mapping_setup->magnitude[j]');
     angle[j]=this.validate(gb.bits(ilog(this.channels-1)),this.channels,'mapping_setup->angle[j]');
    }
   }
   if(gb.bits(2))invalid(`${i}. mapping setup data invalid.`);
   let mux:Uint8Array|null=null;
   if(submaps>1){mux=new Uint8Array(this.channels);for(let j=0;j<this.channels;j++)mux[j]=gb.bits(4);}
   const submapFloor=new Uint8Array(16),submapResidue=new Uint8Array(16);
   for(let j=0;j<submaps;j++){
    gb.skip(8);
    submapFloor[j]=this.validate(gb.bits(8),this.floors.length,'mapping_setup->submap_floor[j]');
    submapResidue[j]=this.validate(gb.bits(8),this.residues.length,'mapping_setup->submap_residue[j]');
   }
   this.mappings.push({submaps,couplingSteps,magnitude,angle,mux,submapFloor,submapResidue});
  }
 }

 private parseModes(){
  const gb=this.reader,count=gb.bits(6)+1;
  for(let i=0;i<count;i++){
   const blockflag=gb.bit1();gb.bits(16);gb.bits(16);
   this.modes.push({blockflag,mapping:this.validate(gb.bits(8),this.mappings.length,'mode_setup->mapping')});
  }
 }

 /** vorbis_floor1_decode into vec (blocksize[1] / 2 floats); returns 1 for an unused channel, 0 otherwise. */
 private floor1Decode(vf:Floor1,vec:Float32Array):number{
  const gb=this.reader,range=[256,128,86,64][vf.multiplier-1]!;
  if(!gb.bit1())return 1;
  const y=new Uint16Array(258),yFinal=new Uint16Array(258),flag=new Int32Array(258);
  y[0]=gb.bits(ilog(range-1));y[1]=gb.bits(ilog(range-1));
  let offset=2;
  for(let i=0;i<vf.partitions;i++){
   const partitionClass=vf.partitionClass[i]!,cdim=vf.classDimensions[partitionClass]!,cbits=vf.classSubclasses[partitionClass]!,csub=(1<<cbits)-1;
   let cval=0;
   if(cbits){const master=this.codebooks[vf.classMasterbook[partitionClass]!]!;cval=getVlc(gb,master.vlc!)>>>0;}
   for(let j=0;j<cdim;j++){
    const book=vf.subclassBooks[partitionClass]![cval&csub]!;
    cval=cval>>>cbits;
    if(book>-1){
     const v=getVlc(gb,this.codebooks[book]!.vlc!);
     if(v<0)invalid('Invalid codebook in vorbis_floor_decode.');
     y[offset+j]=v;
    }else y[offset+j]=0;
   }
   offset+=cdim;
  }
  flag[0]=1;flag[1]=1;yFinal[0]=y[0]!;yFinal[1]=y[1]!;
  const list=vf.list,dim=list.length;
  for(let i=2;i<dim;i++){
   const low=list[i]!.low,high=list[i]!.high;
   const dy=yFinal[high]!-yFinal[low]!,adx=list[high]!.x-list[low]!.x,ady=Math.abs(dy);
   const err=Math.imul(ady,list[i]!.x-list[low]!.x),off=Math.trunc(err/adx);
   const predicted=dy<0?yFinal[low]!-off:yFinal[low]!+off;
   const val=y[i]!,highroom=(range-predicted)>>>0,lowroom=predicted>>>0;
   const room=(highroom<lowroom?highroom*2:lowroom*2)>>>0;
   if(val){
    flag[low]=1;flag[high]=1;flag[i]=1;
    if(val>=room){
     if(highroom>lowroom)yFinal[i]=clipUint16((val-lowroom+predicted)>>>0);
     else yFinal[i]=clipUint16((predicted-val+highroom-1)>>>0);
    }else if(val&1)yFinal[i]=clipUint16((predicted-Math.floor((val+1)/2))>>>0);
    else yFinal[i]=clipUint16((predicted+Math.floor(val/2))>>>0);
   }else{flag[i]=0;yFinal[i]=clipUint16(predicted);}
  }
  renderList(list,yFinal,flag,vf.multiplier,vec,list[1]!.x);
  return 0;
 }

 /** setup_classifs */
 private setupClassifs(vr:Residue,doNotDecode:Uint8Array,chUsed:number,partitionCount:number,ptnsToRead:number){
  const codebook=this.codebooks[vr.classbook]!,cpc=codebook.dimensions,inverseClass=fastDivInverse[vr.classifications]!;
  for(let p=0,j=0;j<chUsed;++j){
   if(!doNotDecode[j]){
    let temp=getVlc(this.reader,codebook.vlc!);
    if(temp<0)invalid(`Invalid vlc code decoding ${j} channel.`);
    if(vr.classifications===1){
     for(let i=partitionCount+cpc-1;i>=partitionCount;i--)if(i<ptnsToRead)vr.classifs[p+i]=0;
    }else{
     for(let i=partitionCount+cpc-1;i>=partitionCount;i--){
      const temp2=Math.floor(temp*inverseClass/4294967296);
      if(i<ptnsToRead)vr.classifs[p+i]=temp-temp2*vr.classifications;
      temp=temp2;
     }
    }
   }
   p+=ptnsToRead;
  }
 }

 /** vorbis_residue_decode_internal over vec = channelResidues[base ..]. */
 private residueDecode(vr:Residue,ch:number,doNotDecode:Uint8Array,base:number,vlen:number,chLeft:number){
  if(vr.type>2)invalid(' Invalid residue type while residue decode?! ');
  const gb=this.reader,vec=this.channelResidues,cpc=this.codebooks[vr.classbook]!.dimensions,classifs=vr.classifs,type=vr.type;
  let maxOutput=(ch-1)*vlen,ptnsToRead=vr.ptnsToRead,libvorbisBug=false,chUsed:number;
  if(type===2){
   for(let j=1;j<ch;++j)doNotDecode[0]=doNotDecode[0]!&doNotDecode[j]!;
   if(doNotDecode[0])return;
   chUsed=1;maxOutput+=Math.floor(vr.end/ch);
  }else{chUsed=ch;maxOutput+=vr.end;}
  if(maxOutput>chLeft*vlen){
   if(maxOutput<=chLeft*vlen+Math.floor(vr.partitionSize*chUsed/ch)){ptnsToRead--;libvorbisBug=true;}
   else invalid('Insufficient output buffer');
  }
  for(let pass=0;pass<=vr.maxpass;++pass){
   let voffset=vr.begin;
   for(let partitionCount=0;partitionCount<ptnsToRead;){
    if(!pass)this.setupClassifs(vr,doNotDecode,chUsed,partitionCount,ptnsToRead);
    for(let i=0;i<cpc&&partitionCount<ptnsToRead;++i){
     for(let jTimes=0,j=0;j<chUsed;++j){
      if(!doNotDecode[j]){
       const vqclass=classifs[jTimes+partitionCount]!,vqbook=vr.books[vqclass]![pass]!;
       if(vqbook>=0&&this.codebooks[vqbook]!.codevectors){
        const codebook=this.codebooks[vqbook]!,dim=codebook.dimensions,step=fastDiv(vr.partitionSize*2,dim*2),cv=codebook.codevectors!,vlc=codebook.vlc!;
        // "Overread": the reference stops the residue here and keeps decoding the packet.
        if(gb.left<0)return;
        if(type===0){
         const voffs=base+voffset+j*vlen;
         for(let k=0;k<step;++k){
          let coffs=getVlc(gb,vlc);if(coffs<0)invalid('Invalid residue codeword');
          coffs*=dim;
          for(let l=0;l<dim;++l)vec[voffs+k+l*step]=vec[voffs+k+l*step]!+cv[coffs+l]!;
         }
        }else if(type===1){
         let voffs=base+voffset+j*vlen;
         for(let k=0;k<step;++k){
          let coffs=getVlc(gb,vlc);if(coffs<0)invalid('Invalid residue codeword');
          coffs*=dim;
          for(let l=0;l<dim;++l,++voffs)vec[voffs]=vec[voffs]!+cv[coffs+l]!;
         }
        }else if(ch===2&&(voffset&1)===0&&(dim&1)===0){
         let voffs=base+(voffset>>1);
         if(dim===2){
          for(let k=0;k<step;++k){
           let coffs=getVlc(gb,vlc);if(coffs<0)invalid('Invalid residue codeword');
           coffs*=2;
           vec[voffs+k]=vec[voffs+k]!+cv[coffs]!;vec[voffs+k+vlen]=vec[voffs+k+vlen]!+cv[coffs+1]!;
          }
         }else if(dim===4){
          for(let k=0;k<step;++k,voffs+=2){
           let coffs=getVlc(gb,vlc);if(coffs<0)invalid('Invalid residue codeword');
           coffs*=4;
           vec[voffs]=vec[voffs]!+cv[coffs]!;vec[voffs+1]=vec[voffs+1]!+cv[coffs+2]!;vec[voffs+vlen]=vec[voffs+vlen]!+cv[coffs+1]!;vec[voffs+vlen+1]=vec[voffs+vlen+1]!+cv[coffs+3]!;
          }
         }else{
          for(let k=0;k<step;++k){
           let coffs=getVlc(gb,vlc);if(coffs<0)invalid('Invalid residue codeword');
           coffs*=dim;
           for(let l=0;l<dim;l+=2,voffs++){vec[voffs]=vec[voffs]!+cv[coffs+l]!;vec[voffs+vlen]=vec[voffs+vlen]!+cv[coffs+l+1]!;}
          }
         }
        }else{
         let voffsDiv=ch===1?voffset:fastDiv(voffset,ch),voffsMod=voffset-voffsDiv*ch;
         for(let k=0;k<step;++k){
          let coffs=getVlc(gb,vlc);if(coffs<0)invalid('Invalid residue codeword');
          coffs*=dim;
          for(let l=0;l<dim;++l){
           vec[base+voffsDiv+voffsMod*vlen]=vec[base+voffsDiv+voffsMod*vlen]!+cv[coffs+l]!;
           if(++voffsMod===ch){voffsDiv++;voffsMod=0;}
          }
         }
        }
       }
      }
      jTimes+=ptnsToRead;
     }
     ++partitionCount;
     voffset+=vr.partitionSize;
    }
   }
   if(libvorbisBug&&!pass)for(let j=0;j<chUsed;++j)if(!doNotDecode[j])getVlc(gb,this.codebooks[vr.classbook]!.vlc!);
  }
 }

 /** vorbis_parse_audio_packet: returns the frame length and writes `floors[j]` (Vorbis channel j) with the output. */
 private parseAudioPacket(out:Float32Array[]):number{
  const gb=this.reader,channels=this.channels;
  let previousWindow=this.previousWindow;
  if(gb.bit1())invalid('Not a Vorbis I audio packet.');
  let modeNumber=0;
  if(this.modes.length!==1)modeNumber=this.validate(gb.bits(ilog(this.modes.length-1)),this.modes.length,'mode_number');
  this.modeNumber=modeNumber;
  const mode=this.modes[modeNumber]!,mapping=this.mappings[mode.mapping]!,blockflag=mode.blockflag,blocksize=this.blocksize[blockflag]!,vlen=blocksize/2;
  if(blockflag){const code=gb.bits(2);if(previousWindow<0)previousWindow=code>>1;}
  else if(previousWindow<0)previousWindow=0;
  this.channelResidues.fill(0,0,channels*vlen);
  for(let i=0;i<channels;i++)out[i]!.fill(0,0,vlen);
  const noResidue=new Uint8Array(255),doNotDecode=new Uint8Array(255),resChan=new Uint8Array(255);
  for(let i=0;i<channels;i++){
   const floor=this.floors[mapping.submaps>1?mapping.submapFloor[mapping.mux![i]!]!:mapping.submapFloor[0]!]!;
   let ret:number;
   try{ret=this.floor1Decode(floor as Floor1,out[i]!);}
   catch(error){if(error instanceof VorbisError)invalid('Invalid codebook in vorbis_floor_decode.');throw error;}
   noResidue[i]=ret;
  }
  for(let i=mapping.couplingSteps-1;i>=0;--i){
   if(!(noResidue[mapping.magnitude[i]!]!&noResidue[mapping.angle[i]!]!)){noResidue[mapping.magnitude[i]!]=0;noResidue[mapping.angle[i]!]=0;}
  }
  let base=0,chLeft=channels,resNum=0;
  for(let i=0;i<mapping.submaps;++i){
   let ch=0;
   for(let j=0;j<channels;j++){
    if(mapping.submaps===1||i===mapping.mux![j]){
     resChan[j]=resNum;
     doNotDecode[ch]=noResidue[j]?1:0;
     ++ch;++resNum;
    }
   }
   const residue=this.residues[mapping.submapResidue[i]!]!;
   if(chLeft<ch)invalid('Too many channels in vorbis_floor_decode.');
   if(ch)this.residueDecode(residue,ch,doNotDecode,base,vlen,chLeft);
   base+=ch*vlen;chLeft-=ch;
  }
  if(chLeft>0)invalid('Vorbis mapping leaves channels without a residue submap');
  for(let i=mapping.couplingSteps-1;i>=0;--i){
   inverseCoupling(this.channelResidues,resChan[mapping.magnitude[i]!]!*vlen,this.channelResidues,resChan[mapping.angle[i]!]!*vlen,vlen);
  }
  const mdct=this.mdct[blockflag]!;
  for(let j=channels-1;j>=0;j--){
   const at=resChan[j]!*vlen;
   if(noResidue[j]){this.channelResidues.fill(0,at,at+vlen);continue;}
   vectorFmul(out[j]!,0,out[j]!,0,this.channelResidues,at,vlen);
   mdct.run(this.channelResidues,at,out[j]!,0);
  }
  const bs0=this.blocksize[0],bs1=this.blocksize[1],retlen=(blocksize+this.blocksize[previousWindow]!)/4;
  const win=this.windows[blockflag&previousWindow]!;
  for(let j=0;j<channels;j++){
   const buf=resChan[j]!*vlen,saved=j*bs1/4,ret=out[j]!,residues=this.channelResidues;
   if(blockflag===previousWindow)vectorFmulWindow(ret,0,this.saved,saved,residues,buf,win,blocksize/4);
   else if(blockflag>previousWindow){
    vectorFmulWindow(ret,0,this.saved,saved,residues,buf,win,bs0/4);
    ret.set(residues.subarray(buf+bs0/4,buf+bs0/4+(bs1-bs0)/4),bs0/2);
   }else{
    ret.set(this.saved.subarray(saved,saved+(bs1-bs0)/4),0);
    vectorFmulWindow(ret,(bs1-bs0)/4,this.saved,saved+(bs1-bs0)/4,residues,buf,win,bs0/4);
   }
   this.saved.set(residues.subarray(buf+blocksize/4,buf+blocksize/2),saved);
  }
  this.previousWindow=blockflag;
  return retlen;
 }

 /**
  * vorbis_decode_frame for one packet: header packets (type 1 re-reads the identification header, which this port
  * refuses, 3 is ignored) return null; audio packets return the decoded frame or throw VorbisError. A type 5 setup
  * packet is ignored upstream only before a setup header was parsed (`channel_residues && !modes`); the setup is
  * always parsed at construction here, so it reaches vorbis_parse_audio_packet and fails as "Not a Vorbis I audio
  * packet." like every odd first byte.
  */
 decode(packet:Uint8Array):VorbisDecodedFrame|null{
  const size=packet.length;
  if(packet[0]===1&&size>7)throw new VorbisError('unsupported','In-band Vorbis identification headers (decoder reinitialisation) are not implemented');
  if(packet[0]===3&&size>7)return null;
  this.reader=new LeBitReader(packet);
  // channel_ptrs[offsets[i]] = extended_data[i]: the floor/output vector of Vorbis channel j is plane inverse[j].
  const offsets=OFFSETS[this.channels-1]!;
  const planes=this.floorBuffers;
  const len=this.parseAudioPacket(planes);
  let skipSamples=0;
  if(!this.firstFrame){this.firstFrame=true;skipSamples=len;}
  const output=offsets.map(channel=>planes[channel]!.slice(0,len));
  return {samples:len,planes:output,skipSamples};
 }

 /** vorbis_decode_flush */
 flush():void{this.saved.fill(0);this.previousWindow=-1;this.firstFrame=false;}
 /** The setup header's mode number of the last audio packet (diagnostics). */
 get lastMode():number{return this.modeNumber;}
}

/** render_line_unrolled over buf (x is relative to x1 - 1, as the reference's pointer arithmetic). */
function renderLineUnrolled(x0:number,y:number,x1:number,sy:number,ady:number,adx:number,buf:Float32Array){
 let err=-adx,x=x0-(x1-1);const base=x1-1;
 while(++x<0){
  err+=ady;
  if(err>=0){err+=ady-adx;y+=sy;buf[base+x++]=floor1InverseDbTable[clipUint8(y)]!;}
  buf[base+x]=floor1InverseDbTable[clipUint8(y)]!;
 }
 if(x<=0){if(err+ady>=0)y+=sy;buf[base+x]=floor1InverseDbTable[clipUint8(y)]!;}
}
function renderLine(x0:number,y0:number,x1:number,y1:number,buf:Float32Array){
 const dy=y1-y0,adx=x1-x0;let ady=Math.abs(dy);const sy=dy<0?-1:1;
 buf[x0]=floor1InverseDbTable[clipUint8(y0)]!;
 if(ady*2<=adx)renderLineUnrolled(x0,y0,x1,sy,ady,adx,buf);
 else{
  const base=Math.trunc(dy/adx);let x=x0,y=y0,err=-adx;
  ady-=Math.abs(base)*adx;
  while(++x<x1){y+=base;err+=ady;if(err>=0){err-=adx;y+=sy;}buf[x]=floor1InverseDbTable[clipUint8(y)]!;}
 }
}
/** ff_vorbis_floor1_render_list */
function renderList(list:readonly Floor1Entry[],yList:Uint16Array,flag:Int32Array,multiplier:number,out:Float32Array,samples:number){
 let lx=0,ly=yList[0]!*multiplier;
 for(let i=1;i<list.length;i++){
  const pos=list[i]!.sort;
  if(flag[pos]){
   const x1=list[pos]!.x,y1=yList[pos]!*multiplier;
   if(lx<samples)renderLine(lx,ly,Math.min(x1,samples),y1,out);
   lx=x1;ly=y1;
  }
  if(lx>=samples)break;
 }
 if(lx<samples)renderLine(lx,ly,samples,ly,out);
}
