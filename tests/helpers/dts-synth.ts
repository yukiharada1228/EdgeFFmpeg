// Test-only DTS Coherent Acoustics core bitstream synthesizer. It writes syntactically valid core frames with
// randomly chosen syntax the Native dca encoder never emits -- Huffman-coded bit allocation, scale factors and
// quantization indices (every codebook and selector), block codes, raw samples up to 26 allocation bits, transient
// modes with a second scale factor, high-frequency VQ, ADPCM prediction, joint intensity coding, sum/difference
// stereo and surround, both interpolation filters, 64x and 128x LFE, CRC words, DSYNC per subsubframe, dynamic
// range bytes, time stamps, auxiliary data, lossless-quantizer bit rates, every channel arrangement and sample rate --
// plus the 16-bit little-endian and 14-bit big/little-endian representations, XCH extension blocks and trailing
// extension substream blocks. Values are random, not audio: Native is the oracle.
import {dcaVlcCodes} from '@edge-ffmpeg/avcodec';
import type {DcaVlcCode} from '@edge-ffmpeg/avcodec';
import {BitWriter,Rng} from './ac3-synth.js';
const CHANNELS=[1,2,2,2,2,3,3,4,4,5];
const GROUP_SIZE=[1,3,3,3,3,7,7,7,7,7],SEL_NBITS=[1,2,2,2,2,3,3,3,3,3];
const LEVELS=[1,3,5,7,9,13,17,25],BLOCK_NBITS=[7,10,12,13,15,17,19];
const codes=dcaVlcCodes();
const put=(w:BitWriter,c:DcaVlcCode)=>w.put(c.code,c.length);
const pick=<T>(rng:Rng,list:readonly T[]):T=>list[rng.int(list.length)]!;
function codeFor(list:readonly DcaVlcCode[],symbol:number):DcaVlcCode{const c=list.find(entry=>entry.symbol===symbol);if(!c)throw new Error('no code for '+symbol);return c;}
export interface DtsSynthOptions {
 seed:number;frames:number;amode:number;lfe:0|1|2;srCode:number;
 /** PCM sample blocks per frame (multiple of 8, 8..128); default 16. */npcmblocks?:number;
 brCode?:number;crc?:boolean;syncSsf?:boolean;drc?:boolean;ts?:boolean;aux?:boolean;predictorHistory?:boolean;
 filterPerfect?:0|1|'mixed';sumdiffFront?:boolean;sumdiffSurround?:boolean;
 /** Feature probabilities. */huffman?:number;vq?:number;prediction?:number;joint?:number;transient?:number;
 /** Largest bit allocation index for raw (non-VLC) allocations; default 26. */maxAbits?:number;
 /** Sets ext_audio_present with this ext_audio_type (no extension data unless xchBlock). */extAudio?:0|2|6;
 /** Appends an XCH block whose sync word and size parse_optional_info accepts. */xchBlock?:boolean;
 /** Appends a 4-byte aligned extension substream block after every core frame. */exss?:boolean;
 /** Amplitude shift for raw samples (smaller is quieter). */quiet?:number;
}
/** One stream of core frames in the 16-bit big-endian representation. */
export function synthesizeDts(o:DtsSynthOptions):Uint8Array{
 const rng=new Rng(o.seed),frames:Uint8Array[]=[];
 for(let f=0;f<o.frames;f++)frames.push(frame(o,rng,f));
 const total=frames.reduce((n,b)=>n+b.length,0),out=new Uint8Array(total);let at=0;
 for(const b of frames){out.set(b,at);at+=b.length;}
 return out;
}
function frame(o:DtsSynthOptions,rng:Rng,index:number):Uint8Array{
 const w=new BitWriter(),nch=CHANNELS[o.amode]!,npcm=o.npcmblocks??16,crc=!!o.crc;
 const huff=o.huffman??0.5,maxAbits=o.maxAbits??26,quiet=o.quiet??0;
 const filterPerfect=o.filterPerfect==='mixed'?(index>>1)&1:o.filterPerfect??0;
 // Subframe partition: subsubframe counts summing to npcmblocks / 8.
 const ssfs:number[]=[];let left=npcm/8;
 while(left>0){const n=Math.min(left,1+rng.int(4));ssfs.push(n);left-=n;}
 if(ssfs.length>16)throw new Error('too many subframes');
 const header=()=>{
  w.put(0x7ffe8001,32);w.put(1,1);w.put(31,5);w.put(crc?1:0,1);w.put(npcm-1,7);w.put(0,14);// frame size patched below
  w.put(o.amode,6);w.put(o.srCode,4);w.put(o.brCode??22,5);w.put(0,1);w.put(o.drc?1:0,1);w.put(o.ts?1:0,1);w.put(o.aux?1:0,1);w.put(0,1);
  w.put(o.extAudio??0,3);w.put(o.extAudio!==undefined?1:0,1);w.put(o.syncSsf?1:0,1);w.put(o.lfe,2);w.put(o.predictorHistory===false?0:1,1);
  if(crc)w.put(rng.int(65536),16);
  w.put(filterPerfect,1);w.put(7,4);w.put(0,2);w.put(pick(rng,[0,1,2,3,5,6]),3);w.put(o.sumdiffFront?1:0,1);w.put(o.sumdiffSurround?1:0,1);w.put(rng.int(16),4);
 };
 header();
 // Primary audio coding header.
 w.put(ssfs.length-1,4);w.put(nch-1,3);
 const nsub:number[]=[],vqStart:number[]=[],joint:number[]=[],tmSel:number[]=[],sfSel:number[]=[],baSel:number[]=[],qSel:number[][]=[];
 for(let ch=0;ch<nch;ch++)nsub.push(2+rng.int(31));
 for(let ch=0;ch<nch;ch++)vqStart.push(rng.chance(o.vq??0.3)?1+rng.int(Math.min(32,nsub[ch]!+4)):32);
 for(let ch=0;ch<nch;ch++){
  let j=0;
  if(rng.chance(o.joint??0.3)){const cands=[...Array(nch).keys()].filter(src=>src!==ch&&nsub[src]!>nsub[ch]!);if(cands.length)j=pick(rng,cands)+1;}
  joint.push(j);
 }
 for(let ch=0;ch<nch;ch++)tmSel.push(rng.int(4));
 for(let ch=0;ch<nch;ch++)sfSel.push(rng.chance(huff)?rng.int(5):5+rng.int(2));
 for(let ch=0;ch<nch;ch++)baSel.push(rng.chance(huff)?rng.int(5):5+rng.int(2));
 for(const v of nsub)w.put(v-2,5);for(const v of vqStart)w.put(v-1,5);for(const v of joint)w.put(v,3);
 for(const v of tmSel)w.put(v,2);for(const v of sfSel)w.put(v,3);for(const v of baSel)w.put(v,3);
 for(let ch=0;ch<nch;ch++)qSel.push([]);
 for(let k=0;k<10;k++)for(let ch=0;ch<nch;ch++){
  const v=rng.chance(huff)?rng.int(GROUP_SIZE[k]!):Math.min((1<<SEL_NBITS[k]!)-1,GROUP_SIZE[k]!+rng.int((1<<SEL_NBITS[k]!)-GROUP_SIZE[k]!));
  qSel[ch]![k]=v;w.put(v,SEL_NBITS[k]!);
 }
 for(let k=0;k<10;k++)for(let ch=0;ch<nch;ch++)if(qSel[ch]![k]!<GROUP_SIZE[k]!)w.put(rng.int(4),2);
 if(crc)w.put(rng.int(65536),16);
 const abits:number[][]=Array.from({length:nch},()=>new Array<number>(32).fill(0));
 for(let sf=0;sf<ssfs.length;sf++){
  const nssf=ssfs[sf]!;
  w.put(nssf-1,2);w.put(rng.int(8),3);
  const pred:number[][]=[];
  for(let ch=0;ch<nch;ch++){pred.push([]);for(let b=0;b<nsub[ch]!;b++){const p=rng.chance(o.prediction??0.2)?1:0;pred[ch]!.push(p);w.put(p,1);}}
  for(let ch=0;ch<nch;ch++)for(let b=0;b<nsub[ch]!;b++)if(pred[ch]![b])w.put(rng.int(4096),12);
  for(let ch=0;ch<nch;ch++)for(let b=0;b<vqStart[ch]!;b++){
   const sel=baSel[ch]!;let a:number;
   if(sel<5){const c=pick(rng,codes.bitAllocation[sel]!);put(w,c);a=c.symbol;}
   else{const bits=sel-1;a=rng.int(Math.min(1<<bits,maxAbits+1));if(rng.chance(0.15))a=0;w.put(a,bits);}
   abits[ch]![b]=a;
  }
  const tm:number[][]=Array.from({length:nch},()=>new Array<number>(32).fill(0));
  if(nssf>1)for(let ch=0;ch<nch;ch++)for(let b=0;b<vqStart[ch]!;b++)if(abits[ch]![b]){
   const v=rng.chance(o.transient??0.3)?1+rng.int(3):0;tm[ch]![b]=v;put(w,codeFor(codes.transitionMode[tmSel[ch]!]!,v));
  }
  for(let ch=0;ch<nch;ch++){
   const sel=sfSel[ch]!,size=sel>5?128:64;let idx=0;
   const scale=()=>{
    if(sel<5){
     // Huffman: the difference to the running index, kept in range and in the low part of the table.
     let target=Math.max(0,Math.min(size-4,idx+rng.int(25)-12));if(rng.chance(0.1))target=Math.max(0,idx-40);
     const delta=Math.max(-64,Math.min(64,target-idx));put(w,codeFor(codes.scaleFactor[sel]!,delta));idx+=delta;
    }else{idx=Math.min(size-4,Math.max(0,rng.int(size-quiet*8)));w.put(idx,sel+1);}
   };
   for(let b=0;b<vqStart[ch]!;b++)if(abits[ch]![b]){scale();if(tm[ch]![b])scale();}
   for(let b=vqStart[ch]!;b<nsub[ch]!;b++)scale();
  }
  const jSel:number[]=[];
  for(let ch=0;ch<nch;ch++)if(joint[ch]){const s=rng.chance(huff)?rng.int(5):5+rng.int(2);jSel[ch]=s;w.put(s,3);}
  for(let ch=0;ch<nch;ch++)if(joint[ch]){
   const src=joint[ch]!-1,sel=jSel[ch]!;
   for(let b=nsub[ch]!;b<nsub[src]!;b++){
    if(sel<5)put(w,codeFor(codes.scaleFactor[sel]!,rng.int(80)-64));
    else w.put(rng.int(60),sel+1);
   }
  }
  if(o.drc)w.put(rng.int(256),8);
  if(crc)w.put(rng.int(65536),16);
  // Audio data arrays.
  for(let ch=0;ch<nch;ch++)for(let b=vqStart[ch]!;b<nsub[ch]!;b++)w.put(rng.int(1024),10);
  if(o.lfe){for(let i=0;i<2*o.lfe*nssf;i++)w.put(rng.int(256),8);w.put(rng.int(128-quiet*10),8);}
  for(let ssf=0;ssf<nssf;ssf++){
   for(let ch=0;ch<nch;ch++)for(let b=0;b<vqStart[ch]!;b++){
    const a=abits[ch]![b]!;if(!a)continue;
    if(a<=10&&qSel[ch]![a-1]!<GROUP_SIZE[a-1]!){const book=codes.quantIndex[a-1]![qSel[ch]![a-1]!]!;for(let i=0;i<8;i++)put(w,pick(rng,book));}
    else if(a<=7){
     const levels=LEVELS[a]!,nbits=BLOCK_NBITS[a-1]!;
     for(let half=0;half<2;half++){let code=0;for(let i=3;i>=0;i--)code=code*levels+rng.int(levels);w.put(code,nbits);}
    }else{const bits=a-3,shift=Math.min(bits-1,quiet);for(let i=0;i<8;i++)w.put((rng.int(1<<(bits-shift))-(1<<(bits-shift-1)))&((1<<bits)-1),bits);}
   }
   if(ssf===nssf-1||o.syncSsf)w.put(0xffff,16);
  }
 }
 if(o.ts)w.put(rng.next(),32);
 if(o.aux){
  w.put(rng.int(64),6);
  while(w.length%32)w.put(0,1);
  w.put(0x9a1105a0,32);w.put(0,1);w.put(0,1);
  while(w.length%8)w.put(0,1);
  w.put(rng.int(65536),16);
 }
 let bytes=w.finish();
 if(bytes.length>16000)throw new Error(`synthesized DTS frame too large (${bytes.length} bytes): lower npcmblocks or maxAbits`);
 let size=Math.max(96,bytes.length+rng.int(5));
 if(o.xchBlock){
  // parse_optional_info: XCH sync at a 4-byte boundary, the next word's top 10 bits are size - 1 (>= 96), the
  // distance to the frame end equals the size, and bits 15..21 are 0x08 (AMODE/PCHS check).
  const xchAt=(size+3)&~3,xch=96+4*rng.int(4);size=xchAt+xch;
  const out=new Uint8Array(size);out.set(bytes);
  const w2=(((xch-1)<<22)|(0x08<<15)|rng.int(1<<15))>>>0;
  for(let i=0;i<4;i++){out[xchAt+i]=0x5a;out[xchAt+4+i]=(w2>>>(24-8*i))&255;}
  for(let i=xchAt+8;i<size;i++)out[i]=rng.int(256);
  bytes=out;
 }else{const out=new Uint8Array(size);out.set(bytes);bytes=out;}
 // FSIZE: header bits 42..55.
 const fsize=size-1;bytes[5]=(bytes[5]!&0xfc)|(fsize>>12);bytes[6]=(fsize>>4)&255;bytes[7]=(bytes[7]!&0x0f)|((fsize&15)<<4);
 if(!o.exss)return bytes;
 // A 4-byte aligned EXSS block: sync, user bits, index 0, narrow header (8-bit size, 16-bit frame size), filler.
 const coreAligned=(size+3)&~3,exssSize=64+4*rng.int(8),out=new Uint8Array(coreAligned+exssSize);out.set(bytes);
 const e=new BitWriter();e.put(0x64582025,32);e.put(rng.int(256),8);e.put(0,2);e.put(0,1);e.put(15,8);e.put(exssSize-1,16);
 const head=e.finish();out.set(head,coreAligned);
 for(let i=coreAligned+head.length;i<out.length;i++)out[i]=rng.int(256);
 return out;
}
/** 16-bit little-endian representation (byte pairs swapped; an odd tail byte is padded). */
export function dtsToLe(be:Uint8Array):Uint8Array{const out=new Uint8Array(be.length+(be.length&1));for(let i=0;i<be.length;i+=2){out[i]=be[i+1]??0;out[i+1]=be[i]!;}return out;}
/** 14-bit representation of a stream of big-endian core frames: each frame's bits in 14-bit words, sign-extended to
 * 16 bits, big- or little-endian. frameSizes lists each frame's byte size in the source. */
export function dtsTo14(be:Uint8Array,frameSizes:readonly number[],littleEndian:boolean):Uint8Array{
 const out:number[]=[];let at=0;
 for(const size of frameSizes){
  const bits=size*8,words=Math.ceil(bits/14);
  for(let k=0;k<words;k++){
   let v=0;for(let b=0;b<14;b++){const bit=k*14+b,byte=be[at+(bit>>3)]??0;v=(v<<1)|(bit<bits?(byte>>(7-(bit&7)))&1:0);}
   const word=(v&0x2000?v|0xc000:v)&0xffff;
   if(littleEndian)out.push(word&255,word>>8);else out.push(word>>8,word&255);
  }
  at+=size;
 }
 return Uint8Array.from(out);
}
/** Byte sizes of the core frames of a big-endian stream (FSIZE + 1 each; no extension substreams). */
export function dtsFrameSizes(be:Uint8Array):number[]{
 const sizes:number[]=[];let at=0;
 while(at+8<=be.length){
  if(be[at]!==0x7f||be[at+1]!==0xfe||be[at+2]!==0x80||be[at+3]!==0x01)throw new Error('not a core frame at '+at);
  const size=(((be[at+5]!&3)<<12)|(be[at+6]!<<4)|(be[at+7]!>>4))+1;sizes.push(size);at+=size;
 }
 return sizes;
}
