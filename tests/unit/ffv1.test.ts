import {describe,it,expect} from 'vitest';
import {createFfv1Encoder,createFfv1Decoder,Ffv1EncoderError,Ffv1DataError,Ffv1UnsupportedError,ffv1PixelFormat} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {BitWriter,BitReader,GrowableBytes,avCrc32Ieee,putSrGolomb,getSrGolomb} from '../../packages/avcodec/src/ffv1/bytes.js';
import {RangeEncoder,RangeDecoder,defaultOneState} from '../../packages/avcodec/src/ffv1/range-coder.js';
import {sliceCoord,fold,midPred} from '../../packages/avcodec/src/ffv1/common.js';
import {ver2State} from '../../packages/avcodec/src/ffv1/tables.js';
import {ffv1Formats,ffv1Frame,ffv1Expected,ffv1Profiles,ffv1Budget,framePixels} from '../helpers/ffv1-cases.js';

/** Naive MSB-first CRC-32 (poly 0x04C11DB7, init 0, no reflection); av_crc keeps it byte-swapped. */
function naiveCrc(data:Uint8Array):number{let crc=0;for(const byte of data){for(let bit=7;bit>=0;bit--){const top=(crc>>>31)^((byte>>bit)&1);crc=((crc<<1)^(top?0x04C11DB7:0))>>>0;}}return (((crc&255)<<24)|((crc&0xFF00)<<8)|((crc>>>8)&0xFF00)|(crc>>>24))>>>0;}
/** Naive bit-string restatement of set_sr_golomb (ffv1 limit 12). */
function naiveGolomb(i:number,k:number,esc:number):string{const v=i>=0?2*i:-2*i-1,e=Math.floor(v/2**k);if(e<12)return '0'.repeat(e)+'1'+(k?(v%2**k).toString(2).padStart(k,'0'):'');return (v-12+1).toString(2).padStart(12+esc,'0');}
const bitsOf=(bytes:Uint8Array,count:number)=>Array.from(bytes,b=>b.toString(2).padStart(8,'0')).join('').slice(0,count);

describe('FFV1 primitives',()=>{
 it('computes av_crc AV_CRC_32_IEEE like a naive bitwise CRC and self-checks with the LE32 trailer',()=>{
  let seed=7;const rand=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed>>>24;};
  for(const length of [0,1,2,3,7,64,1000]){const data=Uint8Array.from({length},rand),crc=avCrc32Ieee(0,data);expect(crc).toBe(naiveCrc(data));const framed=new Uint8Array(length+4);framed.set(data);new DataView(framed.buffer).setUint32(length,crc,true);expect(avCrc32Ieee(0,framed)).toBe(0);}
 });
 it('writes signed Golomb-Rice codes bit-exactly like a naive restatement and reads them back',()=>{
  for(const esc of [8,9])for(let k=0;k<=8;k++)for(const i of [-300,-129,-25,-7,-1,0,1,2,6,23,24,100,255]){
   if(Math.abs(i)>=2**(esc-1)+12)continue;
   const sink=new GrowableBytes(1024),writer=new BitWriter(sink,0,1024);putSrGolomb(writer,i,k,12,esc);const expected=naiveGolomb(i,k,esc),bytes=writer.flush();
   expect(bitsOf(sink.view(0,bytes),expected.length),`${i} k${k}`).toBe(expected);
   expect(getSrGolomb(new BitReader(sink.view(0,bytes+4),0,bytes),k,12,esc),`${i} k${k}`).toBe(i);
  }
 });
 it('round-trips range-coded symbols with default and version-2 state transitions',()=>{
  for(const custom of [false,true]){
   let seed=3;const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
   const values=Array.from({length:4000},(_,i)=>i%7===0?0:(((rand()>>>(rand()%31))|0)*(i%2?-1:1))|0);
   const sink=new GrowableBytes(1<<20),enc=new RangeEncoder(sink,0,1<<20);enc.buildDefaultStates();if(custom)enc.applyTransition(ver2State);
   const states=Array.from({length:4},()=>new Uint8Array(32).fill(128));values.forEach((v,i)=>enc.putSymbol(states[i%4]!,0,v,true));
   const size=enc.terminate(1),dec=new RangeDecoder(sink.view(0,size),0,size);dec.buildDefaultStates();if(custom)dec.applyTransition(ver2State);
   const read=Array.from({length:4},()=>new Uint8Array(32).fill(128));values.forEach((v,i)=>expect(dec.getSymbol(read[i%4]!,0,true)).toBe(v));
  }
  // Default transition table: strictly increasing one-state above 128 and the zero-state mirror.
  for(let i=128;i<248;i++)expect(defaultOneState[i]!).toBeGreaterThan(i);
 });
 it('restates fold, median prediction and slice coordinates',()=>{
  for(let d=-600;d<=600;d+=7){expect(fold(d,8)).toBe(((d+128)%256+256)%256-128);expect(fold(d,9)).toBe(((d+256)%512+512)%512-256);}
  for(const [a,b,c] of [[1,2,3],[3,2,1],[2,3,1],[5,5,1],[-4,7,0]])expect(midPred(a!,b!,c!)).toBe([a!,b!,c!].sort((x,y)=>x-y)[1]);
  for(const width of [1,17,63,64,1280])for(const n of [1,2,3,5]){const edges=Array.from({length:n+1},(_,i)=>sliceCoord(0x30004,width,i,n,1));expect(edges[0]).toBe(0);expect(edges[n]).toBe(width);for(let i=0;i<n;i++)expect(edges[i+1]).toBe(Math.floor(width*(i+1)/n));}
 });
});

describe('FFV1 encoder and decoder',()=>{
 it('reproduces the recorded Native default extradata for 64x48 yuv420p',()=>{
  // Recorded from the pinned darwin-arm64 reference: ffprobe -show_data of -c:v ffv1 output.
  const encoder=createFfv1Encoder({width:64,height:48,pixelFormat:'yuv420p',...ffv1Budget});
  expect(Buffer.from(encoder.extradata!).toString('hex')).toBe('562b84d19c052f413c6026e95c376f5d1b76979d3ac9c420431e8b9f5520512f4ef8a1683b9b17137c03');
  expect([encoder.version,encoder.microVersion,encoder.sliceCount,encoder.numHSlices,encoder.numVSlices,encoder.sliceCrc,encoder.coder]).toEqual([3,4,4,2,2,1,0]);
 });
 for(const profile of ffv1Profiles)it(`round-trips every scoped pixel format losslessly (${profile.name})`,()=>{
  // Upstream version 2 slice headers are undecodable for tiny frames (Native drops them too); see the dedicated test.
  for(const pixel of ffv1Formats)for(const [w,h] of profile.name==='level2-experimental'?[[33,17],[64,8]]:[[1,1],[5,3],[33,17]]){
   let encoder;try{encoder=createFfv1Encoder({width:w!,height:h!,pixelFormat:pixel,...profile.config,...ffv1Budget});}catch(error){expect(error).toBeInstanceOf(Ffv1EncoderError);continue;}
   const decoder=createFfv1Decoder({width:w!,height:h!,extradata:encoder.extradata,...ffv1Budget});
   (['noise','gradient','stripes','flat','noise'] as const).forEach((pattern,index)=>{const input=ffv1Frame(pixel,w!,h!,pattern,index+1),packet=encoder.encode(input.frame),frame=decoder.decode(packet.data);expect(frame.keyFrame).toBe(packet.keyFrame);expect(Buffer.from(framePixels(frame)),`${pixel} ${w}x${h} ${pattern}`).toEqual(Buffer.from(ffv1Expected(pixel,input.wire)));});
  }
 });
 it('refuses the upstream version 2 slice header that tiny frames cannot decode',()=>{
  const encoder=createFfv1Encoder({width:1,height:1,pixelFormat:'yuv444p',level:2,strict:-2,...ffv1Budget});
  expect(()=>createFfv1Decoder({width:1,height:1,extradata:encoder.extradata,...ffv1Budget}).decode(encoder.encode(ffv1Frame('yuv444p',1,1,'noise').frame).data)).toThrow('Invalid FFV1 slice position');
 });
 it('reads padded input rows and produces tight decoder rows',()=>{
  const input=ffv1Frame('yuv420p',9,5,'noise'),padded={...input.frame,planes:input.frame.planes.map((plane,i)=>{const w=i?5:9,rows=i?3:5,out=new Uint8Array((w+7)*rows).fill(99);for(let y=0;y<rows;y++)out.set(plane.subarray(y*w,(y+1)*w),y*(w+7));return out;}),linesizes:[16,12,12]};
  const encoder=createFfv1Encoder({width:9,height:5,pixelFormat:'yuv420p',...ffv1Budget}),reference=createFfv1Encoder({width:9,height:5,pixelFormat:'yuv420p',...ffv1Budget});
  const packet=encoder.encode(padded);expect(packet.data).toEqual(reference.encode(input.frame).data);
  const frame=createFfv1Decoder({width:9,height:5,extradata:encoder.extradata,...ffv1Budget}).decode(packet.data);expect(frame.linesizes).toEqual([9,5,5]);expect(framePixels(frame)).toEqual(input.wire);
 });
 it('emits keyframes on the GOP cadence and marks intra-only streams in extradata',()=>{
  const flags=(gopSize:number)=>{const encoder=createFfv1Encoder({width:8,height:8,pixelFormat:'gray',gopSize,...ffv1Budget});return Array.from({length:7},(_,i)=>encoder.encode(ffv1Frame('gray',8,8,'noise',i).frame).keyFrame);};
  expect(flags(12)).toEqual([true,false,false,false,false,false,false]);expect(flags(3)).toEqual([true,false,false,true,false,false,true]);expect(flags(0)).toEqual(Array(7).fill(true));expect(flags(1)).toEqual(Array(7).fill(true));
  const decoder=createFfv1Decoder({width:8,height:8,extradata:createFfv1Encoder({width:8,height:8,pixelFormat:'gray',...ffv1Budget}).extradata,...ffv1Budget});
  const encoder=createFfv1Encoder({width:8,height:8,pixelFormat:'gray',...ffv1Budget});encoder.encode(ffv1Frame('gray',8,8,'noise',1).frame);
  expect(()=>decoder.decode(encoder.encode(ffv1Frame('gray',8,8,'noise',2).frame).data)).toThrow('Cannot decode non-keyframe without valid keyframe');
 });
 it('refuses unsupported formats, options and budgets before encoding',()=>{
  const base={width:16,height:16,pixelFormat:'yuv420p',...ffv1Budget};
  for(const pixelFormat of ['yuv420p10le','gbrp','rgb24','nv12','ya8','bayer_rggb16le','gbrpf32le'])expect(()=>createFfv1Encoder({...base,pixelFormat})).toThrow(Ffv1EncoderError);
  expect(()=>createFfv1Encoder({...base,coder:-1})).toThrow('coder -1');
  expect(()=>createFfv1Encoder({...base,coder:3})).toThrow('Invalid FFV1 coder');
  expect(()=>createFfv1Encoder({...base,context:2})).toThrow('Invalid FFV1 context');
  expect(()=>createFfv1Encoder({...base,level:4,strict:-2})).toThrow('version 4 encoding is not supported');
  expect(()=>createFfv1Encoder({...base,sliceCrc:2,strict:-2})).toThrow('version 4 encoding is not supported');
  expect(()=>createFfv1Encoder({...base,width:0})).toThrow('Invalid FFV1 dimensions');
  expect(()=>createFfv1Encoder({...base,maxFrameBytes:0})).toThrow('resource budget');
  expect(()=>createFfv1Encoder({...base,maxFrameBytes:100})).toThrow('maxFrameBytes');
  const small=createFfv1Encoder({...base,maxPacketBytes:64});expect(()=>small.encode(ffv1Frame('yuv420p',16,16,'noise').frame)).toThrow('maxPacketBytes');
  const encoder=createFfv1Encoder(base),frame=ffv1Frame('yuv420p',16,16,'noise').frame;
  expect(()=>encoder.encode({...frame,width:15})).toThrow('geometry');
  expect(()=>encoder.encode({...frame,planes:[frame.planes[0]!.subarray(0,10),frame.planes[1]!,frame.planes[2]!]})).toThrow('storage');
  expect(()=>encoder.encode(frame,{sampleAspectRatio:{num:-1,den:1}})).toThrow('aspect');
  const controller=new AbortController();controller.abort();expect(()=>encoder.encode(frame,{signal:controller.signal})).toThrow();
  expect(ffv1PixelFormat('gray8')?.name).toBe('gray');expect(ffv1PixelFormat('gbrp')).toBeNull();
 });
 it('refuses malformed, truncated and out-of-scope bitstreams explicitly',()=>{
  const encoder=createFfv1Encoder({width:16,height:16,pixelFormat:'yuv420p',...ffv1Budget}),packet=encoder.encode(ffv1Frame('yuv420p',16,16,'noise').frame).data;
  const decoder=()=>createFfv1Decoder({width:16,height:16,extradata:encoder.extradata,...ffv1Budget});
  expect(()=>decoder().decode(packet.subarray(0,packet.length-3))).toThrow(Ffv1DataError);
  expect(()=>decoder().decode(new Uint8Array(0))).toThrow(Ffv1DataError);
  expect(()=>decoder().decode(new Uint8Array(ffv1Budget.maxPacketBytes+1))).toThrow('budget');
  const badExtradata=encoder.extradata!.slice();badExtradata[5]=badExtradata[5]!^1;expect(()=>createFfv1Decoder({width:16,height:16,extradata:badExtradata,...ffv1Budget})).toThrow(Ffv1DataError);
  expect(()=>createFfv1Decoder({width:16,height:16,extradata:encoder.extradata,maxFrameBytes:10,maxPacketBytes:1<<20}).decode(packet)).toThrow('maxFrameBytes');
  const controller=new AbortController();controller.abort();expect(()=>decoder().decode(packet,{signal:controller.signal})).toThrow();
  expect(new Ffv1UnsupportedError('x')).toBeInstanceOf(Error);
 });
});

describe('FFV1 command refusals happen before media handles open',()=>{
 async function run(args:string[],budget={maxResidentBytes:33554432,maxBufferBytes:4194304,maxPendingPackets:8,maxCpuTimeMs:10000}){let reads=0,writes=0;const api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){reads++;throw Error('input opened');},async openWrite(){writes++;throw Error('output opened');}}});const result=await api.exec(args);return {result,reads,writes};}
 const base=['-f','rawvideo','-pixel_format','yuv420p','-video_size','16x16','-i','/input','-c:v','ffv1'];
 it.each([
  [[...base,'-f','matroska','/output.mkv'],'Matroska'],
  [[...base,'/output.mkv'],'framecrc or -f rawvideo'],
  [[...base,'-pass','1','-f','framecrc','/output'],'two-pass'],
  [[...base,'-flags','+pass2','-f','framecrc','/output'],'two-pass'],
  [[...base,'-remap_mode','1','-f','framecrc','/output'],'remap'],
  [[...base,'-pix_fmt','yuv444p','-f','framecrc','/output'],'conversion'],
  [[...base,'-pix_fmt','yuv420p10le','-f','framecrc','/output'],'not supported'],
  [['-f','rawvideo','-pixel_format','rgb24','-video_size','16x16','-i','/input','-c:v','ffv1','-f','framecrc','/output'],'rgb24'],
  [[...base,'-coder','bogus','-f','framecrc','/output'],'Unable to parse'],
  [[...base,'-context','2','-f','framecrc','/output'],'out of range'],
  [[...base,'-g','-1','-f','framecrc','/output'],'Negative'],
  [[...base,'-frames:v','0','-f','framecrc','/output'],'zero selected frames'],
  [[...base,'-level','4','-strict','-2','-f','framecrc','/output'],'version 4'],
  [['-f','rawvideo','-pixel_format','yuv420p','-video_size','16x16','-framerate','1','-i','/input','-c:v','ffv1','-f','framecrc','/output'],'frame rates']
 ] as [string[],string][])('%j',async(args,message)=>{
  const {result,reads,writes}=await run(args);expect(result.exitCode).not.toBe(0);expect(JSON.stringify(result.diagnostics)).toContain(message);expect(reads).toBe(0);expect(writes).toBe(0);
 });
 it('refuses frame buffers above the configured budget before opening the input',async()=>{
  const {result,reads}=await run([...base,'-f','framecrc','/output'],{maxResidentBytes:1024,maxBufferBytes:256,maxPendingPackets:8,maxCpuTimeMs:10000});
  expect(result.exitCode).not.toBe(0);expect(JSON.stringify(result.diagnostics)).toContain('resource-budget');expect(reads).toBe(0);
 });
});
