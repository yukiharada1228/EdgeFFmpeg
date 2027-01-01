import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {ExecutionError,ResourceContext} from '@edge-ffmpeg/core';
import {demuxOgg,openMatroskaFile} from '@edge-ffmpeg/containers';
import {VorbisDecoder,VorbisError,splitVorbisHeaders} from '@edge-ffmpeg/avcodec';
import {LeBitReader,getVlc,initVlc} from '../../packages/avcodec/src/vorbis/bits.js';
import {lengthsToCodes,nthRoot} from '../../packages/avcodec/src/vorbis/decoder.js';
import {inverseCoupling,vectorFmul} from '../../packages/avcodec/src/vorbis/dsp.js';
import {fastDivInverse,floor1InverseDbTable,vorbisWindows} from '../../packages/avcodec/src/vorbis/tables.js';
import {AudioFrameClock,decodeVorbisAudioFrames,rescaleDelta} from '../../packages/avformat/src/vorbis-frames.js';
import type {VorbisSourcePacket} from '../../packages/avformat/src/vorbis-frames.js';

const fixtures='tests/fixtures/vorbis';
const manifest=JSON.parse(readFileSync(`${fixtures}/manifest.json`,'utf8')) as {files:Record<string,{bytes:number;sha256:string;channels:number;sampleRate:number}>};
const fixture=(name:string)=>{const bytes=new Uint8Array(readFileSync(`${fixtures}/${name}`));expect(createHash('sha256').update(bytes).digest('hex'),name).toBe(manifest.files[name]!.sha256);return bytes;};
const oggStream=(name:string)=>{const file=demuxOgg(fixture(name),{});const stream=file.streams.find(entry=>entry.codec==='vorbis')!;return {extradata:stream.extradata!,packets:file.packets.filter(packet=>packet.stream===stream.index)};};
let seed=0x9e3779b9;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const randomInt=(n:number)=>Math.floor(random()*n);

/** The naive bit model: bit i of the backing (LSB first per byte), zero past it; the index stops at size*8 + 8. */
class NaiveBits {
 index=0;constructor(private readonly data:Uint8Array,private readonly size:number){}
 private at(i:number){return i<this.data.length*8?(this.data[Math.floor(i/8)]!>>(i%8))&1:0;}
 read(n:number){let value=0;for(let k=0;k<n;k++)value+=this.at(this.index+k)*2**k;this.index=Math.min(this.size*8+8,this.index+n);return value;}
 one(){const value=this.at(this.index);if(this.index<this.size*8+8)this.index++;return value;}
}
/**
 * Vorbis I codeword assignment restated from the specification (section 3.2.1): each used entry in order takes the
 * lexicographically first unused node of its length, as MSB-first bit strings; the first string bit is read first.
 */
function naiveCodewords(lengths:readonly number[]):(string|null)[]{
 const taken:string[]=[];
 const free=(prefix:string,length:number):string|null=>{
  if(taken.some(code=>prefix.startsWith(code)))return null;
  if(prefix.length===length)return taken.some(code=>code.startsWith(prefix))?null:prefix;
  return free(prefix+'0',length)??free(prefix+'1',length);
 };
 return lengths.map(length=>{if(!length)return null;const code=free('',length);if(code===null)throw new Error('overspecified');taken.push(code);return code;});
}
/** A random complete code: split leaves of a binary tree until `count` leaves, lengths bounded by `maxDepth`. */
function randomCompleteLengths(count:number,maxDepth:number):number[]{
 const leaves=[0];
 while(leaves.length<count){const candidates=leaves.map((depth,i)=>[depth,i] as const).filter(([depth])=>depth<maxDepth);const [depth,i]=candidates[randomInt(candidates.length)]!;leaves.splice(i,1,depth+1,depth+1);}
 for(let i=leaves.length-1;i>0;i--){const j=randomInt(i+1);[leaves[i],leaves[j]]=[leaves[j]!,leaves[i]!];}
 return leaves;
}

describe('vorbis bit reader and codebooks',()=>{
 it('reads little-endian bits with the checked reader clamp like a naive bit model',()=>{
  let operations=0;
  for(let round=0;round<200;round++){
   const size=1+randomInt(12),backing=Uint8Array.from({length:size+randomInt(4)},()=>randomInt(256));
   const reader=new LeBitReader(backing,size),naive=new NaiveBits(backing,size);
   for(let step=0;step<40;step++){
    const kind=randomInt(4);
    if(kind===0){const n=randomInt(26);expect(reader.bits(n)).toBe(naive.read(n));}
    else if(kind===1)expect(reader.bit1()).toBe(naive.one());
    else if(kind===2){const n=1+randomInt(32);expect(reader.bitsLong(n)).toBe(n<=25?naive.read(n):naive.read(16)+naive.read(n-16)*65536);}
    else{const n=randomInt(20);reader.skip(n);naive.read(n);}
    expect(reader.index).toBe(naive.index);expect(reader.left).toBe(size*8-naive.index);operations++;
   }
  }
  expect(operations).toBe(8000);
 });
 it('assigns ff_vorbis_len2vlc codewords and decodes get_vlc2 tables like the specification tree walk',()=>{
  let decoded=0;
  for(let round=0;round<60;round++){
   const count=2+randomInt(round<50?300:40),maxDepth=round<50?Math.min(32,9+randomInt(10)):32,lengths=randomCompleteLengths(count,maxDepth);
   const sparse=round%3===0?lengths.flatMap(length=>random()<0.3?[0,length]:[length]):lengths;
   const bits=Uint8Array.from(sparse),codes=new Uint32Array(bits.length);
   expect(lengthsToCodes(bits,codes,bits.length),`round ${round}`).toBe(true);
   const words=naiveCodewords(sparse);
   // The reference stores the first bit in the least significant position.
   sparse.forEach((length,i)=>{if(length)expect(codes[i],`entry ${i}`).toBe(parseInt([...words[i]!].reverse().join(''),2));});
   const maxLength=Math.max(...sparse),nbBits=maxLength>24?11:8,vlc=initVlc(nbBits,bits,codes,bits.length);
   // A bit stream of random codewords, then the same walk over it.
   const chosen=Array.from({length:50},()=>{let i;do{i=randomInt(sparse.length);}while(!sparse[i]);return i;});
   const stream=chosen.map(i=>words[i]!).join(''),bytes=new Uint8Array(Math.ceil(stream.length/8)+1);
   for(let i=0;i<stream.length;i++)if(stream[i]==='1')bytes[i>>3]!|=1<<(i&7);
   const reader=new LeBitReader(bytes);let position=0;
   for(const entry of chosen){expect(getVlc(reader,vlc)).toBe(entry<32768?entry:entry-65536);position+=sparse[entry]!;expect(reader.index).toBe(position);decoded++;}
  }
  expect(decoded).toBe(3000);
 });
 it('keeps the single-entry codebook special case: code 0 of its length, a set first bit reads as -1 without consuming',()=>{
  const bits=Uint8Array.of(0,0,3,0),codes=new Uint32Array(4);
  expect(lengthsToCodes(bits,codes,4)).toBe(true);expect(codes[2]).toBe(0);
  const vlc=initVlc(8,bits,codes,4);
  const zero=new LeBitReader(Uint8Array.of(0b11111000));expect(getVlc(zero,vlc)).toBe(2);expect(zero.index).toBe(3);
  const one=new LeBitReader(Uint8Array.of(0b00000001));expect(getVlc(one,vlc)).toBe(-1);expect(one.index).toBe(0);
  // Over- and underspecified trees fail like ff_vorbis_len2vlc.
  expect(lengthsToCodes(Uint8Array.of(1,1,1),new Uint32Array(3),3)).toBe(false);
  expect(lengthsToCodes(Uint8Array.of(1,2),new Uint32Array(2),2)).toBe(false);
  expect(lengthsToCodes(Uint8Array.of(0,0),new Uint32Array(2),2)).toBe(true);
 });
 it('computes ff_vorbis_nth_root and the FASTDIV reciprocals from their definitions',()=>{
  for(let n=1;n<=16;n++)for(let x=1;x<=5000;x+=1+randomInt(40)){let r=0;while((r+1)**n<=x)r++;expect(nthRoot(x,n),`${x}^(1/${n})`).toBe(r);}
  expect(nthRoot(65536,1)).toBe(65536);expect(nthRoot(65536,2)).toBe(256);expect(nthRoot(65536,16)).toBe(2);
  expect(fastDivInverse.length).toBe(257);
  for(let b=2;b<257;b++){
   expect(fastDivInverse[b]).toBe(Math.ceil(2**32/b));
   for(let k=0;k<20;k++){const a=randomInt(1<<24);expect(Number((BigInt(a)*BigInt(fastDivInverse[b]!))>>32n),`${a}/${b}`).toBe(Math.floor(a/b));}
  }
 });
});

describe('vorbis tables and kernels',()=>{
 it('holds power-complementary windows and an increasing inverse-dB floor table',()=>{
  let checked=0;
  for(const [index,window] of vorbisWindows.entries()){
   const n=window.length;expect(n).toBe(32<<index);
   for(let i=0;i<n;i++){
    // w(i) = sin(pi/2 sin^2((i + 0.5) / 2n pi)) within float rounding; w(i)^2 + w(n-1-i)^2 = 1.
    expect(Math.abs(window[i]!-Math.sin(Math.PI/2*Math.sin((i+0.5)/(2*n)*Math.PI)**2))).toBeLessThan(1e-6);
    expect(Math.abs(window[i]!**2+window[n-1-i]!**2-1)).toBeLessThan(1e-6);checked++;
   }
  }
  for(let i=1;i<256;i++)expect(floor1InverseDbTable[i]!).toBeGreaterThan(floor1InverseDbTable[i-1]!);
  expect(floor1InverseDbTable[255]).toBe(1);expect(checked).toBe(32*255);
 });
 it('couples like the NEON lane algebra restated on signs and magnitudes, and multiplies once per lane',()=>{
  const specials=[0,-0,1,-1,0.5,-2.5,Number.MIN_VALUE,-Number.MIN_VALUE,3e38,-3e38];
  const mags:number[]=[],angs:number[]=[];
  for(const m of specials)for(const a of specials){mags.push(m);angs.push(a);}
  for(let i=0;i<400;i++){mags.push(Math.fround((random()-0.5)*10));angs.push(Math.fround((random()-0.5)*10));}
  while(mags.length%4){mags.push(0);angs.push(0);}
  const mag=Float32Array.from(mags),ang=Float32Array.from(angs);inverseCoupling(mag,0,ang,0,mag.length);
  for(let i=0;i<mags.length;i++){
   const m=Math.fround(mags[i]!),a=Math.fround(angs[i]!);
   // ang is taken with the magnitude's sign bit flipped into it; ang <= 0 adds it to mag, otherwise ang' = mag - it.
   const signed=(m<0||Object.is(m,-0))?-a:a;
   const expectedMag=a<=0?Math.fround(m+signed):Math.fround(m+0),expectedAng=a<=0?Math.fround(m-0):Math.fround(m-signed);
   expect(Object.is(mag[i],expectedMag),`mag ${m} ${a}`).toBe(true);expect(Object.is(ang[i],expectedAng),`ang ${m} ${a}`).toBe(true);
  }
  // The C routine differs at a zero magnitude with a positive angle: mag + ang there, -ang here.
  const m0=Float32Array.of(0),a0=Float32Array.of(1);inverseCoupling(m0,0,a0,0,1);expect(a0[0]).toBe(-1);
  const a=Float32Array.from({length:64},()=>Math.fround(random()*1e6)),b=Float32Array.from({length:64},()=>Math.fround(random()*1e-6)),out=new Float32Array(64);
  vectorFmul(out,0,a,0,b,0,64);for(let i=0;i<64;i++)expect(out[i]).toBe(Math.fround(a[i]!*b[i]!));
 });
});

describe('vorbis decoder',()=>{
 it('splits xiph-laced and 16-bit length extradata like avpriv_split_xiph_headers',()=>{
  const {extradata}=oggStream('w-mono22-short.ogg'),headers=splitVorbisHeaders(extradata)!;
  expect(extradata[0]).toBe(2);expect(headers.map(([,length])=>length)[0]).toBe(30);
  expect(headers[2]![0]+headers[2]![1]).toBe(extradata.length);
  const parts=headers.map(([start,length])=>extradata.subarray(start,start+length));
  const sized=new Uint8Array(6+parts.reduce((s,p)=>s+p.length,0));let at=0;
  for(const part of parts){sized[at]=part.length>>8;sized[at+1]=part.length&255;sized.set(part,at+2);at+=2+part.length;}
  expect(splitVorbisHeaders(sized)!.map(([start,length])=>[...sized.subarray(start,start+length)].join())).toEqual(parts.map(part=>[...part].join()));
  expect(splitVorbisHeaders(sized.subarray(0,sized.length-1))).toBeNull();
  expect(splitVorbisHeaders(Uint8Array.of(2,255))).toBeNull();
  expect(splitVorbisHeaders(Uint8Array.of(1,2,3))).toBeNull();
 });
 it('reads every fixture header and returns (previous + current) / 4 samples per packet with the first frame marked for skipping',()=>{
  let packets=0;
  for(const name of Object.keys(manifest.files).filter(file=>file.endsWith('.ogg')&&!file.startsWith('r-'))){
   const {extradata,packets:list}=oggStream(name),decoder=new VorbisDecoder(extradata);
   expect(decoder.channels,name).toBe(manifest.files[name]!.channels);expect(decoder.sampleRate,name).toBe(manifest.files[name]!.sampleRate);
   let first=true;
   for(const packet of list){
    let frame;
    try{frame=decoder.decode(packet.data);}catch(error){expect(error,name).toBeInstanceOf(VorbisError);expect((error as VorbisError).code).toBe('invalid-data');continue;}
    expect(frame,name).not.toBeNull();
    const sizes=decoder.blocksize;expect([sizes[0]/2,(sizes[0]+sizes[1])/4,sizes[1]/2]).toContain(frame!.samples);
    expect(frame!.planes.length).toBe(decoder.channels);for(const plane of frame!.planes)expect(plane.length).toBe(frame!.samples);
    expect(frame!.skipSamples,name).toBe(first?frame!.samples:0);first=false;packets++;
   }
  }
  expect(packets).toBeGreaterThan(250);
 });
 it('rejects corrupt headers with the reference messages and refuses floor type 0 and in-band identification headers',()=>{
  const error=(extradata:Uint8Array)=>{try{new VorbisDecoder(extradata);}catch(caught){return caught as VorbisError;}throw new Error('accepted');};
  expect(error(new Uint8Array(0)).message).toBe('Extradata missing.');
  expect(error(Uint8Array.of(9,9,9)).message).toBe('Extradata corrupt.');
  const bad=error(oggStream('r-badsync.ogg').extradata);expect(bad.code).toBe('invalid-data');expect(bad.message).toMatch(/0\. Codebook setup data corrupt.*codebooks/);
  expect(error(oggStream('r-lookup2.ogg').extradata).message).toMatch(/Codebook lookup type not supported/);
  const floor0=error(oggStream('r-floor0.ogg').extradata);expect(floor0.code).toBe('unsupported');expect(floor0.message).toMatch(/floor type 0/);
  const good=oggStream('w-mono22-short.ogg').extradata,headers=splitVorbisHeaders(good)!;
  // An illegal block size (bl0 5) and an id header type byte other than 1.
  const blocksize=good.slice();blocksize[headers[0]![0]+28]=0xb5;expect(error(blocksize).message).toMatch(/illegal blocksize/);
  const type=good.slice();type[headers[0]![0]]=3;expect(error(type).message).toBe('First header is not the id header.');
  const setup=good.slice();setup[headers[2]![0]]=1;expect(error(setup).message).toBe('Third header is not the setup header.');
  const decoder=new VorbisDecoder(good);
  expect(decoder.decode(Uint8Array.of(3,1,2,3,4,5,6,7))).toBeNull();
  expect(()=>decoder.decode(Uint8Array.of(1,1,2,3,4,5,6,7))).toThrow(/identification headers/);
  expect(()=>decoder.decode(Uint8Array.of(1))).toThrow(/Not a Vorbis I audio packet/);
  // vorbis_decode_frame skips a type 5 packet only while `channel_residues && !modes` (no setup parsed yet); after
  // init it reaches vorbis_parse_audio_packet, whose packet type bit (set in 0x05) rejects it as invalid data.
  for(const packet of [Uint8Array.of(5,1,2,3,4,5,6,7),Uint8Array.of(5,0x76,0x6f,0x72,0x62,0x69,0x73,0,0,0)]){
   let thrown:unknown;try{decoder.decode(packet);}catch(caught){thrown=caught;}
   expect(thrown).toBeInstanceOf(VorbisError);expect((thrown as VorbisError).code).toBe('invalid-data');expect((thrown as VorbisError).message).toMatch(/Not a Vorbis I audio packet/);
  }
 });
});

describe('vorbis decoded frame timestamps and discard rules',()=>{
 it('continues the sample clock across rounded millisecond timestamps and restarts it at gaps, like audio_ts_process',()=>{
  // av_rescale_q nearest rounding, restated on exact integers.
  const near=(a:bigint,b:bigint)=>{const twice=2n*a,q=twice/b;return q>=0n?(q+1n)/2n:-((-q+1n)/2n);};
  let checked=0;
  for(const sampleRate of [8000,22050,44100,48000]){
   const clock=new AudioFrameClock(sampleRate),ms={num:1n,den:1000n},sr=BigInt(sampleRate);
   let position=0n,expected:bigint|null=null;
   for(let i=0;i<200;i++){
    const samples=BigInt([128,576,1024][randomInt(3)]!),jump=i>0&&random()<0.05;
    if(jump)position+=sr;
    const pts=near(position*1000n,sr),out=clock.process(pts,ms,Number(samples));
    // The first frame and a forward jump take the packet time rounded to samples. Otherwise the predicted clock
    // continues inside the samples [a, b] that round to the stamp, is clipped to them when within half that width
    // outside, and gives way to the rounded time beyond.
    const rounded=near(pts*sr,1000n);
    if(expected===null||jump)expected=rounded;
    else{
     const floorDiv=(x:bigint,y:bigint)=>x>=0n?x/y:-((-x+y-1n)/y),ceilDiv=(x:bigint,y:bigint)=>-floorDiv(-x,y);
     const a=floorDiv(floorDiv((2n*pts-1n)*sr,1000n),2n),b=floorDiv(ceilDiv((2n*pts+1n)*sr,1000n)+1n,2n);
     expected=expected<2n*a-b||expected>2n*b-a?rounded:expected<a?a:expected>b?b:expected;
    }
    expect(out,`${sampleRate} frame ${i}`).toBe(expected);
    expected+=samples;position+=samples;checked++;
   }
  }
  expect(checked).toBe(800);
  // Equal time bases take the simple rounding; a timestamp outside the rounding interval of the clock restarts it.
  const state={last:null as bigint|null};
  expect(rescaleDelta({num:1n,den:44100n},1234n,{num:1n,den:44100n},1024n,state,{num:1n,den:44100n})).toBe(1234n);expect(state.last).toBe(2258n);
  const snap={last:1024n};expect(rescaleDelta({num:1n,den:1000n},23n,{num:1n,den:44100n},1024n,snap,{num:1n,den:44100n})).toBe(1024n);expect(snap.last).toBe(2048n);
  const jump={last:1024n};expect(rescaleDelta({num:1n,den:1000n},30n,{num:1n,den:44100n},1024n,jump,{num:1n,den:44100n})).toBe(1323n);
 });
 it('applies skip side data, discard padding, dropped packets and the -max_error_rate refusal on a synthetic packet run',async()=>{
  const {extradata,packets}=oggStream('e-badpacket.ogg'),valid=packets.map(packet=>packet.data).filter(data=>data.length>2),bad=packets.find(packet=>packet.data.length===2)!.data;
  const run=async(list:VorbisSourcePacket[])=>{
   const source=decodeVorbisAudioFrames({label:'test',extradata,timeBase:{num:1n,den:44100n},signature:'t',packets:async function*(){yield*list;}},{s16:false,format:'framemd5',decoderTimestamps:true,refuseGaps:false},{resources:new ResourceContext({maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:16,maxCpuTimeMs:60000},new AbortController().signal),signal:new AbortController().signal,maxFrameBytes:1<<20});
   const frames:{samples:number;pts:bigint}[]=[];
   try{await source.prepare();for await(const frame of source)frames.push({samples:frame.samples,pts:frame.pts!.value});}finally{await source.close();}
   return frames;
  };
  const decoder=new VorbisDecoder(extradata),lengths=valid.slice(0,6).map(data=>decoder.decode(data)!.samples);
  // The decoder skips its first frame; pts follow the packets (1/44100) shifted by a partial skip.
  const base=await run(valid.slice(0,6).map((data,i)=>({data,pts:BigInt(1000*i)})));
  expect(base.map(frame=>frame.samples)).toEqual(lengths.slice(1));expect(base.map(frame=>frame.pts)).toEqual([1000n,2000n,3000n,4000n,5000n]);
  // A smaller skip side data on the first packet overrides the decoder's own skip; discard padding trims the last frame.
  const trimmed=await run(valid.slice(0,6).map((data,i)=>({data,pts:BigInt(1000*i),...(i===0?{skipSamples:100}:i===5?{discardPadding:lengths[5]!-7}:{})})));
  expect(trimmed[0]).toEqual({samples:lengths[0]!-100,pts:100n});expect(trimmed.at(-1)!.samples).toBe(7);
  // A rejected packet is dropped; eight rejections against three frames exceed 2/3.
  const dropped=await run([valid[0]!,valid[1]!,bad,valid[2]!].map((data,i)=>({data,pts:BigInt(1000*i)})));
  expect(dropped.length).toBe(2);
  await expect(run([valid[0]!,valid[1]!,valid[2]!,valid[3]!,...Array.from({length:7},()=>bad)].map(data=>({data,pts:null})))).rejects.toThrow(/error rate 7\/10 exceeds/);
  const gap=decodeVorbisAudioFrames({label:'t',extradata,timeBase:{num:1n,den:44100n},signature:'t',packets:async function*(){yield*valid.slice(0,4).map((data,i)=>({data,pts:BigInt(i*5000)}));}},{s16:false,format:'wav',decoderTimestamps:false,refuseGaps:true},{resources:new ResourceContext({maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:16,maxCpuTimeMs:60000},new AbortController().signal),signal:new AbortController().signal,maxFrameBytes:1<<20});
  await expect((async()=>{try{await gap.prepare();for await(const frame of gap)void frame;}finally{await gap.close();}})()).rejects.toBeInstanceOf(ExecutionError);
 });
 it('reads the Matroska DiscardPadding of the last block per frame',async()=>{
  const bytes=fixture('n-s44-mkv.mkv');
  const file=await openMatroskaFile({size:BigInt(bytes.length),readAt:async(offset:bigint,length:number)=>bytes.slice(Number(offset),Number(offset)+length)},{maxReadBytes:65536});
  const padded=file.frames.filter(frame=>frame.discardPadding!==undefined);
  expect(file.discardPadding).toBe(true);expect(padded.length).toBe(1);expect(padded[0]).toBe(file.frames.at(-1));
  expect(padded[0]!.discardPadding!>0n).toBe(true);
  expect(file.tracks[0]!.codecId).toBe('A_VORBIS');expect(file.tracks[0]!.codecDelay).toBeGreaterThan(0n);
 });
});
