import {expect,it} from 'vitest';
import {AdpcmMsError,adpcmMsBlockSamples,adpcmMsEncoderGeometry,createAdpcmMsEncoder,decodeAdpcmMsBlock} from '@edge-ffmpeg/avcodec';
import type {ExecutionError,MediaPacket,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {containerFormat,muxFrameCrc,muxWav,openWav,validateWavOutput,wavAdpcmBlockSamples} from '@edge-ffmpeg/containers';
import {frameHashListing} from '../../packages/containers/src/hash/hash-mux.js';
import {encodeImaWavPackets,planAdpcmEncoder} from '../../packages/avformat/src/ima-wav-encode-packets.js';
import {probeImaWav} from '../../packages/avformat/src/ima-wav-probe.js';

/**
 * Independent restatement of adpcmenc.c's ADPCM_MS block layout and adpcm_ms_compress_sample, and of adpcm.c's
 * adpcm_ms_expand_nibble and mono/stereo block parsing, written from the C text with plain integer helpers: the tables are
 * copied as data (libsndfile's AdaptationTable and the seven coefficient pairs).
 */
const ADAPT=[230,230,230,230,307,409,512,614,768,614,512,409,307,230,230,230],COEF1=[64,128,0,48,60,115,98],COEF2=[0,-64,0,16,0,-52,-58];
const cdiv=(a:number,b:number)=>{const q=Math.floor(Math.abs(a)/Math.abs(b));return (a<0)!==(b<0)?-q:q;};
const sat16=(v:number)=>Math.min(32767,Math.max(-32768,v));
function naiveEncode(frames:readonly (readonly number[])[][],blockSize:number):Uint8Array[]{
  const channels=frames[0]!.length,frameSize=(blockSize-7*channels)*2/channels+2,idelta=new Array<number>(channels).fill(0),out:Uint8Array[]=[];
  for(const frame of frames){
    const interleaved:number[]=[];for(let n=0;n<frameSize;n++)for(let c=0;c<channels;c++)interleaved.push(frame[c]![n]!);
    const block:number[]=[],le16=(v:number)=>block.push(v&0xff,(v>>8)&0xff),s1:number[]=[],s2:number[]=[];
    for(let c=0;c<channels;c++)block.push(0);
    for(let c=0;c<channels;c++){if(idelta[c]!<16)idelta[c]=16;le16(idelta[c]!);}
    for(let c=0;c<channels;c++)s2[c]=interleaved[c]!;
    for(let c=0;c<channels;c++){s1[c]=interleaved[channels+c]!;le16(s1[c]!);}
    for(let c=0;c<channels;c++)le16(s2[c]!);
    const code=(c:number,sample:number)=>{
      const predicted=cdiv(s1[c]!*64+s2[c]!*0,64),error=sample-predicted,bias=error>=0?cdiv(idelta[c]!,2):-cdiv(idelta[c]!,2);
      let q=cdiv(error+bias,idelta[c]!);if(q>7)q=7;if(q< -8)q=-8;
      s2[c]=s1[c]!;s1[c]=sat16(predicted+q*idelta[c]!);
      const nibble=q&15;idelta[c]=Math.max(16,Math.floor(ADAPT[nibble]!*idelta[c]!/256));
      return nibble;
    };
    for(let n=2*channels;n<interleaved.length;n+=2)block.push(code(0,interleaved[n]!)<<4|code(channels-1,interleaved[n+1]!));
    out.push(Uint8Array.from(block));
  }
  return out;
}
function naiveDecode(block:Uint8Array,channels:number):number[][]{
  const rd=(at:number)=>((block[at]!|block[at+1]!<<8)<<16)>>16,state=Array.from({length:channels},(_,c)=>({c1:COEF1[block[c]!]!,c2:COEF2[block[c]!]!,d:rd(channels+2*c),s1:rd(3*channels+2*c),s2:rd(5*channels+2*c)}));
  const out=state.map(s=>[s.s2,s.s1]),expand=(c:number,nibble:number)=>{
    const s=state[c]!;let p=cdiv(s.s1*s.c1+s.s2*s.c2,64);p+=(nibble>=8?nibble-16:nibble)*s.d;
    s.s2=s.s1;s.s1=sat16(p);s.d=Math.floor(ADAPT[nibble]!*s.d/256);if(s.d<16)s.d=16;if(s.d>2796202)s.d=2796202;out[c]!.push(s.s1);
  };
  for(let at=7*channels;at<block.length;at++){expand(0,block[at]!>>4);expand(channels-1,block[at]!&15);}
  return out;
}
function pseudo(count:number,seed:number):number[]{let state=seed>>>0||1;return Array.from({length:count},(_,n)=>{state=(Math.imul(state,1103515245)+12345)>>>0;const kind=Math.floor(n/97)%4;return kind===0?(state>>>16)-32768:kind===1?(n&4?32767:-32768):kind===2?Math.round(9000*Math.sin(n/9)):(state>>>28)-8;});}
const packetOf=(data:Uint8Array,rate=8000):MediaPacket=>({streamIndex:0,data,pts:0n,dts:0n,duration:null,timeBase:{num:1n,den:BigInt(rate)},flags:1});
const planeValues=(plane:Uint8Array)=>Array.from(new Int16Array(plane.buffer.slice(plane.byteOffset,plane.byteOffset+plane.byteLength)));
it('derives native frame_size, block_align, bit_rate and extradata for every power-of-two block size and refuses the rest',()=>{
  for(let block=32;block<=8192;block*=2)for(const channels of [1,2]){
    const geometry=adpcmMsEncoderGeometry(block,channels,44100);
    expect(geometry.frameSize).toBe(channels===1?(block-7)*2+2:block-14+2);expect(geometry.blockAlign).toBe(block);
    expect(geometry.bitRate).toBe(BigInt(block)*8n*44100n/BigInt(geometry.frameSize));
    expect(adpcmMsBlockSamples(block,channels)).toBe(geometry.frameSize);
  }
  // The pinned reference's 32-byte extradata for mono 1024 (bytes 0x26..0x45 of its WAV header).
  expect(Array.from(adpcmMsEncoderGeometry(1024,1,44100).extradata)).toEqual([0xf4,0x07,7,0,0,1,0,0,0,2,0,0xff,0,0,0,0,0xc0,0,0x40,0,0xf0,0,0,0,0xcc,1,0x30,0xff,0x88,1,0x18,0xff]);
  expect(adpcmMsEncoderGeometry(1024,2,8000).frameSize).toBe(1012);
  expect(()=>adpcmMsEncoderGeometry(48,1,8000)).toThrow('block size must be power of 2');
  for(const [block,channels,rate] of [[16,1,8000],[16384,1,8000],[1024,3,8000],[1024,0,8000],[1024,1,0],[1.5,1,8000]] as const)expect(()=>adpcmMsEncoderGeometry(block,channels,rate)).toThrow(AdpcmMsError);
});
it('matches an independent restatement of the quantizer, headers and nibble order with idelta carried across blocks',()=>{
  for(const [channels,block] of [[1,32],[2,32],[1,256],[2,1024],[1,8192],[2,8192]] as const){
    const frameSize=adpcmMsEncoderGeometry(block,channels,8000).frameSize,frames=Array.from({length:4},(_,f)=>Array.from({length:channels},(_,c)=>pseudo(frameSize,block+f*7+c)));
    const encoder=createAdpcmMsEncoder({channels,sampleRate:8000,blockSize:block}),expected=naiveEncode(frames,block);
    frames.forEach((frame,f)=>expect(encoder.encodeFrame(frame.map(plane=>Int16Array.from(plane))),`${channels}/${block}/${f}`).toEqual(expected[f]));
  }
});
it('decodes like an independent restatement, including other predictors, negative idelta headers and the idelta ceiling',()=>{
  for(const channels of [1,2])for(let trial=0;trial<40;trial++){
    const bytes=7*channels+trial*3,block=new Uint8Array(bytes);let state=trial*977+channels;
    for(let i=0;i<bytes;i++){state=(Math.imul(state,1103515245)+12345)>>>0;block[i]=state>>>24;}
    for(let c=0;c<channels;c++)block[c]=(trial+c)%7;
    // Large or negative idelta headers drive the clamps: 0x7fff grows past INT_MAX/768 under repeated 0x7/0x8 nibbles.
    if(trial%3===0)for(let c=0;c<channels;c++){block[channels+2*c]=0xff;block[channels+2*c+1]=0x7f;for(let i=7*channels;i<bytes;i++)block[i]=0x87;}
    if(trial%3===1)for(let c=0;c<channels;c++){block[channels+2*c]=0x00;block[channels+2*c+1]=0x80;}
    const decoded=decodeAdpcmMsBlock(packetOf(block),{channels,sampleRate:8000},{maxFrameBytes:1<<20});
    const expected=naiveDecode(block,channels);
    expect(decoded.bytesConsumed).toBe(bytes);expect(decoded.frame.samples).toBe(adpcmMsBlockSamples(bytes,channels));
    expect(decoded.frame.planes.map(planeValues),`${channels}/${trial}`).toEqual(expected);
  }
});
it('round-trips its own blocks: headers decode exactly and reconstruction tracks the input',()=>{
  for(const channels of [1,2]){
    const encoder=createAdpcmMsEncoder({channels,sampleRate:16000,blockSize:512}),frameSize=encoder.geometry.frameSize;
    const planes=Array.from({length:channels},(_,c)=>Int16Array.from({length:frameSize},(_,n)=>Math.round(6000*Math.sin(n/(7+c)))));
    encoder.encodeFrame(planes);const decoded=decodeAdpcmMsBlock(packetOf(encoder.encodeFrame(planes),16000),{channels,sampleRate:16000,blockAlign:512},{maxFrameBytes:1<<20});
    expect(decoded.bytesConsumed).toBe(512);expect(decoded.frame.samples).toBe(frameSize);expect(decoded.frame.sampleFormat).toBe('s16p');
    for(let c=0;c<channels;c++){
      const out=planeValues(decoded.frame.planes[c]!);expect(out.slice(0,2)).toEqual([planes[c]![0],planes[c]![1]]);
      let error=0;for(let n=0;n<frameSize;n++)error=Math.max(error,Math.abs(out[n]!-planes[c]![n]!));
      expect(error).toBeLessThan(1500);
    }
  }
});
it('owns its output, validates frame shape and input, budgets and honours cancellation',()=>{
  const encoder=createAdpcmMsEncoder({channels:1,sampleRate:8000,blockSize:32}),plane=new Int16Array(52);
  const first=encoder.encodeFrame([plane]);expect(encoder.encodeFrame([plane])).not.toBe(first);
  expect(()=>encoder.encodeFrame([new Int16Array(51)])).toThrow(AdpcmMsError);expect(()=>encoder.encodeFrame([plane,plane])).toThrow(AdpcmMsError);
  const controller=new AbortController(),reason=new Error('stop');controller.abort(reason);
  expect(()=>encoder.encodeFrame([plane],controller.signal)).toThrow(reason);
  expect(()=>decodeAdpcmMsBlock(packetOf(first),{channels:1,sampleRate:8000},{maxFrameBytes:1<<20,signal:controller.signal})).toThrow(reason);
  // Header predictor index above 6 is native's AVERROR_INVALIDDATA "block_predictor[n]".
  const bad=first.slice();bad[0]=7;
  expect(()=>decodeAdpcmMsBlock(packetOf(bad),{channels:1,sampleRate:8000},{maxFrameBytes:1<<20})).toThrow('ERROR: block_predictor[0] = 7');
  const stereo=new Uint8Array(32);stereo[1]=9;
  expect(()=>decodeAdpcmMsBlock(packetOf(stereo),{channels:2,sampleRate:8000},{maxFrameBytes:1<<20})).toThrow('ERROR: block_predictor[1] = 9');
  expect(()=>decodeAdpcmMsBlock(packetOf(new Uint8Array(13)),{channels:2,sampleRate:8000},{maxFrameBytes:1<<20})).toThrow('Truncated ADPCM MS block header');
  expect(()=>decodeAdpcmMsBlock(packetOf(first),{channels:1,sampleRate:8000},{maxFrameBytes:103})).toThrow(expect.objectContaining({code:'resource-limit'}));
  expect(()=>decodeAdpcmMsBlock(packetOf(first),{channels:3,sampleRate:8000},{maxFrameBytes:1<<20})).toThrow('Invalid ADPCM MS format');
  // block_align clamps the decoded bytes; a longer packet leaves the rest to the caller.
  const twice=new Uint8Array(64);twice.set(first);twice.set(first,32);
  const clamped=decodeAdpcmMsBlock(packetOf(twice),{channels:1,sampleRate:8000,blockAlign:32},{maxFrameBytes:1<<20});
  expect(clamped.bytesConsumed).toBe(32);expect(clamped.frame.samples).toBe(52);
  const output=clamped.frame.planes[0]!;twice.fill(0x55);expect(planeValues(output)).toEqual(naiveDecode(first,1)[0]);
});
async function* pcmPackets(samples:readonly number[][],chunk:number):AsyncIterable<MediaPacket>{
  const channels=samples.length,count=samples[0]!.length;
  for(let start=0;start<count;start+=chunk){
    const n=Math.min(chunk,count-start),data=new Uint8Array(n*channels*2),view=new DataView(data.buffer);
    for(let i=0;i<n;i++)for(let c=0;c<channels;c++)view.setInt16((i*channels+c)*2,samples[c]![start+i]!,true);
    yield {streamIndex:0,data,pts:BigInt(start),dts:BigInt(start),duration:BigInt(n),timeBase:{num:1n,den:8000n},flags:1};
  }
}
async function collect(packets:AsyncIterable<MediaPacket>){const list:MediaPacket[]=[];for await(const packet of packets)list.push(packet);return list;}
function memoryOutput(){const chunks:Uint8Array[]=[];let committed=false,aborted:unknown=null;const handle:WriteHandle={async write(chunk){chunks.push(chunk.slice());},async commit(){committed=true;},async abort(reason){aborted=reason;}};return {handle,bytes:()=>Buffer.concat(chunks),state:()=>({committed,aborted})};}
const reader=(bytes:Uint8Array):ReadHandle=>({size:BigInt(bytes.length),async readAt(offset:bigint,length:number){return bytes.slice(Number(offset),Number(offset)+length);}});
it('regroups PCM into frame_size blocks with silence padding and skip samples, and plans the encoder with native statuses',async()=>{
  const samples=[pseudo(50,1),pseudo(50,2)];
  const packets=await collect(encodeImaWavPackets(pcmPackets(samples,7),{codec:'adpcm_ms',channels:2,sampleRate:8000,blockSize:32,startPts:0n,samples:50n}));
  expect(packets.map(p=>[p.pts,p.duration,p.data.length])).toEqual([[0n,20n,32],[20n,20n,32],[40n,10n,32]]);
  expect(packets[2]!.sideData).toEqual([{type:'skip_samples',data:Uint8Array.from([0,0,0,0,10,0,0,0,0,0])}]);
  const reference=createAdpcmMsEncoder({channels:2,sampleRate:8000,blockSize:32});
  const frame=(start:number,length:number)=>samples.map(plane=>{const out=new Int16Array(20);out.set(plane.slice(start,start+length));return out;});
  expect(packets.map(p=>p.data)).toEqual([reference.encodeFrame(frame(0,20)),reference.encodeFrame(frame(20,20)),reference.encodeFrame(frame(40,10))]);
  expect(planAdpcmEncoder('adpcm_ms',1024,1,8000)).toMatchObject({frameSize:2036,blockAlign:1024});
  expect(planAdpcmEncoder('adpcm_ms',1024,1,8000).extradata?.length).toBe(32);
  expect(planAdpcmEncoder('adpcm_ima_wav',1024,1,8000).extradata).toBeUndefined();
  const failure=(fn:()=>unknown)=>{try{fn();}catch(error){return error as ExecutionError;}throw new Error('accepted');};
  expect(failure(()=>planAdpcmEncoder('adpcm_ms',1000,1,8000))).toMatchObject({code:'invalid-arguments',exitCode:234,message:'adpcm_ms: block size must be power of 2'});
  expect(failure(()=>planAdpcmEncoder('adpcm_ms',1024,3,8000))).toMatchObject({code:'unsupported-command'});
});
it('writes WAVEFORMATEX / WAVEFORMATEXTENSIBLE with the 32-byte extradata, fact and data like ff_put_wav_header',async()=>{
  const geometry=adpcmMsEncoderGeometry(32,1,8000),coded={blockAlign:32,frameSize:52,extradata:geometry.extradata};
  const packets=await collect(encodeImaWavPackets(pcmPackets([pseudo(60,4)],60),{codec:'adpcm_ms',channels:1,sampleRate:8000,blockSize:32,startPts:0n,samples:60n}));
  async function* replay(){yield* packets;}
  const output=memoryOutput();
  await muxWav(output.handle,{codec:'adpcm_ms',coded,channels:1,sampleRate:8000,channelMask:4},replay(),{sampleCount:60n,metadataProfile:'ffmpeg-9.0.2',bitexact:true,maxWriteBytes:7});
  const bytes=output.bytes(),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  expect(view.getUint32(16,true)).toBe(50);
  expect([view.getUint16(20,true),view.getUint16(22,true),view.getUint32(24,true),view.getUint32(28,true),view.getUint16(32,true),view.getUint16(34,true),view.getUint16(36,true)]).toEqual([2,1,8000,Math.floor(8000*32/52),32,4,32]);
  expect(bytes.subarray(38,70).equals(Buffer.from(geometry.extradata))).toBe(true);
  expect(bytes.subarray(70,74).toString('latin1')).toBe('fact');expect(view.getUint32(78,true)).toBe(60);
  expect(bytes.subarray(82,86).toString('latin1')).toBe('data');expect(view.getUint32(86,true)).toBe(64);expect(bytes.length).toBe(90+64);
  expect(view.getUint32(4,true)).toBe(bytes.length-8);expect(output.state().committed).toBe(true);
  const wide=memoryOutput(),stereo=adpcmMsEncoderGeometry(64,2,96000);
  await muxWav(wide.handle,{codec:'adpcm_ms',coded:{blockAlign:64,frameSize:stereo.frameSize,extradata:stereo.extradata},channels:2,sampleRate:96000,channelMask:3},(async function*(){})(),{sampleCount:0n,metadataProfile:'ffmpeg-9.0.2',bitexact:true,maxWriteBytes:64});
  const header=wide.bytes(),hv=new DataView(header.buffer,header.byteOffset,header.byteLength);
  expect([hv.getUint32(16,true),hv.getUint16(20,true),hv.getUint16(36,true),hv.getUint16(38,true),hv.getUint32(40,true),hv.getUint32(44,true)]).toEqual([72,0xfffe,54,4,3,2]);
  expect(header.subarray(60,92).equals(Buffer.from(stereo.extradata))).toBe(true);
  expect(()=>validateWavOutput({codec:'adpcm_ms',coded:{blockAlign:32,frameSize:52},channels:1,sampleRate:8000},0n)).toThrow('Invalid adpcm_ms WAV extradata');
  expect(()=>validateWavOutput({codec:'adpcm_ms',coded:{blockAlign:32,frameSize:51,extradata:geometry.extradata},channels:1,sampleRate:8000},0n)).toThrow('Invalid adpcm_ms WAV geometry');
  expect(()=>validateWavOutput({codec:'adpcm_ms',coded:{blockAlign:32,frameSize:52,extradata:new Uint8Array(32)},channels:1,sampleRate:8000},0n)).toThrow('Invalid adpcm_ms WAV extradata');
  expect(()=>validateWavOutput({codec:'adpcm_ima_wav',coded:{blockAlign:32,frameSize:57,extradata:geometry.extradata},channels:1,sampleRate:8000},0n)).toThrow('adpcm_ima_wav WAV output has no codec extradata');
  const broken=memoryOutput();
  await expect(muxWav(broken.handle,{codec:'adpcm_ms',coded,channels:1,sampleRate:8000},(async function*(){yield {...packets[1]!,pts:5n};})(),{sampleCount:60n,metadataProfile:'ffmpeg-9.0.2',maxWriteBytes:64})).rejects.toThrow('Discontinuous or invalid adpcm_ms packets');
  expect(broken.state().committed).toBe(false);
  // The written file reads back as adpcm_ms with native's block geometry and packets; wavdec ignores the fact count 60 here
  // ((64 << 3) / 60 > bits_per_coded_sample + 1) and derives 64 * 8 / 4 = 128 samples, as the pinned ffprobe reports.
  const input=await openWav(reader(bytes),{maxReadBytes:4096});
  expect(input.info).toMatchObject({codec:'adpcm_ms',channels:1,sampleRate:8000,blockAlign:32,bitsPerSample:4,durationSamples:128n});
  expect(input.info.adpcmMs).toMatchObject({blockSamples:52,decodedSamples:104n,factSamples:60n,hasMetadata:false});
  const read:MediaPacket[]=[];for await(const packet of input.packets())read.push(packet);
  expect(read.map(p=>[p.pts,p.duration,p.data.length])).toEqual([[0n,104n,64]]);
  expect((await probeImaWav(reader(bytes),new AbortController().signal,4096))?.codec).toBe('adpcm_ms');
  expect(wavAdpcmBlockSamples(input.info,13)).toBe(14);expect(wavAdpcmBlockSamples(input.info,6)).toBe(0);
});
it('refuses unsupported WAVE_FORMAT_ADPCM inputs explicitly',async()=>{
  const wav=(channels:number,blockAlign:number,bits=4)=>{
    const bytes=new Uint8Array(12+8+50+8+blockAlign),view=new DataView(bytes.buffer),text=(s:string,at:number)=>{for(let i=0;i<4;i++)bytes[at+i]=s.charCodeAt(i);};
    text('RIFF',0);view.setUint32(4,bytes.length-8,true);text('WAVE',8);text('fmt ',12);view.setUint32(16,50,true);
    view.setUint16(20,2,true);view.setUint16(22,channels,true);view.setUint32(24,8000,true);view.setUint32(28,4096,true);view.setUint16(32,blockAlign,true);view.setUint16(34,bits,true);view.setUint16(36,32,true);
    text('data',70);view.setUint32(74,blockAlign,true);return bytes;
  };
  expect((await openWav(reader(wav(2,14)),{maxReadBytes:4096})).info.adpcmMs?.blockSamples).toBe(2);
  await expect(openWav(reader(wav(3,21)),{maxReadBytes:4096})).rejects.toThrow('ADPCM MS WAV with 3 channels is not yet supported');
  await expect(openWav(reader(wav(2,13)),{maxReadBytes:4096})).rejects.toThrow('Invalid ADPCM MS WAV dimensions or block alignment');
  await expect(openWav(reader(wav(1,32,3)),{maxReadBytes:4096})).rejects.toThrow('Unsupported WAV encoding: 2/3');
});
it('prints the #extradata line in framecrc, framemd5 and framehash listings',async()=>{
  const extradata=adpcmMsEncoderGeometry(1024,1,44100).extradata,packet:MediaPacket={streamIndex:0,data:new Uint8Array(4),pts:0n,dts:0n,duration:2036n,timeBase:{num:1n,den:44100n},flags:1};
  const crc=memoryOutput();
  await muxFrameCrc(crc.handle,{codec:'adpcm_ms',sampleRate:44100,channelLayout:'mono',extradata},(async function*(){yield packet;})(),{maxWriteBytes:64,bitexact:true});
  // The pinned reference's framecrc -bitexact first line for these 32 bytes.
  expect(crc.bytes().toString('utf8').split('\n')[0]).toBe('#extradata 0:       32, 0x5ff30790');
  const md5=memoryOutput();
  await muxFrameCrc(md5.handle,{codec:'adpcm_ms',sampleRate:44100,channelLayout:'mono',extradata},(async function*(){yield packet;})(),{maxWriteBytes:64,metadataProfile:'ffmpeg-9.0.2',listing:frameHashListing('md5')});
  const lines=md5.bytes().toString('utf8').split('\n');
  expect(lines.slice(0,5)).toEqual(['#format: frame checksums','#version: 2','#hash: MD5','#extradata 0,                              32, bdfc091d5166db57a4aab9f076d702d1',lines[4]]);
  expect(lines[4]).toMatch(/^#software: Lavf/);
  const none=memoryOutput();
  await muxFrameCrc(none.handle,{codec:'adpcm_ima_wav',sampleRate:44100,channelLayout:'mono'},(async function*(){})(),{maxWriteBytes:64,bitexact:true});
  expect(none.bytes().toString('utf8')).not.toContain('#extradata');
  const bad=memoryOutput();
  await expect(muxFrameCrc(bad.handle,{codec:'adpcm_ms',sampleRate:44100,channelLayout:'mono',extradata:new Uint8Array(0)},(async function*(){})(),{maxWriteBytes:64})).rejects.toThrow('Invalid framecrc audio parameters');
});
it('routes adpcm_ms through the registry: WAV and the hash muxers accept it, the others refuse with native statuses',()=>{
  for(const name of ['wav','framecrc','framemd5','framehash','md5','hash','crc','streamhash','null'])expect(containerFormat(name)!.mux!.supports('adpcm_ms'),name).toBe(true);
  const refusal=(name:string,channels=2,sampleRate=8000)=>{const mux=containerFormat(name)!.mux!;expect(mux.supports('adpcm_ms'),name).toBe(false);return mux.refuse!('adpcm_ms',{channels,sampleRate}) as ExecutionError;};
  expect(refusal('s16le')).toMatchObject({exitCode:234,message:'s16le muxer supports only codec pcm_s16le for type audio'});
  expect(refusal('aiff')).toMatchObject({exitCode:234});expect(refusal('au')).toMatchObject({exitCode:234,message:'AU muxer: unsupported codec adpcm_ms'});
  expect(refusal('ircam')).toMatchObject({exitCode:234});expect(refusal('sox')).toMatchObject({exitCode:234});
  expect(refusal('rso',1,8000)).toMatchObject({exitCode:183});
  expect(refusal('w64')).toMatchObject({code:'unsupported-command',exitCode:1,message:'W64 output of adpcm_ms is not implemented (use WAV)'});
});
