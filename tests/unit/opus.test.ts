import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {ResourceContext} from '@edge-ffmpeg/core';
import {demuxOgg} from '@edge-ffmpeg/containers';
import {OpusDecoder,OpusError,OpusHeaderError,newOpusPacket,opusPacketDuration,parseOpusExtradata,parseOpusPacket} from '@edge-ffmpeg/avcodec';
import {OpusRangeDecoder,ffSqrt} from '../../packages/avcodec/src/opus/rc.js';
import {celtCwrsi,pvqV} from '../../packages/avcodec/src/opus/pvq.js';
import {darwinExp2f,darwinSincosf} from '../../packages/avcodec/src/opus/libm.js';
import {celtWindow2,celtWindowPadded,opusFrameDuration} from '../../packages/avcodec/src/opus/tables.js';
import {decodePacketAudioFrames} from '../../packages/avformat/src/vorbis-frames.js';
import type {PacketAudioCodec,PacketAudioFrame,VorbisSourcePacket} from '../../packages/avformat/src/vorbis-frames.js';

const fixtures='tests/fixtures/opus';
const manifest=JSON.parse(readFileSync(`${fixtures}/manifest.json`,'utf8')) as {files:Record<string,{sha256:string}>};
const fixture=(name:string)=>{const bytes=new Uint8Array(readFileSync(`${fixtures}/${name}`));expect(createHash('sha256').update(bytes).digest('hex'),name).toBe(manifest.files[name]!.sha256);return bytes;};
let seed=0x7f4a7c15;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const randomInt=(n:number)=>Math.floor(random()*n);

/**
 * The range decoder restated from RFC 6716 section 4.1 (ec_dec_init, ec_decode, ec_dec_update, ec_dec_bit_logp,
 * ec_dec_uint, ec_dec_bits, ec_tell, ec_tell_frac) and libopus laplace.c, over a byte source that models the
 * reference's bit reader: the bytes after the frame are read until the bit index stops at size*8 + 8.
 */
class NaiveRangeDecoder {
 private rng=128;private val:number;private rem:number;private bitIndex=7;private nbitsTotal=9;
 private endWindow=0;private nendBits=0;private endOffset=0;
 constructor(private readonly buf:Uint8Array,private readonly start:number,private readonly size:number){
  const b0=this.buf[start]!;this.rem=b0;this.val=127-(b0>>1);this.normalize();
 }
 /** The next 8 bits of the byte stream at bit index 7 + 8m, with the reference's index clamp. */
 private nextByte():number{
  const i=this.bitIndex,at=this.start+(i>>3),word=(this.buf[at]!<<8)|this.buf[at+1]!;
  this.bitIndex=Math.min(this.size*8+8,i+8);
  return ((word<<(i&7))>>8)&0xff;
 }
 private normalize(){
  while(this.rng<=2**23){
   this.nbitsTotal+=8;this.rng=this.rng*256;
   // RFC: sym = (rem << 8 | next) >> 1; val = ((val << 8) + (255 & ~sym)) & 0x7FFFFFFF. The stream position is the
   // reference's bit reader shifted by one bit, which nextByte() yields directly.
   const byte=this.nextByte();
   this.val=((this.val*256)+(255&~byte))%2**31;
  }
 }
 private decode(ft:number):number{const s=Math.floor(this.rng/ft);return ft-Math.min(Math.floor(this.val/s)+1,ft);}
 private update(fl:number,fh:number,ft:number){const s=Math.floor(this.rng/ft);this.val-=s*(ft-fh);this.rng=fl>0?s*(fh-fl):this.rng-s*(ft-fh);this.normalize();}
 cdf(table:readonly number[]):number{
  const total=table[0]!,fs=this.decode(total);let k=0;while(table[k+1]!<=fs)k++;
  this.update(k?table[k]!:0,table[k+1]!,total);return k;
 }
 bitLogp(logp:number):number{const s=Math.floor(this.rng/2**logp),ret=this.val<s?1:0;if(!ret)this.val-=s;this.rng=ret?s:this.rng-s;this.normalize();return ret;}
 bits(n:number):number{
  while(this.nendBits<n&&this.endOffset<this.size){this.endOffset++;this.endWindow+=this.buf[this.start+this.size-this.endOffset]!*2**this.nendBits;this.nendBits+=8;}
  const value=this.endWindow%2**n;this.endWindow=Math.floor(this.endWindow/2**n);this.nendBits-=n;this.nbitsTotal+=n;return value;
 }
 uint(ft:number):number{
  const ilog=(x:number)=>x?32-Math.clz32(x):0;
  let ftb=ilog(ft-1);
  if(ftb>8){ftb-=8;const ft1=Math.floor((ft-1)/2**ftb)+1,s=this.decode(ft1);this.update(s,s+1,ft1);const t=s*2**ftb+this.bits(ftb);return Math.min(t,ft-1);}
  const s=this.decode(ft);this.update(s,s+1,ft);return s;
 }
 laplace(fs0:number,decay:number):number{
  let val=0,fl=0,fs=fs0;const fm=this.decode(32768);
  if(fm>=fs){
   val++;fl=fs;fs=Math.floor((32768-32-fs)*(16384-decay)/32768)+1;
   while(fs>1&&fm>=fl+2*fs){fs*=2;fl+=fs;fs=Math.floor((fs-2)*decay/32768)+1;val++;}
   if(fs<=1){const di=(fm-fl)>>1;val+=di;fl+=2*di;}
   if(fm<fl+fs)val=-val;else fl+=fs;
  }
  this.update(fl,Math.min(fl+fs,32768),32768);return val;
 }
 tell():number{return this.nbitsTotal-(32-Math.clz32(this.rng));}
}

describe('opus range decoder',()=>{
 it('matches the RFC 6716 restatement over random streams, symbol models and raw bits, with the overread of the next bytes',()=>{
  for(let trial=0;trial<300;trial++){
   const size=1+randomInt(60),buf=new Uint8Array(size+64+randomInt(8));
   for(let i=0;i<buf.length-64;i++)buf[i]=randomInt(256);
   const start=randomInt(Math.max(1,buf.length-64-size+1));
   const rc=new OpusRangeDecoder(),naive=new NaiveRangeDecoder(buf,start,size);
   rc.init(buf,start,size);rc.rawInit(start+size,size);
   for(let op=0;op<80;op++){
    const kind=randomInt(5);let a:number,b:number;
    if(kind===0){const n=2+randomInt(8),steps=Array.from({length:n},()=>1+randomInt(40));const table=[steps.reduce((x,y)=>x+y,0)];let acc=0;for(const s of steps){acc+=s;table.push(acc);}a=rc.decCdf(table);b=naive.cdf(table);}
    else if(kind===1){const logp=1+randomInt(15);a=rc.decLog(logp);b=naive.bitLogp(logp);}
    else if(kind===2){const ft=2+randomInt(random()<0.3?70000:300);a=rc.decUint(ft);b=naive.uint(ft);}
    else if(kind===3){const n=randomInt(12);a=rc.getRaw(n);b=naive.bits(n);}
    else{const fs=1+randomInt(127)<<7,decay=(1+randomInt(127))<<6;a=rc.decLaplace(fs,decay);b=naive.laplace(fs,decay);}
    expect(a,`trial ${trial} op ${op} kind ${kind}`).toBe(b);
    expect(rc.tell(),`trial ${trial} op ${op} tell`).toBe(naive.tell());
   }
  }
 });
 it('tells fractional bits like ec_tell_frac and computes ff_sqrt as the integer square root',()=>{
  const buf=new Uint8Array(80);for(let i=0;i<16;i++)buf[i]=randomInt(256);
  const rc=new OpusRangeDecoder();rc.init(buf,0,16);
  for(let op=0;op<40;op++){
   // ec_tell_frac of RFC 6716 4.1.5: nbits*8 - lg where lg refines log2(rng) to 1/8 bit.
   const nbits=rc.totalBits*8;let l=32-Math.clz32(rc.range),r=Math.floor(rc.range/2**(l-16));
   for(let i=0;i<3;i++){r=Math.floor(r*r/32768);const b=r>>16;l=2*l+b;r>>=b;}
   expect(rc.tellFrac()).toBe(nbits-l);
   rc.decLog(1+randomInt(8));
  }
  for(let a=0;a<70000;a+=1+randomInt(50))expect(ffSqrt(a)).toBe(Math.floor(Math.sqrt(a)));
 });
});

/** RFC 6716 section 3.2 packet framing, restated: frame sizes of codes 0-3 with padding and VBR lengths. The size
 * limit of 1275 bytes is checked where ff_opus_parse_packet checks it: the one frame of code 0, both of code 1, the
 * second of code 2 and the common size of CBR code 3 (not the coded VBR lengths). */
function naiveFrames(packet:Uint8Array):number[]|null{
 if(!packet.length)return null;
 const toc=packet[0]!,code=toc&3;let at=1;
 const length=():number=>{if(at>=packet.length)return -1;const b=packet[at++]!;if(b<252)return b;if(at>=packet.length)return -1;return b+4*packet[at++]!;};
 let frames:number[];
 if(code===0)frames=[packet.length-1];
 else if(code===1){if((packet.length-1)%2)return null;frames=[(packet.length-1)/2,(packet.length-1)/2];}
 else if(code===2){const first=length();if(first<0||first>packet.length-at)return null;frames=[first,packet.length-at-first];}
 else{
  if(packet.length<2)return null;
  const count=packet[at]!&0x3f,vbr=packet[at]!>>7,padFlag=(packet[at]!>>6)&1;at++;
  if(!count||count>48)return null;
  let padding=0;
  if(padFlag){for(;;){if(at>=packet.length)return null;const b=packet[at++]!;padding+=b===255?254:b;if(b<255)break;}}
  const data=()=>packet.length-at-padding;
  if(vbr){frames=[];for(let i=0;i<count-1;i++){const n=length();if(n<0)return null;frames.push(n);}const rest=data()-frames.reduce((x,y)=>x+y,0);if(rest<0)return null;frames.push(rest);}
  // As in the reference, a padding longer than the packet leaves a negative CBR frame size that passes.
  else{const total=data();if(total%count||Math.trunc(total/count)>1275)return null;frames=Array.from({length:count},()=>Math.trunc(total/count));}
 }
 if(code<2&&frames.some(size=>size>1275)||code===2&&frames[1]!>1275)return null;
 if(frames.length*opusFrameDuration[toc>>3]!>5760)return null;
 return frames;
}

describe('opus packet framing and OpusHead',()=>{
 it('parses codes 0 to 3 (padding, CBR and VBR) like the RFC 6716 restatement and rejects the invalid forms',()=>{
  const pkt=newOpusPacket();let valid=0,invalid=0;
  for(let trial=0;trial<4000;trial++){
   const code=randomInt(4),config=randomInt(32),frames=code===3?randomInt(50):0;
   const bytes:number[]=[(config<<3)|(randomInt(2)<<2)|code];
   if(code===2){const n=randomInt(600);bytes.push(...(n<252?[n]:[252+(n&3),(n-252-(n&3))>>2]));}
   if(code===3){const vbr=randomInt(2),pad=randomInt(2);bytes.push((vbr<<7)|(pad<<6)|frames);if(pad){let p=randomInt(600);while(p>=254){bytes.push(255);p-=254;}bytes.push(p);}if(vbr)for(let i=0;i<frames-1;i++){const n=randomInt(300);bytes.push(...(n<252?[n]:[252+(n&3),(n-252-(n&3))>>2]));}}
   const body=randomInt(random()<0.1?2000:700);for(let i=0;i<body;i++)bytes.push(randomInt(256));
   const packet=Uint8Array.from(bytes),expected=naiveFrames(packet),ok=parseOpusPacket(pkt,packet,0,packet.length,false);
   expect(ok,`trial ${trial}`).toBe(expected!==null);
   if(!ok){invalid++;expect(pkt.frameCount).toBe(0);continue;}
   valid++;
   expect(Array.from(pkt.frameSize.subarray(0,pkt.frameCount))).toEqual(expected);
   let offset=pkt.frameOffset[0]!;
   for(let i=0;i<pkt.frameCount;i++){expect(pkt.frameOffset[i]).toBe(offset);offset+=pkt.frameSize[i]!;}
   expect(pkt.frameDuration).toBe(opusFrameDuration[config]);
   expect(opusPacketDuration(packet)).toBe(pkt.frameCount*pkt.frameDuration);
   expect(pkt.mode).toBe(config<12?0:config<16?1:2);
  }
  expect(valid).toBeGreaterThan(1000);expect(invalid).toBeGreaterThan(500);
 });
 it('reads self-delimited sub-packets (RFC 6716 appendix B) and their lengths',()=>{
  const pkt=newOpusPacket(),frame=Uint8Array.from({length:300},(_,i)=>i&255);
  const delimited=Uint8Array.from([0x78,252,12,...frame.subarray(0,300),0x55,0x66]);
  expect(parseOpusPacket(pkt,delimited,0,delimited.length,true)).toBe(true);
  expect([pkt.frameCount,pkt.frameSize[0],pkt.frameOffset[0],pkt.packetSize]).toEqual([1,300,3,303]);
  expect(parseOpusPacket(pkt,delimited,0,10,true)).toBe(false);
 });
 it('parses OpusHead mapping families 0 and 1 with copied and silent channels and refuses families 2 and 255',()=>{
  const head=(channels:number,family:number,extra:number[]=[],gain=0)=>Uint8Array.from([...new TextEncoder().encode('OpusHead'),1,channels,0x38,1,0x80,0xbb,0,0,gain&255,(gain>>8)&255,family,...extra]);
  const stereo=parseOpusExtradata(head(2,0),2);
  expect([stereo.channels,stereo.streams,stereo.stereoStreams,stereo.preSkip]).toEqual([2,1,1,312]);
  const quad=parseOpusExtradata(head(4,1,[2,1,0,1,255,0],-1536),4);
  expect(quad.gainI).toBe(-1536);
  expect(quad.channelMaps.map(m=>[m.streamIdx,m.channelIdx,m.copy,m.copyIdx,m.silence])).toEqual([[0,0,false,0,false],[0,1,false,0,false],[0,0,false,0,true],[0,0,true,0,false]]);
  // Family 1 reads the table in the Vorbis channel order: output channel i takes entry ff_vorbis_channel_layout_offsets[5][i]
  // (0, 2, 1, 5, 3, 4); entries 0-3 are the two coupled streams, 4 and 5 the mono streams 2 and 3.
  const s51=parseOpusExtradata(head(6,1,[4,2,0,4,1,2,3,5]),6);
  expect(s51.channelMaps.map(m=>[m.streamIdx,m.channelIdx])).toEqual([[0,0],[0,1],[2,0],[3,0],[1,0],[1,1]]);
  expect(parseOpusExtradata(null,1).channels).toBe(1);
  for(const [data,code,message] of [
   [head(2,0).subarray(0,18),'invalid-data',/Invalid extradata size: 18/],
   [head(3,0),'invalid-data',/Channel mapping 0 is only specified for up to 2 channels/],
   [head(0,0),'invalid-data',/Zero channel count/],
   [head(9,1,[9,0,0,1,2,3,4,5,6,7,8]),'invalid-data',/up to 8 channels/],
   [head(2,1,[1,1,0,2]),'invalid-data',/Invalid channel map for output channel 1: 2/],
   [head(2,1,[1,2,0,1]),'invalid-data',/Invalid stream\/stereo stream count: 1\/2/],
   [head(4,2,[2,2,0,1,2,3]),'unsupported',/family 2 \(ambisonics\) is not implemented/],
   [head(5,2,[3,2,0,1,2,3,4]),'invalid-data',/Channel mapping 2 is only specified/],
   [head(2,255,[1,1,0,1]),'unsupported',/family 255/],
   [head(2,3,[1,1,0,1]),'patch-welcome',/Mapping type 3/],
  ] as const){
   let thrown:unknown;try{parseOpusExtradata(data,2);}catch(error){thrown=error;}
   expect(thrown).toBeInstanceOf(OpusHeaderError);expect((thrown as OpusHeaderError).code).toBe(code);expect((thrown as Error).message).toMatch(message);
  }
  expect(()=>new OpusDecoder(head(4,1,[1,1,0,1,255,0]),4)).toThrow(/silent channel 2 after channel 0/);
 });
});

describe('CELT PVQ codewords',()=>{
 /** V(N, K) of RFC 6716 4.3.4.2: the number of integer N-vectors with K unit pulses. */
 const memo=new Map<string,bigint>();
 const V=(n:number,k:number):bigint=>{if(!n)return k?0n:1n;if(!k)return 1n;const key=`${n}/${k}`;let v=memo.get(key);if(v===undefined){v=V(n-1,k)+V(n,k-1)+V(n-1,k-1);memo.set(key,v);}return v;};
 /** The decoding procedure of RFC 6716 4.3.4.2, restated with the recursive V. */
 function naiveDecode(n:number,K:number,index:bigint):number[]{
  let i=index,k=K;const x:number[]=[];
  for(let j=0;j<n;j++){
   let p=(V(n-j-1,k)+V(n-j,k))/2n,sign=1;
   if(i>=p){sign=-1;i-=p;}
   const k0=k;p-=V(n-j-1,k);
   while(p>i){k--;p-=V(n-j-1,k);}
   x.push(sign*(k0-k));i-=p;
  }
  return x;
 }
 it('enumerates every index of small codebooks like the RFC restatement, with the squared norm',()=>{
  const y=new Int32Array(64);let checked=0;
  for(const [n,k] of [[2,1],[2,5],[3,3],[4,2],[5,4],[7,3],[8,2],[3,12],[16,1],[10,5]] as const){
   const count=V(n,k);expect(BigInt(pvqV(n,k))).toBe(count);
   const step=count>4000n?count/4000n:1n;
   for(let index=0n;index<count;index+=step){
    const norm=celtCwrsi(n,k,Number(index),y),expected=naiveDecode(n,k,index);
    expect(Array.from(y.subarray(0,n)),`${n},${k},${index}`).toEqual(expected);
    expect(norm).toBe(expected.reduce((sum,v)=>sum+v*v,0));checked++;
   }
  }
  expect(checked).toBeGreaterThan(5000);
 });
});

describe('reference-host libm and tables',()=>{
 it('gives exact powers of two and stays within one ulp of 2^x; sincosf within one ulp of sin/cos with odd symmetry',()=>{
  const ulp=(x:number)=>{const v=new DataView(new ArrayBuffer(4));v.setFloat32(0,Math.abs(x));const next=v.getUint32(0)+1;v.setUint32(0,next);return v.getFloat32(0)-Math.abs(x);};
  for(let k=-149;k<=127;k++)expect(darwinExp2f(k)).toBe(2**k);
  expect(darwinExp2f(128)).toBe(Infinity);expect(darwinExp2f(-300)).toBe(0);expect(darwinExp2f(Number.NaN)).toBeNaN();
  for(let i=0;i<20000;i++){const x=Math.fround((random()*2-1)*60),r=darwinExp2f(x),exact=2**x;expect(Math.abs(r-exact)).toBeLessThanOrEqual(ulp(Math.fround(exact)));}
  for(let i=0;i<20000;i++){
   const x=Math.fround(2**-12+random()*100),[s,c]=darwinSincosf(x),[ns,nc]=darwinSincosf(-x);
   expect(Math.abs(s-Math.sin(x))).toBeLessThanOrEqual(ulp(Math.fround(Math.sin(x)))+2**-149);
   expect(Math.abs(c-Math.cos(x))).toBeLessThanOrEqual(ulp(Math.fround(Math.cos(x)))+2**-149);
   expect(ns).toBe(-s);expect(nc).toBe(c);
  }
  expect(()=>darwinSincosf(0)).toThrow(RangeError);expect(()=>darwinSincosf(120)).toThrow(RangeError);
 });
 it('holds the CELT window (power complementary, ff_celt_window2 its square to table precision)',()=>{
  const window=celtWindowPadded.subarray(8);
  for(let i=0;i<120;i++){
   expect(Math.abs(window[i]!**2+window[119-i]!**2-1)).toBeLessThan(2e-6);
   expect(Math.abs(celtWindow2[i]!-window[i]!**2)).toBeLessThan(2e-6);
  }
  expect(Array.from(celtWindowPadded.subarray(0,8))).toEqual(new Array(8).fill(0));
 });
});

describe('opus decoder API and the decode.c drain rules',()=>{
 it('decodes a fixture packet by packet, drains the SILK delay once and rejects malformed packets',()=>{
  const file=demuxOgg(fixture('t-drain.ogg'),{}),stream=file.streams[0]!,packets=file.packets.filter(p=>p.stream===stream.index);
  const decoder=new OpusDecoder(stream.extradata!,1);
  expect(decoder.decode(null)).toBeNull();
  let total=0;
  for(const packet of packets){const frame=decoder.decode(packet.data);if(frame){total+=frame.samples;expect(frame.planes.length).toBe(1);}}
  const drained=decoder.decode(null);
  expect(drained).not.toBeNull();expect(decoder.decode(null)).toBeNull();
  const coded=packets.reduce((sum,p)=>sum+opusPacketDuration(p.data),0);
  expect(total+drained!.samples).toBe(coded);
  expect(()=>decoder.decode(new Uint8Array(0))).toThrow(OpusError);
  expect(()=>decoder.decode(Uint8Array.of(0x03,0x00))).toThrow(/Error parsing the packet header/);
  decoder.flush();expect(decoder.decode(null)).toBeNull();
 });
 it('computes the OpusHead output gain as exp2(log2(10) * gain / 5120) rounded to float',()=>{
  const head=Uint8Array.from([...new TextEncoder().encode('OpusHead'),1,2,0,0,0x80,0xbb,0,0,0x00,0x06,0]);
  const decoder=new OpusDecoder(head,2) as unknown as {gain:number};
  expect(decoder.gain).toBe(Math.fround(10**(6/20)));
 });
 it('gives drain frames the last packet properties: its pts and its discard padding apply again',async()=>{
  const frames:PacketAudioFrame[]=[{planes:[new Float32Array(960)],samples:960},{planes:[new Float32Array(960)],samples:960}];
  const drains:PacketAudioFrame[]=[{planes:[new Float32Array(24)],samples:24}];
  const codec:PacketAudioCodec={label:'Fake',open:()=>({sampleRate:48000,channels:1,channelMask:4n,maxFrameSamples:1024,decode:()=>frames.shift()??null,drain:()=>drains.shift()??null}),openError:()=>null,isPacketError:()=>false,translate:error=>error};
  const run=async(discard:number)=>{
   frames.splice(0,frames.length,{planes:[new Float32Array(960)],samples:960},{planes:[new Float32Array(960)],samples:960});drains.splice(0,drains.length,{planes:[new Float32Array(24)],samples:24});
   const list:VorbisSourcePacket[]=[{data:Uint8Array.of(1),pts:0n},{data:Uint8Array.of(2),pts:960n,skipSamples:0,discardPadding:discard}];
   const source=decodePacketAudioFrames({label:'t',extradata:new Uint8Array(1),timeBase:{num:1n,den:48000n},signature:'t',packets:async function*(){yield*list;}},{s16:false,format:'framecrc',decoderTimestamps:true,refuseGaps:false},{resources:new ResourceContext({maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:16,maxCpuTimeMs:60000},new AbortController().signal),signal:new AbortController().signal,maxFrameBytes:1<<20},codec);
   const out:[number,bigint][]=[];
   for(;;){const next=await source.next();if(next.done)break;out.push([next.value.samples,next.value.pts!.value]);}
   return out;
  };
  // Padding larger than the drained frame is not applied to it (discard_padding <= nb_samples).
  expect(await run(100)).toEqual([[960,0n],[860,960n],[24,960n]]);
  // Padding equal to it discards the drained frame entirely.
  expect(await run(24)).toEqual([[960,0n],[936,960n]]);
 });
});
