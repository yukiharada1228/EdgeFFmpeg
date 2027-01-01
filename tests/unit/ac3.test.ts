import {describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {Ac3Decoder,Ac3Lfg,Ac3Parser,InverseMdct,ac3CalcBap,ac3CalcMask,ac3CalcPsd,ac3PacketSampleRate,crc16Ansi,findAc3Syncword,fmaf,kbdWindow,parseAc3Header,Ac3BitReader} from '@edge-ffmpeg/avcodec';
import {fusedMultiplyAdd,convertFltpToS16Neon,interleaveFltp} from '@edge-ffmpeg/swresample';
import {probeAc3Buffer,readRawAc3Packets} from '@edge-ffmpeg/containers';
import {planAc3Command,rawAc3PacketPts} from '../../packages/avformat/src/ac3-decode.js';
import {parseArgv} from '@edge-ffmpeg/cli';
import {BitWriter,Rng,crc16,naiveBap,synthesizeAc3} from '../helpers/ac3-synth.js';
const f32=(rng:Rng)=>{const bits=new Uint32Array([rng.next()&0xbfffffff]);return new Float32Array(bits.buffer)[0]!;};
describe('AC-3 arithmetic primitives',()=>{
  it('fmaf is the exactly rounded binary32 fused multiply-add',()=>{
    const rng=new Rng(11);let checked=0;
    for(let i=0;i<20000;i++){
      let a=f32(rng),b=f32(rng),c=f32(rng);
      // Bias towards cancellation and binary32 midpoints, where double rounding would show.
      if(i%3===0)c=Math.fround(-a*b+Math.fround(a)*2**-30);
      if(i%5===0){a=Math.fround(1+2**-23*rng.int(8));b=Math.fround(1+2**-12*rng.int(8));c=Math.fround(2**-24*(rng.int(5)-2));}
      if(!Number.isFinite(a*b+c))continue;
      expect(Object.is(fmaf(a,b,c),fusedMultiplyAdd(a,b,c,24))||fmaf(a,b,c)===fusedMultiplyAdd(a,b,c,24),`${a} ${b} ${c}`).toBe(true);checked++;
    }
    expect(checked).toBeGreaterThan(15000);
  });
  it('the inverse MDCT agrees with the direct half-length IMDCT formula',()=>{
    const rng=new Rng(3);
    for(const len of [128,256] as const){
      const mdct=new InverseMdct(len),input=new Float32Array(len),out=new Float32Array(len);
      for(let t=0;t<20;t++){
        for(let k=0;k<len;k++)input[k]=(rng.next()/2**32-0.5)*(t%2?1:1e-3);
        mdct.inverse(out,0,input,0,1);
        // FFmpeg's half-length inverse MDCT (scale 1): out[n] = -sum_k X[k] cos(pi/N (n + N + 1/2)(k + 1/2)).
        let maxErr=0,maxRef=0;
        for(let n=0;n<len;n++){
          let sum=0;for(let k=0;k<len;k++)sum-=input[k]!*Math.cos(Math.PI/len*(n+len+0.5)*(k+0.5));
          maxRef=Math.max(maxRef,Math.abs(sum));maxErr=Math.max(maxErr,Math.abs(out[n]!-sum));
        }
        expect(maxErr).toBeLessThan(maxRef*1e-6);
      }
    }
  });
  it('the KBD window (alpha 5, 256) rises monotonically and is power complementary',()=>{
    const w=kbdWindow(5,256);
    for(let i=1;i<256;i++)expect(w[i]!).toBeGreaterThanOrEqual(w[i-1]!);
    for(let i=0;i<256;i++)expect(Math.abs(w[i]!**2+w[255-i]!**2-1)).toBeLessThan(1e-6);
    expect(w[0]!).toBeGreaterThan(0);expect(w[255]!).toBeLessThanOrEqual(1);
  });
  it('the NEON planar float to s16 conversion truncates for two or more channels and rounds for mono',()=>{
    const rng=new Rng(5),samples=40,planes=[0,1,2].map(()=>Float32Array.from({length:samples},()=>Math.fround((rng.next()/2**32-0.5)*2.5)));
    const naive=(x:number,mono:boolean,simd:boolean)=>{
      if(!simd){const y=Math.fround(x*32768),r=Math.abs(y-Math.trunc(y))===0.5?2*Math.round(y/2):Math.round(y);return Math.max(-32768,Math.min(32767,r));}
      const t=Math.max(-(2**31),Math.min(2**31-1,Math.trunc(x*2**31)));
      return mono?Math.max(-32768,Math.min(32767,Math.floor((t+32768)/65536))):Math.floor(t/65536);
    };
    for(const channels of [1,2,3]){
      const out=new DataView(convertFltpToS16Neon(planes.slice(0,channels),samples).buffer);
      for(let i=0;i<samples;i++)for(let c=0;c<channels;c++)expect(out.getInt16((i*channels+c)*2,true),`${channels}/${i}/${c}`).toBe(naive(planes[c]![i]!,channels===1,i<32));
    }
    const packed=new DataView(interleaveFltp(planes,samples).buffer);expect(packed.getFloat32(4*3*7+4,true)).toBe(planes[1]![7]);
  });
});
describe('AC-3 bit allocation',()=>{
  it('matches a naive A/52 restatement including delta bit allocation and the coupling leak start',()=>{
    const rng=new Rng(7);let compared=0;
    for(let t=0;t<6000;t++){
      const cpl=rng.chance(0.3),lfe=!cpl&&rng.chance(0.2),start=cpl?37+12*rng.int(8):0,end=lfe?7:cpl?Math.min(253,start+12*(1+rng.int(10))):73+3*rng.int(61);
      const exps=new Int8Array(256);let e=rng.int(25);for(let i=0;i<256;i++){e=Math.max(0,Math.min(24,e+rng.int(5)-2));exps[i]=e;}
      const srCode=rng.int(3),srShift=rng.int(3),p={srCode,srShift,slowGain:[0x540,0x4d8,0x478,0x410][rng.int(4)]!,slowDecay:[0x0f,0x11,0x13,0x15][rng.int(4)]!>>srShift,fastDecay:[0x3f,0x53,0x67,0x7b][rng.int(4)]!>>srShift,dbPerBit:[0,0x700,0x900,0xb00][rng.int(4)]!,floor:[0x2f0,0x2b0,0x270,0x230,0x1f0,0x170,0x0f0][rng.int(7)]!,cplFastLeak:rng.int(8),cplSlowLeak:rng.int(8)};
      const fgain=(1+rng.int(8))*0x80,snr=t%97===0?-960:(((rng.int(64)-15)<<4)+rng.int(16))<<2,dbaMode=rng.int(3),segs=Array.from({length:dbaMode===2?0:rng.int(4)},()=>({offset:rng.int(3),length:rng.int(4),value:rng.int(8)}));
      const psd=new Int16Array(256),bandPsd=new Int16Array(50),mask=new Int16Array(50),bap=new Uint8Array(256);
      ac3CalcPsd(exps,start,end,psd,bandPsd);
      if(ac3CalcMask(p,bandPsd,start,end,fgain,lfe,dbaMode,segs.length,Uint8Array.from(segs.map(s=>s.offset)),Uint8Array.from(segs.map(s=>s.length)),Uint8Array.from(segs.map(s=>s.value)),mask))continue;
      ac3CalcBap(mask,psd,start,end,snr,p.floor,bap);
      const ref=naiveBap(exps,start,end,{srCode,srShift,sdecay:p.slowDecay,fdecay:p.fastDecay,sgain:p.slowGain,dbknee:p.dbPerBit,floor:p.floor,fgain,snroffset:snr,cplfleak:p.cplFastLeak,cplsleak:p.cplSlowLeak,isLfe:lfe,dba:{mode:dbaMode,segs}});
      expect([...bap.subarray(start,end)]).toEqual([...ref.subarray(start,end)]);compared++;
    }
    expect(compared).toBeGreaterThan(5000);
  });
  it('refuses delta segments beyond the 50 critical bands',()=>{
    const bandPsd=new Int16Array(50).fill(2000),mask=new Int16Array(50),p={srCode:0,srShift:0,slowGain:0x540,slowDecay:0x0f,fastDecay:0x3f,dbPerBit:0,floor:0x2f0,cplFastLeak:0,cplSlowLeak:0};
    expect(ac3CalcMask(p,bandPsd,0,253,0x80,false,1,2,Uint8Array.of(31,15),Uint8Array.of(0,10),Uint8Array.of(5,2),mask)).not.toBe(0);
    expect(ac3CalcMask(p,bandPsd,0,253,0x80,false,1,9,new Uint8Array(9),new Uint8Array(9),new Uint8Array(9),mask)).not.toBe(0);
    expect(ac3CalcMask(p,bandPsd,0,253,0x80,false,1,1,Uint8Array.of(30),Uint8Array.of(10),Uint8Array.of(5),mask)).toBe(0);
    expect(ac3CalcMask(p,bandPsd,0,0,0x80,false,2,0,new Uint8Array(8),new Uint8Array(8),new Uint8Array(8),mask)).not.toBe(0);
  });
});
describe('AC-3 headers, parser framing and probe',()=>{
  const stream=synthesizeAc3({seed:21,frames:9,acmod:2,lfeon:0,frmsizecod:20});
  const frameBytes=384*2;
  it('parses the sync info and BSI and finds byte-swapped syncwords',()=>{
    const hdr=parseAc3Header(new Ac3BitReader(stream,0,frameBytes));
    expect(hdr).toMatchObject({bitstreamId:8,channelMode:2,lfeOn:0,sampleRate:48000,bitRate:192000,frameSize:frameBytes,channels:2,numBlocks:6,channelLayout:3});
    expect(findAc3Syncword(Uint8Array.of(1,2,3,0x0b,0x77),0,5)).toBe(3);expect(findAc3Syncword(Uint8Array.of(9,0x77,0x0b),0,3)).toBe(1);expect(findAc3Syncword(Uint8Array.of(1,2,3,4),0,4)).toBe(-1);
    expect(parseAc3Header(new Ac3BitReader(Uint8Array.of(0x0b,0x77,0,0,0xc0,0x40,0,0),0,8))).toBe('sample-rate');
    expect(parseAc3Header(new Ac3BitReader(Uint8Array.of(0x0b,0x77,0,0,0x3f,0x40,0,0),0,8))).toBe('frame-size');
    expect(parseAc3Header(new Ac3BitReader(Uint8Array.of(0x0b,0x78,0,0,0,0,0,0),0,8))).toBe('sync');
    expect(crc16Ansi(stream,2,frameBytes)).toBe(0);expect(crc16(stream,2,frameBytes)).toBe(0);
    expect(ac3PacketSampleRate(stream.subarray(0,frameBytes))).toBe(48000);
  });
  it('splits frames like a naive next-syncword splitter for any chunking, keeping junk with the preceding packet',()=>{
    const junk=Uint8Array.from({length:23},(_,i)=>(i*37+5)&255),input=new Uint8Array(junk.length*2+stream.length);
    input.set(junk,0);input.set(stream.subarray(0,frameBytes*4),junk.length);input.set(junk,junk.length+frameBytes*4);input.set(stream.subarray(frameBytes*4),2*junk.length+frameBytes*4);
    // Naive restatement: a packet ends where the next valid header starts at or after frame_size bytes.
    const naive:number[]=[];let start=0,min=0;
    for(let at=0;at+7<=input.length;at++){
      if(at<min)continue;
      const hdr=input[at]===0x0b&&input[at+1]===0x77?parseAc3Header(new Ac3BitReader(input,at,7,54)):'sync';
      if(typeof hdr==='string')continue;
      if(at>start||(at===start&&naive.length===0&&at>0))naive.push(at-start);
      start=at;min=at+hdr.frameSize;
    }
    naive.push(input.length-start);
    for(const chunk of [1,7,1024,5000]){
      const parser=new Ac3Parser(),sizes:number[]=[];
      for(let at=0;at<input.length;at+=chunk)for(const frame of parser.push(input.subarray(at,Math.min(input.length,at+chunk))))sizes.push(frame.length);
      for(const frame of parser.flush())sizes.push(frame.length);
      expect(sizes,`chunk ${chunk}`).toEqual(naive);
      expect(sizes.reduce((a,b)=>a+b,0)).toBe(input.length);
    }
  });
  it('scores the raw AC-3 probe like ac3_eac3_probe and recognises E-AC-3',()=>{
    expect(probeAc3Buffer(stream)).toEqual({codec:'ac3',score:52});
    expect(probeAc3Buffer(stream.subarray(0,frameBytes*6))).toEqual({codec:'ac3',score:25});
    expect(probeAc3Buffer(stream.subarray(0,frameBytes))).toEqual({codec:'ac3',score:1});
    const shifted=new Uint8Array(frameBytes*8+3);shifted.set(stream.subarray(0,frameBytes*8),3);
    expect(probeAc3Buffer(shifted)).toEqual({codec:'ac3',score:25});
    const swapped=stream.slice(0,frameBytes*7);for(let i=0;i<swapped.length;i+=2)[swapped[i],swapped[i+1]]=[swapped[i+1]!,swapped[i]!];
    expect(probeAc3Buffer(swapped)).toEqual({codec:'ac3',score:52});
    const bad=stream.slice();bad[frameBytes*3+100]=bad[frameBytes*3+100]!^1;expect(probeAc3Buffer(bad).score).toBe(25);bad[frameBytes*6+100]=bad[frameBytes*6+100]!^1;expect(probeAc3Buffer(bad).score).toBe(1);
    // An E-AC-3 independent frame (bsid 16): strmtyp 0, substreamid 0, frmsiz, fscod 0, numblkscod 3, acmod 2, lfeon 0, bsid 16.
    const w=new BitWriter();w.put(0x0b77,16);w.put(0,2);w.put(0,3);w.put(255,11);w.put(0,2);w.put(3,2);w.put(2,3);w.put(0,1);w.put(16,5);
    const eac3=new Uint8Array(512);eac3.set(w.finish());const c=crc16(eac3,2,510);eac3[510]=c>>8;eac3[511]=c&255;
    const run=new Uint8Array(512*8);for(let i=0;i<8;i++)run.set(eac3,512*i);
    expect(probeAc3Buffer(run)).toEqual({codec:'eac3',score:52});
  });
  it('seeds the dither generator from MD5 like av_lfg_init',()=>{
    // Independent av_lfg_init(seed 0): MD5 chained over a reused 16-byte buffer.
    const state=new Uint32Array(64),tmp=Buffer.alloc(16);
    for(let i=8;i<64;i+=4){tmp.writeUInt32LE(0,0);tmp[4]=i;createHash('md5').update(tmp).digest().copy(tmp);for(let k=0;k<4;k++)state[i+k]=tmp.readUInt32LE(4*k);}
    const expected:number[]=[];for(let n=0;n<200;n++){const a=(state[(n-24)&63]!+state[(n-55)&63]!)>>>0;state[n&63]=a;expected.push(a);}
    const lfg=new Ac3Lfg(0);expect(Array.from({length:200},()=>lfg.next())).toEqual(expected);
    expect(expected.length).toBe(200);
  });
});
describe('raw AC-3 demuxer packet timestamps',()=>{
  const handle=(bytes:Uint8Array)=>({size:BigInt(bytes.length),readAt:async(offset:bigint,length:number)=>bytes.slice(Number(offset),Number(offset)+length)});
  const swap=(bytes:Uint8Array)=>{const out=Uint8Array.from(bytes);for(let i=0;i+1<out.length;i+=2){out[i]=bytes[i+1]!;out[i+1]=bytes[i]!;}return out;};
  const budget={maxBufferBytes:65536},signal=new AbortController().signal,all=(n:number)=>Array.from({length:n},(_,i)=>i);
  // Independent restatement of av_add_stable through av_rescale_rnd's literal 64-bit split (a > INT_MAX: a/c*b + (a%c*b + c/2)/c).
  const base=9223372036854775807n-(1n<<48n);
  const rescale=(a:bigint,b:bigint,c:bigint)=>a<=2147483647n?(a*b+c/2n)/c:a/c*b+(a%c*b+c/2n)/c;
  const addStable=(ts:bigint,rate:bigint)=>{const m=1536n*90000n,d=rate;if(m%d===0n)return ts+m/d;const old=rescale(ts,d,m),oldTs=rescale(old,m,d);return rescale(old+1n,m,d)+ts-oldTs;};
  // 44.1 kHz, frmsizecod 12: 416-byte frames, so the first 1024-byte read yields two untimed packets.
  const stream=synthesizeAc3({seed:51,frames:40,acmod:2,lfeon:0,fscod:1,frmsizecod:12});
  it('reports each demuxer read so the packets of the first read can be counted',async()=>{
    const counts:number[]=[];let current=0;
    for await(const packet of readRawAc3Packets(handle(stream),{maxReadBytes:1024,maxFrameBytes:65536,onReadEnd:()=>{counts.push(current);current=0;}}))current+=packet.length?1:0;
    expect(counts[0]).toBe(2);expect(counts.reduce((a,b)=>a+b,0)).toBe(40);expect(counts.length).toBe(Math.ceil(stream.length/1024)+1);
  });
  it('stamps normal-order packets by the floor tick and byte-swapped packets by av_add_stable after the backfilled first read',async()=>{
    expect((await rawAc3PacketPts(handle(stream),budget,signal,44100,0,all(40)))!).toEqual(all(40).map(i=>BigInt(i)*3134n));
    const swapped=(await rawAc3PacketPts(handle(swap(stream)),budget,signal,44100,0,all(40)))!;
    // ffprobe -show_packets on the pinned Native binary for a two-packets-per-first-read swapped 44.1 kHz stream.
    expect(swapped.slice(0,8)).toEqual([0n,3134n,6268n,9402n,12537n,15672n,18806n,21941n]);
    let ts=base+2n*3134n;const expected=[0n,3134n];for(let i=2;i<40;i++){expected.push(ts-base);ts=addStable(ts,44100n);}
    expect(swapped).toEqual(expected);
    // Once a packet is parser-timed the parser duration stays set, so later swapped packets use the floor tick.
    const frame=416,mixed=Buffer.concat([swap(stream.subarray(0,10*frame)),stream.subarray(10*frame,20*frame),swap(stream.subarray(20*frame))]);
    const stamps=(await rawAc3PacketPts(handle(mixed),budget,signal,44100,0,all(40)))!;
    expect(stamps.slice(0,11)).toEqual(expected.slice(0,11));
    for(let i=11;i<40;i++)expect(stamps[i]!-stamps[i-1]!).toBe(3134n);
    // No sample rate before the second read (nothing in the first read decoded), or a rate mismatch: unmodelled.
    expect(await rawAc3PacketPts(handle(swap(stream)),budget,signal,44100,2,[0,39])).toBeNull();
    expect(await rawAc3PacketPts(handle(stream),budget,signal,48000,0,[0,39])).toBeNull();
  });
});
describe('AC-3 decoder behaviour',()=>{
  it('decodes synthesized frames deterministically and refuses unported options',()=>{
    const stream=synthesizeAc3({seed:31,frames:4,acmod:7,lfeon:1,blockSwitch:'mixed',coupling:true,dba:true,dynrng:true});
    const frameBytes=1280*2,decode=(drcScale:0|1)=>{const decoder=new Ac3Decoder({drcScale}),planes:Float32Array[][]=[];for(let i=0;i<4;i++){const r=decoder.decode(stream.subarray(i*frameBytes,(i+1)*frameBytes));expect(r.frame).not.toBeNull();planes.push([...r.frame!.planes]);expect(r.frame!.channels).toBe(6);expect(r.frame!.channelLayout).toBe(0x60f);expect(r.frame!.samples).toBe(1536);}return planes;};
    expect(decode(1)).toEqual(decode(1));
    expect(()=>new Ac3Decoder({drcScale:0.5 as 0})).toThrow(/drc_scale/);
  });
  it('conceals a corrupted block by repeating the previous block, and refuses E-AC-3 frames',()=>{
    const stream=synthesizeAc3({seed:41,frames:2,acmod:1,lfeon:0}),frameBytes=1280*2,decoder=new Ac3Decoder();
    const first=decoder.decode(stream.subarray(0,frameBytes));expect(first.frame?.concealed).toBe(false);
    // An incomplete frame is concealed as a whole from the last decoded block.
    const truncated=decoder.decode(stream.subarray(frameBytes,frameBytes+700));
    expect(truncated.frame?.concealed).toBe(true);expect(truncated.frame?.messages).toContain('incomplete frame');
    const last=first.frame!.planes[0]!.subarray(1280,1536);for(let b=0;b<6;b++)expect([...truncated.frame!.planes[0]!.subarray(b*256,b*256+256)]).toEqual([...last]);
    const w=new BitWriter();w.put(0x0b77,16);w.put(0,2);w.put(0,3);w.put(255,11);w.put(0,2);w.put(3,2);w.put(2,3);w.put(0,1);w.put(16,5);
    const eac3=new Uint8Array(512);eac3.set(w.finish());
    expect(new Ac3Decoder().decode(eac3)).toMatchObject({frame:null,error:'unsupported-eac3'});
    expect(new Ac3Decoder().decode(Uint8Array.of(1,2,3,4,5,6,7,8))).toMatchObject({frame:null,error:'invalid-data'});
  });
  it('plans only the scoped commands and refuses the rest before reading',()=>{
    const plan=(argv:string[])=>planAc3Command(parseArgv(argv));
    expect(plan(['-i','/a.ac3','-f','s16le','/o.raw'])).toMatchObject({format:'s16le',codec:'pcm_s16le',drcScale:1});
    expect(plan(['-drc_scale','0','-f','ac3','-i','/a.ac3','/o.wav'])).toMatchObject({format:'wav',codec:'pcm_s16le',drcScale:0});
    expect(plan(['-i','/a.ac3','-c:a','pcm_f32le','/o.wav'])).toMatchObject({format:'wav',codec:'pcm_f32le'});
    expect(plan(['-i','/a.ac3','-c','copy','/o.ac3'])).toMatchObject({format:'ac3',codec:'copy'});
    expect(plan(['-cpuflags','0','-i','/a.ac3','-c:a','copy','-f','ac3','/o.bin'])).toMatchObject({codec:'copy'});
    for(const [argv,message] of [
      [['-i','/a.ac3','/o.ac3'],/ac3 encoder/],[['-c:a','ac3_fixed','-i','/a.ac3','-f','s16le','/o'],/ac3_fixed/],[['-f','eac3','-i','/a.ac3','-f','s16le','/o'],/E-AC-3/],
      [['-i','/a.ac3','-f','s16le','-c:a','pcm_f32le','/o'],/must match/],[['-i','/a.ac3','-ac','2','-f','s16le','/o'],/downmix/],[['-i','/a.ac3','-ar','44100','-f','s16le','/o'],/rate/],
      [['-cpuflags','0','-i','/a.ac3','-f','s16le','/o'],/cpuflags/],[['-drc_scale','2','-i','/a.ac3','-f','s16le','/o'],/drc_scale/],[['-i','/a.ac3','/o.raw'],/requires -f/],
      [['-i','/a.ac3','-c:a','copy','-f','s16le','/o'],/stream copy/],[['-i','/a.ac3','-map','1','-f','s16le','/o'],/mapping/],[['-i','/a.ac3','-f','mp3','/o'],/Unsupported AC-3 output format/],
    ] as const)expect(()=>plan([...argv]),argv.join(' ')).toThrow(message);
    expect(()=>plan(['-drc_scale','x','-i','/a.ac3','-f','s16le','/o'])).toThrow(/Invalid AC-3 drc_scale/);
  });
});
