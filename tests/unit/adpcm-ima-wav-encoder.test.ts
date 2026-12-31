import {expect,it} from 'vitest';
import {createImaWavEncoder,decodeImaWavBlock,imaWavEncoderGeometry,ImaWavEncodeError} from '@edge-ffmpeg/avcodec';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {MediaPacket,WriteHandle} from '@edge-ffmpeg/core';
import {containerFormat,muxFrameCrc,muxWav,validateWavOutput} from '@edge-ffmpeg/containers';
import {frameHashListing} from '../../packages/containers/src/hash/hash-mux.js';
import {encodeImaWavPackets,planImaWavEncoder} from '../../packages/avformat/src/ima-wav-encode-packets.js';
import {parseImaWavBlockSize} from '../../packages/avformat/src/ima-wav-encode-options.js';
import {parseArgv} from '@edge-ffmpeg/cli';

/**
 * Independent restatement of adpcmenc.c's IMA WAV block layout and adpcm_ima_compress_sample, written from the C text:
 * the step table is ff_adpcm_step_table copied as data, the difference table is restated as (2n+1) with a sign.
 */
const STEPS=[7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
function naiveEncode(frames:readonly (readonly number[])[][],blockSize:number):Uint8Array[]{
  const channels=frames[0]!.length,frameSize=(blockSize-4*channels)*2/channels+1,index=new Array<number>(channels).fill(0);
  const out:Uint8Array[]=[];
  for(const frame of frames){
    const block:number[]=[],nibbles:number[][]=[];
    for(let c=0;c<channels;c++){
      let predicted=frame[c]![0]!;const ch:number[]=[];
      block.push(predicted&0xff,(predicted>>8)&0xff,index[c]!,0);
      for(let n=1;n<frameSize;n++){
        const sample=frame[c]![n]!,delta=sample-predicted,step=STEPS[index[c]!]!;
        let magnitude=Math.floor(Math.abs(delta)*4/step);if(magnitude>7)magnitude=7;
        const negative=delta<0,code=magnitude|(negative?8:0),difference=(2*magnitude+1)*step,applied=(negative?-1:1)*Math.floor(difference/8);
        predicted+=applied;if(predicted>32767)predicted=32767;if(predicted< -32768)predicted=-32768;
        index[c]=index[c]!+(magnitude<4?-1:[2,4,6,8][magnitude-4]!);if(index[c]!<0)index[c]=0;if(index[c]!>88)index[c]=88;
        ch.push(code);
      }
      nibbles.push(ch);
    }
    for(let group=0;group<(frameSize-1)/8;group++)for(let c=0;c<channels;c++)for(let k=0;k<8;k+=2)block.push(nibbles[c]![group*8+k]!|(nibbles[c]![group*8+k+1]!<<4));
    out.push(Uint8Array.from(block));
  }
  return out;
}
function pseudo(count:number,seed:number):number[]{let state=seed>>>0||1;return Array.from({length:count},(_,n)=>{state=(Math.imul(state,1103515245)+12345)>>>0;const kind=Math.floor(n/97)%3;return kind===0?(state>>>16)-32768:kind===1?(n&4?32767:-32768):Math.round(9000*Math.sin(n/9));});}
it('derives native frame_size, block_align and bit_rate for every power-of-two block size and refuses the rest',()=>{
  for(let block=32;block<=8192;block*=2)for(const channels of [1,2]){
    const geometry=imaWavEncoderGeometry(block,channels,44100);
    expect(geometry.frameSize).toBe(channels===1?(block-4)*2+1:block-8+1);
    expect(geometry.blockAlign).toBe(block);
    expect(geometry.bitRate).toBe(BigInt(block)*8n*44100n/BigInt(geometry.frameSize));
  }
  expect(imaWavEncoderGeometry(1024,2,8000).frameSize).toBe(1017);expect(imaWavEncoderGeometry(1024,1,8000).frameSize).toBe(2041);
  expect(()=>imaWavEncoderGeometry(48,1,8000)).toThrow('block size must be power of 2');
  for(const [block,channels,rate] of [[16,1,8000],[16384,1,8000],[1024,3,8000],[1024,0,8000],[1024,1,0],[1.5,1,8000]] as const)expect(()=>imaWavEncoderGeometry(block,channels,rate)).toThrow(ImaWavEncodeError);
});
it('matches an independent restatement of the quantizer, header and channel striping across blocks',()=>{
  for(const [channels,block] of [[1,32],[2,32],[1,256],[2,1024],[2,8192]] as const){
    const frameSize=imaWavEncoderGeometry(block,channels,8000).frameSize,frames=Array.from({length:3},(_,f)=>Array.from({length:channels},(_,c)=>pseudo(frameSize,block+f*7+c)));
    const encoder=createImaWavEncoder({channels,sampleRate:8000,blockSize:block});
    const expected=naiveEncode(frames,block);
    frames.forEach((frame,f)=>expect(encoder.encodeFrame(frame.map(plane=>Int16Array.from(plane))),`${channels}/${block}/${f}`).toEqual(expected[f]));
  }
});
it('round-trips through the decoder: headers, sample count, the first sample and bounded reconstruction error',()=>{
  for(const channels of [1,2]){
    const encoder=createImaWavEncoder({channels,sampleRate:16000,blockSize:512}),frameSize=encoder.geometry.frameSize;
    const planes=Array.from({length:channels},(_,c)=>Int16Array.from({length:frameSize},(_,n)=>Math.round(6000*Math.sin(n/(7+c)))));
    encoder.encodeFrame(planes);const second=encoder.encodeFrame(planes);
    const decoded=decodeImaWavBlock({streamIndex:0,data:second,pts:0n,dts:0n,duration:null,timeBase:{num:1n,den:16000n},flags:1},{channels,sampleRate:16000,bitsPerCode:4,blockAlign:512},{maxFrameBytes:1<<20});
    expect(decoded.bytesConsumed).toBe(512);expect(decoded.frame.samples).toBe(frameSize);
    for(let c=0;c<channels;c++){
      const out=new Int16Array(decoded.frame.planes[c]!.buffer.slice(decoded.frame.planes[c]!.byteOffset,decoded.frame.planes[c]!.byteOffset+frameSize*2));
      expect(out[0]).toBe(planes[c]![0]);
      let error=0;for(let n=0;n<frameSize;n++)error=Math.max(error,Math.abs(out[n]!-planes[c]![n]!));
      expect(error).toBeLessThan(1200);
    }
  }
});
it('owns its output, validates frame shape and honours cancellation',()=>{
  const encoder=createImaWavEncoder({channels:1,sampleRate:8000,blockSize:32}),plane=new Int16Array(57);
  const first=encoder.encodeFrame([plane]);expect(encoder.encodeFrame([plane])).not.toBe(first);
  expect(()=>encoder.encodeFrame([new Int16Array(56)])).toThrow(ImaWavEncodeError);
  expect(()=>encoder.encodeFrame([plane,plane])).toThrow(ImaWavEncodeError);
  const controller=new AbortController(),reason=new Error('stop');controller.abort(reason);
  expect(()=>encoder.encodeFrame([plane],controller.signal)).toThrow(reason);
});
it('parses -block_size as av_opt_set does: expressions, constants, llrint and native statuses',()=>{
  for(const [text,value] of [['1024',1024],['0x100',256],['1e3',1000],['max',8192],['min',32],['default',1024],['default*2',2048],['511.5',512],['512.5',512],['32.4',32]] as const)expect(parseImaWavBlockSize(text,'darwin-arm64'),text).toBe(value);
  const failure=(text:string)=>{try{parseImaWavBlockSize(text,'darwin-arm64');}catch(error){return error as ExecutionError;}throw new Error('accepted '+text);};
  expect(failure('abc')).toMatchObject({code:'invalid-arguments',exitCode:234});
  expect(failure('16')).toMatchObject({code:'invalid-arguments',exitCode:222,message:"Value 16.000000 for parameter 'block_size' out of range [32 - 8192]"});
  expect(failure('max+1')).toMatchObject({exitCode:222});expect(failure('none')).toMatchObject({exitCode:222});expect(failure('all')).toMatchObject({exitCode:222});
  for(const text of ['0/0','nan','sqrt(-1)'])expect(failure(text),text).toMatchObject({code:'invalid-arguments',exitCode:234,message:`Unable to parse "block_size" option value "${text}"`});
  expect(()=>planImaWavEncoder(1000,1,8000)).toThrow(expect.objectContaining({exitCode:234}));
  expect(()=>planImaWavEncoder(1024,3,8000)).toThrow(expect.objectContaining({code:'unsupported-command'}));
  expect(parseArgv(['-i','a','-block_size:a','512','b']).outputs[0]!.options).toEqual([{name:'-block_size:a',value:'512'}]);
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
it('regroups PCM chunks into frame_size blocks, pads the last frame with silence and marks it with skip-samples side data',async()=>{
  const channels=2,samples=[pseudo(60,1),pseudo(60,2)];
  const packets=await collect(encodeImaWavPackets(pcmPackets(samples,7),{channels,sampleRate:8000,blockSize:32,startPts:0n,samples:60n}));
  expect(packets.map(p=>[p.pts,p.dts,p.duration,p.data.length,p.flags])).toEqual([[0n,0n,25n,32,1],[25n,25n,25n,32,1],[50n,50n,10n,32,1]]);
  expect(packets[0]!.sideData).toBeUndefined();
  expect(packets[2]!.sideData).toEqual([{type:'skip_samples',data:Uint8Array.from([0,0,0,0,15,0,0,0,0,0])}]);
  const reference=createImaWavEncoder({channels,sampleRate:8000,blockSize:32});
  const frame=(start:number,length:number)=>samples.map(plane=>{const out=new Int16Array(25);out.set(plane.slice(start,start+length));return out;});
  expect(packets.map(p=>p.data)).toEqual([reference.encodeFrame(frame(0,25)),reference.encodeFrame(frame(25,25)),reference.encodeFrame(frame(50,10))]);
  const exact=await collect(encodeImaWavPackets(pcmPackets([pseudo(50,3)],50),{channels:1,sampleRate:8000,blockSize:32,startPts:0n,samples:50n}));
  expect(exact.map(p=>p.duration)).toEqual([50n]);expect(exact[0]!.sideData).toEqual([{type:'skip_samples',data:Uint8Array.from([0,0,0,0,7,0,0,0,0,0])}]);
  expect(await collect(encodeImaWavPackets(pcmPackets([[]],1),{channels:1,sampleRate:8000,blockSize:32,startPts:0n,samples:0n}))).toEqual([]);
  await expect(collect(encodeImaWavPackets(pcmPackets([pseudo(10,1)],5),{channels:1,sampleRate:8000,blockSize:32,startPts:0n,samples:9n}))).rejects.toThrow('exceeds the planned sample count');
  await expect(collect(encodeImaWavPackets(pcmPackets([pseudo(10,1)],5),{channels:1,sampleRate:8000,blockSize:32,startPts:0n,samples:11n}))).rejects.toThrow('differs from its planned sample count');
});
function memoryOutput(){const chunks:Uint8Array[]=[];let committed=false,aborted:unknown=null;const handle:WriteHandle={async write(chunk){chunks.push(chunk.slice());},async commit(){committed=true;},async abort(reason){aborted=reason;}};return {handle,bytes:()=>Buffer.concat(chunks),state:()=>({committed,aborted})};}
it('writes the WAVEFORMATEX header, wSamplesPerBlock, fact and data like ff_put_wav_header and wavenc',async()=>{
  const packets=await collect(encodeImaWavPackets(pcmPackets([pseudo(60,4)],60),{channels:1,sampleRate:8000,blockSize:32,startPts:0n,samples:60n}));
  async function* replay(){yield* packets;}
  const output=memoryOutput();
  await muxWav(output.handle,{codec:'adpcm_ima_wav',coded:{blockAlign:32,frameSize:57},channels:1,sampleRate:8000,channelMask:4},replay(),{sampleCount:60n,metadataProfile:'ffmpeg-9.0.2',bitexact:true,maxWriteBytes:7});
  const bytes=output.bytes(),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  expect(bytes.subarray(12,16).toString('latin1')).toBe('fmt ');expect(view.getUint32(16,true)).toBe(20);
  expect([view.getUint16(20,true),view.getUint16(22,true),view.getUint32(24,true),view.getUint32(28,true),view.getUint16(32,true),view.getUint16(34,true),view.getUint16(36,true),view.getUint16(38,true)]).toEqual([0x11,1,8000,Math.floor(8000*32/57),32,4,2,57]);
  expect(bytes.subarray(40,44).toString('latin1')).toBe('fact');expect(view.getUint32(48,true)).toBe(60);
  expect(bytes.subarray(52,56).toString('latin1')).toBe('data');expect(view.getUint32(56,true)).toBe(64);expect(bytes.length).toBe(60+64);
  expect(view.getUint32(4,true)).toBe(bytes.length-8);expect(output.state().committed).toBe(true);
  // Above 48 kHz: WAVEFORMATEXTENSIBLE, cbSize 24, the IMA GUID, then wSamplesPerBlock.
  const wide=memoryOutput();
  await muxWav(wide.handle,{codec:'adpcm_ima_wav',coded:{blockAlign:32,frameSize:57},channels:1,sampleRate:96000,channelMask:4},(async function*(){})(),{sampleCount:0n,metadataProfile:'ffmpeg-9.0.2',bitexact:true,maxWriteBytes:64});
  const header=wide.bytes(),hv=new DataView(header.buffer,header.byteOffset,header.byteLength);
  expect([hv.getUint32(16,true),hv.getUint16(20,true),hv.getUint16(36,true),hv.getUint16(38,true),hv.getUint32(40,true),hv.getUint32(44,true),hv.getUint16(60,true)]).toEqual([42,0xfffe,24,4,4,0x11,57]);
  expect(hv.getUint32(70,true)).toBe(1);// zero packets: native's fact count wraps to 1
  expect(()=>validateWavOutput({codec:'adpcm_ima_wav',coded:{blockAlign:48,frameSize:89},channels:1,sampleRate:8000},0n)).toThrow('Invalid adpcm_ima_wav WAV geometry');
  expect(()=>validateWavOutput({codec:'adpcm_ima_wav',channels:1,sampleRate:8000} as unknown as Parameters<typeof validateWavOutput>[0],0n)).toThrow('Invalid adpcm_ima_wav WAV geometry');
  expect(()=>validateWavOutput({codec:'pcm_s16le',coded:{blockAlign:32,frameSize:57},channels:1,sampleRate:8000} as Parameters<typeof validateWavOutput>[0],0n)).toThrow('PCM WAV output has no coded geometry');
  // A discontinuous packet aborts the transaction.
  const broken=memoryOutput();
  await expect(muxWav(broken.handle,{codec:'adpcm_ima_wav',coded:{blockAlign:32,frameSize:57},channels:1,sampleRate:8000},(async function*(){yield {...packets[1]!,pts:5n};})(),{sampleCount:60n,metadataProfile:'ffmpeg-9.0.2',maxWriteBytes:64})).rejects.toThrow('Discontinuous or invalid adpcm_ima_wav packets');
  expect(broken.state().committed).toBe(false);expect(broken.state().aborted).not.toBeNull();
});
it('prints skip-samples side data in framecrc and framehash rows',async()=>{
  const packet:MediaPacket={streamIndex:0,data:new Uint8Array(32),pts:57n,dts:57n,duration:3n,timeBase:{num:1n,den:8000n},flags:1,sideData:[{type:'skip_samples',data:Uint8Array.from([0,0,0,0,54,0,0,0,0,0])}]};
  const crc=memoryOutput();
  await muxFrameCrc(crc.handle,{codec:'adpcm_ima_wav',sampleRate:8000,channelLayout:'mono'},(async function*(){yield packet;})(),{maxWriteBytes:64,bitexact:true});
  // Adler-32 (seed 0) of ten bytes [0,0,0,0,54,0,0,0,0,0]: a = 54, b = 6 * 54.
  expect(crc.bytes().toString('utf8').split('\n').at(-2)).toBe(`0,         57,         57,        3,       32, 0x00000000, S=1, Skip Samples,       10, 0x${(6*54*65536+54).toString(16).padStart(8,'0')}`);
  const hash=memoryOutput();
  await muxFrameCrc(hash.handle,{codec:'adpcm_ima_wav',sampleRate:8000,channelLayout:'mono'},(async function*(){yield packet;})(),{maxWriteBytes:64,bitexact:true,listing:frameHashListing('crc32')});
  expect(hash.bytes().toString('utf8')).toMatch(/\n0,         57,         57,        3,       32, [0-9a-f]{8}, S=1,       10, [0-9a-f]{8}\n$/);
  const bad=memoryOutput();
  await expect(muxFrameCrc(bad.handle,{codec:'adpcm_ima_wav',sampleRate:8000,channelLayout:'mono'},(async function*(){yield {...packet,sideData:[{type:'palette',data:new Uint8Array(1)}]} as unknown as MediaPacket;})(),{maxWriteBytes:64})).rejects.toThrow('Invalid framecrc packet side data');
});
it('routes adpcm_ima_wav through the registry: WAV and the hash muxers accept it, the others refuse with native statuses',()=>{
  const accepts=['wav','framecrc','framemd5','framehash','md5','hash','crc','streamhash','null'];
  for(const name of accepts)expect(containerFormat(name)!.mux!.supports('adpcm_ima_wav'),name).toBe(true);
  const refusal=(name:string,channels=2,sampleRate=8000)=>{const mux=containerFormat(name)!.mux!;expect(mux.supports('adpcm_ima_wav'),name).toBe(false);return mux.refuse!('adpcm_ima_wav',{channels,sampleRate}) as ExecutionError;};
  expect(refusal('s16le')).toMatchObject({exitCode:234,message:'s16le muxer supports only codec pcm_s16le for type audio'});
  expect(refusal('mulaw')).toMatchObject({exitCode:234,message:'mulaw muxer supports only codec pcm_mulaw for type audio'});
  expect(refusal('aiff')).toMatchObject({exitCode:234});expect(refusal('au')).toMatchObject({exitCode:234});
  expect(refusal('ircam')).toMatchObject({exitCode:234});expect(refusal('sox')).toMatchObject({exitCode:234});
  expect(refusal('rso')).toMatchObject({exitCode:183,message:'RSO only supports mono'});
  expect(refusal('rso',1,65536)).toMatchObject({exitCode:183,message:'Sample rate must be < 65536'});
  expect(refusal('rso',1,8000)).toMatchObject({exitCode:176});
  expect(refusal('w64')).toMatchObject({code:'unsupported-command',exitCode:1});
  // PCM refusals keep their previous messages.
  expect(containerFormat('s16le')!.mux!.refuse!('pcm_u8',{channels:1,sampleRate:8000}).message).toBe('Raw PCM mux format must match the selected codec');
});
