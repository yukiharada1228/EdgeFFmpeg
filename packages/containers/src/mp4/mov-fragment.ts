// SPDX-License-Identifier: LGPL-2.1-or-later
// Fragmented MOV/MP4/ISMV output. The fragment state machine is a literal port of the pinned
// libavformat/movenc.c (mov_init flag handling, mov_write_ftyp_tag brands, mov_write_single_packet,
// ff_mov_write_packet, check_pkt, get_cluster_duration, mov_flush_fragment, mov_finish_fragment,
// mov_write_moof_tag, mov_write_mfhd/traf/tfhd/tfdt/trun/tfxd_tag, mov_add_tfra_entries,
// mov_write_mfra_tag/mov_write_tfra_tag, mov_write_trailer) driven by libavformat/mux.c
// (ff_interleave_add_packet, ff_interleave_packet_per_dts, ff_interleaved_peek,
// handle_avoid_negative_ts); see NOTICE-MOVENC.
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {Mp4Error} from './boxes.js';
import {buildMovFragmentMovie} from './mov-variant.js';
import type {MovVariantStream,MovWriterMode} from './mov-variant.js';
import {planMp4Timing} from './mux-metadata.js';
import type {Mp4MuxTrack,Mp4MuxSample,Mp4Timing} from './mux-metadata.js';

/** movenc.h FF_MOV_FLAG_* bits of the movflags option. */
export const MOV_FLAGS=Object.freeze({
 rtphint:1<<0,fragment:1<<1,empty_moov:1<<2,frag_keyframe:1<<3,separate_moof:1<<4,frag_custom:1<<5,isml:1<<6,faststart:1<<7,
 omit_tfhd_offset:1<<8,disable_chpl:1<<9,default_base_moof:1<<10,dash:1<<11,frag_discont:1<<12,delay_moov:1<<13,global_sidx:1<<14,
 write_colr:1<<15,write_gama:1<<16,use_metadata_tags:1<<17,skip_trailer:1<<18,negative_cts_offsets:1<<19,frag_every_frame:1<<20,
 skip_sidx:1<<21,cmaf:1<<22,prefer_icc:1<<23,hybrid_fragmented:1<<24,
});
/** The named constants of the movflags unit (the option table of movenc.c; "fragment" is internal and has no name). */
export const MOV_FLAG_NAMES:Readonly<Record<string,number>>=Object.freeze({
 cmaf:MOV_FLAGS.cmaf,dash:MOV_FLAGS.dash,default_base_moof:MOV_FLAGS.default_base_moof,delay_moov:MOV_FLAGS.delay_moov,
 disable_chpl:MOV_FLAGS.disable_chpl,empty_moov:MOV_FLAGS.empty_moov,faststart:MOV_FLAGS.faststart,frag_custom:MOV_FLAGS.frag_custom,
 frag_discont:MOV_FLAGS.frag_discont,frag_every_frame:MOV_FLAGS.frag_every_frame,frag_keyframe:MOV_FLAGS.frag_keyframe,
 global_sidx:MOV_FLAGS.global_sidx,isml:MOV_FLAGS.isml,negative_cts_offsets:MOV_FLAGS.negative_cts_offsets,
 omit_tfhd_offset:MOV_FLAGS.omit_tfhd_offset,prefer_icc:MOV_FLAGS.prefer_icc,rtphint:MOV_FLAGS.rtphint,separate_moof:MOV_FLAGS.separate_moof,
 skip_sidx:MOV_FLAGS.skip_sidx,skip_trailer:MOV_FLAGS.skip_trailer,use_metadata_tags:MOV_FLAGS.use_metadata_tags,write_colr:MOV_FLAGS.write_colr,
 write_gama:MOV_FLAGS.write_gama,hybrid_fragmented:MOV_FLAGS.hybrid_fragmented,
});
export type MovFragmentMode=Extract<MovWriterMode,'mp4'|'mov'|'ismv'>;
/** The fragmentation options of the mov/mp4/ismv muxers (AVOption values after parsing). */
export interface MovFragmentSettings {
 readonly movflags:number;
 /** frag_duration (microseconds), frag_size (bytes), min_frag_duration (microseconds), fragment_index. */
 readonly fragDuration:number;
 readonly fragSize:number;
 readonly minFragDuration:number;
 readonly fragmentIndex:number;
}
/**
 * mov_init's implicit flags (delay_moov implies empty_moov, any fragmentation method sets FRAGMENT, ISM sets
 * empty_moov+separate_moof+negative_cts_offsets, default_base_moof clears omit_tfhd_offset) and mov_write_header's
 * default frag_keyframe. Returns 0 when the output is not fragmented.
 */
export function resolveMovFragmentFlags(mode:MovFragmentMode,settings:MovFragmentSettings):number{
 let flags=settings.movflags|0;
 if(flags&MOV_FLAGS.delay_moov)flags|=MOV_FLAGS.empty_moov;
 if(settings.fragDuration||settings.fragSize||flags&(MOV_FLAGS.empty_moov|MOV_FLAGS.frag_keyframe|MOV_FLAGS.frag_custom|MOV_FLAGS.frag_every_frame))flags|=MOV_FLAGS.fragment;
 if(flags&MOV_FLAGS.hybrid_fragmented)flags|=MOV_FLAGS.fragment;
 if(mode==='ismv')flags|=MOV_FLAGS.empty_moov|MOV_FLAGS.separate_moof|MOV_FLAGS.fragment|MOV_FLAGS.negative_cts_offsets;
 if(flags&MOV_FLAGS.dash)flags|=MOV_FLAGS.fragment|MOV_FLAGS.empty_moov|MOV_FLAGS.default_base_moof;
 if(flags&MOV_FLAGS.cmaf)flags|=MOV_FLAGS.fragment|MOV_FLAGS.empty_moov|MOV_FLAGS.default_base_moof|MOV_FLAGS.negative_cts_offsets;
 if(flags&MOV_FLAGS.omit_tfhd_offset&&flags&MOV_FLAGS.default_base_moof)flags&=~MOV_FLAGS.omit_tfhd_offset;
 if(!(flags&MOV_FLAGS.fragment))return 0;
 if(!(flags&(MOV_FLAGS.frag_keyframe|MOV_FLAGS.frag_custom|MOV_FLAGS.frag_every_frame))&&!settings.fragDuration&&!settings.fragSize)flags|=MOV_FLAGS.frag_keyframe;
 return flags;
}

/** One stream-copy packet reference: stream index and the sample index within the plan track. */
export interface MovFragmentPacketRef {readonly stream:number;readonly sample:number}
/** Output pieces in file order: literal box bytes or a packet payload. */
export type MovFragmentPiece=Uint8Array|MovFragmentPacketRef;
export interface MovFragmentOptions {readonly mode:MovFragmentMode;readonly bitexact:boolean;readonly maxMetadataBytes:number;readonly settings:MovFragmentSettings}
export interface MovFragmentLayout {readonly pieces:readonly MovFragmentPiece[];readonly size:bigint;readonly flags:number;readonly fragments:number}

const INT64_MIN=-(1n<<63n),INT_MAX=2147483647n,UINT32_MAX=0xffffffffn,AV_TIME_BASE=1000000n,MAX_INTERLEAVE_DELTA=10000000n;
const TFHD={baseDataOffset:0x01,stsdId:0x02,defaultDuration:0x08,defaultSize:0x10,defaultFlags:0x20,durationIsEmpty:0x010000,defaultBaseIsMoof:0x020000};
const TRUN={dataOffset:0x01,firstSampleFlags:0x04,sampleDuration:0x100,sampleSize:0x200,sampleFlags:0x400,sampleCts:0x800};
const SAMPLE={dependsNo:0x02000000,dependsYes:0x01000000,isNonSync:0x00010000};
const fail=(message:string):never=>{throw new Mp4Error('unsupported',message);};

/** av_rescale_rnd on exact integers (NEAR_INF rounds half away from zero, UP toward +inf). */
function rescale(value:bigint,numerator:bigint,denominator:bigint,mode:'near'|'up'='near'):bigint{
 const n=value*numerator,q=n/denominator,r=n%denominator;if(r===0n)return q;
 if(mode==='up')return n<0n?q:q+1n;
 return 2n*(r<0n?-r:r)>=denominator?(n<0n?q-1n:q+1n):q;
}
/** av_compare_ts with exact rational arithmetic (the pinned rounding branches compare exactly). */
const compareTs=(a:bigint,aDen:bigint,b:bigint,bDen:bigint)=>{const left=a*bDen,right=b*aDen;return left<right?-1:left>right?1:0;};

class Bytes {
 private parts:number[]=[];
 u8(v:number){this.parts.push(v&255);}
 u16(v:number){this.u8(v>>>8);this.u8(v);}
 u24(v:number){this.u8(v>>>16);this.u8(v>>>8);this.u8(v);}
 u32(v:number|bigint){const n=BigInt.asUintN(32,BigInt(v));this.u8(Number(n>>24n));this.u8(Number((n>>16n)&255n));this.u8(Number((n>>8n)&255n));this.u8(Number(n&255n));}
 u64(v:bigint){const n=BigInt.asUintN(64,v);this.u32(n>>32n);this.u32(n&UINT32_MAX);}
 fourcc(v:string){for(const c of v)this.u8(c.charCodeAt(0));}
 bytes(data:readonly number[]|Uint8Array){for(const b of data)this.u8(b);}
 get length(){return this.parts.length;}
 /** update_size: patches the 32-bit size at `at` with the bytes written since. */
 patch(at:number){const size=this.parts.length-at;this.parts[at]=(size>>>24)&255;this.parts[at+1]=(size>>>16)&255;this.parts[at+2]=(size>>>8)&255;this.parts[at+3]=size&255;}
 finish(){return Uint8Array.from(this.parts);}
}

interface Packet {readonly stream:number;readonly sample:number;readonly dts:bigint;readonly pts:bigint;readonly duration:bigint;readonly size:number;readonly key:boolean;readonly discard:boolean;readonly discardPadding:bigint|null}
interface Cluster {pos:bigint;readonly size:number;dts:bigint;readonly cts:bigint;readonly sync:boolean;readonly ref:MovFragmentPacketRef}
interface FragInfo {readonly offset:bigint;readonly time:bigint}
interface Track {
 readonly index:number;readonly video:boolean;readonly den:bigint;readonly frameSize:number;readonly sampleRate:number;
 clusters:Cluster[];startDts:bigint|null;trackDuration:bigint;endPts:bigint|null;startCts:bigint|null;dtsShift:bigint|null;endReliable:boolean;
 ctts:boolean;dataOffset:bigint;buffer:MovFragmentPacketRef[];bufferSize:bigint;fragInfo:FragInfo[];
 defaultDuration:bigint;defaultSize:number;defaultSampleFlags:number;
}

/**
 * Simulates mux.c's interleaver and movenc.c's fragmenting muxer over the copy plan (no payloads) and returns the
 * output layout. `demuxOrder` lists the plan packets in the order the demuxer delivers them (mov_find_next_sample),
 * which decides what ff_interleaved_peek sees when a fragment is cut.
 */
export function planMovFragments(plan:readonly Mp4MuxTrack[],demuxOrder:readonly MovFragmentPacketRef[],streams:readonly MovVariantStream[],options:MovFragmentOptions):MovFragmentLayout{
 const {mode,settings}=options,flags=resolveMovFragmentFlags(mode,settings);
 if(!flags)fail('Fragmented MOV output requires a fragmentation flag');
 if(plan.length!==streams.length||!plan.length)throw new Mp4Error('invalid-data','MOV fragment stream descriptions do not match the plan');
 const unported=flags&(MOV_FLAGS.dash|MOV_FLAGS.cmaf|MOV_FLAGS.global_sidx|MOV_FLAGS.frag_custom|MOV_FLAGS.frag_discont|MOV_FLAGS.delay_moov|MOV_FLAGS.hybrid_fragmented|MOV_FLAGS.isml|MOV_FLAGS.rtphint|MOV_FLAGS.write_colr|MOV_FLAGS.write_gama|MOV_FLAGS.use_metadata_tags|MOV_FLAGS.prefer_icc|MOV_FLAGS.skip_sidx|MOV_FLAGS.disable_chpl);
 if(unported)fail('movflags '+Object.entries(MOV_FLAG_NAMES).filter(([,bit])=>unported&bit).map(([name])=>name).join('+')+' is not implemented for fragmented output');
 if(flags&MOV_FLAGS.negative_cts_offsets&&mode!=='ismv')fail('movflags negative_cts_offsets is implemented only as the ismv default');
 for(const track of plan)if(!track.samples.length)fail('Fragmented output of a stream without packets is not implemented');
 for(const stream of streams)if(stream.codec==='mov_text')fail('Fragmented output of mov_text subtitles is not implemented');
 const isMs=mode==='ismv',emptyMoov=!!(flags&MOV_FLAGS.empty_moov),separateMoof=!!(flags&MOV_FLAGS.separate_moof),negativeCts=!!(flags&MOV_FLAGS.negative_cts_offsets);
 // mov_init: use_editlist 0 (fragmenting without delay_moov), so avoid_negative_ts becomes MAKE_ZERO unless negative CTS offsets are allowed
 // (ismv keeps AVFMT_TS_NEGATIVE's "disabled").
 const makeZero=!negativeCts;
 const clocks:Mp4Timing=planMp4Timing(plan,fail);
 const trackIds=plan.map((_,i)=>{const timing=clocks.tracks[i];if(!timing)return fail('Fragmented output of a stream without packets is not implemented');return timing.trackId;});
 const maxFragmentDuration=BigInt(settings.fragDuration),minFragmentDuration=BigInt(settings.minFragDuration),maxFragmentSize=BigInt(settings.fragSize);
 const tracks:Track[]=plan.map((track,index)=>{const stream=streams[index]!;if(track.info.timeBase.num!==1n)fail('Fragmented output requires integer track clocks');return {index,video:track.info.type==='video',den:track.info.timeBase.den,frameSize:stream.frameSize??0,sampleRate:stream.sampleRate??0,clusters:[],startDts:null,trackDuration:0n,endPts:null,startCts:null,dtsShift:null,endReliable:false,ctts:false,dataOffset:0n,buffer:[],bufferSize:0n,fragInfo:[],defaultDuration:0n,defaultSize:0,defaultSampleFlags:0};});
 const pieces:MovFragmentPiece[]=[];let filePos=0n,fragments=settings.fragmentIndex,moovWritten=false,mdatSize=0n,firstTrun=false;
 let preMoov:MovFragmentPacketRef[]|null=null,preMoovSize=0n;
 const emit=(piece:Uint8Array)=>{pieces.push(piece);filePos+=BigInt(piece.length);};
 const emitRefs=(refs:readonly MovFragmentPacketRef[])=>{for(const ref of refs){pieces.push(ref);filePos+=BigInt(plan[ref.stream]!.samples[ref.sample]!.size);}};
 const movieOptions={mode,bitexact:options.bitexact,maxMetadataBytes:options.maxMetadataBytes};

 // get_cluster_duration
 const clusterDuration=(track:Track,i:number):bigint=>{
  if(i>=track.clusters.length)return 0n;
  const next=i+1===track.clusters.length?track.trackDuration+(track.startDts??INT64_MIN):track.clusters[i+1]!.dts,duration=next-track.clusters[i]!.dts;
  if(duration<0n||duration>INT_MAX)fail('Fragment sample duration outside the movenc.c range');
  return duration;
 };
 const sampleFlags=(cluster:Cluster)=>cluster.sync?SAMPLE.dependsNo:(SAMPLE.dependsYes|SAMPLE.isNonSync);

 // mov_write_moov_tag with the samples written so far (EMPTY_MOOV: none).
 const moov=():Uint8Array=>{
  const synthetic:Mp4MuxTrack[]=tracks.map(track=>({info:plan[track.index]!.info,samples:emptyMoov?[]:track.clusters.map((c,i):Mp4MuxSample=>({size:c.size,position:c.pos+track.dataOffset,dts:c.dts,pts:c.dts+c.cts,duration:Number(clusterDuration(track,i)),flags:c.sync?1:0}))}));
  let movieDuration=0n,maxTrackId=1;
  const durations=tracks.map(track=>{
   // calc_pts_duration (use_editlist 0) rescaled with AV_ROUND_UP; calc_samples_pts_duration is track_duration.
   const span=track.endPts!==null&&track.startDts!==null&&track.startCts!==null?track.endPts-(track.startDts+track.startCts):track.trackDuration;
   const tkhdDuration=rescale(span,clocks.movieScale,track.den,'up');
   if(track.clusters.length){if(tkhdDuration>movieDuration)movieDuration=tkhdDuration;maxTrackId=Math.max(maxTrackId,trackIds[track.index]!);}
   return {tkhdDuration,mdhdDuration:track.trackDuration};
  });
  if(emptyMoov){movieDuration=0n;maxTrackId=1;}
  return buildMovFragmentMovie(synthetic,streams,movieOptions,{clocks,empty:emptyMoov,ism:isMs,movieDuration,nextTrackId:maxTrackId+1,tracks:durations});
 };

 // mov_write_traf_tag and children; `moofOffset` is the moof position, `moofSize` 0 in the sizing pass.
 const traf=(w:Bytes,track:Track,moofOffset:bigint,moofSize:bigint)=>{
  const at=w.length;w.u32(0);w.fourcc('traf');
  // mov_write_tfhd_tag
  const tfhdAt=w.length,entries=track.clusters.length;
  let tf=TFHD.defaultSize|TFHD.defaultDuration|TFHD.baseDataOffset;
  tf|=entries?TFHD.defaultFlags:TFHD.durationIsEmpty;
  if(flags&MOV_FLAGS.omit_tfhd_offset)tf&=~TFHD.baseDataOffset;
  if(flags&MOV_FLAGS.default_base_moof){tf&=~TFHD.baseDataOffset;tf|=TFHD.defaultBaseIsMoof;}
  if(isMs)tf&=~(TFHD.defaultSize|TFHD.defaultDuration|TFHD.baseDataOffset|TFHD.stsdId);
  w.u32(0);w.fourcc('tfhd');w.u8(0);w.u24(tf);w.u32(trackIds[track.index]!);
  if(tf&TFHD.baseDataOffset)w.u64(moofOffset);
  if(tf&TFHD.defaultDuration){track.defaultDuration=clusterDuration(track,0);w.u32(track.defaultDuration);}
  if(tf&TFHD.defaultSize){track.defaultSize=entries?track.clusters[0]!.size:1;w.u32(track.defaultSize);}else track.defaultSize=-1;
  if(tf&TFHD.defaultFlags){track.defaultSampleFlags=entries>1?sampleFlags(track.clusters[1]!):track.video?(SAMPLE.dependsYes|SAMPLE.isNonSync):SAMPLE.dependsNo;w.u32(track.defaultSampleFlags);}
  w.patch(tfhdAt);
  // mov_write_tfdt_tag (not in ISM mode)
  if(!isMs){w.u32(20);w.fourcc('tfdt');w.u8(1);w.u24(0);w.u64(track.clusters[0]!.dts-(track.startDts??0n));}
  const trun=(first:number,end:number)=>{
   let tr=TRUN.dataOffset;
   for(let i=first;i<end;i++){
    if(clusterDuration(track,i)!==track.defaultDuration)tr|=TRUN.sampleDuration;
    if(track.clusters[i]!.size!==track.defaultSize)tr|=TRUN.sampleSize;
    if(i>first&&sampleFlags(track.clusters[i]!)!==track.defaultSampleFlags)tr|=TRUN.sampleFlags;
   }
   if(!(tr&TRUN.sampleFlags)&&entries>first&&sampleFlags(track.clusters[first]!)!==track.defaultSampleFlags)tr|=TRUN.firstSampleFlags;
   if(track.ctts)tr|=TRUN.sampleCts;
   const trunAt=w.length;w.u32(0);w.fourcc('trun');w.u8(negativeCts?1:0);w.u24(tr);w.u32(end-first);
   if(flags&MOV_FLAGS.omit_tfhd_offset&&!(flags&MOV_FLAGS.default_base_moof)&&!firstTrun)w.u32(0);
   else w.u32(moofSize+8n+track.dataOffset+track.clusters[first]!.pos);
   if(tr&TRUN.firstSampleFlags)w.u32(sampleFlags(track.clusters[first]!));
   for(let i=first;i<end;i++){
    if(tr&TRUN.sampleDuration)w.u32(clusterDuration(track,i));
    if(tr&TRUN.sampleSize)w.u32(track.clusters[i]!.size);
    if(tr&TRUN.sampleFlags)w.u32(sampleFlags(track.clusters[i]!));
    if(tr&TRUN.sampleCts)w.u32(track.clusters[i]!.cts);
   }
   firstTrun=false;w.patch(trunAt);
  };
  let start=0;
  for(let i=1;i<entries;i++){const previous=track.clusters[i-1]!;if(track.clusters[i]!.pos!==previous.pos+BigInt(previous.size)){trun(start,i);start=i;}}
  trun(start,entries);
  if(isMs){
   // mov_write_tfxd_tag
   const first=track.clusters[0]!,time=first.dts+first.cts;
   w.u32(44);w.fourcc('uuid');w.bytes([0x6d,0x1d,0x9b,0x05,0x42,0xd5,0x44,0xe6,0x80,0xe2,0x14,0x1d,0xaf,0xf7,0x57,0xb2]);w.u8(1);w.u24(0);w.u64(time);w.u64((track.endPts??0n)-time);
  }
  w.patch(at);
 };
 // mov_write_moof_tag_internal
 const moofInternal=(only:number,moofOffset:bigint,moofSize:bigint):Uint8Array=>{
  const w=new Bytes();w.u32(0);w.fourcc('moof');firstTrun=true;
  w.u32(16);w.fourcc('mfhd');w.u32(0);w.u32(fragments);
  for(const track of tracks){if(only>=0&&track.index!==only)continue;if(!track.clusters.length)continue;traf(w,track,moofOffset,moofSize);}
  w.patch(0);return w.finish();
 };
 // mov_write_moof_tag: sizing pass, tfra entries at the moof position, then the moof.
 const writeMoof=(only:number)=>{
  const moofSize=BigInt(moofInternal(only,0n,0n).length);
  if(!(flags&MOV_FLAGS.skip_trailer))for(const track of tracks){
   if(only>=0&&track.index!==only||!track.clusters.length)continue;
   const first=track.clusters[0]!;let time=first.dts+first.cts;if(time<0n)time=0n;
   track.fragInfo.push({offset:filePos,time});
  }
  emit(moofInternal(only,filePos,moofSize));
 };
 // mov_finish_fragment (no hybrid_fragmented)
 const finishFragment=(track:Track)=>{track.clusters=[];track.endReliable=false;};

 // ff_interleave_add_packet / ff_interleave_packet_per_dts state.
 const queue:Packet[]=[],lastIn:(Packet|null)[]=plan.map(()=>null);
 const muxOffsets=plan.map(()=>0n);let offsetKnown=!makeZero;
 const peek=(stream:number)=>queue.find(p=>p.stream===stream);

 // mov_flush_fragment
 const flush=(force:boolean)=>{
  for(const track of tracks){
   if(track.endReliable)continue;
   const next=peek(track.index);if(!next)continue;
   const offset=muxOffsets[track.index]!;let dts=next.dts+offset;const pts=next.pts+offset;
   if(track.dtsShift!==null)dts+=track.dtsShift;
   track.trackDuration=BigInt.asIntN(64,dts-(track.startDts??INT64_MIN));track.endPts=pts;
  }
  for(const track of tracks){
   const entries=track.clusters.length;if(entries<=1)continue;
   if(clusterDuration(track,entries-1)!==0n)continue;
   const guess=clusterDuration(track,entries-2);track.trackDuration+=guess;if(track.endPts!==null)track.endPts+=guess;
  }
  if(!moovWritten){
   if(tracks.some(track=>!track.clusters.length)&&!force)return;
   const moovSize=BigInt(moov().length);
   for(const track of tracks)track.dataOffset=filePos+moovSize+8n;
   emit(moov());
   if(preMoov){
    if(preMoovSize+8n>UINT32_MAX)fail('A first fragment above 4 GiB is not implemented');
    const header=new Bytes();header.u32(preMoovSize+8n);header.fourcc('mdat');emit(header.finish());emitRefs(preMoov);preMoov=[];preMoovSize=0n;
   }
   moovWritten=true;mdatSize=0n;
   for(const track of tracks)finishFragment(track);
   return;
  }
  let total=0n,firstTrack=-1;
  for(const track of tracks){
   track.dataOffset=separateMoof?0n:total;
   if(!track.clusters.length)continue;
   total+=track.bufferSize;
   if(firstTrack<0)firstTrack=track.index;
  }
  if(!total)return;
  for(const track of tracks.slice(firstTrack)){
   if(!track.clusters.length)continue;
   let writeMoofHere=true,only=-1,size=total;
   if(separateMoof){size=track.bufferSize;only=track.index;}else writeMoofHere=track.index===firstTrack;
   if(writeMoofHere){
    if(size+8n>UINT32_MAX)fail('A fragment above 4 GiB is not implemented');
    writeMoof(only);fragments++;
    const header=new Bytes();header.u32(size+8n);header.fourcc('mdat');emit(header.finish());
   }
   finishFragment(track);
   emitRefs(track.buffer);track.buffer=[];track.bufferSize=0n;
  }
  mdatSize=0n;
 };

 // check_pkt
 const checkPacket=(track:Track,packet:{dts:bigint;pts:bigint|null;duration:bigint})=>{
  let ref:bigint;
  if(track.clusters.length)ref=track.clusters[track.clusters.length-1]!.dts;
  else if(track.startDts!==null)ref=track.startDts+track.trackDuration;
  else ref=packet.dts;
  if(track.dtsShift!==null)ref-=track.dtsShift;
  const duration=BigInt.asUintN(64,packet.dts-ref);
  if(packet.dts<ref||duration>=INT_MAX){packet.dts=ref+1n;packet.pts=null;}
  if(packet.duration<0n||packet.duration>INT_MAX)fail('Application provided packet duration outside 0..INT_MAX');
 };

 // mov_write_single_packet + ff_mov_write_packet
 const writePacket=(source:Packet)=>{
  const track=tracks[source.stream]!,packet={dts:source.dts,pts:source.pts as bigint|null,duration:source.duration};
  checkPacket(track,packet);
  if(negativeCts){if(track.dtsShift===null)track.dtsShift=(packet.pts??packet.dts)-packet.dts;packet.dts+=track.dtsShift;}
  if(!source.size)return;
  const entries=track.clusters.length;
  let fragDuration=0n;
  if(entries)fragDuration=rescale(packet.dts-track.clusters[0]!.dts,AV_TIME_BASE,track.den);
  if(maxFragmentDuration&&fragDuration>=maxFragmentDuration||maxFragmentSize&&mdatSize+BigInt(source.size)>=maxFragmentSize||flags&MOV_FLAGS.frag_keyframe&&track.video&&entries&&source.key||flags&MOV_FLAGS.frag_every_frame){
   if(fragDuration>=minFragmentDuration){
    if(entries){track.trackDuration=packet.dts-(track.startDts??INT64_MIN);track.endPts=packet.pts??packet.dts;track.endReliable=true;}
    flush(false);
   }
  }
  // ff_mov_write_packet
  checkPacket(track,packet);
  if(packet.pts!==null&&BigInt.asIntN(32,BigInt.asUintN(64,packet.dts-packet.pts))!==BigInt.asIntN(64,packet.dts-packet.pts))fail('pts/dts pair unsupported');
  const ref={stream:source.stream,sample:source.sample},size=BigInt(source.size);let pos:bigint;
  if(moovWritten||emptyMoov){pos=track.bufferSize;track.buffer.push(ref);track.bufferSize+=size;}
  else{preMoov??=[];pos=preMoovSize;preMoov.push(ref);preMoovSize+=size;}
  let clusterDts=packet.dts;
  if(!track.clusters.length&&track.startDts!==null){
   clusterDts=track.startDts+track.trackDuration;
   if(isMs&&track.endPts!==null)packet.pts=packet.dts+track.endPts-clusterDts;
  }
  if(!track.clusters.length&&track.startDts===null&&makeZero){clusterDts=0n;track.startDts=0n;}
  if(track.startDts===null)track.startDts=packet.dts;
  let duration=packet.duration;
  if(source.discardPadding!==null&&track.frameSize){
   const rate=BigInt(track.sampleRate),frame=rescale(BigInt(track.frameSize),track.den,rate);
   duration=(frame>duration?frame:duration)-rescale(source.discardPadding,track.den,rate);
   if(duration<0n)throw new Mp4Error('invalid-data','Negative MOV fragment packet duration');
  }
  track.trackDuration=packet.dts-track.startDts+packet.duration;
  if(packet.pts===null)packet.pts=packet.dts;
  if(packet.dts!==packet.pts)track.ctts=true;
  const cts=packet.pts-packet.dts;
  if(track.startCts===null||packet.dts<=0n&&track.startCts>cts)track.startCts=cts;
  const end=clusterDts+cts+duration;
  track.endPts=track.endPts===null?end:(track.endPts>end?track.endPts:end);
  track.clusters.push({pos,size:source.size,dts:clusterDts,cts,sync:source.key,ref});
  mdatSize+=size;
 };

 // write_packet: avoid_negative_ts MAKE_ZERO determines the shift from the first packet and the queue.
 const muxerWrite=(packet:Packet)=>{
  if(!offsetKnown){
   let ts=packet.dts,den=tracks[packet.stream]!.den;
   for(const queued of queue){const qDen=tracks[queued.stream]!.den;if(compareTs(queued.dts,qDen,ts,den)<0){ts=queued.dts;den=qDen;}}
   if(ts!==0n)for(const track of tracks)muxOffsets[track.index]=rescale(-ts,track.den,den,'up');
   offsetKnown=true;
  }
  const offset=muxOffsets[packet.stream]!;
  writePacket(offset?{...packet,dts:packet.dts+offset,pts:packet.pts+offset}:packet);
 };
 // interleave_compare_dts(next, pkt): true when pkt goes before next.
 const before=(next:Packet,packet:Packet)=>{const comp=compareTs(next.dts,tracks[next.stream]!.den,packet.dts,tracks[packet.stream]!.den);return comp===0?packet.stream<next.stream:comp>0;};
 const addPacket=(packet:Packet)=>{
  const last=lastIn[packet.stream];let index=last?queue.indexOf(last)+1:0;
  if(index<queue.length){
   if(before(queue[queue.length-1]!,packet)){while(index<queue.length&&!before(queue[index]!,packet))index++;}
   else index=queue.length;
  }
  queue.splice(index,0,packet);lastIn[packet.stream]=packet;
 };
 const interleave=(flushAll:boolean)=>{
  for(;;){
   const present=new Set(queue.map(p=>p.stream));
   let force=flushAll||present.size===tracks.length;
   if(!force&&queue.length){
    const top=queue[0]!,topDts=rescale(top.dts,AV_TIME_BASE,tracks[top.stream]!.den);let delta:bigint|null=null;
    for(const track of tracks){const last=lastIn[track.index];if(!last)continue;const value=rescale(last.dts,AV_TIME_BASE,track.den)-topDts;if(delta===null||value>delta)delta=value;}
    if(delta!==null&&delta>MAX_INTERLEAVE_DELTA)force=true;
   }
   if(!present.size||!force)return;
   const packet=queue.shift()!;if(lastIn[packet.stream]===packet)lastIn[packet.stream]=null;
   muxerWrite(packet);
  }
 };

 // mov_write_header
 const identification=ftyp(mode,flags,streams);emit(identification);
 if(emptyMoov){emit(moov());moovWritten=true;}
 // Packets in demux order through av_interleaved_write_frame, then av_write_trailer's interleaver flush.
 const seen=plan.map(()=>0);
 for(const ref of demuxOrder){
  const track=plan[ref.stream],sample=track?.samples[ref.sample];
  if(!track||!sample||ref.sample!==seen[ref.stream])throw new Mp4Error('invalid-data','MOV fragment demux order does not match the plan');
  seen[ref.stream]=ref.sample+1;
  addPacket(packetOf(ref,sample));
  interleave(false);
 }
 if(seen.some((count,i)=>count!==plan[i]!.samples.length))throw new Mp4Error('invalid-data','MOV fragment demux order is incomplete');
 interleave(true);
 // mov_write_trailer: final flush, then mfra (data_offset 0).
 flush(true);
 for(const track of tracks)track.dataOffset=0n;
 if(!(flags&MOV_FLAGS.skip_trailer)){
  const w=new Bytes();w.u32(0);w.fourcc('mfra');
  for(const track of tracks){
   if(!track.fragInfo.length)continue;
   const at=w.length;w.u32(0);w.fourcc('tfra');w.u8(1);w.u24(0);w.u32(trackIds[track.index]!);w.u32(0);w.u32(track.fragInfo.length);
   for(const info of track.fragInfo){w.u64(info.time);w.u64(info.offset+track.dataOffset);w.u8(1);w.u8(1);w.u8(1);}
   w.patch(at);
  }
  w.u32(16);w.fourcc('mfro');w.u32(0);w.u32(w.length+4);
  w.patch(0);emit(w.finish());
 }
 return Object.freeze({pieces:Object.freeze(pieces),size:filePos,flags,fragments:fragments-settings.fragmentIndex});

 function packetOf(ref:MovFragmentPacketRef,sample:Mp4MuxSample):Packet{
  const skip=sample.sourceSkipSamples;
  return {stream:ref.stream,sample:ref.sample,dts:sample.dts,pts:sample.pts,duration:BigInt(sample.duration),size:sample.size,key:(sample.flags&1)!==0,discard:(sample.flags&4)!==0,discardPadding:skip?skip.discardPadding:null};
 }
}

/** mov_write_ftyp_tag for the mp4, mov and ismv modes of a fragmented output. */
export function ftyp(mode:MovFragmentMode,flags:number,streams:readonly MovVariantStream[]):Uint8Array{
 const hasH264=streams.some(s=>s.codec==='h264'),hasDolby=streams.some(s=>s.codec==='ac3');
 const fragment=!!(flags&MOV_FLAGS.fragment),negative=!!(flags&MOV_FLAGS.negative_cts_offsets),baseMoof=!!(flags&MOV_FLAGS.default_base_moof);
 const major=mode==='mp4'?(fragment&&negative?'iso6':baseMoof?'iso5':negative?'iso4':'isom'):mode==='ismv'?'isml':'qt  ';
 const w=new Bytes();w.u32(0);w.fourcc('ftyp');w.fourcc(major);w.u32(0x200);w.fourcc(major);
 if(mode==='ismv')w.fourcc('piff');
 else if(mode!=='mov'){
  if(fragment&&!negative)w.fourcc('iso6');
  if(hasDolby)w.fourcc('dby1');
  if(!baseMoof){if(negative)w.fourcc('isom');w.fourcc('iso2');if(hasH264)w.fourcc('avc1');}
 }
 if(mode==='mp4')w.fourcc('mp41');
 w.patch(0);return w.finish();
}

export interface MovFragmentMuxOptions extends MovFragmentOptions {readonly maxPacketBytes:number;readonly maxWriteBytes:number;readonly maxBufferedBytes:number;readonly signal?:AbortSignal;/** The planMovFragments result for the same arguments, computed before the output was opened. */readonly layout?:MovFragmentLayout}
/**
 * Writes the fragmented output: `packets` arrive in the plan's interleaved (position) order; payloads of the current
 * fragment are buffered until their track's mdat is written. Owns the output transaction.
 */
export async function muxMovFragments(output:WriteHandle,plan:readonly Mp4MuxTrack[],demuxOrder:readonly MovFragmentPacketRef[],streams:readonly MovVariantStream[],packets:AsyncIterable<MediaPacket>,options:MovFragmentMuxOptions):Promise<MovFragmentLayout>{
 try{
  const signal=options.signal;signal?.throwIfAborted();
  for(const key of ['maxPacketBytes','maxWriteBytes','maxBufferedBytes'] as const)if(!Number.isSafeInteger(options[key])||options[key]<1||options[key]>0x7fffffff)throw new Mp4Error('resource-budget','Invalid MOV fragment mux '+key);
  for(const track of plan)for(const sample of track.samples)if(sample.size>options.maxPacketBytes)throw new Mp4Error('resource-budget','MOV fragment mux packet budget');
  const layout=options.layout??planMovFragments(plan,demuxOrder,streams,options);
  // The plan's interleaved write order: sample positions.
  const ordered=plan.flatMap((track,stream)=>track.samples.map((sample,index)=>({stream,sample:index,position:sample.position}))).sort((a,b)=>a.position<b.position?-1:a.position>b.position?1:0);
  const iterator=packets[Symbol.asyncIterator](),pending=new Map<string,Uint8Array>();let received=0,buffered=0;
  const take=async(ref:MovFragmentPacketRef):Promise<Uint8Array>=>{
   const key=ref.stream+':'+ref.sample;
   for(;;){
    const ready=pending.get(key);if(ready){pending.delete(key);buffered-=ready.length;return ready;}
    const next=await iterator.next();signal?.throwIfAborted();
    const expected=ordered[received++];
    if(next.done||!expected)throw new Mp4Error('invalid-data','Missing MOV fragment mux packets');
    const sample=plan[expected.stream]!.samples[expected.sample]!;
    if(next.value.streamIndex!==expected.stream||next.value.data.length!==sample.size)throw new Mp4Error('invalid-data','MOV fragment mux packet does not match sample plan');
    buffered+=next.value.data.length;if(buffered>options.maxBufferedBytes)throw new Mp4Error('resource-budget','MOV fragment buffer budget');
    pending.set(expected.stream+':'+expected.sample,next.value.data);
   }
  };
  const write=async(data:Uint8Array)=>{for(let at=0;at<data.length;at+=options.maxWriteBytes){signal?.throwIfAborted();await output.write(data.subarray(at,at+options.maxWriteBytes));signal?.throwIfAborted();}};
  for(const piece of layout.pieces)await write(piece instanceof Uint8Array?piece:await take(piece));
  if(received!==ordered.length||!(await iterator.next()).done)throw new Mp4Error('invalid-data','Unexpected MOV fragment mux packets');
  signal?.throwIfAborted();await output.commit();
  return layout;
 }catch(error){try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'MOV fragment mux failed and output abort failed');}throw error;}
}
