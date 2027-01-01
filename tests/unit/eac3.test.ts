import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {Ac3BitReader,Ac3Decoder,Ac3Lfg,Ac3Parser,ac3PacketTiming,eac3ApplySpectralExtension,eac3DecodeAhtChannel,eac3Idct6,parseAc3Header} from '@edge-ffmpeg/avcodec';
import {probeAc3Buffer} from '@edge-ffmpeg/containers';
import {planAc3Command,rawAc3PacketPts} from '../../packages/avformat/src/ac3-decode.js';
import {bitsVsHebap,frmExpstr,gaqRemap1,gaqRemap24a,gaqRemap24b,mantissaVq,spxAttenTab} from '../../packages/avcodec/src/ac3/eac3-tables.js';
import {parseArgv} from '@edge-ffmpeg/cli';
import {BitWriter,Rng} from '../helpers/ac3-synth.js';
import {synthesizeEac3} from '../helpers/eac3-synth.js';
const F=Math.fround;
describe('E-AC-3 tables',()=>{
  it('match the pinned eac3_data.c initializers (omitted trailing rows are zero)',()=>{
    const source=readFileSync('upstream/ffmpeg/libavcodec/eac3_data.c','utf8');
    const block=(name:string)=>{const start=source.indexOf(name);expect(start,name).toBeGreaterThan(0);const open=source.indexOf('= {',start)+2;return source.slice(open,source.indexOf('\n};',open));};
    const ints=(text:string)=>(text.replace(/\/\*[\s\S]*?\*\//g,'').match(/-?\d+/g)??[]).map(Number);
    expect([...bitsVsHebap]).toEqual(ints(block('ff_eac3_bits_vs_hebap')));
    expect([...gaqRemap1]).toEqual(ints(block('ff_eac3_gaq_remap_1[')));
    expect(gaqRemap24a.flat()).toEqual(ints(block('ff_eac3_gaq_remap_2_4_a[')));
    expect(gaqRemap24b.flat()).toEqual(ints(block('ff_eac3_gaq_remap_2_4_b[')));
    const rows=[0,4,8,16,32,128,256,512];
    for(let hebap=1;hebap<8;hebap++){
      const values=ints(block(`vq_hebap${hebap}[`)),table=mantissaVq[hebap]!;
      expect(table.length,`vq_hebap${hebap}`).toBe(rows[hebap]!*6);
      expect([...table.subarray(0,values.length)]).toEqual(values);expect(table.subarray(values.length).every(v=>v===0)).toBe(true);
    }
    const strategy={EXP_REUSE:0,EXP_D15:1,EXP_D25:2,EXP_D45:3} as Record<string,number>;
    expect(frmExpstr.flat()).toEqual((block('ff_eac3_frm_expstr[').match(/EXP_\w+/g)??[]).map(name=>strategy[name]));
    // ff_eac3_spx_atten_tab[code][bin] = pow(2.0, (bin+1)*(code+1)/-15.0), as float literals.
    for(let code=0;code<32;code++)for(let bin=0;bin<3;bin++)expect(spxAttenTab[code]![bin]).toBe(F(2**((bin+1)*(code+1)/-15)));
  });
});
describe('AHT mantissas',()=>{
  it('idct6 agrees with the 6-point inverse DCT x[n] = X0 + sqrt(2) sum X[k] cos(pi (2n+1) k / 12) within its fixed-point truncation',()=>{
    const rng=new Rng(5),pre=new Int32Array(6);
    for(let t=0;t<5000;t++){
      for(let k=0;k<6;k++)pre[k]=(rng.next()%(1<<23))-(1<<22);
      const input=[...pre],exact=[0,1,2,3,4,5].map(n=>input.reduce((sum,x,k)=>sum+(k?Math.SQRT2*Math.cos(Math.PI*(2*n+1)*k/12):1)*x,0));
      eac3Idct6(pre,0);
      for(let n=0;n<6;n++)expect(Math.abs(pre[n]!-exact[n]!),`${input} -> ${n}`).toBeLessThanOrEqual(4);
    }
  });
  it('decodes VQ indices, GAQ gains (1-bit and 3-in-5 groups) and large-mantissa escapes like a naive Annex E restatement',()=>{
    const rng=new Rng(17);
    for(let t=0;t<400;t++){
      const start=rng.int(20),end=start+1+rng.int(200),bap=new Uint8Array(256);
      for(let bin=start;bin<end;bin++)bap[bin]=rng.chance(0.15)?0:rng.chance(0.3)?1+rng.int(7):8+rng.int(12);
      // Write a random but valid AHT channel and record the restated pre-mantissas (before the IDCT).
      const w=new BitWriter(),mode=rng.int(4),endBap=mode<2?12:17,gains:number[]=[],expected:number[][]=[];w.put(mode,2);
      if(mode===1||mode===2){for(let bin=start;bin<end;bin++)if(bap[bin]!>7&&bap[bin]!<endBap){const g=rng.int(2);w.put(g,1);gains.push(g*(mode===1?1:2));}}
      if(mode===3){let pending=0;for(let bin=start;bin<end;bin++)if(bap[bin]!>7&&bap[bin]!<17){if(!pending){const code=rng.int(32),v=Math.min(code,26);w.put(code,5);gains.push(Math.floor(v/9),Math.floor(v/3)%3,v%3);pending=3;}pending--;}}
      let gi=0;const dither:number[]=[];
      for(let bin=start;bin<end;bin++){
        const h=bap[bin]!,bits=bitsVsHebap[h]!;
        if(!h){expected.push([]);dither.push(bin);continue;}
        if(h<8){const v=rng.int(1<<bits);w.put(v,bits);expected.push([...mantissaVq[h]!.subarray(v*6,v*6+6)].map(x=>x*256));continue;}
        const g=mode&&h<endBap?gains[gi++]!:0,row:number[]=[];
        for(let blk=0;blk<6;blk++){
          const gb=bits-g,raw=rng.chance(0.2)&&g?1<<(gb-1):rng.int(1<<gb);w.put(raw,gb);
          const m=raw>=1<<(gb-1)?raw-(1<<gb):raw;
          if(g&&m===-(1<<(gb-1))){
            // Large mantissa (Table E3.6 A/B): a second (bits - 2 + g)-bit value, remapped with the Gk column.
            const mb=bits-2+g,r2=rng.int(1<<mb);w.put(r2,mb);
            const v=BigInt(((r2>=1<<(mb-1)?r2-(1<<mb):r2)*2**(24-mb))|0),a=BigInt(gaqRemap24a[h-8]![g-1]!);
            const b=v>=0n?BigInt(1<<(23-g)):BigInt(gaqRemap24b[h-8]![g-1]!*256);
            row.push(Number(BigInt.asIntN(32,v+((a*v)>>15n)+b)));
          }else{
            const v=BigInt(m*2**(24-bits));
            row.push(Number(BigInt.asIntN(32,g?v:v+((BigInt(gaqRemap1[h-8]!)*v)>>15n))));
          }
        }
        expected.push(row);
      }
      const bytes=new Uint8Array(w.finish().length+64);bytes.set(w.finish());
      const pre=new Int32Array(256*6),lfgA=new Ac3Lfg(t),lfgB=new Ac3Lfg(t),messages:string[]=[];
      eac3DecodeAhtChannel(new Ac3BitReader(bytes,0,bytes.length),bap,start,end,pre,lfgA,messages);
      for(let bin=start,k=0;bin<end;bin++,k++){
        let row=expected[k]!;
        if(!row.length)row=Array.from({length:6},()=>(lfgB.next()&0x7fffff)-0x400000);
        const idct=Int32Array.from(row);eac3Idct6(idct,0);
        expect([...pre.subarray(bin*6,bin*6+6)],`t${t} bin ${bin} hebap ${bap[bin]} mode ${mode}`).toEqual([...idct]);
      }
      expect(messages.every(m=>m==='GAQ gain group code out-of-range')).toBe(true);
    }
  });
});
describe('spectral extension',()=>{
  it('matches a bin-by-bin restatement of the copy, wrap notches, band energies and noise blending in binary32',()=>{
    const rng=new Rng(23);
    for(let t=0;t<300;t++){
      const dst=[25,37,49,61][rng.int(4)]!;let src=0,endBin=0;
      do{src=25+12*(2+rng.int(10));endBin=src+12*(1+rng.int(8));}while(src<=dst||endBin>229);
      const sizes:number[]=[];for(let bin=src;bin<endBin;){const size=12*(1+rng.int(Math.min(3,(endBin-bin)/12)));sizes.push(size);bin+=size;}
      const fbw=1+rng.int(5),uses=Int32Array.from({length:7},(_,ch)=>ch>=1&&ch<=fbw&&rng.chance(0.8)?1:0),atten=Int32Array.from({length:7},()=>rng.chance(0.5)?rng.int(32):-1);
      const noise=Array.from({length:7},()=>Float32Array.from({length:17},()=>rng.next()/2**32*2)),signal=Array.from({length:7},()=>Float32Array.from({length:17},()=>rng.next()/2**32));
      const coeffs=Array.from({length:7},()=>{const c=new Float32Array(256);for(let k=0;k<src;k++)c[k]=(rng.next()/2**32-0.5)*2**-rng.int(12);return c;});
      const expected=coeffs.map(c=>Float32Array.from(c));
      eac3ApplySpectralExtension({fbwChannels:fbw,dstStartFreq:dst,srcStartFreq:src,numBands:sizes.length,bandSizes:Uint8Array.from(sizes),channelUsesSpx:uses,attenCode:atten,noiseBlend:noise,signalBlend:signal,transformCoeffs:coeffs,dith:new Ac3Lfg(t)});
      // Restatement: walk the extension bins one by one; the copy source wraps back to the copy start when it would
      // reach src, and a band that would cross src wraps before it starts. A notch is centred on each wrap point.
      const lfg=new Ac3Lfg(t),wraps:number[]=[];let from=dst,at=src;
      for(let bnd=0;bnd<sizes.length;bnd++){
        if(bnd===0||from+sizes[bnd]!>src){if(bnd>0)from=dst;wraps.push(at);}
        for(let k=0;k<sizes[bnd]!;k++,at++){if(from===src)from=dst;for(const c of expected)c[at]=c[from]!;from++;}
      }
      for(let ch=1;ch<=fbw;ch++){
        if(!uses[ch]){expect([...coeffs[ch]!]).toEqual([...expected[ch]!.map((v,k)=>k<src?v:0)]);continue;}
        const c=expected[ch]!,rms:number[]=[];
        for(let bnd=0,bin=src;bnd<sizes.length;bnd++){let sum=0;for(let k=0;k<sizes[bnd]!;k++,bin++)sum=F(sum+F(c[bin]!*c[bin]!));rms.push(F(Math.sqrt(F(sum/sizes[bnd]!))));}
        if(atten[ch]!>=0){const a=spxAttenTab[atten[ch]!]!;for(const w of wraps)for(let k=-2;k<=2;k++)c[w+k]=F(c[w+k]!*a[2-Math.abs(k)]!);}
        for(let bnd=0,bin=src;bnd<sizes.length;bnd++){
          const ns=F(F(noise[ch]![bnd]!*rms[bnd]!)/2147483648);
          for(let k=0;k<sizes[bnd]!;k++,bin++)c[bin]=F(F(c[bin]!*signal[ch]![bnd]!)-F(ns*F(lfg.next()|0)));
        }
        expect([...coeffs[ch]!],`t${t} ch${ch}`).toEqual([...c]);
      }
    }
  });
});
const handle=(bytes:Uint8Array)=>({size:BigInt(bytes.length),readAt:async(offset:bigint,length:number)=>bytes.slice(Number(offset),Number(offset)+length)});
const packetsOf=(stream:Uint8Array)=>{const parser=new Ac3Parser();return [...parser.push(stream),...parser.flush()];};
describe('E-AC-3 headers, decoder outcomes and the raw demuxer',()=>{
  it('parses the E-AC-3 bit stream information, the dependent channel map and the Atmos extension flag',()=>{
    const stream=synthesizeEac3({seed:3,frames:2,acmod:7,lfeon:1,numblkscod:1,metadata:true,atmos:true,dependent:'incompatible'});
    const packets=packetsOf(stream);expect(packets).toHaveLength(2);
    const first=parseAc3Header(new Ac3BitReader(packets[0]!,0,packets[0]!.length));
    expect(first).toMatchObject({bitstreamId:16,frameType:0,substreamId:0,numBlocks:2,channelMode:7,lfeOn:1,channels:6,sampleRate:48000,eac3ExtensionTypeA:1,channelLayout:0x60f});
    const size=(first as {frameSize:number}).frameSize,dependent=parseAc3Header(new Ac3BitReader(packets[0]!,size,packets[0]!.length-size));
    expect(dependent).toMatchObject({frameType:1,numBlocks:6,channelMode:2,channelMap:0x0600});
    // The parser duration comes from the packet's last frame: the dependent frame's six blocks.
    expect(ac3PacketTiming(packets[0]!)).toEqual({sampleRate:48000,samples:1536});
    expect(ac3PacketTiming(packetsOf(synthesizeEac3({seed:3,frames:1,acmod:2,lfeon:0,numblkscod:2}))[0]!)).toEqual({sampleRate:48000,samples:768});
  });
  it('reports dependent, reduced-rate and ac3-demuxer outcomes like ac3_decode_frame',()=>{
    const [withDependent]=packetsOf(synthesizeEac3({seed:5,frames:1,acmod:2,lfeon:0,dependent:'compatible'}));
    expect(new Ac3Decoder({eac3:true}).decode(withDependent!)).toMatchObject({frame:null,error:'unsupported-eac3'});
    const [ignored]=packetsOf(synthesizeEac3({seed:5,frames:1,acmod:2,lfeon:0,dependent:'incompatible'}));
    const decoder=new Ac3Decoder({eac3:true}),independent=decoder.decode(ignored!);
    expect(independent.frame?.messages).toContain('Ignoring non-compatible dependent frame.');
    const rest=ignored!.subarray(independent.frame!.consumed);expect(rest.length).toBe(192);
    expect(decoder.decode(rest)).toMatchObject({frame:null,error:'no-frame',consumed:192});
    const [reduced]=packetsOf(synthesizeEac3({seed:6,frames:1,acmod:2,lfeon:0,fscod:3}));
    expect(new Ac3Decoder({eac3:true}).decode(reduced!)).toMatchObject({frame:null,error:'patch-welcome'});
    const plain=packetsOf(synthesizeEac3({seed:7,frames:1,acmod:1,lfeon:0}))[0]!;
    expect(new Ac3Decoder().decode(plain)).toMatchObject({frame:null,error:'unsupported-eac3'});
    const a=new Ac3Decoder({eac3:true}).decode(plain),b=new Ac3Decoder({eac3:true}).decode(plain);
    expect(a.frame).not.toBeNull();expect(a.frame!.samples).toBe(1536);expect([...a.frame!.planes[0]!]).toEqual([...b.frame!.planes[0]!]);
  });
  it('probes E-AC-3 as the eac3 demuxer and plans only the scoped eac3 commands',()=>{
    const stream=synthesizeEac3({seed:8,frames:10,acmod:2,lfeon:0,numblkscod:0});
    expect(probeAc3Buffer(stream)).toEqual({codec:'eac3',score:52});
    expect(probeAc3Buffer(stream.subarray(0,packetsOf(stream)[0]!.length*2))).toEqual({codec:'eac3',score:1});
    const plan=(argv:string[])=>planAc3Command(parseArgv(argv),'eac3');
    expect(plan(['-i','/a.eac3','-f','framemd5','/o.md5'])).toMatchObject({mode:'eac3',format:'framemd5',codec:'pcm_s16le'});
    expect(plan(['-f','eac3','-i','/a.eac3','-c','copy','/o.ec3'])).toMatchObject({format:'eac3',codec:'copy'});
    expect(plan(['-c:a','eac3','-i','/a.eac3','-c:a','pcm_f32le','/o.wav'])).toMatchObject({format:'wav',codec:'pcm_f32le'});
    for(const [argv,message] of [
      [['-i','/a.eac3','/o.eac3'],/eac3 encoder/],[['-i','/a.eac3','-c','copy','/o.ac3'],/ac3 muxer supports only codec ac3/],[['-f','ac3','-i','/a.eac3','-f','s16le','/o'],/does not match/],
      [['-c:a','ac3','-i','/a.eac3','-f','s16le','/o'],/ac3 decoder on an E-AC-3/],[['-i','/a.eac3','-c:a','pcm_f32le','-f','framemd5','/o'],/framemd5/],[['-i','/a.eac3','-f','mp3','/o'],/Unsupported AC-3 output format/],
    ] as const)expect(()=>plan([...argv]),argv.join(' ')).toThrow(message);
    expect(()=>planAc3Command(parseArgv(['-i','/a.ac3','-c','copy','/o.eac3']))).toThrow(/eac3 muxer supports only codec eac3/);
  });
  it('times parser-timed frames of any block count and refuses the untimed model outside 1536-sample frames',async()=>{
    const budget={maxBufferBytes:65536},signal=new AbortController().signal,all=(n:number)=>Array.from({length:n},(_,i)=>i);
    const blocks1=synthesizeEac3({seed:9,frames:30,acmod:2,lfeon:0,numblkscod:0});
    expect(await rawAc3PacketPts(handle(blocks1),budget,signal,48000,0,all(30),256)).toEqual(all(30).map(i=>BigInt(i)*480n));
    const blocks2=synthesizeEac3({seed:10,frames:30,acmod:1,lfeon:0,numblkscod:1,fscod:1});
    // floor(512 * 90000 / 44100) = 1044 ticks per packet from the parser duration.
    expect(await rawAc3PacketPts(handle(blocks2),budget,signal,44100,0,all(30),512)).toEqual(all(30).map(i=>BigInt(i)*1044n));
    const swap=(bytes:Uint8Array)=>{const out=Uint8Array.from(bytes);for(let i=0;i+1<out.length;i+=2){out[i]=bytes[i+1]!;out[i+1]=bytes[i]!;}return out;};
    expect(await rawAc3PacketPts(handle(swap(blocks2)),budget,signal,44100,0,[0,29],512)).toBeNull();
  });
});
