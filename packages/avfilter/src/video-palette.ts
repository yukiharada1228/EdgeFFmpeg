// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/palette.c, vf_palettegen.c and vf_paletteuse.c
// (Copyright (c) 2015 Stupeflix, Copyright (c) 2022 Clément Bœsch). See ../NOTICE-PALETTE.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {avQsort,libcQsort} from './palette-sort.js';
const K=65535,K2=K*K,P=511;
/** C int64 division, truncating toward zero, exact for operands below 2^53. */
export function cdiv(a:number,b:number):number{
 let q=Math.trunc(a/b);const r=a-q*b;
 // The double quotient can round across an integer; the exact remainder corrects it (b > 0 here).
 if(r!==0&&(r<0)!==(a<0))q+=a<0?1:-1;
 else if(Math.abs(r)>=Math.abs(b))q+=(r<0)===(b<0)?1:-1;
 return q;
}
/**
 * C "%f" of a finite non-negative double: the exact binary value rounded half-to-even to six
 * decimals (Number#toFixed rounds exact binary ties such as 0.0078125 away from zero).
 */
export function cPrintfF(value:number):string{
 const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);
 const high=view.getUint32(0),low=view.getUint32(4),exponentBits=(high>>>20)&0x7ff;
 let mantissa=(BigInt(high&0xfffff)<<32n)|BigInt(low),exponent:number;
 if(exponentBits===0)exponent=-1074;else{mantissa|=1n<<52n;exponent=exponentBits-1075;}
 let scaled:bigint;
 if(exponent>=0)scaled=(mantissa<<BigInt(exponent))*1000000n;
 else{
  const numerator=mantissa*1000000n,denominator=1n<<BigInt(-exponent);
  scaled=numerator/denominator;const twice=(numerator-scaled*denominator)*2n;
  if(twice>denominator||(twice===denominator&&(scaled&1n)===1n))scaled++;
 }
 const digits=scaled.toString().padStart(7,'0');
 return digits.slice(0,-6)+'.'+digits.slice(-6);
}
const srgb2linear=Uint16Array.from([
 0x0000,0x0014,0x0028,0x003c,0x0050,0x0063,0x0077,0x008b,0x009f,0x00b3,0x00c7,0x00db,0x00f1,0x0108,0x0120,0x0139,
 0x0154,0x016f,0x018c,0x01ab,0x01ca,0x01eb,0x020e,0x0232,0x0257,0x027d,0x02a5,0x02ce,0x02f9,0x0325,0x0353,0x0382,
 0x03b3,0x03e5,0x0418,0x044d,0x0484,0x04bc,0x04f6,0x0532,0x056f,0x05ad,0x05ed,0x062f,0x0673,0x06b8,0x06fe,0x0747,
 0x0791,0x07dd,0x082a,0x087a,0x08ca,0x091d,0x0972,0x09c8,0x0a20,0x0a79,0x0ad5,0x0b32,0x0b91,0x0bf2,0x0c55,0x0cba,
 0x0d20,0x0d88,0x0df2,0x0e5e,0x0ecc,0x0f3c,0x0fae,0x1021,0x1097,0x110e,0x1188,0x1203,0x1280,0x1300,0x1381,0x1404,
 0x1489,0x1510,0x159a,0x1625,0x16b2,0x1741,0x17d3,0x1866,0x18fb,0x1993,0x1a2c,0x1ac8,0x1b66,0x1c06,0x1ca7,0x1d4c,
 0x1df2,0x1e9a,0x1f44,0x1ff1,0x20a0,0x2150,0x2204,0x22b9,0x2370,0x242a,0x24e5,0x25a3,0x2664,0x2726,0x27eb,0x28b1,
 0x297b,0x2a46,0x2b14,0x2be3,0x2cb6,0x2d8a,0x2e61,0x2f3a,0x3015,0x30f2,0x31d2,0x32b4,0x3399,0x3480,0x3569,0x3655,
 0x3742,0x3833,0x3925,0x3a1a,0x3b12,0x3c0b,0x3d07,0x3e06,0x3f07,0x400a,0x4110,0x4218,0x4323,0x4430,0x453f,0x4651,
 0x4765,0x487c,0x4995,0x4ab1,0x4bcf,0x4cf0,0x4e13,0x4f39,0x5061,0x518c,0x52b9,0x53e9,0x551b,0x5650,0x5787,0x58c1,
 0x59fe,0x5b3d,0x5c7e,0x5dc2,0x5f09,0x6052,0x619e,0x62ed,0x643e,0x6591,0x66e8,0x6840,0x699c,0x6afa,0x6c5b,0x6dbe,
 0x6f24,0x708d,0x71f8,0x7366,0x74d7,0x764a,0x77c0,0x7939,0x7ab4,0x7c32,0x7db3,0x7f37,0x80bd,0x8246,0x83d1,0x855f,
 0x86f0,0x8884,0x8a1b,0x8bb4,0x8d50,0x8eef,0x9090,0x9235,0x93dc,0x9586,0x9732,0x98e2,0x9a94,0x9c49,0x9e01,0x9fbb,
 0xa179,0xa339,0xa4fc,0xa6c2,0xa88b,0xaa56,0xac25,0xadf6,0xafca,0xb1a1,0xb37b,0xb557,0xb737,0xb919,0xbaff,0xbce7,
 0xbed2,0xc0c0,0xc2b1,0xc4a5,0xc69c,0xc895,0xca92,0xcc91,0xce94,0xd099,0xd2a1,0xd4ad,0xd6bb,0xd8cc,0xdae0,0xdcf7,
 0xdf11,0xe12e,0xe34e,0xe571,0xe797,0xe9c0,0xebec,0xee1b,0xf04d,0xf282,0xf4ba,0xf6f5,0xf933,0xfb74,0xfdb8,0xffff,
]);
const linear2srgb=Uint8Array.from([
 0x00,0x06,0x0d,0x12,0x16,0x19,0x1c,0x1f,0x22,0x24,0x26,0x28,0x2a,0x2c,0x2e,0x30,0x32,0x33,0x35,0x36,0x38,0x39,0x3b,0x3c,0x3d,0x3e,0x40,0x41,0x42,0x43,0x45,0x46,
 0x47,0x48,0x49,0x4a,0x4b,0x4c,0x4d,0x4e,0x4f,0x50,0x51,0x52,0x53,0x54,0x55,0x56,0x56,0x57,0x58,0x59,0x5a,0x5b,0x5b,0x5c,0x5d,0x5e,0x5f,0x5f,0x60,0x61,0x62,0x62,
 0x63,0x64,0x65,0x65,0x66,0x67,0x67,0x68,0x69,0x6a,0x6a,0x6b,0x6c,0x6c,0x6d,0x6e,0x6e,0x6f,0x6f,0x70,0x71,0x71,0x72,0x73,0x73,0x74,0x74,0x75,0x76,0x76,0x77,0x77,
 0x78,0x79,0x79,0x7a,0x7a,0x7b,0x7b,0x7c,0x7d,0x7d,0x7e,0x7e,0x7f,0x7f,0x80,0x80,0x81,0x81,0x82,0x82,0x83,0x84,0x84,0x85,0x85,0x86,0x86,0x87,0x87,0x88,0x88,0x89,
 0x89,0x8a,0x8a,0x8b,0x8b,0x8c,0x8c,0x8c,0x8d,0x8d,0x8e,0x8e,0x8f,0x8f,0x90,0x90,0x91,0x91,0x92,0x92,0x93,0x93,0x93,0x94,0x94,0x95,0x95,0x96,0x96,0x97,0x97,0x97,
 0x98,0x98,0x99,0x99,0x9a,0x9a,0x9a,0x9b,0x9b,0x9c,0x9c,0x9c,0x9d,0x9d,0x9e,0x9e,0x9f,0x9f,0x9f,0xa0,0xa0,0xa1,0xa1,0xa1,0xa2,0xa2,0xa3,0xa3,0xa3,0xa4,0xa4,0xa5,
 0xa5,0xa5,0xa6,0xa6,0xa6,0xa7,0xa7,0xa8,0xa8,0xa8,0xa9,0xa9,0xa9,0xaa,0xaa,0xab,0xab,0xab,0xac,0xac,0xac,0xad,0xad,0xae,0xae,0xae,0xaf,0xaf,0xaf,0xb0,0xb0,0xb0,
 0xb1,0xb1,0xb1,0xb2,0xb2,0xb3,0xb3,0xb3,0xb4,0xb4,0xb4,0xb5,0xb5,0xb5,0xb6,0xb6,0xb6,0xb7,0xb7,0xb7,0xb8,0xb8,0xb8,0xb9,0xb9,0xb9,0xba,0xba,0xba,0xbb,0xbb,0xbb,
 0xbc,0xbc,0xbc,0xbd,0xbd,0xbd,0xbe,0xbe,0xbe,0xbf,0xbf,0xbf,0xc0,0xc0,0xc0,0xc1,0xc1,0xc1,0xc1,0xc2,0xc2,0xc2,0xc3,0xc3,0xc3,0xc4,0xc4,0xc4,0xc5,0xc5,0xc5,0xc6,
 0xc6,0xc6,0xc6,0xc7,0xc7,0xc7,0xc8,0xc8,0xc8,0xc9,0xc9,0xc9,0xc9,0xca,0xca,0xca,0xcb,0xcb,0xcb,0xcc,0xcc,0xcc,0xcc,0xcd,0xcd,0xcd,0xce,0xce,0xce,0xce,0xcf,0xcf,
 0xcf,0xd0,0xd0,0xd0,0xd0,0xd1,0xd1,0xd1,0xd2,0xd2,0xd2,0xd2,0xd3,0xd3,0xd3,0xd4,0xd4,0xd4,0xd4,0xd5,0xd5,0xd5,0xd6,0xd6,0xd6,0xd6,0xd7,0xd7,0xd7,0xd7,0xd8,0xd8,
 0xd8,0xd9,0xd9,0xd9,0xd9,0xda,0xda,0xda,0xda,0xdb,0xdb,0xdb,0xdc,0xdc,0xdc,0xdc,0xdd,0xdd,0xdd,0xdd,0xde,0xde,0xde,0xde,0xdf,0xdf,0xdf,0xe0,0xe0,0xe0,0xe0,0xe1,
 0xe1,0xe1,0xe1,0xe2,0xe2,0xe2,0xe2,0xe3,0xe3,0xe3,0xe3,0xe4,0xe4,0xe4,0xe4,0xe5,0xe5,0xe5,0xe5,0xe6,0xe6,0xe6,0xe6,0xe7,0xe7,0xe7,0xe7,0xe8,0xe8,0xe8,0xe8,0xe9,
 0xe9,0xe9,0xe9,0xea,0xea,0xea,0xea,0xeb,0xeb,0xeb,0xeb,0xec,0xec,0xec,0xec,0xed,0xed,0xed,0xed,0xee,0xee,0xee,0xee,0xef,0xef,0xef,0xef,0xef,0xf0,0xf0,0xf0,0xf0,
 0xf1,0xf1,0xf1,0xf1,0xf2,0xf2,0xf2,0xf2,0xf3,0xf3,0xf3,0xf3,0xf3,0xf4,0xf4,0xf4,0xf4,0xf5,0xf5,0xf5,0xf5,0xf6,0xf6,0xf6,0xf6,0xf6,0xf7,0xf7,0xf7,0xf7,0xf8,0xf8,
 0xf8,0xf8,0xf9,0xf9,0xf9,0xf9,0xf9,0xfa,0xfa,0xfa,0xfa,0xfb,0xfb,0xfb,0xfb,0xfb,0xfc,0xfc,0xfc,0xfc,0xfd,0xfd,0xfd,0xfd,0xfd,0xfe,0xfe,0xfe,0xfe,0xff,0xff,0xff,
]);
/** ff_linear_int_to_srgb_u8. */
export function linearIntToSrgb(x:number):number{
 if(x<=0)return 0;if(x>=K)return 255;
 const xP=x*P,i=Math.trunc(xP/K),m=xP-i*K,y0=linear2srgb[i]!,y1=linear2srgb[i+1]!;
 return Math.trunc((m*(y1-y0)+32767)/K)+y0;
}
/** cbrt01_int: cubic initial approximation and two Halley iterations in int64. */
function cbrt01(x:number):number{
 if(x<=0)return 0;if(x>=K)return K;
 let u=cdiv(x*(cdiv(x*(x-144107),K)+132114),K)+14379;
 for(let i=0;i<2;i++){
  const u3=u*u*u,den=x+cdiv(2*u3+cdiv(K2,2),K2);
  // u*(2x + round(u3/K2)) stays below 2^53 for u <= K.
  u=cdiv(u*(2*x+cdiv(u3+cdiv(K2,2),K2))+cdiv(den,2),den);
 }
 return u;
}
const divRound=(a:number,b:number)=>(a<0)!==(b<0)&&a!==0?cdiv(a-cdiv(b,2),b):cdiv(a+cdiv(b,2),b);
export interface Lab {readonly L:number;readonly a:number;readonly b:number}
/** ff_srgb_u8_to_oklab_int on the low 24 bits of an 0xAARRGGBB value. */
export function srgbToOklab(srgb:number):Lab{
 const r=srgb2linear[srgb>>>16&255]!,g=srgb2linear[srgb>>>8&255]!,b=srgb2linear[srgb&255]!;
 const l=cdiv(27015*r+35149*g+3372*b+32767,K),m=cdiv(13887*r+44610*g+7038*b+32767,K),s=cdiv(5787*r+18462*g+41286*b+32767,K);
 const l_=cbrt01(l),m_=cbrt01(m),s_=cbrt01(s);
 return {L:divRound(13792*l_+52010*m_-267*s_,K),a:divRound(129628*l_-159158*m_+29530*s_,K),b:divRound(1698*l_+51299*m_-52997*s_,K)};
}
/** ff_oklab_int_to_srgb_u8: 0x00RRGGBB. l_^3 is computed in BigInt when it could leave the exact double range. */
export function oklabToSrgb(c:Lab):number{
 const l_=c.L+divRound(25974*c.a,K)+divRound(14143*c.b,K),m_=c.L+divRound(-6918*c.a,K)+divRound(-4185*c.b,K),s_=c.L+divRound(-5864*c.a,K)+divRound(-84638*c.b,K);
 const cube=(v:number)=>Math.abs(v)<200000?cdiv(v*v*v,K2):Number(BigInt(v)*BigInt(v)*BigInt(v)/BigInt(K2));
 const int32=(v:number)=>v|0,l=int32(cube(l_)),m=int32(cube(m_)),s=int32(cube(s_));
 const r=linearIntToSrgb(int32(cdiv(267169*l-216771*m+15137*s+32767,K))),g=linearIntToSrgb(int32(cdiv(-83127*l+171030*m-22368*s+32767,K))),b=linearIntToSrgb(int32(cdiv(-275*l-46099*m+111909*s+32767,K)));
 return (r<<16|g<<8|b)>>>0;
}
/** ff_lowbias32. */
export function lowbias32(x:number):number{
 x=(x^x>>>16)>>>0;x=Math.imul(x,0x7feb352d)>>>0;x=(x^x>>>15)>>>0;x=Math.imul(x,0x846ca68b)>>>0;x=(x^x>>>16)>>>0;return x;
}
const diffSign=(a:number,b:number)=>(a>b?1:0)-(a<b?1:0);
/** Reads the packed bgra (AV_PIX_FMT_RGB32 on little-endian) pixels of a frame as 0xAARRGGBB values. */
export function framePixels(frame:VideoFrameData):Uint32Array{
 const {width,height}=frame,out=new Uint32Array(width*height),data=frame.planes[0]!,stride=frame.linesizes[0]!;
 for(let y=0;y<height;y++){let i=y*stride;for(let x=0;x<width;x++,i+=4)out[y*width+x]=(data[i+3]!<<24|data[i+2]!<<16|data[i+1]!<<8|data[i]!)>>>0;}
 return out;
}
/** A bgra frame of 0xAARRGGBB values. */
export function bgraFrame(pixels:Uint32Array,width:number,height:number,pts:VideoFrameData['pts'],metadata:Record<string,unknown>):VideoFrameData{
 const bytes=new Uint8Array(width*height*4);for(let i=0;i<pixels.length;i++){const v=pixels[i]!;bytes[4*i]=v&255;bytes[4*i+1]=v>>>8&255;bytes[4*i+2]=v>>>16&255;bytes[4*i+3]=v>>>24;}
 return {width,height,pixelFormat:'bgra',planes:[bytes],linesizes:[width*4],pts,metadata};
}

// ---------------------------------------------------------------------------------------------- palettegen

export type PalettegenStatsMode='full'|'diff'|'single';
export interface PalettegenSettings {readonly maxColors:number;readonly reserveTransparent:boolean;readonly transparencyColor:readonly [number,number,number,number];readonly statsMode:PalettegenStatsMode}
interface ColorRef {readonly color:number;readonly L:number;readonly a:number;readonly b:number;count:number}
interface RangeBox {color:number;L:number;a:number;b:number;majorAxis:number;weight:number;cutScore:bigint;start:number;len:number;sortedBy:number}
const HIST_SIZE=1<<15;
type RefCmp=(a:ColorRef,b:ColorRef)=>number;
const makeCmp=(k0:'L'|'a'|'b',k1:'L'|'a'|'b',k2:'L'|'a'|'b'):RefCmp=>(x,y)=>{const c0=diffSign(x[k0],y[k0]),c1=diffSign(x[k1],y[k1]),c2=diffSign(x[k2],y[k2]);return c0?c0:c1?c1:c2;};
/** cmp_funcs indexed by ID_XYZ, ID_XZY, ID_ZXY, ID_YXZ, ID_ZYX, ID_YZX. */
const refComparators:readonly RefCmp[]=[makeCmp('L','a','b'),makeCmp('L','b','a'),makeCmp('b','L','a'),makeCmp('a','L','b'),makeCmp('b','a','L'),makeCmp('a','b','L')];
function sort3id(x:bigint,y:bigint,z:bigint):number{
 if(x>=y){if(y>=z)return 0;if(x>=z)return 1;return 2;}
 if(x>=z)return 3;if(y>=z)return 5;return 4;
}
/**
 * The palettegen filter state (vf_palettegen.c): a 2^15-bucket lowbias32 hash of the 32-bit colours, the Heckbert median
 * cut in integer OkLab with the reference C library qsort, and the 16x16 RGB32 palette frame.
 */
export class PaletteGenerator {
 private histogram:(ColorRef[]|undefined)[]=new Array(HIST_SIZE);private nbRefs=0;private previous:Uint32Array|null=null;private pushed=false;
 /** Bytes of retained colour references and the diff-mode previous frame, for state accounting. */
 get stateBytes():number{return this.nbRefs*48+(this.previous?this.previous.length*4:0);}
 get colors():number{return this.nbRefs;}
 constructor(private readonly settings:PalettegenSettings){}
 private inc(color:number):number{
  const hash=lowbias32(color)&(HIST_SIZE-1);let node=this.histogram[hash];
  if(node)for(const e of node)if(e.color===color){e.count++;return 0;}
  if(!node)node=this.histogram[hash]=[];
  node.push({color,...srgbToOklab(color),count:1});return 1;
 }
 /** filter_frame: returns the palette of this frame in single mode, otherwise null. */
 push(frame:VideoFrameData,signal?:AbortSignal):VideoFrameData|null{
  if(frame.pixelFormat!=='bgra')throw new Error('palettegen requires bgra frames');
  const pixels=framePixels(frame);let added=0;
  if(this.previous){const p=this.previous;if(p.length!==pixels.length)throw new Error('palettegen diff mode requires a constant frame size');for(let i=0;i<pixels.length;i++){if((i&65535)===0)signal?.throwIfAborted();if(p[i]!==pixels[i])added+=this.inc(p[i]!);}}
  else for(let i=0;i<pixels.length;i++){if((i&65535)===0)signal?.throwIfAborted();added+=this.inc(pixels[i]!);}
  this.nbRefs+=added;
  if(this.settings.statsMode==='diff')this.previous=pixels;
  else if(this.settings.statsMode==='single'&&this.nbRefs>0){
   const out=this.palette(frame.pts,signal);
   this.histogram=new Array(HIST_SIZE);this.nbRefs=0;return out;
  }
  return null;
 }
 /** request_frame at EOF: the stream palette, once, when any colour was seen outside single mode. */
 end(signal?:AbortSignal):VideoFrameData|null{
  if(this.pushed||!this.nbRefs||this.settings.statsMode==='single')return null;
  this.pushed=true;return this.palette({value:0n,timeBase:{num:1n,den:1n}},signal);
 }
 /** get_palette_frame; pts replaces out->pts (0 at EOF, the input pts in single mode). The caller restamps the EOF palette in its link time base. */
 private palette(pts:VideoFrameData['pts'],signal?:AbortSignal):VideoFrameData{
  const refs:ColorRef[]=[];for(let j=0;j<HIST_SIZE;j++){const node=this.histogram[j];if(node)for(const e of node)refs.push(e);}
  const boxes:RangeBox[]=[],limit=this.settings.maxColors-(this.settings.reserveTransparent?1:0);
  const stats=(box:RangeBox)=>{
   let sL=0,sa=0,sb=0,weight=0;
   for(let i=box.start;i<box.start+box.len;i++){const r=refs[i]!;sL+=r.L*r.count;sa+=r.a*r.count;sb+=r.b*r.count;weight+=r.count;}
   if(!Number.isSafeInteger(sL)||!Number.isSafeInteger(sa)||!Number.isSafeInteger(sb)||!Number.isSafeInteger(weight))throw new Error('palettegen colour statistics exceed the exact integer range');
   box.weight=weight;box.L=cdiv(sL,weight);box.a=cdiv(sa,weight);box.b=cdiv(sb,weight);
   let e0=0n,e1=0n,e2=0n,n0=0,n1=0,n2=0;
   for(let i=box.start;i<box.start+box.len;i++){
    const r=refs[i]!,dL=r.L-box.L,da=r.a-box.a,db=r.b-box.b,t0=dL*dL*r.count,t1=da*da*r.count,t2=db*db*r.count;
    if(Number.isSafeInteger(t0)&&Number.isSafeInteger(n0+t0))n0+=t0;else{e0+=BigInt(n0)+BigInt(dL*dL)*BigInt(r.count);n0=0;}
    if(Number.isSafeInteger(t1)&&Number.isSafeInteger(n1+t1))n1+=t1;else{e1+=BigInt(n1)+BigInt(da*da)*BigInt(r.count);n1=0;}
    if(Number.isSafeInteger(t2)&&Number.isSafeInteger(n2+t2))n2+=t2;else{e2+=BigInt(n2)+BigInt(db*db)*BigInt(r.count);n2=0;}
   }
   e0+=BigInt(n0);e1+=BigInt(n1);e2+=BigInt(n2);
   box.majorAxis=sort3id(e0,e1,e2);box.cutScore=e0>e1?(e0>e2?e0:e2):(e1>e2?e1:e2);
  };
  const first:RangeBox={color:0,L:0,a:0,b:0,majorAxis:0,weight:0,cutScore:0n,start:0,len:refs.length,sortedBy:-1};
  stats(first);boxes.push(first);let box:RangeBox|null=first;
  while(box&&box.len>1){
   signal?.throwIfAborted();
   if(box.sortedBy!==box.majorAxis){libcQsort(refs,box.start,box.len,refComparators[box.majorAxis]!);box.sortedBy=box.majorAxis;}
   const median=Math.floor((box.weight+1)/2);let weight=0,i:number;
   for(i=box.start;i<box.start+box.len-2;i++){weight+=refs[i]!.count;if(weight>median)break;}
   const next:RangeBox={color:0,L:0,a:0,b:0,majorAxis:0,weight:0,cutScore:0n,start:i+1,len:0,sortedBy:box.sortedBy};
   next.len=box.start+box.len-next.start;box.len-=next.len;boxes.push(next);stats(box);stats(next);
   // get_next_box_id_to_split
   box=null;
   if(boxes.length!==limit){let best=-1n;for(const candidate of boxes)if(candidate.len>=2&&candidate.cutScore>best){box=candidate;best=candidate.cutScore;}}
  }
  for(const entry of boxes)entry.color=(0xff000000|oklabToSrgb(entry))>>>0;
  libcQsort(boxes,0,boxes.length,(x,y)=>diffSign(x.color,y.color));
  const pal=new Uint32Array(256);let last=0;
  for(let k=0;k<256;k++){if(k<boxes.length){pal[k]=boxes[k]!.color;last=pal[k]!;}else pal[k]=last;}
  if(this.settings.reserveTransparent){const [r,g,b]=this.settings.transparencyColor;pal[255]=(r<<16|g<<8|b)>>>0;}
  // ff_get_video_buffer gives the output link's 1:1 aspect; the ratio is set_colorquant_ratio_meta's "%f".
  return bgraFrame(pal,16,16,pts,{sampleAspectRatio:Object.freeze({num:1n,den:1n}),'lavfi.color_quant_ratio':cPrintfF(boxes.length/refs.length)});
 }
}

// ---------------------------------------------------------------------------------------------- paletteuse

export type PaletteuseDither='none'|'bayer'|'heckbert'|'floyd_steinberg'|'sierra2'|'sierra2_4a'|'sierra3'|'burkes'|'atkinson';
export interface PaletteuseSettings {readonly dither:PaletteuseDither;readonly bayerScale:number;readonly diffMode:'none'|'rectangle';readonly newPalette:boolean;readonly alphaThreshold:number}
interface ColorNode {srgb:number;lab:[number,number,number];paletteId:number;split:number;left:number;right:number}
const INT32_MAX=2147483647,INT_MAX=2147483647;
/** dither_value: the 8x8 Bayer index permutation. */
const ditherValue=(p:number)=>{const q=p^(p>>3);return (p&4)>>2|(q&4)>>1|(p&2)<<1|(q&2)<<2|(p&1)<<4|(q&1)<<5;};
const clip8=(v:number)=>v<0?0:v>255?255:v;
const ditherColor=(px:number,er:number,eg:number,eb:number,scale:number,shift:number)=>{
 const d=1<<shift;
 return ((px&0xff000000)|clip8((px>>>16&255)+Math.trunc(er*scale/d))<<16|clip8((px>>>8&255)+Math.trunc(eg*scale/d))<<8|clip8((px&255)+Math.trunc(eb*scale/d)))>>>0;
};
/**
 * The paletteuse filter state (vf_paletteuse.c): the 3-D tree over the loaded palette (AV_QSORT medians), the nearest
 * colour search with the alpha threshold, the colour cache, the nine dithering modes and the rectangle difference mode.
 */
export class PaletteUser {
 private readonly palette=new Uint32Array(256);private map:ColorNode[]=[];private cache=new Map<number,number>();private transparencyIndex=-1;private loaded=false;
 private readonly ordered=new Int32Array(64);private lastIn:Uint32Array|null=null;private lastOut:Uint8Array|null=null;
 constructor(private readonly settings:PaletteuseSettings){
  if(settings.dither==='bayer'){const delta=1<<(5-settings.bayerScale);for(let i=0;i<64;i++)this.ordered[i]=(ditherValue(i)>>settings.bayerScale)-delta;}
 }
 get stateBytes():number{return 256*4+256*64+this.cache.size*16+(this.lastIn?this.lastIn.length*5:0);}
 /** load_palette + load_colormap. */
 private load(paletteFrame:VideoFrameData):void{
  if(paletteFrame.pixelFormat!=='bgra'||paletteFrame.width*paletteFrame.height!==256)throw new Error(`Palette input must contain exactly 256 pixels. Specified input has ${paletteFrame.width}x${paletteFrame.height}=${paletteFrame.width*paletteFrame.height} pixels`);
  const pixels=framePixels(paletteFrame);
  this.transparencyIndex=-1;
  if(this.settings.newPalette){this.palette.fill(0);this.map=[];this.cache=new Map();}
  for(let i=0;i<256;i++){this.palette[i]=pixels[i]!;if(pixels[i]!>>>24<this.settings.alphaThreshold)this.transparencyIndex=i;}
  const used=new Uint8Array(256);
  const palette=Array.from(this.palette);
  if(this.transparencyIndex>=0){const t=palette[this.transparencyIndex]!;palette[this.transparencyIndex]=palette[255]!;palette[255]=t;}
  libcQsort(palette,0,256-(this.transparencyIndex>=0?1:0),(x,y)=>(x&0xffffff)-(y&0xffffff));
  this.palette.set(palette);
  let last=0;
  for(let i=0;i<256;i++){const c=this.palette[i]!;if(i!==0&&c===last){used[i]=1;continue;}last=c;if(c>>>24<this.settings.alphaThreshold){used[i]=1;continue;}}
  const map:ColorNode[]=[];
  const insert=(box:{min:[number,number,number];max:[number,number,number]}):number=>{
   // get_next_color
   const rmin=[0xffff,0xffff,0xffff],rmax=[-0xffff,-0xffff,-0xffff],tmp:{value:[number,number,number];id:number}[]=[];
   for(let i=0;i<256;i++){
    const c=this.palette[i]!,lab=srgbToOklab(c),v:[number,number,number]=[lab.L,lab.a,lab.b];
    if(used[i]||c>>>24!==0xff||v[0]<box.min[0]||v[1]<box.min[1]||v[2]<box.min[2]||v[0]>box.max[0]||v[1]>box.max[1]||v[2]>box.max[2])continue;
    for(let k=0;k<3;k++){if(v[k]!<rmin[k]!)rmin[k]=v[k]!;if(v[k]!>rmax[k]!)rmax[k]=v[k]!;}
    tmp.push({value:v,id:i});
   }
   if(!tmp.length)return -1;
   const wL=rmax[0]!-rmin[0]!,wa=rmax[1]!-rmin[1]!,wb=rmax[2]!-rmin[2]!;let longest=0;
   if(wb>=wL&&wb>=wa)longest=2;if(wa>=wL&&wa>=wb)longest=1;if(wL>=wa&&wL>=wb)longest=0;
   avQsort(tmp,0,tmp.length,(x,y)=>diffSign(x.value[longest]!,y.value[longest]!));
   const id=tmp[tmp.length>>1]!.id;
   const cur=map.length,lab=srgbToOklab(this.palette[id]!),node:ColorNode={srgb:this.palette[id]!,lab:[lab.L,lab.a,lab.b],paletteId:id,split:longest,left:-1,right:-1};map.push(node);used[id]=1;
   const box1={min:[...box.min] as [number,number,number],max:[...box.max] as [number,number,number]},box2={min:[...box.min] as [number,number,number],max:[...box.max] as [number,number,number]};
   const value=node.lab[longest]!;box1.max[longest]=value;box2.min[longest]=Math.min(value+1,0xffff);
   const left=insert(box1);let right=-1;if(box2.min[longest]!<=box2.max[longest]!)right=insert(box2);
   node.left=left;node.right=right;return cur;
  };
  insert({min:[-0xffff,-0xffff,-0xffff],max:[0xffff,0xffff,0xffff]});
  // Native then searches a zeroed node 0 whose children are both node 0 and never returns.
  if(!map.length)throw new Error('paletteuse palettes without an opaque colour are not implemented');
  this.map=map;
  if(!this.settings.newPalette)this.loaded=true;
 }
 private distance(target:{srgb:number;lab:readonly number[]},node:ColorNode):number{
  const t=this.settings.alphaThreshold,aa=target.srgb>>>24,ab=node.srgb>>>24;
  if(aa<t&&ab<t)return 0;
  if(aa>=t&&ab>=t){const dL=target.lab[0]!-node.lab[0],da=target.lab[1]!-node.lab[1],db=target.lab[2]!-node.lab[2];return Math.min(dL*dL+da*da+db*db,INT32_MAX-1);}
  return INT32_MAX-1;
 }
 private nearest(color:number):number{
  const lab=srgbToOklab(color),target={srgb:color,lab:[lab.L,lab.a,lab.b]},best={pos:-1,dist:INT_MAX};
  const visit=(pos:number)=>{
   const node=this.map[pos]!,d=this.distance(target,node);
   if(d<best.dist){best.pos=pos;best.dist=d;}
   if(node.left!==-1||node.right!==-1){
    const dx=target.lab[node.split]!-node.lab[node.split]!;
    const [nearer,further]=dx<=0?[node.left,node.right]:[node.right,node.left];
    if(nearer!==-1)visit(nearer);
    if(further!==-1&&dx*dx<best.dist)visit(further);
   }
  };
  visit(0);return this.map[best.pos]!.paletteId;
 }
 /** color_get. */
 private get(color:number):number{
  if(color>>>24<this.settings.alphaThreshold&&this.transparencyIndex>=0)return this.transparencyIndex;
  const known=this.cache.get(color);if(known!==undefined)return known;
  const id=this.nearest(color);this.cache.set(color,id);return id;
 }
 /** load_apply_palette: one output pal8 frame for a main frame and the current palette frame. */
 apply(main:VideoFrameData,paletteFrame:VideoFrameData,signal?:AbortSignal):VideoFrameData{
  if(main.pixelFormat!=='bgra')throw new Error('paletteuse requires bgra frames');
  if(!this.loaded)this.load(paletteFrame);
  const {width,height}=main,src=framePixels(main),original=src.slice(),dst=new Uint8Array(width*height);
  let x0=0,y0=0,w=width,h=height;
  const prev=this.lastIn,prevOut=this.lastOut;
  if(prev&&prevOut&&this.settings.diffMode==='rectangle'){
   if(prev.length!==src.length)throw new Error('paletteuse diff_mode=rectangle requires a constant frame size');
   let xEnd=width-1,yEnd=height-1;
   const rowSame=(y:number)=>{for(let x=0;x<width;x++)if(prev[y*width+x]!==src[y*width+x])return false;return true;};
   const copyRow=(y:number,from:number,length:number)=>dst.set(prevOut.subarray(y*width+from,y*width+from+length),y*width+from);
   while(y0<yEnd&&rowSame(y0)){copyRow(y0,0,width);y0++;}
   while(yEnd>y0&&rowSame(yEnd)){copyRow(yEnd,0,width);yEnd--;}
   h=yEnd+1-y0;
   const colSame=(x:number)=>{for(let y=y0;y<=yEnd;y++)if(prev[y*width+x]!==src[y*width+x])return false;return true;};
   while(x0<xEnd&&colSame(x0))x0++;
   while(xEnd>x0&&colSame(xEnd))xEnd--;
   w=xEnd+1-x0;
   if(x0)for(let y=y0;y<=yEnd;y++)copyRow(y,0,x0);
   if(xEnd!==width-1)for(let y=y0;y<=yEnd;y++)copyRow(y,xEnd+1,width-1-xEnd);
  }
  this.setFrame(src,dst,width,x0,y0,w,h,signal);
  this.lastIn=original;this.lastOut=dst;
  const pal=new Uint8Array(1024);for(let i=0;i<256;i++){const v=this.palette[i]!;pal[4*i]=v&255;pal[4*i+1]=v>>>8&255;pal[4*i+2]=v>>>16&255;pal[4*i+3]=v>>>24;}
  return {width,height,pixelFormat:'pal8',planes:[dst,pal],linesizes:[width,1024],pts:main.pts,metadata:{...main.metadata}};
 }
 private error(c:number):{readonly index:number;readonly er:number;readonly eg:number;readonly eb:number}{
  const index=this.get(c),d=this.palette[index]!;
  if(index===this.transparencyIndex)return {index,er:0,eg:0,eb:0};
  return {index,er:(c>>>16&255)-(d>>>16&255),eg:(c>>>8&255)-(d>>>8&255),eb:(c&255)-(d&255)};
 }
 /** set_frame over the processing window; src is modified in place by error diffusion. */
 private setFrame(src:Uint32Array,dst:Uint8Array,stride:number,xStart:number,yStart:number,width:number,height:number,signal?:AbortSignal):void{
  const w=width+xStart,h=height+yStart,mode=this.settings.dither;
  for(let y=yStart;y<h;y++){
   signal?.throwIfAborted();const row=y*stride,below=row+stride,below2=row+2*stride;
   for(let x=xStart;x<w;x++){
    const i=row+x;
    if(mode==='bayer'){
     const d=this.ordered[(y&7)<<3|(x&7)]!,px=src[i]!;
     dst[i]=this.get(((px>>>24)<<24|clip8((px>>>16&255)+d)<<16|clip8((px>>>8&255)+d)<<8|clip8((px&255)+d))>>>0);
     continue;
    }
    if(mode==='none'){dst[i]=this.get(src[i]!);continue;}
    const {index,er,eg,eb}=this.error(src[i]!);dst[i]=index;
    const right=x<w-1,down=y<h-1,left=x>xStart,right2=x<w-2,left2=x>xStart+1,down2=y<h-2;
    const add=(j:number,scale:number,shift:number)=>{src[j]=ditherColor(src[j]!,er,eg,eb,scale,shift);};
    switch(mode){
     case 'heckbert':
      if(right)add(i+1,3,3);if(down)add(below+x,3,3);if(right&&down)add(below+x+1,2,3);break;
     case 'floyd_steinberg':
      if(right)add(i+1,7,4);if(left&&down)add(below+x-1,3,4);if(down)add(below+x,5,4);if(right&&down)add(below+x+1,1,4);break;
     case 'sierra2':
      if(right)add(i+1,4,4);if(right2)add(i+2,3,4);
      if(down){if(left2)add(below+x-2,1,4);if(left)add(below+x-1,2,4);add(below+x,3,4);if(right)add(below+x+1,2,4);if(right2)add(below+x+2,1,4);}
      break;
     case 'sierra2_4a':
      if(right)add(i+1,2,2);if(left&&down)add(below+x-1,1,2);if(down)add(below+x,1,2);break;
     case 'sierra3':
      if(right)add(i+1,5,5);if(right2)add(i+2,3,5);
      if(down){
       if(left2)add(below+x-2,2,5);if(left)add(below+x-1,4,5);add(below+x,5,5);if(right)add(below+x+1,4,5);if(right2)add(below+x+2,2,5);
       if(down2){if(left)add(below2+x-1,2,5);add(below2+x,3,5);if(right)add(below2+x+1,2,5);}
      }
      break;
     case 'burkes':
      if(right)add(i+1,8,5);if(right2)add(i+2,4,5);
      if(down){if(left2)add(below+x-2,2,5);if(left)add(below+x-1,4,5);add(below+x,8,5);if(right)add(below+x+1,4,5);if(right2)add(below+x+2,2,5);}
      break;
     case 'atkinson':
      if(right)add(i+1,1,3);if(right2)add(i+2,1,3);
      if(down){if(left)add(below+x-1,1,3);add(below+x,1,3);if(right)add(below+x+1,1,3);if(down2)add(below2+x,1,3);}
      break;
    }
   }
  }
 }
}
