// SPDX-License-Identifier: LGPL-2.1-or-later
// Transport-stream layer adapted from FFmpeg 9.0.2 libavformat/mpegts.c at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8: analyze/get_packet_size/
// mpegts_probe, write_section_data with the CRC validity counter, pat_cb and
// pmt_cb for one program, mpegts_push_data/new_pes_packet (PES reassembly,
// ff_parse_pes_pts), handle_packet/handle_packets/read_packet/mpegts_resync and
// the end-of-file PES flush of mpegts_read_packet. Copyright (c) 2002-2003
// Fabrice Bellard. See ../NOTICE-MPEGTS.
import type {ReadHandle} from '@edge-ffmpeg/core';
export class MpegTsError extends Error {constructor(readonly code:'unsupported'|'invalid-data'|'resource-limit',message:string){super(message);}}
const unsupported=(message:string):never=>{throw new MpegTsError('unsupported',message);};
export const TS_PACKET_SIZE=188,TS_DVHS_PACKET_SIZE=192,TS_FEC_PACKET_SIZE=204;
const SYNC_BYTE=0x47,PROBE_PACKET_MAX_BUF=8192,PROBE_PACKET_MARGIN=5,MAX_SECTION_SIZE=4096,MAX_RESYNC_SIZE=65536,PES_START_SIZE=6,PES_HEADER_SIZE=9,NOPTS=-(1n<<63n);
export const NOPTS_VALUE=NOPTS;
/** analyze(): the best sync-position histogram count minus the scattered-sync penalty. */
export function analyzeSync(buf:Uint8Array,size:number,packetSize:number,probe:boolean):number{
 const stat=new Int32Array(packetSize);let all=0,best=0;
 for(let i=0;i<size-3;i++)if(buf[i]===SYNC_BYTE){
  // mpegts.c reads the PID from buf + 1, not buf + i + 1.
  const pid=((buf[1]!<<8)|buf[2]!)&0x1fff,asc=buf[i+3]!&0x30;
  if(!probe||pid===0x1fff||asc){const x=i%packetSize;stat[x]!++;all++;if(stat[x]!>best)best=stat[x]!;}
 }
 return best-Math.trunc(Math.max(all-10*best,0)/10);
}
/** mpegts_probe on an AVProbeData buffer. */
export function mpegTsProbeScore(buf:Uint8Array):number{
 const size=buf.length,checkCount=Math.trunc(size/TS_FEC_PACKET_SIZE);if(!checkCount)return 0;
 let max=0,sum=0;
 for(let i=0;i<checkCount;i+=100){
  const left=Math.min(checkCount-i,100),view=(packet:number)=>{const start=packet*i;return buf.subarray(start);};
  const score=Math.max(analyzeSync(view(TS_PACKET_SIZE),TS_PACKET_SIZE*left,TS_PACKET_SIZE,true),analyzeSync(view(TS_DVHS_PACKET_SIZE),TS_DVHS_PACKET_SIZE*left,TS_DVHS_PACKET_SIZE,true),analyzeSync(view(TS_FEC_PACKET_SIZE),TS_FEC_PACKET_SIZE*left,TS_FEC_PACKET_SIZE,true));
  sum+=score;max=Math.max(max,score);
 }
 sum=Math.trunc(sum*10/checkCount);max=Math.trunc(max*10/100);
 if(checkCount>10&&sum>6)return 100+sum-10;
 if(checkCount>=10&&sum>=10)return 100+sum-10;
 if(checkCount>=10&&sum>6)return 50+sum-10;
 if(checkCount>=10&&max>6)return 50+sum-10;
 return sum>6?2:0;
}
/** av_crc(AV_CRC_32_IEEE, -1, ...): MSB-first CRC-32/MPEG-2. */
const crcTable=(()=>{const table=new Uint32Array(256);for(let i=0;i<256;i++){let c=i<<24;for(let j=0;j<8;j++)c=c&0x80000000?(c<<1)^0x04c11db7:c<<1;table[i]=c>>>0;}return table;})();
export function mpegCrc32(data:Uint8Array,start=0,end=data.length):number{let crc=0xffffffff;for(let i=start;i<end;i++)crc=((crc<<8)^crcTable[((crc>>>24)^data[i]!)&255]!)>>>0;return crc>>>0;}
/** ff_parse_pes_pts: 33 bits, marker bits ignored. */
export function parsePesPts(p:Uint8Array,at:number):bigint{return (BigInt((p[at]!>>1)&7)<<30n)|(BigInt(((p[at+1]!<<8)|p[at+2]!)>>1)<<15n)|BigInt(((p[at+3]!<<8)|p[at+4]!)>>1);}
/** avio-like sequential reader over a ReadHandle with a bounded cache. */
export class TsByteReader {
 private position=0n;private cache:Uint8Array=new Uint8Array(0);private cacheStart=0n;
 /** `maxRead` bounds each readAt request (the filesystem/budget limit); reads below a packet size simply loop. */
 constructor(private readonly source:ReadHandle,private readonly chunk:number,private readonly signal:AbortSignal,private readonly maxRead=chunk){if(!Number.isSafeInteger(chunk)||chunk<1||!Number.isSafeInteger(maxRead)||maxRead<1)throw new MpegTsError('resource-limit','Invalid MPEG-TS read buffer size');}
 get size(){return this.source.size;}
 tell(){return this.position;}
 seek(position:bigint){this.position=position<0n?0n:position;}
 async read(length:number):Promise<Uint8Array>{
  const out=new Uint8Array(length);let filled=0;
  while(filled<length&&this.position<this.source.size){
   const offset=this.position-this.cacheStart;
   if(offset<0n||offset>=BigInt(this.cache.length)){
    this.signal.throwIfAborted();const want=Number(this.source.size-this.position<BigInt(this.chunk)?this.source.size-this.position:BigInt(this.chunk));
    const bytes=await this.source.readAt(this.position,Math.min(want,this.maxRead),this.signal);this.signal.throwIfAborted();
    if(!(bytes instanceof Uint8Array)||bytes.length<1||bytes.length>Math.min(want,this.maxRead))throw new MpegTsError('invalid-data','Unexpected MPEG-TS read length');
    this.cache=bytes;this.cacheStart=this.position;continue;
   }
   const at=Number(offset),take=Math.min(length-filled,this.cache.length-at);out.set(this.cache.subarray(at,at+take),filled);filled+=take;this.position+=BigInt(take);
  }
  return filled===length?out:out.subarray(0,filled);
 }
}
export type TsCodec='pcm_bluray'|'bin_data'|'h264'|'mp3'|'mp2'|'mp1'|'aac'|'aac_latm'|'ac3'|'eac3'|'dts'|'hevc'|'mpeg2video'|'mpeg4'|'dvb_teletext'|'dvb_subtitle'|'data'|'unknown';
export interface TsStream {
 readonly index:number;readonly pid:number;streamType:number;codec:TsCodec;codecType:'video'|'audio'|'subtitle'|'data';
 /** sti->request_probe: 50 for 0x04/0x0f, 25 for 0x06. */requestProbe:number;language:string|null;discard:boolean;
}
export interface TsRawPacket {readonly streamIndex:number;readonly data:Uint8Array;readonly pts:bigint;readonly dts:bigint;readonly pos:bigint;readonly flags:number;readonly streamId:number}
interface Filter {readonly pid:number;lastCc:number;lastPcr:bigint;discard:boolean}
interface SectionFilter extends Filter {readonly type:'section';readonly kind:'pat'|'pmt'|'sdt'|'eit';buf:Uint8Array;index:number;hSize:number;endReached:boolean;lastVer:number;crc:number;lastCrc:number}
interface PesContext {readonly pid:number;streamType:number;stream:TsStream|null;state:'header'|'pesheader'|'pesheader_fill'|'payload'|'skip';dataIndex:number;flags:number;pesPacketLength:number;pesHeaderSize:number;streamId:number;pts:bigint;dts:bigint;tsPacketPos:bigint;header:Uint8Array;buffer:Uint8Array|null}
interface PesFilter extends Filter {readonly type:'pes';readonly pes:PesContext}
interface PcrFilter extends Filter {readonly type:'pcr'}
type AnyFilter=SectionFilter|PesFilter|PcrFilter;
const ISO_TYPES:Readonly<Record<number,readonly [TsCodec,TsStream['codecType']]>>={0x01:['mpeg2video','video'],0x02:['mpeg2video','video'],0x03:['mp3','audio'],0x04:['mp3','audio'],0x0f:['aac','audio'],0x10:['mpeg4','video'],0x11:['aac_latm','audio'],0x1b:['h264','video'],0x20:['h264','video'],0x24:['hevc','video']};
const MISC_TYPES:Readonly<Record<number,readonly [TsCodec,TsStream['codecType']]>>={0x81:['ac3','audio'],0x87:['eac3','audio'],0x8a:['dts','audio']};
const DESC_TYPES:Readonly<Record<number,readonly [TsCodec,TsStream['codecType']]>>={0x6a:['ac3','audio'],0x7a:['eac3','audio'],0x7b:['dts','audio'],0x56:['dvb_teletext','subtitle'],0x59:['dvb_subtitle','subtitle']};
export interface TsLimits {readonly maxReadBytes:number;readonly maxPacketSize?:number;readonly signal:AbortSignal}
/**
 * The mpegts demuxer of one input: read_header (packet size, PAT/PMT scan) and
 * read_packet (reassembled PES packets with pts/dts and the MPEGTS stream id).
 * Scope: one program, PES elementary streams declared by the PMT.
 */
export class MpegTsDemuxer {
 readonly streams:TsStream[]=[];rawPacketSize=TS_PACKET_SIZE;transportStreamId=0;programNumber:number|null=null;pmtPid:number|null=null;pcrPid:number|null=null;
 private readonly filters=new Map<number,AnyFilter>();private readonly crcValidity=new Int8Array(8192);private readonly reader:TsByteReader;
 private stopParse=0;private currentPid=0;private lastPos=0n;private pending:TsRawPacket|null=null;private reading=false;private skipChanges=false;private pmtSeen=false;private programs:{sid:number;pmtPid:number}[]=[];
 /** AVFMTCTX_NOHEADER stays set: ffmpeg and ffprobe open inputs with scan_all_pmts=1, so handle_packet never clears it. */ readonly noHeader=true;
 readonly maxPacketSize:number;private pmtSignature:string|null=null;programRegistration=0;
 constructor(source:ReadHandle,private readonly limits:TsLimits){this.reader=new TsByteReader(source,Math.max(TS_FEC_PACKET_SIZE,limits.maxReadBytes),limits.signal,limits.maxReadBytes);this.maxPacketSize=limits.maxPacketSize??204800;}
 get size(){return this.reader.size;}
 tell(){return this.reader.tell();}
 seek(position:bigint){this.reader.seek(position);}
 setSkipChanges(value:boolean){this.skipChanges=value;}
 /** get_packet_size: one 8192-byte probe read, as avio_read_partial returns it from the probe buffer. */
 private async packetSize():Promise<number>{
  const start=this.reader.tell(),buf=await this.reader.read(PROBE_PACKET_MAX_BUF);this.reader.seek(start);
  const size=buf.length,score=analyzeSync(buf,size,TS_PACKET_SIZE,false),dvhs=analyzeSync(buf,size,TS_DVHS_PACKET_SIZE,false),fec=analyzeSync(buf,size,TS_FEC_PACKET_SIZE,false);
  let margin=[score,fec,dvhs].sort((a,b)=>a-b)[1]!;if(size<PROBE_PACKET_MAX_BUF)margin+=PROBE_PACKET_MARGIN;
  if(score>margin)return TS_PACKET_SIZE;if(dvhs>margin)return TS_DVHS_PACKET_SIZE;if(fec>margin)return TS_FEC_PACKET_SIZE;
  return -1;
 }
 /** mpegts_read_header for the mpegts (not mpegtsraw) demuxer. */
 async readHeader(probeSize=5000000):Promise<void>{
  const size=await this.packetSize();this.rawPacketSize=size>0?size:TS_PACKET_SIZE;
  this.openSection(0x11,'sdt');this.openSection(0,'pat');this.openSection(0x12,'eit');
  await this.handlePackets(Math.trunc(probeSize/this.rawPacketSize));
  if(!this.pmtSeen)unsupported('No MPEG-TS program map table was found in the probe window');
  this.reader.seek(0n);
 }
 private openSection(pid:number,kind:SectionFilter['kind']){if(this.filters.has(pid))return;this.filters.set(pid,{type:'section',kind,pid,lastCc:-1,lastPcr:-1n,discard:false,buf:new Uint8Array(MAX_SECTION_SIZE),index:0,hSize:-1,endReached:false,lastVer:-1,crc:0,lastCrc:0});}
 private closeFilter(pid:number){this.filters.delete(pid);}
 private writeSection(filter:SectionFilter,buf:Uint8Array,start:number,end:number,isStart:boolean){
  const size=end-start;
  if(isStart){filter.buf.fill(0);filter.buf.set(buf.subarray(start,end));filter.index=size;filter.hSize=-1;filter.endReached=false;}
  else{if(filter.endReached)return;const len=Math.min(size,MAX_SECTION_SIZE-filter.index);filter.buf.set(buf.subarray(start,start+len),filter.index);filter.index+=len;}
  let offset=0;const section=filter.buf;
  while(offset<MAX_SECTION_SIZE&&section[offset]!==0xff){
   if(filter.hSize===-1&&filter.index-offset>=3){const len=(((section[offset+1]!<<8)|section[offset+2]!)&0xfff)+3;if(len>MAX_SECTION_SIZE)return;filter.hSize=len;}
   if(filter.hSize!==-1&&filter.index>=offset+filter.hSize){
    let valid=1;filter.endReached=true;
    valid=mpegCrc32(section,offset,offset+filter.hSize)===0?1:0;if(filter.hSize>=4)filter.crc=((section[offset+filter.hSize-4]!<<24)|(section[offset+filter.hSize-3]!<<16)|(section[offset+filter.hSize-2]!<<8)|section[offset+filter.hSize-1]!)>>>0;
    if(valid)this.crcValidity[filter.pid]=100;else if(this.crcValidity[filter.pid]!>-10)this.crcValidity[filter.pid]!--;else valid=2;
    if(valid){this.sectionCallback(filter,section.slice(offset,offset+filter.hSize));if(valid!==1)filter.lastVer=-1;}
    offset+=filter.hSize;filter.hSize=-1;
   }else{filter.hSize=-1;filter.endReached=false;break;}
  }
 }
 private sectionCallback(filter:SectionFilter,section:Uint8Array){
  if(filter.kind==='pat')this.pat(filter,section);else if(filter.kind==='pmt')this.pmt(filter,section);
  else if(filter.kind==='eit'&&section.length>=3&&(section[0]!>=0x4e&&section[0]!<=0x6f))unsupported('MPEG-TS event information tables (EIT) are not supported');
 }
 /** parse_section_header; returns null where mpegts.c returns early. */
 private header(section:Uint8Array){const end=section.length-4;if(end<8)return null;return {tid:section[0]!,id:(section[3]!<<8)|section[4]!,version:(section[5]!>>1)&0x1f,currentNext:section[5]!&1,end};}
 private skipIdentical(version:number,filter:SectionFilter){if(version===filter.lastVer&&filter.lastCrc===filter.crc)return true;filter.lastVer=version;filter.lastCrc=filter.crc;return false;}
 private pat(filter:SectionFilter,section:Uint8Array){
  const h=this.header(section);if(!h||h.tid!==0||!h.currentNext||this.skipChanges||this.skipIdentical(h.version,filter))return;
  this.transportStreamId=h.id;const programs:{sid:number;pmtPid:number}[]=[];
  for(let p=8;p+4<=h.end;p+=4){const sid=(section[p]!<<8)|section[p+1]!,pmtPid=((section[p+2]!<<8)|section[p+3]!)&0x1fff;if(pmtPid<=0x000f||pmtPid===0x1fff||sid===0)continue;programs.push({sid,pmtPid});}
  if(programs.length>1||new Set(programs.map(p=>p.sid)).size!==programs.length)unsupported('MPEG-TS inputs with more than one program are not supported');
  if(this.programs.length&&programs.length&&(programs[0]!.sid!==this.programs[0]!.sid||programs[0]!.pmtPid!==this.programs[0]!.pmtPid))unsupported('MPEG-TS program association changes are not supported');
  for(const program of programs){const existing=this.filters.get(program.pmtPid);if(existing&&!(existing.type==='section'&&existing.kind==='pmt'))this.closeFilter(program.pmtPid);this.openSection(program.pmtPid,'pmt');}
  if(programs.length){this.programs=programs;this.programNumber=programs[0]!.sid;this.pmtPid=programs[0]!.pmtPid;}
 }
 private pmt(filter:SectionFilter,section:Uint8Array){
  const h=this.header(section);if(!h||h.tid!==2||!h.currentNext||this.skipIdentical(h.version,filter))return;
  if(this.skipChanges)return;
  if(this.programs.length&&h.id!==this.programs[0]!.sid)unsupported('MPEG-TS program map tables for programs outside the PAT are not supported');
  if(this.pmtPid!==null&&this.currentPid!==this.pmtPid)return;
  const end=h.end;let p=8;if(p+2>end)return;
  const pcrPid=((section[p]!<<8)|section[p+1]!)&0x1fff;p+=2;if(p+2>end)return;
  let programInfo=((section[p]!<<8)|section[p+1]!);p+=2;if((programInfo&0xfff)>end-p)return;programInfo&=0xfff;
  let registration=0;
  while(programInfo>=2){const tag=section[p++]!,len=section[p++]!;programInfo-=2;if(len>programInfo)break;programInfo-=len;if(tag===0x1d)unsupported('MPEG-TS IOD descriptors (MPEG-4 systems) are not supported');if(tag===0x05&&len>=4){registration=section[p]!|(section[p+1]!<<8)|(section[p+2]!<<16)|(section[p+3]!<<24);}p+=len;}
  p+=programInfo;if(p>=end)return;
  // HDMV/HDPR only change streams the ISO table leaves unmapped, which are refused when selected; CUEI changes SCTE-35 PIDs.
  if(registration&&registration!==0x564d4448&&registration!==0x52504448)unsupported('MPEG-TS programs with a registration descriptor other than HDMV/HDPR are not supported');
  this.programRegistration=registration;
  // Only one PMT layout per input: a changed stream table would recreate streams mid-file.
  const signature=Array.from(section.subarray(8,end)).join(',');
  if(this.pmtSignature!==null&&signature!==this.pmtSignature)unsupported('MPEG-TS program map table changes are not supported');
  this.pmtSignature=signature;this.pcrPid=pcrPid;
  if(!this.reading)this.stopParse=2;this.pmtSeen=true;
  const listed=new Set<number>();
  for(let i=0;i<128;i++){
   if(p>=end)break;const streamType=section[p++]!;if(p+2>end)return;const pid=((section[p]!<<8)|section[p+1]!)&0x1fff;p+=2;if(pid===this.currentPid)return;
   if(p+2>end)return;const descLength=((section[p]!<<8)|section[p+1]!)&0xfff;p+=2;const descEnd=p+descLength;if(descEnd>end)return;
   if(listed.has(pid))unsupported('MPEG-TS program map tables listing a PID twice are not supported');listed.add(pid);
   if(streamType===0x05||streamType===0x13)unsupported(`MPEG-TS section stream type 0x${streamType.toString(16)} is not supported`);
   let filter=this.filters.get(pid),stream:TsStream;
   if(filter?.type==='pes'){stream=filter.pes.stream!;}
   else{
    if(filter)this.closeFilter(pid);
    stream={index:this.streams.length,pid,streamType:-1,codec:'unknown',codecType:'data',requestProbe:0,language:null,discard:false};this.streams.push(stream);
    filter={type:'pes',pid,lastCc:-1,lastPcr:-1n,discard:false,pes:{pid,streamType:-1,stream,state:'skip',dataIndex:0,flags:0,pesPacketLength:0,pesHeaderSize:0,streamId:0,pts:NOPTS,dts:NOPTS,tsPacketPos:0n,header:new Uint8Array(9+255),buffer:null}};this.filters.set(pid,filter);
   }
   if(filter.pes.streamType!==streamType){filter.pes.streamType=streamType;this.setStreamInfo(stream,streamType);}
   while(p<descEnd){
    if(p+2>descEnd)break;const tag=section[p]!,len=section[p+1]!;if(p+2+len>descEnd)break;const body=section.subarray(p+2,p+2+len);p+=2+len;
    if((stream.codec==='unknown'||stream.codec==='bin_data'||stream.requestProbe>0)&&streamType===0x06&&DESC_TYPES[tag]){[stream.codec,stream.codecType]=DESC_TYPES[tag]!;stream.requestProbe=0;}
    if(tag===0x0a){
     // ISO_639_LANGUAGE_DESCRIPTOR: "lang,lang" metadata (not overwritten); audio_type sets dispositions, which are refused.
     let language='';for(let i=0;i+4<=body.length;i+=4){language+=String.fromCharCode(body[i]!,body[i+1]!,body[i+2]!)+',';if(body[i+3])unsupported('MPEG-TS ISO 639 audio_type dispositions are not supported');}
     if(language&&body[0]&&stream.language===null)stream.language=language.slice(0,-1).split('\0')[0]!;
    }
    else if(tag===0x05){if(streamType!==0x06)unsupported('MPEG-TS registration descriptors on elementary streams are not supported');}
    else if(tag===0x52||tag===0x02||tag===0x03||tag===0x06||tag===0x0e||tag===0x10||tag===0x11||tag===0x28||tag===0x2a){/* stream identifier, video/audio stream, alignment, maximum bitrate, multiplex buffer, STD, AVC descriptors: no libavformat effect for these codecs */}
    else if(!['dvb_teletext','dvb_subtitle','ac3','eac3','dts'].includes(stream.codec))unsupported(`MPEG-TS elementary stream descriptor 0x${tag.toString(16)} is not supported`);
   }
   p=descEnd;
  }
  if(!this.filters.has(pcrPid))this.filters.set(pcrPid,{type:'pcr',pid:pcrPid,lastCc:-1,lastPcr:-1n,discard:false});
 }
 /** mpegts_set_stream_info: ISO, MISC tables; probing requests. */
 private setStreamInfo(stream:TsStream,streamType:number){
  stream.streamType=streamType;stream.codec='data';stream.codecType='data';stream.requestProbe=0;
  const iso=ISO_TYPES[streamType];if(iso)[stream.codec,stream.codecType]=iso;
  if(streamType===0x04||streamType===0x0f)stream.requestProbe=50;
  // PRIVATE_DATA: request_probe AVPROBE_SCORE_STREAM_RETRY, then bin_data with request_probe 5 until the content probe decides.
  if(streamType===0x06){stream.codec='bin_data';stream.codecType='data';stream.requestProbe=5;}
  // HDMV_types for an HDMV/HDPR program (checked before MISC_types); only STREAM_TYPE_BLURAY_AUDIO_PCM_BLURAY is mapped here,
  // the types it shares with MISC_types resolve the same way below.
  if(!iso&&streamType===0x80&&(this.programRegistration===0x564d4448||this.programRegistration===0x52504448)){stream.codec='pcm_bluray';stream.codecType='audio';return;}
  if(!iso&&MISC_TYPES[streamType])[stream.codec,stream.codecType]=MISC_TYPES[streamType]!;
  if(!iso&&!MISC_TYPES[streamType]&&streamType!==0x06)stream.codec='unknown';
 }
 private newPesPacket(pes:PesContext):TsRawPacket{
  const data=pes.buffer!.slice(0,pes.dataIndex);
  if(pes.pesPacketLength&&pes.pesHeaderSize+pes.dataIndex!==pes.pesPacketLength+PES_START_SIZE)pes.flags|=2;
  const packet:TsRawPacket={streamIndex:pes.stream!.index,data,pts:pes.pts,dts:pes.dts,pos:pes.tsPacketPos,flags:pes.flags,streamId:pes.streamId};
  pes.buffer=null;pes.pts=NOPTS;pes.dts=NOPTS;pes.dataIndex=0;pes.flags=0;
  return packet;
 }
 private emit(packet:TsRawPacket){if(this.pending)throw new MpegTsError('invalid-data','MPEG-TS demuxer emitted two packets at once');this.pending=packet;}
 /** mpegts_push_data */
 private pushData(pes:PesContext,buf:Uint8Array,start:number,end:number,isStart:boolean,pos:bigint){
  if(!this.reading)return;
  if(isStart){
   if(pes.state==='payload'&&pes.dataIndex>0){this.emit(this.newPesPacket(pes));this.stopParse=1;}
   else{pes.pts=NOPTS;pes.dts=NOPTS;pes.dataIndex=0;pes.flags=0;pes.buffer=null;}
   pes.state='header';pes.tsPacketPos=pos;
  }
  let p=start,size=end-start;
  while(size>0){
   switch(pes.state){
   case 'header':{
    const len=Math.min(PES_START_SIZE-pes.dataIndex,size);pes.header.set(buf.subarray(p,p+len),pes.dataIndex);pes.dataIndex+=len;p+=len;size-=len;
    if(pes.dataIndex===PES_START_SIZE){
     if(pes.header[0]===0&&pes.header[1]===0&&pes.header[2]===1){
      pes.streamId=pes.header[3]!;
      if(pes.stream!.discard||pes.streamId===0xbe){pes.state='skip';continue;}
      pes.pesPacketLength=(pes.header[4]!<<8)|pes.header[5]!;
      if(![0xbc,0xbf,0xf0,0xf1,0xff,0xf2,0xf8].includes(pes.streamId)){pes.state='pesheader';if(pes.stream!.codec==='unknown'&&!pes.stream!.requestProbe)pes.stream!.requestProbe=1;}
      else{pes.pesHeaderSize=6;pes.state='payload';pes.dataIndex=0;}
     }else{pes.state='skip';continue;}
    }
    break;}
   case 'pesheader':{
    const len=Math.min(PES_HEADER_SIZE-pes.dataIndex,size);if(len<0)throw new MpegTsError('invalid-data','Invalid MPEG-TS PES header');
    pes.header.set(buf.subarray(p,p+len),pes.dataIndex);pes.dataIndex+=len;p+=len;size-=len;
    if(pes.dataIndex===PES_HEADER_SIZE){pes.pesHeaderSize=pes.header[8]!+9;pes.state='pesheader_fill';}
    break;}
   case 'pesheader_fill':{
    const len=Math.min(pes.pesHeaderSize-pes.dataIndex,size);if(len<0)throw new MpegTsError('invalid-data','Invalid MPEG-TS PES header');
    pes.header.set(buf.subarray(p,p+len),pes.dataIndex);pes.dataIndex+=len;p+=len;size-=len;
    if(pes.dataIndex===pes.pesHeaderSize){
     const flags=pes.header[7]!;let r=9;pes.pts=NOPTS;pes.dts=NOPTS;
     if((flags&0xc0)===0x80){pes.pts=pes.dts=parsePesPts(pes.header,r);r+=5;}
     else if((flags&0xc0)===0xc0){pes.pts=parsePesPts(pes.header,r);r+=5;pes.dts=parsePesPts(pes.header,r);r+=5;}
     if(flags&1){const ext=pes.header[r++]!;let skip=(ext>>4)&0xb;skip+=skip&0x9;r+=skip;if((ext&0x41)===0x01&&r+2<=pes.pesHeaderSize&&(pes.header[r]!&0x7f)>0&&(pes.header[r+1]!&0x80)===0)unsupported('MPEG-TS PES extension 2 stream ids are not supported');}
     pes.state='payload';pes.dataIndex=0;
    }
    break;}
   case 'payload':{
    let maxPacketSize=this.maxPacketSize;
    if(pes.pesPacketLength&&pes.pesPacketLength+PES_START_SIZE>pes.pesHeaderSize){const payload=pes.pesPacketLength+PES_START_SIZE-pes.pesHeaderSize;if(payload>this.maxPacketSize)pes.pesPacketLength=0;else maxPacketSize=payload;}
    if(pes.dataIndex>0&&pes.dataIndex+size>maxPacketSize){this.emit(this.newPesPacket(pes));pes.pesPacketLength=0;maxPacketSize=this.maxPacketSize;this.stopParse=1;}
    else if(pes.dataIndex===0&&size>maxPacketSize)size=maxPacketSize;
    // buffer_pool_get(max_packet_size): grown on demand here, never beyond max_packet_size.
    if(!pes.buffer||pes.buffer.length<pes.dataIndex+size){const grown=new Uint8Array(Math.min(maxPacketSize,Math.max(pes.dataIndex+size,(pes.buffer?.length??0)*2,4096)));if(pes.buffer)grown.set(pes.buffer.subarray(0,pes.dataIndex));pes.buffer=grown;}
    pes.buffer.set(buf.subarray(p,p+size),pes.dataIndex);pes.dataIndex+=size;
    if(!this.stopParse&&pes.pesPacketLength&&pes.pesHeaderSize+pes.dataIndex===pes.pesPacketLength+PES_START_SIZE){this.stopParse=1;this.emit(this.newPesPacket(pes));pes.state='skip';}
    size=0;break;}
   case 'skip':size=0;break;
   }
  }
 }
 /** handle_packet */
 private handlePacket(packet:Uint8Array,pos:bigint){
  const pid=((packet[1]!<<8)|packet[2]!)&0x1fff,isStart=!!(packet[1]!&0x40);
  const filter=this.filters.get(pid);
  if(!filter){
   if(isStart&&pid!==0x1fff&&this.reading&&!this.skipChanges){const afc=(packet[3]!>>4)&3;let p=4;if(afc&2)p+=packet[4]!+1;if(afc&1&&p+3<188&&packet[p]===0&&packet[p+1]===0&&packet[p+2]===1)unsupported(`MPEG-TS PES data on PID 0x${pid.toString(16)} that the program map table does not list is not supported`);}
   return;
  }
  if(filter.discard)return;
  this.currentPid=pid;
  const afc=(packet[3]!>>4)&3;if(afc===0)return;
  if((packet[3]!&0xc0)&&(filter.type==='section'||filter.type==='pes'&&!filter.pes.stream!.discard))unsupported('Scrambled MPEG-TS packets (transport_scrambling_control) are not supported');
  const hasAdaptation=afc&2,hasPayload=afc&1,discontinuity=hasAdaptation&&packet[4]!==0&&(packet[5]!&0x80);
  const cc=packet[3]!&0xf,expected=hasPayload?(filter.lastCc+1)&0xf:filter.lastCc,ccOk=pid===0x1fff||!!discontinuity||filter.lastCc<0||expected===cc;
  filter.lastCc=cc;
  if(!ccOk&&filter.type==='pes')filter.pes.flags|=2;
  if(packet[1]!&0x80&&filter.type==='pes')filter.pes.flags|=2;
  let p=4;
  if(hasAdaptation){const pcr=parsePcr(packet);if(pcr!==null)filter.lastPcr=pcr;p+=packet[4]!+1;}
  if(p>=TS_PACKET_SIZE||!hasPayload)return;
  if(filter.type==='section'){
   if(isStart){const len=packet[p++]!;if(len>TS_PACKET_SIZE-p)return;if(len&&ccOk){this.writeSection(filter,packet,p,p+len,false);if(!this.filters.has(pid))return;}p+=len;if(p<TS_PACKET_SIZE)this.writeSection(filter,packet,p,TS_PACKET_SIZE,true);}
   else if(ccOk)this.writeSection(filter,packet,p,TS_PACKET_SIZE,false);
  }else if(filter.type==='pes')this.pushData(filter.pes,packet,p,TS_PACKET_SIZE,isStart,pos-BigInt(this.rawPacketSize));
 }
 /** read_packet with mpegts_resync. */
 private async readTsPacket():Promise<Uint8Array|null>{
  if(this.rawPacketSize===TS_DVHS_PACKET_SIZE)this.reader.seek(this.reader.tell()+4n);
  for(;;){
   const data=await this.reader.read(TS_PACKET_SIZE);if(data.length!==TS_PACKET_SIZE)return null;
   if(data[0]===SYNC_BYTE)return data;
   if(!await this.resync(data))return null;
  }
 }
 private async resync(current:Uint8Array):Promise<boolean>{
  const pos=this.reader.tell();
  if(current[0]===0x80&&current[12]===SYNC_BYTE&&pos>=BigInt(TS_PACKET_SIZE)){this.reader.seek(pos+12n-BigInt(TS_PACKET_SIZE));return true;}
  const back=BigInt(this.rawPacketSize)<pos?BigInt(this.rawPacketSize):pos;this.reader.seek(pos-back);
  for(let i=0;i<MAX_RESYNC_SIZE;i++){
   const c=await this.reader.read(1);if(!c.length)return false;
   if(c[0]===SYNC_BYTE){this.reader.seek(this.reader.tell()-1n);const at=this.reader.tell(),size=await this.packetSize();if(size>0&&size!==this.rawPacketSize)unsupported('MPEG-TS packet size changes are not supported');this.reader.seek(at);return true;}
  }
  throw new MpegTsError('invalid-data','max resync size reached, could not find sync byte');
 }
 private finishedPacket(){const skip=this.rawPacketSize===TS_DVHS_PACKET_SIZE?0:this.rawPacketSize-TS_PACKET_SIZE;if(skip>0)this.reader.seek(this.reader.tell()+BigInt(skip));}
 /** handle_packets; returns 'eof' at end of input. */
 private async handlePackets(limit:number):Promise<'ok'|'again'|'eof'>{
  if(this.reader.tell()!==this.lastPos){
   for(const filter of this.filters.values()){
    if(filter.type==='pes'){filter.pes.buffer=null;filter.pes.dataIndex=0;filter.pes.state='skip';}
    else if(filter.type==='section')filter.lastVer=-1;
    filter.lastCc=-1;filter.lastPcr=-1n;
   }
  }
  this.stopParse=0;let count=0,result:'ok'|'again'|'eof'='ok';
  for(;;){
   count++;this.limits.signal.throwIfAborted();
   if(limit!==0&&count>=limit||this.stopParse>1){result='again';break;}
   if(this.stopParse>0)break;
   const packet=await this.readTsPacket();if(!packet){result='eof';break;}
   this.handlePacket(packet,this.reader.tell());this.finishedPacket();
  }
  this.lastPos=this.reader.tell();return result;
 }
 /** mpegts_read_packet: the next reassembled PES packet, or null at the end. */
 async readPacket():Promise<TsRawPacket|null>{
  this.reading=true;this.pending=null;
  const result=await this.handlePackets(0);
  if(result==='eof'&&!this.pending){
   const pids=[...this.filters.keys()].sort((a,b)=>a-b);
   for(const pid of pids){const filter=this.filters.get(pid)!;if(filter.type==='pes'&&filter.pes.state==='payload'&&filter.pes.dataIndex>0){this.emit(this.newPesPacket(filter.pes));filter.pes.state='skip';break;}}
  }
  const packet=this.pending;this.pending=null;return packet;
 }
}
/** parse_pcr: the 27 MHz PCR (base * 300 + extension), or null. */
export function parsePcr(packet:Uint8Array):bigint|null{
 const afc=(packet[3]!>>4)&3;if(afc<=1)return null;let len=packet[4]!;if(len===0)return null;const flags=packet[5]!;len--;if(!(flags&0x10)||len<6)return null;
 const v=BigInt(((packet[6]!<<24)|(packet[7]!<<16)|(packet[8]!<<8)|packet[9]!)>>>0),high=(v<<1n)|BigInt(packet[10]!>>7),low=BigInt(((packet[10]!&1)<<8)|packet[11]!);
 return high*300n+low;
}
