import {describe,it,expect} from 'vitest';
import {createMjpegDecoder,findMjpegMarker,inspectMjpegExif,mjpegIdctPermutation,mjpegPlaneLayout,simpleIdctPutC,simpleIdctPutNeon,MjpegError,MjpegUnsupportedError} from '@edge-ffmpeg/avcodec';
import type {MjpegIdct} from '@edge-ffmpeg/avcodec';
import {openJpegStream,JpegStreamUnsupportedError} from '@edge-ffmpeg/containers';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {jpegProbeScore,mjpegRawProbeScore,probeJpegInput} from '../../packages/avformat/src/jpeg-probe.js';
import {writeJpeg,noiseLevels,standardLuminanceQuant} from '../helpers/jpeg-writer.js';

// ---------------------------------------------------------------------------------------------------------------
// Independent restatement: the 8x8 inverse DCT as a sum over the integer cosine table W(u, x) = ±W[k] (k from
// (2x+1)u mod 32, with W4 standing in for the DC basis), evaluated in wrapping 32-bit arithmetic, and the stage
// semantics of the two IDCTs: C rows with the DC-only shortcut, NEON rows without it; C columns with a 32-bit
// rounding offset and clip, NEON columns with a 16-bit offset, the high half of the sum and a saturating >>4.
// ---------------------------------------------------------------------------------------------------------------
const W=[16383,22725,21407,19266,16383,12873,8867,4520];
function cosine(u:number,x:number):number{
 if(u===0)return W[4]!;
 let m=((2*x+1)*u)%32;if(m>16)m=32-m;
 if(m===8)return 0;
 return m<8?W[m]!:-W[16-m]!;
}
const wrap=(value:number)=>value|0;
const int16=(value:number)=>(value<<16)>>16;
function naiveIdct(natural:Int16Array,idct:MjpegIdct):Uint8Array{
 const rows=new Int16Array(64),out=new Uint8Array(64);
 for(let r=0;r<8;r++){
  const input=natural.subarray(r*8,r*8+8);
  if(idct==='c'&&input.slice(1).every(v=>v===0)){for(let x=0;x<8;x++)rows[r*8+x]=int16(input[0]!*8);continue;}
  for(let x=0;x<8;x++){let sum=1024;for(let u=0;u<8;u++)sum=wrap(sum+Math.imul(cosine(u,x),input[u]!));rows[r*8+x]=int16(sum>>11);}
 }
 for(let c=0;c<8;c++)for(let y=0;y<8;y++){
  const col=(u:number)=>rows[u*8+c]!;
  if(idct==='c'){let sum=Math.imul(W[4]!,col(0)+32);for(let u=1;u<8;u++)sum=wrap(sum+Math.imul(cosine(u,y),col(u)));out[y*8+c]=Math.max(0,Math.min(255,sum>>20));}
  else{let sum=Math.imul(W[4]!,int16(col(0)+32));for(let u=1;u<8;u++)sum=wrap(sum+Math.imul(cosine(u,y),col(u)));const high=sum>>16;out[y*8+c]=Math.max(0,Math.min(255,high>>4));}
 }
 return out;
}
function randomBlock(seed:number,amplitude:number,density:number):Int16Array{
 let state=seed>>>0;const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};
 const block=new Int16Array(64);
 for(let i=0;i<64;i++)if(i===0||next()<density)block[i]=Math.round((next()*2-1)*amplitude);
 return block;
}
describe('MJPEG simple IDCTs against the cosine-sum restatement',()=>{
 it('matches the C and NEON stage semantics on sparse, dense and saturating blocks',()=>{
  let checked=0;
  for(const idct of ['c','neon'] as const){
   const permutation=mjpegIdctPermutation(idct);
   for(let seed=1;seed<=400;seed++){
    const amplitude=[8,200,1024,4000,32767][seed%5]!,natural=randomBlock(seed*7919,amplitude,[0,0.05,0.3,1][seed%4]!);
    const stored=new Int16Array(64);for(let u=0;u<64;u++)stored[permutation[u]!]=natural[u]!;
    const dest=new Uint8Array(8*11);(idct==='c'?simpleIdctPutC:simpleIdctPutNeon)(stored,dest,1,11);
    const expected=naiveIdct(natural,idct),actual=new Uint8Array(64);
    for(let y=0;y<8;y++)for(let x=0;x<8;x++)actual[y*8+x]=dest[1+y*11+x]!;
    expect(Array.from(actual),`${idct} seed ${seed}`).toEqual(Array.from(expected));checked++;
   }
  }
  expect(checked).toBe(800);
 });
 it('uses the PARTTRANS permutation for NEON and none for C',()=>{
  expect(Array.from(mjpegIdctPermutation('c'))).toEqual(Array.from({length:64},(_,i)=>i));
  const neon=mjpegIdctPermutation('neon');
  expect([neon[0],neon[1],neon[2],neon[3],neon[4],neon[8],neon[9],neon[32],neon[63]]).toEqual([0,8,16,24,4,1,9,32,63]);
  expect(new Set(neon).size).toBe(64);
 });
});

// ---------------------------------------------------------------------------------------------------------------
// Independent baseline decoder restatement (T.81 Annex C/F): canonical Huffman code strings, byte unstuffing with
// RST segments, DC prediction reset to 1024 (FFmpeg's unshifted level domain) at each restart, zigzag
// dequantization with int16 storage, the restated IDCT above and MCU placement clipped to the component planes.
// ---------------------------------------------------------------------------------------------------------------
const zigzag=[0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
interface NaiveTable {readonly codes:Map<string,number>}
const defaultTables=():Record<string,NaiveTable>=>{
 const table=(bits:number[],values:number[])=>{const codes=new Map<string,number>();let code=0,k=0;for(let len=1;len<=16;len++){for(let n=0;n<bits[len-1]!;n++){codes.set(code.toString(2).padStart(len,'0'),values[k++]!);code++;}code<<=1;}return {codes};};
 const acl=[1,2,3,0,4,0x11,5,0x12,0x21,0x31,0x41,6,0x13,0x51,0x61,7,0x22,0x71,0x14,0x32,0x81,0x91,0xa1,8,0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,0x24,0x33,0x62,0x72,0x82,9,0xa,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,0xf9,0xfa];
 return {'0/0':table([0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0],[0,1,2,3,4,5,6,7,8,9,10,11]),'1/0':table([0,2,1,3,3,2,4,3,5,5,4,4,0,0,1,0x7d],acl)};
};
function naiveDecode(data:Uint8Array,idct:MjpegIdct){
 const quant:number[][]=[],tables=defaultTables();let width=0,height=0,restart=0;
 const comps:{id:number;h:number;v:number;tq:number}[]=[];let planes:Uint8Array[]=[],dims:{w:number;h:number}[]=[];
 let at=2;
 while(at<data.length){
  expect(data[at]).toBe(0xff);const marker=data[at+1]!;at+=2;
  if(marker===0xd9)break;
  const len=(data[at]!<<8)|data[at+1]!,body=data.subarray(at+2,at+len);at+=len;
  if(marker===0xdb){for(let p=0;p<body.length;){const pq=body[p]!>>4,tq=body[p]!&15;p++;const values:number[]=[];for(let i=0;i<64;i++){values.push(pq?(body[p]!<<8)|body[p+1]!:body[p]!);p+=pq?2:1;}quant[tq]=values;}}
  else if(marker===0xc4){for(let p=0;p<body.length;){const tc=body[p]!>>4,th=body[p]!&15,bits=Array.from(body.subarray(p+1,p+17));p+=17;const total=bits.reduce((a,b)=>a+b,0),values=Array.from(body.subarray(p,p+total));p+=total;const codes=new Map<string,number>();let code=0,k=0;for(let l=1;l<=16;l++){for(let n=0;n<bits[l-1]!;n++){codes.set(code.toString(2).padStart(l,'0'),values[k++]!);code++;}code<<=1;}tables[`${tc}/${th}`]={codes};}}
  else if(marker===0xdd)restart=(body[0]!<<8)|body[1]!;
  else if(marker===0xc0){
   height=(body[1]!<<8)|body[2]!;width=(body[3]!<<8)|body[4]!;
   for(let i=0;i<body[5]!;i++)comps.push({id:body[6+3*i]!,h:body[7+3*i]!>>4,v:body[7+3*i]!&15,tq:body[8+3*i]!});
   const hMax=Math.max(...comps.map(c=>c.h)),vMax=Math.max(...comps.map(c=>c.v));
   dims=comps.map(c=>({w:Math.ceil(width*c.h/hMax),h:Math.ceil(height*c.v/vMax)}));
   planes=dims.map(d=>new Uint8Array(Math.ceil(d.w/8)*8*Math.ceil(d.h/8)*8));
  }else if(marker===0xda){
   const scan=Array.from({length:body[0]!},(_,i)=>({c:comps.findIndex(c=>c.id===body[1+2*i]),td:body[2+2*i]!>>4,ta:body[2+2*i]!&15}));
   // Entropy-coded segments up to the next non-RST marker.
   const segments:number[][]=[[]];
   while(at<data.length){const b=data[at]!;if(b!==0xff){segments.at(-1)!.push(b);at++;continue;}const n=data[at+1]!;if(n===0xff){at++;continue;}if(n===0){segments.at(-1)!.push(0xff);at+=2;continue;}if(n>=0xd0&&n<=0xd7){segments.push([]);at+=2;continue;}break;}
   const hMax=Math.max(...comps.map(c=>c.h)),vMax=Math.max(...comps.map(c=>c.v)),interleaved=scan.length>1;
   const mcuX=interleaved?Math.ceil(width/(8*hMax)):Math.ceil(dims[scan[0]!.c]!.w/8),mcuY=interleaved?Math.ceil(height/(8*vMax)):Math.ceil(dims[scan[0]!.c]!.h/8);
   let segment=0,bitPos=0,pred:number[]=[];
   const bit=()=>{const bytes=segments[segment]!,byte=bitPos>>3<bytes.length?bytes[bitPos>>3]!:0,value=(byte>>(7-(bitPos&7)))&1;bitPos++;return value;};
   const bitsOf=(n:number)=>{let v=0;for(let i=0;i<n;i++)v=(v<<1)|bit();return v;};
   const huff=(table:NaiveTable)=>{let code='';for(let i=0;i<16;i++){code+=bit();const sym=table.codes.get(code);if(sym!==undefined)return sym;}throw new Error('bad code');};
   const extend=(v:number,n:number)=>n===0?0:v<(1<<(n-1))?v-(1<<n)+1:v;
   for(let m=0;m<mcuX*mcuY;m++){
    if(m===0||restart&&m%restart===0){if(m)segment++;bitPos=0;pred=scan.map(()=>1024);}
    const mx=m%mcuX,my=Math.floor(m/mcuX);
    scan.forEach((s,slot)=>{
     const comp=comps[s.c]!,bh=interleaved?comp.h:1,bv=interleaved?comp.v:1,q=quant[comp.tq]!;
     for(let by=0;by<bv;by++)for(let bx=0;bx<bh;bx++){
      const natural=new Int16Array(64),t=huff(tables[`0/${s.td}`]!);
      pred[slot]=wrap(Math.imul(extend(bitsOf(t),t),q[0]!)+pred[slot]!);natural[0]=Math.max(-32768,Math.min(32767,pred[slot]!));
      for(let k=1;k<64;){const rs=huff(tables[`1/${s.ta}`]!),run=rs>>4,size=rs&15;if(rs===0)break;if(rs===0xf0){k+=16;continue;}k+=run;natural[zigzag[k]!]=int16(Math.imul(extend(bitsOf(size),size),q[k]!));k++;}
      const px=(mx*bh+bx)*8,py=(my*bv+by)*8,dim=dims[s.c]!,stride=Math.ceil(dim.w/8)*8;
      if(px<dim.w&&py<dim.h){const pixels=naiveIdct(natural,idct);for(let y=0;y<8;y++)for(let x=0;x<8;x++)planes[s.c]![(py+y)*stride+px+x]=pixels[y*8+x]!;}
     }
    });
   }
  }
 }
 return dims.map((d,i)=>{const stride=Math.ceil(d.w/8)*8,out=new Uint8Array(d.w*d.h);for(let y=0;y<d.h;y++)out.set(planes[i]!.subarray(y*stride,y*stride+d.w),y*d.w);return Array.from(out);});
}
const q=standardLuminanceQuant,q2=q.map(v=>Math.min(255,v*2));
const ycc=(h:number,v:number)=>[{id:1,h,v,tq:0},{id:2,h:1,v:1,tq:1},{id:3,h:1,v:1,tq:1}];
const crafted:Record<string,Parameters<typeof writeJpeg>[0]>={
 gray:{width:37,height:23,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,values:q}],levels:noiseLevels(1)},
 'gray 2x2 sampling':{width:21,height:19,components:[{id:1,h:2,v:2,tq:0}],quant:[{index:0,values:q}],levels:noiseLevels(2)},
 '4:2:0':{width:61,height:47,components:ycc(2,2),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(3)},
 '4:2:2':{width:33,height:17,components:ycc(2,1),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(4)},
 '4:4:4':{width:19,height:29,components:ycc(1,1),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(5)},
 '4:4:0':{width:29,height:35,components:ycc(1,2),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(6)},
 '4:1:1':{width:45,height:19,components:ycc(4,1),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(7)},
 'restart 3 with fill bytes':{width:61,height:47,components:ycc(2,2),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(8),restartInterval:3,fillBeforeRestart:2},
 'restart 1':{width:40,height:24,components:ycc(2,1),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(9),restartInterval:1},
 'separate scans':{width:33,height:21,components:ycc(2,1),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(10),scans:[{components:[0]},{components:[1,2]}]},
 'default tables':{width:20,height:20,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,values:q}],levels:noiseLevels(11,20,6),omitHuffmanTables:true},
 '16-bit quantizers, wrapping products':{width:16,height:16,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,precision:1,values:Array.from({length:64},(_,i)=>i%3?65535:255)}],levels:noiseLevels(12,30000,40)},
 'saturating levels':{width:24,height:16,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,values:new Array(64).fill(255)}],levels:noiseLevels(13,2000,60)},
};
describe('MJPEG decoder against the naive baseline restatement',()=>{
 for(const [name,options] of Object.entries(crafted))it(`decodes ${name} like the restatement with both IDCTs`,()=>{
  const data=writeJpeg(options);
  for(const idct of ['c','neon'] as const){
   const {frame,info}=createMjpegDecoder({idct,maxFrameBytes:1<<24}).decode(data);
   expect(frame.planes.map(plane=>Array.from(plane)),`${name} ${idct}`).toEqual(naiveDecode(data,idct));
   expect(info.complete).toBe(true);
  }
 });
 it('selects the native pixel formats, ranges and plane geometry',()=>{
  const formats=Object.entries(crafted).map(([name,options])=>[name,createMjpegDecoder({idct:'c',maxFrameBytes:1<<24}).decode(writeJpeg(options)).frame.pixelFormat]);
  expect(Object.fromEntries(formats)).toMatchObject({gray:'gray','gray 2x2 sampling':'gray','4:2:0':'yuvj420p','4:2:2':'yuvj422p','4:4:4':'yuvj444p','4:4:0':'yuvj440p','4:1:1':'yuvj411p'});
  const itu=writeJpeg({...crafted['4:2:0']!,segments:[{marker:0xfe,payload:new TextEncoder().encode('CS=ITU601\n')}]});
  const result=createMjpegDecoder({idct:'c',maxFrameBytes:1<<24}).decode(itu);
  expect([result.frame.pixelFormat,result.info.colorRange]).toEqual(['yuv420p',1]);
  expect(mjpegPlaneLayout('yuvj411p',45,19)).toEqual([{width:45,height:19},{width:12,height:19},{width:12,height:19}]);
  expect(mjpegPlaneLayout('yuvj440p',29,35)).toEqual([{width:29,height:35},{width:29,height:18},{width:29,height:18}]);
 });
 it('keeps JFIF aspect ratios unreduced, zeroes invalid ones and keeps tables across packets',()=>{
  const jfif=(num:number,den:number)=>({marker:0xe0,payload:Uint8Array.of(0x4a,0x46,0x49,0x46,0,1,2,0,num>>8,num&255,den>>8,den&255,0,0)});
  const decoder=createMjpegDecoder({idct:'neon',maxFrameBytes:1<<24});
  expect(decoder.decode(writeJpeg({...crafted.gray!,segments:[jfif(72,72)]})).info.sampleAspectRatio).toEqual({num:72n,den:72n});
  // The codec context keeps the last JFIF ratio; a zero density resets it to 0/1.
  expect(decoder.decode(writeJpeg(crafted.gray!)).info.sampleAspectRatio).toEqual({num:72n,den:72n});
  expect(decoder.decode(writeJpeg({...crafted.gray!,segments:[jfif(0,5)]})).info.sampleAspectRatio).toEqual({num:0n,den:1n});
  // Tables defined by an earlier packet stay in force (DHT-less, DQT-less second picture).
  const full=writeJpeg(crafted['default tables']!),stripped=full.slice();
  const second=createMjpegDecoder({idct:'c',maxFrameBytes:1<<24});second.decode(full);
  const withoutDqt=new Uint8Array([...full.subarray(0,2),...full.subarray(2+4+64+1)]);void stripped;
  expect(Array.from(second.decode(withoutDqt).frame.planes[0]!)).toEqual(naiveDecode(full,'c')[0]);
 });
 it('decodes truncated scans up to the failing MCU with a zeroed first buffer and flags the picture incomplete',()=>{
  const data=writeJpeg({...crafted['4:2:0']!,truncateScan:500,omitEoi:true});
  const {frame,info}=createMjpegDecoder({idct:'neon',maxFrameBytes:1<<24}).decode(data);
  expect(info.complete).toBe(false);expect(frame.metadata.pictureReused).toBe(false);
  expect(frame.planes[0]!.at(-1)).toBe(0);
  const reused=createMjpegDecoder({idct:'neon',maxFrameBytes:1<<24});reused.decode(writeJpeg(crafted['4:2:0']!));
  expect(reused.decode(data).frame.metadata.pictureReused).toBe(true);
 });
});

describe('MJPEG refusals and packet errors',()=>{
 const base=crafted.gray!;
 const decode=(data:Uint8Array)=>createMjpegDecoder({idct:'c',maxFrameBytes:1<<24}).decode(data);
 it('refuses progressive, lossless, arithmetic, hierarchical, JPEG-LS, 12-bit, CMYK, RGB, Adobe and upsampled coding',()=>{
  const sof=(marker:number)=>writeJpeg({...base,sof:marker});
  expect(()=>decode(sof(0xc2))).toThrow(/Progressive JPEG \(SOF2\)/);
  expect(()=>decode(sof(0xc3))).toThrow(/Lossless JPEG \(SOF3\)/);
  expect(()=>decode(sof(0xc9))).toThrow(/Arithmetic-coded JPEG \(SOF9\)/);
  expect(()=>decode(sof(0xc5))).toThrow(/Hierarchical/);
  expect(()=>decode(sof(0xf7))).toThrow(/JPEG-LS/);
  const twelve=writeJpeg(base);twelve[twelve.indexOf(0xc0,2)+3]=12;
  expect(()=>decode(twelve)).toThrow(MjpegUnsupportedError);
  expect(()=>decode(writeJpeg({...base,components:[{id:0x43,h:1,v:1,tq:0},{id:0x4d,h:1,v:1,tq:0},{id:0x59,h:1,v:1,tq:0},{id:0x4b,h:1,v:1,tq:0}]}))).toThrow(/four-component/);
  expect(()=>decode(writeJpeg({...base,components:[{id:0x52,h:1,v:1,tq:0},{id:0x47,h:1,v:1,tq:0},{id:0x42,h:1,v:1,tq:0}]}))).toThrow(/RGB \(GBRP\)/);
  expect(()=>decode(writeJpeg({...base,components:ycc(1,1),quant:[{index:0,values:q},{index:1,values:q}],segments:[{marker:0xee,payload:Uint8Array.of(0x41,0x64,0x6f,0x62,0x65,0,100,0,0,0,0,0)}]}))).toThrow(/RGB \(GBRP\)/);
  expect(()=>decode(writeJpeg({...base,components:[{id:1,h:2,v:2,tq:0},{id:2,h:1,v:2,tq:0},{id:3,h:1,v:1,tq:0}]}))).toThrow(/upsampled/);
  expect(()=>decode(writeJpeg({...base,segments:[{marker:0xfe,payload:new TextEncoder().encode('Metasoft MJPEG Codec')}]}))).toThrow(/Metasoft/);
  expect(()=>decode(writeJpeg({...base,segments:[{marker:0xfe,payload:new TextEncoder().encode('MULTISCOPE II')}]}))).toThrow(/MULTISCOPE/);
 });
 it('rejects packets without a picture and bad tables like native',()=>{
  expect(()=>decode(Uint8Array.of(1,2,3))).toThrow(MjpegError);
  expect(()=>decode(Uint8Array.of(0xff,0xd8,0xff,0xd9))).toThrow(/No JPEG data found/);
  const badDqt=writeJpeg(base);badDqt[badDqt.indexOf(0xdb,2)+3]=0x20;
  expect(()=>decode(badDqt)).toThrow(/dqt: invalid precision/);
  // An over-subscribed Huffman table (three 1-bit codes) fails ff_vlc_init_from_lengths.
  const overdetermined=new Uint8Array([0xff,0xd8,0xff,0xc4,0,22,0x00,3,...new Array(15).fill(0),0,1,2,0xff,0xd9]);
  expect(()=>decode(overdetermined)).toThrow(/huffman table decode error/);
  expect(findMjpegMarker(Uint8Array.of(0,0xff,0xff,0xff,0xd8,1),0,6)).toEqual({code:0xd8,position:5});
  expect(findMjpegMarker(Uint8Array.of(0xff,0x00,0xff,0x10),0,4)).toEqual({code:-1,position:4});
 });
 it('reads the EXIF IFD0 orientation and flags structures it cannot bound',()=>{
  const tiff=(orientation:number,little=true)=>{const b=new Uint8Array(26),v=new DataView(b.buffer);b.set(little?[0x49,0x49]:[0x4d,0x4d]);v.setUint16(2,42,little);v.setUint32(4,8,little);v.setUint16(8,1,little);v.setUint16(10,0x112,little);v.setUint16(12,3,little);v.setUint32(14,1,little);v.setUint16(18,orientation,little);return b;};
  expect(inspectMjpegExif(tiff(6))).toEqual({orientation:6,uncertain:false});
  expect(inspectMjpegExif(tiff(1,false))).toEqual({orientation:1,uncertain:false});
  expect(inspectMjpegExif(tiff(3).subarray(0,20)).uncertain).toBe(true);
  expect(inspectMjpegExif(Uint8Array.of(1,2,3)).uncertain).toBe(true);
  const exif=new Uint8Array([0x45,0x78,0x69,0x66,0,0,...tiff(8)]);
  expect(decode(writeJpeg({...base,segments:[{marker:0xe1,payload:exif}]})).info.exif).toEqual({orientation:8,uncertain:false});
 });
});

describe('jpeg_pipe probing and parsing',()=>{
 const jpeg=writeJpeg(crafted.gray!);
 const handle=(data:Uint8Array)=>({size:BigInt(data.length),async readAt(at:bigint,length:number){return data.subarray(Number(at),Number(at)+Math.min(length,7));}});
 it('scores like img2dec.c jpeg_probe and rawdec.c mjpeg_probe',()=>{
  expect(jpegProbeScore(jpeg)).toBe(51);
  expect(jpegProbeScore(jpeg.subarray(0,jpeg.length-2))).toBe(25);
  expect(jpegProbeScore(Uint8Array.of(0xff,0xd8,0xff,0xf7,0,0))).toBe(0);
  expect(jpegProbeScore(new Uint8Array([...jpeg,...jpeg]))).toBe(0);
  expect(jpegProbeScore(Uint8Array.of(0xff,0xd8,0xff,0xe0,0,4,0,0))).toBe(7);
  expect(mjpegRawProbeScore(new Uint8Array([...jpeg,...jpeg]))).toBeGreaterThan(0);
 });
 it('chooses jpeg_pipe, image2 or mjpeg as av_probe_input_buffer2 would',async()=>{
  const signal=new AbortController().signal,big=new Uint8Array(6000);big.set(jpeg.subarray(0,jpeg.length-2));big.set([0xff,0xd9],5998);
  expect(await probeJpegInput(handle(jpeg),'/a.jpg',signal)).toEqual({demuxer:'jpeg_pipe',score:51});
  expect(await probeJpegInput(handle(big),'/a.jpg',signal)).toEqual({demuxer:'image2',score:50});
  expect(await probeJpegInput(handle(big),'/a.bin',signal)).toEqual({demuxer:'jpeg_pipe',score:51});
  expect((await probeJpegInput(handle(new Uint8Array([...jpeg,...jpeg,...jpeg])),'/a',signal))?.demuxer).toBe('mjpeg');
  expect(await probeJpegInput(handle(Uint8Array.of(1,2,3)),'/a.jpg',signal)).toBeNull();
 });
 it('splits concatenated pictures at SOI boundaries over 4096-byte reads and refuses an overread split',async()=>{
  const two=new Uint8Array([...jpeg,...jpeg,0x11,0x22]),packets:number[]=[];
  for await(const packet of openJpegStream(handle(two),{mode:'pipe',frameRate:{num:25n,den:1n},maxPacketBytes:1<<20,maxReadBytes:7}))packets.push(packet.data.length,Number(packet.pts));
  expect(packets).toEqual([jpeg.length,0,jpeg.length+2,1]);
  const image2:number[]=[];for await(const packet of openJpegStream(handle(two),{mode:'image2',frameRate:{num:25n,den:1n},maxPacketBytes:1<<20,maxReadBytes:7}))image2.push(packet.data.length);
  expect(image2).toEqual([two.length]);
  const padded=new Uint8Array(4094+jpeg.length);padded.set(jpeg.subarray(0,4));padded.set(jpeg,4094);
  await expect((async()=>{for await(const packet of openJpegStream(handle(padded),{mode:'pipe',frameRate:{num:25n,den:1n},maxPacketBytes:1<<20,maxReadBytes:4096}))void packet;})()).rejects.toThrow(JpegStreamUnsupportedError);
 });
});

describe('JPEG input routing refusals',()=>{
 const jpeg=writeJpeg(crafted['4:2:0']!);
 async function run(args:readonly string[],input:Uint8Array=jpeg){
  const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:20000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){},async commit(){},async abort(){}};}}});
  const result=await api.exec(args);return {exitCode:result.exitCode,message:result.diagnostics.at(-1)?.message??''};
 }
 it('refuses unported outputs, options, IDCTs and EXIF rotation before output',async()=>{
  expect(await run(['-i','/in.jpg','/out.png'])).toMatchObject({exitCode:1,message:expect.stringMatching(/png encoder is not implemented/)});
  expect(await run(['-i','/in.jpg','/out%d.bmp'])).toMatchObject({exitCode:1,message:expect.stringMatching(/image2 with the bmp encoder is not implemented \(only mjpeg\)/)});
  expect(await run(['-f','jpeg_pipe','-i','/in','/out.yuv'])).toMatchObject({exitCode:1,message:expect.stringMatching(/explicit -f rawvideo, framecrc, framemd5, mjpeg or image2pipe/)});
  expect(await run(['-i','/in.jpg','-f','image2pipe','-c:v','png','/out'])).toMatchObject({exitCode:1,message:expect.stringMatching(/Encoding decoded JPEG with png into image2pipe is not implemented/)});
  expect(await run(['-i','/in.jpg','-c:v','png','-f','rawvideo','/out'])).toMatchObject({exitCode:1,message:expect.stringMatching(/Encoding decoded JPEG with png/)});
  expect(await run(['-f','jpeg_pipe','-idct','int','-i','/in','-f','framemd5','/out'])).toMatchObject({exitCode:1,message:expect.stringMatching(/int IDCT/)});
  expect(await run(['-f','jpeg_pipe','-idct','nope','-i','/in','-f','framemd5','/out'])).toMatchObject({exitCode:234});
  expect(await run(['-f','mjpeg','-i','/in','-f','framemd5','/out'])).toMatchObject({exitCode:1,message:expect.stringMatching(/mjpeg demuxer/)});
  expect(await run(['-f','jpeg_pipe','-i','/in','-vf','setsar=1','-f','framemd5','/out'])).toMatchObject({exitCode:1});
  const exif=new Uint8Array([0x45,0x78,0x69,0x66,0,0,0x49,0x49,42,0,8,0,0,0,1,0,0x12,1,3,0,1,0,0,0,6,0,0,0,0,0,0,0]);
  const rotated=writeJpeg({...crafted['4:2:0']!,segments:[{marker:0xe1,payload:exif}]});
  expect(await run(['-i','/in.jpg','-f','framemd5','/out'],rotated)).toMatchObject({exitCode:1,message:expect.stringMatching(/EXIF orientation/)});
  expect(await run(['-noautorotate','-i','/in.jpg','-f','framemd5','/out'],rotated)).toMatchObject({exitCode:0});
  expect(await run(['-f','jpeg_pipe','-i','/in','-f','framemd5','/out'],writeJpeg({...crafted['4:2:0']!,sof:0xc2}))).toMatchObject({exitCode:1,message:expect.stringMatching(/Progressive/)});
 });
});
