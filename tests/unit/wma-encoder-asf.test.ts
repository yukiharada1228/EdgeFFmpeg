import {describe,expect,it} from 'vitest';
import {WmaDecoder,WmaEncoder,WmaEncodeError,WmaForwardMdct} from '@edge-ffmpeg/avcodec';
import {AsfMuxError,AsfPacketWriter,asfHeader,openAsf} from '@edge-ffmpeg/containers';
import type {AsfMuxAudioStream,AsfMuxPacket} from '@edge-ffmpeg/containers';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {parseArgv} from '@edge-ffmpeg/cli';
import {planWmaEncode,rescaleToMilliseconds,wmaEncodeRequested} from '../../packages/avformat/src/wma-encode.js';

const reader=(bytes:Uint8Array)=>({size:BigInt(bytes.length),async readAt(at:bigint,length:number){return bytes.slice(Number(at),Number(at)+length);}});
const command=(args:string[]):ParsedCommand=>parseArgv(args);

describe('WMA forward MDCT',()=>{
 it('computes the naive definition sum x[n] cos(pi/N (n + 1/2 + N/2)(k + 1/2)) for every encoder length',()=>{
  for(const n of [512,1024,2048]){
   const x=Float32Array.from({length:2*n},(_,i)=>Math.fround(Math.sin(i*0.37)*300+Math.cos(i*2.1)*40)),out=new Float32Array(n);
   new WmaForwardMdct(n).run(out,x);
   let worst=0,peak=0;
   for(let k=0;k<n;k++){
    let s=0;for(let j=0;j<2*n;j++)s+=x[j]!*Math.cos(Math.PI/n*(j+0.5+n/2)*(k+0.5));
    worst=Math.max(worst,Math.abs(s-out[k]!));peak=Math.max(peak,Math.abs(s));
   }
   expect(worst/peak,`n=${n}`).toBeLessThan(2e-6);
  }
 });
 it('refuses lengths outside the NEON split-radix range the encoders use',()=>{
  expect(()=>new WmaForwardMdct(64)).toThrow(RangeError);expect(()=>new WmaForwardMdct(4096)).toThrow(RangeError);expect(()=>new WmaForwardMdct(1000)).toThrow(RangeError);
 });
});

describe('WMA encoder',()=>{
 it('derives block_align, frame_len and the flags2 = 1 extradata from encode_init',()=>{
  for(const [version,rate,channels,bitRate] of [[2,44100,2,128000],[1,22050,1,64000],[2,48000,1,24000],[1,8000,2,320000],[2,44100,2,3000000],[2,11025,1,100000000]] as const){
   const encoder=new WmaEncoder({version,sampleRate:rate,channels,bitRate});
   const frameLen=rate<=16000?512:rate<=22050||(rate<=32000&&version===1)?1024:2048;
   expect(encoder.frameLen).toBe(frameLen);
   expect(encoder.blockAlign).toBe(Math.min(32768,Math.floor(bitRate*frameLen/(rate*8))));
   expect([...encoder.extradata]).toEqual(version===1?[0,0,1,0]:[0,0,0,0,1,0,0,0,0,0]);
  }
 });
 it('fails encode_init like Native (AVERROR(EINVAL), exit 234) for channels, rate and bit rate',()=>{
  const cases:[number,number,number,RegExp][]=[[3,44100,128000,/too many channels: got 3, need 2 or fewer/],[1,48001,128000,/sample rate is too high: 48001 > 48kHz/],[2,44100,23999,/bitrate too low: got 23999, need 24000 or higher/]];
  for(const [channels,sampleRate,bitRate,message] of cases){
   let error:unknown;try{new WmaEncoder({version:2,sampleRate,channels,bitRate});}catch(caught){error=caught;}
   expect(error).toBeInstanceOf(WmaEncodeError);expect((error as WmaEncodeError).message).toMatch(message);expect((error as WmaEncodeError).exitCode).toBe(234);
  }
 });
 it('writes packets the decoder reads back to the input signal (delayed by one frame, within the quantisation noise)',()=>{
  for(const [version,rate,channels] of [[2,44100,2],[1,22050,1],[2,16000,1],[1,32000,2]] as const){
   const encoder=new WmaEncoder({version,sampleRate:rate,channels,bitRate:192000}),n=encoder.frameLen,frames=8;
   const signal=Array.from({length:channels},(_,c)=>Float32Array.from({length:n*frames},(_,i)=>Math.fround(0.3*Math.sin(2*Math.PI*(440+c*110)*i/rate))));
   const decoder=new WmaDecoder({version,sampleRate:rate,channels,bitRate:192000,blockAlign:encoder.blockAlign,extradata:encoder.extradata});
   const decoded=Array.from({length:channels},()=>[] as number[]);
   for(let f=0;f<frames;f++){
    const packet=encoder.encode(signal.map(plane=>plane.slice(f*n,(f+1)*n)));
    expect(packet.length).toBe(encoder.blockAlign);
    const result=decoder.decode(packet);
    expect(result.error).toBeNull();expect(result.consumed).toBe(encoder.blockAlign);
    for(let c=0;c<channels;c++)decoded[c]!.push(...result.frame!.planes[c]!);
   }
   // Decoded frame f holds input frame f - 1 (one MDCT overlap of delay).
   for(let c=0;c<channels;c++){
    let error=0,power=0;
    for(let i=2*n;i<frames*n;i++){const expected=signal[c]![i-n]!;error+=(decoded[c]![i]!-expected)**2;power+=expected**2;}
    expect(10*Math.log10(power/error),`v${version} ${rate} ch${c}`).toBeGreaterThan(25);
   }
  }
 });
 it('pads every packet with N bytes up to block_align and refuses non-finite input like Native',()=>{
  const encoder=new WmaEncoder({version:2,sampleRate:44100,channels:1,bitRate:320000});
  const packet=encoder.encode([new Float32Array(encoder.frameLen)]);
  // Silence: ms bit absent (mono), channel_coded, gain, no escapes: most of the block is padding.
  expect(packet.length).toBe(encoder.blockAlign);expect(packet.at(-1)).toBe(0x4e);
  const bad=new Float32Array(encoder.frameLen);bad[5]=Number.NaN;
  expect(()=>encoder.encode([bad])).toThrow(/Input contains NaN\/\+-Inf/);
  expect(()=>encoder.encode([new Float32Array(10)])).toThrow(/frame_len/);
 });
});

const stream:AsfMuxAudioStream={codecTag:0x161,codecName:'wmav2',channels:2,sampleRate:44100,bitRate:128000,blockAlign:743,extradata:Uint8Array.of(0,0,0,0,1,0,0,0,0,0)};
describe('asf muxer',()=>{
 it('writes a header the asf demuxer reads back with the stream, metadata and file fields',async()=>{
  const header=asfHeader([stream],{metadata:[['WM/EncodingSettings','Lavf63.1.102']]},{fileSize:9999n,dataChunkSize:50n+3200n,nbPackets:1n,duration:5_000_000n});
  const file=new Uint8Array(header.length+3200);file.set(header);
  // One empty-payload packet so the demuxer sees a data object of the declared size.
  file.set(Uint8Array.of(0x82,0,0,0x10,0x5d,0x7f,0x0c,0,0,0,0,0),header.length);
  const asf=await openAsf(reader(file),{maxReadBytes:65536,maxHeaderBytes:1<<20,maxPacketBytes:1<<20});
  const s=asf.header.streams[0]!;
  expect({codec:s.codec,channels:s.channels,rate:s.sampleRate,align:s.blockAlign,bitRate:s.bitRate,extradata:[...s.extradata!]}).toEqual({codec:'wmav2',channels:2,rate:44100,align:743,bitRate:128000n,extradata:[0,0,0,0,1,0,0,0,0,0]});
  expect(asf.header.preroll).toBe(3100);expect(asf.header.minPacketSize).toBe(3200);expect(asf.header.fileSize).toBe(9999n);
  expect(asf.header.metadata).toContainEqual(['encoder','Lavf63.1.102']);
  // Object sizes: header object, data object at the end with 50 + packets.
  const view=new DataView(header.buffer);
  expect(Number(view.getBigUint64(16,true))).toBe(header.length-50);
  expect(view.getUint32(24,true)).toBe(5);
  expect(Number(view.getBigUint64(header.length-50+16,true))).toBe(3250);
 });
 it('fills packets like a naive restatement of put_frame for fixed-size audio payloads',()=>{
  for(const [packetSize,size] of [[3200,743],[3200,2000],[1000,743],[100,743],[65536,17414],[3200,3153],[3200,3152]] as const){
   const packets:Uint8Array[]=[],writer=new AsfPacketWriter([{...stream,blockAlign:size}],{packetSize},packet=>packets.push(packet));
   const count=40;
   for(let i=0;i<count;i++)writer.write({streamIndex:0,data:new Uint8Array(size).fill(i+1),pts:BigInt(i*46),dts:BigInt(i*46),duration:46n,key:true} satisfies AsfMuxPacket);
   const summary=writer.finish(0);
   expect(summary.nbPackets).toBe(BigInt(packets.length));expect(summary.duration).toBe(BigInt((39*46+46)*10000));
   // Naive reassembly: walk every packet and collect (object number, offset, bytes); every object comes back whole.
   const objects=new Map<number,Uint8Array>();
   for(const packet of packets){
    expect(packet.length).toBe(packetSize);
    const flags=packet[3]!,multi=(flags&1)!==0;let at=5;
    let pad=0;if(flags&0x08)pad=packet[at++]!;else if(flags&0x10){pad=packet[at]!|packet[at+1]!<<8;at+=2;}
    at+=6;
    const payloads=multi?packet[at++]!&63:1;
    for(let p=0;p<payloads;p++){
     expect(packet[at]!&0x80,'audio payloads never carry the key flag').toBe(0);
     const seq=packet[at+1]!,offset=new DataView(packet.buffer,packet.byteOffset).getUint32(at+2,true),objectSize=new DataView(packet.buffer,packet.byteOffset).getUint32(at+7,true);at+=15;
     let len:number;if(multi){len=packet[at]!|packet[at+1]!<<8;at+=2;}else len=packetSize-at-pad;
     const object=objects.get(seq)??new Uint8Array(objectSize);object.set(packet.subarray(at,at+len),offset);objects.set(seq,object);at+=len;
    }
    expect(packet.subarray(at).every(byte=>byte===0)).toBe(true);
   }
   expect(objects.size).toBe(count);
   for(const [seq,object] of objects)expect(object.every(byte=>byte===seq),`${packetSize}/${size} object ${seq}`).toBe(true);
  }
 });
 it('refuses invalid pts, packet sizes and streams like asf_write_packet / asf_write_header',()=>{
  const writer=new AsfPacketWriter([stream],{},()=>{});
  expect(()=>writer.write({streamIndex:0,data:new Uint8Array(10),pts:-3101n,dts:-3101n,duration:1n,key:false})).toThrow(/input pts -3101 is invalid/);
  expect(()=>new AsfPacketWriter([stream],{packetSize:99},()=>{})).toThrow(AsfMuxError);
  expect(()=>asfHeader([],{metadata:[]},null)).toThrow(/127 streams/);
  expect(()=>asfHeader([{...stream,sampleRate:96000}],{metadata:[]},null)).toThrow(AsfMuxError);
 });
});

describe('WMA encode planner and timestamps',()=>{
 it('rescales to milliseconds like av_rescale_rnd(AV_ROUND_NEAR_INF), symmetric around zero',()=>{
  for(const rate of [8000,11025,22050,44100,48000])for(let a=-5000;a<=5000;a+=37){
   const exact=a*1000/rate,naive=Math.sign(exact)*Math.floor(Math.abs(exact)+0.5);
   // c/2 truncates for odd rates: the halfway test uses (|a|*1000 + floor(rate/2)) / rate.
   const expected=Math.sign(a)*Math.floor((Math.abs(a)*1000+Math.floor(rate/2))/rate)||0;
   expect(Number(rescaleToMilliseconds(BigInt(a),rate))).toBe(expected);
   if(rate%2===0)expect(Number(rescaleToMilliseconds(BigInt(a),rate))).toBe(naive||0);
  }
 });
 it('claims WMA encodes and asf outputs, and plans the options',()=>{
  expect(wmaEncodeRequested(command(['-i','/a.wav','/o.wma']))).toBe(true);
  expect(wmaEncodeRequested(command(['-i','/a.wav','-f','asf','/o.bin']))).toBe(true);
  expect(wmaEncodeRequested(command(['-i','/a.wav','-c:a','wmav1','-f','framecrc','/o.crc']))).toBe(true);
  expect(wmaEncodeRequested(command(['-i','/a.wav','/o.wav']))).toBe(false);
  expect(wmaEncodeRequested(command(['-f','s16le','-i','/a.raw','/o.wma']))).toBe(false);
  expect(wmaEncodeRequested(command(['-i','/a.wav','-c:a','wmav2','-f','framecrc','-i','/b.wav','/o.crc']))).toBe(false);
  const plan=planWmaEncode(command(['-i','/a.wav','-b:a','64k','-packet_size','1000','-bitexact','/o.WMV']),'darwin-arm64');
  expect({codec:plan.codec,format:plan.format,bitRate:plan.bitRate,bitexact:plan.bitexact,packetSize:plan.packetSize}).toEqual({codec:'wmav2',format:'asf',bitRate:64000,bitexact:true,packetSize:'1000'});
  expect(planWmaEncode(command(['-i','/a.wav','-c:a','wmav1','/o.asf']),'darwin-arm64').bitRate).toBe(128000);
  for(const [args,message] of [
   [['-i','/a.wav','-c:a','wmav2','/o.mka'],/WMA output for/],[['-i','/a.wav','-f','asf_stream','/o.asf'],/asf_stream/],[['-i','/a.wav','-c:a','copy','/o.asf'],/Stream copy/],
   [['-i','/a.wav','-f','framecrc','-c:a','wmav2','-packet_size','100','/o.crc'],/asf muxer option/],[['-i','/a.wav','-ar','8000','/o.wma'],/-ar/],[['-i','/a.wav','-b','64k','/o.wma'],/-b without a stream specifier/],
   [['-f','mp3','-i','/a.wav','-c:a','wmav2','/o.wma'],/WAV input only/],[['-i','/a.wav','-f','framemd5','/o.md5']as string[],/requires -c:a wmav1 or wmav2/],
  ] as const)expect(()=>planWmaEncode(command([...args]),'darwin-arm64'),args.join(' ')).toThrow(message);
 });
});
