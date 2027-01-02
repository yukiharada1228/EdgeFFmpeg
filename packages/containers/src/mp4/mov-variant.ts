// SPDX-License-Identifier: LGPL-2.1-or-later
// MOV-family (mov, ipod, 3gp, 3g2, psp) nonfragmented stream-copy writer.
// Box layout, mode switches and arithmetic are a literal port of the pinned
// libavformat/movenc.c (ftyp/mdat/moov/trak/stbl writers, build_chunks,
// calculate_mpeg4_bit_rates) and libavformat/mux.c encoder metadata; see NOTICE-MOVENC.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {Mp4Error} from './boxes.js';
import {encodeMp4Language,encodeMovLanguage} from './language.js';
import {planMp4Timing} from './mux-metadata.js';
import type {Mp4MuxTrack,Mp4Timing} from './mux-metadata.js';

export type MovVariantMode='mov'|'ipod'|'3gp'|'3g2'|'psp';
/** Writer modes: the stream-copy MOV family plus MODE_MP4 (encoded and fragmented paths) and MODE_ISM (the ismv muxer, always fragmented). */
export type MovWriterMode=MovVariantMode|'mp4'|'ismv';
export type MovVariantCodec='h264'|'hevc'|'mpeg4'|'h263'|'aac'|'mjpeg'|'alac'|'mov_text'|'ac3'|'eac3'|'adpcm_ima_qt';
/** Output codec parameters: what ffmpeg stream copy hands to movenc.c for one stream. */
export interface MovVariantStream {
 readonly codec:MovVariantCodec;
 /** Sample entry fourcc written by movenc.c (track->tag): 'tx3g' or, for QuickTime text, 'text' for mov_text. */
 readonly tag:string;
 /** AVCodecParameters.extradata: avcC body, MPEG-4 DecoderSpecificInfo, the 36-byte ALAC 'alac' atom or the tx3g sample description;
  * for AC-3 the complete 'dac3' box mov_write_ac3_tag derives from the first packet, for E-AC-3 the 'dec3' box of
  * mov_write_eac3_tag. */
 readonly extradata:Uint8Array;
 /** AVCodecParameters.bit_rate after mov.c demuxing. */
 readonly bitRate:bigint;
 readonly width:number;
 readonly height:number;
 /** Reduced codec sample aspect ratio, absent when unset. */
 readonly sampleAspectRatio?:{readonly num:number;readonly den:number};
 /** Stream "encoder" metadata bytes copied from the source compressor name. */
 readonly compressorName:Uint8Array;
 /** AVStream.sample_aspect_ratio when a route models it: outside MOV mode, mov_write_tkhd_tag scales the track width by it. */
 readonly streamSampleAspectRatio?:{readonly num:number;readonly den:number};
 /** Stream "handler_name" metadata bytes. */
 readonly handlerName?:Uint8Array;
 readonly language?:string;
 readonly channels?:number;
 readonly sampleRate?:number;
 readonly frameSize?:number;
 /** AVCodecParameters.bits_per_raw_sample (ALAC: written in the MP4-family sound sample entry). */
 readonly bitsPerRawSample?:number;
 /** AVFieldOrder; only AV_FIELD_PROGRESSIVE (1) is produced by the planner. */
 readonly fieldOrder?:number;
 /** Stream avg_frame_rate (PSP profile box only). */
 readonly averageFrameRate?:{readonly num:bigint;readonly den:bigint};
 /** Source stbl 'sdtp' bytes (video): sample i is AV_PKT_FLAG_DISPOSABLE when its sample_is_depended_on is 2. */
 readonly sampleDependencies?:Uint8Array;
}
export interface MovVariantOptions {readonly mode:MovWriterMode;readonly bitexact:boolean;readonly maxMetadataBytes:number}
export interface MovVariantLayout {readonly header:Uint8Array;readonly moov:Uint8Array;readonly mediaBytes:bigint}

/** LIBAVFORMAT_IDENT of the pinned libavformat 63.1.102. */
export const MOV_LIBAVFORMAT_IDENT='Lavf63.1.102';
const PLAN_ORIGIN=44n,UINT32_MAX=0xffffffffn;

class Writer {
 private parts:Uint8Array[]=[];private length=0;
 constructor(private readonly limit:number){}
 bytes(data:Uint8Array|readonly number[]){const copy=data instanceof Uint8Array?data:Uint8Array.from(data);this.length+=copy.length;if(this.length>this.limit)throw new Mp4Error('resource-budget','MOV mux metadata limit');this.parts.push(copy);}
 u8(value:number){this.bytes([value&255]);}
 u16(value:number){this.bytes([(value>>>8)&255,value&255]);}
 u24(value:number){this.bytes([(value>>>16)&255,(value>>>8)&255,value&255]);}
 u32(value:number|bigint){const n=BigInt.asUintN(32,BigInt(value));this.bytes([Number(n>>24n),Number((n>>16n)&255n),Number((n>>8n)&255n),Number(n&255n)]);}
 u64(value:bigint){this.u32(BigInt.asUintN(64,value)>>32n);this.u32(value&UINT32_MAX);}
 fourcc(value:string){if(value.length!==4)throw new Mp4Error('invalid-data','Invalid fourcc');this.bytes(Array.from(value,c=>c.charCodeAt(0)));}
 zeros(count:number){this.bytes(new Uint8Array(count));}
 /** Size-prefixed box; the body writer appends to a nested writer. */
 box(type:string,body:(w:Writer)=>void){const inner=new Writer(this.limit);body(inner);const data=inner.finish();this.u32(data.length+8);this.fourcc(type);this.bytes(data);}
 finish():Uint8Array{const out=new Uint8Array(this.length);let at=0;for(const part of this.parts){out.set(part,at);at+=part.length;}return out;}
}
const ascii=(value:string)=>Uint8Array.from(value,c=>c.charCodeAt(0));
/** AVMediaType of an output stream. */
const kindOf=(stream:MovVariantStream):'video'|'audio'|'subtitle'=>stream.codec==='aac'||stream.codec==='alac'||stream.codec==='ac3'||stream.codec==='eac3'||stream.codec==='adpcm_ima_qt'?'audio':stream.codec==='mov_text'?'subtitle':'video';
const matrix=(w:Writer)=>{w.u32(0x10000);w.u32(0);w.u32(0);w.u32(0);w.u32(0x10000);w.u32(0);w.u32(0);w.u32(0);w.u32(0x40000000);};
/** movenc.c put_descr: always a four-byte expandable size. */
const putDescriptor=(w:Writer,tag:number,size:number)=>{w.u8(tag);for(let i=3;i>0;i--)w.u8((size>>>(7*i))|0x80);w.u8(size&0x7f);};

/** ftyp (+ PSP uuid PROF) + free/wide placeholder + mdat header, as mov_write_header emits them. */
function identification(streams:readonly MovVariantStream[],mode:MovWriterMode,limit:number):Writer{
 const w=new Writer(limit),hasVideo=streams.some(s=>kindOf(s)==='video'),hasH264=streams.some(s=>s.codec==='h264');
 const major=mode==='3gp'?(hasH264?'3gp6':'3gp4'):mode==='3g2'?(hasH264?'3g2b':'3g2a'):mode==='psp'?'MSNV':mode==='ipod'?(hasVideo?'M4V ':'M4A '):mode==='mp4'?'isom':'qt  ';
 const minor=mode==='3gp'?(hasH264?0x100:0x200):mode==='3g2'?(hasH264?0x20000:0x10000):0x200;
 // mov_write_ftyp_tag: MP4 does not repeat its isom major brand and ends with mp41.
 // MODE_MP4 lists dby1 (has_dolby: an AC-3 stream) before the other compatible brands.
 w.box('ftyp',b=>{b.fourcc(major);b.u32(minor);b.fourcc(major);if(mode==='mp4'&&streams.some(s=>s.codec==='ac3'||s.codec==='eac3'))b.fourcc('dby1');if(mode!=='mov'){if(mode!=='mp4')b.fourcc('isom');b.fourcc('iso2');if(hasH264)b.fourcc('avc1');}if(mode==='mp4')b.fourcc('mp41');});
 if(mode==='psp')profile(w,streams);
 w.u32(8);w.fourcc(mode==='mov'?'wide':'free');w.u32(0);w.fourcc('mdat');
 return w;
}
/** mov_write_uuidprof_tag; PSP requires exactly video then audio (checked by the planner). */
function profile(w:Writer,streams:readonly MovVariantStream[]){
 const video=streams[0]!,audio=streams[1]!,rate=video.averageFrameRate,frameRate=rate&&rate.den!==0n?rate.num*0x10000n/rate.den:0n;
 if(frameRate<0n||frameRate>0x7fffffffn)throw new Mp4Error('invalid-data','Frame rate '+(Number(frameRate)/0x10000).toFixed(6)+' outside supported range');
 const int32=(value:bigint)=>Number(BigInt.asIntN(32,value)),audioKbit=int32(audio.bitRate/1000n),videoKbit=int32((()=>{const a=video.bitRate/1000n,b=BigInt(800-audioKbit);return a<b?a:b;})());
 w.u32(0x94);w.fourcc('uuid');w.fourcc('PROF');w.u32(0x21d24fce);w.u32(0xbb88695c);w.u32(0xfac9c740);w.u32(0);w.u32(3);
 w.u32(0x14);w.fourcc('FPRF');w.u32(0);w.u32(0);w.u32(0);
 w.u32(0x2c);w.fourcc('APRF');w.u32(0);w.u32(2);w.fourcc('mp4a');w.u32(0x20f);w.u32(0);w.u32(audioKbit);w.u32(audioKbit);w.u32(audio.sampleRate!);w.u32(audio.channels!);
 w.u32(0x34);w.fourcc('VPRF');w.u32(0);w.u32(1);if(video.codec==='h264'){w.fourcc('avc1');w.u16(0x014d);w.u16(0x0015);}else{w.fourcc('mp4v');w.u16(0);w.u16(0x0103);}
 w.u32(0);w.u32(videoKbit);w.u32(videoKbit);w.u32(frameRate);w.u32(frameRate);w.u16(video.width);w.u16(video.height);w.u32(0x010001);
}

interface Cluster {readonly pos:bigint;readonly size:number;readonly dts:bigint;readonly cts:number;readonly key:boolean;chunkNum:number;samplesInChunk:number}
/** build_chunks: merge file-contiguous samples of one track below 1 MiB. */
function buildChunks(clusters:Cluster[]):number{
 if(!clusters.length)return 0;let chunk=clusters[0]!,chunkSize=BigInt(chunk.size),count=1;chunk.chunkNum=1;
 for(let i=1;i<clusters.length;i++){const next=clusters[i]!;if(chunk.pos+chunkSize===next.pos&&chunkSize+BigInt(next.size)<BigInt(1<<20)){chunkSize+=BigInt(next.size);chunk.samplesInChunk+=1;}else{next.chunkNum=chunk.chunkNum+1;chunk=next;chunkSize=BigInt(next.size);count++;}}
 return count;
}

/** calculate_mpeg4_bit_rates without CPB side data (none survives mov.c demuxing). */
function bitRates(clusters:readonly Cluster[],timescale:bigint,trackDuration:bigint,stream:MovVariantStream){
 let avg=0n;if(trackDuration){let size=0n;for(const c of clusters)size+=BigInt(c.size);avg=BigInt.asUintN(64,size*8n*timescale)/trackDuration;avg=BigInt.asUintN(32,avg);}
 if(!avg)avg=BigInt.asUintN(32,stream.bitRate);const max=stream.bitRate>avg?stream.bitRate:avg;return {avg,max:BigInt.asUintN(32,max),buffer:0n};
}
function esds(w:Writer,stream:MovVariantStream,trackId:number,clusters:readonly Cluster[],timescale:bigint,trackDuration:bigint){
 const rates=bitRates(clusters,timescale,trackDuration,stream),dsi=stream.extradata.length?5+stream.extradata.length:0;
 w.box('esds',b=>{b.u32(0);putDescriptor(b,3,3+5+13+dsi+5+1);b.u16(trackId);b.u8(0);putDescriptor(b,4,13+dsi);b.u8(stream.codec==='aac'?0x40:0x20);b.u8(stream.codec==='aac'?0x15:0x11);b.u24(Number(rates.buffer));b.u32(rates.max);b.u32(rates.avg);if(stream.extradata.length){putDescriptor(b,5,stream.extradata.length);b.bytes(stream.extradata);}putDescriptor(b,6,1);b.u8(2);});
}

/**
 * A moov written by the fragmenting muxer (FF_MOV_FLAG_FRAGMENT): every track gets a trak (no edts unless `edits` models use_editlist 1), the
 * clocks come from the fragment state (calc_pts_duration/track_duration of the samples written so far), and mvex follows the
 * traks. `empty` is FF_MOV_FLAG_EMPTY_MOOV (mvhd duration 0 and next_track_ID 2); `ism` is MODE_ISM (version 1 tkhd/mdhd and
 * all-ones durations for tracks without samples).
 */
export interface MovFragmentMovie {
 readonly clocks:Mp4Timing;
 readonly empty:boolean;
 readonly ism:boolean;
 readonly movieDuration:bigint;
 readonly nextTrackId:number;
 readonly tracks:readonly {readonly tkhdDuration:bigint;readonly mdhdDuration:bigint}[];
 /**
  * use_editlist 1 (delay_moov, as the dash muxer sets it): mov_write_edts_tag per track from the track's start_dts/start_cts
  * when the moov is written. The fragmented elst duration is 0; `version` follows the pre-zero calc_elst_duration and the delay.
  */
 readonly edits?:readonly ({readonly delay:bigint;readonly startCt:bigint;readonly version:number}|null)[];
}
/** Returns the full moov for the planned samples written at `origin` onwards. */
function movie(plan:readonly Mp4MuxTrack[],streams:readonly MovVariantStream[],options:MovVariantOptions,shift:bigint,fragment?:MovFragmentMovie):Uint8Array{
 const {mode,bitexact,maxMetadataBytes:limit}=options,isMov=mode==='mov';
 const clocks=fragment?fragment.clocks:planMp4Timing(plan,message=>{throw new Mp4Error('unsupported',message);}),{movieScale}=clocks;
 const movieDuration=fragment?fragment.movieDuration:clocks.movieDuration,nextTrackId=fragment?fragment.nextTrackId:clocks.maximumTrackId+1;
 // mov_write_header: mono tracks sharing language and tag with another mono track skip 'chan'.
 const languageCode=(stream:MovVariantStream)=>isMov?encodeMovLanguage(stream.language):((code:number)=>code===65535?32767:code)(encodeMp4Language(stream.language));
 const multichannelAsMono=streams.map((stream,i)=>stream.codec==='aac'&&stream.channels===1&&streams.some((other,j)=>j!==i&&other.codec==='aac'&&other.channels===1&&languageCode(other)===languageCode(stream)&&other.tag===stream.tag));
 const w=new Writer(limit);
 w.box('moov',moov=>{
  const version=movieDuration<2147483647n?0:1;
  moov.box('mvhd',b=>{b.u8(version);b.u24(0);if(version){b.u64(0n);b.u64(0n);}else{b.u32(0);b.u32(0);}b.u32(movieScale);if(version)b.u64(movieDuration);else b.u32(movieDuration);b.u32(0x10000);b.u16(0x100);b.zeros(10);matrix(b);b.zeros(24);b.u32(nextTrackId);});
  for(const[index,track]of plan.entries()){
   const timing=clocks.tracks[index];if(!timing)continue;const stream=streams[index]!,kind=kindOf(stream),video=kind==='video',subtitle=kind==='subtitle',{scale,trackId}=timing;
   const clusters:Cluster[]=track.samples.map(s=>({pos:s.position+shift,size:s.size,dts:s.dts,cts:Number(s.pts-s.dts),key:(s.flags&1)!==0,chunkNum:0,samplesInChunk:1}));
   const chunkCount=buildChunks(clusters),written=fragment?.tracks[index],trackDuration=written?written.mdhdDuration:timing.mdhdDuration,tkhdDuration=written?written.tkhdDuration:timing.tkhdDuration;
   // mov_write_tkhd_tag/mov_write_mdhd_tag: MODE_ISM always uses version 1; a track without samples writes a zero
   // (MODE_ISM: all-ones) duration.
   const ism=!!fragment?.ism,noSamples=!!fragment&&!clusters.length,allOnes=(1n<<64n)-1n;
   moov.box('trak',trak=>{
    const tv=ism||tkhdDuration>=2147483647n?1:0,tkhdValue=noSamples?(ism?allOnes:0n):tkhdDuration;
    trak.box('tkhd',b=>{b.u8(tv);b.u24(2|(timing.enabled?1:0));if(tv){b.u64(0n);b.u64(0n);}else{b.u32(0);b.u32(0);}b.u32(trackId);b.u32(0);if(tv)b.u64(tkhdValue);else b.u32(tkhdValue);b.u32(0);b.u32(0);b.u16(0);b.u16(timing.group);b.u16(kind==='audio'?0x100:0);b.u16(0);matrix(b);if(video||subtitle){b.u32(trackWidth1616(stream,mode));b.u32(stream.height>0xffff?0:BigInt(stream.height)*0x10000n);}else{b.u32(0);b.u32(0);}});
    const edit=fragment?.edits?.[index];
    if(edit){
     // mov_write_edts_tag for fragmented output: the duration is written as 0 (the rest of the content).
     const ev=edit.version,entry=(value:bigint)=>{if(ev)trak.u64(value);else trak.u32(value);};
     const elstCount=edit.delay>0n?2:1,elstSize=24+elstCount*(ev?20:12);trak.u32(elstSize);trak.fourcc('edts');trak.u32(elstSize-8);trak.fourcc('elst');trak.u8(ev);trak.u24(0);trak.u32(elstCount);
     if(edit.delay>0n){entry(edit.delay);entry(-1n);trak.u32(0x10000);}entry(0n);entry(edit.startCt);trak.u32(0x10000);
    }
    if(!fragment){
     const ev=timing.editDuration<2147483647n&&timing.delay<2147483647n?0:1,entry=(value:bigint)=>{if(ev)trak.u64(value);else trak.u32(value);};
     const elstCount=timing.delay>0n?2:1,elstSize=24+elstCount*(ev?20:12);trak.u32(elstSize);trak.fourcc('edts');trak.u32(elstSize-8);trak.fourcc('elst');trak.u8(ev);trak.u24(0);trak.u32(elstCount);
     if(timing.delay>0n){entry(timing.delay);entry(-1n);trak.u32(0x10000);}entry(timing.editDuration);entry(timing.editStart);trak.u32(0x10000);
    }
    trak.box('mdia',mdia=>{
     const mv=ism||trackDuration>=2147483647n?1:0,mdhdValue=noSamples?(ism?allOnes:0n):trackDuration;
     mdia.box('mdhd',b=>{b.u8(mv);b.u24(0);if(mv){b.u64(0n);b.u64(0n);}else{b.u32(0);b.u32(0);}b.u32(scale);if(mv)b.u64(mdhdValue);else b.u32(mdhdValue);b.u16(languageCode(stream));b.u16(0);});
     handler(mdia,isMov,video?'vide':subtitle?(stream.tag==='tx3g'?'sbtl':'text'):'soun',stream.handlerName??ascii(video?'VideoHandler':subtitle?'SubtitleHandler':'SoundHandler'),false);
     mdia.box('minf',minf=>{
      if(video)minf.box('vmhd',b=>{b.u32(1);b.u64(0n);});else if(subtitle){if(stream.tag==='text')genericMediaHeader(minf);else minf.box('nmhd',b=>b.u32(0));}else minf.box('smhd',b=>{b.u32(0);b.u16(0);b.u16(0);});
      if(isMov)handler(minf,true,'url ',ascii('DataHandler'),true);
      minf.box('dinf',b=>b.box('dref',d=>{d.u32(0);d.u32(1);d.u32(12);d.fourcc('url ');d.u32(1);}));
      minf.box('stbl',stbl=>{
       stbl.box('stsd',b=>{b.u32(0);b.u32(1);if(video)videoEntry(b,stream,mode,trackId,clusters,scale,trackDuration);else if(subtitle)subtitleEntry(b,stream,mode,clusters,scale,trackDuration);else audioEntry(b,stream,mode,trackId,clusters,scale,trackDuration,multichannelAsMono[index]!);});
       const runs=(values:readonly number[])=>{const out:{count:number;value:number}[]=[];for(const v of values){const last=out.at(-1);if(last&&last.value===v)last.count++;else out.push({count:1,value:v});}return out;};
       const durations=track.samples.map(s=>s.muxDuration??s.duration),stts=runs(durations);stbl.box('stts',b=>{b.u32(0);b.u32(stts.length);for(const r of stts){b.u32(r.count);b.u32(r.value);}});
       const keys=clusters.filter(c=>c.key).length;if(video&&keys&&keys<clusters.length)stbl.box('stss',b=>{b.u32(0);b.u32(keys);clusters.forEach((c,i)=>{if(c.key)b.u32(i+1);});});
       // mov_write_sdtp_tag when any sample is disposable: dependent NO for sync samples, reference NO for disposable ones.
       const dependencies=stream.sampleDependencies,disposable=clusters.map((_,i)=>!!dependencies&&i<dependencies.length&&((dependencies[i]!>>>2)&3)===2);
       if(video&&clusters.length&&disposable.some(Boolean))stbl.box('sdtp',b=>{b.u32(0);clusters.forEach((c,i)=>b.u8(((c.key?2:1)<<4)|((disposable[i]?2:0)<<2)));});
       if(video&&clusters.some(c=>c.cts!==0)){const ctts=runs(clusters.map(c=>c.cts));stbl.box('ctts',b=>{b.u32(0);b.u32(ctts.length);for(const r of ctts){b.u32(r.count);b.u32(r.value);}});}
       const stsc:Cluster[]=[];let previous=-1;for(const c of clusters)if(c.chunkNum&&c.samplesInChunk!==previous){stsc.push(c);previous=c.samplesInChunk;}
       stbl.box('stsc',b=>{b.u32(0);b.u32(stsc.length);for(const c of stsc){b.u32(c.chunkNum);b.u32(c.samplesInChunk);b.u32(1);}});
       const equal=clusters.every(c=>c.size===clusters[0]!.size);stbl.box('stsz',b=>{b.u32(0);if(equal&&clusters.length){b.u32(Math.max(1,clusters[0]!.size));b.u32(clusters.length);}else{b.u32(0);b.u32(clusters.length);for(const c of clusters)b.u32(c.size);}});
       const co64=clusters.length>0&&clusters.at(-1)!.pos>UINT32_MAX;stbl.box(co64?'co64':'stco',b=>{b.u32(0);b.u32(chunkCount);for(const c of clusters)if(c.chunkNum){if(co64)b.u64(c.pos);else b.u32(c.pos);}});
       if(stream.codec==='aac'&&clusters.length){stbl.u32(26);stbl.fourcc('sgpd');stbl.u32(1<<24);stbl.fourcc('roll');stbl.u32(2);stbl.u32(1);stbl.u16(0xffff);stbl.u32(28);stbl.fourcc('sbgp');stbl.u32(0);stbl.fourcc('roll');stbl.u32(1);stbl.u32(clusters.length);stbl.u32(1);}
      });
     });
    });
    if(mode==='psp'){trak.u32(0x34);trak.fourcc('uuid');trak.fourcc('USMT');trak.u32(0x21d24fce);trak.u32(0xbb88695c);trak.u32(0xfac9c740);trak.u32(0x1c);trak.fourcc('MTDT');trak.u32(0x00010012);trak.u32(0x0a);trak.u32(0x55c40000);trak.u32(1);trak.u32(0);}
    if(isMov&&video)movTapt(trak,stream);
   });
  }
  // mov_write_mvex_tag: one trex per track, after the traks.
  if(fragment)moov.box('mvex',mvex=>{for(const[index]of plan.entries()){const timing=clocks.tracks[index];if(!timing)continue;mvex.u32(0x20);mvex.fourcc('trex');mvex.u32(0);mvex.u32(timing.trackId);mvex.u32(1);mvex.u32(0);mvex.u32(0);mvex.u32(0);}});
  userData(moov,mode,bitexact);
 });
 return w.finish();
}
/** mov_write_hdlr_tag: MOV uses 'mhlr'/'dhlr' and Pascal names, the others a C string. */
function handler(w:Writer,isMov:boolean,type:string,name:Uint8Array,data:boolean){
 w.box('hdlr',b=>{b.u32(0);if(data)b.fourcc('dhlr');else if(isMov)b.fourcc('mhlr');else b.zeros(4);b.fourcc(type);b.zeros(12);if(isMov)b.u8(name.length);b.bytes(name);if(!isMov)b.u8(0);});
}
/** mov_write_gmhd_tag for a QuickTime 'text' track: gmin and the verbatim text atom. */
function genericMediaHeader(w:Writer){
 w.box('gmhd',g=>{g.u32(0x18);g.fourcc('gmin');g.u32(0);g.u16(0x40);g.u16(0x8000);g.u16(0x8000);g.u16(0x8000);g.u16(0);g.u16(0);
  g.u32(0x2c);g.fourcc('text');g.u16(1);g.u32(0);g.u32(0);g.u32(0);g.u32(1);g.u32(0);g.u32(0);g.u32(0);g.u32(0x4000);g.u16(0);});
}
/** mov_write_subtitle_tag for mov_text: the entry header, the extradata verbatim and, in MP4 mode (write_btrt), 'btrt'. */
function subtitleEntry(w:Writer,stream:MovVariantStream,mode:MovWriterMode,clusters:readonly Cluster[],scale:bigint,trackDuration:bigint){
 w.box(stream.tag,b=>{b.u32(0);b.u16(0);b.u16(1);b.bytes(stream.extradata);
  if(mode==='mp4')btrt(b,clusters,scale,trackDuration,stream);});
}
function videoEntry(w:Writer,stream:MovVariantStream,mode:MovWriterMode,trackId:number,clusters:readonly Cluster[],scale:bigint,trackDuration:bigint){
 w.box(stream.tag,b=>{
  b.u32(0);b.u16(0);b.u16(1);b.u16(0);b.u16(0);
  if(mode==='mov'){b.fourcc('FFMP');b.u32(0x200);b.u32(0x200);}else b.zeros(12);
  b.u16(stream.width);b.u16(stream.height);b.u32(0x00480000);b.u32(0x00480000);b.u32(0);b.u16(1);
  // find_compressor: MOV and MP4 (of this family) copy the "encoder" stream metadata.
  const name=new Uint8Array(32);if(mode==='mov'||mode==='mp4')name.set(stream.compressorName.subarray(0,31));const length=name.indexOf(0);b.u8(length);b.bytes(name.subarray(0,31));
  b.u16(0x18);b.u16(0xffff);
  if(stream.codec==='mpeg4')esds(b,stream,trackId,clusters,scale,trackDuration);
  // mov_write_hvcc_tag: extradata holds the record ff_isom_write_hvcc produced.
  else if(stream.codec==='hevc')b.box('hvcC',c=>c.bytes(stream.extradata));
  // mov_write_d263_tag: vendor FFMP, decoder version 0, level 10, profile 0.
  else if(stream.codec==='h263'){b.u32(0xf);b.fourcc('d263');b.fourcc('FFMP');b.u8(0);b.u8(0xa);b.u8(0);}
  else if(stream.codec==='h264'){b.box('avcC',c=>c.bytes(stream.extradata));if(mode==='ipod'){b.u32(28);b.fourcc('uuid');b.u32(0x6b6840f2);b.u32(0x5f244fc5);b.u32(0xba39a51b);b.u32(0xcf0323f3);b.u32(0);}}
  else if(stream.extradata.length)b.box('glbl',c=>c.bytes(stream.extradata));
  // mov_write_fiel_tag for every codec but H.264, MPEG-4 and DNxHD once the field order is known.
  if((stream.codec==='mjpeg'||stream.codec==='h263')&&stream.fieldOrder!==undefined&&stream.fieldOrder!==0){const fiel=[0x0000,0x0100,0x0201,0x0206,0x0209,0x020e][stream.fieldOrder];if(fiel!==undefined){b.u32(10);b.fourcc('fiel');b.u16(fiel);}}
  const sar=stream.sampleAspectRatio;if(sar&&sar.num&&sar.den){b.u32(16);b.fourcc('pasp');b.u32(sar.num);b.u32(sar.den);}
  if(mode==='mp4')btrt(b,clusters,scale,trackDuration,stream);
 });
}
function audioEntry(w:Writer,stream:MovVariantStream,mode:MovWriterMode,trackId:number,clusters:readonly Cluster[],scale:bigint,trackDuration:bigint,skipChan:boolean){
 const channels=stream.channels!,rate=stream.sampleRate!;
 if(stream.codec==='alac')return alacEntry(w,stream,mode,clusters,scale,trackDuration,skipChan);
 if(stream.codec==='ac3'||stream.codec==='eac3')return ac3Entry(w,stream,mode,clusters,scale,trackDuration,skipChan);
 if(stream.codec==='adpcm_ima_qt')return imaQtEntry(w,stream,mode,skipChan);
 // mov_write_audio_tag: AAC is audio_vbr, so MOV writes SoundDescription v1 (v2 above 16-bit rates or two channels).
 if(mode==='mov'&&(rate>65535||!channels||channels>2))throw new Mp4Error('unsupported','MOV SoundDescription version 2 is not implemented');
 w.box(stream.tag,b=>{
  b.u32(0);b.u16(0);b.u16(1);b.u16(mode==='mov'?1:0);b.u16(0);b.u32(0);
  let sampleRate=rate;b.u16(channels);b.u16(16);
  if(mode==='mov')b.u16(0xfffe);else{b.u16(0);while(sampleRate>65535)sampleRate>>>=1;}
  b.u16(0);b.u16(sampleRate);b.u16(0);
  if(mode==='mov'){b.u32(stream.frameSize!);b.u32(0);b.u32(0);b.u32(2);
   b.box('wave',v=>{v.u32(12);v.fourcc('frma');v.fourcc(stream.tag);v.u32(12);v.fourcc('mp4a');v.u32(0);esds(v,stream,trackId,clusters,scale,trackDuration);v.u32(8);v.u32(0);});
   if(!skipChan&&(channels===1||channels===2))b.box('chan',c=>{c.u32(0);c.u32(channels===1?0x640001:0x650002);c.u32(0);c.u32(0);});
  }else{esds(b,stream,trackId,clusters,scale,trackDuration);if(mode==='mp4')btrt(b,clusters,scale,trackDuration,stream);}
 });
}
/** mov_write_tkhd_tag's track_width_1616: av_rescale by the stream sample aspect ratio outside MOV mode, 0 when too large. */
function trackWidth1616(stream:MovVariantStream,mode:MovWriterMode):bigint{
 const plain=BigInt(stream.width)*0x10000n,sar=stream.streamSampleAspectRatio;
 let width=plain;
 if(mode!=='mov'&&sar&&sar.num){
  const num=BigInt(sar.num),den=BigInt(sar.den);width=den?(num*plain+den/2n)/den:0n;
  if(!width||width>UINT32_MAX)width=plain;
 }
 return width>UINT32_MAX?0n:width;
}
/**
 * mov_write_trak_tag in MODE_MOV: a video track whose AVStream.sample_aspect_ratio is set and not 1.0 gets mov_write_tapt_tag
 * (clef and prof from the codec sample aspect ratio, enof from the coded size). Only routes that model the stream ratio
 * (streamSampleAspectRatio) can reach it.
 */
function movTapt(w:Writer,stream:MovVariantStream){
 const st=stream.streamSampleAspectRatio;if(!st||!st.num||st.num/st.den===1)return;
 const sar=stream.sampleAspectRatio??{num:0,den:1};
 // av_rescale(num, width, den) (NEAR_INF, 0 for a zero denominator) truncated to int32, then "width << 16" as a 32-bit value.
 const scaled=sar.den?(BigInt(sar.num)*BigInt(stream.width)+BigInt(sar.den)/2n)/BigInt(sar.den):0n,width=Number(BigInt.asIntN(32,scaled));
 const shifted=(value:number)=>((value|0)<<16)>>>0,height=shifted(stream.height);
 w.u32(68);w.fourcc('tapt');
 for(const[name,value]of [['clef',shifted(width)],['prof',shifted(width)],['enof',shifted(stream.width)]] as const){w.u32(20);w.fourcc(name);w.u32(0);w.u32(value);w.u32(height);}
}
/** mov_write_btrt_tag (write_btrt defaults to MODE_MP4): skipped when every rate is zero. */
function btrt(w:Writer,clusters:readonly Cluster[],scale:bigint,trackDuration:bigint,stream:MovVariantStream){
 const rates=bitRates(clusters,scale,trackDuration,stream);if(rates.max||rates.avg||rates.buffer)w.box('btrt',t=>{t.u32(rates.buffer);t.u32(rates.max);t.u32(rates.avg);});
}
/**
 * mov_write_audio_tag for ALAC (audio_vbr: frame_size > 1). MOV writes SoundDescription v1 with a 'wave' atom (frma,
 * the extradata atom, a null terminator) and 'chan'; the MP4 family writes v0 with bits_per_raw_sample, the
 * extradata atom (mov_write_extradata_tag) and, in MP4 mode only, 'btrt'.
 */
function alacEntry(w:Writer,stream:MovVariantStream,mode:MovWriterMode,clusters:readonly Cluster[],scale:bigint,trackDuration:bigint,skipChan:boolean){
 const channels=stream.channels!,rate=stream.sampleRate!,isMov=mode==='mov';
 if(isMov&&(rate>65535||!channels||channels>2))throw new Mp4Error('unsupported','MOV SoundDescription version 2 (more than two channels or rates above 65535) is not implemented');
 w.box(stream.tag,b=>{
  b.u32(0);b.u16(0);b.u16(1);b.u16(isMov?1:0);b.u16(0);b.u32(0);
  let sampleRate=rate;b.u16(channels);
  if(isMov){b.u16(16);b.u16(0xfffe);}else{b.u16(stream.bitsPerRawSample!);b.u16(0);while(sampleRate>65535)sampleRate>>>=1;}
  b.u16(0);b.u16(sampleRate);b.u16(0);
  if(isMov){
   b.u32(stream.frameSize!);b.u32(0);b.u32(0);b.u32(2);
   b.box('wave',v=>{v.u32(12);v.fourcc('frma');v.fourcc(stream.tag);v.bytes(stream.extradata);v.u32(8);v.u32(0);});
   if(!skipChan&&(channels===1||channels===2))b.box('chan',c=>{c.u32(0);c.u32(channels===1?0x640001:0x650002);c.u32(0);c.u32(0);});
  }else{
   b.bytes(stream.extradata);
   if(mode==='mp4')btrt(b,clusters,scale,trackDuration,stream);
  }
 });
}
/**
 * mov_write_audio_tag for AC-3 (audio_vbr: frame_size 1536). MOV writes SoundDescription v1 with a 'wave' atom (frma,
 * dac3, a null terminator) and 'chan'; the MP4 family writes v0 (16-bit sample size) with 'dac3' and, in MP4 mode only,
 * 'btrt'. extradata holds the dac3 box.
 */
function ac3Entry(w:Writer,stream:MovVariantStream,mode:MovWriterMode,clusters:readonly Cluster[],scale:bigint,trackDuration:bigint,skipChan:boolean){
 const channels=stream.channels!,rate=stream.sampleRate!,isMov=mode==='mov';
 if(isMov&&(rate>65535||!channels||channels>2))throw new Mp4Error('unsupported','MOV SoundDescription version 2 (more than two channels) is not implemented');
 w.box(stream.tag,b=>{
  b.u32(0);b.u16(0);b.u16(1);b.u16(isMov?1:0);b.u16(0);b.u32(0);
  let sampleRate=rate;b.u16(channels);b.u16(16);
  if(isMov)b.u16(0xfffe);else{b.u16(0);while(sampleRate>65535)sampleRate>>>=1;}
  b.u16(0);b.u16(sampleRate);b.u16(0);
  if(isMov){
   b.u32(stream.frameSize!);b.u32(0);b.u32(0);b.u32(2);
   b.box('wave',v=>{v.u32(12);v.fourcc('frma');v.fourcc(stream.tag);v.bytes(stream.extradata);v.u32(8);v.u32(0);});
   if(!skipChan&&(channels===1||channels===2))b.box('chan',c=>{c.u32(0);c.u32(channels===1?0x640001:0x650002);c.u32(0);c.u32(0);});
  }else{
   b.bytes(stream.extradata);
   if(mode==='mp4')btrt(b,clusters,scale,trackDuration,stream);
  }
 });
}
/**
 * mov_write_audio_tag for adpcm_ima_qt ('ima4') in MODE_MOV: mov_init marks it audio_vbr (frame_size 64 > 1, and the
 * explicit ILBC/ADPCM_IMA_QT rule) without a sample_size, so it writes SoundDescription v1 with 16-bit samples, compression
 * ID -2, 64 samples per packet, 0 bytes per packet and per frame (sample_size / channels, sample_size), 2 bytes per sample,
 * no wave atom (no extradata) and 'chan'. Only MODE_MOV has the ima4 tag (mov_codec_ids); the other modes are refused.
 */
function imaQtEntry(w:Writer,stream:MovVariantStream,mode:MovWriterMode,skipChan:boolean){
 const channels=stream.channels!,rate=stream.sampleRate!;
 if(mode!=='mov')throw new Mp4Error('unsupported','adpcm_ima_qt is written by the mov muxer only');
 if(rate>65535||!channels||channels>2)throw new Mp4Error('unsupported','MOV SoundDescription version 2 (more than two channels or rates above 65535) is not implemented');
 w.box(stream.tag,b=>{
  b.u32(0);b.u16(0);b.u16(1);b.u16(1);b.u16(0);b.u32(0);
  b.u16(channels);b.u16(16);b.u16(0xfffe);b.u16(0);b.u16(rate);b.u16(0);
  b.u32(stream.frameSize!);b.u32(0);b.u32(0);b.u32(2);
  if(!skipChan)b.box('chan',c=>{c.u32(0);c.u32(channels===1?0x640001:0x650002);c.u32(0);c.u32(0);});
 });
}
/** mov_write_udta_tag (and PSP's title-only uuid USMT, absent without a title). */
function userData(w:Writer,mode:MovWriterMode,bitexact:boolean){
 if(mode==='mov'){if(!bitexact)w.box('udta',u=>u.box('©swr',s=>{s.u16(MOV_LIBAVFORMAT_IDENT.length);s.u16(0x55c4);s.bytes(ascii(MOV_LIBAVFORMAT_IDENT));}));return;}
 if(mode!=='ipod'&&mode!=='mp4'&&mode!=='ismv')return;
 w.box('udta',u=>u.box('meta',m=>{m.u32(0);m.u32(33);m.fourcc('hdlr');m.u32(0);m.u32(0);m.fourcc('mdir');m.fourcc('appl');m.u32(0);m.u32(0);m.u8(0);m.box('ilst',l=>{if(!bitexact)l.box('©too',t=>{t.u32(16+MOV_LIBAVFORMAT_IDENT.length);t.fourcc('data');t.u32(1);t.u32(0);t.bytes(ascii(MOV_LIBAVFORMAT_IDENT));});});}));
}

/**
 * The moov of the fragmenting muxer: `plan` holds, per track, the samples written before the moov (absolute file positions in
 * `position`, get_cluster_duration in `duration`); see MovFragmentMovie.
 */
export function buildMovFragmentMovie(plan:readonly Mp4MuxTrack[],streams:readonly MovVariantStream[],options:MovVariantOptions,fragment:MovFragmentMovie):Uint8Array{
 const {maxMetadataBytes}=options;if(!Number.isSafeInteger(maxMetadataBytes)||maxMetadataBytes<1||maxMetadataBytes>0x7fffffff)throw new Mp4Error('resource-budget','Invalid MOV metadata budget');
 if(plan.length!==streams.length||!plan.length||fragment.tracks.length!==plan.length)throw new Mp4Error('invalid-data','MOV mux stream descriptions do not match the plan');
 if(!['mov','mp4','ismv'].includes(options.mode))throw new Mp4Error('unsupported','Fragmented output is implemented for the mp4, mov and ismv muxers');
 if(options.mode!=='mov'&&streams.some(stream=>stream.codec==='mjpeg'))throw new Mp4Error('unsupported','MJPEG in the '+options.mode+' mode of the MOV-family writer is not implemented');
 return movie(plan,streams,options,0n,fragment);
}
/** Header, moov and media length for planned samples (positions relative to the MP4 plan origin 44). */
export function buildMovVariant(plan:readonly Mp4MuxTrack[],streams:readonly MovVariantStream[],options:MovVariantOptions):MovVariantLayout{
 const {maxMetadataBytes}=options;if(!Number.isSafeInteger(maxMetadataBytes)||maxMetadataBytes<1||maxMetadataBytes>0x7fffffff)throw new Mp4Error('resource-budget','Invalid MOV metadata budget');
 if(plan.length!==streams.length||!plan.length)throw new Mp4Error('invalid-data','MOV mux stream descriptions do not match the plan');
 if(!['mov','ipod','3gp','3g2','psp','mp4'].includes(options.mode))throw new Mp4Error('unsupported','Unsupported MOV-family mode');
 if(options.mode==='mp4'&&streams.some(stream=>stream.codec==='mjpeg'))throw new Mp4Error('unsupported','MJPEG in the MP4 mode of the MOV-family writer is not implemented');
 let mediaBytes=0n;for(const track of plan)for(const sample of track.samples)mediaBytes+=BigInt(sample.size);
 const head=identification(streams,options.mode,maxMetadataBytes),header=head.finish(),shift=BigInt(header.length)-PLAN_ORIGIN,view=new DataView(header.buffer);
 if(mediaBytes+8n<=UINT32_MAX)view.setUint32(header.length-8,Number(mediaBytes+8n));
 else{view.setUint32(header.length-16,1);header.set(ascii('mdat'),header.length-12);view.setBigUint64(header.length-8,mediaBytes+16n);}
 return Object.freeze({header,moov:movie(plan,streams,options,shift),mediaBytes});
}

export interface MovVariantMuxOptions extends MovVariantOptions {readonly maxPacketBytes:number;readonly maxWriteBytes:number;readonly signal?:AbortSignal}
/** Writes header, planned packets in plan order and the trailing moov; owns the output transaction. */
export async function muxMovVariant(output:WriteHandle,plan:readonly Mp4MuxTrack[],streams:readonly MovVariantStream[],packets:AsyncIterable<MediaPacket>,options:MovVariantMuxOptions):Promise<void>{
 try{
  const signal=options.signal;signal?.throwIfAborted();for(const key of ['maxPacketBytes','maxWriteBytes'] as const)if(!Number.isSafeInteger(options[key])||options[key]<1||options[key]>0x7fffffff)throw new Mp4Error('resource-budget','Invalid MOV mux '+key);
  const ordered=plan.flatMap((track,streamIndex)=>track.samples.map(sample=>({sample,streamIndex}))).sort((a,b)=>a.sample.position<b.sample.position?-1:a.sample.position>b.sample.position?1:0);let position=PLAN_ORIGIN;for(const {sample}of ordered){if(sample.position!==position)throw new Mp4Error('invalid-data','MOV mux layout has gaps or overlap');if(sample.size>options.maxPacketBytes)throw new Mp4Error('resource-budget','MOV mux packet budget');position+=BigInt(sample.size);}
  const layout=buildMovVariant(plan,streams,options);
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=options.maxWriteBytes){signal?.throwIfAborted();await output.write(data.subarray(at,at+options.maxWriteBytes));signal?.throwIfAborted();}};
  await write(layout.header);let index=0;
  for await(const packet of packets){signal?.throwIfAborted();const expected=ordered[index++];if(!expected||packet.streamIndex!==expected.streamIndex||packet.data.length!==expected.sample.size)throw new Mp4Error('invalid-data','MOV mux packet does not match sample plan');await write(packet.data);}
  if(index!==ordered.length)throw new Mp4Error('invalid-data','Missing MOV mux packets');await write(layout.moov);signal?.throwIfAborted();await output.commit();
 }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'MOV mux failed and output abort failed');}throw error;}
}
