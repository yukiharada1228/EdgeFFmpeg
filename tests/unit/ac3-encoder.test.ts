import {describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {Ac3Decoder,Ac3Encoder,Ac3EncodeError,Ac3ForwardMdctFloat,Ac3ForwardMdctInt32,ac3BitAllocationMayFail,ac3FfSqrt,ac3FrameSizer,ac3MulAdd31,ac3RescaleInt32,crc16Ansi,planAc3Encoder,AC3_ENCODER_CHANNEL_LAYOUTS,AC3_ENCODER_SAMPLE_RATES} from '@edge-ffmpeg/avcodec';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {ac3EncodeRequested,ac3InputSample,ac3LastDuration,compileAc3Request} from '../../packages/avformat/src/ac3-encode.js';
import {MpegTsMuxer} from '../../packages/avformat/src/mpegts-mux.js';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {collectingOutput} from '../helpers/output.js';

const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const popcount=(v:number)=>{let n=0;for(;v;v&=v-1)n++;return n;};
/** ATSC A/52 Table 5.18 (kb/s by frmsizecod/2) and Table 5.18 frame words, restated as data. */
const KBPS=[32,40,48,56,64,80,96,112,128,160,192,224,256,320,384,448,512,576,640];
const WORDS_44K=[69,87,104,121,139,174,208,243,278,348,417,487,557,696,835,975,1114,1253,1393];
/** Independent restatement of validate_options' bit rate choice: the nearest table rate, the lower one on a tie. */
function naiveBitRate(fbw:number,requested:bigint,rate:number){
 const wanted=requested===0n?[0,96000,192000,320000,384000,448000][fbw]!:Number(requested);
 let best=0;for(let i=1;i<KBPS.length;i++)if(Math.abs(KBPS[i]!*1000-wanted)<Math.abs(KBPS[best]!*1000-wanted))best=i;
 const words=rate===48000?KBPS[best]!*2:rate===32000?KBPS[best]!*3:WORDS_44K[best]!;
 return {bitRate:KBPS[best]!*1000,frameSizeCode:best*2,frameSizeMin:2*words};
}
/** The FFmpeg forward MDCT definition (ff_tx_mdct_naive_fwd) in double. */
function naiveMdct(src:ArrayLike<number>,scale:number):Float64Array{
 const len=256,phase=Math.PI/(4*len),out=new Float64Array(len);
 for(let i=0;i<len;i++){let sum=0;for(let j=0;j<2*len;j++)sum+=src[j]!*Math.cos((2*j+1+len)*(2*i+1)*phase);out[i]=sum*scale;}
 return out;
}
function signal(samples:number,channels:number,seed:number):Float64Array{
 const out=new Float64Array(samples*channels);let state=seed>>>0||1;
 for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){state=(Math.imul(state,1664525)+1013904223)>>>0;out[n*channels+c]=0.6*Math.sin(n*(0.013+0.007*c))+0.05*((state/4294967296)*2-1);}
 return out;
}
function planes(values:Float64Array,channels:number,frame:number,arithmetic:'float'|'fixed'){
 return Array.from({length:channels},(_,c)=>{const plane=arithmetic==='float'?new Float32Array(1536):new Int32Array(1536);for(let i=0;i<1536;i++){const v=values[(frame*1536+i)*channels+c]??0;plane[i]=arithmetic==='float'?Math.fround(v):Math.round(v*2147483647);}return plane;});
}
function wav(channels:number,rate:number,samples:number,mask:number,seed:number):Uint8Array{
 const values=signal(samples,channels,seed),data=new Uint8Array(samples*channels*2),view=new DataView(data.buffer);
 values.forEach((v,i)=>view.setInt16(i*2,Math.round(v*32767),true));
 const fmt=new Uint8Array(40),f=new DataView(fmt.buffer);
 f.setUint16(0,0xfffe,true);f.setUint16(2,channels,true);f.setUint32(4,rate,true);f.setUint32(8,rate*channels*2,true);f.setUint16(12,channels*2,true);f.setUint16(14,16,true);f.setUint16(16,22,true);f.setUint16(18,16,true);f.setUint32(20,mask,true);fmt.set([1,0,0,0,0,0,0x10,0,0x80,0,0,0xaa,0,0x38,0x9b,0x71],24);
 const out=new Uint8Array(68+data.length),o=new DataView(out.buffer),ascii=(at:number,text:string)=>{for(let i=0;i<4;i++)out[at+i]=text.charCodeAt(i);};
 ascii(0,'RIFF');o.setUint32(4,out.length-8,true);ascii(8,'WAVE');ascii(12,'fmt ');o.setUint32(16,40,true);out.set(fmt,20);ascii(60,'data');o.setUint32(64,data.length,true);out.set(data,68);
 return out;
}
function memory(bytes:Uint8Array):ReadHandle{return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}};}
function backend(files:Map<string,Uint8Array>,written:Map<string,()=>Uint8Array>){
 return new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return memory(input);},async openWrite(path):Promise<WriteHandle>{const out=collectingOutput();written.set(path,()=>out.bytes());return out.output;}},backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<14,maxPendingPackets:4,maxCpuTimeMs:60000}});
}

describe('ac3 / ac3_fixed encoders (ac3enc.c)',()=>{
 it('computes the rounded 64-bit products, the int32 rescale and ff_sqrt exactly',()=>{
  let state=1;const next=()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state|0;};
  for(let i=0;i<20000;i++){
   const a=next(),b=next(),c=i%3?next():0,d=i%5?next()>>(i%31):0;
   const exact=BigInt.asIntN(32,(BigInt(a)*BigInt(b)+BigInt(c)*BigInt(d)+0x40000000n)>>31n);
   expect(ac3MulAdd31(a,b,c,d),`${a} ${b} ${c} ${d}`).toBe(Number(exact));
  }
  for(const x of [0,1,-1,0.5,-0.5,0.70710678118654752,1e-9,0.99999999,-0.99999999]){
   const f=Math.fround(x*2147483648),r=Math.round(f),even=Math.abs(f-Math.trunc(f))===0.5?2*Math.round(f/2):r;
   expect(ac3RescaleInt32(x)).toBe(Math.max(-2147483648,Math.min(2147483647,even)));
  }
  for(let a=0;a<70000;a++)expect(ac3FfSqrt(a),String(a)).toBe(Math.floor(Math.sqrt(a)));
  for(let i=0;i<20000;i++){const a=(next()>>>2);expect(ac3FfSqrt(a),String(a)).toBe(Math.floor(Math.sqrt(a)));}
  expect(ac3FfSqrt(1073741824)).toBe(32768);
 });
 it('matches the MDCT definition: float within binary32 rounding, int32 at the 1/64 FOLD scale',()=>{
  const float=new Ac3ForwardMdctFloat(),fixed=new Ac3ForwardMdctInt32();
  for(let trial=0;trial<8;trial++){
   const x=new Float32Array(512),xi=new Int32Array(512);
   for(let i=0;i<512;i++){x[i]=Math.fround(Math.sin(i*(0.05+trial*0.3))*0.7+Math.cos(i*0.011*trial));xi[i]=Math.round(x[i]!*4e6);}
   const out=new Float32Array(256),outInt=new Int32Array(256);float.forward(out,0,x);fixed.forward(outInt,0,xi);
   const ref=naiveMdct(x,-2/512),refInt=naiveMdct(xi,-1/64);
   for(let k=0;k<256;k++){expect(Math.abs(out[k]!-ref[k]!),`${trial} ${k}`).toBeLessThan(2e-6);expect(Math.abs(outInt[k]!-refInt[k]!),`${trial} ${k}`).toBeLessThan(64);}
  }
 });
 it('plans bit rates, frame sizes and bandwidth like an independent restatement of validate_options',()=>{
  let planned=0;
  for(const mask of AC3_ENCODER_CHANNEL_LAYOUTS)for(const sampleRate of AC3_ENCODER_SAMPLE_RATES)for(const bitRate of [0n,1n,32000n,35999n,36000n,36001n,100000n,192000n,500000n,640000n,1000000n,4294967296n]){
   const plan=planAc3Encoder({arithmetic:'fixed',channelMask:mask,sampleRate,bitRate}),fbw=popcount(mask)-((mask&8)?1:0);
   expect({bitRate:plan.bitRate,frameSizeCode:plan.frameSizeCode,frameSizeMin:plan.frameSizeMin},`${mask} ${sampleRate} ${bitRate}`).toEqual(naiveBitRate(fbw,bitRate,sampleRate));
   expect(plan.bandwidthCode).toBeGreaterThanOrEqual(0);expect(plan.bandwidthCode).toBeLessThanOrEqual(60);
   if(plan.cplEnabled){expect(plan.cplEndBand).toBe(Math.trunc(plan.bandwidthCode/4)+3);expect(plan.cplStartBand).toBeLessThan(plan.cplEndBand);}
   planned++;
  }
  expect(planned).toBe(16*3*12);
  // Coupling needs two or more full-bandwidth channels; channel_coupling 0 disables it; cpl_start_band is clipped.
  expect(planAc3Encoder({arithmetic:'float',channelMask:4,sampleRate:48000,bitRate:0n,channelCoupling:1}).cplEnabled).toBe(false);
  expect(planAc3Encoder({arithmetic:'float',channelMask:3,sampleRate:48000,bitRate:0n,channelCoupling:0}).cplEnabled).toBe(false);
  expect(planAc3Encoder({arithmetic:'float',channelMask:3,sampleRate:48000,bitRate:640000n}).cplEnabled).toBe(false);
  // cpl_start 15 is clipped to cpl_end_band - 1: bandwidth code 48 ends coupling at band 15.
  expect(planAc3Encoder({arithmetic:'float',channelMask:3,sampleRate:48000,bitRate:640000n,channelCoupling:1}).cplStartBand).toBe(14);
  expect(planAc3Encoder({arithmetic:'float',channelMask:3,sampleRate:32000,bitRate:32000n,channelCoupling:1,cplStartBand:15}).cplStartBand).toBe(2);
  // validate_mix_level: within 0.01 of a listed level, else the default with the native warning.
  const mix=planAc3Encoder({arithmetic:'float',channelMask:0x37,sampleRate:48000,bitRate:0n,centerMixLevel:0.705,surroundMixLevel:0.3});
  expect([mix.centerMixLevel,mix.surroundMixLevel,mix.warnings]).toEqual([0,1,['requested surround_mix_level is not valid. using default value: 0.500']]);
  expect(()=>planAc3Encoder({arithmetic:'float',channelMask:0x1ff,sampleRate:48000,bitRate:0n})).toThrow(Ac3EncodeError);
  expect(()=>planAc3Encoder({arithmetic:'float',channelMask:3,sampleRate:22050,bitRate:0n})).toThrow(/sample rate/);
 });
 it('alternates 44.1 kHz frame sizes so the average matches the bit rate',()=>{
  for(const kbps of KBPS){
   const plan=planAc3Encoder({arithmetic:'fixed',channelMask:3,sampleRate:44100,bitRate:BigInt(kbps*1000)}),next=ac3FrameSizer(plan);
   let bits=0,samples=0;
   for(let frame=1;frame<=2000;frame++){
    const size=next();expect([plan.frameSizeMin,plan.frameSizeMin+2]).toContain(size);bits+=size*8;samples+=1536;
    // The running total never trails the nominal bit count by a whole short frame, nor leads it by more than one padding.
    const nominal=samples*plan.bitRate/44100;
    expect(bits-nominal,`${kbps} ${frame}`).toBeGreaterThan(-plan.frameSizeMin*8);expect(bits-nominal,`${kbps} ${frame}`).toBeLessThan(16+plan.frameSizeMin*8);
   }
   const fixed=ac3FrameSizer(planAc3Encoder({arithmetic:'fixed',channelMask:3,sampleRate:48000,bitRate:BigInt(kbps*1000)}));
   expect(fixed()).toBe(kbps*4);
  }
 });
 it('writes frames the independent AC-3 decoder parses with valid CRCs and close reconstruction',()=>{
  for(const [arithmetic,mask,rate] of [['float',3,48000],['fixed',3,44100],['float',0x3f,48000],['fixed',0x3f,32000],['float',4,44100],['fixed',0x10b,48000],['float',0x607,44100]] as const){
   const channels=popcount(mask),frames=12,values=signal(1536*frames,channels,mask+rate);
   const encoder=new Ac3Encoder({arithmetic,channelMask:mask,sampleRate:rate,bitRate:0n}),decoder=new Ac3Decoder();
   const decoded:Float32Array[][]=[];
   for(let frame=0;frame<frames;frame++){
    const packet=encoder.encodeFrame(planes(values,channels,frame,arithmetic)).slice();
    expect(packet.length).toBe(rate===44100?packet.length:encoder.plan.frameSizeMin);
    // crc1 over the first 5/8 of the frame and crc2 over the rest: the CRC of each region including its word is 0.
    const fs58=((packet.length>>2)+(packet.length>>4))<<1;
    expect(crc16Ansi(packet,2,fs58)).toBe(0);expect(crc16Ansi(packet,fs58,packet.length)).toBe(0);
    const result=decoder.decode(packet);
    expect(result.frame,`${arithmetic} ${mask} ${frame}`).not.toBeNull();
    const out=result.frame!;expect(out.concealed).toBe(false);expect(out.sampleRate).toBe(rate);expect(out.channels).toBe(channels);
    decoded.push([...out.planes]);
   }
   // The decoder's output is delayed by 256 samples (initial_padding); compare the middle frames channel by channel.
   const order=decoded[0]!.length;expect(order).toBe(channels);
   let signalPower=0,noise=0;
   for(let frame=2;frame<frames-1;frame++)for(let i=0;i<1536;i++){
    const at=frame*1536+i-256;
    // The decoder outputs in the stream's native layout order, which is the input order here.
    for(let c=0;c<channels;c++){if(mask&8&&c===3)continue;const x=values[at*channels+c]!,y=decoded[frame]![c]![i]!;signalPower+=x*x;noise+=(x-y)*(x-y);}
   }
   expect(10*Math.log10(signalPower/noise),`${arithmetic} ${mask}`).toBeGreaterThan(20);
  }
 });
 it('knows when cbr_bit_allocation cannot fail, and fails only where the bound allows it',()=>{
  let mayFail=0,failed=0;
  for(const mask of [4,3,0x3f,0x60f,0x107,0xb])for(const kbps of [32,40,48,56,64,80,96,640]){
   const plan=planAc3Encoder({arithmetic:'fixed',channelMask:mask,sampleRate:48000,bitRate:BigInt(kbps*1000)}),may=ac3BitAllocationMayFail(plan);
   if(may)mayFail++;
   const channels=popcount(mask),values=new Float64Array(1536*4*channels);let state=mask+kbps;
   for(let i=0;i<values.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;values[i]=(state/4294967296)*2-1;}
   const encoder=new Ac3Encoder({arithmetic:'fixed',channelMask:mask,sampleRate:48000,bitRate:BigInt(kbps*1000)});
   try{for(let frame=0;frame<4;frame++)encoder.encodeFrame(planes(values,channels,frame,'fixed'));}
   catch(error){expect(error).toBeInstanceOf(Ac3EncodeError);expect((error as Ac3EncodeError).code).toBe('bit-allocation');expect(may,`${mask} ${kbps}`).toBe(true);failed++;}
  }
  expect(failed).toBeGreaterThan(0);expect(mayFail).toBeGreaterThanOrEqual(failed);
  for(const mask of AC3_ENCODER_CHANNEL_LAYOUTS)expect(ac3BitAllocationMayFail(planAc3Encoder({arithmetic:'fixed',channelMask:mask,sampleRate:44100,bitRate:0n})),String(mask)).toBe(false);
 });
 it('converts WAV samples to the encoder inputs like an independent restatement of audioconvert.c',()=>{
  const bytes=new Uint8Array(8),view=new DataView(bytes.buffer);
  for(const v of [-32768,-1,0,1,12345,32767]){view.setInt16(0,v,true);expect(ac3InputSample(view,0,'pcm_s16le','float')).toBe(v/32768);expect(ac3InputSample(view,0,'pcm_s16le','fixed')).toBe(v*65536);}
  for(const v of [-8388608,-1,0,1,8388607]){bytes[0]=v&255;bytes[1]=(v>>8)&255;bytes[2]=(v>>16)&255;expect(ac3InputSample(view,0,'pcm_s24le','fixed')).toBe(v*256);expect(ac3InputSample(view,0,'pcm_s24le','float')).toBe(v/8388608);}
  for(const v of [-2147483648,-1,0,1,2147483647,16777217]){view.setInt32(0,v,true);expect(ac3InputSample(view,0,'pcm_s32le','fixed')).toBe(v);expect(ac3InputSample(view,0,'pcm_s32le','float')).toBe(Math.fround(v)/2147483648);}
  for(const v of [0,1,127,128,255]){bytes[0]=v;expect(ac3InputSample(view,0,'pcm_u8','fixed')).toBe((v-128)*16777216);expect(ac3InputSample(view,0,'pcm_u8','float')).toBe((v-128)/128);}
  // llrintf(x * 2^31) with round-half-even, clipped to int32.
  for(const [x,expected] of [[0.5,1073741824],[1,2147483647],[-1,-2147483648],[2,2147483647],[-3,-2147483648],[1.5/2147483648,2],[2.5/2147483648,2],[-2.5/2147483648,-2]] as const){
   view.setFloat32(0,x,true);expect(ac3InputSample(view,0,'pcm_f32le','fixed'),String(x)).toBe(expected);
   view.setFloat64(0,x,true);expect(ac3InputSample(view,0,'pcm_f64le','fixed'),String(x)).toBe(expected);
  }
  view.setFloat64(0,0.1,true);expect(ac3InputSample(view,0,'pcm_f64le','float')).toBe(Math.fround(0.1));
  expect([1,255,256,1279,1280,1281,1536].map(ac3LastDuration)).toEqual([257,511,512,1535,1536,1536,1536]);
 });
 it('parses the encoder options like av_opt_set and routes only AC-3 encodes',()=>{
  const compile=(args:string[])=>compileAc3Request(parseArgv(['-i','/in.wav',...args]),'darwin-arm64');
  expect(compile(['-c:a','ac3','/o.ac3']).encoder).toEqual({arithmetic:'float',bitRate:0n,dialogueLevel:-31,dolbySurroundMode:-1,centerMixLevel:Math.fround(0.5946035575013605),surroundMixLevel:0.5,stereoRematrixing:true,channelCoupling:-1,cplStartBand:-1});
  expect(compile(['-c:a','ac3_fixed','-b:a','448k','-dialnorm','-5.5','-dsur_mode','on','-center_mixlev','max/2','-surround_mixlev','default','-stereo_rematrixing','no','-channel_coupling','auto','-cpl_start_band','max','/o.ac3']).encoder)
   .toEqual({arithmetic:'fixed',bitRate:448000n,dialogueLevel:-6,dolbySurroundMode:2,centerMixLevel:0.5,surroundMixLevel:0.5,stereoRematrixing:false,channelCoupling:-1,cplStartBand:15});
  expect(compile(['-acodec','ac3','-ab','96000','-dialnorm:a','-2.5','-stereo_rematrixing:a:0','1','/o.mka','-bitexact'].slice(0,-2).concat(['-bitexact','/o.mka'])).encoder).toMatchObject({bitRate:96000n,dialogueLevel:-2,stereoRematrixing:true});
  expect(compile(['/o.ac3']).codec).toBe('ac3');expect(compile(['-bitexact','/o.mkv']).format).toBe('matroska');
  expect(compile(['-c:a','ac3','-f','mpegts','/o.bin']).format).toBe('mpegts');expect(compile(['-c:a','ac3','/o.m4a']).format).toBe('ipod');
  for(const [args,status,message] of [
   [['-c:a','ac3','-dialnorm','0','/o.ac3'],222,"Value 0.000000 for parameter 'dialnorm' out of range [-31 - -1]"],
   [['-c:a','ac3','-dialnorm','1/0','/o.ac3'],222,"Value inf for parameter 'dialnorm' out of range [-31 - -1]"],
   [['-c:a','ac3','-cpl_start_band','x','/o.ac3'],234,'Unable to parse "cpl_start_band" option value "x"'],
   [['-c:a','ac3','-stereo_rematrixing','-1','/o.ac3'],234,'Unable to parse "stereo_rematrixing" option value "-1" as boolean'],
   [['-c:a','ac3','-surround_mixlev','-0.5','/o.ac3'],222,"Value -0.500000 for parameter 'surround_mixlev' out of range [0 - 1]"],
  ] as const){
   let thrown:unknown=null;try{compile([...args]);}catch(error){thrown=error;}
   expect(thrown,args.join(' ')).toMatchObject({message,exitCode:status});
  }
  for(const [args,message] of [[['-c:a','eac3','/o.mov'],/E-AC-3 output to "mov" is not implemented/],[['-c:a','ac3','-room_type','small','/o.ac3'],/room_type/],[['-c:a','ac3','/o.avi'],/\.avi/],[['-c:a','ac3','/o.m2ts'],/M2TS/],[['-c:a','ac3','/o.mkv'],/requires -bitexact/],[['-c:a','mp2','-c:a','ac3','-c:v','x','/o.ac3'],/codec option/]] as const)
   expect(()=>compile([...args]),args.join(' ')).toThrow(message);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.wav','/o.ac3']))).toBe(true);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.wav','/o.mka']))).toBe(true);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.ac3','/o.ac3']))).toBe(false);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.ac3','-c:a','eac3','/o.ac3']))).toBe(false);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.flac','-c:a','ac3','/o.ac3']))).toBe(true);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.wav','-c:a','pcm_s16le','/o.mka']))).toBe(false);
  expect(ac3EncodeRequested(parseArgv(['-i','/a.wav','/o.mp4']))).toBe(false);
  expect(ac3EncodeRequested(parseArgv(['-c:a','ac3','-i','/a.ac3','-f','s16le','/o']))).toBe(false);
 });
 it('describes AC-3 in the MPEG-TS PMT with stream type 0x81, the AC-3 registration descriptor and private_stream_1 PES',()=>{
  const muxer=new MpegTsMuxer([{kind:'audio',codec:'ac3',extradata:null,sampleRate:48000,frameSize:1536,language:null}],{maxDelay:700000n,maxPendingBytes:188*64});
  const frame=new Uint8Array(768);frame[0]=0x0b;frame[1]=0x77;
  muxer.writePacket(0,frame,0n,0n,true);muxer.flush();
  const bytes=muxer.take(),packets=Array.from({length:bytes.length/188},(_,i)=>bytes.subarray(i*188,i*188+188));
  const pmt=packets.find(p=>((p[1]!&0x1f)<<8|p[2]!)===0x1000)!;
  // section: pointer 0, table id 2, ..., then the stream loop: type 0x81, PID 0x100, ES info with the registration descriptor.
  const section=pmt.subarray(5);expect(section[0]).toBe(0x02);
  const loop=section.subarray(12);expect(Array.from(loop.subarray(0,11))).toEqual([0x81,0xe1,0x00,0xf0,0x06,0x05,0x04,0x41,0x43,0x2d,0x33]);
  const pes=packets.find(p=>((p[1]!&0x1f)<<8|p[2]!)===0x100&&(p[1]!&0x40))!,start=pes[3]!&0x20?5+pes[4]!:4;
  expect(Array.from(pes.subarray(start,start+4))).toEqual([0,0,1,0xbd]);
 });
 it('writes recorded native outputs through the backend and refuses unported shapes without output',async()=>{
  const files=new Map([['/st.wav',wav(2,48000,5000,3,1)],['/six.wav',wav(6,44100,4000,0x3f,2)],['/r22.wav',wav(2,22050,500,3,3)]]),written=new Map<string,()=>Uint8Array>(),ffmpeg=backend(files,written);
  // SHA-256 of the pinned darwin-arm64 reference's outputs for the same WAV inputs and arguments.
  const recorded:[string[],string][]=[
   [['-i','/st.wav','-c:a','ac3','/a.ac3'],'314c066f050c9612b33219d71e9bce474833293e6b2143576644c855a787dfa1'],
   [['-i','/st.wav','-c:a','ac3_fixed','-b:a','128k','/b.ac3'],'c02215cc129f7fe1e6d2f4fbbe28279dd5b6ac7107d5df6f1747088e0357963c'],
   [['-i','/six.wav','-c:a','ac3','/c.ac3'],'38eb3e8316d57824d24d4ecccda36bccb7705d1127439563d1be57e82c5d2907'],
   [['-i','/six.wav','-c:a','ac3_fixed','-bitexact','/d.mka'],'73fce2be63691ad525c3bdfbeb499e4813f45d07384291d9462b0bc3d4b43ed2'],
   [['-i','/st.wav','-c:a','ac3','/e.mp4'],'0f9a162ca3e7a5ab8ca755d9e40583eb17a3a4a07c555eda98774611cb98f886'],
   [['-i','/st.wav','-c:a','ac3_fixed','/f.ts'],'083330a904071d78485f6f643d890586e4eda64060b76876b7132826bc78831f'],
  ];
  const digests:string[]=[];
  for(const [args] of recorded){
   const result=await ffmpeg.exec(['-y',...args]);expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(0);
   digests.push(sha(written.get(args.at(-1)!)!()));
  }
  expect(digests).toEqual(recorded.map(([,digest])=>digest));
  written.clear();
  for(const [args,status,message] of [
   [['-i','/r22.wav','-c:a','ac3','/x.ac3'],1,"automatic resampling from 22050 Hz"],
   [['-i','/six.wav','-c:a','ac3','-b:a','32k','/x.ac3'],234,'Bit allocation failed. Try increasing the bitrate.'],
   [['-i','/six.wav','-c:a','ac3','/x.mov'],1,'MOV output of AC-3 with more than two channels'],
   [['-i','/st.wav','-c:a','ac3','-af','volume=2','/x.ac3'],1,'Audio filters before AC-3 encoding'],
  ] as const){
   const result=await ffmpeg.exec(['-y',...args]);
   expect(result.exitCode,args.join(' ')).toBe(status);expect(result.diagnostics.at(-1)?.message,args.join(' ')).toContain(message);
  }
  expect(written.size).toBe(0);
 });
});
