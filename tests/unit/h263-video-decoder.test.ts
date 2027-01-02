import {describe,expect,it} from 'vitest';
import {parseArgv} from '@edge-ffmpeg/cli';
import {FlvVideoEncoder,H263VideoDecoder,H263VideoEncoder,Mpeg4DecodeError,Mpeg4UnsupportedError,flvSizeError,splitH263Frames} from '@edge-ffmpeg/avcodec';
import type {H263EncoderOptions,Mpeg4DecodedFrame} from '@edge-ffmpeg/avcodec';
import {FlvMuxer,demuxFlv} from '@edge-ffmpeg/containers';
import {simpleIdctAddC,simpleIdctPutC} from '../../packages/avcodec/src/mjpeg-idct.js';
import {h263CbpyTab,h263InterMcbpcBits,h263InterMcbpcCode,h263IntraMcbpcBits,h263IntraMcbpcCode,interLevel,interRun,interVlc,mvTab} from '../../packages/avcodec/src/mpeg4/tables.js';
import {flvFrameRate,h263Probe} from '../../packages/avformat/src/h263-video-input.js';
import {h263OpenError,h263OutputMuxer,wantsFlvVideo,wantsH263Video} from '../../packages/avformat/src/h263-video-output.js';
import type {H263VideoRequest} from '../../packages/avformat/src/h263-video-output.js';
import {prepareMpegVideoOutput} from '../../packages/avformat/src/mpeg-video-output.js';

// ------------------------------------------------------------------------------------------------ an independent bit layer

/** MSB-first bit writer. */
class Writer {
 private readonly bits:number[]=[];
 put(n:number,value:number):void{for(let i=n-1;i>=0;i--)this.bits.push(Math.floor(value/2**i)%2);}
 get length():number{return this.bits.length;}
 bytes():Uint8Array{const out=new Uint8Array(Math.ceil(this.bits.length/8));this.bits.forEach((bit,i)=>{if(bit)out[i>>3]=out[i>>3]!|(0x80>>(i&7));});return out;}
}
/** MSB-first bit reader reading zeros past the end (the padding get_bits sees). */
class Reader {
 at=0;constructor(private readonly data:Uint8Array){}
 read(n:number):number{let v=0;for(let i=0;i<n;i++){const byte=this.data[this.at>>3]??0;v=v*2+((byte>>(7-(this.at&7)))&1);this.at++;}return v;}
 peek(n:number):number{const at=this.at,v=this.read(n);this.at=at;return v;}
 signed(n:number):number{const v=this.read(n);return v>=2**(n-1)?v-2**n:v;}
 get left():number{return this.data.length*8-this.at;}
}
/** A VLC as (code, length) pairs, decoded by trying each length. */
function vlc(pairs:readonly (readonly [number,number])[]):(bits:Reader)=>number{
 const map=new Map<string,number>();pairs.forEach(([code,length],index)=>{if(length)map.set(`${length}:${code}`,index);});
 return bits=>{let code=0;for(let length=1;length<=13;length++){code=code*2+bits.read(1);const index=map.get(`${length}:${code}`);if(index!==undefined)return index;}throw new Error('bad VLC');};
}
const pairsOf=(table:ArrayLike<number>,count:number):[number,number][]=>Array.from({length:count},(_,i)=>[table[2*i]!,table[2*i+1]!]);
// ITU-T H.263 tables 7 (MCBPC for I pictures), 8 (MCBPC for P pictures), 12 (CBPY), 14 (MVD) and 16 (TCOEF).
const intraMcbpcPairs=Array.from({length:9},(_,i)=>[h263IntraMcbpcCode[i]!,h263IntraMcbpcBits[i]!] as [number,number]);
const interMcbpcPairs=Array.from({length:21},(_,i)=>[h263InterMcbpcCode[i]!,h263InterMcbpcBits[i]!] as [number,number]);
const cbpyPairs=pairsOf(h263CbpyTab,16),mvPairs=pairsOf(mvTab,33),tcoefPairs=pairsOf(interVlc,103);
const readIntraMcbpc=vlc(intraMcbpcPairs),readInterMcbpc=vlc(interMcbpcPairs),readCbpy=vlc(cbpyPairs),readMvd=vlc(mvPairs),readTcoef=vlc(tcoefPairs);
const zigzag=[0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
const sizeCodes:Record<string,number>={'352x288':2,'176x144':3,'128x96':4,'320x240':5,'160x120':6};
const h263Formats=[[0,0],[128,96],[176,144],[352,288],[704,576],[1408,1152]];

// ------------------------------------------------------------------------------------------------ a synthetic stream writer

interface Coefficient {readonly run:number;readonly level:number}
interface Stream {readonly codec:'h263'|'flv';readonly width:number;readonly height:number;readonly flvEscape?:0|1;readonly gobs?:boolean;readonly pei?:boolean}
/** An LCG shared by the writer's decisions. */
function lcg(seed:number){let s=seed>>>0;return (n:number)=>{s=(Math.imul(s,1664525)+1013904223)>>>0;return Math.floor((s/4294967296)*n);};}
/**
 * One synthetic picture with random macroblock decisions (skips, inter vectors, intra macroblocks in P pictures, DQUANT,
 * MCBPC stuffing, regular codes and escapes with the H.263 level extension or the FLV 7/11-bit forms, GOB headers).
 */
function writePicture(stream:Stream,type:'I'|'P'|'D',qscale:number,number:number,seed:number):Uint8Array{
 const w=new Writer(),rand=lcg(seed),mbw=(stream.width+15)>>4,mbh=(stream.height+15)>>4,flv=stream.codec==='flv';
 if(flv){
  w.put(17,1);w.put(5,stream.flvEscape??1);w.put(8,number&255);
  const code=sizeCodes[`${stream.width}x${stream.height}`];
  if(code!==undefined)w.put(3,code);
  else if(stream.width<=255&&stream.height<=255){w.put(3,0);w.put(8,stream.width);w.put(8,stream.height);}
  else{w.put(3,1);w.put(16,stream.width);w.put(16,stream.height);}
  w.put(2,type==='I'?0:type==='P'?1:2);w.put(1,1);w.put(5,qscale);
 }else{
  const format=h263Formats.findIndex(([fw,fh])=>fw===stream.width&&fh===stream.height);
  w.put(22,0x20);w.put(8,number&255);w.put(1,1);w.put(1,0);w.put(3,0);w.put(3,format);w.put(1,type==='I'?0:1);w.put(4,0);w.put(5,qscale);w.put(1,0);
 }
 if(stream.pei){w.put(1,1);w.put(8,0xa5);w.put(1,1);w.put(8,0x3c);}
 w.put(1,0);
 const mv=new Int32Array(2*mbw*mbh);let q=qscale,sliceRow=0;
 const coefficients=(intra:boolean):Coefficient[]=>{
  const out:Coefficient[]=[];let index=intra?1:0;const count=1+rand(4);
  for(let k=0;k<count&&index<64;k++){
   const run=Math.min(rand(k?12:4),63-index),pick=rand(10);
   const big=flv&&(stream.flvEscape??1)?[70,500,1023,63][rand(4)]!:[127,128,200,1000][rand(4)]!;
   const level=(pick<6?1+rand(3):pick<8?4+rand(20):big)*(rand(2)?-1:1);
   out.push({run,level});index+=run+1;
  }
  return out;
 };
 const putBlock=(list:readonly Coefficient[])=>{
  list.forEach(({run,level},i)=>{
   const last=i===list.length-1?1:0,abs=Math.abs(level);
   let code=-1;for(let t=0;t<102;t++)if((t>=58?1:0)===last&&interRun[t]===run&&interLevel[t]===abs){code=t;break;}
   if(code>=0&&rand(8)){w.put(tcoefPairs[code]![1],tcoefPairs[code]![0]);w.put(1,level<0?1:0);return;}
   // The escape (also for codes that have a regular form: decoders accept both).
   w.put(tcoefPairs[102]![1],tcoefPairs[102]![0]);
   if(flv&&(stream.flvEscape??1)){
    if(abs<64){w.put(1,0);w.put(1,last);w.put(6,run);w.put(7,level&0x7f);}
    else{w.put(1,1);w.put(1,last);w.put(6,run);w.put(11,level&0x7ff);}
   }else{
    w.put(1,last);w.put(6,run);
    if(abs<128)w.put(8,level&0xff);
    else{w.put(8,128);w.put(5,level&0x1f);w.put(6,(level>>5)&0x3f);}
   }
  });
 };
 for(let mby=0;mby<mbh;mby++){
  if(stream.gobs&&mby>0&&rand(2)){
   // A GOB header (GBSC, GN, GFID, GQUANT) continuing at this row, after optional GSTUFF zeros.
   w.put(rand(5),0);w.put(17,1);w.put(5,mby);w.put(2,rand(4));q=1+rand(12);w.put(5,q);sliceRow=mby;
  }
  for(let mbx=0;mbx<mbw;mbx++){
   const xy=mby*mbw+mbx,decision=type==='I'?3:rand(10);
   if(type!=='I'&&decision<3){w.put(1,1);mv[2*xy]=mv[2*xy+1]=0;continue;}
   const intra=type==='I'||decision>=8,dquant=rand(5)===0&&q>2&&q<30,cbpc=rand(4),cbpy=rand(16);
   if(rand(12)===0){if(type!=='I')w.put(1,0);const s=type==='I'?intraMcbpcPairs[8]!:interMcbpcPairs[20]!;w.put(s[1],s[0]);}
   if(type!=='I')w.put(1,0);
   const index=type==='I'?cbpc|(dquant?4:0):cbpc|(intra?4:0)|(dquant?8:0),pair=(type==='I'?intraMcbpcPairs:interMcbpcPairs)[index]!;
   w.put(pair[1],pair[0]);
   const cbpyPair=cbpyPairs[intra?cbpy:cbpy^0xf]!;w.put(cbpyPair[1],cbpyPair[0]);
   if(dquant){const d=rand(4);w.put(2,d);q=Math.min(31,Math.max(1,q+[-1,-2,1,2][d]!));}
   mv[2*xy]=mv[2*xy+1]=0;
   if(!intra){
    for(let k=0;k<2;k++){
     const left=mbx>0?mv[2*(xy-1)+k]!:0;
     let pred:number;
     if(mby===sliceRow)pred=left;
     else{const above=mv[2*(xy-mbw)+k]!,right=mbx+1<mbw?mv[2*(xy-mbw+1)+k]!:0;pred=Math.max(Math.min(left,above),Math.min(Math.max(left,above),right));}
     const target=rand(64)-32,diff=((target-pred+32)%64+64)%64-32;
     const p=mvPairs[Math.abs(diff)]!;w.put(p[1],p[0]);if(diff)w.put(1,diff<0?1:0);
     mv[2*xy+k]=target;
    }
   }
   const cbp=(cbpy<<2)|cbpc;
   for(let i=0;i<6;i++){
    if(intra){const dc=[1,254,255,17,200][rand(5)]!;w.put(8,dc);}
    if(cbp&(32>>i))putBlock(coefficients(intra));
   }
  }
 }
 if(w.length%8)w.put(8-w.length%8,0);
 return w.bytes();
}

// ------------------------------------------------------------------------------------------------ an independent decoder

interface Planes {y:Uint8Array;u:Uint8Array;v:Uint8Array}
/**
 * An independent H.263 / FLV1 decoder: the clause 5 syntax without optional modes (and the FLV picture header and escapes),
 * the median vector prediction with the picture-edge and GOB rules, half-pel bilinear prediction with the chroma rounding
 * of 6.1.1 from references clamped at the macroblock-aligned picture, the H.263 dequantisation and the C simple IDCT. It
 * keeps the reference rules of the decoders it restates: droppable FLV pictures are skipped until a reference exists and
 * never become one; a first inter picture predicts from luma 16 / chroma 128 over the visible picture and 0 in the
 * macroblock padding.
 */
function naiveDecode(codec:'h263'|'flv',packets:readonly Uint8Array[]):Array<{width:number;height:number;planes:[Uint8Array,Uint8Array,Uint8Array];type:string}>{
 const out:Array<{width:number;height:number;planes:[Uint8Array,Uint8Array,Uint8Array];type:string}>=[];
 let last:Planes|null=null,next:Planes|null=null;
 for(const packet of packets){
  const bits=new Reader(packet);let width:number,height:number,type:string,q:number,escape=0;
  if(codec==='flv'){
   expect(bits.read(17)).toBe(1);escape=bits.read(5);bits.read(8);
   const code=bits.read(3);
   [width,height]=(code===0?[bits.read(8),bits.read(8)]:code===1?[bits.read(16),bits.read(16)]:[[352,288],[176,144],[128,96],[320,240],[160,120]][code-2]!) as [number,number];
   type=['I','P','D'][bits.read(2)]!;bits.read(1);q=bits.read(5);
  }else{
   expect(bits.read(22)).toBe(0x20);bits.read(8);expect(bits.read(2)).toBe(2);bits.read(3);
   [width,height]=h263Formats[bits.read(3)]! as [number,number];type=bits.read(1)?'P':'I';expect(bits.read(4)).toBe(0);q=bits.read(5);bits.read(1);
  }
  while(bits.read(1))bits.read(8);
  const mbw=(width+15)>>4,mbh=(height+15)>>4,W=mbw*16,H=mbh*16;
  if(type==='D'&&!last)continue;
  const cur:Planes={y:new Uint8Array(W*H),u:new Uint8Array(W*H/4),v:new Uint8Array(W*H/4)};
  last=next;if(type!=='D')next=cur;
  if(!last&&type!=='I'){
   // Only the visible picture (and its rounded-up chroma) is painted; the padding to the macroblock grid stays zero.
   last={y:new Uint8Array(W*H),u:new Uint8Array(W*H/4),v:new Uint8Array(W*H/4)};
   for(let y=0;y<height;y++)for(let x=0;x<width;x++)last.y[y*W+x]=16;
   for(let y=0;y<Math.ceil(height/2);y++)for(let x=0;x<Math.ceil(width/2);x++){last.u[y*W/2+x]=128;last.v[y*W/2+x]=128;}
  }
  const mv=new Int32Array(2*mbw*mbh);let sliceRow=0;
  const sample=(plane:Uint8Array,pw:number,ph:number,x:number,y:number)=>plane[Math.min(ph-1,Math.max(0,y))*pw+Math.min(pw-1,Math.max(0,x))]!;
  for(let mby=0;mby<mbh;mby++)for(let mbx=0;mbx<mbw;mbx++){
   // A GOB header where 16 zero bits follow a macroblock boundary.
   if(bits.peek(16)===0&&(mbx|mby)){bits.read(16);while(!bits.read(1));expect(bits.read(5)).toBe(mby);bits.read(2);q=bits.read(5);sliceRow=mby;expect(mbx).toBe(0);}
   const xy=mby*mbw+mbx;
   let intra=type==='I',cbpc=0,dquant=false,skip=false;
   for(;;){
    if(type!=='I'&&bits.read(1)){skip=true;break;}
    const index=type==='I'?readIntraMcbpc(bits):readInterMcbpc(bits);
    if(index===(type==='I'?8:20))continue;
    expect(index<(type==='I'?8:16),'no 4MV in the synthetic streams').toBe(true);
    cbpc=index&3;if(type==='I')dquant=(index&4)!==0;else{intra=(index&4)!==0;dquant=(index&8)!==0;}
    break;
   }
   mv[2*xy]=mv[2*xy+1]=0;
   const ls=W,destY=mby*16*W+mbx*16,destC=mby*8*(W/2)+mbx*8;
   const predict=(vx:number,vy:number)=>{
    const cx=(vx>>2)*2+((vx&3)?1:0),cy=(vy>>2)*2+((vy&3)?1:0);
    const one=(src:Uint8Array,dst:Uint8Array,pw:number,ph:number,x0:number,y0:number,size:number,hx:number,hy:number)=>{
     const fx=hx>>1,fy=hy>>1,ax=hx&1,ay=hy&1;
     for(let y=0;y<size;y++)for(let x=0;x<size;x++){
      const X=x0+x+fx,Y=y0+y+fy,a=sample(src,pw,ph,X,Y),b=sample(src,pw,ph,X+1,Y),c=sample(src,pw,ph,X,Y+1),d=sample(src,pw,ph,X+1,Y+1);
      dst[(y0+y)*pw+x0+x]=ax&&ay?(a+b+c+d+2)>>2:ax?(a+b+1)>>1:ay?(a+c+1)>>1:a;
     }
    };
    one(last!.y,cur.y,W,H,mbx*16,mby*16,16,vx,vy);one(last!.u,cur.u,W/2,H/2,mbx*8,mby*8,8,cx,cy);one(last!.v,cur.v,W/2,H/2,mbx*8,mby*8,8,cx,cy);
   };
   if(skip){predict(0,0);continue;}
   let cbpy=readCbpy(bits);if(!intra)cbpy^=0xf;
   if(dquant)q=Math.min(31,Math.max(1,q+[-1,-2,1,2][bits.read(2)]!));
   if(!intra){
    for(let k=0;k<2;k++){
     const left=mbx>0?mv[2*(xy-1)+k]!:0;
     const pred=mby===sliceRow?left:(()=>{const above=mv[2*(xy-mbw)+k]!,right=mbx+1<mbw?mv[2*(xy-mbw+1)+k]!:0;return Math.max(Math.min(left,above),Math.min(Math.max(left,above),right));})();
     const code=readMvd(bits);let v=pred+(code&&bits.read(1)?-code:code);
     v=((v+32)%64+64)%64-32;mv[2*xy+k]=v;
    }
    predict(mv[2*xy]!,mv[2*xy+1]!);
   }
   const cbp=(cbpy<<2)|cbpc;
   for(let i=0;i<6;i++){
    const block=new Int16Array(64);let index=0,coded=false;
    if(intra){let dc=bits.read(8);if(dc===255)dc=128;block[0]=dc*8;index=1;}
    if(cbp&(32>>i)){
     coded=true;
     for(;;){
      const code=readTcoef(bits);let last2:number,run:number,level:number;
      if(code===102){
       if(codec==='flv'&&escape){const is11=bits.read(1);last2=bits.read(1);run=bits.read(6);level=bits.signed(is11?11:7);}
       else{last2=bits.read(1);run=bits.read(6);level=bits.signed(8);if(level===-128){const low=bits.read(5);level=low+32*bits.signed(6);}}
      }else{last2=code>=58?1:0;run=interRun[code]!;level=bits.read(1)?-interLevel[code]!:interLevel[code]!;}
      index+=run;expect(index<64).toBe(true);
      block[zigzag[index]!]=level<0?level*2*q-((q-1)|1):level*2*q+((q-1)|1);index++;
      if(last2)break;
     }
    }
    const luma=i<4,stride=luma?ls:ls/2,plane=luma?cur.y:i===4?cur.u:cur.v,at=luma?destY+(i>>1)*8*ls+(i&1)*8:destC;
    if(intra)simpleIdctPutC(block,plane,at,stride);
    else if(coded)simpleIdctAddC(block,plane,at,stride);
   }
  }
  // The picture ends with zero bits.
  while(bits.left>0)expect(bits.read(1)).toBe(0);
  const crop=(plane:Uint8Array,pw:number,w:number,h:number)=>{const o=new Uint8Array(w*h);for(let r=0;r<h;r++)o.set(plane.subarray(r*pw,r*pw+w),r*w);return o;};
  const cw=(width+1)>>1,ch=(height+1)>>1;
  out.push({width,height,planes:[crop(cur.y,W,width,height),crop(cur.u,W/2,cw,ch),crop(cur.v,W/2,cw,ch)],type:type==='I'?'I':'P'});
 }
 return out;
}
function portDecode(codec:'h263'|'flv',packets:readonly Uint8Array[]):Mpeg4DecodedFrame[]{
 const decoder=new H263VideoDecoder({codec,idct:'c'}),out:Mpeg4DecodedFrame[]=[];
 packets.forEach((packet,i)=>out.push(...decoder.decode(packet,i)));
 out.push(...decoder.decode(new Uint8Array(0)));
 return out;
}
function expectSame(codec:'h263'|'flv',packets:readonly Uint8Array[],label:string):Mpeg4DecodedFrame[]{
 const mine=portDecode(codec,packets),reference=naiveDecode(codec,packets);
 expect(mine.length,label).toBe(reference.length);
 mine.forEach((frame,i)=>{
  expect([frame.width,frame.height,frame.pictType],`${label} ${i}`).toEqual([reference[i]!.width,reference[i]!.height,reference[i]!.type]);
  for(let p=0;p<3;p++)expect(Buffer.from(frame.planes[p]!).equals(Buffer.from(reference[i]!.planes[p]!)),`${label} frame ${i} plane ${p}`).toBe(true);
 });
 return mine;
}

describe('H.263 and FLV1 decoding against an independent restatement',()=>{
 it('decodes synthetic baseline H.263 pictures with every macroblock kind, escapes, stuffing, DQUANT and GOB headers',()=>{
  for(const [width,height] of h263Formats.slice(1,4)){
   for(const gobs of [false,true]){
    const stream:Stream={codec:'h263',width:width!,height:height!,gobs,pei:gobs};
    const packets=['I','P','P','I','P'].map((type,i)=>writePicture(stream,type as 'I'|'P',[5,8,3,12,2][i]!,i,width!*7+i+(gobs?99:0)));
    const frames=expectSame('h263',packets,`${width}x${height} gobs ${gobs}`);
    expect(frames.map(frame=>frame.pictType).join('')).toBe('IPPIP');
    expect(frames.every(frame=>frame.info.sampleAspectRatio.num===12&&frame.info.sampleAspectRatio.den===11&&frame.info.frameRate.num===30000&&frame.info.frameRate.den===1001)).toBe(true);
   }
  }
 });
 it('decodes synthetic FLV1 pictures at every size code, both escape formats and droppable pictures',()=>{
  const sizes:readonly (readonly [number,number])[]=[[352,288],[176,144],[128,96],[320,240],[160,120],[100,50],[37,23],[300,260]];
  for(const [width,height] of sizes)for(const flvEscape of [0,1] as const){
   const stream:Stream={codec:'flv',width,height,flvEscape,pei:width===37};
   const types=['I','D','P','D','P','I','D'] as const;
   const packets=types.map((type,i)=>writePicture(stream,type,[4,6,2,9,1,7,3][i]!,i,width*13+height+flvEscape));
   const frames=expectSame('flv',packets,`${width}x${height} escape ${flvEscape}`);
   // ff_h263_decode_frame skips the droppable picture met before any reference (s->last_pic of the previous frame start).
   expect(frames.length).toBe(6);
   expect(frames.every(frame=>frame.info.sampleAspectRatio.num===0&&frame.info.frameRate.num===0)).toBe(true);
  }
 });
 it('predicts a first inter picture from the luma 16 / chroma 128 dummy reference, zero in the macroblock padding',()=>{
  const stream:Stream={codec:'flv',width:64,height:48};
  expectSame('flv',[writePicture(stream,'P',3,0,5),writePicture(stream,'P',3,1,6)],'dummy');
  // Sizes off the macroblock grid: vectors reaching into the padding predict from 0 there, not from 16 / 128.
  for(const [width,height] of [[100,50],[37,23],[300,260]] as const)for(const flvEscape of [0,1] as const){
   const odd:Stream={codec:'flv',width,height,flvEscape};
   const frames=expectSame('flv',['P','D','P','I','P'].map((type,i)=>writePicture(odd,type as 'I'|'P'|'D',[3,5,2,6,4][i]!,i,width*3+height+flvEscape)),`dummy ${width}x${height} escape ${flvEscape}`);
   expect(frames.length).toBe(5);
  }
  const h263:Stream={codec:'h263',width:128,height:96};
  const decoder=new H263VideoDecoder({codec:'h263',idct:'c'});
  decoder.decode(writePicture(h263,'P',6,0,7));
  expect(decoder.dummyReferences).toBe(1);
  expectSame('h263',[writePicture(h263,'P',6,0,7),writePicture(h263,'P',4,1,8)],'h263 dummy');
 });
 it('decodes the port encoders\' own H.263 and FLV1 output like the restatement (C IDCT)',()=>{
  const options:H263EncoderOptions={width:176,height:144,timeBase:{num:1,den:25},frameRate:{num:25,den:1},sampleAspectRatio:{num:0,den:1},bitRate:200000,bitRateTolerance:4000000,globalQuality:null,qmin:2,qmax:31,gopSize:6,dsp:'c'};
  const frames=(width:number,height:number,count:number)=>Array.from({length:count},(_,f)=>{
   const cw=(width+1)>>1,ch=(height+1)>>1,y=new Uint8Array(width*height),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
   for(let r=0;r<height;r++)for(let c=0;c<width;c++)y[r*width+c]=Math.max(0,Math.min(255,Math.round(128+60*Math.sin((c+3*f)/5)+40*Math.cos((r+f)/3))));
   for(let i=0;i<u.length;i++){u[i]=(90+i*7+f)&255;v[i]=(160+(i>>2)-f)&255;}
   return {planes:[y,u,v] as [Uint8Array,Uint8Array,Uint8Array],linesizes:[width,cw,cw] as [number,number,number],pts:f};
  });
  const run=(encoder:H263VideoEncoder,input:ReturnType<typeof frames>)=>{const out:Uint8Array[]=[];for(const frame of input){const p=encoder.encode(frame);if(p)out.push(p.data);}for(;;){const p=encoder.encode(null);if(!p)break;out.push(p.data);}return out;};
  expectSame('h263',run(new H263VideoEncoder(options,{maxPacketBytes:1<<22}),frames(176,144,8)),'h263 encoder');
  for(const [width,height,q] of [[176,144,null],[100,50,354],[320,240,118]] as const)
   expectSame('flv',run(new FlvVideoEncoder({...options,width,height,globalQuality:q},{maxPacketBytes:1<<22}),frames(width,height,8)),`flv encoder ${width}x${height}`);
 });
});

describe('H.263 and FLV1 decoder refusals',()=>{
 const h263Header=(format:number,extra:(w:Writer)=>void)=>{const w=new Writer();w.put(22,0x20);w.put(8,0);w.put(1,1);w.put(1,0);w.put(3,0);w.put(3,format);extra(w);w.put(64,0xffffffff);w.put(64,0);return w.bytes();};
 it('refuses PLUSPTYPE pictures and the H.263v1 optional modes, and rejects damaged headers',()=>{
  const decoder=()=>new H263VideoDecoder({codec:'h263'});
  expect(()=>decoder().decode(h263Header(7,w=>w.put(3,1)))).toThrow(Mpeg4UnsupportedError);
  expect(()=>decoder().decode(h263Header(6,w=>w.put(3,1)))).toThrow(/PLUSPTYPE/);
  expect(()=>decoder().decode(h263Header(2,w=>{w.put(1,0);w.put(1,1);w.put(3,0);w.put(5,4);w.put(1,0);}))).toThrow(/Annex D/);
  expect(()=>decoder().decode(h263Header(2,w=>{w.put(1,0);w.put(1,0);w.put(1,0);w.put(1,1);w.put(1,0);w.put(5,4);w.put(1,0);}))).toThrow(/Annex F/);
  expect(()=>decoder().decode(h263Header(2,w=>{w.put(1,0);w.put(3,0);w.put(1,1);w.put(5,4);w.put(1,0);}))).toThrow(/Annex G/);
  expect(()=>decoder().decode(h263Header(2,w=>{w.put(1,0);w.put(1,0);w.put(1,1);}))).toThrow(/SAC/);
  expect(()=>decoder().decode(h263Header(0,w=>w.put(8,0)))).toThrow(Mpeg4DecodeError);
  expect(()=>decoder().decode(Uint8Array.of(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30))).toThrow(/Bad picture start code/);
  const flv=()=>new H263VideoDecoder({codec:'flv'});
  expect(()=>flv().decode(Uint8Array.of(0,0,0x88,0,0,0,0,0,0,0))).toThrow(/Bad picture format/);
  expect(()=>flv().decode(Uint8Array.of(0,0,0x80,0x03,0x80,0,0,0,0,0))).toThrow(/Picture size 0x0 is invalid/);
  expect(()=>new H263VideoDecoder({codec:'h264' as 'h263'})).toThrow(TypeError);
 });
 it('refuses size changes, trailing data after the last macroblock and FLV slices that end early',()=>{
  const a=writePicture({codec:'flv',width:64,height:48},'I',4,0,1),b=writePicture({codec:'flv',width:80,height:48},'I',4,1,2);
  const decoder=new H263VideoDecoder({codec:'flv'});decoder.decode(a);
  expect(()=>decoder.decode(b)).toThrow(/change the picture size/);
  const junk=Uint8Array.from([...writePicture({codec:'h263',width:128,height:96},'I',4,0,3),0xff,0xff,0xff]);
  expect(()=>new H263VideoDecoder({codec:'h263'}).decode(junk)).toThrow(/padding-bug workarounds are not implemented/);
  const early=writePicture({codec:'flv',width:64,height:48},'I',4,0,1).slice(0,12);
  expect(()=>new H263VideoDecoder({codec:'flv'}).decode(Uint8Array.from([...early,0,0,0,0]))).toThrow(Mpeg4DecodeError);
 });
});

describe('H.263 parser and probe',()=>{
 /** Naive restatement: every byte-aligned picture start code whose following byte exists starts a packet after the first. */
 const naiveSplit=(data:Uint8Array)=>{
  const starts:number[]=[];for(let p=0;p+3<data.length;p++)if(data[p]===0&&data[p+1]===0&&(data[p+2]!&0xfc)===0x80)starts.push(p);
  const bounds=[0,...starts.slice(1),data.length],out:Array<[number,number]>=[];
  for(let i=0;i+1<bounds.length;i++)out.push([bounds[i]!,bounds[i+1]!]);
  return data.length?out:[];
 };
 it('splits raw streams like h263_find_frame_end with ff_combine_frame',()=>{
  const pictures=[0,1,2,3].map(i=>writePicture({codec:'h263',width:128,height:96},i?'P':'I',5,i,i+40));
  const stream=Uint8Array.from([7,7,...pictures.flatMap(p=>[...p])]);
  expect(splitH263Frames(stream)).toEqual(naiveSplit(stream));
  expect(splitH263Frames(stream).length).toBe(4);
  // A start code without a following byte at the very end is not detected; neither is a stream without start codes.
  const tail=Uint8Array.from([...pictures[0]!,0,0,0x80]);
  expect(splitH263Frames(tail)).toEqual(naiveSplit(tail));
  expect(splitH263Frames(Uint8Array.of(1,2,3))).toEqual([[0,3]]);
  expect(splitH263Frames(new Uint8Array(0))).toEqual([]);
 });
 /** h263_probe over a uint64_t window (BigInt), restated from libavformat/h263dec.c. */
 const naiveProbe=(buf:Uint8Array)=>{
  let code=(1n<<64n)-1n,valid=0,invalid=0,resChange=0,lastSrc=-1,lastGn=0,lastTr=-1;
  for(const byte of buf){
   code=((code<<8n)+BigInt(byte))&((1n<<64n)-1n);
   if((code&0xfffffc000000n)===0x80000000n){
    const tr=Number((code>>18n)&0xffn),src=Number((code>>10n)&7n);
    if(src!==lastSrc&&lastSrc>0&&lastSrc<6&&src<6)resChange++;
    if(tr===lastTr){invalid++;continue;}
    if(src!==7&&!(code&(1n<<9n))&&(code&(1n<<5n))){invalid++;continue;}
    if((code&0x30000n)===0x20000n&&src){valid++;lastGn=0;}else invalid++;
    lastSrc=src;lastTr=tr;
   }else if((code&0xffff80000000n)===0x80000000n){const gn=Number((code>>26n)&0x1fn);if(gn<lastGn)invalid++;else lastGn=gn;}
  }
  return valid>2*invalid+2*resChange+3?50:valid>2*invalid?25:0;
 };
 it('scores buffers like h263_probe',()=>{
  const pictures=Array.from({length:8},(_,i)=>writePicture({codec:'h263',width:176,height:144},i%4?'P':'I',6,i,i+70)),stream=Uint8Array.from(pictures.flatMap(p=>[...p]));
  for(const n of [16,200,2048,4096,stream.length])expect(h263Probe(stream.subarray(0,n)),String(n)).toBe(naiveProbe(stream.subarray(0,n)));
  expect(h263Probe(stream)).toBe(50);
  const gobbed=Uint8Array.from(Array.from({length:6},(_,i)=>writePicture({codec:'h263',width:176,height:144,gobs:true},i?'P':'I',6,i,i+90)).flatMap(p=>[...p]));
  expect(h263Probe(gobbed)).toBe(naiveProbe(gobbed));
  let seed=3;const noise=Uint8Array.from({length:5000},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});
  expect(h263Probe(noise)).toBe(naiveProbe(noise));
  const same=Uint8Array.from([...pictures[0]!,...pictures[0]!,...pictures[0]!]);// repeated temporal references are invalid
  expect(h263Probe(same)).toBe(naiveProbe(same));
 });
 it('takes r_frame_rate from the standard rates for constant-rate FLV timestamps',()=>{
  const times=(num:number,den:number,count:number)=>Array.from({length:count},(_,k)=>BigInt(Math.floor(k*1000*den/num+0.5)));
  expect(flvFrameRate({num:25n,den:1n},times(25,1,10))).toEqual({num:25n,den:1n});
  expect(flvFrameRate({num:30n,den:1n},times(30,1,40))).toEqual({num:30n,den:1n});
  expect(flvFrameRate({num:2997n,den:100n},times(30000,1001,40))).toEqual({num:30000n,den:1001n});
  expect(flvFrameRate({num:25n,den:2n},times(25,2,12))).toEqual({num:25n,den:2n});
  expect(flvFrameRate({num:60n,den:1n},times(60,1,20))).toEqual({num:60n,den:1n});
  // Variable timing, too few frames, no metadata framerate and non-standard rates are not modeled.
  expect(flvFrameRate({num:25n,den:1n},[0n,40n,80n,130n])).toBeNull();
  expect(flvFrameRate({num:25n,den:1n},times(25,1,3))).toBeNull();
  expect(flvFrameRate({num:0n,den:1n},times(25,1,10))).toBeNull();
  expect(flvFrameRate({num:333n,den:10n},times(333,10,10))).toBeNull();
 });
});

describe('FLV1 encoder, muxer and demuxer',()=>{
 const options:H263EncoderOptions={width:320,height:240,timeBase:{num:1,den:25},frameRate:{num:25,den:1},sampleAspectRatio:{num:1,den:1},bitRate:200000,bitRateTolerance:4000000,globalQuality:590,qmin:2,qmax:31,gopSize:3,dsp:'neon'};
 const frame=(width:number,height:number,f:number)=>{const cw=(width+1)>>1,ch=(height+1)>>1,y=new Uint8Array(width*height);for(let i=0;i<y.length;i++)y[i]=(i*31+f*17+((i/width)|0)*5)&255;return {planes:[y,new Uint8Array(cw*ch).fill(100+f),new Uint8Array(cw*ch).fill(140)] as [Uint8Array,Uint8Array,Uint8Array],linesizes:[width,cw,cw] as [number,number,number],pts:f};};
 it('writes ff_flv_encode_picture_header: escape format 1, the temporal reference, the size codes, the deblocking flag',()=>{
  const cases:readonly (readonly [number,number,number])[]=[[352,288,2],[176,144,3],[128,96,4],[320,240,5],[160,120,6],[100,50,0],[255,16,0],[256,16,1],[300,260,1]];
  for(const [width,height,code] of cases){
   const encoder=new FlvVideoEncoder({...options,width,height,timeBase:{num:1,den:12}},{maxPacketBytes:1<<22});
   for(let f=0;f<4;f++){
    const packet=encoder.encode(frame(width,height,f))!,bits=new Reader(packet.data);
    expect([bits.read(17),bits.read(5),bits.read(8),bits.read(3)],`${width}x${height} ${f}`).toEqual([1,1,Math.floor(f*30/12)&255,code]);
    if(code===0)expect([bits.read(8),bits.read(8)]).toEqual([width,height]);
    if(code===1)expect([bits.read(16),bits.read(16)]).toEqual([width,height]);
    expect([bits.read(2),bits.read(1),bits.read(5),bits.read(1)]).toEqual([f%3?1:0,1,5,0]);
    expect(packet.key).toBe(f%3===0);
   }
  }
  expect(flvSizeError(65535,65535)).toBeNull();expect(flvSizeError(65536,16)).toBe('FLV does not support resolutions above 16bit');
  expect(()=>new FlvVideoEncoder({...options,width:16,height:70000},{maxPacketBytes:1<<20})).toThrow(/above 16bit/);
  expect(()=>new FlvVideoEncoder({...options,width:100,height:100,qmin:9,qmax:3},{maxPacketBytes:1<<20})).toThrow(/qmin and or qmax are invalid/);
  expect(new FlvVideoEncoder(options,{maxPacketBytes:1<<20}).codec).toBe('flv');
 });
 it('muxes FLV1 tags (codec id 2, the flags byte only, no sequence header or end tag) and demuxes them back',()=>{
  const packets=[0,1,2].map(f=>Uint8Array.of(0,0,0x84,f,1,2,3));
  const stream={kind:'video' as const,codec:'flv1' as const,extradata:null,bitRate:200000n,width:320,height:240,avgFrameRate:{num:25n,den:1n}};
  const write=(final:{duration:bigint;fileSize:bigint}|null)=>{const muxer=new FlvMuxer([stream],{metadata:[{key:'encoder',value:'Lavf63.1.102'}],final});const out=[muxer.header(),...packets.map((p,i)=>muxer.packet(0,p,BigInt(40*i),BigInt(40*i),40n,i===0)),muxer.trailer()];return {muxer,bytes:Uint8Array.from(out.flatMap(b=>[...b]))};};
  const measured=write(null),{bytes}=write({duration:measured.muxer.duration,fileSize:measured.muxer.bytes});
  expect(measured.muxer.duration).toBe(120n);expect(BigInt(bytes.length)).toBe(measured.muxer.bytes);
  expect(bytes[4]).toBe(1);// FLV_HEADER_FLAG_HASVIDEO
  const text=String.fromCharCode(...bytes);
  const at=text.indexOf('videocodecid')+12;expect(new DataView(bytes.buffer,at+1,8).getFloat64(0)).toBe(2);
  expect(text.indexOf('encoder')).toBeGreaterThan(0);
  // The last tag: a video tag of 1 + 7 bytes at 80 ms with the inter flags 0x22, then the previous tag size 8 + 11.
  const tail=bytes.subarray(bytes.length-4-11-8);
  expect([...tail.subarray(0,11)]).toEqual([9,0,0,8,0,0,80,0,0,0,0]);expect(tail[11]).toBe(0x22);
  expect(new DataView(tail.buffer,tail.byteOffset+tail.length-4).getUint32(0)).toBe(19);
  const file=demuxFlv(bytes,{maxPackets:10});
  expect(file.streams.map(s=>[s.kind,s.codec])).toEqual([['video','flv1']]);
  expect(file.packets.map(p=>[p.dts,p.key,[...p.data]])).toEqual(packets.map((p,i)=>[BigInt(40*i),i===0,[...p]]));
  expect(()=>new FlvMuxer([{...stream,extradata:Uint8Array.of(1)}],{metadata:[],final:null})).toThrow(/extradata/);
 });
});

describe('FLV1 output options',()=>{
 const prepare=(args:string)=>prepareMpegVideoOutput(parseArgv(args.split(' ')),'darwin-arm64');
 const lavfi='-f lavfi -i testsrc=size=320x240:rate=25';
 it('selects flv like av_guess_format and the flv muxer\'s default video codec',()=>{
  const command=(args:string)=>parseArgv(args.split(' '));
  expect(wantsFlvVideo(command(`${lavfi} out.flv`))).toBe(true);
  expect(wantsFlvVideo(command(`${lavfi} -c:v flv out.bin`))).toBe(true);
  expect(wantsFlvVideo(command(`${lavfi} -f flv out.bin`))).toBe(true);
  expect(wantsFlvVideo(command(`${lavfi} -c:v h263 out.flv`))).toBe(false);
  expect(wantsH263Video(command(`${lavfi} out.flv`))).toBe(false);
  expect(h263OutputMuxer(command(`${lavfi} out.FLV`).outputs[0]!)).toBe('flv');
  const request=prepare(`${lavfi} -q:v 4 -g 30 out.flv`)!.request as H263VideoRequest;
  expect([request.codec,request.muxer,request.globalQuality,request.gopSize]).toEqual(['flv','flv',472,30]);
  expect(prepare(`${lavfi} out.flv`)!.command.outputs[0]!.options.slice(-2)).toEqual([{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
  expect(()=>prepare(`${lavfi} -c:v flv out.mkv`)).toThrow(/flv muxer \(\.flv, -f flv\) only/);
  expect(()=>prepare(`${lavfi} -obmc 1 out.flv`)).toThrow(/h263 encoder options/);
  expect(()=>prepare(`${lavfi} -c:v h263p out.mkv`)).toThrow(/h263p encoder/);
  expect((prepare(`${lavfi} -flags +mv4 out.flv`)!.request as H263VideoRequest).refusal).toMatch(/FLV1 four-vector/);
 });
 it('orders the flv ff_mpv_encode_init failures: the 16-bit limit, interlacing, closed GOP, low delay, qmin/qmax',()=>{
  const base={codec:'flv' as const,flags:0,qmin:2,qmax:31};
  expect(h263OpenError(base,100,50)).toBeNull();
  expect(h263OpenError(base,70000,50)).toEqual({message:'FLV does not support resolutions above 16bit',status:234});
  expect(h263OpenError({...base,flags:262144},70000,50)!.message).toMatch(/16bit/);
  expect(h263OpenError({...base,flags:262144,qmin:5,qmax:3},100,50)!.message).toBe('interlacing not supported by codec');
  expect(h263OpenError({...base,flags:2147483648},100,50)!.status).toBe(176);
  expect(h263OpenError({...base,qmin:5,qmax:3},101,51)!.message).toMatch(/qmin and or qmax/);
  // The h263 picture size checks do not apply to FLV1.
  expect(h263OpenError({...base,codec:'h263'},100,100)!.message).toMatch(/not valid for the H\.263 codec/);
 });
});
