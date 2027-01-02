import {describe,expect,it} from 'vitest';
import {ExecutionError} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {Mpeg4EncoderError,Mpeg4VideoEncoder,MPEG4_LIBAVCODEC_IDENT} from '@edge-ffmpeg/avcodec';
import type {Mpeg4EncoderOptions,Mpeg4Packet} from '@edge-ffmpeg/avcodec';
import {MAX_DMV,MAX_MV} from '../../packages/avcodec/src/mpeg12/motion.js';
import {h263MvPenalty,mpeg4FcodeTable} from '../../packages/avcodec/src/mpeg4/encoder.js';
import {alternateHorizontalScan,alternateVerticalScan,cDcScaleTable,dcTabChrom,dcTabLum,h263CbpyTab,h263InterMcbpcBits,h263InterMcbpcCode,h263IntraMcbpcBits,h263IntraMcbpcCode,interLevel,interRun,interVlc,intraLevel,intraRun,intraVlc,mvTab,yDcScaleTable} from '../../packages/avcodec/src/mpeg4/tables.js';
import {zigzagDirect} from '../../packages/avcodec/src/mjpeg-tables.js';
import {mpegVideoPixelFormat,prepareMpegVideoOutput} from '../../packages/avformat/src/mpeg-video-output.js';
import type {MpegVideoRequest} from '../../packages/avformat/src/mpeg-video-output.js';
import {mpeg4OutputMuxer,wantsMpeg4Video} from '../../packages/avformat/src/mpeg4-video-output.js';

const baseOptions:Mpeg4EncoderOptions={width:64,height:48,timeBase:{num:1,den:25},frameRate:{num:25,den:1},sampleAspectRatio:{num:1,den:1},bitRate:200000,bitRateTolerance:4000000,
 globalQuality:236,qmin:2,qmax:31,gopSize:12,threads:1,bitexact:false,acPred:false,globalHeader:false,dsp:'neon'};
interface Frame {planes:[Uint8Array,Uint8Array,Uint8Array];linesizes:[number,number,number];pts:number}
/** A picture with a texture that moves by (f, f / 2) pixels per frame ((19f, 5f) with `fast`), so P macroblocks carry vectors and residuals. */
function frames(width:number,height:number,count:number,fast=false):Frame[]{
 const cw=(width+1)>>1,ch=(height+1)>>1,out:Frame[]=[];
 for(let f=0;f<count;f++){
  const y=new Uint8Array(width*height),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch),dx=fast?19*f:f,dy=fast?5*f:f>>1;
  for(let r=0;r<height;r++)for(let c=0;c<width;c++){const x=c+dx,yy=r+dy;y[r*width+c]=(Math.round(128+60*Math.sin(x/5)+40*Math.cos(yy/3))+((x*yy)&15))&255;}
  for(let r=0;r<ch;r++)for(let c=0;c<cw;c++){u[r*cw+c]=(100+r*3+f+((c+dx)&7))&255;v[r*cw+c]=(150+c*2-f)&255;}
  out.push({planes:[y,u,v],linesizes:[width,cw,cw],pts:f});
 }
 return out;
}
function encodeAll(options:Partial<Mpeg4EncoderOptions>,input:readonly Frame[]):{packets:Mpeg4Packet[];extradata:Uint8Array|null}{
 const encoder=new Mpeg4VideoEncoder({...baseOptions,...options},{maxPacketBytes:1<<22}),packets:Mpeg4Packet[]=[];
 for(const frame of input){const p=encoder.encode(frame);if(p)packets.push(p);}
 for(;;){const p=encoder.encode(null);if(!p)break;packets.push(p);}
 return {packets,extradata:encoder.extradata};
}
/** MSB-first bit reader, independent of the encoder's writer. */
class Bits {
 at=0;constructor(private readonly data:Uint8Array){}
 read(n:number):number{let v=0;for(let i=0;i<n;i++){const byte=this.data[this.at>>3]??0;v=v*2+((byte>>(7-(this.at&7)))&1);this.at++;}return v;}
 peek(n:number):number{const at=this.at,v=this.read(n);this.at=at;return v;}
 /** The MPEG-4 stuffing before a byte boundary: a zero then ones (a whole 0x7f when aligned). */
 stuffing():void{const n=8-(this.at&7);expect(this.read(n)).toBe((1<<(n-1))-1);}
 /** Whether stuffing followed by a resync marker of `zeros` zero bits starts here. */
 resyncAhead(zeros:number):boolean{const at=this.at,n=8-(at&7);const ok=this.read(n)===(1<<(n-1))-1&&this.read(zeros)===0&&this.read(1)===1;this.at=at;return ok;}
 get end(){return this.at>=this.data.length*8;}
}
/** A VLC as (code, length) pairs, decoded by trying each length. */
function vlc(pairs:readonly (readonly [number,number])[]):(bits:Bits)=>number{
 const map=new Map<string,number>();pairs.forEach(([code,length],index)=>map.set(`${length}:${code}`,index));
 return bits=>{let code=0;for(let length=1;length<=13;length++){code=code*2+bits.read(1);const index=map.get(`${length}:${code}`);if(index!==undefined)return index;}throw new Error('bad VLC');};
}
const pairsOf=(table:ArrayLike<number>,count:number):[number,number][]=>Array.from({length:count},(_,i)=>[table[2*i]!,table[2*i+1]!]);
const intraMcbpc=vlc(Array.from({length:4},(_,i)=>[h263IntraMcbpcCode[i]!,h263IntraMcbpcBits[i]!]));
const interMcbpc=vlc(Array.from({length:8},(_,i)=>[h263InterMcbpcCode[i]!,h263InterMcbpcBits[i]!]));
const cbpy=vlc(pairsOf(h263CbpyTab,16)),mvd=vlc(pairsOf(mvTab,33)),dcLum=vlc(pairsOf(dcTabLum,13)),dcChrom=vlc(pairsOf(dcTabChrom,13));
/** A TCOEF table (ISO/IEC 14496-2 B.16/B.17) with its escape modes: ESC + 0 (level offset), ESC + 10 (run offset), ESC + 11 (fixed length). */
function tcoef(table:Uint16Array,runs:Int8Array,levels:Int8Array,lastStart:number):(bits:Bits)=>{last:number;run:number;level:number}{
 const decode=vlc(pairsOf(table,103)),maxLevel=new Map<string,number>(),maxRun=new Map<string,number>();
 for(let i=0;i<102;i++){const last=i>=lastStart?1:0,k=`${last}:${runs[i]}`,l=`${last}:${levels[i]}`;maxLevel.set(k,Math.max(maxLevel.get(k)??0,levels[i]!));maxRun.set(l,Math.max(maxRun.get(l)??-1,runs[i]!));}
 const entry=(bits:Bits)=>{const i=decode(bits);if(i===102)return null;const sign=bits.read(1);return {last:i>=lastStart?1:0,run:runs[i]!,level:sign?-levels[i]!:levels[i]!};};
 return bits=>{
  const first=entry(bits);if(first)return first;
  if(bits.read(1)===0){const e=entry(bits)!,magnitude=Math.abs(e.level)+maxLevel.get(`${e.last}:${e.run}`)!;return {...e,level:e.level<0?-magnitude:magnitude};}
  if(bits.read(1)===0){const e=entry(bits)!;return {...e,run:e.run+maxRun.get(`${e.last}:${Math.abs(e.level)}`)!+1};}
  const last=bits.read(1),run=bits.read(6);expect(bits.read(1)).toBe(1);let level=bits.read(12);if(level>=2048)level-=4096;expect(bits.read(1)).toBe(1);return {last,run,level};
 };
}
const intraCoef=tcoef(intraVlc,intraRun,intraLevel,67),interCoef=tcoef(interVlc,interRun,interLevel,58);
const midpoint=(a:number,b:number,c:number)=>Math.max(Math.min(a,b),Math.min(Math.max(a,b),c));
/** Floating-point 8x8 inverse DCT (the ISO/IEC 23002-1 reference definition, rounded). */
function idct(block:Float64Array):Int32Array{
 const out=new Int32Array(64),c=(k:number)=>k?1:Math.SQRT1_2;
 for(let y=0;y<8;y++)for(let x=0;x<8;x++){let sum=0;for(let v=0;v<8;v++)for(let u=0;u<8;u++)sum+=c(u)*c(v)*block[v*8+u]!*Math.cos((2*x+1)*u*Math.PI/16)*Math.cos((2*y+1)*v*Math.PI/16);out[y*8+x]=Math.round(sum/4);}
 return out;
}
interface Vol {width:number;height:number;timeDen:number;resync:boolean;aspect:number;lowDelay:number;incrementBits:number}
interface Decoded {planes:Uint8Array[];type:'I'|'P';time:number;quant:number;rounding:number;fcode:number;seconds:number|null;packets:number[]}
/**
 * An independent MPEG-4 Simple Profile decoder for the encoder's subset (rectangular progressive VOPs, H.263 quantization,
 * 16x16 vectors, DC/AC prediction, resync markers): VOS/VO/VOL/GOP/VOP parsing, the macroblock layer of ISO/IEC 14496-2
 * 6.3.6-6.3.8 and the reconstruction of clause 7 with a floating-point IDCT.
 */
function decodeStream(chunks:readonly Uint8Array[],extradata:Uint8Array|null):{vol:Vol;frames:Decoded[];profile:number;userData:string|null}{
 let vol:Vol|null=null,profile=-1,userData:string|null=null;const frames:Decoded[]=[];let reference:Uint8Array[]|null=null,moduloBase=0;
 const headers=(bits:Bits)=>{
  for(;;){
   const code=bits.peek(32);
   if(code===0x1b0){bits.read(32);profile=bits.read(8);}
   else if(code===0x1b5){bits.read(32);expect(bits.read(1)).toBe(1);expect(bits.read(4)).toBe(1);expect(bits.read(3)).toBe(1);expect(bits.read(4)).toBe(1);expect(bits.read(1)).toBe(0);bits.stuffing();}
   else if(code===0x100){bits.read(32);}
   else if(code===0x120){
    bits.read(32);expect(bits.read(1)).toBe(0);expect(bits.read(8)).toBe(1);expect(bits.read(1)).toBe(1);expect(bits.read(4)).toBe(1);expect(bits.read(3)).toBe(1);
    const aspect=bits.read(4);if(aspect===15){bits.read(8);bits.read(8);}
    expect(bits.read(1)).toBe(1);expect(bits.read(2)).toBe(1);const lowDelay=bits.read(1);expect(bits.read(1)).toBe(0);expect(bits.read(2)).toBe(0);expect(bits.read(1)).toBe(1);
    const timeDen=bits.read(16);expect(bits.read(1)).toBe(1);expect(bits.read(1)).toBe(0);expect(bits.read(1)).toBe(1);
    const width=bits.read(13);expect(bits.read(1)).toBe(1);const height=bits.read(13);expect(bits.read(1)).toBe(1);
    expect(bits.read(1)).toBe(0);expect(bits.read(1)).toBe(1);expect(bits.read(1)).toBe(0);expect(bits.read(1)).toBe(0);expect(bits.read(1)).toBe(0);expect(bits.read(1)).toBe(1);
    const resync=bits.read(1)===0;expect(bits.read(1)).toBe(0);expect(bits.read(1)).toBe(0);bits.stuffing();
    let incrementBits=1;while((1<<incrementBits)<timeDen)incrementBits++;
    vol={width,height,timeDen,resync,aspect,lowDelay,incrementBits};
   }else if(code===0x1b2){bits.read(32);let text='';while(bits.peek(24)!==1&&!bits.end)text+=String.fromCharCode(bits.read(8));userData=text;}
   else return;
  }
 };
 if(extradata)headers(new Bits(extradata));
 for(const chunk of chunks){
  const bits=new Bits(chunk);headers(bits);
  let seconds:number|null=null;
  if(bits.peek(32)===0x1b3){bits.read(32);const h=bits.read(5),m=bits.read(6);expect(bits.read(1)).toBe(1);const s=bits.read(6);seconds=h*3600+m*60+s;moduloBase=seconds;expect(bits.read(2)).toBe(0);bits.stuffing();}
  expect(bits.read(32)).toBe(0x1b6);
  const v=vol!,type=bits.read(2)===0?'I':'P';
  let modulo=0;while(bits.read(1))modulo++;moduloBase+=modulo;
  expect(bits.read(1)).toBe(1);const increment=bits.read(v.incrementBits);expect(bits.read(1)).toBe(1);expect(bits.read(1)).toBe(1);
  const rounding=type==='P'?bits.read(1):0;expect(bits.read(3)).toBe(0);const quant=bits.read(5),fcode=type==='P'?bits.read(3):0;
  const mbw=(v.width+15)>>4,mbh=(v.height+15)>>4,W=mbw*16,H=mbh*16;
  const planes=[new Uint8Array(W*H),new Uint8Array(W*H/4),new Uint8Array(W*H/4)];
  // Per 8x8 block grid: DC predictors, first row/column of quantized AC and the 16x16 vectors.
  const bw=[2*mbw,mbw,mbw],dc=bw.map((w,i)=>new Int32Array(w*(i?mbh:2*mbh)).fill(-1)),acRow=bw.map((w,i)=>Array.from({length:w*(i?mbh:2*mbh)},()=>new Int32Array(8))),acCol=bw.map((w,i)=>Array.from({length:w*(i?mbh:2*mbh)},()=>new Int32Array(8)));
  const packetOf=new Int32Array(mbw*mbh),mvs=new Int32Array(2*mbw*mbh);let packet=0;const packets=[0];
  const yScale=yDcScaleTable[quant]!,cScale=cDcScaleTable[quant]!,qadd=(quant-1)|1;
  const dequant=(level:number)=>level===0?0:level<0?level*2*quant-qadd:level*2*quant+qadd;
  for(let mb=0;mb<mbw*mbh;mb++){
   const mbx=mb%mbw,mby=Math.floor(mb/mbw);
   if(mb&&v.resync&&bits.resyncAhead(type==='I'?16:fcode+15)){
    bits.stuffing();bits.read(type==='I'?16:fcode+15);bits.read(1);
    const bitsForMb=Math.ceil(Math.log2(mbw*mbh));expect(bits.read(Math.max(1,bitsForMb))).toBe(mb);expect(bits.read(5)).toBe(quant);expect(bits.read(1)).toBe(0);
    packet++;packets.push(mb);
   }
   packetOf[mb]=packet;
   const inPacket=(x:number,y:number)=>x>=0&&y>=0&&x<mbw&&y<mbh&&y*mbw+x<mb+1&&packetOf[y*mbw+x]===packet;
   let intra=type==='I',skipped=false,cbp=0,acPred=0,mvx=0,mvy=0;
   if(type==='P'){
    if(bits.read(1))skipped=true;
    else{const m=interMcbpc(bits);intra=m>=4;if(intra)acPred=bits.read(1);const cy=cbpy(bits);cbp=((intra?cy:cy^15)<<2)|(m&3);}
   }else{const m=intraMcbpc(bits);acPred=bits.read(1);cbp=(cbpy(bits)<<2)|m;}
   if(type==='P'&&!skipped&&!intra){
    // Motion vector prediction: the median of left, above and above-right (zero outside the VOP, only the left one on the packet's first row).
    const get=(x:number,y:number)=>inPacket(x,y)?[mvs[2*(y*mbw+x)]!,mvs[2*(y*mbw+x)+1]!]:[0,0];
    const firstRow=!inPacket(mbx,mby-1);let px:number,py:number;
    if(firstRow){const a=inPacket(mbx-1,mby)?get(mbx-1,mby):[0,0];px=a[0]!;py=a[1]!;}
    else{const a=get(mbx-1,mby),b=get(mbx,mby-1),c=mbx+1<mbw?get(mbx+1,mby-1):[0,0];px=midpoint(a[0]!,b[0]!,c[0]!);py=midpoint(a[1]!,b[1]!,c[1]!);}
    const range=16<<fcode,component=(pred:number)=>{const code=mvd(bits);if(!code)return pred;const sign=bits.read(1),residual=fcode>1?bits.read(fcode-1):0;let diff=((code-1)<<(fcode-1))+residual+1;if(sign)diff=-diff;let value=pred+diff;if(value< -range)value+=2*range;if(value>=range)value-=2*range;return value;};
    mvx=component(px);mvy=component(py);
   }
   mvs[2*mb]=mvx;mvs[2*mb+1]=mvy;
   // Prediction (P, not intra): half-pel luma with the rounding type, chroma vectors rounded as in 7.6.2.2.
   const pred=[new Int32Array(256),new Int32Array(64),new Int32Array(64)];
   if(type==='P'&&!intra){
    for(let p=0;p<3;p++){
     const size=p?8:16,stride=p?W/2:W,rows=p?H/2:H,ref=reference![p]!;
     const full=(m:number)=>p?Math.floor(m/4):m>>1,half=(m:number)=>p?(m&3?1:0):m&1;
     const fx=full(mvx),fy=full(mvy),hx=half(mvx),hy=half(mvy),at=(x:number,y:number)=>ref[Math.min(Math.max(y,0),rows-1)*stride+Math.min(Math.max(x,0),stride-1)]!;
     for(let y=0;y<size;y++)for(let x=0;x<size;x++){
      const X=mbx*size+x+fx,Y=mby*size+y+fy,a=at(X,Y),b=at(X+hx,Y),c=at(X,Y+hy),d=at(X+hx,Y+hy);
      pred[p]![y*size+x]=hx&&hy?(a+b+c+d+2-rounding)>>2:hx?(a+b+1-rounding)>>1:hy?(a+c+1-rounding)>>1:a;
     }
    }
   }
   for(let n=0;n<6;n++){
    const p=n<4?0:n-3,bx=n<4?2*mbx+(n&1):mbx,by=n<4?2*mby+(n>>1):mby,stride=bw[p]!,index=by*stride+bx,coded=(cbp>>(5-n))&1;
    const coef=new Float64Array(64),levels=new Int32Array(64);
    if(intra){
     const scale=n<4?yScale:cScale,size=(n<4?dcLum:dcChrom)(bits);let diff=0;
     if(size){diff=bits.read(size);if(!(diff>>(size-1)))diff-=(1<<size)-1;if(size>8)expect(bits.read(1)).toBe(1);}
     // DC prediction from the neighbours inside the packet (1024 elsewhere), by the smaller gradient.
     const blockMb=(x:number,y:number)=>n<4?[x>>1,y>>1]:[x,y],neighbour=(x:number,y:number)=>{if(x<0||y<0)return 1024;const [mx,my]=blockMb(x,y);if(!inPacket(mx!,my!))return 1024;const value=dc[p]![y*stride+x]!;return value<0?1024:value;};
     const A=neighbour(bx-1,by),B=neighbour(bx-1,by-1),C=neighbour(bx,by-1),top=Math.abs(A-B)<Math.abs(B-C);
     const level=Math.floor(((top?C:A)+(scale>>1))/scale)+diff;dc[p]![index]=level*scale;levels[0]=level;
     const scan=acPred?(top?alternateHorizontalScan:alternateVerticalScan):zigzagDirect;
     if(coded){let i=1;for(;;){const e=intraCoef(bits);i+=e.run;levels[scan[i]!]=e.level;i++;if(e.last)break;}}
     if(acPred){
      const [mx,my]=top?blockMb(bx,by-1):blockMb(bx-1,by),available=top?by>0&&inPacket(mx!,my!):bx>0&&inPacket(mx!,my!);
      if(available)for(let k=1;k<8;k++){if(top)levels[k]=levels[k]!+acRow[p]![index-stride]![k]!;else levels[k*8]=levels[k*8]!+acCol[p]![index-1]![k]!;}
     }
     for(let k=1;k<8;k++){acRow[p]![index]![k]=levels[k]!;acCol[p]![index]![k]=levels[k*8]!;}
     coef[0]=levels[0]!*scale;for(let k=1;k<64;k++)coef[k]=dequant(levels[k]!);
    }else{
     dc[p]![index]=-1;acRow[p]![index]!.fill(0);acCol[p]![index]!.fill(0);
     if(coded&&!skipped){let i=0;for(;;){const e=interCoef(bits);i+=e.run;levels[zigzagDirect[i]!]=e.level;i++;if(e.last)break;}}
     for(let k=0;k<64;k++)coef[k]=dequant(levels[k]!);
    }
    const residual=idct(coef),size=p?8:16,ox=n<4?(n&1)*8:0,oy=n<4?(n>>1)*8:0,plane=planes[p]!,pstride=p?W/2:W,x0=(p?mbx*8:mbx*16)+ox,y0=(p?mby*8:mby*16)+oy;
    for(let y=0;y<8;y++)for(let x=0;x<8;x++){const base=intra?0:pred[p]![(oy+y)*size+ox+x]!;plane[(y0+y)*pstride+x0+x]=Math.min(255,Math.max(0,base+residual[y*8+x]!));}
   }
  }
  bits.stuffing();expect(bits.end).toBe(true);
  frames.push({planes,type,time:moduloBase+increment/v.timeDen,quant,rounding,fcode,seconds,packets});reference=planes;
 }
 return {vol:vol!,frames,profile,userData};
}
function psnr(decoded:Uint8Array,source:Uint8Array,width:number,height:number,stride:number):number{
 let sum=0;for(let y=0;y<height;y++)for(let x=0;x<width;x++){const d=decoded[y*stride+x]!-source[y*width+x]!;sum+=d*d;}
 return sum?10*Math.log10(255*255*width*height/sum):99;
}

describe('MPEG-4 Part 2 encoder tables',()=>{
 it('restates mv_penalty from the H.263 MVD VLC lengths and fcode_tab from the MPEG-4 f_code ranges',()=>{
  // ISO/IEC 14496-2 table B.12: MVD codes 0..32 are 1, 2, 3, 4, 6, 7, 7, 7, 9, 9, 9, 10 (x14), 11 (x6), 12, 12 bits.
  const codeBits=[1,2,3,4,6,7,7,7,9,9,9,...Array<number>(14).fill(10),...Array<number>(6).fill(11),12,12];
  for(let f=1;f<=7;f++)for(const mv of [0,1,-1,2,15,16,17,-64,255,-256,1023,1024,2047,4095,-8192,8192]){
   const code=mv===0?0:Math.ceil(Math.abs(mv)/(1<<(f-1)));
   const expected=mv===0?1:code<=32?codeBits[code]!+1+(f-1):12+Math.floor(Math.log2(code>>5))+2+(f-1);
   expect(h263MvPenalty[f]![mv+MAX_DMV],`f ${f} mv ${mv}`).toBe(expected);
  }
  for(let mv=-MAX_MV;mv<=MAX_MV;mv++){
   let expected=0;for(let f=1;f<=7;f++)if(mv>=-(16<<f)&&mv<(16<<f)){expected=f;break;}
   expect(mpeg4FcodeTable[mv+MAX_MV]).toBe(expected);
  }
 });
});

describe('MPEG-4 Part 2 encoder bitstream',()=>{
 it('writes the VOS, VO, VOL and user data headers, GOP time codes and VOP headers an independent parser reads back',()=>{
  const input=frames(64,48,30),{packets}=encodeAll({gopSize:12},input),decoded=decodeStream(packets.map(p=>p.data),null);
  expect(decoded.profile).toBe(1);expect(decoded.userData).toBe(MPEG4_LIBAVCODEC_IDENT);
  expect(decoded.vol).toMatchObject({width:64,height:48,timeDen:25,resync:false,aspect:1,lowDelay:1});
  expect(decoded.frames.map(f=>f.type).join('')).toBe('IPPPPPPPPPPPIPPPPPPPPPPPIPPPPP');
  expect(packets.map(p=>p.pictType).join('')).toBe('IPPPPPPPPPPPIPPPPPPPPPPPIPPPPP');
  expect(packets.every((p,i)=>p.pts===i&&p.dts===i&&p.key===(i%12===0))).toBe(true);
  // The GOP time code is the I-frame's pts in seconds; flip-flop rounding alternates over P-frames from 1, and restarts at I.
  expect(decoded.frames.filter(f=>f.seconds!==null).map(f=>f.seconds)).toEqual([0,0,0]);
  // modulo_time_base and vop_time_increment give every VOP its pts in seconds.
  expect(decoded.frames.map(f=>f.time)).toEqual(input.map(f=>f.pts/25));
  expect(decoded.frames.slice(1,5).map(f=>f.rounding)).toEqual([1,0,1,0]);
  expect(decoded.frames.slice(13,15).map(f=>f.rounding)).toEqual([1,0]);
  expect(decoded.frames.every(f=>f.quant===2)).toBe(true);
  for(const [index,frame] of decoded.frames.entries())for(let p=0;p<3;p++){
   const w=p?32:64,h=p?24:48;expect(psnr(frame.planes[p]!,input[index]!.planes[p]!,w,h,w),`frame ${index} plane ${p}`).toBeGreaterThan(38);
  }
 });
 it('reconstructs fast motion with long vectors, unaligned sizes, AC prediction, slices and rate control through the independent decoder',()=>{
  const cases:readonly (readonly [Partial<Mpeg4EncoderOptions>,number,number,boolean,number])[]=[
   [{},72,40,true,33],[{acPred:true},72,40,true,33],[{threads:3,acPred:true},80,64,true,32],[{globalQuality:null},48,48,false,28],[{globalQuality:3658},33,17,true,20],[{threads:2,globalHeader:true},64,48,false,33],
  ];
  const fcodes=new Set<number>();
  for(const [options,width,height,fast,floor] of cases){
   const input=frames(width,height,16,fast),{packets,extradata}=encodeAll({...options,width,height},input);
   const decoded=decodeStream(packets.map(p=>p.data),extradata);
   expect(decoded.vol.resync,JSON.stringify(options)).toBe((options.threads??1)>1);
   const mbh=(height+15)>>4,slices=Math.min(options.threads??1,mbh);
   for(const frame of decoded.frames)expect(frame.packets.length).toBe(slices);
   if(slices>1)expect(decoded.frames[0]!.packets).toEqual(Array.from({length:slices},(_,i)=>Math.floor((mbh*i+(slices>>1))/slices)*((width+15)>>4)));
   for(const frame of decoded.frames)if(frame.type==='P')fcodes.add(frame.fcode);
   const W=((width+15)>>4)*16;
   for(const [index,frame] of decoded.frames.entries())expect(psnr(frame.planes[0]!,input[index]!.planes[0],width,height,W),`${JSON.stringify(options)} frame ${index}`).toBeGreaterThan(floor);
  }
  // The fast texture needs vectors beyond +-32 half-pels: f_code 2 and above occur, and so does f_code 1.
  expect([...fcodes].sort()).toEqual(expect.arrayContaining([1,2]));
 });
 it('puts the headers in extradata with the global header, omits the user data when bitexact, and codes extended pixel aspect ratios',()=>{
  const global=encodeAll({globalHeader:true,bitexact:true,sampleAspectRatio:{num:300,den:7}},frames(64,48,3));
  expect(Array.from(global.extradata!.subarray(0,5))).toEqual([0,0,1,0xb0,1]);
  expect(global.packets[0]!.data[3]).toBe(0xb3);
  const parsed=decodeStream(global.packets.map(p=>p.data),global.extradata);
  expect(parsed.userData).toBeNull();expect(parsed.vol.aspect).toBe(15);
  // av_reduce(300/7, 255): the continued fraction 42, 1, 6 stops at the semiconvergent 214/5.
  const encoder=new Mpeg4VideoEncoder({...baseOptions,sampleAspectRatio:{num:300,den:7}},{maxPacketBytes:1<<20});
  expect(encoder.sampleAspectRatio).toEqual({num:214,den:5});
  for(const [sar,info] of [[{num:1,den:1},1],[{num:12,den:11},2],[{num:10,den:11},3],[{num:16,den:11},4],[{num:40,den:33},5],[{num:0,den:1},1],[{num:4,den:3},15]] as const){
   const {packets}=encodeAll({sampleAspectRatio:sar},frames(16,16,1));expect(decodeStream(packets.map(p=>p.data),null).vol.aspect,JSON.stringify(sar)).toBe(info);
  }
 });
 it('refuses invalid geometry, time bases and timestamps like the encoder',()=>{
  expect(()=>new Mpeg4VideoEncoder({...baseOptions,width:8192},{maxPacketBytes:1<<20})).toThrow(/dimensions too large for MPEG-4/);
  expect(()=>new Mpeg4VideoEncoder({...baseOptions,qmin:9,qmax:3},{maxPacketBytes:1<<20})).toThrow(/qmin and or qmax are invalid/);
  expect(()=>new Mpeg4VideoEncoder({...baseOptions,timeBase:{num:1001,den:90000}},{maxPacketBytes:1<<20})).toThrow(/timebase 1001\/90000 not supported by MPEG 4 standard/);
  expect(new Mpeg4VideoEncoder({...baseOptions,timeBase:{num:2,den:100000}},{maxPacketBytes:1<<20}).mbWidth).toBe(4);
  const encoder=new Mpeg4VideoEncoder(baseOptions,{maxPacketBytes:1<<20}),[first]=frames(64,48,1);
  expect(encoder.encode(first!)).not.toBeNull();
  expect(()=>encoder.encode(first!)).toThrow(Mpeg4EncoderError);
  expect(new Mpeg4VideoEncoder({...baseOptions,height:160,threads:40},{maxPacketBytes:1<<20}).sliceCount).toBe(10);
 });
});

describe('MPEG-4 video output options',()=>{
 const prepare=(args:string)=>prepareMpegVideoOutput(parseArgv(args.split(' ')),'darwin-arm64');
 const failure=(args:string)=>{try{prepare(args);}catch(error){return error as ExecutionError;}throw new Error('no failure');};
 const lavfi='-f lavfi -i testsrc=size=16x16:rate=25';
 it('selects mpeg4 like av_guess_format and the default codecs of the reference build',()=>{
  const output=(args:string)=>parseArgv(args.split(' ')).outputs[0]!;
  expect(mpeg4OutputMuxer(output(`${lavfi} out.m4v`))).toBe('ipod');
  expect(mpeg4OutputMuxer(output(`${lavfi} -f m4v out.m4v`))).toBe('m4v');
  expect(mpeg4OutputMuxer(output(`${lavfi} out.MP4`))).toBe('mp4');
  expect(wantsMpeg4Video(parseArgv(`${lavfi} out.avi`.split(' ')))).toBe(true);
  expect(wantsMpeg4Video(parseArgv(`${lavfi} out.m4v`.split(' ')))).toBe(false);
  expect(wantsMpeg4Video(parseArgv(`${lavfi} -c:v rawvideo out.avi`.split(' ')))).toBe(false);
  expect(prepare(`${lavfi} -f m4v out.bin`)!.request).toMatchObject({codec:'mpeg4',muxer:'m4v',globalHeader:false,globalQuality:null,bitRate:200000,gopSize:12,threads:0,threadType:3,acPred:false});
  expect(prepare(`${lavfi} out.avi`)!.request).toMatchObject({codec:'mpeg4',muxer:'avi',globalHeader:false});
  expect(prepare(`${lavfi} out.mp4`)!.request).toMatchObject({muxer:'mp4',globalHeader:true});
  expect(prepare(`${lavfi} out.mov`)!.request).toMatchObject({muxer:'mov',globalHeader:true});
  expect(prepare(`${lavfi} -c:v mpeg4 out.m4v`)!.request).toMatchObject({muxer:'ipod',globalHeader:true});
  expect(prepare(`${lavfi} -bitexact out.mkv`)!.request).toMatchObject({muxer:'matroska',globalHeader:true,codecBitexact:true,formatBitexact:true});
  expect(prepare(`${lavfi} -f m4v -flags +global_header+aic out.m4v`)!.request).toMatchObject({globalHeader:true,acPred:true});
  expect(prepare('-f rawvideo -video_size 16x16 -i in.yuv -c:v copy out.avi')).toBeNull();
  expect(prepare('-i in.mp4 out.mp4')).toBeNull();
  const rewritten=prepare(`${lavfi} -q:v 4 -g 6 -threads 3 -frames:v 5 -pix_fmt yuv420p out.avi`)!;
  expect(rewritten.command.outputs[0]!.options).toEqual([{name:'-frames:v',value:'5'},{name:'-pix_fmt',value:'yuv420p'},{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
  expect(rewritten.request).toMatchObject({globalQuality:472,gopSize:6,threads:3});
 });
 it('parses the quantizer, bit rate and flag options like av_opt_set',()=>{
  expect(prepare(`${lavfi} -q:v 2.6 -f m4v out.m4v`)!.request.globalQuality).toBe(306);
  expect(prepare(`${lavfi} -b:v 1.5M -f m4v out.m4v`)!.request.bitRate).toBe(1500000);
  expect(prepare(`${lavfi} -flags +bitexact -f m4v out.m4v`)!.request).toMatchObject({codecBitexact:true,formatBitexact:false});
  expect(prepare(`${lavfi} -fflags +bitexact -f m4v out.m4v`)!.request).toMatchObject({codecBitexact:false,formatBitexact:true});
  expect(prepare(`${lavfi} -aspect 16:9 -f m4v out.m4v`)!.request.displayAspect).toEqual({num:16n,den:9n});
  expect(prepare(`${lavfi} -g 900 -f m4v out.m4v`)!.request).toMatchObject({gopSize:600,warnings:['keyframe interval too large!, reducing it from 900 to 600']});
  // ffmpeg_mux_init.c applies -q:v only when it is >= 0: negative values keep the default rate control.
  for(const q of ['-1','-2','-0.5'])expect(prepare(`${lavfi} -q:v ${q} out.avi`)!.request.globalQuality,q).toBeNull();
  // The raw MPEG-1/2 muxers' codec refusal is raised after the encoder opens (writeMpeg4Video), so prepare carries the muxer.
  expect(prepare(`${lavfi} -c:v mpeg4 out.m1v`)!.request.muxer).toBe('mpeg1video');
  expect(prepare(`${lavfi} -c:v mpeg4 out.m2v`)!.request).toMatchObject({muxer:'mpeg2video',globalHeader:false});
  expect(prepare(`${lavfi} -bf 0 -mpeg_quant 0 -data_partitioning false -alternate_scan 0 -f m4v out.m4v`)).not.toBeNull();
 });
 it('fails with Native statuses and refuses what is not ported',()=>{
  const statuses:readonly (readonly [string,RegExp,number])[]=[
   [`${lavfi} -bf -1 out.avi`,/max b frames/,234],[`${lavfi} -flags +cgop -f m4v out.m4v`,/closed gop/,176],[`${lavfi} -flags +low_delay out.mp4`,/low delay forcing/,234],
   [`${lavfi} -qmin 9 -qmax 3 out.avi`,/qmin and or qmax/,234],[`${lavfi} -c:v mpeg4 -qmin 0 out.m1v`,/qmin and or qmax/,234],[`${lavfi} -c:v mpeg4 -bf -1 out.m2v`,/max b frames/,234],[`${lavfi} -c:v mpeg2video -f m4v out.m4v`,/m4v muxer supports only codec mpeg4/,234],
   [`${lavfi} -qmin 100 out.avi`,/qmin out of range/,222],[`${lavfi} -mpeg_quant 2 out.avi`,/mpeg_quant out of range/,222],
  ];
  for(const [args,message,status] of statuses){const error=failure(args);expect(error.message,args).toMatch(message);expect(error.exitCode,args).toBe(status);}
  const refusals:readonly (readonly [string,RegExp])[]=[
   [`${lavfi} -bf 2 out.avi`,/B-frames/],[`${lavfi} -bf 20 out.avi`,/B-frames/],[`${lavfi} -flags +mv4 out.avi`,/four-vector/],[`${lavfi} -flags +qpel out.avi`,/quarter-pel/],[`${lavfi} -flags +ildct out.avi`,/Interlaced/],
   [`${lavfi} -flags +pass1 out.avi`,/Two-pass/],[`${lavfi} -flags +psnr out.avi`,/Only the bitexact, aic and global_header/],[`${lavfi} -trellis 1 out.avi`,/Trellis/],[`${lavfi} -mbd bits out.avi`,/Macroblock decisions/],
   [`${lavfi} -mpeg_quant 1 out.avi`,/MPEG quantizer/],[`${lavfi} -data_partitioning 1 out.avi`,/data partitioning/],[`${lavfi} -alternate_scan 1 out.avi`,/alternate scan/],[`${lavfi} -qmax 40 out.avi`,/-qmax above 31/],
   [`${lavfi} out.mkv`,/requires -bitexact/],[`${lavfi} -c:v mpeg4 out.ts`,/MPEG-4 video output is implemented for/],[`${lavfi} -c:a aac out.mp4`,/one video stream/],
   [`${lavfi} -ps 100 out.avi`,/-ps is not implemented/],[`${lavfi} -metadata title=x out.mp4`,/-metadata is not implemented/],[`${lavfi} -flags +global_header out.avi`,/global_header with AVI/],[`${lavfi} -pix_fmt yuv444p out.avi`,/yuv444p is not implemented/],
  ];
  for(const [args,message] of refusals){const error=failure(args);expect(error.code,args).toBe('unsupported-command');expect(error.message,args).toMatch(message);}
 });
 it('chooses yuv420p for every natural format and refuses full-range input',()=>{
  const request={codec:'mpeg4',threads:0,threadType:3} as unknown as MpegVideoRequest;
  for(const natural of ['yuv420p','rgb24','gray','yuv444p','yuv422p','nv12'])expect(mpegVideoPixelFormat(request,natural)).toBe('yuv420p');
  expect(()=>mpegVideoPixelFormat(request,'yuvj420p')).toThrow(/full-range yuvj420p/);
 });
});
