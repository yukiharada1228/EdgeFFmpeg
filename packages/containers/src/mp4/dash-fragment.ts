// SPDX-License-Identifier: LGPL-2.1-or-later
// One DASH representation's mp4 muxer: the single-stream movenc.c context that libavformat/dashenc.c opens per output
// stream with movflags +dash+delay_moov+skip_trailer+frag_custom (non-streaming, no global_sidx). A literal port of the
// pinned movenc.c paths that configuration reaches: mov_init's implicit flags and use_editlist 1, mov_write_single_packet,
// check_pkt, ff_mov_write_packet (the DASH first-pts rewrite of each new fragment, start_dts/start_cts/end_pts),
// get_cluster_duration, mov_flush_fragment with force (the delay_moov ftyp+moov flush, the estimated last duration),
// mov_write_moof_tag with mov_write_sidx_tags, mov_write_traf/tfhd/tfdt/trun_tag, mov_write_edts_tag; see NOTICE-DASH.
import {Mp4Error} from './boxes.js';
import {ftyp,MOV_FLAGS} from './mov-fragment.js';
import type {MovFragmentPacketRef,MovFragmentPiece} from './mov-fragment.js';
import {buildMovFragmentMovie} from './mov-variant.js';
import type {MovVariantStream} from './mov-variant.js';
import {planMp4Timing} from './mux-metadata.js';
import type {Mp4MuxTrack} from './mux-metadata.js';

/** The movflags dashenc.c sets for mp4 segments (non-streaming, no global_sidx, frag_type none) after mov_init. */
export const DASH_MOV_FLAGS=MOV_FLAGS.dash|MOV_FLAGS.delay_moov|MOV_FLAGS.skip_trailer|MOV_FLAGS.frag_custom|MOV_FLAGS.empty_moov|MOV_FLAGS.fragment|MOV_FLAGS.default_base_moof;

/** One packet as ff_write_chained hands it to the representation's muxer (the stream time base is the track clock). */
export interface DashMovPacket {
 readonly ref:MovFragmentPacketRef;
 readonly dts:bigint;
 readonly pts:bigint;
 readonly duration:bigint;
 readonly size:number;
 readonly key:boolean;
 /** AV_PKT_FLAG_DISCARD (outside the source edit list). */
 readonly discard:boolean;
 /** AV_PKT_DATA_SKIP_SAMPLES discard padding (samples) when the side data is present. */
 readonly discardPadding:bigint|null;
}
export interface DashMovOptions {readonly bitexact:boolean;readonly maxMetadataBytes:number}

const INT64_MIN=-(1n<<63n),INT_MAX=2147483647n,INT32_MAX=2147483647n,UINT32_MAX=0xffffffffn;
const TFHD={baseDataOffset:0x01,defaultDuration:0x08,defaultSize:0x10,defaultFlags:0x20,durationIsEmpty:0x010000,defaultBaseIsMoof:0x020000};
const TRUN={dataOffset:0x01,firstSampleFlags:0x04,sampleDuration:0x100,sampleSize:0x200,sampleFlags:0x400,sampleCts:0x800};
const SAMPLE={dependsNo:0x02000000,dependsYes:0x01000000,isNonSync:0x00010000};
const fail=(message:string):never=>{throw new Mp4Error('unsupported',message);};

/** av_rescale_rnd on exact integers (NEAR_INF, DOWN, UP). */
function rescale(value:bigint,numerator:bigint,denominator:bigint,mode:'near'|'down'|'up'):bigint{
 const n=value*numerator,q=n/denominator,r=n%denominator;if(r===0n)return q;
 if(mode==='down')return n<0n?q-1n:q;
 if(mode==='up')return n<0n?q:q+1n;
 return 2n*(r<0n?-r:r)>=denominator?(n<0n?q-1n:q+1n):q;
}

class Bytes {
 private parts:number[]=[];
 u8(v:number){this.parts.push(v&255);}
 u16(v:number){this.u8(v>>>8);this.u8(v);}
 u24(v:number){this.u8(v>>>16);this.u8(v>>>8);this.u8(v);}
 u32(v:number|bigint){const n=BigInt.asUintN(32,BigInt(v));this.u8(Number(n>>24n));this.u8(Number((n>>16n)&255n));this.u8(Number((n>>8n)&255n));this.u8(Number(n&255n));}
 u64(v:bigint){const n=BigInt.asUintN(64,v);this.u32(n>>32n);this.u32(n&UINT32_MAX);}
 fourcc(v:string){for(const c of v)this.u8(c.charCodeAt(0));}
 get length(){return this.parts.length;}
 patch(at:number){const size=this.parts.length-at;this.parts[at]=(size>>>24)&255;this.parts[at+1]=(size>>>16)&255;this.parts[at+2]=(size>>>8)&255;this.parts[at+3]=size&255;}
 finish(){return Uint8Array.from(this.parts);}
}

interface Cluster {readonly pos:bigint;readonly size:number;readonly dts:bigint;readonly cts:bigint;readonly sync:boolean;readonly ref:MovFragmentPacketRef}

/**
 * The movenc.c context of one DASH representation. `write` is av_write_frame(pkt) through mov_write_packet; `flush` is
 * av_write_frame(NULL), which returns what mov_flush_fragment(s, 1) wrote to the context's AVIOContext: the ftyp and empty
 * moov the first time (delay_moov), then sidx + moof + mdat for the buffered samples.
 */
export class DashMovWriter {
 private readonly track:Mp4MuxTrack;
 private readonly den:bigint;
 private readonly video:boolean;
 private readonly frameSize:number;
 private readonly sampleRate:number;
 private clusters:Cluster[]=[];
 private buffer:MovFragmentPacketRef[]=[];
 private bufferSize=0n;
 private startDts:bigint|null=null;
 private startCts:bigint|null=null;
 private trackDuration=0n;
 private endPts:bigint|null=null;
 private elstEndPts:bigint|null=null;
 private ctts=false;
 private moovWritten=false;
 private fragments=1;
 private defaultDuration=0n;
 private defaultSize=0;
 private defaultSampleFlags=0;

 constructor(track:Mp4MuxTrack,private readonly stream:MovVariantStream,private readonly options:DashMovOptions){
  if(track.info.timeBase.num!==1n||track.info.timeBase.den<=0n||track.info.timeBase.den>UINT32_MAX)fail('DASH representations require an integer track clock');
  if(!track.samples.length)fail('DASH output of a stream without packets is not implemented');
  this.track=track;this.den=track.info.timeBase.den;this.video=track.info.type==='video';this.frameSize=stream.frameSize??0;this.sampleRate=stream.sampleRate??0;
 }

 /** The sample sizes of the packets the next flush writes (mov->mdat_size). */
 get pendingBytes():bigint{return this.bufferSize;}

 // get_cluster_duration
 private clusterDuration(i:number):bigint{
  if(i>=this.clusters.length)return 0n;
  const next=i+1===this.clusters.length?this.trackDuration+(this.startDts??INT64_MIN):this.clusters[i+1]!.dts,duration=next-this.clusters[i]!.dts;
  if(duration<0n||duration>INT_MAX)fail('DASH segment sample duration outside the movenc.c range');
  return duration;
 }
 private static sampleFlags(cluster:Cluster){return cluster.sync?SAMPLE.dependsNo:(SAMPLE.dependsYes|SAMPLE.isNonSync);}

 // check_pkt
 private check(packet:{dts:bigint;pts:bigint|null;duration:bigint}){
  let ref:bigint;
  if(this.clusters.length)ref=this.clusters[this.clusters.length-1]!.dts;
  else if(this.startDts!==null)ref=this.startDts+this.trackDuration;
  else ref=packet.dts;
  const duration=BigInt.asUintN(64,packet.dts-ref);
  if(packet.dts<ref||duration>=INT_MAX){packet.dts=ref+1n;packet.pts=null;}
  if(packet.duration<0n||packet.duration>INT_MAX)fail('DASH packet duration outside 0..INT_MAX');
 }

 /** mov_write_single_packet + ff_mov_write_packet for one packet (frag_custom: no automatic fragment cut). */
 write(source:DashMovPacket):void{
  const packet={dts:source.dts,pts:source.pts as bigint|null,duration:source.duration};
  this.check(packet);
  if(!source.size)fail('Zero-sized packets in DASH output are not implemented');
  // ff_mov_write_packet
  this.check(packet);
  if(packet.pts!==null&&BigInt.asIntN(32,BigInt.asUintN(64,packet.dts-packet.pts))!==BigInt.asIntN(64,packet.dts-packet.pts))fail('pts/dts pair unsupported');
  const pos=this.bufferSize;this.buffer.push(source.ref);this.bufferSize+=BigInt(source.size);
  let clusterDts=packet.dts;
  if(!this.clusters.length&&this.startDts!==null){
   // First packet of a new fragment: the dts the previous durations imply, and (dash with sidx) the pts that keeps the
   // first sample's cts equal to the end of the previous fragment.
   clusterDts=this.startDts+this.trackDuration;
   packet.pts=packet.dts+(this.endPts??INT64_MIN)-clusterDts;
  }
  if(this.startDts===null)this.startDts=packet.dts;
  let duration=packet.duration;
  if(source.discardPadding!==null&&this.frameSize){
   const rate=BigInt(this.sampleRate),frame=rescale(BigInt(this.frameSize),this.den,rate,'near');
   duration=(frame>duration?frame:duration)-rescale(source.discardPadding,this.den,rate,'near');
   if(duration<0n)throw new Mp4Error('invalid-data','Negative DASH packet duration');
  }
  this.trackDuration=packet.dts-this.startDts+packet.duration;
  if(packet.pts===null)packet.pts=packet.dts;
  if(packet.dts!==packet.pts)this.ctts=true;
  const cts=packet.pts-packet.dts;
  if(this.startCts===null||packet.dts<=0n&&this.startCts>cts)this.startCts=cts;
  const end=clusterDts+cts+duration;
  this.endPts=this.endPts===null?end:(this.endPts>end?this.endPts:end);
  if(!source.discard)this.elstEndPts=this.endPts;
  this.clusters.push({pos,size:source.size,dts:clusterDts,cts,sync:source.key,ref:source.ref});
 }

 /** mov_write_edts_tag's values with the track state at the delayed moov (use_editlist 1, entry pretended 0). */
 private edit(movieScale:bigint){
  const startDts=this.startDts!,startCt=this.startCts!;
  // calc_elst_duration (get_pts_range with elst) decides the version before the fragmented duration becomes 0.
  const elstEnd=this.elstEndPts??INT64_MIN,elstDuration=rescale(BigInt.asIntN(64,elstEnd-(startDts+startCt)),movieScale,this.den,'up');
  const delay=rescale(startDts+startCt,movieScale,this.den,'down');
  const version=(elstDuration<INT32_MAX?0:1)|(delay<INT32_MAX?0:1);
  if(delay>0n)return {delay,startCt,version};
  if(rescale(startDts,movieScale,this.den,'down')>0n)fail('DASH edit list with a positive start dts is not implemented');
  return {delay,startCt:startDts<0n?-startDts:0n,version};
 }

 private traf(w:Bytes,moofSize:bigint){
  const at=w.length;w.u32(0);w.fourcc('traf');
  const tfhdAt=w.length,entries=this.clusters.length;
  let tf=TFHD.defaultSize|TFHD.defaultDuration|TFHD.baseDataOffset;
  tf|=entries?TFHD.defaultFlags:TFHD.durationIsEmpty;
  tf&=~TFHD.baseDataOffset;tf|=TFHD.defaultBaseIsMoof;
  w.u32(0);w.fourcc('tfhd');w.u8(0);w.u24(tf);w.u32(1);
  this.defaultDuration=this.clusterDuration(0);w.u32(this.defaultDuration);
  this.defaultSize=entries?this.clusters[0]!.size:1;w.u32(this.defaultSize);
  this.defaultSampleFlags=entries>1?DashMovWriter.sampleFlags(this.clusters[1]!):this.video?(SAMPLE.dependsYes|SAMPLE.isNonSync):SAMPLE.dependsNo;w.u32(this.defaultSampleFlags);
  w.patch(tfhdAt);
  // mov_write_tfdt_tag
  w.u32(20);w.fourcc('tfdt');w.u8(1);w.u24(0);w.u64(this.clusters[0]!.dts-this.startDts!);
  const trun=(first:number,end:number)=>{
   let tr=TRUN.dataOffset;
   for(let i=first;i<end;i++){
    if(this.clusterDuration(i)!==this.defaultDuration)tr|=TRUN.sampleDuration;
    if(this.clusters[i]!.size!==this.defaultSize)tr|=TRUN.sampleSize;
    if(i>first&&DashMovWriter.sampleFlags(this.clusters[i]!)!==this.defaultSampleFlags)tr|=TRUN.sampleFlags;
   }
   if(!(tr&TRUN.sampleFlags)&&entries>first&&DashMovWriter.sampleFlags(this.clusters[first]!)!==this.defaultSampleFlags)tr|=TRUN.firstSampleFlags;
   if(this.ctts)tr|=TRUN.sampleCts;
   const trunAt=w.length;w.u32(0);w.fourcc('trun');w.u8(0);w.u24(tr);w.u32(end-first);
   // data_offset is 0 for the only track (no separate_moof: the running mdat size before it).
   w.u32(moofSize+8n+this.clusters[first]!.pos);
   if(tr&TRUN.firstSampleFlags)w.u32(DashMovWriter.sampleFlags(this.clusters[first]!));
   for(let i=first;i<end;i++){
    if(tr&TRUN.sampleDuration)w.u32(this.clusterDuration(i));
    if(tr&TRUN.sampleSize)w.u32(this.clusters[i]!.size);
    if(tr&TRUN.sampleFlags)w.u32(DashMovWriter.sampleFlags(this.clusters[i]!));
    if(tr&TRUN.sampleCts)w.u32(this.clusters[i]!.cts);
   }
   w.patch(trunAt);
  };
  let start=0;
  for(let i=1;i<entries;i++){const previous=this.clusters[i-1]!;if(this.clusters[i]!.pos!==previous.pos+BigInt(previous.size)){trun(start,i);start=i;}}
  trun(start,entries);
  w.patch(at);
 }
 // mov_write_moof_tag_internal
 private moof(moofSize:bigint):Uint8Array{
  const w=new Bytes();w.u32(0);w.fourcc('moof');
  w.u32(16);w.fourcc('mfhd');w.u32(0);w.u32(this.fragments);
  if(this.clusters.length)this.traf(w,moofSize);
  w.patch(0);return w.finish();
 }
 // mov_write_sidx_tag for the track with entries (one reference, offset 0: the single sidx precedes the moof).
 private sidx(refSize:bigint):Uint8Array{
  const first=this.clusters[0]!;let presentation=first.dts+first.cts,duration=(this.endPts??INT64_MIN)-presentation;
  if(presentation<0n){duration+=presentation;presentation=0n;}
  const w=new Bytes();w.u32(0);w.fourcc('sidx');w.u8(1);w.u24(0);w.u32(1);w.u32(this.den);w.u64(presentation);w.u64(0n);w.u16(0);w.u16(1);
  w.u32(Number(refSize&0x7fffffffn));w.u32(duration);w.u32(first.sync?0x80000000:0);
  w.patch(0);return w.finish();
 }

 /** av_write_frame(NULL): mov_flush_fragment(s, 1). */
 flush():MovFragmentPiece[]{
  const entries=this.clusters.length;
  // Estimate a zero duration of the last sample from the one before it.
  if(entries>1&&this.clusterDuration(entries-1)===0n){const guess=this.clusterDuration(entries-2);this.trackDuration+=guess;if(this.endPts!==null)this.endPts+=guess;}
  if(!this.moovWritten){
   if(!entries)fail('DASH init segment without a packet is not implemented');
   const plan:Mp4MuxTrack[]=[this.track],clocks=planMp4Timing(plan,fail);
   const moov=buildMovFragmentMovie([{info:this.track.info,samples:[]}],[this.stream],{mode:'mp4',bitexact:this.options.bitexact,maxMetadataBytes:this.options.maxMetadataBytes},{clocks,empty:true,ism:false,movieDuration:0n,nextTrackId:2,tracks:[{tkhdDuration:0n,mdhdDuration:0n}],edits:[this.edit(clocks.movieScale)]});
   this.moovWritten=true;
   return [ftyp('mp4',DASH_MOV_FLAGS,[this.stream]),moov];
  }
  const mdatSize=this.bufferSize;
  if(!mdatSize)return [];
  if(mdatSize+8n>UINT32_MAX)fail('A DASH segment above 4 GiB is not implemented');
  const moofSize=BigInt(this.moof(0n).length);
  const pieces:MovFragmentPiece[]=[this.sidx(moofSize+8n+mdatSize),this.moof(moofSize)];
  this.fragments++;
  const header=new Bytes();header.u32(mdatSize+8n);header.fourcc('mdat');pieces.push(header.finish());
  // mov_finish_fragment, then the track's buffered payloads.
  this.clusters=[];
  pieces.push(...this.buffer);this.buffer=[];this.bufferSize=0n;
  return pieces;
 }
}

/** The DASH styp box dashenc.c writes before the first packet of every segment file. */
export function dashStyp():Uint8Array{
 const w=new Bytes();w.u32(24);w.fourcc('styp');w.fourcc('msdh');w.u32(0);w.fourcc('msdh');w.fourcc('msix');return w.finish();
}
