import {expect,it} from 'vitest';
import {AdpcmCodecError,adpcmEncoderGeometry,adpcmPacketSamples,createAdpcmDecoder,createAdpcmEncoder,createImaWavEncoder} from '@edge-ffmpeg/avcodec';
import type {ExecutionError,MediaPacket,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {buildMovVariant,flvAudioFlags,muxAiffImaQt,muxWav,openAiffImaQt,openWav,validateAiffImaQtOutput,validateWavOutput,containerFormat} from '@edge-ffmpeg/containers';
import {encodeImaWavPackets,planAdpcmEncoder} from '../../packages/avformat/src/ima-wav-encode-packets.js';
import {probeImaWav} from '../../packages/avformat/src/ima-wav-probe.js';
import {decodeAdpcmAudioFrames} from '../../packages/avformat/src/adpcm-decode.js';
import {adpcmImaQtMovRequested} from '../../packages/avformat/src/adpcm-ima-qt-mov.js';
import {parseArgv} from '@edge-ffmpeg/cli';
import {ResourceContext} from '@edge-ffmpeg/core';

/**
 * Independent restatements of adpcmenc.c (adpcm_ima_qt_compress_sample, adpcm_ima_compress_sample,
 * adpcm_yamaha_compress_sample and the ADPCM_IMA_QT / ADPCM_SWF / ADPCM_YAMAHA frame layouts) and adpcm.c
 * (ff_adpcm_ima_qt_expand_nibble with the block-header predictor rule, adpcm_yamaha_expand_nibble and adpcm_swf_decode),
 * written from the C text with plain helpers and the adpcm_data.c tables copied as data.
 */
const STEP=[7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
const INDEX=[-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8],DIFF=[1,3,5,7,9,11,13,15,-1,-3,-5,-7,-9,-11,-13,-15],SCALE=[230,230,230,230,307,409,512,614,230,230,230,230,307,409,512,614];
const SWF_TABLES=[[-1,2],[-1,-1,2,4],[-1,-1,-1,-1,2,4,6,8],[-1,-1,-1,-1,-1,-1,-1,-1,1,2,4,6,8,10,13,16]];
const cdiv=(a:number,b:number)=>{const q=Math.floor(Math.abs(a)/Math.abs(b));return (a<0)!==(b<0)?-q:q;};
const sat16=(v:number)=>Math.min(32767,Math.max(-32768,v)),clamp=(v:number,lo:number,hi:number)=>Math.min(hi,Math.max(lo,v));
class Bits {bits:number[]=[];put(n:number,v:number){for(let i=n-1;i>=0;i--)this.bits.push((v>>i)&1);}bytes(size:number){const out=new Uint8Array(size);this.bits.forEach((b,i)=>{if(b)out[i>>3]=out[i>>3]!|(128>>(i&7));});return out;}}
function naiveQtEncode(frames:number[][][]):Uint8Array[]{
  const channels=frames[0]!.length,prev=new Array<number>(channels).fill(0),idx=new Array<number>(channels).fill(0);
  const code=(c:number,sample:number)=>{
    let delta=sample-prev[c]!,step=STEP[idx[c]!]!,nib=delta<0?8:0;delta=Math.abs(delta);let diff=delta+(step>>3);
    for(const bit of [4,2,1]){if(delta>=step){nib|=bit;delta-=step;}step>>=1;}
    diff-=delta;prev[c]=sat16(nib&8?prev[c]!-diff:prev[c]!+diff);idx[c]=clamp(idx[c]!+INDEX[nib]!,0,88);return nib;
  };
  return frames.map(frame=>{const pb=new Bits();for(let c=0;c<channels;c++){pb.put(9,(prev[c]!&0xffff)>>7);pb.put(7,idx[c]!);for(let i=0;i<64;i+=2){const t1=code(c,frame[c]![i]!),t2=code(c,frame[c]![i+1]!);pb.put(4,t2);pb.put(4,t1);}}return pb.bytes(34*channels);});
}
function naiveQtDecode(blocks:Uint8Array[],channels:number):number[][]{
  const pred=new Array<number>(channels).fill(0),idx=new Array<number>(channels).fill(0),out=Array.from({length:channels},()=>[] as number[]);
  for(const block of blocks){let at=0;for(let c=0;c<channels;c++){
    const header=((block[at]!<<8|block[at+1]!)<<16)>>16;at+=2;const si=header&0x7f,p=header&~0x7f;
    if(idx[c]!==si||Math.abs(p-pred[c]!)>0x7f){idx[c]=si;pred[c]=p;}
    if(idx[c]!>88)throw new Error('step');
    for(let m=0;m<32;m++){const byte=block[at++]!;for(const nib of [byte&15,byte>>4]){const step=STEP[idx[c]!]!;let d=step>>3;if(nib&4)d+=step;if(nib&2)d+=step>>1;if(nib&1)d+=step>>2;pred[c]=sat16(nib&8?pred[c]!-d:pred[c]!+d);idx[c]=clamp(idx[c]!+INDEX[nib]!,0,88);out[c]!.push(pred[c]!);}}
  }}
  return out;
}
function naiveYamahaEncode(interleaved:number[],channels:number,frameSize:number):Uint8Array[]{
  const pred=new Array<number>(channels).fill(0),step=new Array<number>(channels).fill(0),out:Uint8Array[]=[];
  const code=(c:number,s:number)=>{if(!step[c]){pred[c]=0;step[c]=127;}const d=s-pred[c]!,nib=Math.min(7,cdiv(Math.abs(d)*4,step[c]!))+(d<0?8:0);pred[c]=sat16(pred[c]!+cdiv(step[c]!*DIFF[nib]!,8));step[c]=clamp(Math.floor(step[c]!*SCALE[nib]!/256),127,24576);return nib;};
  for(let at=0;at<interleaved.length;at+=frameSize*channels){const frame=interleaved.slice(at,at+frameSize*channels);const bytes:number[]=[];for(let n=0;n<frame.length;n+=2)bytes.push(code(0,frame[n]!)|code(channels-1,frame[n+1]!)<<4);out.push(Uint8Array.from(bytes));}
  return out;
}
function naiveYamahaDecode(data:Uint8Array,channels:number,state:{pred:number[];step:number[]}):number[]{
  const out:number[]=[],expand=(c:number,nib:number)=>{if(!state.step[c]){state.pred[c]=0;state.step[c]=127;}state.pred[c]=sat16(state.pred[c]!+cdiv(state.step[c]!*DIFF[nib]!,8));state.step[c]=clamp(Math.floor(state.step[c]!*SCALE[nib]!/256),127,24576);out.push(state.pred[c]!);};
  for(const byte of data){expand(0,byte&15);expand(channels-1,byte>>4);}
  return out;
}
function naiveSwfEncode(interleaved:number[],channels:number):Uint8Array[]{
  const prev=new Array<number>(channels).fill(0),idx=new Array<number>(channels).fill(0),out:Uint8Array[]=[];
  const code=(c:number,s:number)=>{const d=s-prev[c]!,step=STEP[idx[c]!]!,nib=Math.min(7,cdiv(Math.abs(d)*4,step))+(d<0?8:0);prev[c]=sat16(prev[c]!+cdiv(step*DIFF[nib]!,8));idx[c]=clamp(idx[c]!+INDEX[nib]!,0,88);return nib;};
  for(let at=0;at<interleaved.length;at+=4096*channels){
    const frame=interleaved.slice(at,at+4096*channels),pb=new Bits();pb.put(2,2);
    for(let c=0;c<channels;c++){idx[c]=clamp(idx[c]!,0,63);pb.put(16,frame[c]!&0xffff);pb.put(6,idx[c]!);prev[c]=frame[c]!;}
    for(let i=1;i<4096;i++)for(let c=0;c<channels;c++)pb.put(4,code(c,frame[i*channels+c]!));
    out.push(pb.bytes(Math.floor((2+channels*(22+4*4095)+7)/8)));
  }
  return out;
}
function naiveSwfDecode(data:Uint8Array,channels:number):number[]{
  const size=data.length*8;let pos=0;const get=(n:number)=>{let v=0;for(let i=0;i<n;i++){v=v*2+((data[pos>>3]!>>(7-(pos&7)))&1);pos++;}return v;};
  const bits=get(2)+2,table=SWF_TABLES[bits-2]!,k0=1<<(bits-2),sign=1<<(bits-1),pred:number[]=[],idx:number[]=[],out:number[]=[];
  while(pos<=size-22*channels){
    for(let c=0;c<channels;c++){const v=get(16);pred[c]=v>=32768?v-65536:v;out.push(pred[c]!);idx[c]=get(6);}
    for(let n=0;pos<=size-bits*channels&&n<4095;n++)for(let c=0;c<channels;c++){
      const delta=get(bits);let step=STEP[idx[c]!]!,vp=0;for(let k=k0;k;k>>=1){if(delta&k)vp+=step;step>>=1;}vp+=step;
      pred[c]=delta&sign?pred[c]!-vp:pred[c]!+vp;idx[c]=clamp(idx[c]!+table[delta&~sign]!,0,88);pred[c]=sat16(pred[c]!);out.push(pred[c]!);
    }
  }
  return out;
}
function pseudo(count:number,seed:number):number[]{let state=seed>>>0||1;return Array.from({length:count},(_,n)=>{state=(Math.imul(state,1103515245)+12345)>>>0;const kind=Math.floor(n/97)%4;return kind===0?(state>>>16)-32768:kind===1?(n&4?32767:-32768):kind===2?Math.round(9000*Math.sin(n/9)):(state>>>24)-128;});}
const planes=(channels:number,count:number,seed:number)=>Array.from({length:channels},(_,c)=>pseudo(count,seed+c*7));
const interleave=(p:number[][])=>{const out:number[]=[];for(let n=0;n<p[0]!.length;n++)for(const plane of p)out.push(plane[n]!);return out;};
const frameOf=(p:number[][],start:number,size:number)=>p.map(plane=>{const out=new Int16Array(size);out.set(plane.slice(start,start+size));return out;});

it('derives native frame_size and block_align, and refuses non-power-of-two adpcm_yamaha block sizes',()=>{
  for(const channels of [1,2]){
    expect(adpcmEncoderGeometry('adpcm_ima_qt',channels)).toEqual({frameSize:64,blockAlign:34*channels});
    expect(adpcmEncoderGeometry('adpcm_swf',channels)).toEqual({frameSize:4096,blockAlign:channels===1?2051:4101});
    for(let block=32;block<=8192;block*=2)expect(adpcmEncoderGeometry('adpcm_yamaha',channels,block)).toEqual({frameSize:block*2/channels,blockAlign:block});
    expect(()=>adpcmEncoderGeometry('adpcm_yamaha',channels,48)).toThrow('block size must be power of 2');
  }
  expect(()=>adpcmEncoderGeometry('adpcm_yamaha',1,16)).toThrow(AdpcmCodecError);
  expect(()=>adpcmEncoderGeometry('adpcm_ima_qt',3)).toThrow('adpcm_ima_qt encodes mono or stereo only');
  const failure=(fn:()=>unknown)=>{try{fn();}catch(error){return error as ExecutionError;}throw new Error('accepted');};
  expect(failure(()=>planAdpcmEncoder('adpcm_yamaha',1000,2,8000))).toMatchObject({code:'invalid-arguments',exitCode:234,message:'adpcm_yamaha: block size must be power of 2'});
  expect(planAdpcmEncoder('adpcm_ima_qt',1000,2,8000)).toEqual({frameSize:64,blockAlign:68});
  expect(failure(()=>planAdpcmEncoder('adpcm_swf',1024,3,22050))).toMatchObject({code:'unsupported-command'});
});

it('encodes adpcm_ima_qt, adpcm_swf and adpcm_yamaha like the independent restatement, state carried across packets',()=>{
  for(const channels of [1,2]){
    const qt=createAdpcmEncoder({codec:'adpcm_ima_qt',channels}),source=planes(channels,64*9,channels);
    const frames=Array.from({length:9},(_,i)=>source.map(plane=>plane.slice(i*64,i*64+64)));
    expect(frames.map(frame=>qt.encodeFrame(frame.map(plane=>Int16Array.from(plane))))).toEqual(naiveQtEncode(frames));
    for(const block of [32,256,1024]){
      const yamaha=createAdpcmEncoder({codec:'adpcm_yamaha',channels,blockSize:block}),frameSize=block*2/channels,data=planes(channels,frameSize*4,block+channels);
      expect(Array.from({length:4},(_,i)=>yamaha.encodeFrame(frameOf(data,i*frameSize,frameSize)))).toEqual(naiveYamahaEncode(interleave(data),channels,frameSize));
    }
    const swf=createAdpcmEncoder({codec:'adpcm_swf',channels}),swfData=planes(channels,4096*3,11+channels);
    expect(Array.from({length:3},(_,i)=>swf.encodeFrame(frameOf(swfData,i*4096,4096)))).toEqual(naiveSwfEncode(interleave(swfData),channels));
  }
  // adpcm_swf and adpcm_ima_wav share adpcm_ima_compress_sample: the same nibble stream for the same mono samples.
  const mono=pseudo(4096,5),wav=createImaWavEncoder({channels:1,sampleRate:8000,blockSize:2048}),swf=createAdpcmEncoder({codec:'adpcm_swf',channels:1});
  expect(wav.geometry.frameSize).toBe(4089);
  expect(swf.encodeFrame([Int16Array.from(mono)]).length).toBe(2051);
  const controller=new AbortController();controller.abort(new Error('stop'));
  expect(()=>swf.encodeFrame([new Int16Array(4096)],controller.signal)).toThrow('stop');
  expect(()=>swf.encodeFrame([new Int16Array(4095)])).toThrow('adpcm_swf frames must hold frame_size samples per channel');
});

it('decodes like the independent restatement, including the adpcm_ima_qt predictor reuse rule and adpcm_swf code sizes',()=>{
  let state=12345;const rand=()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state>>>24;};
  for(const channels of [1,2]){
    // Random blocks: step indices 0..88 and repeated headers whose predictor stays within 0x7f (the state is kept).
    const blocks:Uint8Array[]=[];
    for(let b=0;b<40;b++){
      const block=Uint8Array.from({length:34*channels},rand);
      for(let c=0;c<channels;c++){const index=b%3===2?(blocks.at(-1)![c*34+1]!&0x7f):rand()%89;block[c*34+1]=(block[c*34+1]!&0x80)|index;if(b%3===2){block[c*34]=blocks.at(-1)![c*34]!;}}
      blocks.push(block);
    }
    const decoder=createAdpcmDecoder({codec:'adpcm_ima_qt',channels}),expected=naiveQtDecode(blocks,channels);
    const actual=Array.from({length:channels},()=>[] as number[]);
    for(const block of blocks){const out=decoder.decode(block);expect(out.count).toBe(64);expect(out.consumed).toBe(34*channels);for(let n=0;n<64;n++)for(let c=0;c<channels;c++)actual[c]!.push(out.samples[n*channels+c]!);}
    expect(actual).toEqual(expected);
    const invalid=Uint8Array.from({length:34*channels},()=>0);invalid[1]=89;
    expect(()=>createAdpcmDecoder({codec:'adpcm_ima_qt',channels}).decode(invalid)).toThrow('ERROR: step_index[0] = 89');
    // A packet of several blocks is consumed one block per call (decode.c resubmits the rest).
    expect(createAdpcmDecoder({codec:'adpcm_ima_qt',channels}).decode(Uint8Array.from({length:34*channels*3},()=>0)).consumed).toBe(34*channels);
    expect(()=>createAdpcmDecoder({codec:'adpcm_ima_qt',channels}).decode(new Uint8Array(34*channels-1))).toThrow('invalid number of samples in packet');
    // adpcm_yamaha keeps its state across packets.
    const yamaha=createAdpcmDecoder({codec:'adpcm_yamaha',channels}),naive={pred:[0,0],step:[0,0]};
    for(const length of [1,7,512,33]){const packet=Uint8Array.from({length},rand),out=yamaha.decode(packet);expect(out.count).toBe(Math.trunc(length*2/channels));expect(Array.from(out.samples)).toEqual(naiveYamahaDecode(packet,channels,naive));}
    // adpcm_swf: 2- to 5-bit codes, whole and partial blocks.
    for(const bits of [2,3,4,5])for(const length of [3,200,2051,4101,8300]){
      const packet=Uint8Array.from({length},rand);packet[0]=(packet[0]!&0x3f)|((bits-2)<<6);
      const expected=naiveSwfDecode(packet,channels),count=adpcmPacketSamples('adpcm_swf',packet,channels);
      expect(count*channels).toBe(expected.length);
      if(!count){expect(()=>createAdpcmDecoder({codec:'adpcm_swf',channels}).decode(packet)).toThrow('invalid number of samples in packet');continue;}
      const out=createAdpcmDecoder({codec:'adpcm_swf',channels}).decode(packet);
      expect(Array.from(out.samples)).toEqual(expected);expect(out.consumed).toBe(length);
    }
  }
  expect(()=>createAdpcmDecoder({codec:'adpcm_yamaha',channels:3})).toThrow('Invalid number of channels');
  expect(()=>createAdpcmDecoder({codec:'adpcm_yamaha',channels:1,maxSamples:10}).decode(new Uint8Array(6))).toThrow('allocation limit');
});

it('round-trips with bounded error',()=>{
  const source=pseudo(8192,3).map(v=>Math.round(v/4));
  for(const codec of ['adpcm_ima_qt','adpcm_swf','adpcm_yamaha'] as const){
    const encoder=createAdpcmEncoder({codec,channels:1,blockSize:1024}),decoder=createAdpcmDecoder({codec,channels:1}),size=encoder.geometry.frameSize,decoded:number[]=[];
    for(let at=0;at<source.length;at+=size){let packet=encoder.encodeFrame([Int16Array.from({length:size},(_,i)=>source[at+i]??0)]);while(packet.length){const out=decoder.decode(packet);decoded.push(...out.samples);packet=packet.subarray(out.consumed);}}
    let error=0;for(let n=0;n<source.length;n++)error+=Math.abs(decoded[n]!-source[n]!);
    expect(error/source.length,codec).toBeLessThan(3000);
  }
});

function pcmPackets(samples:readonly number[][],chunk:number,rate=22050):AsyncIterable<MediaPacket>{
  return (async function*(){
    const channels=samples.length,count=samples[0]!.length;
    for(let start=0;start<count;start+=chunk){
      const n=Math.min(chunk,count-start),data=new Uint8Array(n*channels*2),view=new DataView(data.buffer);
      for(let i=0;i<n;i++)for(let c=0;c<channels;c++)view.setInt16((i*channels+c)*2,samples[c]![start+i]!,true);
      yield {streamIndex:0,data,pts:BigInt(start),dts:BigInt(start),duration:BigInt(n),timeBase:{num:1n,den:BigInt(rate)},flags:1};
    }
  })();
}
async function collect(packets:AsyncIterable<MediaPacket>){const list:MediaPacket[]=[];for await(const packet of packets)list.push(packet);return list;}
function memoryOutput(){const chunks:Uint8Array[]=[];let committed=false;const handle:WriteHandle={async write(chunk){chunks.push(chunk.slice());},async commit(){committed=true;},async abort(){}};return {handle,bytes:()=>Buffer.concat(chunks),committed:()=>committed};}
const reader=(bytes:Uint8Array):ReadHandle=>({size:BigInt(bytes.length),async readAt(offset:bigint,length:number){return bytes.slice(Number(offset),Number(offset)+length);}});

it('frames the encoders like encode.c: silence-padded last frame with its real duration and skip samples',async()=>{
  const samples=planes(2,4200,9);
  const packets=await collect(encodeImaWavPackets(pcmPackets(samples,333),{codec:'adpcm_swf',channels:2,sampleRate:22050,blockSize:1024,startPts:0n,samples:4200n}));
  expect(packets.map(p=>[p.pts,p.duration,p.data.length])).toEqual([[0n,4096n,4101],[4096n,104n,4101]]);
  expect(packets[1]!.sideData).toEqual([{type:'skip_samples',data:Uint8Array.from([0,0,0,0,152,15,0,0,0,0])}]);
  expect(packets.map(p=>p.data)).toEqual(naiveSwfEncode([...interleave(samples),...new Array<number>((8192-4200)*2).fill(0)],2));
  const qt=await collect(encodeImaWavPackets(pcmPackets([pseudo(130,2)],50),{codec:'adpcm_ima_qt',channels:1,sampleRate:22050,blockSize:1024,startPts:0n,samples:130n}));
  expect(qt.map(p=>[p.pts,p.duration,p.data.length])).toEqual([[0n,64n,34],[64n,64n,34],[128n,2n,34]]);
});

it('writes the adpcm_yamaha WAV header, the AIFF-C ima4 header and the MOV ima4 sample entry like the native muxers',async()=>{
  // ff_put_wav_header: tag 0x20, block_align = block_size, 4 bits, cbSize 0, bytespersec = the default 128000 bit_rate / 8.
  const yamaha=await collect(encodeImaWavPackets(pcmPackets([pseudo(100,1)],100),{codec:'adpcm_yamaha',channels:1,sampleRate:8000,blockSize:32,startPts:0n,samples:100n}));
  const out=memoryOutput();
  await muxWav(out.handle,{codec:'adpcm_yamaha',coded:{blockAlign:32,frameSize:64},channels:1,sampleRate:8000,channelMask:4},(async function*(){yield* yamaha;})(),{sampleCount:100n,metadataProfile:'ffmpeg-9.0.2',bitexact:true,maxWriteBytes:9});
  const wav=out.bytes(),view=new DataView(wav.buffer,wav.byteOffset,wav.byteLength);
  expect([view.getUint32(16,true),view.getUint16(20,true),view.getUint16(22,true),view.getUint32(24,true),view.getUint32(28,true),view.getUint16(32,true),view.getUint16(34,true),view.getUint16(36,true)]).toEqual([18,0x20,1,8000,16000,32,4,0]);
  expect(wav.subarray(38,42).toString('latin1')).toBe('fact');expect(view.getUint32(46,true)).toBe(100);
  expect(wav.subarray(50,54).toString('latin1')).toBe('data');expect(view.getUint32(54,true)).toBe(64);expect(out.committed()).toBe(true);
  expect(()=>validateWavOutput({codec:'adpcm_yamaha',coded:{blockAlign:48,frameSize:96},channels:1,sampleRate:8000},0n)).toThrow('Invalid adpcm_yamaha WAV geometry');
  // The demuxer reads it back: wavdec's exact-bits duration and ff_pcm_default_packet_size grouping.
  const opened=await openWav(reader(wav),{maxReadBytes:64});
  expect(opened.info).toMatchObject({codec:'adpcm_yamaha',channels:1,sampleRate:8000,blockAlign:32,durationSamples:128n});
  expect(opened.info.adpcmYamaha).toMatchObject({packetBytes:256,factSamples:100n});
  expect((await probeImaWav(reader(wav),new AbortController().signal,64))?.adpcmYamaha).toBeDefined();
  // aiffenc.c: AIFC, FVER, COMM of 24 bytes with the block count, 4 bits and 'ima4', then SSND.
  const qt=await collect(encodeImaWavPackets(pcmPackets(planes(2,130,1),130),{codec:'adpcm_ima_qt',channels:2,sampleRate:44100,blockSize:1024,startPts:0n,samples:130n}));
  const aiff=memoryOutput();
  await muxAiffImaQt(aiff.handle,{channels:2,sampleRate:44100,blockAlign:68,frameSize:64},(async function*(){yield* qt;})(),{sampleCount:130n,maxWriteBytes:5});
  const bytes=aiff.bytes();
  expect(bytes.subarray(0,72).toString('hex')).toBe('464f524d0000010c41494643'+'4656455200000004a2805140'+'434f4d4d00000018000200000003000440'+'0eac44000000000000'+'696d61340000'+'53534e44000000d4'+'0000000000000000');
  expect(bytes.length).toBe(72+3*68);
  expect(()=>validateAiffImaQtOutput({channels:2,sampleRate:44100,blockAlign:64,frameSize:64},1n)).toThrow('Invalid AIFF adpcm_ima_qt output parameters');
  expect(await openAiffImaQt(reader(bytes),{maxReadBytes:16})).toEqual({channels:2,sampleRate:44100,blockAlign:68,frames:3n,dataOffset:72n,dataBytes:204n,metadata:false});
  expect(await openAiffImaQt(reader(Uint8Array.from(Buffer.from('FORM\0\0\0\x04AIFF','latin1'))),{maxReadBytes:16})).toBeNull();
  const truncated=Uint8Array.from(bytes.subarray(0,bytes.length-1));new DataView(truncated.buffer).setUint32(60,211);new DataView(truncated.buffer).setUint32(4,truncated.length-8+1);
  await expect(openAiffImaQt(reader(Uint8Array.from([...truncated,0])),{maxReadBytes:64})).rejects.toThrow('ending inside a block');
  // movenc.c: SoundDescription v1 with compression ID -2, 64 samples per packet, 0/0/2 and 'chan'.
  let position=44n;
  const samples=[64,64,2].map((duration,i)=>{const sample={size:68,position,pts:BigInt(i*64),dts:BigInt(i*64),duration,flags:1};position+=68n;return sample;});
  const layout=buildMovVariant([{info:{index:0,id:1,type:'audio',codecTag:'ima4',width:0,height:0,timeBase:{num:1n,den:44100n},duration:130n,sampleCount:3n,sampleEntry:new Uint8Array(8)},samples}],[{codec:'adpcm_ima_qt',tag:'ima4',extradata:new Uint8Array(0),bitRate:0n,width:0,height:0,compressorName:new Uint8Array(0),channels:2,sampleRate:44100,frameSize:64}],{mode:'mov',bitexact:true,maxMetadataBytes:65536});
  const moov=Buffer.from(layout.moov),entry=moov.indexOf('ima4');
  expect(moov.subarray(entry-4,entry+72).toString('hex')).toBe('0000004c'+'696d6134'+'000000000000'+'0001'+'0001'+'0000'+'00000000'+'0002'+'0010'+'fffe'+'0000'+'ac44'+'0000'+'00000040'+'00000000'+'00000000'+'00000002'+'00000018'+'6368616e'+'00000000'+'00650002'+'0000000000000000');
  expect(()=>buildMovVariant([{info:{index:0,id:1,type:'audio',codecTag:'ima4',width:0,height:0,timeBase:{num:1n,den:44100n},duration:130n,sampleCount:3n,sampleEntry:new Uint8Array(8)},samples}],[{codec:'adpcm_ima_qt',tag:'ima4',extradata:new Uint8Array(0),bitRate:0n,width:0,height:0,compressorName:new Uint8Array(0),channels:2,sampleRate:44100,frameSize:64}],{mode:'mp4',bitexact:true,maxMetadataBytes:65536})).toThrow('adpcm_ima_qt is written by the mov muxer only');
  // get_audio_flags: codec 1, 16-bit flag, rate and stereo bits.
  expect(flvAudioFlags({codec:'adpcm_swf',sampleRate:44100,channels:2})).toBe(0x1f);
  expect(flvAudioFlags({codec:'adpcm_swf',sampleRate:11025,channels:1})).toBe(0x16);
});

it('routes the encoders and refuses unported muxers with native statuses',()=>{
  const mux=(name:string)=>containerFormat(name)!.mux!;
  expect(mux('wav').supports('adpcm_yamaha')).toBe(true);expect(mux('wav').supports('adpcm_ima_qt')).toBe(false);
  expect(mux('wav').refuse!('adpcm_ima_qt')).toMatchObject({exitCode:178,message:'Codec adpcm_ima_qt not supported in WAVE format'});
  expect(mux('aiff').supports('adpcm_ima_qt')).toBe(true);expect(mux('aiff').refuse!('adpcm_swf')).toMatchObject({exitCode:234});
  expect(mux('flv').supports('adpcm_swf')).toBe(true);expect(mux('flv').refuse!('adpcm_yamaha')).toMatchObject({exitCode:178});
  expect(mux('framecrc').supports('adpcm_swf')).toBe(true);
  expect(mux('s16le').refuse!('adpcm_ima_qt')).toMatchObject({exitCode:234});
  expect(mux('au').refuse!('adpcm_yamaha')).toMatchObject({exitCode:234});
  expect(mux('w64').refuse!('adpcm_ima_qt')).toMatchObject({exitCode:255});
  expect(adpcmImaQtMovRequested(parseArgv(['-i','/a.wav','-c:a','adpcm_ima_qt','/b.mov']))).toBe(true);
  expect(adpcmImaQtMovRequested(parseArgv(['-i','/a.wav','-c:a','adpcm_ima_qt','-f','mov','/b.bin']))).toBe(true);
  expect(adpcmImaQtMovRequested(parseArgv(['-i','/a.wav','-c:a','adpcm_ima_qt','/b.m4a']))).toBe(true);
  expect(adpcmImaQtMovRequested(parseArgv(['-i','/a.wav','-c:a','adpcm_ima_qt','/b.aiff']))).toBe(false);
  expect(adpcmImaQtMovRequested(parseArgv(['-i','/a.wav','-c:a','alac','/b.mov']))).toBe(false);
});

it('serves decoded frames with owned shape, budget checks and cancellation',async()=>{
  const encoder=createAdpcmEncoder({codec:'adpcm_ima_qt',channels:2}),source=planes(2,192,4);
  const blocks=[0,64,128].map(at=>encoder.encodeFrame(frameOf(source,at,64)));
  const resources=new ResourceContext({maxResidentBytes:1<<20,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:1000},new AbortController().signal);
  const frames=decodeAdpcmAudioFrames({label:'ADPCM IMA QT',codec:'adpcm_ima_qt',channels:2,sampleRate:8000,maxFrameSamples:64,packets:()=>(async function*(){yield Uint8Array.from([...blocks[0]!,...blocks[1]!]);yield blocks[2]!;})()},{resources,signal:new AbortController().signal,maxFrameBytes:1<<20});
  const meta=await frames.prepare();
  expect(meta).toMatchObject({channels:2,sampleRate:8000,sampleFormat:'s16',channelLayout:'stereo',channelMask:3n,maxBlockSamples:64});
  const got:{samples:number;pts:bigint}[]=[];const all:number[]=[];
  for(;;){const next=await frames.next();if(next.done)break;got.push({samples:next.value.samples,pts:next.value.pts!.value});const plane=next.value.planes[0]!;all.push(...new Int16Array(plane.buffer.slice(plane.byteOffset,plane.byteOffset+plane.byteLength)));}
  expect(got).toEqual([{samples:64,pts:0n},{samples:64,pts:64n},{samples:64,pts:128n}]);
  const expected=naiveQtDecode(blocks,2);expect(all).toEqual(interleave(expected));
  await frames.close();
  const seek=()=>decodeAdpcmAudioFrames({label:'ADPCM SWF',codec:'adpcm_swf',channels:1,sampleRate:22050,maxFrameSamples:4096,packets:()=>(async function*(){})()},{resources,signal:new AbortController().signal,maxFrameBytes:1<<20,inputSeekUs:1000n});
  expect(seek).toThrow('ADPCM SWF input seeking is not supported');
  const tail=decodeAdpcmAudioFrames({label:'ADPCM IMA QT',codec:'adpcm_ima_qt',channels:1,sampleRate:8000,maxFrameSamples:64,packets:()=>(async function*(){yield new Uint8Array(20);})()},{resources,signal:new AbortController().signal,maxFrameBytes:1<<20});
  await expect(tail.next()).rejects.toThrow('invalid number of samples in packet');
  const controller=new AbortController();controller.abort(new Error('cancelled'));
  const cancelled=decodeAdpcmAudioFrames({label:'ADPCM Yamaha',codec:'adpcm_yamaha',channels:1,sampleRate:8000,maxFrameSamples:64,packets:()=>(async function*(){yield new Uint8Array(8);})()},{resources,signal:controller.signal,maxFrameBytes:1<<20});
  await expect(cancelled.next()).rejects.toThrow('cancelled');
});
