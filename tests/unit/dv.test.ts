import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {DV_IWEIGHT_1080_C,DV_IWEIGHT_1080_Y,DV_IWEIGHT_248,DV_IWEIGHT_720_C,DV_IWEIGHT_720_Y,DV_IWEIGHT_88,DV_PROFILES,DV_QUANT_OFFSET,DV_QUANT_SHIFTS,DV_VLC_LEN,DV_VLC_LEVEL,DV_VLC_RUN,DV_ZIGZAG248_DIRECT,DvDecodeError,DvVideoDecoder,dvFrameProfile,dvMbXY,dvRunLevelVlc,dvWorkChunks,dvWorkPoolSize,simpleIdct248Put,simpleIdctPutC} from '@edge-ffmpeg/avcodec';
import {DvDemuxError,DvDemuxer,dvAudio12to16,dvExtractAudio,dvProbe,readDvHeader} from '@edge-ffmpeg/containers';
import {BitString,syntheticFrame} from '../helpers/dv-frame.js';
import {memoryFileSystem} from '../helpers/hls-mux.js';

const upstream=(path:string)=>readFileSync(`upstream/ffmpeg/${path}`,'utf8');
/** The integers of the C array initializer `name` in `source`. */
function cArray(source:string,name:string):number[]{
 const match=new RegExp(`${name}\\s*(?:\\[[^\\]]*\\])+\\s*=\\s*\\{([\\s\\S]*?)\\};`).exec(source);
 if(!match)throw new Error(`no ${name}`);
 return match[1]!.replace(/\/\*[\s\S]*?\*\//g,'').split(/[,{}\s]+/).filter(Boolean).map(Number);
}
const reader=(data:Uint8Array)=>({size:BigInt(data.length),readAt:async(offset:bigint,length:number)=>data.slice(Number(offset),Number(offset)+length)});
const int16=(value:number)=>(value<<16)>>16;

describe('DV tables and profiles',()=>{
 it('matches the dvdata.c, dvdec.c and dv_profile.c tables of the pinned source',()=>{
  const data=upstream('libavcodec/dvdata.c'),dec=upstream('libavcodec/dvdec.c'),profile=upstream('libavcodec/dv_profile.c');
  expect([...DV_ZIGZAG248_DIRECT]).toEqual(cArray(data,'ff_dv_zigzag248_direct'));
  expect(DV_QUANT_SHIFTS.flat()).toEqual(cArray(data,'ff_dv_quant_shifts'));
  expect([...DV_QUANT_OFFSET]).toEqual(cArray(data,'ff_dv_quant_offset'));
  expect([...DV_VLC_LEN]).toEqual(cArray(data,'ff_dv_vlc_len'));
  expect([...DV_VLC_RUN]).toEqual(cArray(data,'ff_dv_vlc_run'));
  expect([...DV_VLC_LEVEL]).toEqual(cArray(data,'ff_dv_vlc_level'));
  expect([...DV_IWEIGHT_88]).toEqual(cArray(dec,'dv_iweight_88'));
  expect([...DV_IWEIGHT_248]).toEqual(cArray(dec,'dv_iweight_248'));
  expect([...DV_IWEIGHT_1080_Y]).toEqual(cArray(dec,'dv_iweight_1080_y'));
  expect([...DV_IWEIGHT_1080_C]).toEqual(cArray(dec,'dv_iweight_1080_c'));
  expect([...DV_IWEIGHT_720_Y]).toEqual(cArray(dec,'dv_iweight_720_y'));
  expect([...DV_IWEIGHT_720_C]).toEqual(cArray(dec,'dv_iweight_720_c'));
  expect(DV_PROFILES[0]!.audioShuffle.flat()).toEqual(cArray(profile,'dv_audio_shuffle525'));
  expect(DV_PROFILES[1]!.audioShuffle.flat()).toEqual(cArray(profile,'dv_audio_shuffle625'));
  // Every profile field in dv_profiles, in order.
  const blocks=[...profile.matchAll(/\{ \.dsf[\s\S]*?\.audio_shuffle\s*=\s*(\w+), \}/g)].map(match=>match[0]);
  expect(blocks.length).toBe(DV_PROFILES.length);
  blocks.forEach((text,index)=>{
   const p=DV_PROFILES[index]!,field=(name:string)=>new RegExp(`\\.${name}\\s*=\\s*([^,\\n]+(?:\\{[^}]*\\})?)`).exec(text)![1]!.trim();
   expect(Number(field('dsf'))).toBe(p.dsf);expect(Number(field('video_stype'))).toBe(p.videoStype);expect(Number(field('frame_size'))).toBe(p.frameSize);
   expect(Number(field('difseg_size'))).toBe(p.difsegSize);expect(Number(field('n_difchan'))).toBe(p.nDifchan);expect(Number(field('height'))).toBe(p.height);expect(Number(field('width'))).toBe(p.width);
   expect(Number(field('bpm'))).toBe(p.bpm);expect(Number(field('audio_stride'))).toBe(p.audioStride);expect(Number(field('ltc_divisor'))).toBe(p.ltcDivisor);
   expect(/\.time_base\s*=\s*\{\s*(\d+),\s*(\d+)\s*\}/.exec(text)!.slice(1).map(Number)).toEqual([p.timeBase.num,p.timeBase.den]);
   expect(/\.sar\s*=\s*\{\s*\{\s*(\d+),\s*(\d+)\s*\},\s*\{\s*(\d+),\s*(\d+)\s*\}/.exec(text)!.slice(1).map(Number)).toEqual([p.sar[0].num,p.sar[0].den,p.sar[1].num,p.sar[1].den]);
   expect(/AV_PIX_FMT_(\w+)/.exec(text)![1]!.toLowerCase()).toBe(p.pixelFormat);
   expect(/audio_min_samples\s*=\s*\{([^}]*)\}/.exec(text)![1]!.split(',').map(Number)).toEqual([...p.audioMinSamples]);
   expect(field('audio_shuffle')).toBe(p.audioShuffle===DV_PROFILES[0]!.audioShuffle?'dv_audio_shuffle525':'dv_audio_shuffle625');
   expect(field('block_sizes')).toBe(p.bpm===8?'block_sizes_dv100':'block_sizes_dv2550');
  });
 });
 it('decodes every run/level code like a canonical assignment of the code lengths, sign bit included',()=>{
  // Codes assigned in table order as bit strings (the DV code is canonical and complete); nonzero levels take a sign bit.
  const codes:{bits:string;run:number;level:number}[]=[];
  let code=0n,total=0n;
  for(let i=0;i<DV_VLC_LEN.length;i++){
   const variants=DV_VLC_LEVEL[i]?[[DV_VLC_LEN[i]!+1,DV_VLC_LEVEL[i]!],[DV_VLC_LEN[i]!+1,-DV_VLC_LEVEL[i]!]]:[[DV_VLC_LEN[i]!,0]];
   for(const [length,level] of variants){codes.push({bits:(code>>BigInt(32-length!)).toString(2).padStart(length!,'0'),run:DV_VLC_RUN[i]!,level:level!});code+=1n<<BigInt(32-length!);total+=1n<<BigInt(32-length!);}
  }
  expect(total).toBe(1n<<32n);
  for(let a=0;a<codes.length;a++)for(let b=a+1;b<codes.length;b++)expect(codes[b]!.bits.startsWith(codes[a]!.bits)).toBe(false);
  expect(codes.find(entry=>entry.run===127)!.bits).toBe('0110');
  expect(codes[0]!.bits).toBe('000');
  const vlc=dvRunLevelVlc();
  // dv_decode_ac consumes, for a code longer than TEX_VLC_BITS (10), the longest code length under its 10-bit prefix.
  const consumed=(bits:string)=>bits.length<=10?bits.length:Math.max(...codes.filter(other=>other.bits.length>10&&other.bits.slice(0,10)===bits.slice(0,10)).map(other=>other.bits.length));
  const differing=codes.filter(entry=>consumed(entry.bits)!==entry.bits.length);
  expect(differing).toEqual([{bits:'111111100000000',run:0,level:0}]);
  expect(consumed('111111100000000')).toBe(16);
  for(const entry of codes){
   const index=parseInt(entry.bits.padEnd(16,'0'),2),last=parseInt(entry.bits.padEnd(16,'1'),2);
   for(const at of [index,last]){expect(vlc.len[at]).toBe(consumed(entry.bits));expect(vlc.run[at]).toBe(entry.run+1);expect(vlc.level[at]).toBe(entry.level);}
  }
 });
 it('selects profiles like ff_dv_frame_profile, with the 4:1:1 PAL, dsf 0 PAL and QuickTime 3 special cases',()=>{
  const frame=(dsf:number,stype:number,apt=0,pal=0)=>{const f=new Uint8Array(480);f[3]=dsf<<7|0x3f;f[4]=apt;f[80*5+48+3]=stype|pal<<5;return f;};
  expect(dvFrameProfile(null,frame(0,0))).toBe(DV_PROFILES[0]);
  expect(dvFrameProfile(null,frame(1,0))).toBe(DV_PROFILES[1]);
  expect(dvFrameProfile(null,frame(1,0,1))).toBe(DV_PROFILES[2]);
  expect(dvFrameProfile(null,frame(0,4))).toBe(DV_PROFILES[3]);
  expect(dvFrameProfile(null,frame(1,4))).toBe(DV_PROFILES[4]);
  expect(dvFrameProfile(null,frame(0,0x14))).toBe(DV_PROFILES[5]);
  expect(dvFrameProfile(null,frame(1,0x14))).toBe(DV_PROFILES[6]);
  expect(dvFrameProfile(null,frame(0,0x18))).toBe(DV_PROFILES[7]);
  expect(dvFrameProfile(null,frame(1,0x18))).toBe(DV_PROFILES[8]);
  expect(dvFrameProfile(null,frame(1,1))).toBe(DV_PROFILES[9]);
  // dsf 0 with the PAL flag: PAL only when the buffer is a whole PAL frame.
  expect(dvFrameProfile(null,frame(0,0,0,1),144000)).toBe(DV_PROFILES[1]);
  expect(dvFrameProfile(null,frame(0,0,0,1),480)).toBe(DV_PROFILES[0]);
  // Unknown stype: the previous profile for a frame of its size, else QuickTime 3's 0x3f/0xff header, else nothing.
  expect(dvFrameProfile(DV_PROFILES[4]!,frame(0,9),288000)).toBe(DV_PROFILES[4]);
  expect(dvFrameProfile(DV_PROFILES[4]!,frame(0,9),480)).toBeNull();
  const qt=frame(1,0x1f);qt[80*5+48+3]=0xff;
  expect(dvFrameProfile(null,qt)).toBe(DV_PROFILES[1]);
  expect(dvFrameProfile(null,new Uint8Array(479))).toBeNull();
 });
 it('covers every picture exactly once with the work chunks\' macroblocks (the per-format macroblock shapes)',()=>{
  for(const p of DV_PROFILES)for(const half of p.height===720?[0x07,0x03]:[0x07]){
   const cover=new Uint8Array(p.width*p.height),buf=Uint8Array.of(0x1f,half);
   const chunks=dvWorkChunks(p);
   expect(chunks.length).toBe(dvWorkPoolSize(p));
   for(const chunk of chunks)for(let m=0;m<5;m++){
    const [mbX,mbY]=dvMbXY(p,buf,chunk,m);
    // 4:1:1: 32x8 except the rightmost 16x16 column; 4:2:0 16x16; SD 4:2:2 16x8; DV100 16x16 except the 32x8 last 1080 row.
    const [w,h]=p.pixelFormat==='yuv411p'?mbX>=88?[16,16]:[32,8]:p.pixelFormat==='yuv420p'?[16,16]:p.videoStype===4?[16,8]:mbY===134?[32,8]:[16,16];
    let outside=0;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){const px=mbX*8+x,py=mbY*8+y;if(px>=p.width||py>=p.height)outside++;else cover[py*p.width+px]=cover[py*p.width+px]!+1;}
    expect(outside).toBe(0);
   }
   expect(cover.every(count=>count===1),`${p.width}x${p.height} ${p.pixelFormat} ${p.videoStype}`).toBe(true);
  }
 });
});

describe('DV IDCTs',()=>{
 /** A plain restatement of ff_simple_idct248_put: field butterfly, the 8-point row IDCT, two 4-point column IDCTs. */
 function naive248(input:Int16Array):Uint8Array{
  const b=Array.from(input),out=new Uint8Array(64);
  for(let r=0;r<8;r+=2)for(let c=0;c<8;c++){const s=b[r*8+c]!+b[(r+1)*8+c]!,d=b[r*8+c]!-b[(r+1)*8+c]!;b[r*8+c]=int16(s);b[(r+1)*8+c]=int16(d);}
  const W=[0,22725,21407,19266,16383,12873,8867,4520];
  for(let r=0;r<8;r++){
   const x=b.slice(r*8,r*8+8);
   if(x.slice(1).every(v=>v===0)){for(let c=0;c<8;c++)b[r*8+c]=int16(x[0]!*8);continue;}
   const e=[W[4]!*x[0]!+W[4]!*x[4]!,W[4]!*x[0]!-W[4]!*x[4]!],f=[W[2]!*x[2]!+W[6]!*x[6]!,W[6]!*x[2]!-W[2]!*x[6]!];
   const a=[e[0]!+f[0]!+1024,e[1]!+f[1]!+1024,e[1]!-f[1]!+1024,e[0]!-f[0]!+1024];
   const o=[W[1]!*x[1]!+W[3]!*x[3]!+W[5]!*x[5]!+W[7]!*x[7]!,W[3]!*x[1]!-W[7]!*x[3]!-W[1]!*x[5]!-W[5]!*x[7]!,W[5]!*x[1]!-W[1]!*x[3]!+W[7]!*x[5]!+W[3]!*x[7]!,W[7]!*x[1]!-W[5]!*x[3]!+W[3]!*x[5]!-W[1]!*x[7]!];
   for(let k=0;k<4;k++){b[r*8+k]=int16(Math.floor((a[k]!+o[k]!)/2048));b[r*8+7-k]=int16(Math.floor((a[k]!-o[k]!)/2048));}
  }
  const C1=2676,C2=1108,clip=(v:number)=>Math.min(255,Math.max(0,v));
  for(let field=0;field<2;field++)for(let c=0;c<8;c++){
   const v=[0,2,4,6].map(r=>b[(r+field)*8+c]!);
   const c0=(v[0]!+v[2]!)*2048+65536,c2=(v[0]!-v[2]!)*2048+65536,c1=v[1]!*C1+v[3]!*C2,c3=v[1]!*C2-v[3]!*C1;
   [c0+c1,c2+c3,c2-c3,c0-c1].forEach((value,k)=>{out[(2*k+field)*8+c]=clip(Math.floor(value/131072));});
  }
  return out;
 }
 it('computes the 2-4-8 IDCT like a plain restatement of ff_simple_idct248_put, including DC-only rows',()=>{
  let seed=7;const random=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed;};
  for(let trial=0;trial<400;trial++){
   const block=new Int16Array(64);
   const count=trial%5===0?1:1+random()%12;
   for(let k=0;k<count;k++){const at=k===0?0:random()%64;block[at]=k===0?800+random()%800:(random()%2?1:-1)*(random()%(trial%3?120:900));}
   const expected=naive248(block),out=new Uint8Array(64*3);
   simpleIdct248Put(out,9,24,block.slice());
   const got=new Uint8Array(64);for(let r=0;r<8;r++)for(let c=0;c<8;c++)got[r*8+c]=out[9+r*24+c]!;
   expect([...got]).toEqual([...expected]);
  }
 });
});

/** The pixel a DC-only block decodes to: the C simple IDCT's (W4 * (8v + 32)) >> 20, the 2-4-8 IDCT's (v + 4) >> 3. */
const dcPixel=(dc:number,mode248:boolean)=>{const v=dc*4+1024;return mode248?(v*16384+65536)>>17:(16383*(8*v+32))>>20;};
describe('DV decoder',()=>{
 it('fills every sample of every profile from DC-only blocks, in both DCT modes and with both IDCTs',()=>{
  for(const p of DV_PROFILES)for(const mode of p.bpm===8?[0,1]:[0,1])for(const idct of ['c','neon'] as const){
   const dc=-37+p.index*11;
   const apt=p.index===2?1:0;
   const frame=syntheticFrame(p,{dc:()=>dc,dctMode:()=>mode,apt});
   const decoded=new DvVideoDecoder({idct,maxPixels:1<<22}).decode(frame);
   expect(decoded.profile).toBe(p);
   // DV100 blocks always use the 8x8 IDCT (the mode bit of block 0 only selects field interleaving).
   const expected=dcPixel(dc,mode===1&&p.bpm===6);
   for(const plane of decoded.planes)expect(plane.every(sample=>sample===expected),`${p.index} ${mode} ${idct}`).toBe(true);
   expect(decoded.sampleAspectRatio).toEqual(p.sar[0]);
   expect(decoded.concealedSegments).toBe(0);
  }
 });
 it('reads the aspect ratio and field order from the VAUX source control pack and rejects frames without a profile',()=>{
  const p=DV_PROFILES[0]!,decoder=new DvVideoDecoder({idct:'c'});
  const wide=decoder.decode(syntheticFrame(p,{dc:()=>0,aspect:2}));
  expect(wide.sampleAspectRatio).toEqual({num:32,den:27});
  // PC3 0xfc: the interlace bit (0x10) set, the first-field bit (0x40) set, so bottom field first.
  expect(wide.interlaced).toBe(true);expect(wide.topFieldFirst).toBe(false);
  expect(decoder.decode(syntheticFrame(p,{dc:()=>0,aspect:7})).sampleAspectRatio).toEqual({num:32,den:27});
  expect(decoder.decode(syntheticFrame(p,{dc:()=>0,aspect:7,apt:1})).sampleAspectRatio).toEqual({num:8,den:9});
  expect(()=>decoder.decode(new Uint8Array(1000))).toThrow(DvDecodeError);
  expect(()=>decoder.decode(syntheticFrame(p,{dc:()=>0}).subarray(0,100000))).toThrow(DvDecodeError);
 });
 it('decodes AC codes spilled across blocks, the macroblock and the video segment like the DV bit placement',()=>{
  // DV25 NTSC: one video segment carries random run/level codes whose overflow is placed the way the format specifies
  // (a block's own area first, then the free bits of its macroblock, then the free bits of the segment's finished
  // macroblocks); the decoded pixels must equal the C simple IDCT of the coefficients, dequantised with quantiser 15
  // (class 0: no shift), i.e. level * iweight_88 << 1 rounded by 14 bits.
  const p=DV_PROFILES[0]!,chunks=dvWorkChunks(p),zigzag=[0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
  const codeFor=new Map<string,string>();
  {let code=0n;for(let i=0;i<DV_VLC_LEN.length;i++){const variants=DV_VLC_LEVEL[i]?[[DV_VLC_LEN[i]!+1,DV_VLC_LEVEL[i]!],[DV_VLC_LEN[i]!+1,-DV_VLC_LEVEL[i]!]]:[[DV_VLC_LEN[i]!,0]];for(const [length,level] of variants){const key=`${DV_VLC_RUN[i]},${level}`;if(!codeFor.has(key))codeFor.set(key,(code>>BigInt(32-length!)).toString(2).padStart(length!,'0'));code+=1n<<BigInt(32-length!);}}}
  const chunkIndex=chunks.findIndex(chunk=>[0,1,2,3,4].every(m=>dvMbXY(p,Uint8Array.of(0x1f,7),chunk,m)[0]<88));
  const chunk=chunks[chunkIndex]!;
  let seed=11;const random=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed;};
  let checked=0,skipped=0,macroblockSpills=0,segmentSpills=0;
  for(let trial=0;trial<24;trial++){
   // Per block: DC, coefficients and the bit string of its AC codes (EOB-terminated).
   const blocks=Array.from({length:30},(_,n)=>{
    const coefficients:[number,number][]=[];let pos=0,bits='';
    const heavy=(n*7+trial)%5===0,target=heavy?10+random()%(trial%3?12:20):random()%(trial%2?3:6);
    while(coefficients.length<target){
     const run=random()%(heavy?3:6),level=(random()%2?1:-1)*(1+random()%(heavy?(trial%4?30:200):12));
     if(pos+run+1>63)break;
     // (run, level) codes: run/level pairs of the table, else a zero run code followed by a 15-bit level code.
     const direct=codeFor.get(`${run},${level}`);
     if(direct)bits+=direct;else{if(run)bits+=codeFor.get(`${run-1},0`)!;bits+=codeFor.get(`0,${level}`)!;}
     pos+=run+1;coefficients.push([pos,level]);
    }
    bits+='0110';
    return {dc:(random()%200)-100,coefficients,bits};
   });
   const sizes=[112,112,112,112,80,80];
   // The format's placement: own areas, then macroblock free space, then segment free space.
   const area:string[]=blocks.map((block,n)=>{const own=sizes[n%6]!-12;return block.bits.slice(0,own).padEnd(own,'\u0000');});
   const overflow=blocks.map((block,n)=>block.bits.slice(sizes[n%6]!-12));
   const segmentPending:string[]=[];const macroblockFinished:boolean[]=[];
   for(let m=0;m<5;m++){
    let pending=overflow.slice(m*6,m*6+6).join('');
    const free=[0,1,2,3,4,5].map(j=>area[m*6+j]!.indexOf('\u0000')).map((at,j)=>at<0?0:area[m*6+j]!.length-at);
    const capacity=free.reduce((a,b)=>a+b,0);
    macroblockFinished.push(pending.length<=capacity);
    for(let j=0;j<6;j++){const n=m*6+j,at=area[n]!.indexOf('\u0000');if(at<0)continue;const take=pending.slice(0,free[j]);area[n]=area[n]!.slice(0,at)+take+area[n]!.slice(at+take.length);pending=pending.slice(take.length);}
    segmentPending.push(pending);
   }
   let segment=segmentPending.join('');
   for(let m=0;m<5;m++)if(macroblockFinished[m])for(let j=0;j<6;j++){const n=m*6+j,at=area[n]!.indexOf('\u0000');if(at<0)continue;const room=area[n]!.length-at,take=segment.slice(0,room);area[n]=area[n]!.slice(0,at)+take+area[n]!.slice(at+take.length);segment=segment.slice(take.length);}
   if(segment.length){skipped++;continue;}
   checked++;
   if(overflow.some(bits=>bits.length))macroblockSpills++;
   if(segmentPending.some(bits=>bits.length))segmentSpills++;
   const payloads=new Map<number,Uint8Array>();
   for(let m=0;m<5;m++){
    const out=new BitString(76);
    for(let j=0;j<6;j++){const n=m*6+j;out.put(9,blocks[n]!.dc&0x1ff);out.put(1,0);out.put(2,0);for(const ch of area[n]!)out.put(1,ch==='1'?1:0);}
    payloads.set(chunk.bufOffset+m,out.bytes);
   }
   // Video DIF blocks of segment `seq` in buffer order: their absolute block numbers.
   const frame=syntheticFrame(p,{dc:()=>0,videoPayload:(chan,seq,videoBlock)=>{
    const absolute=(chan*p.difsegSize+seq)*150+6+Math.floor(videoBlock/15)*16+1+videoBlock%15;
    return payloads.get(absolute)??null;
   }});
   // Quantiser 15: byte 3 of each macroblock of the segment.
   for(let m=0;m<5;m++)frame[(chunk.bufOffset+m)*80+3]=15;
   const decoded=new DvVideoDecoder({idct:'c'}).decode(frame);
   for(let m=0;m<5;m++){
    const [mbX,mbY]=dvMbXY(p,frame,chunk,m);
    for(let j=0;j<6;j++){
     const block=blocks[m*6+j]!,coefficients=new Int16Array(64);
     coefficients[0]=block.dc*4+1024;
     // Quantiser 15 with class 0: quant + 6 = 21, shifts 0, so the factor is iweight_88 << 1 (factor2 of class 3 is not used).
     for(const [pos,level] of block.coefficients)coefficients[zigzag[pos]!]=int16(Math.floor((level*(DV_IWEIGHT_88[pos]!<<1)+8192)/16384));
     const pixels=new Uint8Array(64);simpleIdctPutC(coefficients,pixels,0,8);
     const [plane,width,x0,y0]=j<4?[decoded.planes[0],720,mbX*8+j*8,mbY*8]:[decoded.planes[j===4?2:1],180,(mbX>>2)*8,mbY*8];
     for(let y=0;y<8;y++)for(let x=0;x<8;x++)expect(plane[(y0+y)*width+x0+x],`trial ${trial} mb ${m} block ${j}`).toBe(pixels[y*8+x]);
    }
   }
  }
  expect(checked+skipped).toBe(24);expect(checked).toBeGreaterThan(8);expect(macroblockSpills).toBeGreaterThan(4);expect(segmentSpills).toBeGreaterThan(2);
 });
 it('conceals a segment whose STA nibbles disagree by dropping the segment-level spill, once',()=>{
  const p=DV_PROFILES[1]!,frame=syntheticFrame(p,{dc:(_c,_s,v)=>v-60});
  const chunk=dvWorkChunks(p)[7]!;
  frame[(chunk.bufOffset+2)*80+3]=0x20;
  const decoded=new DvVideoDecoder({idct:'neon'}).decode(frame);
  expect(decoded.concealedSegments).toBe(1);
  frame[(chunk.bufOffset+2)*80+3]=0x00;frame[(chunk.bufOffset)*80+3]=0xe0;frame[(chunk.bufOffset+1)*80+3]=0xe0;frame[(chunk.bufOffset+2)*80+3]=0xe0;frame[(chunk.bufOffset+3)*80+3]=0xe0;frame[(chunk.bufOffset+4)*80+3]=0xe0;
  expect(new DvVideoDecoder({idct:'neon'}).decode(frame).concealedSegments).toBe(1);
 });
});

describe('DV demuxer',()=>{
 it('scores probes like dv_probe',()=>{
  const p=DV_PROFILES[0]!,frame=syntheticFrame(p,{dc:()=>0});
  expect(dvProbe(frame.subarray(0,2048))).toBe(75);
  // Without the frame start: the subcode marker pair (0xff3f0700, then 0xff3f0701 80 bytes later) is the only match.
  expect(dvProbe(frame.subarray(1,2049))).toBe(25);
  expect(dvProbe(Uint8Array.from([...new Uint8Array(50),...frame.subarray(0,1998)]))).toBe(25);
  expect(dvProbe(frame)).toBe(75);
  expect(dvProbe(new Uint8Array(4))).toBe(0);
  expect(dvProbe(new Uint8Array(4096).fill(0x55))).toBe(0);
 });
 it('converts 12-bit nonlinear samples like the symmetric IEC 61834 expansion',()=>{
  const positive=(y:number)=>{const segment=y>>8;return segment<2?y:(y-256*(segment-1))*2**(segment-1);};
  for(let y=0;y<4096;y++){const value=int16(dvAudio12to16(y));expect(value).toBe(y<2048?positive(y):-positive(-(y-4096)-1)-1);}
 });
 it('recovers 16-bit and 12-bit PCM placed with the shuffle of the dv muxer, silencing 0x8000 samples',()=>{
  for(const p of [DV_PROFILES[0]!,DV_PROFILES[1]!,DV_PROFILES[4]!]){
   const sampleAt=(channelPair:number,of:number)=>(of*37+channelPair*1001+11)&0xffff;
   const samples=p.audioSamplesDist[0]!,min=p.audioMinSamples[0],size=samples*4;
   // dvenc.c dv_inject_audio: sample `of` of the interleaved stereo stream goes to segment i, audio block j, byte d.
   const frame=syntheticFrame(p,{dc:()=>0,audio:{smpls:samples-min,freq:0,quant:0,stype:0,fill:(chan,i,j,data)=>{
    for(let d=8;d<80;d+=2){const of=p.audioShuffle[i]![j]!+(d-8)/2*p.audioStride;if(of*2>=size)continue;const value=of===5?0x8000:sampleAt(chan,of);data[d-8]=value>>8;data[d-7]=value&255;}
   }}});
   const pcm=[new Uint8Array(8192),new Uint8Array(8192)];
   expect(dvExtractAudio(frame,pcm,p)).toBe(size);
   for(let of=0;of<samples*2;of++)expect(pcm[0]![of*2]!|pcm[0]![of*2+1]!<<8).toBe(of===5?0:sampleAt(0,of));
   if(p.nDifchan===2)for(let of=0;of<samples*2;of++)expect(pcm[1]![of*2]!|pcm[1]![of*2+1]!<<8).toBe(of===5?0:sampleAt(1,of));
  }
  // 12-bit: three bytes per sample pair (left high, right high, the two low nibbles); the second half of the segments is
  // the second stereo pair.
  const p=DV_PROFILES[1]!,min=p.audioMinSamples[2],samples=min+20,size=samples*4,half=p.difsegSize/2,word=(pair:number,ch:number,of:number)=>(of*13+pair*700+ch*300+5)&0xfff;
  const frame=syntheticFrame(p,{dc:()=>0,audio:{smpls:20,freq:2,quant:1,stype:0,fill:(_chan,i,j,data)=>{
   for(let d=8;d<80;d+=3){
    const of=p.audioShuffle[i%half]![j]!+(d-8)/3*p.audioStride;
    if(of*2>=size)continue;
    const pair=i<half?0:1,l=word(pair,0,of),r=word(pair,1,of);
    data[d-8]=l>>4;data[d-7]=r>>4;data[d-6]=(l&15)<<4|(r&15);
   }
  }}});
  const pcm=[new Uint8Array(8192),new Uint8Array(8192)];
  expect(dvExtractAudio(frame,pcm,p)).toBe(size);
  const expand=(w:number)=>w===0x800?0:dvAudio12to16(w);
  for(const pair of [0,1])for(let i=0;i<half;i++)for(let j=0;j<9;j++)for(let d=8;d<80;d+=3){
   const of=p.audioShuffle[i]![j]!+(d-8)/3*p.audioStride;
   if(of*2>=size)continue;
   expect(pcm[pair]![of*2]!|pcm[pair]![of*2+1]!<<8).toBe(expand(word(pair,0,of)));
   const right=p.audioShuffle[i+half]![j]!+(d-8)/3*p.audioStride;
   expect(pcm[pair]![right*2]!|pcm[pair]![right*2+1]!<<8).toBe(expand(word(pair,1,of)));
  }
 });
 it('finds the DIF header after junk, queues the audio behind each video packet and resynchronises the audio clock',async()=>{
  const p=DV_PROFILES[0]!,sizes=[1600,1602,1602,1602,1602,1600,1602,1602];
  const frames=sizes.map((samples,n)=>syntheticFrame(p,{dc:()=>n,audio:n===4?null:{smpls:samples-1580,freq:0,quant:0,stype:0}}));
  const junk=new Uint8Array(333).fill(9),file=Uint8Array.from([...junk,...frames.flatMap(frame=>[...frame])]);
  const header=await readDvHeader(reader(file),{maxReadBytes:4096});
  expect(header.offset).toBe(333n);expect(header.profile).toBe(p);
  const demuxer=new DvDemuxer(reader(file),header,{maxReadBytes:50000});
  const packets=[];for(;;){const packet=await demuxer.next();if(!packet)break;packets.push(packet);}
  expect(packets.map(packet=>packet.kind[0]).join('')).toBe('vavavavav'+'vavava');
  // Naive restatement: audio follows the video clock unless they drift by a whole packet.
  let nextAudio=0n;const expected:bigint[]=[];
  sizes.forEach((samples,n)=>{if(n===4)return;const video=BigInt(Math.round(n*2002*14112000/60000)),duration=BigInt(samples*294);const gap=video-nextAudio;const pts=(gap<0n?-gap:gap)>=duration?video:nextAudio;expected.push(pts);nextAudio=pts+duration;});
  expect(packets.filter(packet=>packet.kind==='audio').map(packet=>packet.pts)).toEqual(expected);
  expect(packets.filter(packet=>packet.kind==='video').map(packet=>packet.pts)).toEqual(sizes.map((_,n)=>BigInt(n*2002)));
  expect(demuxer.audioStreams).toEqual([48000]);
  await expect(readDvHeader(reader(new Uint8Array(3000)),{maxReadBytes:4096})).rejects.toThrow(DvDemuxError);
  await expect(readDvHeader(reader(frames[0]!.subarray(0,300)),{maxReadBytes:4096})).rejects.toThrow(/Invalid data/);
 });
 it('keeps the previous frame in the reused buffer behind a short last read',async()=>{
  const p=DV_PROFILES[0]!,a=syntheticFrame(p,{dc:()=>20}),b=syntheticFrame(p,{dc:()=>-20});
  const file=Uint8Array.from([...a,...b.subarray(0,70000)]);
  const demuxer=new DvDemuxer(reader(file),await readDvHeader(reader(file),{maxReadBytes:65536}),{maxReadBytes:65536});
  const packets=[];for(;;){const packet=await demuxer.next();if(!packet)break;if(packet.kind==='video')packets.push(packet);}
  expect(packets.length).toBe(2);
  expect(packets[1]!.bytesRead).toBe(70000);
  expect([...packets[1]!.data.subarray(0,70000)]).toEqual([...b.subarray(0,70000)]);
  expect([...packets[1]!.data.subarray(70000)]).toEqual([...a.subarray(70000)]);
 });
});

describe('DV input route',()=>{
 const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<21,maxPendingPackets:4,maxCpuTimeMs:60000};
 const p=DV_PROFILES[1]!,file=Uint8Array.from([0,1,2].flatMap(n=>[...syntheticFrame(p,{dc:()=>n*10,audio:{smpls:1920-1896,freq:0,quant:0,stype:0}})]));
 const run=async(args:readonly string[],data:Uint8Array=file)=>{const memory=memoryFileSystem(data);const result=await new FFmpeg({filesystem:memory.filesystem,backend:createMediaBackend({pixelArithmetic:'aarch64'}),budget}).exec(args);return {result,memory};};
 it('writes framemd5 with the video and the first audio stream, interleaved by timestamp',async()=>{
  const {result,memory}=await run(['-i','/in.dv','-f','framemd5','/out.md5']);
  expect(result.exitCode).toBe(0);
  const text=memory.files.get('/out.md5')!.toString();
  expect(text).toMatch(/#tb 0: 1\/25\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: 720x576\n#sar 0: 16\/15\n#tb 1: 1\/48000\n#media_type 1: audio\n#codec_id 1: pcm_s16le\n#sample_rate 1: 48000\n#channel_layout_name 1: stereo/);
  const rows=text.split('\n').filter(line=>/^\d,/.test(line)).map(line=>line.split(',').slice(0,4).map(value=>value.trim()).join(' '));
  expect(rows).toEqual(['0 0 0 1','1 0 0 1920','0 1 1 1','1 1920 1920 1920','0 2 2 1','1 3840 3840 1920']);
 });
 it('refuses commands outside the ported subset before any output',async()=>{
  for(const [args,message] of [
   [['-i','/in.dv','-vf','hflip','-f','framemd5','/out.md5'],/-vf on decoded DV/],
   [['-i','/in.dv','-c:a','copy','-f','framemd5','/out.md5'],/Stream copy of DV audio/],
   [['-i','/in.dv','-map','0:a','-f','rawvideo','/out.yuv'],/video stream alone/],
   [['-i','/in.dv','-map','0:a:3','-f','framemd5','/out.md5'],/matches no stream/],
   [['-i','/in.dv','-frames:v','0','-f','framemd5','/out.md5'],/frame limit below 1/],
   [['-i','/in.dv','-an','-vn','-f','framemd5','/out.md5'],/without any output stream/],
   [['-f','dv','-i','/in.dv','-c','copy','/out.mkv'],/outputs only/],
  ] as const){
   const {result,memory}=await run(args);
   expect(result.exitCode,args.join(' ')).not.toBe(0);
   expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
   expect(memory.opens).toEqual([]);
  }
  // No DIF header under -f dv: avformat_open_input's AVERROR_INVALIDDATA exit status.
  const {result,memory}=await run(['-f','dv','-i','/in.dv','-f','framemd5','/out.md5'],new Uint8Array(4000));
  expect(result.exitCode).toBe(183);expect(memory.opens).toEqual([]);
 });
});
