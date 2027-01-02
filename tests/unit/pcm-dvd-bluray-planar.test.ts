import {describe,expect,it} from 'vitest';
import {decodePcmBlurayFrame,deinterleavePcm,encodePcmBlurayFrame,encodePcmDvdFrame,interleavePlanarPcm,isPlanarPcmCodec,parsePcmBlurayHeader,parsePcmDvdHeader,pcmBlurayEncoderGeometry,pcmDvdEncoderGeometry,PcmBlurayError,PcmDvdDecoder,PcmDvdError,PcmPlanarError,PLANAR_PCM_PACKED,PLANAR_PCM_SAMPLE_BYTES} from '@edge-ffmpeg/avcodec';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {lpcmNegotiatedLayout,lpcmPackets,lpcmStreamTotals,planLpcmEncoder} from '../../packages/avformat/src/lpcm-encode-packets.js';
import {MpegPsMuxer,MpegPsMuxError,MPEG_PS_NOPTS} from '../../packages/avformat/src/mpegps-mux.js';
import {MpegTsMuxer} from '../../packages/avformat/src/mpegts-mux.js';
import {muxFrameCrc} from '@edge-ffmpeg/containers';
import {MpegPsInput,mpegPsProbe} from '../../packages/avformat/src/mpegps-input.js';
import {mpegPsPcmDvdCandidate} from '../../packages/avformat/src/mpegps-pcm-dvd.js';
import {parseM2tsMode} from '../../packages/avformat/src/pcm-bluray-encode.js';
import {parseArgv} from '@edge-ffmpeg/cli';
import type {WriteHandle} from '@edge-ffmpeg/core';

// ---- Independent naive restatements of the DVD-Video and Blu-ray LPCM layouts and of planar PCM. ----
/** Deterministic 32-bit pseudo-random samples (an LCG), masked to the given bit depth and left-aligned in an int32. */
function samples(count:number,bits:16|24|32,seed:number):number[]{
 const out:number[]=[];let state=seed>>>0||1;
 for(let i=0;i<count;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;const v=state|0;out.push(bits===16?v>>16:bits===24?(v>>8)<<8:v);}
 return out;
}
/** DVD-Video LPCM: 16-bit samples big-endian; 20/24-bit samples in groups of four (two for mono) whose 16 high bits come first and whose low bits follow. */
function naiveDvd(interleaved:readonly number[],channels:number,bits:16|24,nbSamples:number):number[]{
 const out:number[]=[];
 if(bits===16){for(let i=0;i<nbSamples*channels;i++){const v=interleaved[i]!&0xffff;out.push(v>>8,v&0xff);}return out;}
 // DVD-Video blocks: one group of four samples for 1, 2 and 4 channels, two groups for 8, else four sample frames.
 const framesPerBlock=channels===1||channels===2||channels===4?4/channels:channels===8?1:4;
 const blocks=Math.floor(nbSamples/framesPerBlock),take=blocks*framesPerBlock*channels,group=channels===1?2:4;
 for(let at=0;at<take;at+=group){
  const part=interleaved.slice(at,at+group);
  for(const v of part)out.push((v>>>24)&0xff,(v>>>16)&0xff);
  for(const v of part)out.push((v>>>8)&0xff);
 }
 return out;
}
/** Blu-ray LPCM: payload size and header words, then each sample frame in the Blu-ray channel order, padded to an even channel count. */
const BLURAY_ORDER:Readonly<Record<number,readonly number[]>>={0x4:[0],0x3:[0,1],0x7:[0,1,2],0x103:[0,1,2],0x107:[0,1,2,3],0x603:[0,1,2,3],0x607:[0,1,2,3,4],0x60f:[0,1,2,4,5,3],0x637:[0,1,2,5,3,4,6],0x63f:[0,1,2,6,4,5,7,3]};
const BLURAY_CODE:Readonly<Record<number,number>>={0x4:1,0x3:3,0x7:4,0x103:5,0x107:6,0x603:7,0x607:8,0x60f:9,0x637:10,0x63f:11};
function naiveBluray(interleaved:readonly number[],mask:number,bits:16|24,rate:number,nbSamples:number):number[]{
 const order=BLURAY_ORDER[mask]!,channels=order.length,coded=channels+(channels&1),width=bits/8,payload=nbSamples*coded*width;
 const freq={48000:1,96000:4,192000:5}[rate]!;
 const out=[payload>>8,payload&0xff,(BLURAY_CODE[mask]!<<4)|freq,(bits===16?1:3)<<6];
 for(let n=0;n<nbSamples;n++){
  for(const c of order){
   const v=interleaved[n*channels+c]!;
   // The 24-bit 7.1 branch writes the low 24 bits of the int32 sample.
   const coded24=mask===0x63f?v:v>>8;
   if(bits===16)out.push((v>>8)&0xff,v&0xff);else out.push((coded24>>16)&0xff,(coded24>>8)&0xff,coded24&0xff);
  }
  for(let p=channels;p<coded;p++)for(let b=0;b<width;b++)out.push(0);
 }
 return out;
}
const bytes=(values:readonly number[])=>Uint8Array.from(values);

describe('pcm_dvd',()=>{
 it('derives the encoder geometry as pcm_dvd_encode_init does',()=>{
  const cases:readonly (readonly ['s16'|'s32',number,number,number,number,number])[]=[
   ['s16',1,48000,1004,2,0x00],['s16',2,48000,502,4,0x01],['s16',6,48000,167,12,0x05],['s16',8,48000,125,16,0x07],['s16',2,96000,502,4,0x11],
   ['s32',1,48000,168,12,0x80],['s32',2,48000,168,12,0x81],['s32',6,48000,28,72,0x85],['s32',8,48000,83,24,0x87],['s32',2,96000,168,12,0x91],
  ];
  for(const [format,channels,rate,frameSize,blockSize,h1] of cases){
   const g=pcmDvdEncoderGeometry(format,channels,rate);
   expect([g.frameSize,g.blockSize,g.header[0],g.header[1],g.header[2]],`${format} ${channels} ${rate}`).toEqual([frameSize,blockSize,0x0c,h1,0x80]);
   expect(g.bitRate).toBe(channels*(format==='s16'?16:24)*rate);
  }
  expect(()=>pcmDvdEncoderGeometry('s16',8,96000)).toThrow(/Too big bitrate/);
  expect(()=>pcmDvdEncoderGeometry('s32',6,96000)).toThrow(PcmDvdError);
  expect(()=>pcmDvdEncoderGeometry('s16',2,44100)).toThrow(/48000 or 96000/);
 });
 it('encodes 16- and 24-bit frames like the naive LPCM layout, dropping samples outside whole blocks',()=>{
  let checked=0;
  for(const channels of [1,2,4,6,8])for(const format of ['s16','s32'] as const)for(const nb of [1,2,3,5,27,28,167,168]){
   if(format==='s16'&&channels===4)continue;
   const g=pcmDvdEncoderGeometry(format,channels,48000),values=samples(nb*channels,format==='s16'?16:24,channels*1000+nb);
   const packet=encodePcmDvdFrame(g,format==='s16'?Int16Array.from(values):Int32Array.from(values),nb);
   expect([...packet.subarray(0,3)]).toEqual([...g.header]);
   expect([...packet.subarray(3)],`${format} ${channels} ${nb}`).toEqual(naiveDvd(values,channels,format==='s16'?16:24,nb));
   checked++;
  }
  expect(checked).toBe(72);
 });
 it('decodes its own packets back, reassembling blocks split across packets',()=>{
  for(const channels of [1,2,6,8])for(const format of ['s16','s32'] as const){
   const g=pcmDvdEncoderGeometry(format,channels,48000),nb=g.frameSize*3,values=samples(nb*channels,format==='s16'?16:24,channels+7);
   const packet=encodePcmDvdFrame(g,format==='s16'?Int16Array.from(values):Int32Array.from(values),nb);
   // Split the payload at sample-frame (lpcm_align) boundaries, as the program stream muxer does.
   const align=channels*(format==='s16'?2:3),payload=packet.subarray(3),decoder=new PcmDvdDecoder(),decoded:number[]=[];
   for(let at=0;at<payload.length;){
    const size=Math.min(payload.length-at,align*(Math.floor(g.blockSize*5/align)+1));
    const piece=new Uint8Array(3+size);piece.set(g.header,0);piece.set(payload.subarray(at,at+size),3);at+=size;
    try{const {frame}=decoder.decode(piece);decoded.push(...frame.samples);expect(frame.parameters.sampleRate).toBe(48000);}
    catch(error){expect(String(error)).toMatch(/get_buffer/);}
   }
   expect(decoded,`${format} ${channels}`).toEqual(values);
  }
 });
 it('parses every header field, the 20-bit layout and the refusals of pcm_dvd_parse_header',()=>{
  expect(parsePcmDvdHeader(bytes([0x0c,0xa5,0x80]))).toMatchObject({bitsPerCodedSample:24,sampleRate:44100,channels:6});
  expect(parsePcmDvdHeader(bytes([0x0c,0x97,0x80]))).toMatchObject({bitsPerCodedSample:24,sampleRate:96000,channels:8,blockSize:24});
  expect(parsePcmDvdHeader(bytes([0x0c,0x71,0x80]))).toMatchObject({bitsPerCodedSample:20,sampleRate:32000,channels:2,blockSize:10});
  expect(()=>parsePcmDvdHeader(bytes([0x0c,0xc1,0x80]))).toThrow(/unsupported sample depth 28/);
  // 20-bit stereo: four 16-bit words, then two bytes carrying the low nibbles of samples 0/1 and 2/3.
  const decoder=new PcmDvdDecoder(),{frame}=decoder.decode(bytes([0x0c,0x41,0x80,0x12,0x34,0x80,0x00,0x7f,0xff,0x00,0x01,0xab,0xcd]));
  expect([...frame.samples]).toEqual([0x12340000+(0xa<<12),(0x80000000|0)+(0xb<<12),0x7fff0000+(0xc<<12),0x00010000+(0xd<<12)]);
  expect(()=>new PcmDvdDecoder().decode(bytes([0x0c,0x01]))).toThrow(/PCM packet too small/);
  expect(()=>new PcmDvdDecoder().decode(bytes([0x0c,0x01,0x80,1,2,3]))).toThrow(/get_buffer/);
  const changing=new PcmDvdDecoder();changing.decode(bytes([0x0c,0x01,0x80,1,2,3,4]));
  expect(changing.decode(bytes([0x0c,0x00,0x80,1,2])).warnings).toEqual(['block_size has changed 4 != 2']);
 });
});
describe('pcm_bluray',()=>{
 const masks=[0x4,0x3,0x7,0x103,0x107,0x603,0x607,0x60f,0x637,0x63f];
 it('encodes every layout like the naive Blu-ray order, including the 24-bit 7.1 quirk',()=>{
  let checked=0;
  for(const mask of masks)for(const format of ['s16','s32'] as const)for(const rate of [48000,96000,192000]){
   const g=pcmBlurayEncoderGeometry(format,mask,rate),channels=BLURAY_ORDER[mask]!.length,nb=format==='s16'?240:360;
   expect(g.frameSize).toBe(nb);
   const values=samples(nb*channels,format==='s16'?16:24,mask+rate);
   const packet=encodePcmBlurayFrame(g,format==='s16'?Int16Array.from(values):Int32Array.from(values),nb);
   expect([...packet],`${mask.toString(16)} ${format} ${rate}`).toEqual(naiveBluray(values,mask,format==='s16'?16:24,rate,nb));
   checked++;
  }
  expect(checked).toBe(60);
  expect(()=>pcmBlurayEncoderGeometry('s16',0x3f,48000)).toThrow(PcmBlurayError);
  expect(()=>pcmBlurayEncoderGeometry('s16',0x3,44100)).toThrow(/48000, 96000 or 192000/);
 });
 it('decodes its own packets back (except the lossy 24-bit 7.1 branch) and refuses reserved headers',()=>{
  for(const mask of masks)for(const format of ['s16','s32'] as const){
   const g=pcmBlurayEncoderGeometry(format,mask,48000),channels=BLURAY_ORDER[mask]!.length,values=samples(100*channels,format==='s16'?16:24,mask);
   const frame=decodePcmBlurayFrame(encodePcmBlurayFrame(g,format==='s16'?Int16Array.from(values):Int32Array.from(values),100));
   expect(frame.consumed).toBe(4+100*g.sampleSize);
   expect(frame.parameters).toMatchObject({layoutMask:mask,channels,sampleRate:48000});
   if(mask===0x63f&&format==='s32')expect([...frame.samples]).toEqual(values.map(v=>v<<8));
   else expect([...frame.samples],`${mask.toString(16)} ${format}`).toEqual(values);
  }
  expect(()=>parsePcmBlurayHeader(bytes([0,0,0x31,0x80]))).toThrow(/unsupported sample depth \(20\)/);
  expect(()=>parsePcmBlurayHeader(bytes([0,0,0x32,0x40]))).toThrow(/reserved sample rate \(2\)/);
  expect(()=>parsePcmBlurayHeader(bytes([0,0,0x21,0x40]))).toThrow(/reserved channel configuration \(2\)/);
  expect(()=>decodePcmBlurayFrame(bytes([0,0,0x31]))).toThrow(/PCM packet too small/);
 });
});
describe('planar PCM',()=>{
 it('maps each planar codec to its packed sibling and regroups packets by channel',()=>{
  expect(Object.keys(PLANAR_PCM_PACKED).sort()).toEqual(['pcm_s16be_planar','pcm_s16le_planar','pcm_s24le_planar','pcm_s32le_planar','pcm_s8_planar']);
  expect(isPlanarPcmCodec('pcm_s16le')).toBe(false);expect(isPlanarPcmCodec('constructor')).toBe(false);
  for(const [codec,width] of Object.entries(PLANAR_PCM_SAMPLE_BYTES))for(const channels of [1,2,3,8]){
   const frames=13,packed=Uint8Array.from({length:frames*channels*width},(_,i)=>(i*37+codec.length)&0xff);
   const planar=deinterleavePcm(packed,channels,width);
   // Naive: plane c holds byte b of sample n at (c * frames + n) * width + b.
   for(let n=0;n<frames;n++)for(let c=0;c<channels;c++)for(let b=0;b<width;b++)expect(planar[(c*frames+n)*width+b]).toBe(packed[(n*channels+c)*width+b]);
   expect([...interleavePlanarPcm(planar,channels,width)]).toEqual([...packed]);
  }
  // pcm_decode_frame truncates to whole sample frames and fails below one.
  expect([...interleavePlanarPcm(bytes([1,2,3,4,5]),2,2)]).toEqual([1,2,3,4]);
  expect([...interleavePlanarPcm(bytes([1,2,3,4,5,6,7,8,9]),2,2)]).toEqual([1,2,5,6,3,4,7,8]);
  expect(()=>interleavePlanarPcm(bytes([1,2,3]),2,2)).toThrow(/Invalid PCM packet, data has size 3 but at least a size of 4 was expected/);
  expect(()=>deinterleavePcm(bytes([1,2,3]),2,1)).toThrow(PcmPlanarError);
 });
 it('lists planar packets regrouped per Native packet in framecrc',async()=>{
  const chunks:Uint8Array[]=[];
  const output:WriteHandle={write:async (data:Uint8Array)=>{chunks.push(data.slice());},commit:async()=>{},abort:async()=>{}} as unknown as WriteHandle;
  const packed=Uint8Array.from({length:10*2*2},(_,i)=>i);
  async function* packets():AsyncIterable<MediaPacket>{for(let at=0;at<packed.length;at+=12)yield {streamIndex:0,data:packed.subarray(at,Math.min(at+12,packed.length)),pts:BigInt(at/4),dts:BigInt(at/4),duration:BigInt(Math.min(12,packed.length-at)/4),timeBase:{num:1n,den:8000n},flags:1};}
  await muxFrameCrc(output,{codec:'pcm_s16le_planar',channels:2,sampleRate:8000,channelLayout:'stereo'},packets(),{maxWriteBytes:4096,bitexact:true,framing:{blockAlign:4,samplesPerPacket:4n,sampleCount:10n}});
  const text=new TextDecoder().decode(Uint8Array.from(chunks.flatMap(chunk=>[...chunk]))),rows=text.trim().split('\n').filter(line=>!line.startsWith('#'));
  const adler=(data:Uint8Array)=>{let a=0,b=0;for(const v of data){a=(a+v)%65521;b=(b+a)%65521;}return (b*65536+a)>>>0;};
  const expected=[[0,4],[4,4],[8,2]].map(([start,count])=>{const group=packed.subarray(start!*4,(start!+count!)*4);return `0, ${String(start).padStart(10)}, ${String(start).padStart(10)}, ${String(count).padStart(8)}, ${String(count!*4).padStart(8)}, 0x${adler(deinterleavePcm(group,2,2)).toString(16).padStart(8,'0')}`;});
  expect(text).toContain('#codec_id 0: pcm_s16le_planar');
  expect(rows).toEqual(expected);
 });
});
describe('LPCM encode framing and muxing',()=>{
 it('plans layouts and rates like the negotiated encoders and relabels back pairs only where exact',()=>{
  expect(lpcmNegotiatedLayout([0x4,0x3,0x60f,0x63f],0x3f)).toBe(0x60f);
  expect(lpcmNegotiatedLayout([0x4,0x3,0x60f,0x63f],0x3f,false)).toBeNull();
  expect(lpcmNegotiatedLayout([0x607],0x37)).toBe(0x607);
  expect(lpcmNegotiatedLayout([0x603],0x33)).toBe(0x603);
  expect(lpcmNegotiatedLayout([0x63f],0x63f)).toBe(0x63f);
  expect(lpcmNegotiatedLayout([0x60f],0x1b)).toBeNull();
  expect(planLpcmEncoder('pcm_dvd','s16',6,0x3f,48000,{source:'pcm_s16le'}).layoutMask).toBe(0x60f);
  expect(()=>planLpcmEncoder('pcm_bluray','s32',4,0x33,48000,{source:'pcm_s32le'})).toThrow(/relabelled/);
  expect(()=>planLpcmEncoder('pcm_dvd','s16',8,0x63f,96000)).toThrow(ExecutionError);
  try{planLpcmEncoder('pcm_dvd','s16',8,0x63f,96000);}catch(error){expect((error as ExecutionError).exitCode).toBe(234);}
  expect(()=>planLpcmEncoder('pcm_dvd','s16',2,0x3,32000)).toThrow(/48000, 96000 Hz/);
 });
 it('regroups PCM into frame_size frames, keeping pcm_dvd short frames and padding pcm_bluray with skip samples',async()=>{
  for(const codec of ['pcm_dvd','pcm_bluray'] as const){
   const plan=planLpcmEncoder(codec,'s16',2,0x3,48000),total=plan.geometry.frameSize*2+5;
   const pcm=Uint8Array.from({length:total*4},(_,i)=>i&0xff);
   async function* chunks():AsyncIterable<MediaPacket>{for(let at=0;at<pcm.length;at+=4*77)yield {streamIndex:0,data:pcm.subarray(at,Math.min(at+4*77,pcm.length)),pts:null,dts:null,duration:null,timeBase:{num:1n,den:48000n},flags:1};}
   const out:MediaPacket[]=[];for await(const packet of lpcmPackets(chunks(),{plan,channels:2,sampleRate:48000,startPts:0n,samples:BigInt(total)}))out.push(packet);
   expect(out.map(packet=>[packet.pts,packet.duration])).toEqual([[0n,BigInt(plan.geometry.frameSize)],[BigInt(plan.geometry.frameSize),BigInt(plan.geometry.frameSize)],[BigInt(plan.geometry.frameSize*2),5n]]);
   const totals=lpcmStreamTotals(plan,BigInt(total));
   expect(totals.packets).toBe(3n);expect(totals.bytes).toBe(BigInt(out.reduce((sum,packet)=>sum+packet.data.length,0)));
   if(codec==='pcm_bluray'){
    expect(out[2]!.data.length).toBe(4+240*4);
    const side=out[2]!.sideData![0]!;expect(side.type).toBe('skip_samples');expect(new DataView(side.data.buffer).getUint32(4,true)).toBe(235);
   }else{expect(out[2]!.data.length).toBe(3+5*4);expect(out[2]!.sideData).toBeUndefined();}
  }
 });
 it('writes the LPCM private stream 1 sub-header and refuses what mpeg_mux_init refuses',()=>{
  const muxer=new MpegPsMuxer('vob',[{kind:'audio',codec:'pcm_dvd',bitRate:2304000,cpb:null,sampleRate:96000,channels:2,bitsPerCodedSample:24}],{maxDelay:700000,maxPendingBytes:1<<24});
  const g=pcmDvdEncoderGeometry('s32',2,96000),payload=encodePcmDvdFrame(g,Int32Array.from(samples(168*2,24,3)),168);
  muxer.writePacket(0,payload,0n,0n,true);muxer.end();
  const data=muxer.take();
  // The first PES after the pack and system headers: private stream 1, substream 0xa0, one frame header, pointer 4, header 0x0c 0x91 0x80.
  const at=data.findIndex((_,i)=>data[i]===0&&data[i+1]===0&&data[i+2]===1&&data[i+3]===0xbd);
  expect(at).toBeGreaterThan(0);
  const headerLength=data[at+8]!,sub=at+9+headerLength;
  expect([...data.subarray(sub,sub+7)]).toEqual([0xa0,7,0,4,0x0c,0x91,0x80]);
  expect(()=>new MpegPsMuxer('vob',[{kind:'audio',codec:'pcm_dvd',bitRate:0,cpb:null,sampleRate:22050,channels:2,bitsPerCodedSample:16}],{maxDelay:700000,maxPendingBytes:1<<20})).toThrow(/Unsupported sample rate\./);
  const mpeg1=new MpegPsMuxer('mpeg',[{kind:'audio',codec:'pcm_dvd',bitRate:1536000,cpb:null,sampleRate:48000,channels:2,bitsPerCodedSample:16}],{maxDelay:700000,maxPendingBytes:1<<20});
  expect(mpeg1.warnings[0]).toMatch(/^pcm_dvd in MPEG-1 system streams is not widely supported/);
  expect(()=>mpeg1.writePacket(0,bytes([0x0c,0x01]),MPEG_PS_NOPTS,0n,true)).toThrow(MpegPsMuxError);
 });
 it('writes m2ts packets with the TP_extra_header, Blu-ray PIDs and the 32-packet padding',()=>{
  const muxer=new MpegTsMuxer([{kind:'audio',codec:'pcm_bluray',extradata:null,sampleRate:48000,language:null}],{maxDelay:700000n,maxPendingBytes:1<<24,m2ts:true});
  expect(muxer.warnings).toEqual(['frame size not set']);
  const g=pcmBlurayEncoderGeometry('s16',0x3,48000);
  for(let i=0;i<3;i++)muxer.writePacket(0,encodePcmBlurayFrame(g,Int16Array.from(samples(480,16,i)),240),BigInt(i*450),BigInt(i*450),true);
  muxer.flush();
  const data=muxer.take();
  expect(data.length%(192*32)).toBe(0);
  const pids=new Set<number>();
  for(let at=0;at<data.length;at+=192){expect(data[at+4]).toBe(0x47);pids.add(((data[at+5]!&0x1f)<<8)|data[at+6]!);}
  expect([...pids].sort((a,b)=>a-b)).toEqual([0x0000,0x0011,0x0100,0x1100,0x1fff]);
  // PMT: program_info with the HDMV registration and copy control descriptors, then stream type 0x80 on PID 0x1100.
  let pmt=-1;for(let at=0;at<data.length;at+=192)if((((data[at+5]!&0x1f)<<8)|data[at+6]!)===0x100){pmt=at+4;break;}
  const section=pmt+5;
  expect([...data.subarray(section+10,section+12)]).toEqual([0xf0,12]);
  expect([...data.subarray(section+12,section+24)]).toEqual([0x05,4,0x48,0x44,0x4d,0x56,0x88,4,0x0f,0xff,0xfc,0xfc]);
  expect([...data.subarray(section+24,section+27)]).toEqual([0x80,0xf1,0x00]);
  // The TP_extra_header of the first packet: (11 * 8 * 27 MHz + first_pcr) mod 0x3fffffff.
  const first=(11n*8n*27000000n+700000n*27n)%0x3fffffffn;
  expect(new DataView(data.buffer,data.byteOffset).getUint32(0)).toBe(Number(first));
 });
 it('names the private data fallback outside m2ts mode',()=>{
  const muxer=new MpegTsMuxer([{kind:'audio',codec:'pcm_bluray',extradata:null,sampleRate:48000,language:null}],{maxDelay:700000n,maxPendingBytes:1<<20});
  expect(muxer.warnings).toContain('Stream 0, codec pcm_bluray, is muxed as a private data stream and may not be recognized upon reading.');
 });
});
describe('MPEG program stream demuxing of pcm_dvd',()=>{
 const muxed=(format:'vob'|'dvd'|'mpeg',packets:number)=>{
  const g=pcmDvdEncoderGeometry('s16',2,48000),muxer=new MpegPsMuxer(format,[{kind:'audio',codec:'pcm_dvd',bitRate:g.bitRate,cpb:null,sampleRate:48000,channels:2,bitsPerCodedSample:16}],{maxDelay:700000,maxPendingBytes:1<<24});
  const payloads:Uint8Array[]=[];
  for(let i=0;i<packets;i++){const packet=encodePcmDvdFrame(g,Int16Array.from(samples(g.frameSize*2,16,i+1)),g.frameSize);payloads.push(packet.subarray(3));muxer.writePacket(0,packet,BigInt(i*941),BigInt(i*941),true);}
  muxer.end();
  return {data:muxer.take(),payload:Uint8Array.from(payloads.flatMap(part=>[...part]))};
 };
 const handle=(data:Uint8Array)=>({size:BigInt(data.length),readAt:async(offset:bigint,length:number)=>data.slice(Number(offset),Number(offset)+length)});
 it('scores program streams as mpegps_probe does',()=>{
  const {data}=muxed('vob',12);
  expect(mpegPsProbe(data.subarray(0,2048))).toBe(25);
  expect(mpegPsProbe(data.subarray(0,4096))).toBe(26);
  expect(mpegPsProbe(data)).toBe(52);
  expect(mpegPsProbe(new Uint8Array(4096))).toBe(0);
 });
 it('reads the LPCM substream back: payloads with the 3-byte header, the PTS of the PES packets, DVD navigation packets as data',async()=>{
  for(const format of ['vob','dvd','mpeg'] as const){
   const {data,payload}=muxed(format,12);
   const input=await MpegPsInput.open(handle(data),{maxReadBytes:1000,maxPacketBytes:65536,signal:new AbortController().signal});
   const audio:number[]=[];let packets=0,nav=0,withPts=0;
   for(let packet=await input.readPacket();packet;packet=await input.readPacket()){
    if(packet.codec==='dvd_nav_packet'){nav++;expect(packet.kind).toBe('data');continue;}
    expect(packet.codec).toBe('pcm_dvd');expect(packet.id).toBe(0xa0);
    expect([...packet.data.subarray(0,3)]).toEqual([0x0c,0x01,0x80]);
    audio.push(...packet.data.subarray(3));packets++;if(packet.pts!==null)withPts++;
   }
   expect(audio,format).toEqual([...payload]);
   expect(packets).toBeGreaterThan(10);expect(withPts).toBeGreaterThanOrEqual(packets-1);
   expect(nav).toBe(format==='dvd'?2:0);
  }
 });
 it('claims -f mpeg and program stream names into decoded-PCM outputs only',()=>{
  expect(mpegPsPcmDvdCandidate(parseArgv(['-f','mpeg','-i','/a.bin','-f','framemd5','/o']))).toBe('declared');
  expect(mpegPsPcmDvdCandidate(parseArgv(['-i','/a.vob','/o.wav']))).toBe('named');
  expect(mpegPsPcmDvdCandidate(parseArgv(['-i','/a.vob','-c','copy','/o.ts']))).toBeNull();
  expect(mpegPsPcmDvdCandidate(parseArgv(['-i','/a.wav','/o.wav']))).toBeNull();
 });
});
describe('mpegts_m2ts_mode (set_string_bool)',()=>{
 it('matches "auto" case-sensitively, the name lists case-insensitively and a whole base-10 strtol stored in an int',()=>{
  const accepted:readonly (readonly [string,-1|0|1])[]=[['auto',-1],['true',1],['TRUE',1],['y',1],['Yes',1],['enable',1],['enabled',1],['ON',1],['false',0],['N',0],['no',0],['disable',0],['Disabled',0],['off',0],['',0],['0',0],['1',1],['-1',-1],['+1',1],['-0',0],[' \t1',1],['001',1],['4294967297',1],['4294967295',-1],['99999999999999999999',-1],['-99999999999999999999',0]];
  for(const [value,expected] of accepted)expect(parseM2tsMode(value),JSON.stringify(value)).toBe(expected);
  for(const value of ['AUTO','Auto','2','-2','1x','1 ',' ','+','-','0x1','En','truee','4294967298']){
   let error:unknown;try{parseM2tsMode(value);}catch(caught){error=caught;}
   expect(error,JSON.stringify(value)).toBeInstanceOf(ExecutionError);
   expect((error as ExecutionError).message).toBe(`Unable to parse "mpegts_m2ts_mode" option value "${value}" as boolean`);
   expect((error as ExecutionError).exitCode).toBe(234);
  }
 });
});
