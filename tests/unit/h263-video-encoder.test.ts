import {describe,expect,it} from 'vitest';
import {ExecutionError} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {H263EncoderError,H263VideoEncoder,H263_FORMATS,h263SizeError,h263SourceFormat} from '@edge-ffmpeg/avcodec';
import type {H263EncoderOptions,H263Packet} from '@edge-ffmpeg/avcodec';
import {h263RlIndex} from '../../packages/avcodec/src/h263/encoder.js';
import {h263CbpyTab,h263InterMcbpcBits,h263InterMcbpcCode,h263IntraMcbpcBits,h263IntraMcbpcCode,interLevel,interRun,interVlc,mvTab} from '../../packages/avcodec/src/mpeg4/tables.js';
import {mpegVideoPixelFormat,mpegVideoSliceThreads,prepareMpegVideoOutput} from '../../packages/avformat/src/mpeg-video-output.js';
import type {MpegVideoRequest} from '../../packages/avformat/src/mpeg-video-output.js';
import type {H263VideoRequest} from '../../packages/avformat/src/h263-video-output.js';
import {h263OpenError,h263OutputMuxer,wantsH263Video} from '../../packages/avformat/src/h263-video-output.js';

const baseOptions:H263EncoderOptions={width:176,height:144,timeBase:{num:1,den:25},frameRate:{num:25,den:1},sampleAspectRatio:{num:0,den:1},bitRate:200000,bitRateTolerance:4000000,
 globalQuality:236,qmin:2,qmax:31,gopSize:12,dsp:'neon'};
interface Frame {planes:[Uint8Array,Uint8Array,Uint8Array];linesizes:[number,number,number];pts:number}
/** A texture that moves by (f, f / 2) pixels per frame ((23f, 7f) with `fast`, beyond the +-16 pixel H.263 vector range). */
function frames(width:number,height:number,count:number,fast=false):Frame[]{
 const cw=width>>1,ch=height>>1,out:Frame[]=[];
 for(let f=0;f<count;f++){
  const y=new Uint8Array(width*height),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch),dx=fast?23*f:f,dy=fast?7*f:f>>1;
  for(let r=0;r<height;r++)for(let c=0;c<width;c++){const x=c+dx,yy=r+dy;y[r*width+c]=Math.max(0,Math.min(255,Math.round(128+60*Math.sin(x/5)+40*Math.cos(yy/3))+((x*yy)&15)));}
  for(let r=0;r<ch;r++)for(let c=0;c<cw;c++){u[r*cw+c]=(100+r*2+((c+dx)&7))&255;v[r*cw+c]=(150+c-f)&255;}
  out.push({planes:[y,u,v],linesizes:[width,cw,cw],pts:f});
 }
 return out;
}
function encodeAll(options:Partial<H263EncoderOptions>,input:readonly Frame[]):H263Packet[]{
 const encoder=new H263VideoEncoder({...baseOptions,...options},{maxPacketBytes:1<<22}),packets:H263Packet[]=[];
 for(const frame of input){const p=encoder.encode(frame);if(p)packets.push(p);}
 for(;;){const p=encoder.encode(null);if(!p)break;packets.push(p);}
 return packets;
}
/** MSB-first bit reader, independent of the encoder's writer. */
class Bits {
 at=0;constructor(private readonly data:Uint8Array){}
 read(n:number):number{let v=0;for(let i=0;i<n;i++){const byte=this.data[this.at>>3]??0;v=v*2+((byte>>(7-(this.at&7)))&1);this.at++;}return v;}
 get length(){return this.data.length*8;}
}
/** A VLC as (code, length) pairs, decoded by trying each length. */
function vlc(pairs:readonly (readonly [number,number])[]):(bits:Bits)=>number{
 const map=new Map<string,number>();pairs.forEach(([code,length],index)=>{if(length)map.set(`${length}:${code}`,index);});
 return bits=>{let code=0;for(let length=1;length<=13;length++){code=code*2+bits.read(1);const index=map.get(`${length}:${code}`);if(index!==undefined)return index;}throw new Error('bad VLC');};
}
const pairsOf=(table:ArrayLike<number>,count:number):[number,number][]=>Array.from({length:count},(_,i)=>[table[2*i]!,table[2*i+1]!]);
// ITU-T H.263 tables 7 (MCBPC for I pictures), 8 (MCBPC for P pictures), 12 (CBPY), 14 (MVD) and 16 (TCOEF).
const intraMcbpc=vlc(Array.from({length:9},(_,i)=>[h263IntraMcbpcCode[i]!,h263IntraMcbpcBits[i]!]));
const interMcbpc=vlc(Array.from({length:21},(_,i)=>[h263InterMcbpcCode[i]!,h263InterMcbpcBits[i]!]));
const cbpyVlc=vlc(pairsOf(h263CbpyTab,16)),mvdVlc=vlc(pairsOf(mvTab,33)),tcoefVlc=vlc(pairsOf(interVlc,103));
const zigzag=[0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
/** Floating-point 8x8 inverse DCT (the ITU-T H.263 Annex A definition), rounded. */
function idct(block:Float64Array):Int32Array{
 const out=new Int32Array(64),c=(k:number)=>k?1:Math.SQRT1_2;
 for(let y=0;y<8;y++)for(let x=0;x<8;x++){let sum=0;for(let v=0;v<8;v++)for(let u=0;u<8;u++)sum+=c(u)*c(v)*block[v*8+u]!*Math.cos((2*x+1)*u*Math.PI/16)*Math.cos((2*y+1)*v*Math.PI/16);out[y*8+x]=Math.round(sum/4);}
 return out;
}
const clip=(v:number)=>v<0?0:v>255?255:v;
interface Picture {planes:Uint8Array[];type:'I'|'P';tr:number;format:number;quant:number;skipped:number;intraInP:number;maxLevel:number;dcs:number[];mvs:number[]}
/**
 * An independent baseline H.263 decoder (ITU-T H.263 clause 5 syntax without optional modes, clause 6 reconstruction with
 * half-pel bilinear prediction, the chroma vector rounding of 6.1.1 and the Annex A IDCT), for the QCIF-family pictures the
 * encoder writes without GOB headers.
 */
function decode(chunks:readonly Uint8Array[]):Picture[]{
 const out:Picture[]=[];let reference:Uint8Array[]|null=null;
 for(const chunk of chunks){
  const bits=new Bits(chunk);
  expect(bits.read(22)).toBe(0x20);
  const tr=bits.read(8);
  expect(bits.read(1)).toBe(1);expect(bits.read(1)).toBe(0);expect(bits.read(3)).toBe(0);
  const format=bits.read(3),type=bits.read(1)?'P':'I';
  expect(bits.read(4)).toBe(0);// UMV, SAC, AP, PB
  const quant=bits.read(5);expect(bits.read(1)).toBe(0);expect(bits.read(1)).toBe(0);// CPM, PEI
  const [width,height]=H263_FORMATS[format-1]!,mbw=width>>4,mbh=height>>4;
  const planes=[new Uint8Array(width*height),new Uint8Array(width*height/4),new Uint8Array(width*height/4)];
  const mv=new Int32Array(2*mbw*mbh);let skipped=0,intraInP=0,maxLevel=0;const dcs:number[]=[],mvs:number[]=[];
  const dequant=(level:number)=>{if(!level)return 0;const a=quant*(2*Math.abs(level)+1)-(quant&1?0:1);return Math.max(-2048,Math.min(2047,level<0?-a:a));};
  const sample=(plane:Uint8Array,w:number,h:number,x:number,y:number)=>plane[Math.min(h-1,Math.max(0,y))*w+Math.min(w-1,Math.max(0,x))]!;
  const predict=(plane:Uint8Array,w:number,h:number,x0:number,y0:number,hx:number,hy:number,size:number,dest:Int32Array)=>{
   const fx=hx>>1,fy=hy>>1,ax=hx&1,ay=hy&1;
   for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const X=x0+x+fx,Y=y0+y+fy,a=sample(plane,w,h,X,Y),b=sample(plane,w,h,X+1,Y),c=sample(plane,w,h,X,Y+1),d=sample(plane,w,h,X+1,Y+1);
    dest[y*size+x]=ax&&ay?(a+b+c+d+2)>>2:ax?(a+b+1)>>1:ay?(a+c+1)>>1:a;
   }
  };
  for(let mby=0;mby<mbh;mby++)for(let mbx=0;mbx<mbw;mbx++){
   const mb=mby*mbw+mbx;
   if(type==='P'&&bits.read(1)){skipped++;for(let i=0;i<6;i++)copyBlock(i,0,0);continue;}
   const mcbpc=type==='I'?intraMcbpc(bits):interMcbpc(bits),intra=type==='I'||mcbpc>=4;
   expect(mcbpc<(type==='I'?4:8),'no dquant, 4MV or stuffing').toBe(true);
   if(type==='P'&&intra)intraInP++;
   let cbpy=cbpyVlc(bits);if(!intra)cbpy^=0xf;
   const cbp=(cbpy<<2)|(mcbpc&3);
   let mx=0,my=0;
   if(!intra){
    // 6.1.1: the median of the left, above and above-right candidates, with the picture-edge substitutions.
    const at=(x:number,y:number,k:number)=>x<0||x>=mbw||y<0?null:mv[2*(y*mbw+x)+k]!;
    const pred=(k:number)=>{const a=at(mbx-1,mby,k)??0;if(mby===0)return a;const b=at(mbx,mby-1,k)!,c=at(mbx+1,mby-1,k)??0;return Math.max(Math.min(a,b),Math.min(Math.max(a,b),c));};
    const component=(k:number)=>{const code=mvdVlc(bits);let d=0;if(code){const sign=bits.read(1);d=sign?-code:code;}let v=pred(k)+d;if(v<-32)v+=64;else if(v>31)v-=64;return v;};
    mx=component(0);my=component(1);
    expect(Math.abs(mx)<=32&&Math.abs(my)<=32).toBe(true);
    mvs.push(mx,my);
   }
   mv[2*mb]=mx;mv[2*mb+1]=my;
   for(let i=0;i<6;i++){
    const coefficients=new Float64Array(64);let index=0;
    if(intra){let dc=bits.read(8);expect(dc===0||dc===128,`INTRADC ${dc}`).toBe(false);dcs.push(dc);if(dc===255)dc=128;coefficients[0]=dc*8;index=1;}
    if(cbp&(1<<(5-i))){
     for(;;){
      const code=tcoefVlc(bits);let last:number,run:number,level:number;
      if(code===102){last=bits.read(1);run=bits.read(6);level=bits.read(8);expect(level===0||level===128).toBe(false);if(level>128)level-=256;}
      else{last=code>=58?1:0;run=interRun[code]!;level=bits.read(1)?-interLevel[code]!:interLevel[code]!;}
      index+=run;expect(index<64).toBe(true);maxLevel=Math.max(maxLevel,Math.abs(level));
      coefficients[zigzag[index]!]=dequant(level);index++;
      if(last)break;
     }
    }
    const residual=idct(coefficients);
    if(intra){writeBlock(i,residual,null);continue;}
    copyBlock(i,mx,my,residual);
   }
   function writeBlock(i:number,values:Int32Array,prediction:Int32Array|null){
    const luma=i<4,w=luma?width:width>>1,x0=luma?mbx*16+(i&1)*8:mbx*8,y0=luma?mby*16+(i>>1)*8:mby*8,plane=planes[luma?0:i-3]!;
    for(let y=0;y<8;y++)for(let x=0;x<8;x++)plane[(y0+y)*w+x0+x]=clip((prediction?prediction[y*8+x]!:0)+values[y*8+x]!);
   }
   function copyBlock(i:number,vx:number,vy:number,residual:Int32Array=new Int32Array(64)){
    const luma=i<4,w=luma?width:width>>1,h=luma?height:height>>1,x0=luma?mbx*16+(i&1)*8:mbx*8,y0=luma?mby*16+(i>>1)*8:mby*8,prediction=new Int32Array(64);
    // Chroma: the luma vector halved, quarter positions rounded to the half position.
    const cx=luma?vx:(vx>>2)*2+((vx&3)?1:0),cy=luma?vy:(vy>>2)*2+((vy&3)?1:0);
    predict(reference![luma?0:i-3]!,w,h,x0,y0,cx,cy,8,prediction);writeBlock(i,residual,prediction);
   }
  }
  // The picture ends with zero bits up to the byte boundary.
  expect(bits.length-bits.at).toBeLessThan(8);while(bits.at<bits.length)expect(bits.read(1)).toBe(0);
  out.push({planes,type,tr,format,quant,skipped,intraInP,maxLevel,dcs,mvs});reference=planes;
 }
 return out;
}
function psnr(a:Uint8Array,b:Uint8Array):number{let sse=0;for(let i=0;i<a.length;i++){const d=a[i]!-b[i]!;sse+=d*d;}return sse?10*Math.log10(255*255*a.length/sse):99;}

describe('H.263 encoder tables',()=>{
 it('restates get_rl_index over ff_h263_rl_inter by searching the (last, run, level) entries',()=>{
  for(let last=0;last<2;last++)for(let run=0;run<64;run++)for(let level=1;level<=130;level++){
   let expected=102;
   for(let i=0;i<102;i++)if((i>=58?1:0)===last&&interRun[i]===run&&interLevel[i]===level){expected=i;break;}
   expect(h263RlIndex(last,run,level),`${last} ${run} ${level}`).toBe(expected);
  }
  // The escape is 0000011 (7 bits).
  expect([interVlc[204],interVlc[205]]).toEqual([3,7]);
 });
 it('maps the five source formats and orders the ff_mpv_encode_init size refusals like Native',()=>{
  expect([[128,96],[176,144],[352,288],[704,576],[1408,1152],[176,96],[100,100],[0,0]].map(([w,h])=>h263SourceFormat(w!,h!))).toEqual([1,2,3,4,5,8,8,8]);
  for(const [w,h] of H263_FORMATS)expect(h263SizeError(w,h)).toBeNull();
  expect(h263SizeError(2052,1152)).toBe('H.263 does not support resolutions above 2048x1152');
  expect(h263SizeError(2048,1153)).toBe('H.263 does not support resolutions above 2048x1152');
  expect(h263SizeError(130,98)).toBe('width and height must be a multiple of 4');
  expect(h263SizeError(100,100)).toBe('The specified picture size of 100x100 is not valid for the H.263 codec.\nValid sizes are 128x96, 176x144, 352x288, 704x576, and 1408x1152. Try H.263+.');
  expect(h263SizeError(2048,1152)).toMatch(/2048x1152 is not valid/);
 });
});

describe('H.263 encoder bitstream',()=>{
 it('writes picture headers and macroblocks an independent baseline decoder reads back and reconstructs',()=>{
  const input=frames(176,144,26),packets=encodeAll({},input),decoded=decode(packets.map(p=>p.data));
  expect(decoded.map(p=>p.type).join('')).toBe('IPPPPPPPPPPPIPPPPPPPPPPPIP');
  expect(packets.map(p=>p.pictType).join('')).toBe('IPPPPPPPPPPPIPPPPPPPPPPPIP');
  expect(packets.every((p,i)=>p.pts===i&&p.dts===i&&p.key===(i%12===0))).toBe(true);
  expect(decoded.every(p=>p.format===2&&p.quant===2)).toBe(true);
  // TemporalReference: picture_number * 1800000 * 1 / (1001 * 60 * 25), truncated, modulo 256.
  expect(decoded.map(p=>p.tr)).toEqual(input.map((_,i)=>Math.floor(i*1800000/(60060*25))&255));
  // A still picture: every macroblock of the P pictures is skipped (COD 1).
  const still=frames(176,144,1)[0]!,stillDecoded=decode(encodeAll({},[0,1,2].map(pts=>({...still,pts}))).map(p=>p.data));
  expect(stillDecoded.slice(1).every(p=>p.skipped>=95)).toBe(true);expect(stillDecoded[2]!.skipped).toBe(99);
  for(const [index,picture] of decoded.entries())for(let p=0;p<3;p++)expect(psnr(picture.planes[p]!,input[index]!.planes[p]!),`frame ${index} plane ${p}`).toBeGreaterThan(36);
 });
 it('codes every picture size, long motion as intra macroblocks, clamped DCs, clipped levels and rate control',()=>{
  for(const [width,height] of H263_FORMATS.slice(0,3)){
   const input=frames(width,height,4),decoded=decode(encodeAll({width,height,globalQuality:354},input).map(p=>p.data));
   expect(decoded.every(p=>p.format===h263SourceFormat(width,height)&&p.quant===3)).toBe(true);
   for(const [index,picture] of decoded.entries())expect(psnr(picture.planes[0]!,input[index]!.planes[0])).toBeGreaterThan(34);
  }
  // 23 pixels per frame exceed the +-16 pixel range: ff_fix_long_mvs turns those macroblocks intra.
  const fast=frames(176,144,6,true),decodedFast=decode(encodeAll({},fast).map(p=>p.data));
  expect(decodedFast.slice(1).some(p=>p.intraInP>0)).toBe(true);
  for(const [index,picture] of decodedFast.entries())expect(psnr(picture.planes[0]!,fast[index]!.planes[0])).toBeGreaterThan(34);
  // Flat blocks at 0, 128 and 255: the intra DCs are clamped to 1..254 and 128 is written as 0xff; q 1 clips levels to 127.
  const flat:Frame[]=[0,1].map(pts=>{const y=new Uint8Array(176*144),u=new Uint8Array(88*72).fill(128),v=new Uint8Array(88*72).fill(128);for(let i=0;i<y.length;i++){const bx=(i%176)>>3,by=Math.floor(i/176)>>3;y[i]=[0,128,255,(i*97)&255][(bx+by)%4]!;}return {planes:[y,u,v],linesizes:[176,88,88],pts};});
  const decodedFlat=decode(encodeAll({globalQuality:118,qmin:1},flat).map(p=>p.data));
  expect(decodedFlat[0]!.dcs).toEqual(expect.arrayContaining([1,254,255]));
  expect(decodedFlat[0]!.maxLevel).toBe(127);
  // Rate control: an I picture the estimate puts at qscale 2 is coded at 3 (reduce clipping problems of the 127 range).
  const controlled=decode(encodeAll({globalQuality:null,bitRate:100000000,bitRateTolerance:20000000},frames(176,144,13)).map(p=>p.data));
  expect(controlled[12]!.type).toBe('I');expect(controlled[12]!.quant).toBe(3);
  expect(controlled.slice(1,12).some(p=>p.quant===2)).toBe(true);
 });
 it('keeps temporal references for other rates and refuses invalid geometry and timestamps like the encoder',()=>{
  const at=(num:number,den:number,count:number)=>decode(encodeAll({width:128,height:96,timeBase:{num,den},frameRate:{num:den,den:num}},frames(128,96,count)).map(p=>p.data)).map(p=>p.tr);
  expect(at(1001,30000,4)).toEqual([0,1,2,3]);
  expect(at(1,50,4)).toEqual([0,0,1,1]);
  expect(at(1,7,3)).toEqual([0,4,8]);
  expect(at(2,1,2)).toEqual([0,(Math.floor(1*1800000*2/60060))&255]);
  expect(()=>new H263VideoEncoder({...baseOptions,width:100,height:100},{maxPacketBytes:1<<20})).toThrow(/picture size of 100x100 is not valid/);
  expect(()=>new H263VideoEncoder({...baseOptions,width:130,height:98,qmin:0},{maxPacketBytes:1<<20})).toThrow(/multiple of 4/);
  expect(()=>new H263VideoEncoder({...baseOptions,width:100,height:100,qmin:9,qmax:3},{maxPacketBytes:1<<20})).toThrow(/qmin and or qmax are invalid/);
  expect(()=>new H263VideoEncoder({...baseOptions,width:4096,height:96},{maxPacketBytes:1<<20})).toThrow(/above 2048x1152/);
  const encoder=new H263VideoEncoder(baseOptions,{maxPacketBytes:1<<20}),[first]=frames(176,144,1);
  expect(encoder.extradata).toBeNull();expect(encoder.sliceCount).toBe(1);expect(encoder.delay).toBe(0);
  expect(encoder.encode(first!)).not.toBeNull();
  expect(()=>encoder.encode(first!)).toThrow(H263EncoderError);
  expect(new H263VideoEncoder({...baseOptions,sampleAspectRatio:{num:300,den:7}},{maxPacketBytes:1<<20}).sampleAspectRatio).toEqual({num:214,den:5});
 });
});

describe('H.263 video output options',()=>{
 const prepare=(args:string)=>prepareMpegVideoOutput(parseArgv(args.split(' ')),'darwin-arm64');
 const failure=(args:string)=>{try{prepare(args);}catch(error){return error as ExecutionError;}throw new Error('no failure');};
 const lavfi='-f lavfi -i testsrc=size=176x144:rate=25';
 const h263Request=(args:string)=>prepare(args)!.request as H263VideoRequest;
 it('selects h263 like av_guess_format and the default video codecs of the h263, 3gp and 3g2 muxers',()=>{
  const output=(args:string)=>parseArgv(args.split(' ')).outputs[0]!;
  expect(['out.h263','out.3gp','out.3G2','out.mov','out.mp4','out.m4v','out.psp','out.m1v','out.mkv'].map(name=>h263OutputMuxer(output(`${lavfi} ${name}`)))).toEqual(['h263','3gp','3g2','mov','mp4','ipod','psp','mpeg1video','other']);
  expect(h263OutputMuxer(output(`${lavfi} -f h263 out.bin`))).toBe('h263');
  expect(wantsH263Video(parseArgv(`${lavfi} out.h263`.split(' ')))).toBe(true);
  expect(wantsH263Video(parseArgv(`${lavfi} out.3gp`.split(' ')))).toBe(true);
  expect(wantsH263Video(parseArgv(`${lavfi} out.mov`.split(' ')))).toBe(false);
  expect(wantsH263Video(parseArgv(`${lavfi} -c:v h263 out.mov`.split(' ')))).toBe(true);
  expect(wantsH263Video(parseArgv(`${lavfi} -c:v mpeg4 out.3gp`.split(' ')))).toBe(false);
  expect(prepare(`${lavfi} out.h263`)!.request).toMatchObject({codec:'h263',muxer:'h263',globalQuality:null,bitRate:200000,gopSize:12,qmin:2,qmax:31,refusal:null});
  expect(prepare(`${lavfi} -bitexact out.3g2`)!.request).toMatchObject({codec:'h263',muxer:'3g2',codecBitexact:true,formatBitexact:true});
  expect(prepare(`${lavfi} -c:v h263 out.mp4`)!.request.muxer).toBe('mp4');
  expect(prepare('-i in.mp4 out.3gp')).toBeNull();
  const rewritten=prepare(`${lavfi} -q:v 4 -g 6 -threads 3 -frames:v 5 -pix_fmt yuv420p out.h263`)!;
  expect(rewritten.command.outputs[0]!.options).toEqual([{name:'-frames:v',value:'5'},{name:'-pix_fmt',value:'yuv420p'},{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
  expect(rewritten.request).toMatchObject({globalQuality:472,gopSize:6});
  expect(mpegVideoSliceThreads(rewritten.request,144)).toBe(1);
 });
 it('parses the quantizer, bit rate and flag options like av_opt_set',()=>{
  expect(prepare(`${lavfi} -q:v 2.6 out.h263`)!.request.globalQuality).toBe(306);
  expect(prepare(`${lavfi} -q:v -1 out.h263`)!.request.globalQuality).toBeNull();
  expect(prepare(`${lavfi} -b:v 1.5M out.h263`)!.request.bitRate).toBe(1500000);
  expect(prepare(`${lavfi} -flags +bitexact out.h263`)!.request).toMatchObject({codecBitexact:true,formatBitexact:false});
  expect(h263Request(`${lavfi} -flags +aic+global_header out.h263`).refusal).toBeNull();
  expect(prepare(`${lavfi} -aspect 16:9 out.h263`)!.request.displayAspect).toEqual({num:16n,den:9n});
  expect(prepare(`${lavfi} -g 900 out.h263`)!.request).toMatchObject({gopSize:600,warnings:['keyframe interval too large!, reducing it from 900 to 600']});
 });
 it('fails with Native statuses in the ff_mpv_encode_init order and refuses what is not ported',()=>{
  const statuses:readonly (readonly [string,RegExp,number])[]=[
   [`${lavfi} -bf -1 out.h263`,/max b frames must be 0 or positive/,234],[`${lavfi} -bf 1 out.h263`,/B-frames not supported by codec/,234],[`${lavfi} -bf 30 out.3gp`,/B-frames not supported by codec/,234],
   [`${lavfi} -flags +qpel out.h263`,/qpel not supported by codec/,234],[`${lavfi} -obmc 1 -mbd bits out.h263`,/OBMC is only supported with simple mb decision/,234],
   [`${lavfi} -qmin 100 out.h263`,/qmin out of range/,222],[`${lavfi} -c:v mpeg1video -f h263 out.bin`,/h263 muxer supports only codec h263/,234],
  ];
  for(const [args,message,status] of statuses){const error=failure(args);expect(error.message,args).toMatch(message);expect(error.exitCode,args).toBe(status);}
  // The checks after the size limits need the frame size.
  const flags=(text:string)=>prepare(`${lavfi} -flags ${text} out.h263`)!.request as unknown as {flags:number;qmin:number;qmax:number};
  expect(h263OpenError(flags('+ildct'),100,100)).toEqual({message:'interlacing not supported by codec',status:234});
  expect(h263OpenError(flags('+ilme'),130,98)).toEqual({message:'width and height must be a multiple of 4',status:234});
  expect(h263OpenError(flags('+cgop'),176,144)?.status).toBe(176);
  expect(h263OpenError(flags('+low_delay'),176,144)?.message).toMatch(/low delay forcing/);
  expect(h263OpenError({flags:0,qmin:0,qmax:31},100,100)?.message).toMatch(/qmin and or qmax/);
  expect(h263OpenError({flags:0,qmin:2,qmax:31},100,100)?.message).toMatch(/picture size of 100x100/);
  expect(h263OpenError({flags:0,qmin:2,qmax:31},176,144)).toBeNull();
  const refusals:readonly (readonly [string,RegExp])[]=[
   [`${lavfi} -obmc 1 out.h263`,/overlapped block motion compensation/],[`${lavfi} -mb_info 10 out.h263`,/macroblock info/],[`${lavfi} -flags +mv4 out.h263`,/four-vector/],
   [`${lavfi} -flags +pass1 out.h263`,/Two-pass/],[`${lavfi} -flags +loop out.h263`,/Only the bitexact, aic/],[`${lavfi} -trellis 1 out.h263`,/Trellis/],[`${lavfi} -mbd rd out.h263`,/Macroblock decisions/],
   [`${lavfi} -qmax 40 out.h263`,/-qmax above 31/],
  ];
  for(const [args,message] of refusals)expect((prepare(args)!.request as H263VideoRequest).refusal,args).toMatch(message);
  const immediate:readonly (readonly [string,RegExp])[]=[
   [`${lavfi} -c:v h263 out.mkv`,/H\.263 video output is implemented for/],[`${lavfi} -c:v h263 out.avi`,/H\.263 video output is implemented for/],[`${lavfi} -c:v h263p out.mkv`,/h263p encoder/],[`${lavfi} -c:v flv out.mkv`,/FLV1 \(Sorenson H\.263\) video output is implemented for the flv muxer/],
   [`${lavfi} -c:a aac out.3gp`,/one video stream/],[`${lavfi} -ps 100 out.h263`,/-ps is not implemented/],[`${lavfi} -movflags +faststart out.3gp`,/-movflags is not implemented/],[`${lavfi} -pix_fmt yuv444p out.h263`,/yuv444p is not implemented/],
  ];
  for(const [args,message] of immediate){const error=failure(args);expect(error.code,args).toBe('unsupported-command');expect(error.message,args).toMatch(message);}
 });
 it('chooses yuv420p for every natural format and refuses full-range input',()=>{
  const request={codec:'h263'} as unknown as MpegVideoRequest;
  for(const natural of ['yuv420p','rgb24','gray','yuv444p','yuv422p','nv12'])expect(mpegVideoPixelFormat(request,natural)).toBe('yuv420p');
  expect(()=>mpegVideoPixelFormat(request,'yuvj420p')).toThrow(/h263 encoder with full-range yuvj420p/);
 });
});
