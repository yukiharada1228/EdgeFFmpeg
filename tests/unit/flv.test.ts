import {expect,it} from 'vitest';
import {parseArgv} from '@edge-ffmpeg/cli';
import {numberToBoundedRational} from '@edge-ffmpeg/avutil';
import {FlvMuxer,FlvMuxError,containerFormat,demuxFlv,flvAudioFlags,flvD2q,flvProbeScore,formatAmfNumber,liveFlvProbeScore,outputContainerFor} from '@edge-ffmpeg/containers';
import type {FlvMuxStream} from '@edge-ffmpeg/containers';
import {createFlvCopyClock,flvCopyTimestamps,flvGlobalMetadata,flvOutputFormat,interleaveFlv,parseFlvFlags,preflightFlvOutput} from '../../packages/avformat/src/flv-output.js';
import {flvH264FrameDuration} from '../../packages/avformat/src/flv-input.js';

// ---- Independent naive restatements of flvenc.c / flvdec.c (whole-file construction with plain arrays), not the port. ----
const be=(value:number,bytes:number)=>{const out:number[]=[];for(let i=bytes-1;i>=0;i--)out.push(Math.floor(value/2**(8*i))%256);return out;};
const f64=(value:number)=>{const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);return [...new Uint8Array(view.buffer)];};
const str=(text:string)=>[...be(text.length,2),...[...text].map(c=>c.charCodeAt(0))];
const num=(value:number)=>[0x00,...f64(value)];
const bool=(value:boolean)=>[0x01,value?1:0];
const RATE:Record<number,number>={44100:3,22050:2,11025:1};
/** The FLV audio flags byte in prose: codec nibble, rate code, 16-bit flag, stereo flag. */
function naiveFlags(stream:FlvMuxStream):number{
 if(stream.codec==='aac')return 0xaf;
 const code=stream.sampleRate===48000?3:RATE[stream.sampleRate!]??0,codec={mp3:2,pcm_u8:0,pcm_s16le:3}[stream.codec as 'mp3'|'pcm_u8'|'pcm_s16le'];
 const sixteen=stream.codec==='pcm_u8'?0:1;
 return codec<<4|code<<2|sixteen<<1|(stream.channels!>1?1:0);
}
const timestamp=(ts:number)=>[...be(ts%2**24,3),Math.floor(ts/2**24)%128];
function tag(type:number,ts:number,body:readonly number[]):number[]{return [type,...be(body.length,3),...timestamp(ts),0,0,0,...body,...be(body.length+11,4)];}
interface NaivePacket {stream:number;data:Uint8Array;pts:number;dts:number;duration:number;key:boolean}
/** The whole muxer output for one call sequence: header, onMetaData with the backfilled values, sequence headers, tags, EOS. */
function naiveMux(streams:readonly FlvMuxStream[],metadata:readonly {key:string;value:string}[],packets:readonly NaivePacket[],flags={noSequenceEnd:false,noMetadata:false,noDurationFilesize:false}):Uint8Array{
 const video=streams.find(s=>s.kind==='video'),audio=streams.find(s=>s.kind==='audio');
 const delay=packets.length?-packets[0]!.dts:0;
 let duration=0;for(const packet of packets)duration=Math.max(duration,packet.pts+delay+packet.duration);
 const lastTs=streams.map((_,i)=>{let last=-1;for(const p of packets)if(p.stream===i&&p.dts>last)last=p.dts;return last;});
 const build=(fileSize:number)=>{
  const out:number[]=[0x46,0x4c,0x56,1,(audio?4:0)|(video?1:0),0,0,0,9,0,0,0,0];
  if(!flags.noMetadata){
   const entries:number[][]=[];
   if(!flags.noDurationFilesize)entries.push([...str('duration'),...num(duration/1000)]);
   if(video){
    entries.push([...str('width'),...num(video.width!)],[...str('height'),...num(video.height!)],[...str('videodatarate'),...num(Number(video.bitRate)/1024)]);
    if(video.avgFrameRate&&video.avgFrameRate.num&&video.avgFrameRate.den)entries.push([...str('framerate'),...num(Number(video.avgFrameRate.num)/Number(video.avgFrameRate.den))]);
    entries.push([...str('videocodecid'),...num(7)]);
   }
   if(audio)entries.push([...str('audiodatarate'),...num(Number(audio.bitRate)/1024)],[...str('audiosamplerate'),...num(audio.sampleRate!)],[...str('audiosamplesize'),...num(audio.codec==='pcm_u8'?8:16)],[...str('stereo'),...bool(audio.channels===2)],[...str('audiocodecid'),...num({aac:10,mp3:2,pcm_u8:0,pcm_s16le:3}[audio.codec as 'aac'])]);
   for(const entry of metadata)if(!['duration','width','height','videodatarate','framerate','videocodecid','audiodatarate','audiosamplerate','audiosamplesize','stereo','audiocodecid','onMetaData','datasize','lasttimestamp','totalframes','hasAudio','hasVideo','hasCuePoints','hasMetadata','hasKeyframes'].includes(entry.key))entries.push([...str(entry.key),0x02,...str(entry.value)]);
   if(!flags.noDurationFilesize)entries.push([...str('filesize'),...num(fileSize)]);
   out.push(...tag(0x12,0,[0x02,...str('onMetaData'),0x08,...be(entries.length,4),...entries.flat(),0,0,9]));
  }
  for(const stream of streams){
   if(stream.codec==='h264')out.push(...tag(9,0,[0x17,0,0,0,0,...stream.extradata!]));
   if(stream.codec==='aac')out.push(...tag(8,0,[0xaf,0,...stream.extradata!]));
   const mask=stream.channelMask;
   if(stream.kind==='audio'&&mask!==undefined&&!(stream.channels===1&&mask===4n||stream.channels===2&&mask===3n)){
    const flvMask=Number((mask&0x3ffffn)|((mask>>17n)&0xfc0000n));
    out.push(...tag(8,0,[0x94,0x6d,0x70,0x34,0x61,1,stream.channels!,...be(flvMask,4)]));
   }
  }
  for(const p of packets){
   const stream=streams[p.stream]!,ts=p.dts;
   const head=stream.kind==='video'?[p.key?0x17:0x27,1,...be((p.pts-p.dts+2**24)%2**24,3)]:stream.codec==='aac'?[0xaf,1]:[naiveFlags(stream)];
   out.push(...tag(stream.kind==='video'?9:8,ts,[...head,...p.data]));
  }
  if(!flags.noSequenceEnd)streams.forEach((stream,i)=>{if(stream.codec==='h264')out.push(...tag(9,lastTs[i]!<0?2**31-1+2**31:lastTs[i]!,[0x17,2,0,0,0]));});
  return out;
 };
 const first=build(0);return Uint8Array.from(build(first.length));
}
function portMux(streams:readonly FlvMuxStream[],metadata:readonly {key:string;value:string}[],packets:readonly NaivePacket[],flags?:{noSequenceEnd:boolean;noMetadata:boolean;noDurationFilesize:boolean}):Uint8Array{
 const measure=new FlvMuxer(streams,{metadata,final:null,...(flags?{flags}:{})});measure.header();
 for(const p of packets)measure.packet(p.stream,p.data.length,BigInt(p.pts),BigInt(p.dts),BigInt(p.duration),p.key);measure.trailer();
 const muxer=new FlvMuxer(streams,{metadata,final:{duration:measure.duration,fileSize:measure.bytes},...(flags?{flags}:{})});
 const parts=[muxer.header(),...packets.map(p=>muxer.packet(p.stream,p.data,BigInt(p.pts),BigInt(p.dts),BigInt(p.duration),p.key)),muxer.trailer()];
 const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}
 expect(BigInt(out.length)).toBe(measure.bytes);
 return out;
}
/** A deterministic pseudo-random generator (xorshift32). */
function random(seed:number){let x=seed>>>0||1;return (limit:number)=>{x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;return x%limit;};}
const avcc=Uint8Array.from([1,0x4d,0x40,0x1e,0xff,0xe1,0,8,0x67,0x4d,0x40,0x1e,0xec,0xa3,0x13,0x42,1,0,4,0x68,0xeb,0xe2,0xf2]);
const asc=Uint8Array.from([0x12,0x10]);

it('writes the same bytes as a naive whole-file restatement of flvenc.c for 300 generated streams',()=>{
 for(let seed=1;seed<=300;seed++){
  const rnd=random(seed),streams:FlvMuxStream[]=[];
  const hasVideo=rnd(3)!==0,audioKind=rnd(5);
  if(hasVideo)streams.push({kind:'video',codec:'h264',extradata:avcc,bitRate:BigInt(rnd(900000)),width:16*(1+rnd(120)),height:16*(1+rnd(68)),avgFrameRate:rnd(4)?{num:BigInt(1+rnd(60000)),den:BigInt(1+rnd(1001))}:null});
  if(audioKind||!hasVideo){
   const codec=(['aac','mp3','pcm_s16le','pcm_u8','aac'] as const)[audioKind]!;
   const sampleRate=codec==='aac'?[8000,22050,44100,48000,96000][rnd(5)]!:codec==='mp3'?[44100,22050,11025,48000][rnd(4)]!:[44100,22050,11025,8000,16000,5512][rnd(6)]!;
   const channels=codec==='aac'&&rnd(4)===0?6:1+rnd(2),channelMask=channels===6?0x3fn:channels===2?3n:4n;
   streams.push({kind:'audio',codec,extradata:codec==='aac'?asc:null,bitRate:BigInt(rnd(400000)),sampleRate,channels,channelMask});
  }
  if(rnd(2))streams.reverse();
  const metadata=[{key:'major_brand',value:'isom'},{key:'encoder',value:'Lavf63.1.102'},{key:'duration',value:'ignored'},...(rnd(2)?[{key:'title',value:'t'.repeat(rnd(40))}]:[])];
  const packets:NaivePacket[]=[];let dts=rnd(3)===0?rnd(50):0;
  for(let i=0;i<1+rnd(40);i++){
   const stream=rnd(streams.length),kind=streams[stream]!.kind,size=1+rnd(300);
   dts+=rnd(3)?rnd(40):0;
   packets.push({stream,data:Uint8Array.from({length:size},(_,k)=>(k*31+seed)&255),dts,pts:kind==='video'?dts+rnd(200):dts,duration:rnd(50),key:kind==='audio'||rnd(3)===0});
  }
  const flags={noSequenceEnd:rnd(4)===0,noMetadata:rnd(5)===0,noDurationFilesize:rnd(4)===0};
  expect(Buffer.from(portMux(streams,metadata,packets,flags)).equals(Buffer.from(naiveMux(streams,metadata,packets,flags))),`seed ${seed}`).toBe(true);
 }
});

it('maps get_audio_flags for every scoped codec, rate and layout, and its failures',()=>{
 for(const codec of ['mp3','pcm_s16le','pcm_u8'] as const)for(const rate of [44100,22050,11025,48000,16000,8000,5512,32000,24000,12000])for(const channels of [1,2]){
  const flags=flvAudioFlags({codec,sampleRate:rate,channels});
  const accepted=codec==='mp3'?[44100,22050,11025,48000].includes(rate):[44100,22050,11025,16000,8000,5512].includes(rate);
  if(!accepted){expect(flags).toBe(`FLV does not support sample rate ${rate}, choose from (44100, 22050, 11025)`);continue;}
  expect(flags,`${codec} ${rate} ${channels}`).toBe(naiveFlags({kind:'audio',codec,extradata:null,bitRate:0n,sampleRate:rate,channels}));
 }
 expect(flvAudioFlags({codec:'aac',sampleRate:7350,channels:1})).toBe(0xaf);
 expect(()=>new FlvMuxer([{kind:'audio',codec:'mp3',extradata:null,bitRate:0n,sampleRate:32000,channels:2}],{metadata:[],final:null})).toThrow(FlvMuxError);
 try{new FlvMuxer([{kind:'audio',codec:'pcm_u8',extradata:null,bitRate:0n,sampleRate:48000,channels:1}],{metadata:[],final:null});}
 catch(error){expect(error).toBeInstanceOf(FlvMuxError);expect((error as FlvMuxError).exitCode).toBe(178);expect((error as FlvMuxError).logged).toEqual(['FLV does not support sample rate 48000, choose from (44100, 22050, 11025)']);expect((error as Error).message).toBe('Audio codec pcm_u8 not compatible with flv');}
});

it('refuses packets out of DTS order, ADTS-looking first AAC packets and oversized tags like flv_write_packet',()=>{
 const muxer=new FlvMuxer([{kind:'audio',codec:'aac',extradata:asc,bitRate:0n,sampleRate:44100,channels:2}],{metadata:[],final:null});
 muxer.header();
 expect(()=>muxer.packet(0,Uint8Array.of(0xff,0xf1,0,0),0n,0n,23n,true)).toThrow(/aac_adtstoasc/);
 const ordered=new FlvMuxer([{kind:'audio',codec:'mp3',extradata:null,bitRate:0n,sampleRate:44100,channels:2}],{metadata:[],final:null});
 ordered.header();ordered.packet(0,10,100n,100n,26n,true);
 expect(()=>ordered.packet(0,10,99n,99n,26n,true)).toThrow(/proper order/);
 const large=new FlvMuxer([{kind:'audio',codec:'mp3',extradata:null,bitRate:0n,sampleRate:44100,channels:2}],{metadata:[],final:null});
 large.header();expect(()=>large.packet(0,(1<<24)-1,0n,0n,0n,true)).toThrow(/Too large packet with size 16777216 >= 16777216/);
 // A later ADTS-looking packet only warns.
 const later=new FlvMuxer([{kind:'audio',codec:'aac',extradata:asc,bitRate:0n,sampleRate:44100,channels:2}],{metadata:[],final:null});
 later.header();later.packet(0,Uint8Array.of(1,2,3),0n,0n,23n,true);later.packet(0,Uint8Array.of(0xff,0xf9,3),23n,23n,23n,true);
 expect(later.warnings).toEqual(['aac bitstream error']);
});

it('demuxes a naively built file back into its streams, packets and onMetaData dictionary',()=>{
 for(let seed=1;seed<=120;seed++){
  const rnd=random(seed*7+3),streams:FlvMuxStream[]=[{kind:'video',codec:'h264',extradata:avcc,bitRate:125952n,width:320,height:240,avgFrameRate:{num:25n,den:1n}},{kind:'audio',codec:(['aac','mp3','pcm_s16le','pcm_u8'] as const)[rnd(4)]!,extradata:null,bitRate:131072n,sampleRate:44100,channels:1+rnd(2)}];
  if(streams[1]!.codec==='aac')streams[1]={...streams[1]!,extradata:asc};
  const packets:NaivePacket[]=[];let dts=0;
  for(let i=0;i<2+rnd(30);i++){const stream=i<2?i:rnd(2);dts+=rnd(30);packets.push({stream,data:Uint8Array.from({length:1+rnd(80)},(_,k)=>k^seed),dts,pts:stream===0?dts+rnd(100):dts,duration:0,key:stream===1||rnd(2)===0});}
  const bytes=naiveMux(streams,[{key:'encoder',value:'x'},{key:'title',value:'T'}],packets);
  const file=demuxFlv(bytes,{maxPackets:1000});
  expect(file.headerFlags).toBe(5);
  expect(file.streams.map(s=>[s.kind,s.codec])).toEqual(streams.map(s=>[s.kind,s.codec]));
  expect(file.streams[0]!.bitRate).toBe(125952n);expect(file.streams[0]!.avgFrameRate).toEqual({num:25n,den:1n});
  expect(file.streams[1]!.bitRate).toBe(131072n);
  expect(file.metadata).toEqual([{key:'encoder',value:'x'},{key:'title',value:'T'}]);
  expect(file.packets.map(p=>[p.streamIndex,p.dts,p.pts,Buffer.from(p.data).toString('hex'),p.key])).toEqual(packets.map(p=>[p.stream,BigInt(p.dts),BigInt(p.pts),Buffer.from(p.data).toString('hex'),streams[p.stream]!.kind==='audio'||p.key]));
  expect(file.streams[0]!.extradata).toEqual(avcc);
 }
});

it('parses onMetaData values like amf_parse_object and formats numbers like %.f',()=>{
 const entries=[[...str('duration'),...num(12.5)],[...str('framerate'),...num(29.97002997)],[...str('videodatarate'),...num(781.25)],[...str('count'),...num(2.5)],[...str('odd'),...num(3.5)],[...str('neg'),...num(-0.25)],[...str('flag'),...bool(true)],[...str('off'),...bool(false)],[...str('name'),0x02,...str('abc')],[...str('nested'),0x03,...str('inner'),...num(7),0,0,9],[...str('list'),0x0a,...be(2,4),...num(1),...num(2)],[...str('nothing'),0x05]];
 const body=[0x02,...str('onMetaData'),0x08,...be(entries.length,4),...entries.flat(),0,0,9];
 const header=[0x46,0x4c,0x56,1,1,0,0,0,9,0,0,0,0];
 const file=demuxFlv(Uint8Array.from([...header,...tag(0x12,0,body)]),{maxPackets:10});
 expect(file.duration).toBe(12500000n);
 expect(file.metadata).toEqual([{key:'count',value:'2'},{key:'odd',value:'4'},{key:'neg',value:'-0'},{key:'flag',value:'true'},{key:'off',value:'false'},{key:'name',value:'abc'},{key:'inner',value:'7'}]);
 for(const [value,text] of [[0.5,'0'],[1.5,'2'],[2.5,'2'],[-1.5,'-2'],[1e21,'1000000000000000000000'],[123456789.49999999,'123456789'],[Number.POSITIVE_INFINITY,'inf'],[Number.NaN,'nan'],[2**53+2,'9007199254740994']] as const)expect(formatAmfNumber(value),String(value)).toBe(text);
});

it('reduces framerates like av_d2q(framerate, 1000)',()=>{
 for(const value of [25,29.97002997002997,23.976023976023978,59.94,30,12.5,0.5,1000,7.5,1/3,999.999])expect(flvD2q(value,1000),String(value)).toEqual(numberToBoundedRational(value,1000));
 expect(flvD2q(Number.NaN,1000)).toEqual({num:0n,den:0n});
 expect(flvD2q(1e12,1000)).toEqual({num:1n,den:0n});
 // A value whose 1000-bounded reduction is 0 retries at INT_MAX.
 expect(flvD2q(0.0001,1000)).toEqual(numberToBoundedRational(0.0001,2147483647));
});

it('refuses enhanced FLV, codec changes, repeated sequence headers and size mismatches in the demuxer',()=>{
 const header=[0x46,0x4c,0x56,1,5,0,0,0,9,0,0,0,0];
 const refused=(tags:readonly number[],pattern:RegExp)=>expect(()=>demuxFlv(Uint8Array.from([...header,...tags]),{maxPackets:10})).toThrow(pattern);
 refused(tag(9,0,[0x90,0x68,0x76,0x63,0x31,0,0]),/Enhanced FLV video/);
 refused(tag(8,0,[0x9c,0x4f,0x70,0x75,0x73,0]),/Enhanced FLV audio/);
 refused([...tag(8,0,[0x2f,1,2]),...tag(8,26,[0xaf,1,2])],/codec or sample size changes/);
 refused([...tag(8,0,[0x2f,1,2]),...tag(8,26,[0x2b,1,2])],/sample rate or channel flags change/);
 refused([...tag(9,0,[0x17,0,0,0,0,...avcc]),...tag(9,0,[0x17,0,0,0,0,...avcc])],/Repeated FLV sequence headers/);
 refused(tag(9,0,[0x14,1,2,3]),/video codec id 4/);
 // FLV_CODECID_H263 (2) is FLV1; a switch to H.264 (7) within the video stream is a codec change.
 refused([...tag(9,0,[0x12,1,2,3]),...tag(9,40,[0x17,0,0,0,0,...avcc])],/video whose codec changes/);
 refused(tag(8,0,[0x62,1,2]),/audio codec id 6/);
 const bad=tag(8,0,[0x2f,1,2]);bad[bad.length-1]=99;refused(bad,/size mismatch/);
 refused(tag(0x12,0,[0x02,...str('onTextData'),0x08,0,0,0,0,0,0,9,0,0,0,0,0]),/onTextData/);
 // Empty tags and video info frames are skipped; H.264 end-of-sequence tags carry no data.
 const file=demuxFlv(Uint8Array.from([...header,...tag(9,0,[0x17,0,0,0,0,...avcc]),...tag(9,0,[0x57,0,0]),...tag(8,5,[]),...tag(9,40,[0x17,2,0,0,0])]),{maxPackets:10});
 expect(file.packets.length).toBe(0);expect(file.streams.length).toBe(1);
});

it('probes FLV and live_flv like flv_probe/live_flv_probe',()=>{
 const head=new Uint8Array(200);head.set([0x46,0x4c,0x56,1,5,0,0,0,9]);
 expect(flvProbeScore(head)).toBe(100);expect(liveFlvProbeScore(head)).toBe(0);
 head.set([...'NGINX RTMP'].map(c=>c.charCodeAt(0)),49);
 expect(flvProbeScore(head)).toBe(0);expect(liveFlvProbeScore(head)).toBe(100);
 expect(flvProbeScore(head.subarray(0,100))).toBe(0);// offset + 100 must lie inside the buffer
 const version5=head.slice();version5[3]=5;expect(flvProbeScore(version5)).toBe(0);
});

it('interleaves like ff_interleave_packet_per_dts packet by packet, keeping equal DTS values in stream order',()=>{
 /** The mux.c buffer as prose: insert after the stream's last packet, then past lower (or equal, lower-index) DTS values. */
 function naive<T extends {readonly stream:number;readonly dts:bigint}>(packets:readonly T[],streams:number):T[]{
  const out:T[]=[],buffer:T[]=[];
  for(const packet of packets){
   let at=0;for(let i=buffer.length-1;i>=0;i--)if(buffer[i]!.stream===packet.stream){at=i+1;break;}
   while(at<buffer.length&&(buffer[at]!.dts<packet.dts||buffer[at]!.dts===packet.dts&&buffer[at]!.stream<=packet.stream))at++;
   buffer.splice(at,0,packet);
   for(;;){
    const present=new Set(buffer.map(p=>p.stream));if(!present.size)break;
    let flush=present.size===streams;
    if(!flush){const top=buffer[0]!.dts*1000n;let delta=-(1n<<62n);for(const s of present){const last=[...buffer].reverse().find(p=>p.stream===s)!;if(last.dts*1000n-top>delta)delta=last.dts*1000n-top;}flush=delta>10000000n;}
    if(!flush)break;out.push(buffer.shift()!);
   }
  }
  return [...out,...buffer];
 }
 for(let seed=1;seed<=200;seed++){
  const rnd=random(seed*13),streams=1+rnd(2),packets:{stream:number;dts:bigint;id:number}[]=[];const clocks=[0n,0n];
  for(let i=0;i<rnd(60);i++){const stream=rnd(streams);clocks[stream]=clocks[stream]!+BigInt(rnd(3)?rnd(50):rnd(12000));packets.push({stream,dts:clocks[stream]!,id:i});}
  expect(interleaveFlv(packets,streams).map(p=>p.id),`seed ${seed}`).toEqual(naive(packets,streams).map(p=>p.id));
 }
});

it('times copied packets like of_streamcopy and mux_fixup_ts with AVFMT_TS_NONSTRICT',()=>{
 const video=createFlvCopyClock('video',{num:1n,den:12800n});
 expect(flvCopyTimestamps(video,{pts:512n,dts:0n,duration:512n,key:false,size:10})).toBeNull();// before the first key packet
 expect(flvCopyTimestamps(video,{pts:1024n,dts:-512n,duration:512n,key:true,size:10})).toEqual({pts:80n,dts:-40n,duration:40n});
 // A DTS that rounds onto the previous one stays (non-strict), a smaller one is raised to it.
 expect(flvCopyTimestamps(video,{pts:1536n,dts:-510n,duration:512n,key:false,size:10})).toEqual({pts:120n,dts:-40n,duration:40n});
 expect(flvCopyTimestamps(video,{pts:1536n,dts:-1000n,duration:0n,key:false,size:10})).toEqual({pts:120n,dts:-40n,duration:0n});
 const audio=createFlvCopyClock('audio',{num:1n,den:44100n},{sampleRate:44100,frameDuration:()=>1024});
 expect(flvCopyTimestamps(audio,{pts:99n,dts:-1024n,duration:1024n,key:true,size:5})).toEqual({pts:-23n,dts:-23n,duration:23n});
 expect(flvCopyTimestamps(audio,{pts:0n,dts:0n,duration:1024n,key:true,size:5})).toEqual({pts:0n,dts:0n,duration:23n});
});

it('computes H.264 frame durations from the SPS VUI timing like h264_parser.c and compute_frame_duration',()=>{
 const sps=(numUnitsInTick:number,timeScale:number)=>({timingInfo:true,numUnitsInTick,timeScale});
 expect(flvH264FrameDuration(sps(1,50),165)).toBe(40n);
 expect(flvH264FrameDuration(sps(1001,60000),165)).toBe(33n);
 expect(flvH264FrameDuration(sps(1001,48000),-1)).toBe(41n);
 expect(flvH264FrameDuration(sps(1,50),43)).toBe(20n);// x264 builds before 44 double time_scale: twice the frame rate
 expect(flvH264FrameDuration(sps(1,4000),165)).toBe(0n);// 2000 fps: no duration
 expect(flvH264FrameDuration({timingInfo:false,numUnitsInTick:0,timeScale:0},165)).toBe(0n);
});

it('parses -flvflags, guesses the flv muxer and refuses unported shapes before any I/O',()=>{
 expect(parseFlvFlags('no_sequence_end')).toEqual({noSequenceEnd:true,noMetadata:false,noDurationFilesize:false});
 expect(parseFlvFlags('+no_metadata+no_duration_filesize')).toEqual({noSequenceEnd:false,noMetadata:true,noDurationFilesize:true});
 expect(parseFlvFlags('no_metadata-no_metadata')).toEqual({noSequenceEnd:false,noMetadata:false,noDurationFilesize:false});
 expect(()=>parseFlvFlags('add_keyframe_index')).toThrow(/add_keyframe_index/);
 expect(()=>parseFlvFlags('2')).toThrow(/Unsupported -flvflags value/);
 const out=(url:string,options:{name:string;value:string|null}[]=[])=>({url,options});
 expect(flvOutputFormat(out('/a.FLV'))).toBe('flv');expect(flvOutputFormat(out('/a.mp4',[{name:'-f',value:'flv'}]))).toBe('flv');expect(flvOutputFormat(out('/a.flv',[{name:'-f',value:'mp4'}]))).toBeNull();
 expect(outputContainerFor('/x.flv')?.name).toBe('flv');expect(containerFormat('flv')?.mux?.nativeDefaultCodec).toBe('adpcm_swf');
 const plan=preflightFlvOutput(parseArgv(['-i','/a.mp4','-c','copy','-bitexact','-flvflags','no_sequence_end','/b.flv']));
 expect(plan).toMatchObject({declared:null,bitexact:true,flags:{noSequenceEnd:true}});
 expect(preflightFlvOutput(parseArgv(['-i','/a.mp4','-c','copy','-fflags','+bitexact','/b.flv'])).bitexact).toBe(true);
 for(const [argv,pattern] of [
  [['-i','/a.mp4','-c','copy','-f','flv','pipe:'],/absolute virtual paths/],
  [['-f','live_flv','-i','/a.flv','-c','copy','/b.flv'],/live_flv/],
  [['-f','avi','-i','/a.avi','-c','copy','/b.flv'],/not -f avi/],
  [['-ss','1','-i','/a.mp4','-c','copy','/b.flv'],/time selection/],
  [['-i','/a.mp4','-c','copy','-map','0','-vn','-flvflags','add_keyframe_index','/b.flv'],/add_keyframe_index/],
  [['-i','/a.flv','-c','copy','/a.flv'],/must differ/],
 ] as const)expect(()=>preflightFlvOutput(parseArgv([...argv])),argv.join(' ')).toThrow(pattern);
});

it('builds the muxer metadata like the CLI copy, the key removals and mux.c\'s encoder tag (av_dict_set swap-with-last)',()=>{
 const input=[{key:'major_brand',value:'isom'},{key:'creation_time',value:'2020'},{key:'title',value:'T'},{key:'encoder',value:'old'},{key:'comment',value:'c'}];
 // creation_time goes (comment moves into its slot), encoder is replaced (comment... then the last moves into its slot).
 expect(flvGlobalMetadata(input,false)).toEqual([{key:'major_brand',value:'isom'},{key:'comment',value:'c'},{key:'title',value:'T'},{key:'encoder',value:'Lavf63.1.102'}]);
 expect(flvGlobalMetadata(input,true)).toEqual([{key:'major_brand',value:'isom'},{key:'comment',value:'c'},{key:'title',value:'T'}]);
 expect(flvGlobalMetadata([],false)).toEqual([{key:'encoder',value:'Lavf63.1.102'}]);
 expect(flvGlobalMetadata([{key:'encoder-x',value:'1'},{key:'a',value:'2'}],true)).toEqual([{key:'a',value:'2'}]);
});
