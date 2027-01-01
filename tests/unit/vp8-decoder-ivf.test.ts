import {mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {Vp8DecodeError,Vp8Decoder,Vp8RangeCoder,vp8FrameHeaderInfo} from '@edge-ffmpeg/avcodec';
import {IvfContainerError,ivfCodecOfTag,ivfFileHeader,ivfFrameHeader,ivfProbeScore,muxIvf,openIvfFile,parseIvfHeader} from '@edge-ffmpeg/containers';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {idctAdd,idctAddNeon,idctDcAdd,loopFilter,loopFilterSimple,lumaDcWht,lumaDcWhtNeon,lumaDcWhtDc,mcPut,SUBPEL_FILTERS} from '../../packages/avcodec/src/vp8/dsp.js';
import {pred4x4,predBlock,DC_PRED,HOR_PRED,TM_VP8_PRED,VERT_PRED,DIAG_DOWN_LEFT_PRED,PLANE_PRED8x8,DC_PRED8x8} from '../../packages/avcodec/src/vp8/pred.js';
import {racGetSint} from '../../packages/avcodec/src/vp8/range-coder.js';
import {Vp8Synth,boolEncode,rng,synthIvf} from '../helpers/vp8-synth.js';
import type {FrameSpec} from '../helpers/vp8-synth.js';

const clip8=(v:number)=>Math.max(0,Math.min(255,v));
const s16=(v:number)=>(v<<16)>>16;

describe('VP8 boolean decoder',()=>{
  it('reads back what the libvpx boolean encoder wrote, bit for bit and through the helpers',()=>{
    for(let seed=1;seed<=20;seed++){
      const random=rng(seed),bits:number[]=[],probs:number[]=[];
      for(let i=0;i<5000;i++){const prob=1+Math.floor(random()*255);probs.push(prob);bits.push(random()*256<prob?0:1);}
      const data=boolEncode(bits,probs),buffer=new Uint8Array(data.length+64);buffer.set(data);
      const coder=new Vp8RangeCoder(buffer);expect(coder.init(0,data.length)).toBe(true);
      expect(bits.map((_,i)=>coder.getProb(probs[i]!))).toEqual(bits);
    }
    // getUint reads most significant bit first with probability 128; racGetSint is flag, magnitude, sign.
    const fields=[...[1,0,1,1,0,1,0],1,...[0,1,0,1],1];
    const data=boolEncode(fields,fields.map(()=>128)),buffer=new Uint8Array(data.length+64);buffer.set(data);
    const coder=new Vp8RangeCoder(buffer);coder.init(0,data.length);
    expect(coder.getUint(7)).toBe(0b1011010);
    expect(racGetSint(coder,4)).toBe(-5);
  });
  it('counts reads past the partition end like vpx_rac_is_end and refuses an empty partition',()=>{
    const buffer=new Uint8Array(8+64);buffer.set([0xff,0xff,0xff,0xff]);
    const coder=new Vp8RangeCoder(buffer);expect(coder.init(0,4)).toBe(true);
    let checks=0;
    while(!coder.isEnd()){coder.getProb(128);checks++;if(checks>1000)break;}
    expect(checks).toBeLessThan(100);expect(coder.endReached).toBe(11);
    expect(new Vp8RangeCoder(buffer).init(0,0)).toBe(false);
  });
});

/** RFC 6386 section 14.3 (vp8_short_idct4x4llm_c): columns first, then rows, (x + 4) >> 3. */
function naiveIdct(input:readonly number[]):number[]{
  const c1=20091,s1=35468,mid=new Array<number>(16).fill(0),out=new Array<number>(16).fill(0);
  for(let i=0;i<4;i++){
    const a=input[i]!+input[8+i]!,b=input[i]!-input[8+i]!;
    const c=((input[4+i]!*s1)>>16)-(input[12+i]!+((input[12+i]!*c1)>>16));
    const d=(input[4+i]!+((input[4+i]!*c1)>>16))+((input[12+i]!*s1)>>16);
    mid[i]=a+d;mid[12+i]=a-d;mid[4+i]=b+c;mid[8+i]=b-c;
  }
  for(let r=0;r<4;r++){
    const p=mid.slice(r*4,r*4+4);
    const a=p[0]!+p[2]!,b=p[0]!-p[2]!;
    const c=((p[1]!*s1)>>16)-(p[3]!+((p[3]!*c1)>>16)),d=(p[1]!+((p[1]!*c1)>>16))+((p[3]!*s1)>>16);
    out[r*4]=(a+d+4)>>3;out[r*4+3]=(a-d+4)>>3;out[r*4+1]=(b+c+4)>>3;out[r*4+2]=(b-c+4)>>3;
  }
  return out;
}
/** RFC 6386 section 14.3 vp8_short_inv_walsh4x4_c. */
function naiveWht(input:readonly number[]):number[]{
  const mid=new Array<number>(16).fill(0),out=new Array<number>(16).fill(0);
  for(let i=0;i<4;i++){
    const a=input[i]!+input[12+i]!,b=input[4+i]!+input[8+i]!,c=input[4+i]!-input[8+i]!,d=input[i]!-input[12+i]!;
    mid[i]=a+b;mid[4+i]=c+d;mid[8+i]=a-b;mid[12+i]=d-c;
  }
  for(let r=0;r<4;r++){
    const p=mid.slice(r*4,r*4+4),a=p[0]!+p[3]!,b=p[1]!+p[2]!,c=p[1]!-p[2]!,d=p[0]!-p[3]!;
    out[r*4]=(a+b+3)>>3;out[r*4+1]=(c+d+3)>>3;out[r*4+2]=(a-b+3)>>3;out[r*4+3]=(d-c+3)>>3;
  }
  return out;
}

describe('VP8 transforms',()=>{
  it('matches the RFC 6386 inverse DCT and WHT for coefficients of real streams (C and NEON alike)',()=>{
    const random=rng(7);
    for(let n=0;n<400;n++){
      const coeffs=Array.from({length:16},(_,i)=>Math.round((random()-0.5)*(i?600:4000)));
      const pixels=Array.from({length:64},()=>Math.floor(random()*256));
      const expected=naiveIdct(coeffs);
      for(const fn of [idctAdd,idctAddNeon]){
        const dst=Uint8Array.from(pixels),block=Int16Array.from(coeffs);
        fn(dst,0,block,0,8);
        for(let r=0;r<4;r++)for(let c=0;c<4;c++)expect(dst[r*8+c]).toBe(clip8(pixels[r*8+c]!+expected[r*4+c]!));
        expect([...block].every(v=>v===0)).toBe(true);
      }
      const dcs=Array.from({length:16},()=>Math.round((random()-0.5)*6000)),whtExpected=naiveWht(dcs);
      for(const fn of [lumaDcWht,lumaDcWhtNeon]){
        const block=new Int16Array(256),dc=Int16Array.from(dcs);
        fn(block,dc);
        for(let k=0;k<16;k++)expect(block[k*16]).toBe(whtExpected[k]);
        expect([...dc].every(v=>v===0)).toBe(true);
      }
    }
    const block=new Int16Array(256),dc=new Int16Array(16);dc[0]=-83;lumaDcWhtDc(block,dc);
    for(let k=0;k<16;k++)expect(block[k*16]).toBe(-10);
    const dst=new Uint8Array(32).fill(250),one=new Int16Array(16);one[0]=100;idctDcAdd(dst,0,one,0,8);
    expect([dst[0],dst[3],dst[24],dst[4]]).toEqual([255,255,255,250]);
  });
  it('keeps the NEON second-pass sums in 16-bit lanes where the C transform sums in int',()=>{
    // Columns 0 and 2 of row 0 at 20000: the first pass stores 20000 in both (int16 like C); the second pass adds them to
    // 40000, which C keeps ((40000 + 4) >> 3 = 5000, clipped to 255) and a 16-bit lane wraps to -25536 (clipped to 0).
    const coeffs=new Array<number>(16).fill(0);coeffs[0]=20000;coeffs[2]=20000;
    const c=new Uint8Array(32),neon=new Uint8Array(32);
    idctAdd(c,0,Int16Array.from(coeffs),0,8);idctAddNeon(neon,0,Int16Array.from(coeffs),0,8);
    expect(c[0]).toBe(255);expect(neon[0]).toBe(clip8((s16(40000)+4)>>3));expect(neon[0]).toBe(0);
    // The WHT: row 0 DCs at 20000 give t0 + t1 = 40003 in the second pass.
    const dcs=new Array<number>(16).fill(0);dcs[0]=20000;dcs[1]=20000;
    const x=new Int16Array(256),y=new Int16Array(256);
    lumaDcWht(x,Int16Array.from(dcs));lumaDcWhtNeon(y,Int16Array.from(dcs));
    expect(x[0]).toBe(40003>>3);expect(y[0]).toBe(s16(40003)>>3);
  });
});

/** RFC 6386 section 15 filters on a line of 8 samples p3..q3 (u2s/s2u conversions, c() = clamp to int8). */
function naiveFilters(){
  const c=(v:number)=>Math.max(-128,Math.min(127,v)),u2s=(v:number)=>v-128,s2u=(v:number)=>clip8(v+128);
  const common=(l:number[],useOuterTaps:boolean)=>{
    const p1=u2s(l[2]!),p0=u2s(l[3]!),q0=u2s(l[4]!),q1=u2s(l[5]!);
    const a=c((useOuterTaps?c(p1-q1):0)+3*(q0-p0));
    const F=c(a+3)>>3,G=c(a+4)>>3;
    l[4]=s2u(q0-G);l[3]=s2u(p0+F);
    return G;
  };
  const simpleOk=(l:number[],E:number)=>Math.abs(l[3]!-l[4]!)*2+(Math.abs(l[2]!-l[5]!)>>1)<=E;
  const normalOk=(l:number[],E:number,I:number)=>simpleOk(l,E)&&Math.abs(l[0]!-l[1]!)<=I&&Math.abs(l[1]!-l[2]!)<=I&&Math.abs(l[2]!-l[3]!)<=I&&Math.abs(l[7]!-l[6]!)<=I&&Math.abs(l[6]!-l[5]!)<=I&&Math.abs(l[5]!-l[4]!)<=I;
  const hev=(l:number[],t:number)=>Math.abs(l[2]!-l[3]!)>t||Math.abs(l[5]!-l[4]!)>t;
  return {
    simple(l:number[],E:number){if(simpleOk(l,E))common(l,true);},
    inner(l:number[],E:number,I:number,t:number){
      if(!normalOk(l,E,I))return;
      const h=hev(l,t),p1=u2s(l[2]!),q1=u2s(l[5]!),a=(common(l,h)+1)>>1;
      if(!h){l[5]=s2u(q1-a);l[2]=s2u(p1+a);}
    },
    mbedge(l:number[],E:number,I:number,t:number){
      if(!normalOk(l,E,I))return;
      if(hev(l,t)){common(l,true);return;}
      const p2=u2s(l[1]!),p1=u2s(l[2]!),p0=u2s(l[3]!),q0=u2s(l[4]!),q1=u2s(l[5]!),q2=u2s(l[6]!);
      const w=c(c(p1-q1)+3*(q0-p0));
      let a=c((27*w+63)>>7);l[4]=s2u(q0-a);l[3]=s2u(p0+a);
      a=c((18*w+63)>>7);l[5]=s2u(q1-a);l[2]=s2u(p1+a);
      a=c((9*w+63)>>7);l[6]=s2u(q2-a);l[1]=s2u(p2+a);
    },
  };
}

describe('VP8 loop filters',()=>{
  it('match the RFC 6386 restatement across edges in both directions',()=>{
    const naive=naiveFilters(),random=rng(3);
    for(let n=0;n<300;n++){
      const smooth=random()<0.6,base=Math.floor(random()*256);
      const plane=Uint8Array.from({length:16*16},()=>smooth?clip8(base+Math.floor((random()-0.5)*24)):Math.floor(random()*256));
      const E=Math.floor(random()*130),I=1+Math.floor(random()*63),t=Math.floor(random()*4),kind=n%3,vertical=n%2===0;
      const ours=Uint8Array.from(plane),ref=Uint8Array.from(plane);
      // The edge between rows 7 and 8 (vertical neighbours) or columns 7 and 8.
      const stepA=vertical?1:16,stepB=vertical?16:1,start=vertical?8*16:8;
      if(kind===2)loopFilterSimple(ours,start,stepA,stepB,E);
      else loopFilter(ours,start,16,stepA,stepB,E,I,t,kind===1);
      for(let k=0;k<16;k++){
        const at=(i:number)=>start+k*stepA+(i-4)*stepB,line=Array.from({length:8},(_,i)=>ref[at(i)]!);
        if(kind===2)naive.simple(line,E);else if(kind===1)naive.inner(line,E,I,t);else naive.mbedge(line,E,I,t);
        line.forEach((v,i)=>{ref[at(i)]=v;});
      }
      expect([...ours]).toEqual([...ref]);
    }
  });
});

describe('VP8 motion compensation and intra prediction',()=>{
  it('matches two-pass six-tap and bilinear restatements for every filter index and size',()=>{
    const random=rng(5),stride=40,src=Uint8Array.from({length:stride*40},()=>Math.floor(random()*256));
    const six=(s:(i:number)=>number,F:readonly number[])=>clip8((F[0]!*s(-2)-F[1]!*s(-1)+F[2]!*s(0)+F[3]!*s(1)-F[4]!*s(2)+F[5]!*s(3)+64)>>7);
    for(const size of [16,8,4])for(let mx=0;mx<8;mx++)for(let my=0;my<8;my++){
      const xIdx=mx?(mx&1?1:2):0,yIdx=my?(my&1?1:2):0,h=size===16&&(mx&1||my&1)?-1:size;
      if(h<0)continue; // 16-wide blocks only see even (luma) fractions
      const origin=10*stride+10;
      // six-tap: horizontal pass over rows -2..h+2, then the vertical pass.
      const rows=new Map<number,number[]>();
      for(let y=-2;y<h+3;y++)rows.set(y,Array.from({length:size},(_,x)=>mx?six(i=>src[origin+y*stride+x+i]!,SUBPEL_FILTERS[mx-1]!):src[origin+y*stride+x]!));
      const epel=new Uint8Array(size*h);mcPut(false,size,yIdx,xIdx,epel,0,size,src,origin,stride,h,mx,my);
      for(let y=0;y<h;y++)for(let x=0;x<size;x++)expect(epel[y*size+x]).toBe(my?six(i=>rows.get(y+i)![x]!,SUBPEL_FILTERS[my-1]!):rows.get(y)![x]);
      const bil=new Uint8Array(size*h);mcPut(true,size,yIdx,xIdx,bil,0,size,src,origin,stride,h,mx,my);
      for(let y=0;y<h;y++)for(let x=0;x<size;x++){
        const hp=(yy:number)=>mx?((8-mx)*src[origin+yy*stride+x]!+mx*src[origin+yy*stride+x+1]!+4)>>3:src[origin+yy*stride+x]!;
        expect(bil[y*size+x]).toBe(my?((8-my)*hp(y)+my*hp(y+1)+4)>>3:hp(y));
      }
    }
  });
  it('matches the RFC 6386 subblock and macroblock predictors',()=>{
    const random=rng(9),stride=24;
    const avg3=(a:number,b:number,c:number)=>(a+2*b+c+2)>>2;
    for(let n=0;n<50;n++){
      const plane=Uint8Array.from({length:stride*24},()=>Math.floor(random()*256)),s=5*stride+5;
      const A=[...Array(4).keys()].map(i=>plane[s-stride+i]!),L=[...Array(4).keys()].map(i=>plane[s-1+i*stride]!),P=plane[s-1-stride]!;
      const tr=Uint8Array.from({length:4},()=>Math.floor(random()*256)),E=[...A,...tr];
      const at=(mode:number)=>{const copy=Uint8Array.from(plane);pred4x4(mode,copy,s,tr,0,stride);return (r:number,c:number)=>copy[s+r*stride+c]!;};
      const tm=at(TM_VP8_PRED),ve=at(VERT_PRED),he=at(HOR_PRED),dc=at(DC_PRED),ld=at(DIAG_DOWN_LEFT_PRED);
      const Lx=[...L,L[3]!],Ax=[P,...A,tr[0]!];
      const dcValue=(A.reduce((x,y)=>x+y)+L.reduce((x,y)=>x+y)+4)>>3;
      for(let r=0;r<4;r++)for(let c=0;c<4;c++){
        expect(tm(r,c)).toBe(clip8(L[r]!+A[c]!-P));
        expect(ve(r,c)).toBe(avg3(Ax[c]!,Ax[c+1]!,Ax[c+2]!));
        expect(he(r,c)).toBe(avg3(r?Lx[r-1]!:P,Lx[r]!,Lx[r+1]!));
        expect(dc(r,c)).toBe(dcValue);
        expect(ld(r,c)).toBe(r+c<6?avg3(E[r+c]!,E[r+c+1]!,E[r+c+2]!):avg3(E[6]!,E[7]!,E[7]!));
      }
      const mb=Uint8Array.from(plane),m=4*stride+4;predBlock(PLANE_PRED8x8,16,mb,m,stride);
      for(let r=0;r<16;r++)for(let c=0;c<16;c++)expect(mb[m+r*stride+c]).toBe(clip8(plane[m-1+r*stride]!+plane[m-stride+c]!-plane[m-1-stride]!));
      const chroma=Uint8Array.from(plane);predBlock(DC_PRED8x8,8,chroma,m,stride);
      let sum=0;for(let i=0;i<8;i++)sum+=plane[m-1+i*stride]!+plane[m-stride+i]!;
      expect(chroma[m+7*stride+7]).toBe((sum+8)>>4);
    }
  });
});

/** A frame script touching every header feature the synthesizer supports. */
function script(w:number,h:number):FrameSpec[]{
  return [
    {keyframe:true,width:w,height:h,q:{yac:40},level:12,mbskip:180,segmentation:{updateMap:true,data:{abs:false,quant:[0,8,-8,16],lf:[0,4,-4,8]},probs:[90,null,160]},lfDelta:{update:{ref:[1,-2,3,-4],mode:[5,-6,7,-8]}},partitionsLog2:1},
    {keyframe:false,q:{yac:45},level:10,probIntra:120,segmentation:{updateMap:false},refreshGolden:true,signBiasGolden:1,partitionsLog2:2},
    {keyframe:false,q:{yac:30},level:20,probIntra:200,copyAlt:1,refreshEntropy:false,simple:1,partitionsLog2:3},
    {keyframe:false,q:{yac:50},level:0,probIntra:90,signBiasAlt:1,copyGolden:2,refreshLast:false,show:false},
    {keyframe:false,profile:3,q:{yac:60},level:30,sharpness:5,probIntra:160,mvUpdate:(_c,i)=>i<3?60:null},
  ];
}

describe('VP8 decoder',()=>{
  it('decodes synthesized packets to the pictures their recording decode produced, with the header features set',()=>{
    for(const [seed,w,h] of [[1,32,32],[2,17,9],[3,48,16],[4,1,1],[5,20,52]] as const){
      for(const arithmetic of ['c','neon'] as const){
        const synth=new Vp8Synth(seed,arithmetic),frames=script(w,h).map(spec=>synth.frame(spec));
        const decoder=new Vp8Decoder({arithmetic});
        frames.forEach((frame,index)=>{
          const result=decoder.decode(frame.packet);
          expect(!!result.frame).toBe(!!frame.result.frame);
          if(result.frame)for(let p=0;p<3;p++)expect(Buffer.from(result.frame.planes[p]!).equals(Buffer.from(frame.result.frame!.planes[p]!))).toBe(true);
          expect(result.features).toEqual(frame.result.features);
          if(index===1)expect([result.features.segmentation,result.features.updateMap]).toEqual([true,false]);
        });
        expect(frames[0]!.result.features.partitions).toBe(2);
        expect(frames[2]!.result.features.simpleFilter).toBe(true);
        expect(frames[3]!.result.frame).toBe(null);
        expect(frames[4]!.result.profile).toBe(3);
        expect(frames[0]!.result.frame!.planes[1].length).toBe(((w+1)>>1)*((h+1)>>1));
      }
    }
  });
  it('reports the vp8 parser fields and raises the Native error kinds',()=>{
    const synth=new Vp8Synth(21),key=synth.frame({keyframe:true,width:40,height:24,level:4}).packet,inter=synth.frame({keyframe:false,level:4}).packet;
    expect(vp8FrameHeaderInfo(key)).toEqual({keyFrame:true,profile:0,showFrame:true,width:40,height:24});
    expect(vp8FrameHeaderInfo(inter)).toEqual({keyFrame:false,profile:0,showFrame:true,width:null,height:null});
    expect(vp8FrameHeaderInfo(new Uint8Array(2))).toBe(null);
    const error=(packets:Uint8Array[])=>{const decoder=new Vp8Decoder();try{for(const p of packets)decoder.decode(p);}catch(e){return e as Vp8DecodeError;}return null;};
    expect(error([inter])?.message).toMatch(/without a prior keyframe/);
    expect(error([key.subarray(0,2)])?.message).toMatch(/Insufficient data/);
    const badCode=Uint8Array.from(key);badCode[3]=0;expect(error([badCode])?.message).toMatch(/Invalid start code/);
    const bigHeader=Uint8Array.from(key);bigHeader[2]=0xff;expect(error([bigHeader])?.message).toMatch(/Header size larger/);
    // A coefficient partition cut short runs out mid-frame: the 'partial' kind.
    const many=new Vp8Synth(22),wide=many.frame({keyframe:true,width:160,height:96,q:{yac:4},level:4}).packet;
    const cut=error([wide.subarray(0,Math.floor(wide.length*0.5))]);
    expect(cut?.kind).toBe('partial');
  });
});

describe('IVF container',()=>{
  const sample=synthIvf([new Uint8Array([1,2,3]),new Uint8Array([4,5])],320,240,{num:2,den:20},[7,9]);
  const handle=(bytes:Uint8Array):ReadHandle=>({size:BigInt(bytes.length),async readAt(offset:bigint,length:number){return bytes.slice(Number(offset),Number(offset)+length);}});
  it('probes, parses and walks IVF files like ivfdec.c',async()=>{
    expect(ivfProbeScore(sample)).toBe(98);
    const other=Uint8Array.from(sample);other[4]=1;expect(ivfProbeScore(other)).toBe(0);
    const header=parseIvfHeader(sample);
    expect(header).toEqual({tag:'VP80',codec:'vp8',width:320,height:240,timeBase:{num:1n,den:10n},frameCount:2});
    expect([ivfCodecOfTag('VP90'),ivfCodecOfTag('AV01'),ivfCodecOfTag('vp80'),ivfCodecOfTag('VP71'),ivfCodecOfTag('H264')]).toEqual(['vp9','av1','vp8','vp7',null]);
    const zero=Uint8Array.from(sample);zero[20]=0;expect(()=>parseIvfHeader(zero)).toThrow('Invalid frame rate');
    const file=await openIvfFile(handle(sample),{maxReadBytes:7,maxFrames:10});
    expect(file.frames.map(frame=>[frame.offset,frame.size,frame.pts])).toEqual([[44,3,7n],[59,2,9n]]);
    await expect(openIvfFile(handle(sample.subarray(0,sample.length-1)),{maxReadBytes:64,maxFrames:10})).rejects.toThrow(/truncated/);
    await expect(openIvfFile(handle(sample),{maxReadBytes:64,maxFrames:1})).rejects.toBeInstanceOf(IvfContainerError);
    const empty=synthIvf([new Uint8Array(0)],16,16);await expect(openIvfFile(handle(empty),{maxReadBytes:64,maxFrames:4})).rejects.toThrow(/Empty IVF frames/);
  });
  it('writes the ivfenc.c header and frames with the frame count in place',async()=>{
    const head=ivfFileHeader({codec:'vp9',width:96,height:64,timeBase:{num:1n,den:1000n}},78);
    expect(Buffer.from(head).toString('hex')).toBe('444b494600002000565039306000400'+'0e8030000010000004e00000000000000');
    expect(Buffer.from(ivfFrameHeader(5,-1n)).toString('hex')).toBe('05000000ffffffffffffffff');
    const chunks:Uint8Array[]=[];let committed=false;
    const output:WriteHandle={async write(data:Uint8Array){chunks.push(Uint8Array.from(data));},async commit(){committed=true;},async abort(){}} as unknown as WriteHandle;
    await muxIvf(output,{codec:'vp8',width:320,height:240,timeBase:{num:1n,den:10n}},{count:2,async *items(){yield {data:new Uint8Array([1,2,3]),pts:7n};yield {data:new Uint8Array([4,5]),pts:9n};}},{maxWriteBytes:5});
    expect(committed).toBe(true);
    const bytes=Buffer.concat(chunks);
    // The sample was written with the unreduced 2/20 rate; the muxer writes the reduced stream time base.
    const expected=Buffer.from(sample);expected.writeUInt32LE(10,16);expected.writeUInt32LE(1,20);
    expect(bytes.equals(expected)).toBe(true);
  });
});

describe('VP8/IVF command routing',()=>{
  const root=mkdtempSync(join(tmpdir(),'edge-vp8-unit-'));
  afterAll(()=>rmSync(root,{recursive:true,force:true}));
  const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000};
  const run=async(args:string[])=>{
    const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
    return new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'aarch64'}),budget}).exec(args);
  };
  const message=(result:{diagnostics:readonly unknown[]})=>String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message);
  it('decodes and copies a synthesized IVF file and refuses unported requests before writing',async()=>{
    const synth=new Vp8Synth(31),packets=script(24,16).map(spec=>synth.frame(spec).packet);
    writeFileSync(join(root,'in.ivf'),synthIvf(packets,24,16));
    const decoded=await run(['-y','-i','/in.ivf','-f','rawvideo','/out.yuv']);
    expect(decoded.exitCode,message(decoded)).toBe(0);
    // Four shown frames at pts 0, 1, 2, 4: the cfr clock duplicates the fifth frame into the gap left by the invisible one.
    expect(readFileSync(join(root,'out.yuv')).length).toBe(5*(24*16+2*12*8));
    const copied=await run(['-y','-i','/in.ivf','-c','copy','/out.ivf']);
    expect(copied.exitCode,message(copied)).toBe(0);
    expect(readFileSync(join(root,'out.ivf')).equals(readFileSync(join(root,'in.ivf')))).toBe(true);
    const refusals:[string[],RegExp][]=[
      [['-f','rawvideo','-pixel_format','yuv420p','-video_size','16x16','-i','/out.yuv','/re.ivf'],/IVF output from -f rawvideo input/],
      [['-i','/in.ivf','/re.ivf'],/requires stream copy/],
      [['-c:v','libvpx','-i','/in.ivf','-f','framemd5','/x.md5'],/libvpx decoder is not implemented/],
      [['-i','/in.ivf','-c','copy','-f','framemd5','/x.md5'],/into the ivf muxer only/],
      [['-i','/in.ivf','-vf','scale=8:8','-f','rawvideo','/x.yuv'],/-vf on decoded IVF/],
      [['-i','/in.ivf','-f','matroska','/x.mkv'],/Decoded IVF input is implemented for/],
    ];
    for(const [args,pattern] of refusals){
      const result=await run(['-y',...args]);
      expect(result.exitCode,args.join(' ')).toBe(1);
      expect(message(result),args.join(' ')).toMatch(pattern);
      expect(existsSync(join(root,args.at(-1)!.slice(1))),args.join(' ')).toBe(false);
    }
    for(const [tag,pattern] of [['VP70',/VP7 decoding is not implemented/],['AV01',/AV1 IVF output is not implemented/],['XVID',/codec tag "XVID"/]] as const){
      const bytes=readFileSync(join(root,'in.ivf'));bytes.write(tag,8,'latin1');writeFileSync(join(root,`${tag}.ivf`),bytes);
      const result=await run(['-y','-i',`/${tag}.ivf`,...(tag==='AV01'?['-c','copy','/av1.ivf']:['-f','framemd5','/t.md5'])]);
      expect(result.exitCode).toBe(1);expect(message(result)).toMatch(pattern);
    }
  });
});
