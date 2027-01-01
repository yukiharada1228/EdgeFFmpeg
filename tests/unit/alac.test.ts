import {describe,expect,it} from 'vitest';
import {AlacDecoder,AlacEncoder,AlacEncodeError,AlacError,ALAC_CHANNEL_ELEMENTS,ALAC_CHANNEL_LAYOUT_OFFSETS,ALAC_CHANNEL_LAYOUTS,alacEncoderExtradata,alacMaxFrameSize,parseAlacExtradata} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {buildMovVariant} from '@edge-ffmpeg/containers';
import type {Mp4MuxTrack,Mp4TrackInfo,MovVariantStream,MovWriterMode} from '@edge-ffmpeg/containers';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseArgv} from '@edge-ffmpeg/cli';
import {mp4AlacExtradata} from '../../packages/avformat/src/alac-decode.js';
import {alacEncodeRequested,parseAlacIntOption} from '../../packages/avformat/src/alac-encode.js';
import {collectingOutput} from '../helpers/output.js';

// Independent restatements of the pinned alacenc.c/alac.c/alac_data.c rules: the magic cookie bytes, get_max_frame_size,
// the verbatim (compression_level 0) bitstream written bit by bit, the channel element tables, and the movenc.c ALAC
// sample entries; lossless round trips cover the compressed paths the differential suite compares with Native.
let state=0x2545f491;
const noise=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return ((state>>>0)/4294967296)*2-1;};
function planes(channels:number,samples:number,bits:16|24,kind:'noise'|'sine'|'silence'|'square'):Int32Array[]{
 const full=bits===16?32767:8388607;
 return Array.from({length:channels},(_,c)=>Int32Array.from({length:samples},(_,n)=>{
  const v=kind==='noise'?noise()*full:kind==='sine'?0.7*full*Math.sin(n*(0.01+0.004*c)):kind==='square'?(((n>>3)&1)?full:-full-1):0;
  const s=Math.max(-full-1,Math.min(full,Math.round(v)));return bits===16?s:s*256;
 }));
}
/** A string of bits, MSB first, restating put_bits/put_sbits without the encoder's writer. */
class Bits {
 text='';
 put(n:number,value:number){for(let i=n-1;i>=0;i--)this.text+=Math.floor(value/2**i)%2?'1':'0';}
 sput(n:number,value:number){this.put(n,((value%2**n)+2**n)%2**n);}
 bytes(){const padded=this.text.padEnd(Math.ceil(this.text.length/8)*8,'0');return Uint8Array.from({length:padded.length/8},(_,i)=>parseInt(padded.slice(i*8,i*8+8),2));}
}
/** alacenc.c write_frame in verbatim mode (compression_level 0): element headers and channel-interleaved samples. */
function naiveVerbatim(input:Int32Array[],samples:number,bits:16|24):Uint8Array{
 const elements=[[0],[1],[0,1],[0,1,0],[0,1,1],[0,1,1,0],[0,1,1,0,0],[0,1,1,1,0]][input.length-1]!,offsets=[[0],[0,1],[2,0,1],[2,0,1,3],[2,0,1,3,4],[2,0,1,4,5,3],[2,0,1,4,5,6,3],[2,6,7,0,1,4,5,3]][input.length-1]!;
 const out=new Bits();let ch=0,sce=0,cpe=0;
 for(const element of elements){
  const count=element===1?2:1;
  out.put(3,element);out.put(4,element===1?cpe++:sce++);out.put(12,0);out.put(1,samples<4096?1:0);out.put(2,0);out.put(1,1);
  if(samples<4096)out.put(32,samples);
  for(let i=0;i<samples;i++)for(let j=0;j<count;j++)out.sput(bits,bits===16?input[offsets[ch+j]!]![i]!:input[offsets[ch+j]!]![i]!>>8);
  ch+=count;
 }
 out.put(3,7);
 return out.bytes();
}

describe('ALAC encoder and decoder (alacenc.c, alac.c)',()=>{
 it('writes the magic cookie, frame size bound and channel tables like the C text',()=>{
  for(const [channels,rate,bits,level] of [[2,44100,16,2],[1,8000,24,1],[8,192000,24,0],[6,48000,16,2]] as const){
   const cookie=alacEncoderExtradata(channels,rate,bits,level),expected=new Uint8Array(36),view=new DataView(expected.buffer);
   view.setUint32(0,36);expected.set([97,108,97,99],4);view.setUint32(12,4096);expected[17]=bits;expected[21]=channels;
   view.setUint32(24,Math.ceil((23+bits*channels*4096+3)/8));view.setUint32(28,rate*channels*bits);view.setUint32(32,rate);
   if(level>0){expected[18]=40;expected[19]=10;expected[20]=14;}
   expect(cookie).toEqual(expected);
   expect(new AlacEncoder({channels,sampleRate:rate,sampleFormat:bits===16?'s16p':'s32p',compressionLevel:level}).extradata).toEqual(expected);
   expect(parseAlacExtradata(cookie)).toMatchObject({maxSamplesPerFrame:4096,sampleSize:bits,channels,sampleRate:rate,riceLimit:level?14:0});
  }
  // get_max_frame_size: 23 header bits plus the 32-bit sample count below 4096 samples, 3 END bits, byte aligned.
  expect(alacMaxFrameSize(4096,2,16)).toBe(16388);expect(alacMaxFrameSize(1,1,16)).toBe(10);expect(alacMaxFrameSize(4095,8,24)).toBe(98288);
  expect(ALAC_CHANNEL_LAYOUT_OFFSETS.map(row=>[...row].sort((a,b)=>a-b).join(''))).toEqual(['0','01','012','0123','01234','012345','0123456','01234567']);
  expect(ALAC_CHANNEL_ELEMENTS.map(row=>row.reduce((sum,element)=>sum+(element===1?2:1),0))).toEqual([1,2,3,4,5,6,7,8]);
  expect(ALAC_CHANNEL_LAYOUTS.map(layout=>layout.name)).toEqual(['mono','stereo','3.0','4.0','5.0','5.1','6.1(back)','7.1(wide)']);
 });
 it('writes the verbatim bitstream of compression_level 0 bit for bit for every channel count, depth and frame length',()=>{
  let frames=0;
  for(let channels=1;channels<=8;channels++)for(const bits of [16,24] as const)for(const samples of [1,3,4095,4096]){
   const encoder=new AlacEncoder({channels,sampleRate:44100,sampleFormat:bits===16?'s16p':'s32p',compressionLevel:0}),input=planes(channels,samples,bits,'noise');
   expect(encoder.encode(input,samples)).toEqual(naiveVerbatim(input,samples,bits));frames++;
  }
  expect(frames).toBe(64);
 });
 it('falls back to verbatim when a compressed frame exceeds the bound, and round-trips every level, order range and layout',()=>{
  // Full-scale white noise does not compress: level 2 emits exactly the verbatim frame.
  const loud=planes(2,4096,16,'noise');
  expect(new AlacEncoder({channels:2,sampleRate:44100,sampleFormat:'s16p'}).encode(loud,4096)).toEqual(naiveVerbatim(loud,4096,16));
  let checked=0;
  for(let channels=1;channels<=8;channels++)for(const bits of [16,24] as const)for(const level of [0,1,2])for(const kind of ['sine','silence','square','noise'] as const){
   const encoder=new AlacEncoder({channels,sampleRate:48000,sampleFormat:bits===16?'s16p':'s32p',compressionLevel:level,...(channels===3?{minPredictionOrder:1,maxPredictionOrder:30}:{})});
   const decoder=new AlacDecoder({extradata:encoder.extradata});
   expect({format:decoder.sampleFormat,channels:decoder.channels,mask:decoder.channelMask}).toEqual({format:bits===16?'s16p':'s32p',channels,mask:ALAC_CHANNEL_LAYOUTS[channels-1]!.mask});
   for(const samples of [4096,1000,64]){
    const input=planes(channels,samples,bits,kind),packet=encoder.encode(input,samples);
    // Silence compresses to a few bytes per element; 24-bit frames still carry the 8 raw extra bits of every sample.
    if(kind==='silence'&&level>0&&samples>1)expect(packet.length).toBeLessThan(40*channels+(bits===24?samples*channels:0));
    const frame=decoder.decode(packet)!;
    expect(frame.samples).toBe(samples);
    for(let c=0;c<channels;c++)expect(Array.from(frame.planes[c]!)).toEqual(Array.from(input[c]!));
    checked++;
   }
  }
  expect(checked).toBe(8*2*3*4*3);
 });
 it('clips and defaults the compression level, and refuses invalid encoder and decoder setups',()=>{
  const level=(value:number)=>new AlacEncoder({channels:1,sampleRate:8000,sampleFormat:'s16p',compressionLevel:value}).compressionLevel;
  expect([level(-1),level(-2),level(0),level(1),level(7),level(2147483647)]).toEqual([2,0,0,1,2,2]);
  expect(()=>new AlacEncoder({channels:1,sampleRate:8000,sampleFormat:'s16p',minPredictionOrder:7,maxPredictionOrder:6})).toThrow('invalid prediction orders: min=7 max=6');
  expect(()=>new AlacEncoder({channels:9,sampleRate:8000,sampleFormat:'s16p'})).toThrow(AlacEncodeError);
  expect(()=>new AlacEncoder({channels:1,sampleRate:8000,sampleFormat:'s16p',maxPredictionOrder:31})).toThrow(AlacEncodeError);
  const encoder=new AlacEncoder({channels:2,sampleRate:8000,sampleFormat:'s16p'});
  expect(()=>encoder.encode(planes(2,4097,16,'sine'),4097)).toThrow(AlacEncodeError);
  expect(()=>encoder.encode(planes(1,10,16,'sine'),10)).toThrow(AlacEncodeError);
  expect(()=>new AlacDecoder({extradata:new Uint8Array(35)})).toThrow(new AlacError('extradata is too small'));
  const cookie=alacEncoderExtradata(2,8000,16,2);
  expect(()=>new AlacDecoder({extradata:Uint8Array.from(cookie,(v,i)=>i===17?8:v)})).toThrow(AlacError);
  expect(()=>new AlacDecoder({extradata:Uint8Array.from(cookie,(v,i)=>i>=12&&i<16?0:v)})).toThrow('max samples per frame invalid: 0');
  const decoder=new AlacDecoder({extradata:cookie});
  expect(()=>decoder.decode(new Uint8Array([0,0,0,0]))).toThrow('Invalid ALAC predictor');
  expect(()=>decoder.decode(new Uint8Array([0x40,0,0,0]))).toThrow('Syntax element 2 is not supported');
  // Tiny frames whose headers overflow 4 * max_frame_size: put_bits drops words, then flush_put_bits asserts (Native
  // exits with SIGABRT), unless the dropped words leave no pending bits. Three channels, one sample, level 1: 448 buffer bits.
  const one=planes(3,1,16,'noise');
  expect(()=>new AlacEncoder({channels:3,sampleRate:44100,sampleFormat:'s16p',compressionLevel:1}).encode(one,1)).toThrow(/native aborts/);
  expect(new AlacEncoder({channels:3,sampleRate:44100,sampleFormat:'s16p',compressionLevel:0}).encode(one,1)).toEqual(naiveVerbatim(one,1,16));
  // A lone END tag decodes no frame (Native warns "Failed to decode all channels").
  expect(decoder.decode(new Uint8Array([0xe0]))).toBeNull();
 });
});

describe('ALAC container wiring',()=>{
 const info:Mp4TrackInfo={index:0,id:1,type:'audio',codecTag:'alac',width:0,height:0,timeBase:{num:1n,den:44100n},duration:5000n,sampleCount:2n,sampleEntry:new Uint8Array([0,0,0,8,0,0,0,0])};
 const track:Mp4MuxTrack={info,samples:[{size:100,position:44n,pts:0n,dts:0n,duration:4096,flags:1},{size:60,position:144n,pts:4096n,dts:4096n,duration:904,flags:1}]};
 const cookie=alacEncoderExtradata(2,44100,24,2);
 const stream:MovVariantStream={codec:'alac',tag:'alac',extradata:cookie,bitRate:128000n,width:0,height:0,compressorName:new Uint8Array(0),channels:2,sampleRate:44100,frameSize:4096,bitsPerRawSample:24};
 const be=(n:number)=>[(n>>>24)&255,(n>>>16)&255,(n>>>8)&255,n&255],be16=(n:number)=>[(n>>>8)&255,n&255],fourcc=(s:string)=>Array.from(s,c=>c.charCodeAt(0));
 const entryOf=(mode:MovWriterMode)=>{const moov=buildMovVariant([track],[stream],{mode,bitexact:true,maxMetadataBytes:1<<16}).moov,at=Buffer.from(moov).indexOf(Buffer.from('stsd'));const size=new DataView(moov.buffer,moov.byteOffset).getUint32(at+12);return Array.from(moov.subarray(at+12,at+12+size));};
 it('writes the movenc.c ALAC sample entries: v0 with the cookie (and btrt in MP4 mode), v1 with wave and chan in MOV',()=>{
  const v0=(extra:number[])=>{const body=[...be(0),...be16(0),...be16(1),...be16(0),...be16(0),...be(0),...be16(2),...be16(24),...be16(0),...be16(0),...be16(44100),...be16(0),...cookie,...extra];return [...be(body.length+8),...fourcc('alac'),...body];};
  expect(entryOf('ipod')).toEqual(v0([]));
  // calculate_mpeg4_bit_rates: average 160 bytes * 8 * 44100 / 5000 = 11289 (truncated), maximum max(128000, average).
  expect(entryOf('mp4')).toEqual(v0([...be(20),...fourcc('btrt'),...be(0),...be(128000),...be(11289)]));
  const wave=[...be(12),...fourcc('frma'),...fourcc('alac'),...cookie,...be(8),...be(0)];
  const body=[...be(0),...be16(0),...be16(1),...be16(1),...be16(0),...be(0),...be16(2),...be16(16),...be16(0xfffe),...be16(0),...be16(44100),...be16(0),...be(4096),...be(0),...be(0),...be(2),...be(wave.length+8),...fourcc('wave'),...wave,...be(24),...fourcc('chan'),...be(0),...be(0x650002),...be(0),...be(0)];
  expect(entryOf('mov')).toEqual([...be(body.length+8),...fourcc('alac'),...body]);
  // ftyp: mp4 writes isom/0x200 with isom, iso2 and mp41; ipod M4A with M4A, isom, iso2.
  const ftyp=(mode:MovWriterMode)=>Array.from(buildMovVariant([track],[stream],{mode,bitexact:true,maxMetadataBytes:1<<16}).header.subarray(0,32));
  expect(ftyp('mp4').slice(0,28)).toEqual([...be(28),...fourcc('ftypisom'),...be(0x200),...fourcc('isomiso2mp41')]);
  expect(ftyp('ipod').slice(0,28)).toEqual([...be(28),...fourcc('ftypM4A '),...be(0x200),...fourcc('M4A isomiso2')]);
  expect(()=>buildMovVariant([track],[{...stream,channels:3}],{mode:'mov',bitexact:true,maxMetadataBytes:1<<16})).toThrow(/SoundDescription version 2/);
 });
 it('finds the alac atom in v0 entries and inside MOV wave atoms like mov.c',()=>{
  const moov=(mode:MovWriterMode)=>{const bytes=buildMovVariant([track],[stream],{mode,bitexact:true,maxMetadataBytes:1<<16}).moov,at=Buffer.from(bytes).indexOf(Buffer.from('stsd'));const size=new DataView(bytes.buffer,bytes.byteOffset).getUint32(at+12);return bytes.slice(at+12,at+12+size);};
  for(const mode of ['ipod','mp4','mov'] as const)expect(mp4AlacExtradata({...info,sampleEntry:moov(mode)})).toEqual(cookie);
  expect(mp4AlacExtradata({...info,codecTag:'mp4a',sampleEntry:moov('ipod')})).toBeNull();
  expect(mp4AlacExtradata({...info,sampleEntry:moov('ipod').slice(0,36)})).toBeNull();
 });
});

describe('ALAC routes',()=>{
 function wav(channels:number,bits:16|24|32,samples:number,mask:number|null=null):Uint8Array{
  const bytes=bits/8,fmt=mask===null?16:40,data=samples*channels*bytes,out=new Uint8Array(12+8+fmt+8+data),view=new DataView(out.buffer);
  out.set(fourcc('RIFF'),0);view.setUint32(4,out.length-8,true);out.set(fourcc('WAVEfmt '),8);view.setUint32(16,fmt,true);
  view.setUint16(20,mask===null?1:0xfffe,true);view.setUint16(22,channels,true);view.setUint32(24,44100,true);view.setUint32(28,44100*channels*bytes,true);view.setUint16(32,channels*bytes,true);view.setUint16(34,bits,true);
  if(mask!==null){view.setUint16(36,22,true);view.setUint16(38,bits,true);view.setUint32(40,mask,true);out.set([1,0,0,0,0,0,0x10,0,0x80,0,0,0xaa,0,0x38,0x9b,0x71],44);}
  out.set(fourcc('data'),20+fmt);view.setUint32(24+fmt,data,true);
  for(let i=0;i<samples*channels;i++)out[28+fmt+i*bytes+bytes-1]=(i*37)&0x7f;
  return out;
 }
 const fourcc=(s:string)=>Array.from(s,c=>c.charCodeAt(0));
 function memory(bytes:Uint8Array):ReadHandle{return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}};}
 function backend(files:Map<string,Uint8Array>,opened:string[]){
  return new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return memory(input);},async openWrite(path):Promise<WriteHandle>{opened.push(path);const out=collectingOutput();files.set(path,new Uint8Array(0));return {async write(chunk){await out.output.write(chunk);},async commit(){await out.output.commit();files.set(path,out.bytes());},async abort(reason){await out.output.abort(reason);files.delete(path);}};}},backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<18,maxPendingPackets:4,maxCpuTimeMs:20000}});
 }
 it('parses the int options like av_opt_set and routes only outputs whose codec is alac',()=>{
  expect(parseAlacIntOption('1.5','compression_level',-2147483648,2147483647,-1,'darwin-arm64')).toBe(2);
  expect(parseAlacIntOption('2.5','compression_level',-2147483648,2147483647,-1,'darwin-arm64')).toBe(2);
  expect(parseAlacIntOption('default','min_prediction_order',1,30,4,'darwin-arm64')).toBe(4);
  expect(parseAlacIntOption('max','max_prediction_order',1,30,6,'darwin-arm64')).toBe(30);
  expect(()=>parseAlacIntOption('x','compression_level',-2147483648,2147483647,-1,'darwin-arm64')).toThrow('Unable to parse "compression_level" option value "x"');
  expect(()=>parseAlacIntOption('31','max_prediction_order',1,30,6,'darwin-arm64')).toThrow("Value 31.000000 for parameter 'max_prediction_order' out of range [1 - 30]");
  expect(()=>parseAlacIntOption('-3e9','compression_level',-2147483648,2147483647,-1,'darwin-arm64')).toThrow('out of range [-2.14748e+09 - 2.14748e+09]');
  expect(alacEncodeRequested(parseArgv(['-i','/a.wav','-c:a','alac','/b.m4a']))).toBe(true);
  expect(alacEncodeRequested(parseArgv(['-i','/a.wav','-acodec','alac','-c:a','pcm_s16le','/b.wav']))).toBe(false);
  expect(alacEncodeRequested(parseArgv(['-i','/a.wav','/b.m4a']))).toBe(false);
 });
 it('encodes WAV to m4a and decodes it back losslessly through the backend, refusing before any output opens',async()=>{
  const files=new Map<string,Uint8Array>([['/s16.wav',wav(2,16,9000)],['/s24.wav',wav(1,24,5000)],['/s32.wav',wav(2,32,100)],['/q.wav',wav(4,16,100,0x33)],['/h.wav',wav(6,24,6000,0x3f)]]),opened:string[]=[],ffmpeg=backend(files,opened);
  for(const name of ['s16','s24','h']){
   const encoded=await ffmpeg.exec(['-y','-i',`/${name}.wav`,'-c:a','alac',`/${name}.m4a`]);expect(encoded.exitCode,JSON.stringify(encoded.diagnostics)).toBe(0);
   const decoded=await ffmpeg.exec(['-y','-i',`/${name}.m4a`,'-c:a',name==='s16'?'pcm_s16le':'pcm_s24le',`/${name}.back.wav`]);expect(decoded.exitCode,JSON.stringify(decoded.diagnostics)).toBe(0);
   const source=files.get(`/${name}.wav`)!,back=files.get(`/${name}.back.wav`)!,data=(bytes:Uint8Array)=>bytes.subarray(Buffer.from(bytes).indexOf(Buffer.from('data'))+8);
   expect(Buffer.from(data(back)).equals(Buffer.from(data(source))),name).toBe(true);
  }
  const before=opened.length;
  for(const [args,message] of [
   [['-i','/s32.wav','-c:a','alac','/x.m4a'],/32-bit PCM/],
   [['-i','/q.wav','-c:a','alac','/x.m4a'],/requires the 4\.0 channel layout/],
   [['-i','/s16.wav','-c:a','alac','-min_prediction_order','9','/x.m4a'],/invalid prediction orders: min=9 max=6/],
   [['-i','/s16.wav','-c:a','alac','/x.mkv'],/requires -bitexact/],
   [['-i','/h.wav','-c:a','alac','/x.mov'],/SoundDescription version 2/],
   [['-i','/s16.wav','-c:a','alac','-f','ogg','/x.ogg'],/ogg muxer is not implemented/],
   [['-i','/s16.m4a','-af','volume=2','/x.wav'],/Audio filters after ALAC decoding/],
   [['-i','/s16.m4a','-c:a','copy','/x.wav'],/stream copy|Unsupported audio container signature/]
  ] as const){
   const result=await ffmpeg.exec(['-y',...args]);
   expect(result.exitCode,args.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);
  }
  expect(opened.length).toBe(before);
  const level=await ffmpeg.exec(['-y','-i','/s16.wav','-c:a','alac','-min_prediction_order','9','/x.m4a']);
  expect(level.exitCode).toBe(234);
  // 3gp/3g2/psp have no alac tag, but encoder option (222/234) and alac_encode_init (234) refusals come first.
  for(const [args,status,message] of [
   [['-max_prediction_order','31','/x.3gp'],222,/max_prediction_order' out of range/],
   [['-compression_level','3e9','-f','psp','/x.bin'],222,/compression_level' out of range/],
   [['-min_prediction_order','9','/x.3g2'],234,/invalid prediction orders: min=9 max=6/],
   [['/x.3gp'],234,/Could not find tag for codec alac/]
  ] as const){
   const result=await ffmpeg.exec(['-y','-i','/s16.wav','-c:a','alac',...args]);
   expect(result.exitCode,args.join(' ')).toBe(status);expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);
  }
  expect(opened.length).toBe(before);
  // The QuickTime v1 alac entry of a MOV is readable by the ALAC decoder only; MP4 stream copy still refuses it.
  const mov=await ffmpeg.exec(['-y','-i','/s16.wav','-c:a','alac','/s16.mov']);expect(mov.exitCode,JSON.stringify(mov.diagnostics)).toBe(0);
  const copy=await ffmpeg.exec(['-y','-i','/s16.mov','-c','copy','/copy.mp4']);
  expect(copy.exitCode).toBe(1);expect(JSON.stringify(copy.diagnostics)).toMatch(/Versioned MP4 audio sample entries are not implemented/);expect(files.has('/copy.mp4')).toBe(false);
  const fromMov=await ffmpeg.exec(['-y','-i','/s16.mov','/s16.mov.wav']);expect(fromMov.exitCode,JSON.stringify(fromMov.diagnostics)).toBe(0);
 });
});
