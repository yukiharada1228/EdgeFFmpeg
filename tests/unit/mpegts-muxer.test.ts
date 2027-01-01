import {expect,it} from 'vitest';
import type {WriteHandle} from '@edge-ffmpeg/core';
import {ExecutionError} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {encodeStr8,findStartCode,h264WithAud,MpegTsMuxer,MpegTsMuxError,mpegTsNeedsMp4ToAnnexB,MPEGTS_PES_PAYLOAD_SIZE,audioFrameDuration} from '../../packages/avformat/src/mpegts-mux.js';
import type {MpegTsMuxStream} from '../../packages/avformat/src/mpegts-mux.js';
import {interleaveByDts,mpegTsOutputFormat,mpegTsOutputRequested,mpegTsServiceMetadata,preflightMpegTsOutput,rescaleDelta,writeMpegTs} from '../../packages/avformat/src/mpegts-output.js';

// ---- Independent naive restatements (bitwise CRC, whole-PES construction, linear NAL scans), not the port's code. ----
function crc32Mpeg(bytes:readonly number[]):number{
 let crc=0xffffffff;
 for(const byte of bytes)for(let bit=7;bit>=0;bit--){const top=(crc>>>31)&1,input=(byte>>bit)&1;crc=(crc<<1)>>>0;if(top^input)crc=(crc^0x04c11db7)>>>0;}
 return crc>>>0;
}
const be16=(value:number)=>[value>>8&0xff,value&0xff];
/** One long-form PSI section with its CRC, in one TS packet (every section here is shorter than 183 bytes). */
function sectionPacket(pid:number,cc:number,tid:number,body:readonly number[],sdt=false):number[]{
 const section=[tid,...be16((sdt?0xf000:0xb000)|(body.length+5+4)),0x00,0x01,0xc1,0x00,0x00,...body];
 const crc=crc32Mpeg(section);section.push(crc>>>24,crc>>>16&0xff,crc>>>8&0xff,crc&0xff);
 const packet=[0x47,0x40|pid>>8,pid&0xff,0x10|cc,0x00,...section];
 while(packet.length<188)packet.push(0xff);
 return packet;
}
interface NaiveStream {codec:'h264'|'aac'|'mp2'|'mp3';kind:'video'|'audio';sampleRate?:number;frameSize?:number;rate?:[bigint,bigint];language:string|null;disposition?:number;extradata:Uint8Array|null}
/** The whole muxer as prose: tables, PCR, PES headers, stuffing, audio grouping, in the simplest construction. */
function naiveMux(streams:readonly NaiveStream[],packets:readonly {stream:number;data:Uint8Array;dts:bigint;pts:bigint;key:boolean}[]):Uint8Array{
 const out:number[]=[],cc=new Map<number,number>(),next=(pid:number)=>{const value=((cc.get(pid)??15)+1)&15;cc.set(pid,value);return value;};
 const pcrIndex=streams.findIndex(stream=>stream.kind==='video')>=0?streams.findIndex(stream=>stream.kind==='video'):0;
 const ceil=(a:bigint,b:bigint)=>(a+b-1n)/b;
 const pcrStream=streams[pcrIndex]!;let frame:bigint;
 if(pcrStream.kind==='video')frame=pcrStream.rate&&pcrStream.rate[0]?ceil(pcrStream.rate[1]*27000000n,pcrStream.rate[0]):0n;
 else{const size=pcrStream.codec==='mp2'?1152:pcrStream.codec==='mp3'?(pcrStream.sampleRate!<=24000?576:1152):512;frame=ceil(BigInt(size)*27000000n,BigInt(pcrStream.sampleRate!));}
 const period=frame>0n&&frame<=2700000n?frame*(2700000n/frame):1n;
 let lastPcr=18900000n-period,lastPat:bigint|null=null,lastSdt:bigint|null=null;
 const prevKey=streams.map(()=>false);
 const pat=()=>out.push(...sectionPacket(0,next(0),0x00,[0x00,0x01,0xf0,0x00]));
 const pmt=()=>{
  const body=[...be16(0xe000|(0x100+pcrIndex)),0xf0,0x00];
  streams.forEach((stream,i)=>{
   const type=stream.codec==='h264'?0x1b:stream.codec==='aac'?0x0f:stream.sampleRate!<32000?0x04:0x03,descriptors:number[]=[];
   // Dispositions: clean effects (0x200) audio_type 1, else hearing impaired (0x80) 2, else visual impaired (0x100) 3;
   // any of them writes "und" when there is no language of three or more characters.
   const disposition=stream.disposition??0,audioType=disposition&0x200?1:disposition&0x80?2:disposition&0x100?3:0;
   const language=stream.language!==null&&stream.language.length>=3?stream.language:disposition&0x380?'und':null;
   if(stream.kind==='audio'&&language!==null){
    const codes=language.split(',').filter(code=>code.length===3);
    const entries:number[]=[];for(const code of codes)entries.push(code.charCodeAt(0),code.charCodeAt(1),code.charCodeAt(2),audioType);
    if(entries.length)descriptors.push(0x0a,entries.length,...entries);
   }
   body.push(type,0xe1,i,0xf0,descriptors.length,...descriptors);
  });
  out.push(...sectionPacket(0x1000,next(0x1000),0x02,body));
 };
 const sdt=()=>{const descriptor=[0x01,6,...Buffer.from('FFmpeg'),9,...Buffer.from('Service01')];out.push(...sectionPacket(0x11,next(0x11),0x42,[0xff,0x01,0xff,0x00,0x01,0xfc,...be16(0x8000|(descriptor.length+2)),0x48,descriptor.length,...descriptor],true));};
 const pes=(index:number,payload:Uint8Array,pts:bigint,dts:bigint,key:boolean)=>{
  const stream=streams[index]!,pid=0x100+index,video=stream.kind==='video';
  const header=[0,0,1,video?0xe0:0xc0];
  const both=dts!==pts,headerLength=both?10:5,length=video?0:payload.length+headerLength+3>0xffff?0:payload.length+headerLength+3;
  header.push(...be16(length),0x80,both?0xc0:0x80,headerLength);
  const stamp=(prefix:number,value:bigint)=>[prefix<<4|Number(value>>30n&7n)<<1|1,...be16(Number(value>>15n&0x7fffn)<<1|1),...be16(Number(value&0x7fffn)<<1|1)];
  header.push(...stamp(both?3:2,pts));if(both)header.push(...stamp(1,dts));
  const bytes=[...header,...payload];let force=video&&key&&!prevKey[index],first=true,at=0;
  const pcr=(dts-63000n)*300n;
  while(at<bytes.length){
   if(lastSdt===null||pcr-lastSdt>=13500000n){lastSdt=lastSdt===null||pcr>lastSdt?pcr:lastSdt;sdt();}
   if(lastPat===null||pcr-lastPat>=2700000n||force){lastPat=lastPat===null||pcr>lastPat?pcr:lastPat;pat();pmt();}
   force=false;
   let withPcr=false;
   if(index===pcrIndex&&first&&pcr-lastPcr>=period){lastPcr=pcr-period>lastPcr+period?pcr-period:lastPcr+period;withPcr=true;}
   const rai=first&&key;if(rai&&index===pcrIndex)withPcr=true;
   let adaptation:number[]|null=null;
   if(rai||withPcr){adaptation=[(rai?0x40:0)|(withPcr?0x10:0)];if(withPcr){const base=pcr/300n,ext=Number(pcr%300n);adaptation.push(Number(base>>25n&0xffn),Number(base>>17n&0xffn),Number(base>>9n&0xffn),Number(base>>1n&0xffn),(Number(base&1n)<<7|ext>>8|0x7e)&0xff,ext&0xff);}}
   const room=184-(adaptation?adaptation.length+1:0),take=Math.min(room,bytes.length-at);
   if(take<room){
    const total=184-take;
    if(adaptation){adaptation.push(...Array(total-1-adaptation.length).fill(0xff));}
    else adaptation=total===1?[]:[0x00,...Array(total-2).fill(0xff)];
   }
   const packet=[0x47,(first?0x40:0)|pid>>8,pid&0xff,(adaptation?0x30:0x10)|next(pid)];
   if(adaptation)packet.push(adaptation.length,...adaptation);
   packet.push(...bytes.slice(at,at+take));at+=take;first=false;
   expect(packet.length).toBe(188);out.push(...packet);
  }
  prevKey[index]=key;
 };
 const queue=streams.map(()=>({data:[] as number[],pts:0n,dts:0n,key:false}));
 for(const packet of packets){
  const stream=streams[packet.stream]!,pts=packet.pts+126000n,dts=packet.dts+126000n;let data=[...packet.data];
  if(stream.codec==='h264'&&!(data[0]===0&&data[1]===0&&data[2]===0&&data[3]===1&&data[4]===9||data[0]===0&&data[1]===0&&data[2]===1&&data[3]===9))data=[0,0,0,1,9,0xf0,...data];
  if(stream.codec==='aac'&&!(data[0]===0xff&&(data[1]!&0xf0)===0xf0)){const frame=7+data.length,asc=stream.extradata!,aot=asc[0]!>>3,sri=(asc[0]!&7)<<1|asc[1]!>>7,channels=asc[1]!>>3&15;data=[0xff,0xf1,((aot-1)<<6|sri<<2|channels>>2)&0xff,((channels&3)<<6|frame>>11)&0xff,frame>>3&0xff,(frame&7)<<5|0x1f,0xfc,...data];}
  const q=queue[packet.stream]!;
  if(q.data.length&&(q.data.length+data.length>2930||dts-q.dts>=31500n)){pes(packet.stream,Uint8Array.from(q.data),q.pts,q.dts,q.key);q.data=[];}
  if(stream.kind==='video'||data.length>2930){pes(packet.stream,Uint8Array.from(data),pts,dts,packet.key);continue;}
  if(!q.data.length){q.pts=pts;q.dts=dts;q.key=packet.key;}
  q.data.push(...data);
 }
 queue.forEach((q,i)=>{if(q.data.length)pes(i,Uint8Array.from(q.data),q.pts,q.dts,q.key);});
 return Uint8Array.from(out);
}
/** A deterministic generator. */
function lcg(seed:number){let state=seed>>>0;return ()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};}
const randomBytes=(random:()=>number,length:number,avoidZero=true)=>Uint8Array.from({length},()=>avoidZero?1+Math.floor(random()*255):Math.floor(random()*256));

it('matches the naive restatement of the whole muxer on 400 generated H.264 + audio streams',()=>{
 for(let seed=1;seed<=400;seed++){
  const random=lcg(seed),audioCodec=(['aac','mp2','mp3'] as const)[seed%3]!,rate=[8000,22050,32000,44100,48000][seed%5]!;
  const withVideo=seed%4!==0;
  const streams:NaiveStream[]=[];
  if(withVideo)streams.push({codec:'h264',kind:'video',rate:[BigInt([25,30,24,60,1][seed%5]!),1n],language:null,extradata:Uint8Array.of(1,0x64,0,0x1f,0xff,0xe0,0)});
  streams.push({codec:audioCodec,kind:'audio',sampleRate:rate,frameSize:1024,language:['eng',null,'und','fra,deu','ab','eng,xx,spa'][seed%6]!,disposition:[0,0x80,0x100,0x200,0x380,0x8|0x2,0x10000|0x80,0x1][seed%8]!,extradata:audioCodec==='aac'?Uint8Array.of(0x12,0x10):null});
  if(seed%7===0&&withVideo)streams.reverse();
  const packets:{stream:number;data:Uint8Array;dts:bigint;pts:bigint;key:boolean}[]=[];
  let vdts=BigInt(Math.floor(random()*5000))-3600n,adts=BigInt(Math.floor(random()*3000));
  const count=10+Math.floor(random()*80);
  for(let i=0;i<count;i++){
   streams.forEach((stream,index)=>{
    if(random()<0.3)return;
    if(stream.kind==='video'){
     const size=1+Math.floor(random()*(random()<0.2?9000:400)),body=randomBytes(random,size);
     const data=random()<0.5?Uint8Array.from([0,0,0,1,0x65,...body]):random()<0.5?Uint8Array.from([0,0,0,1,9,0xf0,0,0,1,0x41,...body]):Uint8Array.from([0,0,1,0x41,...body]);
     const reorder=BigInt(Math.floor(random()*3))*3600n;
     packets.push({stream:index,data,dts:vdts,pts:vdts+reorder,key:random()<0.2});vdts+=1800n+BigInt(Math.floor(random()*4000));
    }else{
     const size=2+Math.floor(random()*(random()<0.05?3500:600));
     packets.push({stream:index,data:randomBytes(random,size),dts:adts,pts:adts,key:true});adts+=BigInt(Math.floor(random()*5000));
    }
   });
  }
  if(!packets.length)continue;
  const sorted=interleaveByDts(packets,streams.length);
  const shift=sorted[0]!.dts<0n?-sorted[0]!.dts:0n,shifted=sorted.map(packet=>({...packet,dts:packet.dts+shift,pts:packet.pts+shift}));
  const muxer=new MpegTsMuxer(streams.map(stream=>({kind:stream.kind,codec:stream.codec,extradata:stream.extradata,language:stream.language,disposition:stream.disposition??0,...(stream.sampleRate?{sampleRate:stream.sampleRate,frameSize:stream.frameSize}:{}),...(stream.rate?{avgFrameRate:{num:stream.rate[0],den:stream.rate[1]}}:{})})),{maxDelay:700000n,maxPendingBytes:1<<26});
  for(const packet of shifted)muxer.writePacket(packet.stream,packet.data,packet.pts,packet.dts,packet.key);
  muxer.flush();
  const actual=muxer.take(),expected=naiveMux(streams,shifted);
  expect(actual.length,`seed ${seed}`).toBe(expected.length);
  expect(Buffer.compare(Buffer.from(actual),Buffer.from(expected)),`seed ${seed}`).toBe(0);
 }
});

it('builds the known-answer PAT, PMT and SDT of a one-video one-audio output',()=>{
 const muxer=new MpegTsMuxer([{kind:'video',codec:'h264',extradata:null,avgFrameRate:{num:25n,den:1n},language:'eng'},{kind:'audio',codec:'mp2',extradata:null,sampleRate:44100,language:'eng'}],{maxDelay:700000n,maxPendingBytes:1<<20});
 muxer.writePacket(0,Uint8Array.of(0,0,0,1,0x65,0x88),0n,0n,true);
 const bytes=muxer.take();
 // The SDT, then PAT and PMT (the first PCR), then the video PES.
 expect(Buffer.from(bytes.subarray(0,48)).toString('hex')).toBe('4740111000 42f025 0001 c1 0000 ff01 ff 0001 fc 8014 4812 01 06 46466d706567 09 53657276696365303177 7c43caff'.replace(/ /g,'').padEnd(96,'f'));
 expect(Buffer.from(bytes.subarray(188,188+21)).toString('hex')).toBe('474000100000b00d0001c100000001f0002ab104b2');
 // PMT: PCR PID 0x100, H.264 on 0x100 without descriptors, MPEG-1 audio on 0x101 with the "eng" ISO 639 descriptor.
 const pmt=bytes.subarray(376,376+188);
 expect(Buffer.from(pmt.subarray(0,32)).toString('hex').slice(0,10)).toBe('4750001000');
 expect([...pmt.subarray(5,8)]).toEqual([0x02,0xb0,0x1d]);
 expect([...pmt.subarray(13,32)]).toEqual([0xe1,0x00,0xf0,0x00,0x1b,0xe1,0x00,0xf0,0x00,0x03,0xe1,0x01,0xf0,0x06,0x0a,0x04,0x65,0x6e,0x67]);
 expect(muxer.pcrPeriod).toBe(2160000n);
 expect(MPEGTS_PES_PAYLOAD_SIZE).toBe(2930);
});

it('inserts access unit delimiters and Annex B extradata like the naive NAL walk',()=>{
 /** The loop of mpegts_write_packet_internal over start codes found by a linear scan, with the end-of-buffer state. */
 function naive(pkt:Uint8Array,extradata:Uint8Array,key:boolean):Uint8Array{
  let extradd=key?extradata.length:0;
  if(extradd&&(extradata[0]!<<16|extradata[1]!<<8|extradata[2]!)>1)extradd=0;
  const starts:number[]=[];for(let i=0;i+3<pkt.length;i++)if(pkt[i]===0&&pkt[i+1]===0&&pkt[i+2]===1)starts.push(i);
  let aud=-1,audEnd=-1,type=0,scanned=0;
  for(;;){
   const s=starts[scanned++];let after:number;
   if(s===undefined){after=pkt.length;type=pkt.length?pkt[pkt.length-1]!&0x1f:0;}else{after=s+4;type=pkt[s+3]!&0x1f;}
   if(type===7)extradd=0;
   if(type===9){aud=Math.max(0,after-4);audEnd=Math.min(pkt.length,after+1);}
   if(!(after<pkt.length&&type!==5&&type!==1&&(extradd>0||aud<0)))break;
  }
  if(type!==5)extradd=0;
  if(aud<0)return Uint8Array.from([0,0,0,1,9,0xf0,...extradata.subarray(0,extradd),...pkt]);
  if(extradd)return Uint8Array.from([0,...pkt.subarray(aud,audEnd),...extradata.subarray(0,extradd),...pkt.subarray(0,aud),...pkt.subarray(audEnd)]);
  return pkt;
 }
 const annexB=Uint8Array.of(0,0,0,1,0x67,0x64,0,0x1f,0,0,0,1,0x68,0xeb),avcc=Uint8Array.of(1,0x64,0,0x1f,0xff,0xe1,0);
 for(let seed=1;seed<=3000;seed++){
  const random=lcg(seed),units:number[]=[];
  for(let n=1+Math.floor(random()*5);n>0;n--){
   const type=[1,5,6,7,8,9,12,5,1][Math.floor(random()*9)]!;
   units.push(...(random()<0.5?[0,0,0,1]:[0,0,1]),0x20|type,...randomBytes(random,Math.floor(random()*12)));
  }
  if(random()<0.1)units.push(0);
  const pkt=Uint8Array.from(units),key=random()<0.5,extra=random()<0.5?annexB:avcc;
  expect(Buffer.from(h264WithAud(pkt,extra,key)),`seed ${seed}`).toEqual(Buffer.from(naive(pkt,extra,key)));
 }
 // Known answers: a missing AUD is prefixed; IDR without SPS gets Annex B extradata; an AUD after SEI moves up.
 expect([...h264WithAud(Uint8Array.of(0,0,0,1,0x65,0xaa),annexB,true)]).toEqual([0,0,0,1,9,0xf0,...annexB,0,0,0,1,0x65,0xaa]);
 expect([...h264WithAud(Uint8Array.of(0,0,0,1,0x65,0xaa),avcc,true)]).toEqual([0,0,0,1,9,0xf0,0,0,0,1,0x65,0xaa]);
 expect([...h264WithAud(Uint8Array.of(0,0,1,6,5,0,0,1,9,0x10,0,0,1,0x65,0xaa),annexB,true)]).toEqual([0,0,0,1,9,0x10,...annexB,0,0,1,6,5,0,0,1,0x65,0xaa]);
 expect([...h264WithAud(Uint8Array.of(0,0,0,1,9,0xf0,0,0,1,0x41,1),annexB,true)]).toEqual([0,0,0,1,9,0xf0,0,0,1,0x41,1]);
});

it('finds start codes like a linear scan and decides h264_mp4toannexb like mpegts_check_bitstream',()=>{
 for(let seed=1;seed<=2000;seed++){
  const random=lcg(seed),buf=Uint8Array.from({length:4+Math.floor(random()*40)},()=>random()<0.4?0:random()<0.3?1:Math.floor(random()*256));
  const state={value:0xffffffff};let p=0;const found:number[]=[];
  while(p<buf.length){p=findStartCode(buf,p,buf.length,state);if(p<buf.length||(state.value>>>8)===1)found.push(p);}
  const expected:number[]=[];for(let i=0;i+3<buf.length;i++)if(buf[i]===0&&buf[i+1]===0&&buf[i+2]===1){expected.push(i+4);i+=2;}
  expect(found.filter(at=>at<buf.length||expected.includes(at)),`seed ${seed}`).toEqual(expected.filter(at=>at<=buf.length));
 }
 expect(mpegTsNeedsMp4ToAnnexB(Uint8Array.of(0,0,0,8,0x65),Uint8Array.of(1))).toBe(true);
 expect(mpegTsNeedsMp4ToAnnexB(Uint8Array.of(0,0,0,1,0x65),Uint8Array.of(1))).toBe(false);
 expect(mpegTsNeedsMp4ToAnnexB(Uint8Array.of(0,0,1,0x65,0),Uint8Array.of(1))).toBe(true);
 expect(mpegTsNeedsMp4ToAnnexB(Uint8Array.of(0,0,1,0x65,0),Uint8Array.of(0,0,0,1))).toBe(false);
 expect(mpegTsNeedsMp4ToAnnexB(Uint8Array.of(0,0,1,0x65,0),null)).toBe(false);
 expect(mpegTsNeedsMp4ToAnnexB(Uint8Array.of(0,0,0,8),Uint8Array.of(1))).toBe(false);
});

it('encodes service names as encode_str8 does (UTF-8 marker only for valid multibyte names)',()=>{
 /** GET_UTF8 as prose: a lead byte and its continuation bytes, overlong forms allowed, the NUL terminator breaks a sequence. */
 function naive(bytes:Uint8Array):Uint8Array{
  let valid=true,multibyte=false;
  if(bytes.length&&bytes[0]!>=0x20){
   for(let i=0;i<bytes.length;){
    const lead=bytes[i++]!;if(lead>=0x80&&lead<0xc0||lead>=0xfe){valid=false;break;}
    let extra=0;while(extra<6&&lead&(0x40>>extra))extra++;if(lead<0x80)extra=0;
    let value=lead&(0x3f>>extra);
    for(let k=0;k<extra;k++){const next=i<bytes.length?bytes[i]!:0;i++;if((next&0xc0)!==0x80){valid=false;break;}value=value*64+(next&0x3f);}
    if(!valid)break;if(value>127)multibyte=true;
   }
  }else valid=false;
  if(valid&&multibyte){if(bytes.length>254)throw new RangeError('long');return Uint8Array.from([bytes.length+1,0x15,...bytes]);}
  if(bytes.length>255)throw new RangeError('long');return Uint8Array.from([bytes.length,...bytes]);
 }
 const samples=[new TextEncoder().encode('Service01'),new TextEncoder().encode('日本語'),new TextEncoder().encode('Café'),Uint8Array.of(0xc0,0x80),Uint8Array.of(0x05,0xe6,0x97,0xa5),Uint8Array.of(0xe6,0x97),Uint8Array.of(0xff),Uint8Array.of()];
 for(let seed=1;seed<=2000;seed++){const random=lcg(seed);samples.push(Uint8Array.from({length:Math.floor(random()*8)},()=>random()<0.5?0x41+Math.floor(random()*26):0x80+Math.floor(random()*128)));}
 for(const sample of samples)expect(Buffer.from(encodeStr8(sample)),Buffer.from(sample).toString('hex')).toEqual(Buffer.from(naive(sample)));
 expect(Buffer.from(encodeStr8(Uint8Array.of(0x41,0,0x42)))).toEqual(Buffer.from([1,0x41]));
 expect(()=>encodeStr8(new Uint8Array(256).fill(0x41))).toThrow(RangeError);
 expect(()=>encodeStr8(new TextEncoder().encode('é'.repeat(128)))).toThrow(RangeError);
 expect(()=>new MpegTsMuxer([{kind:'audio',codec:'mp2',extradata:null,sampleRate:48000,language:null}],{maxDelay:700000n,maxPendingBytes:1<<20,serviceName:new Uint8Array(256).fill(0x41)})).toThrow(MpegTsMuxError);
 expect(()=>new MpegTsMuxer([{kind:'audio',codec:'mp2',extradata:null,sampleRate:48000,language:null}],{maxDelay:700000n,maxPendingBytes:1<<20,serviceProvider:new TextEncoder().encode('é'.repeat(127)+'x')})).toThrow(expect.objectContaining({exitCode:244,logged:true,message:'Too long service or provider name'}));
 expect(mpegTsServiceMetadata([[Buffer.from('Title'),Buffer.from('A')],[Buffer.from('service_provider'),Buffer.from('P')]])).toEqual({serviceName:Buffer.from('A'),serviceProvider:Buffer.from('P')});
 expect(mpegTsServiceMetadata([[Buffer.from('title'),Buffer.from('A')],[Buffer.from('SERVICE_NAME'),Buffer.from('S')]]).serviceName).toEqual(Buffer.from('S'));
});

it('rescales audio copy timestamps like av_rescale_delta and interleaves like ff_interleave_packet_per_dts',()=>{
 const tb=(den:bigint)=>({num:1n,den});
 // The sample-exact MP3 clock (1/14112000 to 1/44100 to 1/90000) keeps the running sample count.
 const last={value:null as bigint|null},mp3=[0n,368640n,737280n,1105920n].map(ts=>rescaleDelta(tb(14112000n),ts,tb(44100n),1152,last,tb(90000n)));
 expect(mp3).toEqual([0n,2351n,4702n,7053n]);
 // A coarse input time base: the sample clock stays within the input rounding interval.
 const coarse={value:null as bigint|null},values=[0n,23n,46n,70n].map(ts=>rescaleDelta(tb(1000n),ts,tb(44100n),1024,coarse,tb(90000n)));
 expect(values).toEqual([0n,2090n,4180n,6269n]);
 // Not coarser than the output: a plain rescale.
 const fine={value:null as bigint|null};expect(rescaleDelta(tb(90000n),12345n,tb(48000n),1152,fine,tb(90000n))).toBe(12345n);
 /**
  * ff_interleave_add_packet + ff_interleave_packet_per_dts simulated packet by packet on a plain array: the head is written
  * while every stream is buffered or while (last buffered DTS of a stream - head DTS) in microseconds, rounded to nearest
  * with ties away from zero as float maths restates av_rescale_q, exceeds max_interleave_delta (10 s).
  */
 function online(packets:readonly {stream:number;dts:bigint}[],streams:number):{stream:number;dts:bigint}[]{
  const buffer:{stream:number;dts:bigint}[]=[],out:{stream:number;dts:bigint}[]=[];
  const before=(next:{stream:number;dts:bigint},pkt:{stream:number;dts:bigint})=>next.dts>pkt.dts||next.dts===pkt.dts&&pkt.stream<next.stream;
  const us=(dts:bigint)=>{const value=Number(dts)*1000000/90000;return Math.sign(value)*Math.round(Math.abs(value));};
  for(const pkt of packets){
   let at=buffer.length;for(let i=0;i<buffer.length;i++)if(before(buffer[i]!,pkt)&&!buffer.slice(i).some(entry=>entry.stream===pkt.stream)){at=i;break;}
   buffer.splice(at,0,pkt);
   for(;;){
    const present=new Set(buffer.map(entry=>entry.stream));
    if(!present.size)break;
    let flush=present.size===streams;
    if(!flush){
     const top=us(buffer[0]!.dts);
     const lastOf=(stream:number)=>[...buffer].reverse().find(entry=>entry.stream===stream)!;
     flush=Math.max(...[...present].map(stream=>us(lastOf(stream).dts)-top))>10000000;
    }
    if(!flush)break;
    out.push(buffer.shift()!);
   }
  }
  return [...out,...buffer];
 }
 for(let seed=1;seed<=1000;seed++){
  // Half of the seeds use steps up to 2 s in 1/90000 so that the 10 s max_interleave_delta flush is reached, some with an
  // empty stream that the stream-count flush never sees.
  const random=lcg(seed),streams=1+Math.floor(random()*3),step=seed%2?30:180000,perStream=Array.from({length:streams},()=>{let dts=BigInt(Math.floor(random()*100))-50n;return Array.from({length:Math.floor(random()*(seed%2?20:40))},()=>dts+=1n+BigInt(Math.floor(random()*step)));});
  const arrival:{stream:number;dts:bigint}[]=[],cursor=perStream.map(()=>0);
  // Arbitrary demux order (file order in an MPEG-TS input may put one stream far ahead of another).
  while(cursor.some((c,i)=>c<perStream[i]!.length)){const i=Math.floor(random()*streams);if(cursor[i]!<perStream[i]!.length)arrival.push({stream:i,dts:perStream[i]![cursor[i]!++]!});}
  expect(interleaveByDts(arrival,streams),`seed ${seed}`).toEqual(online(arrival,streams));
 }
 // One stream 15 s ahead in file order: with the other stream unbuffered the head goes out once the span passes 10 s, so a
 // later lower-DTS packet of the other stream follows it (a pure DTS sort would put it first).
 const skewed=[...Array.from({length:12},(_,i)=>({stream:1,dts:BigInt(i)*90000n})),{stream:0,dts:45000n}];
 expect(interleaveByDts(skewed,2).map(p=>[p.stream,p.dts])).toEqual([[1,0n],[0,45000n],[1,90000n],...Array.from({length:10},(_,i)=>[1,BigInt(i+2)*90000n])]);
});

it('detects the mpegts output, parses the accepted options and refuses everything else before I/O',()=>{
 const parse=(argv:string)=>parseArgv(argv.split(' '));
 expect(mpegTsOutputFormat({url:'/a.ts',options:[]})).toBe('mpegts');
 expect(mpegTsOutputFormat({url:'/a.MTS',options:[]})).toBe('mpegts');
 expect(mpegTsOutputFormat({url:'/a.m2t',options:[]})).toBe('mpegts');
 expect(mpegTsOutputFormat({url:'/a.m2ts',options:[]})).toBe('m2ts');
 expect(mpegTsOutputFormat({url:'/a.bin',options:[{name:'-f',value:'mpegts'}]})).toBe('mpegts');
 expect(mpegTsOutputFormat({url:'/a.m2ts',options:[{name:'-f',value:'mpegts'}]})).toBe('m2ts');
 expect(mpegTsOutputFormat({url:'/a.ts',options:[{name:'-f',value:'h264'}]})).toBeNull();
 expect(mpegTsOutputRequested(parse('-i /a.mp4 -c copy /b.ts'))).toBe(true);
 expect(mpegTsOutputRequested(parse('-i /a.mp4 -c copy /b.mp4'))).toBe(false);
 const plan=preflightMpegTsOutput(parse('-y -i /a.mp4 -map 0:v -map 0:a -c:v copy -acodec copy -fflags +bitexact /b.ts'));
 expect(plan).toMatchObject({declared:null,overwrite:true,maps:['0:v','0:a'],autoBsf:true,video:true,audio:true});
 expect(preflightMpegTsOutput(parse('-f mpegts -i /a.ts -c copy -fflags bitexact /b.ts'))).toMatchObject({declared:'mpegts',autoBsf:false});
 expect(preflightMpegTsOutput(parse('-f mov -i /a.mov -c copy /b.ts')).declared).toBe('mp4');
 expect(preflightMpegTsOutput(parse('-f mp3 -i /a.mp3 -c copy /b.ts')).declared).toBe('mp3');
 const refusals:[string,RegExp][]=[
  ['-i /a.mp4 -c copy /b.m2ts',/M2TS output/],
  ['-f matroska -i /a.mkv -c copy /b.ts',/not -f matroska/],
  ['-ss 1 -i /a.mp4 -c copy /b.ts',/time selection/],
  ['-i /a.mp4 -c copy -t 1 /b.ts',/output option: -t/],
  ['-i /a.mp4 -c copy -f mpegts -',/absolute virtual paths/],
  ['-i /a.ts -c copy /a.ts',/must differ/],
  ['-i /a.mp4 -c copy -fflags +genpts /b.ts',/-fflags value for the mpegts muxer/],
  ['-i /a.mp4 -i /c.mp4 -c copy /b.ts',/one input and one output/],
  ['-i /a.mp4 -c:d copy /b.ts',/codec stream specifier/],
 ];
 for(const [argv,pattern] of refusals){let error:unknown;try{preflightMpegTsOutput(parse(argv));}catch(caught){error=caught;}expect(error,argv).toBeInstanceOf(ExecutionError);expect((error as Error).message,argv).toMatch(pattern);}
 // Muxer AVOptions and hls options, when they reach the route.
 for(const name of ['-muxrate','-mpegts_flags','-pes_payload_size','-muxdelay','-avoid_negative_ts','-hls_time']){
  let error:unknown;try{preflightMpegTsOutput({global:[],inputs:[{url:'/a.mp4',options:[]}],outputs:[{url:'/b.ts',options:[{name:'-c',value:'copy'},{name,value:'1'}]}]});}catch(caught){error=caught;}
  expect((error as Error).message,name).toMatch(/not implemented/);
 }
 expect(audioFrameDuration({codec:'mp3',sampleRate:22050},0)).toBe(576);
 expect(audioFrameDuration({codec:'mp3',sampleRate:44100},0)).toBe(1152);
 expect(audioFrameDuration({codec:'aac',sampleRate:44100,frameSize:1024},0)).toBe(0);
 expect(audioFrameDuration({codec:'aac',sampleRate:44100,frameSize:1024},10)).toBe(1024);
});

it('reports muxer failures with Native statuses and publishes nothing on errors, budgets and cancellation',async()=>{
 const stream:MpegTsMuxStream={kind:'video',codec:'h264',extradata:null,avgFrameRate:{num:25n,den:1n},language:null};
 // The first H.264 packet without a start code fails; a later one only warns.
 const muxer=new MpegTsMuxer([stream],{maxDelay:700000n,maxPendingBytes:1<<20});
 expect(()=>muxer.writePacket(0,Uint8Array.of(0,0,0,5,0x65,1),0n,0n,true)).toThrow(/no startcode found/);
 const second=new MpegTsMuxer([stream],{maxDelay:700000n,maxPendingBytes:1<<20});
 second.writePacket(0,Uint8Array.of(0,0,0,1,0x65,1),0n,0n,true);second.writePacket(0,Uint8Array.of(0,0,0,5,0x41,1),3600n,3600n,false);
 expect(second.warnings.at(-1)).toBe('h264 bitstream error, startcode missing, size 6 data 00000005');
 const audio=new MpegTsMuxer([{kind:'audio',codec:'aac',extradata:Uint8Array.of(0x12,0x10),sampleRate:44100,frameSize:1024,language:null}],{maxDelay:700000n,maxPendingBytes:1<<20});
 expect(()=>audio.writePacket(0,Uint8Array.of(1),0n,0n,true)).toThrow(/AAC packet too short/);
 expect(()=>audio.writePacket(0,new Uint8Array(16377),0n,0n,true)).toThrow(/frame size too large: 16384/);
 expect(()=>new MpegTsMuxer([{kind:'audio',codec:'aac',extradata:Uint8Array.of(0x12,0x40),sampleRate:44100,language:null}],{maxDelay:700000n,maxPendingBytes:1<<20})).toThrow(/channelConfiguration > 7/);
 const raw=new MpegTsMuxer([{kind:'audio',codec:'aac',extradata:null,sampleRate:44100,language:null}],{maxDelay:700000n,maxPendingBytes:1<<20});
 raw.writePacket(0,Uint8Array.of(1,2,3),0n,0n,true);expect(raw.warnings).toEqual(['frame size not set','AAC bitstream not in ADTS format and extradata missing']);
 expect(()=>new MpegTsMuxer([stream],{maxDelay:700000n,maxPendingBytes:188})).toThrow(RangeError);
 expect(()=>new MpegTsMuxer([],{maxDelay:700000n,maxPendingBytes:1<<20})).toThrow(RangeError);
 // The writer: output policy first, header errors before the output exists, abort on a failing packet and on cancellation.
 const writes:string[]=[];
 const makeContext=(controller=new AbortController())=>({signal:controller.signal,budget:{maxResidentBytes:1<<24,maxBufferBytes:4096,maxPendingPackets:8,maxCpuTimeMs:1000},reportDiagnostic:(entry:{code:string;message:string})=>{writes.push('diag:'+entry.message);},filesystem:{async openRead(){throw new Error('no reads');},async outputExists(){return false;},async openWrite(path:string){writes.push('open:'+path);const handle:WriteHandle={async write(data:Uint8Array){writes.push('write:'+data.length);},async commit(){writes.push('commit');},async abort(){writes.push('abort');}};return handle;}}});
 const plan=preflightMpegTsOutput(parseArgv(['-i','/a.mp4','-c','copy','/b.ts']));
 const ok=await writeMpegTs(makeContext() as never,plan,[stream],async()=>[{stream:0,pts:0n,dts:-3600n,key:true,read:()=>Uint8Array.of(0,0,0,1,0x65,1,2,3)},{stream:0,pts:7200n,dts:0n,key:false,read:()=>Uint8Array.of(0,0,1,0x41,9)}]);
 expect(ok).toEqual(['/b.ts']);expect(writes.filter(entry=>entry.startsWith('write:')).map(entry=>Number(entry.slice(6))).reduce((a,b)=>a+b,0)%188).toBe(0);expect(writes.at(-1)).toBe('commit');
 writes.length=0;
 await expect(writeMpegTs(makeContext() as never,plan,[{kind:'audio',codec:'aac',extradata:Uint8Array.of(0x12,0x40),sampleRate:44100,language:null}],async()=>[])).rejects.toMatchObject({exitCode:183,message:'Could not write header (incorrect codec parameters ?): Invalid data found when processing input'});
 expect(writes.some(entry=>entry.startsWith('open:'))).toBe(false);
 // mpegts_add_service: the rejected name is logged, then mpegts_init's AVERROR(ENOMEM) ends the header (exit 244).
 writes.length=0;
 await expect(writeMpegTs(makeContext() as never,plan,[{kind:'audio',codec:'mp2',extradata:null,sampleRate:44100,language:null}],async()=>[],{serviceName:new Uint8Array(300).fill(0x41)})).rejects.toMatchObject({exitCode:244,message:'Could not write header (incorrect codec parameters ?): Cannot allocate memory'});
 expect(writes).toEqual(['diag:Too long service or provider name']);
 writes.length=0;
 await expect(writeMpegTs(makeContext() as never,plan,[stream],async()=>[{stream:0,pts:0n,dts:0n,key:true,read:()=>Uint8Array.of(9,9,9,9,9)}])).rejects.toMatchObject({exitCode:183,message:'Error submitting a packet to the muxer: Invalid data found when processing input'});
 expect(writes).toContain('abort');expect(writes).not.toContain('commit');
 writes.length=0;
 const controller=new AbortController();
 const pending=writeMpegTs(makeContext(controller) as never,plan,[stream],async()=>(async function*(){yield {stream:0,pts:0n,dts:0n,key:true,read:()=>Uint8Array.of(0,0,0,1,0x65,1)};controller.abort(new Error('stop'));yield {stream:0,pts:3600n,dts:3600n,key:false,read:()=>Uint8Array.of(0,0,0,1,0x41,1)};})());
 await expect(pending).rejects.toThrow('stop');expect(writes).toContain('abort');
});
