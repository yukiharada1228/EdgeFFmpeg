import {describe,expect,it} from 'vitest';
import {ExecutionError} from '@edge-ffmpeg/core';
import {MpegPsMuxer,MpegPsMuxError,MPEG_PS_NOPTS} from '../../packages/avformat/src/mpegps-mux.js';
import type {MpegPsFormat,MpegPsMuxStream} from '../../packages/avformat/src/mpegps-mux.js';
import {applyMpegPsMuxerOption,defaultMpegPsMuxerSettings,mpegPsDefaultVideoCodec,mpegPsOutputFormat} from '../../packages/avformat/src/mpegps-output.js';
import {preflightMpegPsCopy} from '../../packages/avformat/src/mpegps-copy.js';
import {mpegPsAudioCodec,mpegPsAudioEncodeRequested} from '../../packages/avformat/src/mpegps-audio.js';
import {interleaveSorted} from '../../packages/avformat/src/mpeg-video-output.js';
import {parseArgv} from '@edge-ffmpeg/cli';

// ---- Independent naive restatements: a bit reader over the ISO/IEC 11172-1 / 13818-1 program stream syntax. ----
class Bits {
 private at=0;
 constructor(private readonly bytes:Uint8Array,private readonly base:number){}
 read(count:number):number{let value=0;for(let i=0;i<count;i++){const byte=this.bytes[this.base+(this.at>>3)]!;value=value*2+((byte>>(7-(this.at&7)))&1);this.at++;}return value;}
}
interface Pes {readonly id:number;readonly pts:bigint|null;readonly dts:bigint|null;readonly payload:Uint8Array;readonly pstd:number|null;readonly subId:number|null;readonly frames:number|null;readonly firstAccess:number|null}
interface Pack {readonly zeroTrail?:number;readonly header:boolean;readonly offset:number;readonly scr:bigint;readonly muxRate:number;readonly system:{readonly rateBound:number;readonly audioBound:number;readonly videoBound:number;readonly entries:readonly (readonly [number,number,number])[]}|null;readonly pes:Pes[];readonly padding:number;readonly nav:number}
const be16=(data:Uint8Array,at:number)=>data[at]!<<8|data[at+1]!;
const timestamp=(data:Uint8Array,at:number)=>BigInt(data[at]!>>1&7)<<30n|BigInt(be16(data,at+1)>>1)<<15n|BigInt(be16(data,at+3)>>1);
/** Splits a program stream into packs of `packetSize` bytes and parses every header field from the standard's syntax. */
function parseProgramStream(data:Uint8Array,packetSize:number,mpeg2:boolean):Pack[]{
 const packs:Pack[]=[];
 expect(data.length%packetSize).toBe(0);
 for(let offset=0;offset<data.length;offset+=packetSize){
  const end=offset+packetSize;let at=offset;
  // A VCD padding sector is all zeros; an MPEG-1 pack may omit its pack header (pack_header_freq > 1).
  if(data.subarray(offset,end).every(byte=>byte===0)){packs.push({offset,scr:packs.at(-1)?.scr??0n,muxRate:packs.at(-1)?.muxRate??0,system:null,pes:[],padding:packetSize,nav:0,header:false});continue;}
  expect(be16(data,at)===0&&data[at+2]===1,`start code at ${offset}`).toBe(true);
  const header=data[at+3]===0xba;
  if(!header)expect(mpeg2,`pack header at ${offset}`).toBe(false);
  const bits=new Bits(data,at+4);let scr:bigint,muxRate:number;
  if(!header){scr=packs.at(-1)!.scr;muxRate=packs.at(-1)!.muxRate;}
  else if(mpeg2){expect(bits.read(2)).toBe(1);const hi=bits.read(3);bits.read(1);const mid=bits.read(15);bits.read(1);const lo=bits.read(15);bits.read(1);expect(bits.read(9)).toBe(0);bits.read(1);muxRate=bits.read(22);bits.read(2);bits.read(5);expect(bits.read(3)).toBe(0);scr=BigInt(hi)<<30n|BigInt(mid)<<15n|BigInt(lo);at+=14;}
  else{expect(bits.read(4)).toBe(2);const hi=bits.read(3);bits.read(1);const mid=bits.read(15);bits.read(1);const lo=bits.read(15);bits.read(1);bits.read(1);muxRate=bits.read(22);bits.read(1);scr=BigInt(hi)<<30n|BigInt(mid)<<15n|BigInt(lo);at+=12;}
  let system:Pack['system']=null;const pes:Pes[]=[];let padding=0,nav=0;
  let zeroTrail=0;
  while(at<end){
   // VCD audio packs end in 20 zero bytes.
   if(data.subarray(at,end).every(byte=>byte===0)){zeroTrail=end-at;at=end;break;}
   expect(be16(data,at)===0&&data[at+2]===1,`start code at ${at}`).toBe(true);
   const id=data[at+3]!,length=be16(data,at+4),body=at+6,next=body+length;
   if(id===0xbb){
    const b=new Bits(data,body);b.read(1);const rateBound=b.read(22);b.read(1);const audioBound=b.read(6);b.read(4);b.read(1);const videoBound=b.read(5);b.read(8);
    const entries:[number,number,number][]=[];for(let p=body+6;p<next;p+=3){const e=new Bits(data,p);entries.push([e.read(8),(e.read(2),e.read(1)),e.read(13)]);}
    system={rateBound,audioBound,videoBound,entries};
   }else if(id===0xbe)padding+=length+6;
   else if(id===0xbf)nav++;
   else{
    let p=body,pts:bigint|null=null,dts:bigint|null=null,pstd:number|null=null;
    if(mpeg2){
     expect(data[p]).toBe(0x80);const flags=data[p+1]!,headerLength=data[p+2]!,payloadStart=p+3+headerLength;p+=3;
     if(flags&0x80){pts=timestamp(data,p);p+=5;}
     if(flags&0x40){dts=timestamp(data,p);p+=5;}
     if(flags&0x01){expect(data[p]).toBe(0x10);pstd=be16(data,p+1);p+=3;}
     for(;p<payloadStart;p++)expect(data[p]).toBe(0xff);
    }else{
     while(data[p]===0xff)p++;
     if((data[p]!&0xc0)===0x40){pstd=be16(data,p);p+=2;}
     const kind=data[p]!>>4;
     if(kind===2){pts=timestamp(data,p);p+=5;}else if(kind===3){pts=timestamp(data,p);dts=timestamp(data,p+5);p+=10;}else{expect(data[p]).toBe(0x0f);p++;}
    }
    let subId:number|null=null,frames:number|null=null,firstAccess:number|null=null;
    if(id===0xbd){subId=data[p]!;frames=data[p+1]!;firstAccess=be16(data,p+2);p+=4;}
    pes.push({id,pts,dts:dts??pts,payload:data.subarray(p,next),pstd,subId,frames,firstAccess});
   }
   at=next;
  }
  expect(at).toBe(end);
  packs.push({offset,scr,muxRate,system,pes,padding,nav,header,zeroTrail});
 }
 return packs;
}
/** The packets a test feeds: deterministic sizes and 90 kHz timestamps (video with one B-frame reorder). */
function streamPackets(kind:'video'|'audio',count:number,seed:number):{data:Uint8Array;pts:bigint;dts:bigint;key:boolean}[]{
 const out=[];let state=seed;
 for(let i=0;i<count;i++){
  state=(Math.imul(state,1103515245)+12345)>>>0;
  const size=kind==='video'?(i%12===0?9000:600+(state%4000)):417+(i%3===0?1:0);
  const data=new Uint8Array(size);for(let j=0;j<size;j++){state=(Math.imul(state,1664525)+1013904223)>>>0;data[j]=state>>>24;}
  if(kind==='video'){const dts=BigInt(i)*3600n,pts=i===0?dts+3600n:i%2?dts+7200n:dts;out.push({data,pts,dts,key:i%12===0});}
  else{const pts=BigInt(i)*2351n;out.push({data,pts,dts:pts,key:true});}
 }
 return out;
}
function mux(format:MpegPsFormat,streams:readonly MpegPsMuxStream[],packets:readonly {stream:number;data:Uint8Array;pts:bigint;dts:bigint;key:boolean}[],options:{packetSize?:number;preload?:number;muxRate?:number}={}):{bytes:Uint8Array;muxer:MpegPsMuxer}{
 const muxer=new MpegPsMuxer(format,streams,{maxDelay:700000,maxPendingBytes:1<<26,...options});
 for(const packet of packets)muxer.writePacket(packet.stream,packet.data,packet.pts,packet.dts,packet.key);
 muxer.end();
 return {bytes:muxer.take(),muxer};
}
const sorted=<T extends {stream:number;dts:bigint}>(list:T[])=>[...list].sort((a,b)=>a.dts<b.dts?-1:a.dts>b.dts?1:a.stream-b.stream);
/** mpeg_mux_init's mux rate in 50 byte/s units, restated: codec rates (or the 2^21*400/nb default), +5%, +10000, rounded up. */
function naiveMuxRate(rates:readonly number[]):number{let total=0;for(const rate of rates)total+=rate||Math.floor(838860800/rates.length);total+=Math.floor(total/20)+10000;return Math.ceil(total/400);}

describe('MPEG program stream muxer',()=>{
 it('writes fixed-size packs whose PES payloads reassemble every stream exactly, in every format',()=>{
  const video=streamPackets('video',60,7),audio=streamPackets('audio',90,11);
  const streams:MpegPsMuxStream[]=[{kind:'video',codec:'mpeg2video',bitRate:0,cpb:{maxBitrate:0,bufferSize:0}},{kind:'audio',codec:'mp2',bitRate:128000,cpb:null}];
  const packets=sorted([...video.map(p=>({...p,stream:0})),...audio.map(p=>({...p,stream:1}))]);
  for(const format of ['mpeg','vcd','vob','svcd','dvd'] as const){
   const mpeg2=format==='vob'||format==='svcd'||format==='dvd';
   const {bytes}=mux(format,streams,packets);
   const packs=parseProgramStream(bytes,2048,mpeg2);
   const joined=(id:number)=>{const parts=packs.flatMap(pack=>pack.pes.filter(pes=>pes.id===id).map(pes=>pes.payload));const out=new Uint8Array(parts.reduce((n,part)=>n+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
   const expected=(list:{data:Uint8Array}[])=>{const out=new Uint8Array(list.reduce((n,p)=>n+p.data.length,0));let at=0;for(const p of list){out.set(p.data,at);at+=p.data.length;}return out;};
   expect(Buffer.from(joined(0xe0)).equals(Buffer.from(expected(video))),format).toBe(true);
   expect(Buffer.from(joined(0xc0)).equals(Buffer.from(expected(audio))),format).toBe(true);
   // The SCR never decreases and the mux rate field is the same everywhere.
   for(let i=1;i<packs.length;i++)expect(packs[i]!.scr>=packs[i-1]!.scr).toBe(true);
   const rate=naiveMuxRate([0,128000]);
   for(const pack of packs)expect(pack.muxRate,format).toBe(format==='vcd'?rate:rate);
   // The first PES of each stream carries the P-STD buffer size (audio 4 KiB in 128-byte units, video 230 KiB in KiB).
   const first=(id:number)=>packs.flatMap(pack=>pack.pes).find(pes=>pes.id===id)!;
   if(mpeg2){expect(first(0xe0).pstd).toBe(0x6000|230);expect(first(0xc0).pstd).toBe(0x4000|32);}
   // DVD: each VOBU starts with a navigation pack (system header, PCI and DSI private_stream_2 packets).
   if(format==='dvd'){const navs=packs.filter(pack=>pack.nav===2);expect(navs.length).toBeGreaterThan(1);for(const pack of navs)expect(pack.system!.entries.map(entry=>entry[0])).toEqual([0xb9,0xb8,0xbd,0xbf]);}
   // SVCD: the first pack is only a system header and padding; VCD: every stream's first pack is, and audio packs end in 20 zero bytes.
   if(format==='svcd')expect(packs[0]!.pes.length===0&&packs[0]!.padding>0).toBe(true);
   if(format==='vcd'){
    const firsts=packs.filter(pack=>pack.system!==null);expect(firsts.length).toBe(2);
    for(const pack of firsts)expect(pack.pes.length).toBe(0);
    for(const pack of packs)if(pack.pes.some(pes=>pes.id===0xc0))expect(pack.zeroTrail).toBe(20);
   }
  }
 });
 it('stamps each PES with the timestamps of the first access unit starting in it, offset by the preload',()=>{
  const video=streamPackets('video',40,3);
  const streams:MpegPsMuxStream[]=[{kind:'video',codec:'mpeg1video',bitRate:0,cpb:{maxBitrate:0,bufferSize:0}}];
  for(const preload of [500000,0,200000]){
   const {bytes}=mux('vob',streams,video.map(p=>({...p,stream:0})),{preload});
   const packs=parseProgramStream(bytes,2048,true);
   // Byte offsets of each access unit in the reassembled stream; a PES with a PTS must start the AU that begins in it first.
   const starts:number[]=[];let total=0;for(const p of video){starts.push(total);total+=p.data.length;}
   const offset=BigInt(Math.round(preload*0.09));let position=0;
   for(const pes of packs.flatMap(pack=>pack.pes)){
    const index=starts.findIndex(start=>start>=position&&start<position+pes.payload.length);
    if(pes.pts!==null){expect(index).toBeGreaterThanOrEqual(0);expect(pes.pts).toBe(video[index]!.pts+offset);expect(pes.dts).toBe(video[index]!.dts+offset);}
    position+=pes.payload.length;
   }
   expect(position).toBe(total);
  }
 });
 it('writes the AC-3 private_stream_1 sub-header with the frame count and first access unit pointer',()=>{
  const frames=Array.from({length:30},(_,i)=>({data:new Uint8Array(768).fill(i),pts:BigInt(i)*2880n,dts:BigInt(i)*2880n,key:true,stream:0}));
  const {bytes}=mux('vob',[{kind:'audio',codec:'ac3',bitRate:192000,cpb:null}],frames);
  const pes=parseProgramStream(bytes,2048,true).flatMap(pack=>pack.pes);
  let position=0;
  for(const packet of pes){
   expect(packet.id).toBe(0xbd);expect(packet.subId).toBe(0x80);
   // frames: AUs starting in the payload; pointer: 1 + the bytes before the first of them.
   const startsIn=Array.from({length:30},(_,i)=>i*768).filter(start=>start>=position&&start<position+packet.payload.length);
   expect(packet.frames).toBe(startsIn.length);
   if(startsIn.length)expect(packet.firstAccess).toBe(startsIn[0]!-position+1);
   position+=packet.payload.length;
  }
  expect(position).toBe(30*768);
 });
 it('computes the system header bounds and the mux rate like mpeg_mux_init',()=>{
  const {bytes}=mux('mpeg',[{kind:'audio',codec:'mp2',bitRate:64000,cpb:null},{kind:'audio',codec:'mp3',bitRate:32000,cpb:null},{kind:'video',codec:'h264',bitRate:0,cpb:null}],sorted([...streamPackets('audio',40,1).map(p=>({...p,stream:0})),...streamPackets('audio',40,2).map(p=>({...p,stream:1})),...streamPackets('video',20,5).map(p=>({...p,stream:2}))]));
  const packs=parseProgramStream(bytes,2048,false),system=packs[0]!.system!;
  expect(system.audioBound).toBe(2);expect(system.videoBound).toBe(1);
  expect(system.entries).toEqual([[0xc0,0,32],[0xc1,0,32],[0xe2,1,230]]);
  expect(system.rateBound).toBe(naiveMuxRate([64000,32000,0]));
  // A CPB buffer size sets the video P-STD bound (6 KiB + buffer/8) and max_bitrate the codec rate.
  const cpb=mux('vob',[{kind:'video',codec:'mpeg2video',bitRate:0,cpb:{maxBitrate:9800000,bufferSize:1835008}}],streamPackets('video',30,9).map(p=>({...p,stream:0})));
  const first=parseProgramStream(cpb.bytes,2048,true)[0]!;
  expect(first.system!.entries).toEqual([[0xe0,1,Math.floor((6*1024+1835008/8)/1024)]]);
  expect(first.muxRate).toBe(naiveMuxRate([9800000]));
  // -muxrate rounds up to 50 byte/s units.
  expect(mux('vob',[{kind:'audio',codec:'mp2',bitRate:0,cpb:null}],[],{muxRate:1000001}).muxer.muxRate).toBe(2501);
  expect(cpb.muxer.warnings).toEqual([]);
 });
 it('refuses streams and settings like mpeg_mux_init',()=>{
  const audio:MpegPsMuxStream={kind:'audio',codec:'mp2',bitRate:0,cpb:null};
  expect(()=>new MpegPsMuxer('mpeg',[audio],{maxDelay:-1,maxPendingBytes:1,packetSize:19})).toThrow(new MpegPsMuxError('Invalid packet size 19',234));
  expect(()=>new MpegPsMuxer('mpeg',[audio],{maxDelay:-1,maxPendingBytes:1,packetSize:(1<<23)+11})).toThrow(/Invalid packet size/);
  expect(()=>new MpegPsMuxer('mpeg',[{kind:'audio',codec:'pcm_s16le',bitRate:0,cpb:null}],{maxDelay:-1,maxPendingBytes:1})).toThrow(/Unsupported audio codec\. Must be one of mp1, mp2, mp3/);
  expect(()=>new MpegPsMuxer('mpeg',Array.from({length:35},()=>audio),{maxDelay:-1,maxPendingBytes:1})).toThrow(/Too many streams/);
  expect(new MpegPsMuxer('dvd',Array.from({length:35},()=>audio),{maxDelay:-1,maxPendingBytes:1}).packetSize).toBe(2048);
  const video=new MpegPsMuxer('mpeg',[{kind:'video',codec:'mpeg1video',bitRate:0,cpb:null},{kind:'audio',codec:'ac3',bitRate:0,cpb:null}],{maxDelay:-1,maxPendingBytes:1});
  expect(video.warnings[0]).toMatch(/^VBV buffer size not set, using default size of 230KB/);
  expect(video.warnings[1]).toMatch(/^ac3 in MPEG-1 system streams is not widely supported/);
  expect(()=>new MpegPsMuxer('vob',[audio],{maxDelay:-1,maxPendingBytes:100}).writePacket(0,new Uint8Array(5000),0n,0n,true)).toThrow(/pending byte budget/);
  void MPEG_PS_NOPTS;
 });
 it('guesses the muxers, default codecs and settings like av_guess_format and the AVOptions',()=>{
  const file=(url:string,format?:string)=>({url,options:format?[{name:'-f',value:format}]:[]});
  expect(mpegPsOutputFormat(file('/a.mpg'))).toBe('mpeg');expect(mpegPsOutputFormat(file('/a.MPEG'))).toBe('mpeg');
  expect(mpegPsOutputFormat(file('/a.vob'))).toBe('svcd');expect(mpegPsOutputFormat(file('/a.dvd'))).toBe('dvd');
  expect(mpegPsOutputFormat(file('/a.bin','vob'))).toBe('vob');expect(mpegPsOutputFormat(file('/a.mpg','mpegts'))).toBe(null);
  expect(mpegPsOutputFormat(file('/a.ts'))).toBe(null);
  expect(mpegPsDefaultVideoCodec('mpeg')).toBe('mpeg1video');expect(mpegPsDefaultVideoCodec('vcd')).toBe('mpeg1video');expect(mpegPsDefaultVideoCodec('svcd')).toBe('mpeg2video');
  const settings=defaultMpegPsMuxerSettings();
  applyMpegPsMuxerOption(settings,'-packetsize','4096');applyMpegPsMuxerOption(settings,'-muxrate','10080000');applyMpegPsMuxerOption(settings,'-preload','0');
  expect(settings).toEqual({packetSize:4096,muxRate:10080000,preload:0});
  for(const [name,value] of [['-muxrate','1M'],['-muxrate','1677721601'],['-preload','-1'],['-packetsize','0x10'],['-muxdelay','1'],['-muxpreload','0.5']] as const){
   let error:unknown=null;try{applyMpegPsMuxerOption(settings,name,value);}catch(caught){error=caught;}
   expect(error instanceof ExecutionError&&error.code==='unsupported-command',`${name} ${value}`).toBe(true);
  }
 });
 it('plans stream copy and the audio encoder route',()=>{
  const plan=preflightMpegPsCopy(parseArgv(['-i','/in.ts','-c','copy','-muxrate','3000000','/out.dvd']));
  expect(plan.declared).toBe(null);expect(plan.settings.muxRate).toBe(3000000);expect(plan.mpegts.muxerLabel).toBe('MPEG program stream');
  expect(preflightMpegPsCopy(parseArgv(['-f','mpegts','-i','/in','-c','copy','/o.mpg'])).declared).toBe('mpegts');
  expect(()=>preflightMpegPsCopy(parseArgv(['-f','mp4','-i','/in','-c','copy','/o.mpg']))).toThrow(/not for -f mp4 input/);
  expect(()=>preflightMpegPsCopy(parseArgv(['-i','/in.ts','-c','copy','-muxdelay','1','/o.mpg']))).toThrow(/-muxdelay is not implemented/);
  expect(mpegPsAudioEncodeRequested(parseArgv(['-i','/in.wav','/o.mpg']))).toBe(true);
  expect(mpegPsAudioEncodeRequested(parseArgv(['-i','/in.wav','-c:a','ac3','/o.vob']))).toBe(false);
  expect(mpegPsAudioCodec(parseArgv(['-i','/in.wav','-acodec','mp2fixed','/o.mpg']).outputs[0]!)).toBe('mp2fixed');
 });
 it('interleaves two sorted packet streams by DTS, then stream index, like a naive sort',async()=>{
  let state=5;const rand=()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state;};
  for(let round=0;round<50;round++){
   const a:{stream:number;dts:bigint}[]=[],b:{stream:number;dts:bigint}[]=[];let t=BigInt(rand()%50)-25n,u=BigInt(rand()%50)-25n;
   for(let i=rand()%30;i>0;i--){t+=BigInt(rand()%7);a.push({stream:round%2,dts:t});}
   for(let i=rand()%30;i>0;i--){u+=BigInt(rand()%7);b.push({stream:1-round%2,dts:u});}
   const out:{stream:number;dts:bigint}[]=[];
   for await(const packet of interleaveSorted((async function*(){yield* a;})(),(async function*(){yield* b;})()))out.push(packet);
   expect(out).toEqual(sorted([...a,...b]));
  }
 });
});
