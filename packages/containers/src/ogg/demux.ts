// SPDX-License-Identifier: LGPL-2.1-or-later
// Ogg demuxer: a port of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/oggdec.c
// (ogg_read_page, ogg_packet, ogg_read_header, ogg_get_length with ogg_save/ogg_restore/ogg_reset, ogg_calc_pts,
// ogg_read_packet, ogg_probe) with the codec parsers of oggparseflac.c, oggparsevorbis.c, oggparseopus.c and
// oggparseskeleton.c, plus ff_vorbis_comment. Over an in-memory file it yields the stream parameters after
// ogg_read_header and every packet av_read_packet returns, with its side data. Codecs, chained streams and features
// outside the scoped FLAC/Vorbis/Opus subset are refused by name (OggDemuxError 'unsupported'), never approximated.
// See ../../NOTICE-OGG; oggparsevorbis.c carries the MIT notice retained in ../../COPYING.MIT.oggparsevorbis.
import {oggCrc} from './xiph.js';
import {createVorbisParser,resetVorbisParser,vorbisPacketDuration,VORBIS_FLAG_COMMENT,VORBIS_FLAG_HEADER,VORBIS_FLAG_SETUP} from './vorbis-parser.js';
import type {VorbisParser} from './vorbis-parser.js';
import {OggDict,DICT_APPEND,byteString,byteStrcasecmp,packDictionary,vorbisMetadataConv} from './dict.js';
import {xiphLacing} from './xiph.js';

export class OggDemuxError extends Error {
  /** eof: avformat_open_input failed with AVERROR_EOF (the headers or the first data packet ran past the end). */
  constructor(readonly code:'invalid-data'|'unsupported'|'resource-limit',message:string,readonly eof=false){super(message);}
}
const unsupported=(message:string):never=>{throw new OggDemuxError('unsupported',message);};

const MAX_PAGE_SIZE=65307,PADDING=64;
const NOPTS=-(1n<<63n),INT64_MAX=(1n<<63n)-1n,U64=(1n<<64n)-1n,NOGRANULE=U64;
const FLAG_CONT=1,FLAG_BOS=2,FLAG_EOS=4;
export const OGG_PKT_FLAG_KEY=1,OGG_PKT_FLAG_CORRUPT=2;
const AVERROR_EOF=-541478725,FAILED=-2;

/** The codecs of oggdec.c's ogg_codecs table (in its order); only flac, vorbis, opus and skeleton are ported. */
const CODECS:readonly {readonly name:string;readonly magic:string}[]=[
  {name:'skeleton',magic:'fishead\0'},{name:'dirac',magic:'BBCD\0'},{name:'speex',magic:'Speex   '},{name:'vorbis',magic:'\x01vorbis'},
  {name:'theora',magic:'\x80theora'},{name:'flac',magic:'\x7fFLAC'},{name:'opus',magic:'OpusHead'},{name:'vp8',magic:'OVP80'},
  {name:'old_dirac',magic:'KW-DIRAC'},{name:'old_flac',magic:'fLaC'},{name:'ogm_video',magic:'\x01video'},{name:'ogm_audio',magic:'\x01audio'},
  {name:'ogm_text',magic:'\x01text'},{name:'ogm_old',magic:'\x01Direct Show Samples embedded in Ogg'},
];
export type OggCodec='flac'|'vorbis'|'opus'|'skeleton';
const GRANULE_IS_START=false;

export interface OggSideData {readonly type:'skip-samples'|'strings-metadata'|'new-extradata';readonly data:Uint8Array}
/** One packet as ogg_read_packet returns it (before demux.c's parser and timestamp filling). */
export interface OggPacket {
  readonly stream:number;readonly data:Uint8Array;readonly pts:bigint|null;readonly dts:bigint|null;readonly duration:bigint;
  readonly flags:number;readonly pos:bigint;readonly sideData:readonly OggSideData[];
}
/** The AVStream fields ogg_read_header (with ogg_get_length) and the packet parsers leave. */
export interface OggStream {
  readonly index:number;readonly serial:number;readonly codec:OggCodec;readonly kind:'audio'|'data';
  readonly timeBase:{readonly num:bigint;readonly den:bigint};
  readonly sampleRate:number;readonly channels:number;readonly bitRate:bigint;readonly initialPadding:number;readonly seekPreroll:number;
  readonly extradata:Uint8Array|null;
  /** Stream metadata (byte strings) in av_dict order. */
  readonly metadata:readonly {readonly key:string;readonly value:string}[];
  readonly startTime:bigint|null;readonly duration:bigint|null;
  /** os->nb_header and the codec's expected count (the "Headers mismatch" warning when fewer). */
  readonly headers:number;readonly expectedHeaders:number;
}
export interface OggFile {readonly streams:readonly OggStream[];readonly packets:readonly OggPacket[];readonly dataOffset:bigint;readonly size:bigint}

/** ogg_probe: "OggS" followed by a version byte <= 7 at the start of the buffer (5 bytes compared, the NUL included). */
export function oggProbeScore(head:Uint8Array):number{
  return head.length>=6&&head[0]===0x4f&&head[1]===0x67&&head[2]===0x67&&head[3]===0x53&&head[4]===0&&head[5]!<=7?100:0;
}

interface OpusPrivate {kind:'opus';needComments:number;preSkip:number;curDts:bigint}
interface VorbisPrivate {kind:'vorbis';len:[number,number,number];packet:[Uint8Array|null,Uint8Array|null,Uint8Array|null];vp:VorbisParser|null;finalPts:bigint;finalDuration:bigint}
interface Stream {
  buf:Uint8Array;bufpos:number;pstart:number;psize:number;pflags:number;pduration:bigint;serial:number;
  granule:bigint;startGranule:bigint;lastpts:bigint;lastdts:bigint;syncPos:bigint;pagePos:bigint;flags:number;
  codec:string|null;header:number;nsegs:number;segp:number;segments:Uint8Array;incomplete:boolean;pageEnd:boolean;
  gotStart:number;gotData:boolean;nbHeader:number;startTrimming:number;endTrimming:number;
  newMetadata:Uint8Array|null;newExtradata:Uint8Array|null;priv:OpusPrivate|VorbisPrivate|null;
}
/** AVStream fields. */
interface AvStream {
  type:'audio'|'data'|'unknown';codecId:OggCodec|null;tbNum:bigint;tbDen:bigint;sampleRate:number;channels:number;bitRate:bigint;
  initialPadding:number;seekPreroll:number;extradata:Uint8Array|null;metadata:OggDict;startTime:bigint;duration:bigint;
}
interface State {pos:number;curidx:number;streams:Stream[]}

function cloneStream(stream:Stream):Stream{return {...stream,buf:stream.buf,segments:stream.segments.slice()};}

export interface OggDemuxOptions {
  /** Largest number of packets kept (each also costs its payload). */
  readonly maxPackets?:number;
  readonly signal?:AbortSignal;
}

/** Demuxes a whole Ogg file held in memory: header parsing, the duration pass and every packet. */
export function demuxOgg(file:Uint8Array,options:OggDemuxOptions={}):OggFile{
  return new Demuxer(file,options).run();
}

class Demuxer {
  pos=0;eof=false;streams:Stream[]=[];av:AvStream[]=[];curidx=-1;headers=false;pagePos=-1n;dataOffset=0n;
  saved:State[]=[];
  constructor(readonly file:Uint8Array,readonly options:OggDemuxOptions){}

  // --- AVIOContext over the in-memory file ---
  readByte():number{if(this.pos>=this.file.length){this.eof=true;this.pos++;return 0;}return this.file[this.pos++]!;}
  read(length:number):Uint8Array{const start=Math.min(this.pos,this.file.length),end=Math.min(this.file.length,this.pos+length);this.pos=Math.max(this.pos,end);if(end-start<length)this.eof=true;return this.file.subarray(start,end);}
  seek(position:number):void{this.pos=position;this.eof=false;}

  /** ogg_read_page; returns 0 with sid set (-1 for a skipped page) or a negative error. */
  readPage(probing:boolean):{ret:number;sid:number}{
    const sync=new Uint8Array(4);let sp=0,i=0;
    if(this.pos+4>this.file.length){this.pos=this.file.length;return {ret:AVERROR_EOF,sid:-1};}
    sync.set(this.read(4));
    do{
      if(sync[sp&3]===0x4f&&sync[(sp+1)&3]===0x67&&sync[(sp+2)&3]===0x67&&sync[(sp+3)&3]===0x53)break;
      if(!i&&this.pagePos>0n){sync.fill(0);this.seek(Number(this.pagePos)+4);this.pagePos=-1n;}
      const c=this.readByte();
      if(this.eof)return {ret:AVERROR_EOF,sid:-1};
      sync[sp++&3]=c;
    }while(i++<MAX_PAGE_SIZE);
    if(i>=MAX_PAGE_SIZE)return {ret:-1094995529,sid:-1};
    const startPos=this.pos,headerStart=this.pos-4;
    const version=this.readByte(),flags=this.readByte();
    let gp=0n;for(let k=0;k<8;k++)gp|=BigInt(this.readByte())<<BigInt(8*k);
    let serial=0;for(let k=0;k<4;k++)serial+=this.readByte()*2**(8*k);
    for(let k=0;k<4;k++)this.readByte();
    // avio_rb32 against ffio_get_checksum's byte order: the standard CRC stored little-endian.
    const crcAt=this.pos;let crc=0;for(let k=0;k<4;k++)crc+=this.readByte()*2**(8*k);
    const nsegs=this.readByte(),pagePos=BigInt(this.pos-27);
    const segments=this.read(nsegs);
    if(segments.length<nsegs)return {ret:AVERROR_EOF,sid:-1};
    let size=0;for(const segment of segments)size+=segment;
    const data=this.read(size);
    if(data.length<size)return {ret:AVERROR_EOF,sid:-1};
    // The checksum covers the page with its CRC field read as zero.
    let computed=oggCrc(this.file,0,headerStart,Math.min(crcAt,this.file.length));
    computed=oggCrc(new Uint8Array(4),computed);
    computed=oggCrc(this.file,computed,Math.min(crcAt+4,this.file.length),Math.min(this.pos,this.file.length));
    if(((crc^computed)>>>0)!==0||version){this.seek(startPos);return {ret:0,sid:-1};}
    let idx=this.streams.findIndex(stream=>stream.serial===serial);
    if(idx<0){
      if(this.streams.some(stream=>stream.gotData)){
        // ogg_replace_stream: a chained (track switch) or late logical stream.
        if(probing)return {ret:-1,sid:-1};
        unsupported('Chained Ogg streams (a new logical bitstream after data packets) are not implemented');
      }
      // ogg_new_stream fails with AVERROR_BUG between ogg_save and ogg_restore.
      if(this.saved.length)return {ret:-1,sid:-1};
      idx=this.newStream(serial);
    }
    const os=this.streams[idx]!;
    if(os.buf.length-os.bufpos<size+PADDING){const grown=new Uint8Array(Math.max(os.buf.length*2,os.bufpos+size+PADDING));grown.set(os.buf.subarray(0,os.bufpos));os.buf=grown;}
    else if(this.saved.length){const copy=new Uint8Array(os.buf.length);copy.set(os.buf.subarray(0,os.bufpos));os.buf=copy;}
    os.buf.set(data,os.bufpos);
    this.pagePos=pagePos;os.pagePos=pagePos;os.nsegs=nsegs;os.segp=0;os.gotData=!(flags&FLAG_BOS);os.bufpos+=size;os.granule=gp;os.flags=flags;
    os.segments=new Uint8Array(255);os.segments.set(segments);
    os.buf.fill(0,os.bufpos,os.bufpos+PADDING);
    if(flags&FLAG_CONT||os.incomplete){
      if(!os.psize){
        while(os.segp<os.nsegs){const seg=os.segments[os.segp++]!;os.pstart+=seg;if(seg<255)break;}
        os.syncPos=os.pagePos;
      }
    }else{os.psize=0;os.syncPos=os.pagePos;}
    return {ret:0,sid:idx};
  }

  newStream(serial:number):number{
    const idx=this.streams.length;
    this.streams.push({buf:new Uint8Array(MAX_PAGE_SIZE+PADDING),bufpos:0,pstart:0,psize:0,pflags:0,pduration:0n,serial,granule:0n,startGranule:NOGRANULE,lastpts:0n,lastdts:0n,
      syncPos:0n,pagePos:0n,flags:0,codec:null,header:-1,nsegs:0,segp:0,segments:new Uint8Array(255),incomplete:false,pageEnd:false,gotStart:0,gotData:false,nbHeader:0,
      startTrimming:0,endTrimming:0,newMetadata:null,newExtradata:null,priv:null});
    this.av.push({type:'unknown',codecId:null,tbNum:1n,tbDen:1000000n,sampleRate:0,channels:0,bitRate:0n,initialPadding:0,seekPreroll:0,extradata:null,metadata:new OggDict(),startTime:NOPTS,duration:NOPTS});
    return idx;
  }

  findCodec(buf:Uint8Array,size:number):string|null{
    for(const codec of CODECS){if(size>=codec.magic.length&&[...codec.magic].every((char,k)=>buf[k]===char.charCodeAt(0)))return codec.name;}
    return null;
  }

  /** ogg_packet; sets the packet location when a data packet is complete. */
  packet():{ret:number;sid:number;dstart:number;dsize:number;fpos:bigint}{
    let idx:number,os:Stream,complete=false,segp=0,psize=0;
    const none={ret:0,sid:-1,dstart:0,dsize:0,fpos:0n};
    do{
      idx=this.curidx;
      while(idx<0){const page=this.readPage(false);if(page.ret<0)return {...none,ret:page.ret};idx=page.sid;}
      os=this.streams[idx]!;
      if(!os.codec){
        if(os.header<0){
          os.codec=this.findCodec(os.buf,os.bufpos);
          if(!os.codec)unsupported('Ogg logical stream with an unknown codec (no ogg_codecs magic) is not implemented');
          if(!['flac','vorbis','opus','skeleton'].includes(os.codec!))unsupported(`Ogg ${os.codec} streams are not implemented (only FLAC, Vorbis and Opus audio, with an optional skeleton)`);
        }else return none;
      }
      segp=os.segp;psize=os.psize;
      while(os.segp<os.nsegs){const ss=os.segments[os.segp++]!;os.psize+=ss;if(ss<255){complete=true;break;}}
      if(!complete&&os.segp===os.nsegs){this.curidx=-1;os.incomplete=!!os.psize;}
    }while(!complete);
    this.curidx=idx;os.incomplete=false;
    let result=none;
    if(os.header){
      const ret=this.codecHeader(idx);
      if(ret<0)return {...none,ret:FAILED};
      os.header=ret;
      if(!os.header){
        os.segp=segp;os.psize=psize;this.headers=true;
        if(!this.dataOffset)this.dataOffset=os.syncPos;
        for(const cur of this.streams)if(cur.incomplete&&cur.syncPos<this.dataOffset)this.dataOffset=cur.syncPos;
      }else{os.nbHeader++;os.pstart+=os.psize;os.psize=0;}
    }else{
      os.pflags=0;os.pduration=0n;
      const ret=this.codecPacket(idx);
      if(ret<0)return {...none,ret:FAILED};
      if(!ret)result={ret:0,sid:idx,dstart:os.pstart,dsize:os.psize,fpos:os.syncPos};
      os.pstart+=os.psize;os.psize=0;
      if(os.pstart===os.bufpos)os.bufpos=os.pstart=0;
      os.syncPos=os.pagePos;
    }
    os.pageEnd=true;
    for(let i=os.segp;i<os.nsegs;i++)if(os.segments[i]!<255){os.pageEnd=false;break;}
    if(os.segp===os.nsegs)this.curidx=-1;
    return result;
  }

  // --- ogg_save / ogg_restore / ogg_reset ---
  save():void{this.saved.push({pos:this.pos,curidx:this.curidx,streams:this.streams.map(cloneStream)});for(const os of this.streams){os.newMetadata=null;os.newExtradata=null;}}
  restore():void{
    const state=this.saved.pop()!;
    this.seek(state.pos);this.pagePos=-1n;this.curidx=state.curidx;
    // Streams created in between (only possible while probing the end) are dropped with their AVStreams untouched.
    this.streams=state.streams;
  }
  reset():void{
    const startPos=BigInt(this.pos);
    for(const os of this.streams){
      os.bufpos=0;os.pstart=0;os.psize=0;os.granule=U64;os.lastpts=NOPTS;os.lastdts=NOPTS;os.syncPos=-1n;os.pagePos=0n;os.nsegs=0;os.segp=0;os.incomplete=false;os.gotData=false;
      if(startPos<=this.dataOffset)os.lastpts=0n;
      os.startTrimming=0;os.endTrimming=0;os.newMetadata=null;os.newExtradata=null;
    }
    this.pagePos=-1n;this.curidx=-1;
  }

  /** ogg_gptopts without a codec gptopts: the granule, or no timestamp above INT64_MAX. */
  gptopts(gp:bigint):bigint{const pts=gp&U64;return pts>INT64_MAX&&pts!==(1n<<63n)?NOPTS:BigInt.asIntN(64,pts);}

  /** ogg_get_length. */
  getLength():void{
    const size=this.file.length,end=size>MAX_PAGE_SIZE?size-MAX_PAGE_SIZE:0;
    let streamsLeft=0;
    this.save();this.seek(end);this.pagePos=-1n;
    for(;;){
      const page=this.readPage(true);if(page.ret)break;
      const i=page.sid;
      if(i>=0){
        const os=this.streams[i]!,st=this.av[i]!;
        if(os.granule!==U64&&os.granule!==0n&&os.codec){
          st.duration=this.gptopts(os.granule);
          if(st.startTime!==NOPTS){st.duration-=st.startTime;streamsLeft-=os.gotStart===-1?1:0;os.gotStart=1;}
          else if(!os.gotStart){os.gotStart=-1;streamsLeft++;}
        }
      }
    }
    // ogg_restore copies ogg->streams back from the state saved before this pass, so the got_start flags set here are
    // lost, as upstream loses them.
    this.restore();
    this.save();
    this.seek(Number(this.dataOffset));this.reset();
    while(streamsLeft>0){
      const result=this.packet();
      if(result.ret)break;
      const i=result.sid;if(i<0)continue;
      const pts=this.calcPts(i,false).pts,st=this.av[i]!,os=this.streams[i]!;
      if(st.duration===NOPTS)continue;
      if(pts!==NOPTS&&st.startTime===NOPTS&&!os.gotStart){st.duration-=pts;os.gotStart=1;streamsLeft--;}
      else if(st.startTime!==NOPTS&&!os.gotStart){os.gotStart=1;streamsLeft--;}
    }
    this.restore();
  }

  /** ogg_calc_pts. */
  calcPts(idx:number,wantDts:boolean):{pts:bigint;dts:bigint}{
    const os=this.streams[idx]!;let pts=NOPTS,dts=NOPTS;
    if(os.lastpts!==NOPTS){pts=os.lastpts;os.lastpts=NOPTS;}
    if(os.lastdts!==NOPTS){if(wantDts)dts=os.lastdts;os.lastdts=NOPTS;}
    if(os.pageEnd&&os.granule!==U64){
      if(GRANULE_IS_START)pts=this.gptopts(os.granule);
      // ogg_gptopts stores the raw granule as the dts before it rejects a pts above INT64_MAX.
      else{os.lastpts=this.gptopts(os.granule);os.lastdts=BigInt.asIntN(64,os.granule);}
      os.granule=U64;
    }
    return {pts,dts};
  }

  run():OggFile{
    this.curidx=-1;
    do{
      const result=this.packet();
      if(result.ret===AVERROR_EOF)throw new OggDemuxError('invalid-data','End of file',true);
      if(result.ret<0)throw new OggDemuxError('invalid-data',result.ret===FAILED?'Ogg header processing failed':'Invalid data found when processing input');
    }while(!this.headers);
    this.streams.forEach((os,i)=>{
      if(os.header<0)unsupported(`Ogg stream ${i} whose header packets never completed is not implemented`);
      const expected=this.expectedHeaders(os.codec);
      if(os.codec&&os.nbHeader<expected){/* "Headers mismatch" is a warning; the default error_recognition does not explode. */}
      if(os.startGranule!==NOGRANULE){const start=this.gptopts(os.startGranule);os.lastpts=start;this.av[i]!.startTime=start;}
    });
    this.getLength();
    const packets:OggPacket[]=[],max=this.options.maxPackets??Number.MAX_SAFE_INTEGER;
    for(;;){
      this.options.signal?.throwIfAborted();
      let result;
      do{result=this.packet();if(result.ret<0)break;}while(result.sid<0);
      if(result.ret===FAILED)unsupported('An Ogg packet the codec parser rejects mid-stream (Native ends demuxing there with an error) is not implemented');
      if(result.ret<0)break;
      const idx=result.sid,os=this.streams[idx]!;
      const {pts,dts}=this.calcPts(idx,true);
      const sideData:OggSideData[]=[];
      if(os.startTrimming||os.endTrimming){const skip=new Uint8Array(10),view=new DataView(skip.buffer);view.setUint32(0,os.startTrimming>>>0,true);view.setUint32(4,os.endTrimming>>>0,true);sideData.push({type:'skip-samples',data:skip});os.startTrimming=0;os.endTrimming=0;}
      if(os.newMetadata){sideData.push({type:'strings-metadata',data:os.newMetadata});os.newMetadata=null;}
      if(os.newExtradata){sideData.push({type:'new-extradata',data:os.newExtradata});os.newExtradata=null;}
      if(packets.length>=max)throw new OggDemuxError('resource-limit','Ogg packet budget exceeded');
      packets.push({stream:idx,data:os.buf.slice(result.dstart,result.dstart+result.dsize),pts:pts===NOPTS?null:pts,dts:dts===NOPTS?null:dts,duration:os.pduration,flags:os.pflags,pos:result.fpos,sideData});
    }
    const streams:OggStream[]=this.streams.map((os,index)=>{
      const st=this.av[index]!;
      if(!st.codecId||st.type==='unknown')return unsupported(`Ogg stream ${index} has no recognized codec parameters`);
      return {index,serial:os.serial,codec:st.codecId,kind:st.type==='audio'?'audio':'data',timeBase:{num:st.tbNum,den:st.tbDen},sampleRate:st.sampleRate,channels:st.channels,bitRate:st.bitRate,
        initialPadding:st.initialPadding,seekPreroll:st.seekPreroll,extradata:st.extradata,metadata:st.metadata.entries.map(entry=>({...entry})),startTime:st.startTime===NOPTS?null:st.startTime,
        duration:st.duration===NOPTS?null:st.duration,headers:os.nbHeader,expectedHeaders:this.expectedHeaders(os.codec)};
    });
    return {streams,packets,dataOffset:this.dataOffset,size:BigInt(this.file.length)};
  }

  expectedHeaders(codec:string|null):number{return codec==='flac'?2:codec==='vorbis'?3:codec==='opus'?1:0;}

  setPtsInfo(st:AvStream,num:bigint,den:bigint):void{
    // avpriv_set_pts_info reduces the time base.
    let a=num,b=den;while(b){[a,b]=[b,a%b];}
    st.tbNum=num/a;st.tbDen=den/a;
  }

  // --- codec header/packet callbacks ---
  codecHeader(idx:number):number{
    switch(this.streams[idx]!.codec){
      case 'flac':return this.flacHeader(idx);
      case 'vorbis':return this.vorbisHeader(idx);
      case 'opus':return this.opusHeader(idx);
      case 'skeleton':return this.skeletonHeader(idx);
    }
    return unsupported('Unsupported Ogg codec');
  }
  codecPacket(idx:number):number{
    switch(this.streams[idx]!.codec){
      case 'flac':return this.flacPacket(idx);
      case 'vorbis':return this.vorbisPacket(idx);
      case 'opus':return this.opusPacket(idx);
    }
    return 0;
  }
  packetBytes(os:Stream):Uint8Array{return os.buf.subarray(os.pstart,os.pstart+os.psize);}

  /** ff_vorbis_comment over buf (the comment payload after its codec prefix); returns the update count or -1. */
  vorbisComment(dict:OggDict,buf:Uint8Array):{updates:number;dict:OggDict}|null{
    const size=buf.length;
    if(size<8)return null;
    const view=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    let p=0;const vendor=view.getInt32(p,true);p+=4;
    if(size-p-4<vendor||vendor<0)return null;
    p+=vendor;let n=view.getUint32(p,true);p+=4;let updates=0;
    while(size-p>=4&&n>0){
      const s=view.getInt32(p,true);p+=4;
      if(size-p<s||s<0)break;
      const entry=buf.subarray(p,p+s),equals=entry.indexOf(0x3d);
      if(equals>=0){
        const tl=equals,vl=s-tl-1;
        if(tl&&vl){
          const cut=(bytes:Uint8Array)=>{const zero=bytes.indexOf(0);return byteString(zero<0?bytes:bytes.subarray(0,zero));};
          const key=cut(entry.subarray(0,tl)),value=cut(entry.subarray(tl+1));
          if(byteStrcasecmp(key,'METADATA_BLOCK_PICTURE')===0)unsupported('Ogg METADATA_BLOCK_PICTURE comments (attached pictures) are not implemented');
          if(key.length>=9&&byteStrcasecmp(key.slice(0,7),'CHAPTER')===0)unsupported('Ogg CHAPTERxxx comments (chapters) are not implemented');
          if(/^REPLAYGAIN_/i.test(key))unsupported('Ogg REPLAYGAIN_* comments (replay gain side data) are not implemented');
          updates++;
          if(dict.get(key)!==null)dict.set(key,';',DICT_APPEND);
          dict.set(key,value,DICT_APPEND);
        }
      }
      p+=s;n--;
    }
    return {updates,dict:vorbisMetadataConv(dict,'demux')};
  }
  /** ff_vorbis_stream_comment. */
  streamComment(idx:number,buf:Uint8Array):number{
    const st=this.av[idx]!,result=this.vorbisComment(st.metadata,buf);
    if(!result)return -1;
    st.metadata=result.dict;return result.updates;
  }
  /** ff_vorbis_update_metadata. */
  updateMetadata(idx:number,buf:Uint8Array):number{
    const st=this.av[idx]!,os=this.streams[idx]!;
    st.metadata=new OggDict();
    const ret=this.streamComment(idx,buf);
    if(ret<0)return ret;
    os.newMetadata=packDictionary(st.metadata);
    return ret;
  }

  flacHeader(idx:number):number{
    const os=this.streams[idx]!,st=this.av[idx]!,buf=this.packetBytes(os);
    if(os.buf[os.pstart]===0xff)return 0;
    const mdt=(buf[0]??0)&0x7f;
    if(mdt===0x7f){
      if(buf.length-1<4+4+4+4+34)return -1;
      if(buf[5]!==1)return -1;
      const header=((buf[13]!<<24)|(buf[14]!<<16)|(buf[15]!<<8)|buf[16]!)>>>0;
      if(header!==34)return -1;
      st.type='audio';st.codecId='flac';
      st.extradata=buf.slice(17,51);
      const rate=((st.extradata[10]!<<16)|(st.extradata[11]!<<8)|st.extradata[12]!)>>4;
      if(!rate)return -1;
      this.setPtsInfo(st,1n,BigInt(rate));
    }else if(mdt===4){
      this.streamComment(idx,buf.subarray(4));
    }
    return 1;
  }
  flacPacket(idx:number):number{
    const os=this.streams[idx]!,buf=this.packetBytes(os);
    if(os.psize>5&&buf[0]===0x7f&&buf[1]===0x46&&buf[2]===0x4c&&buf[3]===0x41&&buf[4]===0x43)return unsupported('In-band Ogg FLAC header packets (a restarted stream) are not implemented');
    if(os.psize>0&&(buf[0]!&0x7f)===4)return unsupported('In-band Ogg FLAC Vorbis comment packets (metadata updates) are not implemented');
    return 0;
  }

  opusHeader(idx:number):number{
    const os=this.streams[idx]!,buf=this.packetBytes(os);
    if(!os.priv)os.priv={kind:'opus',needComments:0,preSkip:0,curDts:0n};
    const priv=os.priv as OpusPrivate;
    if(os.flags&FLAG_BOS)return this.parseOpusHeader(idx,buf);
    if(priv.needComments){
      if(os.psize<8||String.fromCharCode(...buf.subarray(0,8))!=='OpusTags')return -1;
      this.streamComment(idx,buf.subarray(8));
      priv.needComments--;return 1;
    }
    return 0;
  }
  parseOpusHeader(idx:number,buf:Uint8Array):number{
    const os=this.streams[idx]!,st=this.av[idx]!,priv=os.priv as OpusPrivate;
    if(buf.length<19||(buf[8]!&0xf0)!==0)return -1;
    st.type='audio';st.codecId='opus';
    const channels=buf[9]!;
    if(st.channels&&channels!==st.channels)return unsupported('Opus channel changes are not implemented');
    st.channels=channels;
    priv.preSkip=buf[10]!|(buf[11]!<<8);st.initialPadding=priv.preSkip;os.startTrimming=priv.preSkip;
    st.extradata=buf.slice();
    st.sampleRate=48000;st.seekPreroll=3840;this.setPtsInfo(st,1n,48000n);
    priv.needComments=1;
    return 1;
  }
  opusDuration(buf:Uint8Array,size:number):number{
    const toc=buf[0]??0,config=toc>>3,count=toc&3;
    const frameSize=config<12?Math.max(480,960*(config&3)):config<16?480<<(config&1):120<<(config&3);
    let frames=1;
    if(count===3){if(size<2)return -1;frames=(buf[1]??0)&0x3f;}
    else if(count)frames=2;
    return frameSize*frames;
  }
  opusPacket(idx:number):number{
    const os=this.streams[idx]!,st=this.av[idx]!,priv=os.priv as OpusPrivate,packet=this.packetBytes(os);
    if(!os.psize)return -1;
    if(os.granule>(1n<<62n))return -1;
    if(os.psize>8&&String.fromCharCode(...packet.subarray(0,8))==='OpusHead')return unsupported('In-band Opus header packets (a restarted stream) are not implemented');
    if(os.psize>8&&String.fromCharCode(...packet.subarray(0,8))==='OpusTags')return unsupported('In-band OpusTags packets (metadata updates) are not implemented');
    if((!os.lastpts||os.lastpts===NOPTS)&&!(os.flags&FLAG_EOS)){
      let duration=0,seg=os.segp;
      const d=this.opusDuration(packet,os.psize);
      if(d<0){os.pflags|=OGG_PKT_FLAG_CORRUPT;return 0;}
      duration+=d;
      let last=os.pstart+os.psize,next=last;
      for(;seg<os.nsegs;seg++){
        next+=os.segments[seg]!;
        if(os.segments[seg]!<255&&next!==last){const dd=this.opusDuration(os.buf.subarray(last),next-last);if(dd>0)duration+=dd;last=next;}
      }
      os.lastpts=os.lastdts=BigInt.asIntN(64,os.granule-BigInt(duration));
    }
    const ret=this.opusDuration(packet,os.psize);
    if(ret<0)return -1;
    os.pduration=BigInt(ret);
    if(os.lastpts!==NOPTS){
      if(st.startTime===NOPTS)st.startTime=os.lastpts;
      os.lastpts-=BigInt(priv.preSkip);priv.curDts=os.lastdts=os.lastpts;
    }
    priv.curDts+=os.pduration;
    if(os.flags&FLAG_EOS){
      let skip=BigInt.asIntN(64,priv.curDts-os.granule+BigInt(priv.preSkip));
      if(skip>os.pduration)skip=os.pduration;
      if(skip>0n){os.pduration=skip<os.pduration?os.pduration-skip:1n;os.endTrimming=Number(BigInt.asIntN(32,skip));}
    }
    return 0;
  }

  vorbisHeader(idx:number):number{
    const os=this.streams[idx]!,st=this.av[idx]!,buf=this.packetBytes(os),type=os.buf[os.pstart]!;
    if(!os.priv)os.priv={kind:'vorbis',len:[0,0,0],packet:[null,null,null],vp:null,finalPts:NOPTS,finalDuration:0n};
    const priv=os.priv as VorbisPrivate;
    if(!(type&1))return priv.vp?0:-1;
    if(type>5)return 1;
    if(os.psize<1)return -1;
    if(priv.packet[type>>1])return -1;
    if(type>1&&!priv.packet[0]||type>3&&!priv.packet[1])return priv.vp?0:-1;
    priv.len[type>>1]=os.psize;priv.packet[type>>1]=buf.slice();
    if(type===1)return this.vorbisParseHeader(idx,buf);
    if(type===3){
      if(this.vorbisUpdateMetadata(idx)>=0&&priv.len[1]>10){
        const packet=priv.packet[1]!,vendor=new DataView(packet.buffer,packet.byteOffset).getUint32(7,true);
        const newLength=7+4+vendor+4+1;
        if(newLength>=16&&newLength<os.psize){new DataView(packet.buffer,packet.byteOffset).setUint32(newLength-5,0,true);packet[newLength-1]=1;priv.len[1]=newLength;}
      }
    }else{
      if(priv.vp)return -1;
      if(st.extradata)return -1;
      // fixup_vorbis_headers: 2, the xiph-laced lengths of the first two headers, then the three headers.
      const lengths=priv.len,lacing=[2,...xiphLacing(lengths[0]),...xiphLacing(lengths[1])];
      const out=new Uint8Array(lacing.length+lengths[0]+lengths[1]+lengths[2]);out.set(lacing);
      let at=lacing.length;for(let i=0;i<3;i++){out.set(priv.packet[i]!.subarray(0,lengths[i]),at);at+=lengths[i]!;priv.packet[i]=null;}
      st.extradata=out;
      priv.vp=createVorbisParser(out);
      if(!priv.vp){st.extradata=null;return -1;}
    }
    return 1;
  }
  vorbisParseHeader(idx:number,buf:Uint8Array):number{
    const st=this.av[idx]!;
    if(buf.length!==30)return -1;
    const view=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    if(view.getUint32(7,true)!==0)return -1;
    const channels=buf[11]!;
    if(st.channels&&channels!==st.channels)return unsupported('Vorbis channel changes are not implemented');
    st.channels=channels;
    const rate=view.getInt32(12,true);
    st.bitRate=BigInt(view.getUint32(20,true));
    const blocksize=buf[28]!,bs0=blocksize&15,bs1=blocksize>>4;
    if(bs0>bs1||bs0<6||bs1>13)return -1;
    if(buf[29]!==1)return -1;
    st.type='audio';st.codecId='vorbis';
    if(rate>0){
      if(st.sampleRate&&rate!==st.sampleRate)return unsupported('Vorbis sample rate changes are not implemented');
      st.sampleRate=rate;this.setPtsInfo(st,1n,BigInt(rate));
    }
    return 1;
  }
  vorbisUpdateMetadata(idx:number):number{
    const os=this.streams[idx]!;
    if(os.psize<=8)return 0;
    return this.updateMetadata(idx,os.buf.subarray(os.pstart+7,os.pstart+os.psize-1));
  }
  vorbisPacket(idx:number):number{
    const os=this.streams[idx]!,st=this.av[idx]!,priv=os.priv as VorbisPrivate;
    if(!priv.vp)return -1;
    const vp=priv.vp;
    if((!os.lastpts||os.lastpts===NOPTS)&&!(os.flags&FLAG_EOS)&&BigInt.asIntN(64,os.granule)>=0n){
      resetVorbisParser(vp);
      let duration=0n,seg=os.segp;const flags={value:0};
      const d=vorbisPacketDuration(vp,os.buf[os.pstart]!,flags);
      if(d<0){os.pflags|=OGG_PKT_FLAG_CORRUPT;return 0;}
      if(flags.value&VORBIS_FLAG_COMMENT)unsupported('In-band Vorbis comment packets (metadata updates) are not implemented');
      duration+=BigInt(d);
      let last=os.pstart+os.psize,next=last;
      for(;seg<os.nsegs;seg++){
        if(os.segments[seg]!<255){
          const dd=vorbisPacketDuration(vp,os.buf[last]!,flags);
          // duration is an int: the granule is truncated to 32 bits.
          if(dd<0){duration=BigInt.asIntN(32,os.granule);break;}
          if(flags.value&VORBIS_FLAG_COMMENT)unsupported('In-band Vorbis comment packets (metadata updates) are not implemented');
          duration+=BigInt(dd);last=next+os.segments[seg]!;
        }
        next+=os.segments[seg]!;
      }
      os.lastpts=os.lastdts=BigInt.asIntN(64,os.granule-duration);
      if(!os.granule&&duration)os.lastpts=os.lastdts=NOPTS;
      if(st.startTime===NOPTS){
        st.startTime=os.lastpts>0n?os.lastpts:0n;
        if(st.duration!==NOPTS)st.duration-=st.startTime;
      }
      priv.finalPts=NOPTS;resetVorbisParser(vp);
    }
    if(os.psize>0){
      const flags={value:0},duration=vorbisPacketDuration(vp,os.buf[os.pstart]!,flags);
      if(duration<0){os.pflags|=OGG_PKT_FLAG_CORRUPT;return 0;}
      if(flags.value&(VORBIS_FLAG_HEADER|VORBIS_FLAG_COMMENT|VORBIS_FLAG_SETUP))unsupported('In-band Vorbis header packets (a restarted stream or metadata update) are not implemented');
      os.pduration=BigInt(duration);
    }
    if(os.flags&FLAG_EOS){
      if(os.lastpts!==NOPTS){priv.finalPts=os.lastpts;priv.finalDuration=0n;}
      if(os.segp===os.nsegs){
        // final_duration is an int and pduration an unsigned int: the arithmetic wraps as upstream's does.
        const skip=BigInt.asIntN(64,priv.finalPts+priv.finalDuration+os.pduration-os.granule);
        if(skip>0n)os.endTrimming=Number(BigInt.asIntN(32,skip));
        os.pduration=BigInt.asUintN(32,os.granule-priv.finalPts-priv.finalDuration);
      }
      priv.finalDuration=BigInt.asIntN(32,priv.finalDuration+os.pduration);
    }
    return 0;
  }

  skeletonHeader(idx:number):number{
    const os=this.streams[idx]!,st=this.av[idx]!,buf=this.packetBytes(os);
    st.type='data';st.codecId='skeleton';
    if(os.flags&FLAG_EOS&&os.psize===0)return 1;
    if(os.psize<8)return -1;
    const text=String.fromCharCode(...buf.subarray(0,8));
    const view=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    if(text==='fishead\0'){
      if(os.psize<64)return -1;
      const major=view.getUint16(8,true);
      if(major!==3&&major!==4)return -1;
      const num=view.getBigInt64(12,true),den=view.getBigInt64(20,true);
      if(den>0n&&num>0n)unsupported('Ogg skeleton fishead presentation times are not implemented');
    }else if(text==='fisbone\0'){
      if(os.psize<52)return -1;
      const serial=view.getUint32(12,true),startGranule=view.getBigUint64(36,true);
      const target=this.streams.findIndex(stream=>stream.serial===serial);
      if(target<0)return 1;
      const tos=this.streams[target]!;
      if(tos.startGranule!==NOGRANULE)return 1;
      if(startGranule!==NOGRANULE)tos.startGranule=startGranule;
    }
    return 1;
  }
}
