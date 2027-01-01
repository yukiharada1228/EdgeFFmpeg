// SPDX-License-Identifier: LGPL-2.1-or-later
// Box layout follows pinned libavformat/movenc.c; source notice required before promotion.
import {encodeMp4Language} from './language.js';
import {Mp4Error} from './boxes.js';
import type {Mp4TrackInfo} from './index.js';
export interface Mp4MuxSample {readonly size:number;readonly position:bigint;readonly pts:bigint;readonly dts:bigint;readonly duration:number;readonly flags:number;readonly sourcePts?:bigint;readonly sourceDts?:bigint;readonly sourceDuration?:bigint;readonly muxDuration?:number;readonly sourceSkipSamples?:{readonly skipSamples:bigint;readonly discardPadding:bigint}|null}
export interface Mp4MuxTrack {readonly sourceTimeBase?:{readonly num:bigint;readonly den:bigint};readonly info:Mp4TrackInfo;readonly samples:readonly Mp4MuxSample[];readonly presentationEnd?:bigint;readonly editEnd?:bigint}
export function buildMp4Metadata(tracks:readonly Mp4MuxTrack[],maxBytes:number):Uint8Array {
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>0x7fffffff)throw new Mp4Error('resource-budget','Invalid MP4 metadata budget');
 const bad=(message:string):never=>{throw new Mp4Error('unsupported',message);};
 function join(parts:readonly Uint8Array[]):Uint8Array {const size=parts.reduce((sum,p)=>sum+p.length,0);if(size>maxBytes)throw new Mp4Error('resource-budget','MP4 mux metadata limit');const bytes=new Uint8Array(size);let at=0;for(const part of parts){bytes.set(part,at);at+=part.length;}return bytes;}
 function word(value:number|bigint,width=4):Uint8Array {const n=BigInt(value);if(n<0n||n>=(1n<<BigInt(width*8)))bad('MP4 field exceeds supported range');const bytes=new Uint8Array(width),view=new DataView(bytes.buffer);if(width===8)view.setBigUint64(0,n);else if(width===2)view.setUint16(0,Number(n));else view.setUint32(0,Number(n));return bytes;}
 const ascii=(value:string)=>Uint8Array.from(value,c=>c.charCodeAt(0)),zero=(n:number)=>new Uint8Array(n),box=(name:string,...parts:Uint8Array[])=>{const body=join(parts);return join([word(body.length+8),ascii(name),body]);},full=(name:string,flags:number,...parts:Uint8Array[])=>box(name,word(flags),...parts);
 const boxArray=(name:string,parts:readonly Uint8Array[])=>{const body=join(parts);return join([word(body.length+8),ascii(name),body]);},fullArray=(name:string,flags:number,parts:readonly Uint8Array[])=>boxArray(name,[word(flags),...parts]);
 const matrix=join([word(65536),zero(12),word(65536),zero(12),word(0x40000000)]);
 if(tracks.some(track=>track.info.type==='subtitle'))bad('MP4 subtitle tracks are written by the MOV-family writer');
const clocks=planMp4Timing(tracks,bad),{movieScale,movieDuration,maximumTrackId}=clocks;
 const traks=tracks.flatMap(({info,samples},index)=>{
  const planned=clocks.tracks[index];if(!planned)return [];
  if(samples.length>Math.floor(maxBytes/16))throw new Mp4Error('resource-budget','MP4 mux sample table budget');
  const {scale,tkhdDuration:duration,mdhdDuration:total,delay,editDuration,editStart,group}=planned;
  const tv=duration<2147483647n?0:1,mv=total<2147483647n?0:1,ev=editDuration<2147483647n&&delay<2147483647n?0:1;if(duration>9223372036854775807n||total>9223372036854775807n)bad('MP4 mux duration exceeds signed 64-bit range');
  const tkhd=full('tkhd',tv*16777216+2+(planned.enabled?1:0),zero(tv?16:8),word(index+1),zero(4),word(duration,tv?8:4),zero(8),word(0,2),word(group,2),word(info.type==='audio'?256:0,2),zero(2),matrix,word(info.width*65536),word(info.height*65536));
  const encodedLanguage=encodeMp4Language(info.language);const mdhd=full('mdhd',mv*16777216,zero(mv?16:8),word(scale),word(total,mv?8:4),word(encodedLanguage===65535?32767:encodedLanguage,2),zero(2)),hdlr=full('hdlr',0,zero(4),ascii(info.type==='video'?'vide':'soun'),zero(12),ascii(info.type==='video'?'VideoHandler\0':'SoundHandler\0'));
  const entry=info.sampleEntry;if(entry.length<8||new DataView(entry.buffer,entry.byteOffset,entry.byteLength).getUint32(0)!==entry.length)bad('Invalid MP4 mux sample entry');
  const timing=(name:string,values:readonly number[])=>{const runs:{count:number;value:number}[]=[];for(const value of values){const last=runs[runs.length-1];if(last&&last.value===value)last.count++;else runs.push({count:1,value});}return fullArray(name,0,[word(runs.length),...runs.flatMap(run=>[word(run.count),word(run.value)])]);};
  const stts=timing('stts',samples.map(s=>s.muxDuration??s.duration)),offsets=samples.map(s=>Number(s.pts-s.dts)),ctts=offsets.some(n=>n!==0)?timing('ctts',offsets):zero(0),stsd=full('stsd',0,word(1),entry),stsc=full('stsc',0,word(1),word(1),word(1),word(1)),stsz=fullArray('stsz',0,[word(0),word(samples.length),...samples.map(s=>word(s.size))]),co64=fullArray('co64',0,[word(samples.length),...samples.map(s=>word(s.position,8))]),keys=samples.flatMap((s,i)=>(s.flags&1)?[word(i+1)]:[]),stss=info.type==='video'?fullArray('stss',0,[word(keys.length),...keys]):zero(0);
  const stbl=box('stbl',stsd,stts,ctts,stsc,stsz,co64,stss),dinf=box('dinf',full('dref',0,word(1),full('url ',1))),media=info.type==='video'?full('vmhd',1,zero(8)):full('smhd',0,zero(4)),minf=box('minf',media,dinf,stbl),mdia=box('mdia',mdhd,hdlr,minf),edts=box('edts',full('elst',ev*16777216,word(delay>0n?2:1),...(delay>0n?[word(delay,ev?8:4),word(ev?(1n<<64n)-1n:0xffffffffn,ev?8:4),word(65536)]:[]),word(BigInt.asUintN(ev?64:32,editDuration),ev?8:4),word(editStart,ev?8:4),word(65536)));
  return [box('trak',tkhd,edts,mdia)];
 });
 const version=movieDuration<2147483647n?0:1;const mvhd=full('mvhd',version*16777216,zero(version?16:8),word(movieScale),word(movieDuration,version?8:4),word(65536),word(256,2),zero(10),matrix,zero(24),word(maximumTrackId+1));return boxArray('moov',[mvhd,...traks]);
}
/** Per-track clocks shared by MOV-family writers: literal movenc.c mvhd/tkhd/mdhd/elst arithmetic. */
export interface Mp4TrackTiming {readonly trackId:number;readonly scale:bigint;readonly tkhdDuration:bigint;readonly mdhdDuration:bigint;readonly delay:bigint;readonly editDuration:bigint;readonly editStart:bigint;readonly enabled:boolean;readonly group:number}
export interface Mp4Timing {readonly movieScale:bigint;readonly movieDuration:bigint;readonly maximumTrackId:number;readonly tracks:readonly (Mp4TrackTiming|null)[]}
export function planMp4Timing(tracks:readonly Mp4MuxTrack[],bad:(message:string)=>never=message=>{throw new Mp4Error('unsupported',message);}):Mp4Timing {
 const ceil=(n:bigint,d:bigint)=>n>=0n?(n+d-1n)/d:n/d;
 if(tracks.length===0||tracks.length>65535)bad('MP4 mux requires supported track count');let movieDuration=0n,movieScale=1n;for(const {info,samples,sourceTimeBase}of tracks){if(!samples.length)continue;let a=movieScale,b=(sourceTimeBase??info.timeBase).den;if(b<=0n)bad('Invalid MP4 mux track timebase');while(b){const rest=a%b;a=b;b=rest;}movieScale=movieScale/a*(sourceTimeBase??info.timeBase).den;if(movieScale>=2147483647n){movieScale=0n;break;}}
 // mov_init: av_gcd_q falls back to a zero denominator once the time base lcm reaches INT_MAX, giving MOV_TIMESCALE.
 if(movieScale===0n||movieScale<1000n)movieScale=1000n;
 const first=new Map<string,number>(),enabled=new Set<string>(),enabledCounts=new Map<string,number>();for(const[at,track]of tracks.entries()){if(!first.has(track.info.type))first.set(track.info.type,at);if(track.info.defaultDisposition!==false)enabled.add(track.info.type);}const isEnabled=(at:number)=>{const info=tracks[at]!.info;return info.defaultDisposition!==false||!enabled.has(info.type)&&first.get(info.type)===at;};for(const[at,track]of tracks.entries())if(isEnabled(at))enabledCounts.set(track.info.type,(enabledCounts.get(track.info.type)??0)+1);const perStreamGrouping=[...enabledCounts.values()].some(count=>count>1);
 let maximumTrackId=1;const planned=tracks.map(({info,samples,presentationEnd,editEnd},index):Mp4TrackTiming|null=>{
  // Nonfragmented MOV omits tracks with no written samples; keep planned stream IDs.
  if(!samples.length)return null;maximumTrackId=Math.max(maximumTrackId,index+1);
  if(info.timeBase.num!==1n||info.timeBase.den<=0n||info.timeBase.den>0xffffffffn||info.duration<0n)bad('Unsupported MP4 mux track timing');
  const scale=info.timeBase.den,duration=ceil((presentationEnd??info.duration)*movieScale,scale),origin=samples[0]!.dts;if(origin< -2147483647n)bad('Excessive negative MP4 mux origin is not implemented');if(duration>movieDuration)movieDuration=duration;
  let clock=origin,total=0n;for(const sample of samples){const sampleDuration=sample.muxDuration??sample.duration;if(!Number.isSafeInteger(sample.flags)||sample.flags<0||sample.flags>5||(sample.flags&~5)!==0||info.type==='audio'&&sample.sourceSkipSamples===undefined&&Boolean(sample.flags&4)!==(sample.pts<0n))bad('Arbitrary MP4 packet flags/preroll are not implemented');// mov_text tracks end with movenc.c's zero-duration subtitle end sample (and may repeat a dts after one).
  if(sample.dts!==clock||!Number.isSafeInteger(sampleDuration)||sampleDuration<(info.type==='subtitle'?0:1)||sampleDuration>=2147483647||!Number.isSafeInteger(sample.size)||sample.size<0||sample.size>0xffffffff||sample.position<0n)bad('Noncontiguous MP4 mux samples');if(sample.pts<sample.dts||sample.pts-sample.dts>2147483647n)bad('Signed MP4 mux composition offsets are not implemented');clock+=BigInt(sampleDuration);total+=BigInt(sampleDuration);}
  let startCts=samples[0]!.pts-origin;for(const sample of samples)if(sample.dts<=0n&&sample.pts-sample.dts<startCts)startCts=sample.pts-sample.dts;const startPts=origin+startCts,scaledStart=startPts*movieScale,delay=scaledStart>=0n?scaledStart/scale:-((-scaledStart+scale-1n)/scale),editDuration=ceil(((editEnd??info.duration)-startPts)*movieScale,scale)+(delay>0n?0n:delay),editStart=delay>0n?startCts:-origin;
  return Object.freeze({trackId:index+1,scale,tkhdDuration:duration,mdhdDuration:total,delay,editDuration,editStart,enabled:isEnabled(index),group:perStreamGrouping?index:info.type==='video'?0:info.type==='audio'?1:3});
 });
 return Object.freeze({movieScale,movieDuration,maximumTrackId,tracks:Object.freeze(planned)});
}
