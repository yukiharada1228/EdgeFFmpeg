import {describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,existsSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {AacDecoder,AacError} from '@edge-ffmpeg/avcodec';
import {convertFloatPlanarToS16} from '@edge-ffmpeg/swresample';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
import {InverseMdct,scalarproductFloat,vectorFmulWindow,butterfliesFloat,vectorFmulScalar} from '../../packages/avcodec/src/aac/dsp.js';
import {cbrtTab,kbdLong1024,kbdShort128,pow2sfTab,sine1024,sine128,besselI0} from '../../packages/avcodec/src/aac/windows.js';
import {spectralBits,spectralCodes,scalefactorBits,scalefactorCode,codebookVectorIdx,swbOffset1024,swbOffset128,numSwb1024,numSwb128} from '../../packages/avcodec/src/aac/tables.js';
import {adtsProbeScore} from '../../packages/avformat/src/aac-decode.js';

const fixtures='tests/fixtures/aac';
const manifest=JSON.parse(readFileSync(`${fixtures}/manifest.json`,'utf8')) as {files:Record<string,{bytes:number;sha256:string}>};
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
let seed=0x6c8e9cf5;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const randomFloat=(scale:number)=>Math.fround((random()*2-1)*scale);
/** Independent binary32 FMA: the exact BigInt path of swresample's fusedMultiplyAdd. */
const fmaRef=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24);
const bitsOf=(value:number)=>new Uint32Array(Float32Array.of(value).buffer)[0]!;
const ulps=(a:number,b:number)=>Math.abs(bitsOf(a)-bitsOf(b));

/** MSB-first bit writer for crafted raw_data_block payloads. */
class Writer {
 private readonly bits:number[]=[];
 put(n:number,value:number){for(let i=n-1;i>=0;i--)this.bits.push(Math.floor(value/2**i)&1);return this;}
 align(){while(this.bits.length%8)this.bits.push(0);return this;}
 bytes(){this.align();const out=new Uint8Array(this.bits.length/8);for(let i=0;i<this.bits.length;i++)out[i>>3]!|=this.bits[i]!<<(7-(i&7));return out;}
}
/** An individual_channel_stream with no coded bands: global_gain, ics_info (long, sine, max_sfb 0), no tools. */
const silentIcs=(w:Writer,commonWindow=false)=>{w.put(8,100);if(!commonWindow)w.put(1,0).put(2,0).put(1,0).put(6,0).put(1,0);w.put(1,0).put(1,0).put(1,0);};
const element=(w:Writer,type:number,id:number)=>w.put(3,type).put(4,id);
const end=(w:Writer)=>w.put(3,7);

describe('aac tables and arithmetic primitives',()=>{
 it('keeps complete prefix codebooks whose symbol tables match the codebook vector layout',()=>{
  let codes=0;
  for(let book=0;book<11;book++){
   const lengths=spectralBits[book]!,values=spectralCodes[book]!;let kraft=0;
   expect(values.length,`book ${book+1}`).toBe(lengths.length);expect(codebookVectorIdx[book]!.length).toBe(lengths.length);
   const seen=new Set<string>();
   for(let i=0;i<values.length;i++){kraft+=2**-lengths[i]!;expect(values[i]!<2**lengths[i]!).toBe(true);const key=`${lengths[i]}:${values[i]}`;expect(seen.has(key)).toBe(false);seen.add(key);codes++;}
   expect(kraft,`book ${book+1} Kraft sum`).toBe(1);
  }
  let kraft=0;for(let i=0;i<scalefactorCode.length;i++){kraft+=2**-scalefactorBits[i]!;codes++;}
  expect(kraft).toBe(1);expect(codes).toBe(81*6+64*2+169*2+289+121);
  // Scalefactor band tables end at the frame length and fit the band counts.
  for(let si=0;si<13;si++){expect(swbOffset1024[si]![numSwb1024[si]!]).toBe(1024);expect(swbOffset128[si]![numSwb128[si]!]).toBe(128);}
 });
 it('computes pow2sf, n^(4/3), KBD and sine tables within one ulp of their definitions',()=>{
  let checked=0;
  for(let i=0;i<428;i++){expect(ulps(pow2sfTab[i]!,Math.fround(2**((i-200)/4)))).toBeLessThanOrEqual(1);checked++;}
  const view=new Float32Array(cbrtTab.buffer);
  for(let n=0;n<8192;n++){expect(ulps(view[n]!,Math.fround(n**(4/3)))).toBeLessThanOrEqual(1);checked++;}
  for(const [window,n] of [[sine1024,1024],[sine128,128]] as const)for(let i=0;i<n;i++){expect(ulps(window[i]!,Math.fround(Math.sin((i+0.5)*Math.PI/(2*n))))).toBeLessThanOrEqual(1);checked++;}
  // The tables are the rising halves of the 2N windows: Princen-Bradley w[n]^2 + w[N-1-n]^2 = 1 (float rounding only).
  for(const window of [kbdLong1024,kbdShort128]){const n=window.length;for(let i=0;i<n/2;i++){expect(Math.abs(window[i]!**2+window[n-1-i]!**2-1)).toBeLessThan(4e-7);expect(window[i]!).toBeLessThan(window[i+1]!);checked++;}}
  // av_bessel_i0 against its power series.
  for(const x of [0.5,3,9.5,15,15.5,18.8]){let term=1,sum=1;for(let k=1;k<200;k++){term*=(x/2)**2/(k*k);sum+=term;}expect(Math.abs(besselI0(x)/sum-1)).toBeLessThan(1e-14);checked++;}
  expect(checked).toBe(428+8192+1152+576+6);
 });
 it('restates the NEON vector_fmul_window, scalarproduct, butterflies and scalar multiply',()=>{
  let compared=0;
  for(const len of [64,512]){
   for(let n=0;n<8;n++){
    const s0=Float32Array.from({length:len},()=>randomFloat(2)),s1=Float32Array.from({length:len},()=>randomFloat(2)),win=Float32Array.from({length:2*len},()=>randomFloat(1));
    const out=new Float32Array(2*len);vectorFmulWindow(out,0,s0,0,s1,0,win,len);
    for(let i=0;i<len;i++){
     const j=2*len-1-i;
     expect(out[i]).toBe(Math.fround(fmaRef(-s1[len-1-i]!,win[i]!,Math.fround(s0[i]!*win[j]!))));
     expect(out[j]).toBe(Math.fround(fmaRef(s1[len-1-i]!,win[j]!,Math.fround(s0[i]!*win[i]!))));compared+=2;
    }
   }
  }
  for(const len of [4,8,12,16,20,32,44,64,100,128]){
   const a=Float32Array.from({length:len},()=>randomFloat(1e6)),b=Float32Array.from({length:len},()=>randomFloat(1e6));
   // Four 4-lane accumulators over 16-value blocks, the tail in the first, lane sums (a0+a1)+(a2+a3), pairwise reduction.
   const acc=[[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]];let at=0;
   for(;at+16<=len;at+=16)for(let r=0;r<4;r++)for(let l=0;l<4;l++)acc[r]![l]=Math.fround(fmaRef(a[at+4*r+l]!,b[at+4*r+l]!,acc[r]![l]!));
   for(;at<len;at+=4)for(let l=0;l<4;l++)acc[0]![l]=Math.fround(fmaRef(a[at+l]!,b[at+l]!,acc[0]![l]!));
   const lane=[0,1,2,3].map(l=>Math.fround(Math.fround(acc[0]![l]!+acc[1]![l]!)+Math.fround(acc[2]![l]!+acc[3]![l]!)));
   expect(scalarproductFloat(a,0,b,0,len)).toBe(Math.fround(Math.fround(lane[0]!+lane[1]!)+Math.fround(lane[2]!+lane[3]!)));compared++;
  }
  const x=Float32Array.from({length:32},()=>randomFloat(9)),y=Float32Array.from({length:32},()=>randomFloat(9)),x0=x.slice(),y0=y.slice();
  butterfliesFloat(x,0,y,0,32);
  for(let i=0;i<32;i++){expect(x[i]).toBe(Math.fround(x0[i]!+y0[i]!));expect(y[i]).toBe(Math.fround(x0[i]!-y0[i]!));compared+=2;}
  const scaled=new Float32Array(32);vectorFmulScalar(scaled,0,x0,0,Math.fround(-0.37),32);
  for(let i=0;i<32;i++){expect(scaled[i]).toBe(Math.fround(x0[i]!*Math.fround(-0.37)));compared++;}
  expect(compared).toBe(2*8*(64+512)+10+64+32);
 });
 it('computes an inverse MDCT equal to the direct half-length IMDCT sum within float accuracy',()=>{
  for(const len of [128,1024]){
   const mdct=new InverseMdct(len,(1/len)/32768),input=Float32Array.from({length:len},()=>randomFloat(30000)),out=new Float32Array(len);
   mdct.run(out,0,input,0);
   // av_tx inverse MDCT: output i is -scale times y(N/2 + i) of the 2N-point IMDCT y(n) = sum X[k] cos(pi/N (n + 1/2 + N/2)(k + 1/2)).
   const n=2*len,scale=(1/len)/32768;let maxError=0,maxValue=0;
   for(let i=0;i<len;i++){
    const t=i+len/2;let sum=0;
    for(let k=0;k<len;k++)sum+=input[k]!*Math.cos(2*Math.PI/n*(t+0.5+len/2)*(k+0.5));
    maxError=Math.max(maxError,Math.abs(-sum*scale-out[i]!));maxValue=Math.max(maxValue,Math.abs(sum*scale));
   }
   expect(maxError/maxValue,`imdct ${len}`).toBeLessThan(1e-5);
  }
 });
 it('floors every channel of the NEON planar float to s16 conversion beyond stereo',()=>{
  for(const channels of [3,4,5,6,8])for(const n of [15,16,17,1024]){
   const planes=Array.from({length:channels},()=>Float32Array.from({length:n},()=>randomFloat(1.1)));
   const out=convertFloatPlanarToS16(planes,n,'aarch64'),simd=n-n%16;
   for(let i=0;i<n;i++)for(let c=0;c<channels;c++){
    const x=planes[c]![i]!;let expected:number;
    if(i<simd){let q=BigInt(Math.trunc(x*2**31));if(q>2147483647n)q=2147483647n;if(q< -2147483648n)q=-2147483648n;expected=Number(q>>16n);}
    else{const v=x*32768,low=Math.floor(v),f=v-low;expected=Math.max(-32768,Math.min(32767,f<0.5?low:f>0.5?low+1:low%2===0?low:low+1));}
    expect(out[i*channels+c]).toBe(expected);
   }
  }
 });
});

describe('aac decoder on crafted raw data blocks',()=>{
 it('decodes silent SCE, CPE and LFE elements in the default channel configurations and orders the planes natively',()=>{
  const cases:[number,number[][],bigint][]=[
   [1,[[0,0]],0x4n],[2,[[1,0]],0x3n],[3,[[0,0],[1,0]],0x7n],[4,[[0,0],[1,0],[0,1]],0x107n],[5,[[0,0],[1,0],[1,1]],0x37n],[6,[[0,0],[1,0],[1,1],[3,0]],0x3fn],
   [7,[[0,0],[1,0],[1,1],[1,2],[3,0]],0x63fn],[11,[[0,0],[1,0],[1,1],[0,1],[3,0]],0x13fn],[12,[[0,0],[1,0],[1,1],[1,2],[3,0]],0x63fn]];
  for(const [config,elements,mask] of cases){
   // AudioSpecificConfig: AAC-LC, 44.1 kHz, the channel configuration, with a no-SBR sync extension.
   const asc=new Writer().put(5,2).put(4,4).put(4,config).put(3,0).put(11,0x2b7).put(5,5).put(1,0).bytes();
   const decoder=new AacDecoder({extradata:asc,sampleRate:44100,channels:0}),w=new Writer();
   for(const [type,id] of elements){element(w,type!,id!);if(type===1){w.put(1,0);silentIcs(w);silentIcs(w);}else silentIcs(w);}
   end(w);
   const frame=decoder.decode(w.bytes())!;
   expect(frame.channelMask,`config ${config}`).toBe(mask);expect(frame.samples).toBe(1024);expect(frame.sampleRate).toBe(44100);
   let bits=0;for(let m=mask;m;m&=m-1n)bits++;
   expect(frame.planes.length).toBe(bits);
   for(const plane of frame.planes)expect(plane.every(value=>value===0)).toBe(true);
  }
 });
 it('remaps a mono configuration carrying a CPE to stereo and refuses implicit SBR in the first frame',()=>{
  const decoder=new AacDecoder({extradata:Uint8Array.of(0x12,0x08),sampleRate:44100,channels:1}),w=new Writer();
  element(w,1,0);w.put(1,0);silentIcs(w);silentIcs(w);end(w);
  const frame=decoder.decode(w.bytes())!;expect(frame.channels).toBe(2);expect(frame.channelMask).toBe(3n);
  // sbr -1 (no sync extension): an EXT_SBR_DATA fill payload in the first frame would switch Native to HE-AAC.
  const sbr=new AacDecoder({extradata:Uint8Array.of(0x12,0x08),sampleRate:44100,channels:1}),s=new Writer();
  element(s,0,0);silentIcs(s);element(s,6,2);s.put(4,13).put(12,0);end(s);
  expect(()=>sbr.decode(s.bytes())).toThrow(/HE-AAC/);
  // sbr 0 (sync extension without SBR): the payload is skipped like Native ("signaled to be not-present").
  const plain=new AacDecoder({extradata:Uint8Array.of(0x12,0x08,0x56,0xe5,0x00),sampleRate:44100,channels:1});
  expect(plain.decode(s.bytes())!.samples).toBe(1024);
  expect(plain.diagnostics).toContain('SBR signaled to be not-present but was found in the bitstream.');
 });
 it('refuses the unported object types, frame lengths, SBR/PS signalling and coupling elements explicitly',()=>{
  const refuse=(extradata:Uint8Array,pattern:RegExp)=>{try{new AacDecoder({extradata,sampleRate:44100,channels:2});}catch(error){expect(error).toBeInstanceOf(AacError);expect((error as AacError).code).toBe('unsupported');expect(String(error)).toMatch(pattern);return;}throw new Error('accepted '+Array.from(extradata).join(','));};
  refuse(Uint8Array.of(0x0a,0x10),/object type 1/);
  refuse(Uint8Array.of(0x22,0x10),/object type 4/);
  refuse(Uint8Array.of(0x12,0x14),/960-sample/);
  refuse(new Writer().put(5,5).put(4,4).put(4,2).put(4,1).put(5,2).put(4,0).bytes(),/SBR/);
  refuse(new Writer().put(5,29).put(4,4).put(4,1).put(4,1).put(5,2).put(4,0).bytes(),/SBR|parametric/);
  refuse(new Writer().put(5,2).put(4,4).put(4,13).put(3,0).bytes(),/configuration 13/);
  const decoder=new AacDecoder({extradata:Uint8Array.of(0x12,0x10),sampleRate:44100,channels:2}),w=new Writer();
  element(w,2,0);end(w);
  expect(()=>decoder.decode(w.bytes())).toThrow(/coupling/);
  // Prediction is invalid in AAC-LC and fails the packet (AVERROR_INVALIDDATA).
  const bad=new AacDecoder({extradata:Uint8Array.of(0x12,0x08),sampleRate:44100,channels:1}),b=new Writer();
  element(b,0,0);b.put(8,100).put(1,0).put(2,0).put(1,0).put(6,0).put(1,1);end(b);
  try{bad.decode(b.bytes());throw new Error('accepted prediction');}catch(error){expect((error as AacError).code).toBe('invalid-data');}
 });
 it('parses ADTS headers in the packet, follows the LCG of the noise substitution and scores ADTS probes',()=>{
  // One ADTS frame (no CRC) around a silent SCE.
  const body=new Writer();element(body,0,0);silentIcs(body);end(body);const payload=body.bytes(),size=payload.length+7;
  const header=new Writer().put(12,0xfff).put(1,0).put(2,0).put(1,1).put(2,1).put(4,4).put(1,0).put(3,1).put(4,0).put(13,size).put(11,0x7ff).put(2,0).bytes();
  const frame=Uint8Array.from([...header,...payload]);
  const decoder=new AacDecoder({extradata:null,sampleRate:44100,channels:1});
  expect(decoder.decode(frame)!.channelMask).toBe(4n);
  const stream=Uint8Array.from([...frame,...frame,...frame,...frame]);
  expect(adtsProbeScore(stream)).toBe(51);expect(adtsProbeScore(stream.subarray(0,2*size))).toBeLessThan(51);expect(adtsProbeScore(Uint8Array.of(1,2,3,4,5,6,7,8,9))).toBe(0);
  // lcg_random: previous * 1664525 + 1013904223 as a signed 32-bit value.
  let state=0x1f2e3d4c,exact=0x1f2e3d4cn;
  for(let i=0;i<1000;i++){state=(Math.imul(state,1664525)+1013904223)|0;exact=(exact*1664525n+1013904223n)&0xffffffffn;expect(state).toBe(Number(BigInt.asIntN(32,exact)));}
 });
});

describe('aac CLI refusals before any output',()=>{
 it('refuses unported requests and leaves no output file',async()=>{
  for(const [name,entry] of Object.entries(manifest.files)){
   const bytes=new Uint8Array(readFileSync(`${fixtures}/${name}`));
   expect(bytes.length,name).toBe(entry.bytes);expect(sha(bytes),name).toBe(entry.sha256);
  }
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-refusal-'));
  try{
   for(const name of ['s44-stereo-click-96.m4a','s44-stereo-sbr-signalled.m4a','s48-stereo-96-mkv.mkv','s44-stereo-128-adts.aac'])copyFileSync(`${fixtures}/${name}`,join(directory,name));
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000}});
   const cases:[string[],RegExp][]=[
    [['-i','/s44-stereo-sbr-signalled.m4a','/out.wav'],/HE-AAC/],
    [['-c:a','aac_fixed','-i','/s44-stereo-click-96.m4a','/out.wav'],/aac_fixed/],
    [['-cpuflags','0','-i','/s44-stereo-click-96.m4a','/out.wav'],/cpuflags/],
    [['-i','/s44-stereo-click-96.m4a','-af','volume=0.5','/out.wav'],/filters/],
    [['-ss','0.1','-i','/s44-stereo-click-96.m4a','/out.wav'],/time selection/],
    [['-i','/s44-stereo-click-96.m4a','-ar','22050','/out.wav'],/sample-rate/],
    [['-i','/s48-stereo-96-mkv.mkv','-t','0.2','/out.wav'],/time selection/],
    [['-i','/s44-stereo-128-adts.aac','-ac','1','/out.wav'],/channel/],
    [['-i','/s44-stereo-128-adts.aac','-dual_mono_mode','main','/out.wav'],/./],
   ];
   for(const [args,message] of cases){
    const result=await frontend.exec(['-y',...args]);
    expect(result.exitCode,args.join(' ')).not.toBe(0);
    expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);
    expect(existsSync(join(directory,'out.wav')),args.join(' ')).toBe(false);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },60000);
});
