// SPDX-License-Identifier: LGPL-2.1-or-later
// Port of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/ffmetaenc.c and ffmetadec.c with
// the pieces they reach: libavformat/aviobuf.c avio_r8/avio_feof end-of-file semantics, libavformat/demux_utils.c
// avpriv_new_chapter, libavformat/demux.c compute_chapters_end and chapter_start_cmp, libavutil/mathematics.c
// av_compare_ts, and the darwin libc sscanf conversions ("%d" narrowed from strtoimax, "%lld" saturating). Keys and
// values are byte strings: one UTF-16 code unit per byte, the exact C strings the reference stores. See ../NOTICE-FFMETADATA.
import {AV_ROUND_DOWN,AV_ROUND_NEAR_INF,cIsSpace,cSscanf,cStrto,rescaleQRounding,rescaleRounding} from '@edge-ffmpeg/avutil';
import {OggDict} from './ogg/dict.js';

/** ffmeta.h: ID_STRING ";FFMETADATA", ID_CHAPTER "[CHAPTER]", ID_STREAM "[STREAM]". */
export const FFMETADATA_ID_STRING=';FFMETADATA',FFMETADATA_ID_CHAPTER='[CHAPTER]',FFMETADATA_ID_STREAM='[STREAM]';
const INT64_MIN=-(1n<<63n),INT64_MAX=(1n<<63n)-1n;
/** AV_NOPTS_VALUE. */
export const FFMETADATA_NOPTS=INT64_MIN;
/** An AVChapter: id, time base, start, end (AV_NOPTS_VALUE allowed) and its metadata dictionary. */
export interface FfmetadataChapter {readonly id:bigint;readonly timeBase:{readonly num:number;readonly den:number};readonly start:bigint;readonly end:bigint;readonly metadata:OggDict}
/** What the ffmetadata demuxer leaves in the AVFormatContext after avformat_find_stream_info. */
export interface FfmetadataFile {
  readonly metadata:OggDict;
  /** One AVMEDIA_TYPE_DATA / AV_CODEC_ID_FFMETADATA stream per [STREAM] section, in order. */
  readonly streams:readonly OggDict[];
  readonly chapters:readonly FfmetadataChapter[];
  /** s->start_time is always 0; s->duration is the last chapter's end in AV_TIME_BASE units (null without chapters). */
  readonly startTime:0n;readonly duration:bigint|null;
  /** The av_log error lines read_chapter printed ("Expected chapter start timestamp, found ..."). */
  readonly log:readonly string[];
}
/** An open failure of read_header: avpriv_new_chapter's NULL return (end before start) is reported as ENOMEM. */
export class FfmetadataOpenError extends Error {
  constructor(readonly log:readonly string[],message='Cannot allocate memory'){super(message);}
}
/** Unported inputs (non-positive chapter time bases) are refused instead of guessed. */
export class FfmetadataRefusal extends Error {}

/** ffmetadec.c probe: AVPROBE_SCORE_MAX when the buffer starts with ";FFMETADATA". */
export function ffmetadataProbeScore(head:Uint8Array):number{
  if(head.length<FFMETADATA_ID_STRING.length)return 0;
  for(let i=0;i<FFMETADATA_ID_STRING.length;i++)if(head[i]!==FFMETADATA_ID_STRING.charCodeAt(i))return 0;
  return 100;
}

/** An AVIOContext reading a file held in memory: avio_r8 returns 0 past the end and sets eof_reached. */
class Reader {
  private pos=0;eof=false;
  constructor(private readonly bytes:Uint8Array){}
  r8():number{if(this.pos<this.bytes.length)return this.bytes[this.pos++]!;this.eof=true;return 0;}
  /** avio_skip(s, -1) inside the buffer (a successful seek clears eof_reached). */
  back():void{this.pos--;this.eof=false;}
}
/** read_line_to_bprint_escaped: a raw line (escapes kept) ended by an unescaped CR, LF or NUL; CRLF is one end. */
function readLineEscaped(s:Reader):string{
  let line='',c=0,prev=0x20;
  for(;;){
    c=s.r8();
    const end=prev!==0x5c&&(c===0x0d||c===0x0a||c===0);
    if(end)break;
    line+=String.fromCharCode(c);prev=c;
  }
  if(c===0x0d&&s.r8()!==0x0a&&!s.eof)s.back();
  return line;
}
/** get_bprint_line: skips ';', '#' and empty lines until end of file. */
function getBprintLine(s:Reader):string{
  let line:string;
  do line=readLineEscaped(s);while(!s.eof&&(line.charCodeAt(0)===0x3b||line.charCodeAt(0)===0x23||line.length===0||line.charCodeAt(0)===0));
  return line;
}
/** get_line into uint8_t line[256]: keeps a backslash and the byte after it, ends at LF or NUL, stores at most 255 bytes. */
function getLine(s:Reader,size=256):string{
  let line:string;
  do{
    line='';
    let c:number;
    while((c=s.r8())!==0){
      if(c===0x5c){if(line.length<size-1)line+='\\';c=s.r8();}
      else if(c===0x0a)break;
      if(line.length<size-1)line+=String.fromCharCode(c);
    }
    line=cStringOf(line);
  }while(!s.eof&&(line.charCodeAt(0)===0x3b||line.charCodeAt(0)===0x23||line.length===0));
  return line;
}
const cStringOf=(text:string)=>{const nul=text.indexOf('\0');return nul<0?text:text.slice(0,nul);};
/** sscanf(line, "<literal>%"SCNd64, &v) on darwin: the count (-1 for an input failure before the conversion) and value. */
export function scanInt64(line:string,literal:string):{count:number;value:bigint}{
  const input=cStringOf(line);
  for(let i=0;i<literal.length;i++){if(i>=input.length)return {count:-1,value:0n};if(input[i]!==literal[i])return {count:0,value:0n};}
  let at=literal.length;while(cIsSpace(input[at]))at++;
  if(at>=input.length)return {count:-1,value:0n};
  const parsed=cStrto(input,at,10,false);
  return parsed.end===at?{count:0,value:0n}:{count:1,value:parsed.value};
}
/** unescape(buf, size): drops every backslash and keeps the byte after it (a trailing backslash ends the C string). */
function unescape(text:string):string{
  let out='';
  for(let i=0;i<text.length;){if(text.charCodeAt(i)===0x5c){i++;if(i>=text.length)break;}out+=text[i++];}
  return out;
}
/** read_tag: the first unescaped '=' splits key and value; a line without one is ignored. */
function readTag(line:string,dict:OggDict):void{
  const text=cStringOf(line);
  let p=0;
  for(;;){
    if(text.charCodeAt(p)===0x3d)break;
    else if(text.charCodeAt(p)===0x5c)p++;
    if(p<text.length){p++;continue;}
    return;
  }
  dict.set(unescape(text.slice(0,p)),unescape(text.slice(p+1)));
}
/** av_compare_ts on int64 timestamps and int time bases. */
export function compareTs(tsA:bigint,tbA:{num:number;den:number},tsB:bigint,tbB:{num:number;den:number}):number{
  const a=BigInt.asIntN(64,BigInt(tbA.num)*BigInt(tbB.den)),b=BigInt.asIntN(64,BigInt(tbB.num)*BigInt(tbA.den));
  const abs=(v:bigint)=>v<0n?-v:v;
  if(abs(tsA)<=2147483647n&&abs(tsB)<=2147483647n&&a>=0n&&b>=0n&&a<=2147483647n&&b<=2147483647n){const x=tsA*a,y=tsB*b;return x>y?1:x<y?-1:0;}
  if(rescaleRounding(tsA,a,b,AV_ROUND_DOWN)<tsB)return -1;
  if(rescaleRounding(tsB,b,a,AV_ROUND_DOWN)<tsA)return 1;
  return 0;
}
const rational=(tb:{num:number;den:number})=>({num:BigInt(tb.num),den:BigInt(tb.den)});
const US={num:1n,den:1000000n};
/** demux.c compute_chapters_end: chapters without an end get the next start (by start, then id), max_time or their start. */
export function computeChaptersEnd(chapters:{id:bigint;timeBase:{num:number;den:number};start:bigint;end:bigint}[],durationUs:bigint|null,startTimeUs:bigint|null):void{
  if(!chapters.length)return;
  let maxTime=0n;
  if(durationUs!==null&&durationUs>0n&&(startTimeUs??0n)<INT64_MAX-durationUs)maxTime=durationUs+(startTimeUs??0n);
  const table=[...chapters].sort((x,y)=>compareTs(x.start,x.timeBase,y.start,y.timeBase)||(x.id>y.id?1:x.id<y.id?-1:0));
  for(let i=0;i<table.length;i++){
    const ch=table[i]!;if(ch.end!==FFMETADATA_NOPTS)continue;
    let end=maxTime?rescaleQRounding(maxTime,US,rational(ch.timeBase),AV_ROUND_NEAR_INF):INT64_MAX;
    if(i+1<table.length){const next=table[i+1]!,nextStart=rescaleQRounding(next.start,rational(next.timeBase),rational(ch.timeBase),AV_ROUND_NEAR_INF);if(nextStart>ch.start&&nextStart<end)end=nextStart;}
    ch.end=end===INT64_MAX||end<ch.start?ch.start:end;
  }
}
/** ffmetadec.c read_header followed by avformat_find_stream_info's compute_chapters_end. */
export function parseFfmetadata(bytes:Uint8Array,options:{readonly maxChapters?:number;readonly maxStreams?:number}={}):FfmetadataFile{
  const maxChapters=options.maxChapters??65536,maxStreams=options.maxStreams??65536;
  const s=new Reader(bytes),log:string[]=[],global=new OggDict(),streams:OggDict[]=[];
  const chapters:{id:bigint;timeBase:{num:number;den:number};start:bigint;end:bigint;metadata:OggDict}[]=[];
  let m=global;
  while(!s.eof){
    const line=getBprintLine(s);
    if(line===FFMETADATA_ID_STREAM){
      if(streams.length>=maxStreams)throw new FfmetadataRefusal('ffmetadata [STREAM] section budget exceeded');
      m=new OggDict();streams.push(m);
    }else if(line===FFMETADATA_ID_CHAPTER){
      if(chapters.length>=maxChapters)throw new FfmetadataRefusal('ffmetadata [CHAPTER] section budget exceeded');
      // read_chapter
      let text=getLine(s);const tb={num:1,den:1000000000};let start:bigint,end:bigint;
      const scanned=cSscanf(text,'TIMEBASE=%d/%d');
      if(scanned.count){if(scanned.values.length>0)tb.num=scanned.values[0] as number;if(scanned.values.length>1)tb.den=scanned.values[1] as number;text=getLine(s);}
      const startScan=scanInt64(text,'START=');
      if(startScan.count<=0){
        log.push(`Expected chapter start timestamp, found ${text}.`);
        const previous=chapters.at(-1);start=previous&&previous.end!==FFMETADATA_NOPTS?previous.end:0n;
      }else{start=startScan.value;text=getLine(s);}
      const endScan=scanInt64(text,'END=');
      if(endScan.count<=0){log.push(`Expected chapter end timestamp, found ${text}.`);end=FFMETADATA_NOPTS;}else end=endScan.value;
      // avpriv_new_chapter(s, s->nb_chapters, tb, start, end, NULL): ids are 0, 1, 2... so each call adds a chapter.
      if(end!==FFMETADATA_NOPTS&&start>end){log.push(`Chapter end time ${end} before start ${start}`);throw new FfmetadataOpenError(log);}
      if(tb.num<=0||tb.den<=0)throw new FfmetadataRefusal(`ffmetadata chapter time base ${tb.num}/${tb.den} is not supported (only positive time bases are implemented)`);
      const chapter={id:BigInt(chapters.length),timeBase:tb,start,end,metadata:new OggDict()};
      chapters.push(chapter);m=chapter.metadata;
    }else readTag(line,m);
  }
  let duration:bigint|null=null;
  if(chapters.length){const last=chapters.at(-1)!;duration=rescaleQRounding(last.end,rational(last.timeBase),US,AV_ROUND_NEAR_INF);}
  computeChaptersEnd(chapters,duration,0n);
  return {metadata:global,streams,chapters:chapters.map(chapter=>Object.freeze({...chapter,timeBase:Object.freeze({...chapter.timeBase})})),startTime:0n,duration,log};
}

/** ffmetaenc.c write_escape_str: '#', ';', '=', '\\' and LF get a backslash. */
function escape(text:string,out:number[]):void{
  for(let i=0;i<text.length;i++){const c=text.charCodeAt(i)&255;if(c===0)break;if(c===0x23||c===0x3b||c===0x3d||c===0x5c||c===0x0a)out.push(0x5c);out.push(c);}
}
function ascii(text:string,out:number[]):void{for(let i=0;i<text.length;i++)out.push(text.charCodeAt(i));}
/** The output AVFormatContext the ffmetadata muxer writes at write_trailer. */
export interface FfmetadataOutput {
  readonly metadata:readonly (readonly [string,string])[];
  readonly streams:readonly (readonly (readonly [string,string])[])[];
  readonly chapters:readonly {readonly timeBase:{readonly num:number;readonly den:number};readonly start:bigint;readonly end:bigint;readonly metadata:readonly (readonly [string,string])[]}[];
}
/** write_header (";FFMETADATA1\n") then write_trailer: global tags, a [STREAM] section per stream, a [CHAPTER] section per chapter. */
export function writeFfmetadata(file:FfmetadataOutput,maxBytes=Number.MAX_SAFE_INTEGER):Uint8Array{
  const out:number[]=[];
  const check=()=>{if(out.length>maxBytes)throw new FfmetadataRefusal('ffmetadata output budget exceeded');};
  const tags=(entries:readonly (readonly [string,string])[])=>{for(const [key,value] of entries){escape(key,out);out.push(0x3d);escape(value,out);out.push(0x0a);check();}};
  ascii(FFMETADATA_ID_STRING+'1\n',out);
  tags(file.metadata);
  for(const stream of file.streams){ascii(FFMETADATA_ID_STREAM+'\n',out);tags(stream);}
  for(const chapter of file.chapters){
    ascii(`${FFMETADATA_ID_CHAPTER}\nTIMEBASE=${chapter.timeBase.num|0}/${chapter.timeBase.den|0}\nSTART=${BigInt.asIntN(64,chapter.start)}\nEND=${BigInt.asIntN(64,chapter.end)}\n`,out);
    tags(chapter.metadata);
  }
  check();
  return Uint8Array.from(out);
}
