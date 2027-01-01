// SPDX-License-Identifier: LGPL-2.1-or-later
// The ffconcat script reader of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8): libavformat/concatdec.c
// (concat_probe, get_keyword, safe_filename, add_file, the syntax table, concat_parse_script and the duration pass of
// concat_read_header), with the helpers it calls — libavformat/aviobuf.c ff_read_line_to_bprint_overwrite,
// libavutil/avstring.c av_get_token, libavutil/dict.c av_dict_set/av_dict_parse_string, libavcodec/packet.c
// av_packet_pack_dictionary, libavformat/avio.c url_find_protocol, libavformat/url.c ff_url_decompose and
// ff_make_absolute_url2 (HAVE_DOS_PATHS 0) — over the bytes of the script. See ../../NOTICE-CONCAT.
import {parseTimeDuration,TimeRangeError} from '@edge-ffmpeg/avutil';

/** AVERROR values the reader returns, by their errno names (AVERROR_INVALIDDATA is INVALIDDATA). */
export type ConcatStatus='INVALIDDATA'|'EPERM'|'EINVAL'|'ERANGE';
/** A failure of concat_read_header before any inner file opens: the av_log lines (in order) and the status. */
export class ConcatScriptError extends Error {
  constructor(readonly status:ConcatStatus,readonly log:readonly string[]){super(log.at(-1)??status);}
}
/** A script feature this port does not implement (refused before any output, not a Native failure). */
export class ConcatScriptRefusal extends Error {}
/** AVDictionary with av_dict_set's semantics: case-insensitive keys, a replaced entry takes the last entry's slot. */
export type ConcatDictionary=readonly (readonly [string,string])[];
export function concatDictSet(dict:ConcatDictionary,key:string,value:string):ConcatDictionary{
  const entries=dict.map(entry=>[entry[0],entry[1]] as [string,string]);
  const upper=(text:string)=>text.replace(/[a-z]/g,letter=>letter.toUpperCase());
  const index=entries.findIndex(entry=>upper(entry[0])===upper(key));
  if(index>=0){entries[index]=entries[entries.length-1]!;entries.pop();}
  entries.push([key,value]);
  return entries;
}
/** av_packet_pack_dictionary: key NUL value NUL for each entry, in dictionary order (latin1 strings are bytes). */
export function packConcatDictionary(dict:ConcatDictionary):Uint8Array{
  const bytes:number[]=[];
  for(const [key,value] of dict)for(const text of [key,value]){for(let index=0;index<text.length;index++)bytes.push(text.charCodeAt(index)&255);bytes.push(0);}
  return Uint8Array.from(bytes);
}
/** What add_file makes of a `file` line. */
export type ConcatUrl=
  /** A path the file protocol opens: the list URL's directory joined with a relative name, or an absolute name. */
  |{readonly kind:'path';readonly path:string}
  /** A name avio_find_protocol_name recognizes (kept verbatim by add_file), with that protocol's name. */
  |{readonly kind:'protocol';readonly protocol:string}
  /** A name with a scheme url_find_protocol does not know ("Protocol not found"). */
  |{readonly kind:'unknown-protocol'};
export interface ConcatFileEntry {
  /** file->url as concatdec.c builds it (latin1: one character per byte). */
  readonly url:string;readonly target:ConcatUrl;
  /** AV_TIME_BASE values; null is AV_NOPTS_VALUE. userDuration includes the in/out difference concat_read_header fills. */
  readonly userDuration:bigint|null;readonly inpoint:bigint|null;readonly outpoint:bigint|null;
  /** file->metadata (file_packet_meta / file_packet_metadata); null when never set. */
  readonly metadata:ConcatDictionary|null;
}
export interface ConcatStreamEntry {readonly id:number;readonly metadata:ConcatDictionary}
export interface ConcatChapterEntry {readonly id:bigint;readonly start:bigint;readonly end:bigint}
export interface ConcatScript {
  readonly files:readonly ConcatFileEntry[];
  /** `stream` directives: MATCH_EXACT_ID when any exists, else MATCH_ONE_TO_ONE. */
  readonly streams:readonly ConcatStreamEntry[];
  readonly chapters:readonly ConcatChapterEntry[];
  /** avf->duration when every file's duration is known from the script (cat->seekable), else null. */
  readonly duration:bigint|null;
  /** Lines concat_parse_script logs without failing (file_packet_metadata's deprecation, a rejected chapter), in order. */
  readonly warnings:readonly string[];
}
export interface ConcatScriptOptions {
  /** -safe (default true). */
  readonly safe:boolean;
  /** avf->url: the URL the script was opened with (latin1). */
  readonly url:string;
  /** Upper bound on `file` lines (a resource limit of this port, not a Native rule). */
  readonly maxFiles?:number;
}
const SPACE=' \t\r\n';
const INT64_MAX=(1n<<63n)-1n,INT64_MIN=-(1n<<63n);
/** concat_probe: the first 20 bytes are "ffconcat version 1.0" (AVPROBE_SCORE_MAX), else 0. */
export function concatProbeScore(head:Uint8Array):number{
  const magic='ffconcat version 1.0';
  if(head.length<magic.length)return 0;
  for(let index=0;index<magic.length;index++)if(head[index]!==magic.charCodeAt(index))return 0;
  return 100;
}
/** strspn over a character set. */
function span(text:string,at:number,set:string):number{let end=at;while(end<text.length&&set.includes(text[end]!))end++;return end-at;}
function cspan(text:string,at:number,set:string):number{let end=at;while(end<text.length&&!set.includes(text[end]!))end++;return end-at;}
/** A cursor over one line (the NUL terminator is the end of the string). */
interface Cursor {readonly text:string;at:number}
/** get_keyword: skip spaces, take the word, skip the spaces after it. */
function keyword(cursor:Cursor):string{
  cursor.at+=span(cursor.text,cursor.at,SPACE);
  const start=cursor.at;
  cursor.at+=cspan(cursor.text,cursor.at,SPACE);
  const word=cursor.text.slice(start,cursor.at);
  if(cursor.at<cursor.text.length){cursor.at++;cursor.at+=span(cursor.text,cursor.at,SPACE);}
  return word;
}
/** av_get_token: leading whitespace skipped, backslash escapes and single quotes, trailing unescaped whitespace trimmed. */
export function avGetToken(text:string,at:number,term:string):{readonly token:string;readonly end:number}{
  const WHITESPACES=' \n\t\r';
  let p=at+span(text,at,WHITESPACES),out='',end=0;
  while(p<text.length&&!term.includes(text[p]!)){
    const c=text[p++]!;
    if(c==='\\'&&p<text.length){out+=text[p++];end=out.length;}
    else if(c==='\''){
      while(p<text.length&&text[p]!=='\'')out+=text[p++];
      if(p<text.length){p++;end=out.length;}
    }else out+=c;
  }
  let length=out.length;
  while(length>end&&WHITESPACES.includes(out[length-1]!))length--;
  return {token:out.slice(0,length),end:p};
}
/** safe_filename: [A-Za-z0-9_-] everywhere, '.' except at the start of a component, '/' except at the start. */
export function concatSafeFilename(name:string):boolean{
  let start=0;
  for(let index=0;index<name.length;index++){
    const code=name.charCodeAt(index),c=name[index]!;
    if(!(((code|32)-97)>>>0<26||(code-48)>>>0<10||c==='_'||c==='-')){
      if(index===start)return false;
      if(c==='/')start=index+1;
      else if(c!=='.')return false;
    }
  }
  return true;
}
/** Every protocol the pinned reference build registers (ffurl_get_protocols), input and output. */
export const CONCAT_REFERENCE_PROTOCOLS:readonly string[]=Object.freeze(['async','cache','concat','concatf','crypto','data','fd','ffrtmphttp','file','ftp','gopher','http','httpproxy','icecast','md5','mmsh','mmst','pipe','prompeg','rtmp','rtmpt','rtp','shared','srtp','subfile','tcp','tee','udp','udplite','unix']);
/** Protocols of the reference without url_read ("Impossible to open the '%s' protocol for reading"). */
export const CONCAT_WRITE_ONLY_PROTOCOLS:readonly string[]=Object.freeze(['icecast','md5','prompeg','tee']);
const SCHEME_CHARS='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-.';
/** url_find_protocol's name for a URL, or null when no protocol matches (crypto has URL_PROTOCOL_FLAG_NESTED_SCHEME). */
export function concatFindProtocol(url:string):string|null{
  const length=span(url,0,SCHEME_CHARS);
  let name:string;
  if(url[length]!==':'&&(!url.startsWith('subfile,')||!url.slice(length+1).includes(':')))name='file';
  else name=url.slice(0,Math.min(length,127));
  const nested=name.includes('+')?name.slice(0,name.indexOf('+')):name;
  if(CONCAT_REFERENCE_PROTOCOLS.includes(name))return name;
  if(nested==='crypto')return 'crypto';
  if(url.startsWith('file:'))return 'file';
  return null;
}
/** ff_url_decompose: component boundaries as indices into url. */
function decompose(url:string){
  const find=(set:string,from:number,to:number)=>{let at=from;while(at<to&&!set.includes(url[at]!))at++;return at;};
  const end=url.length;let cur=0;
  const scheme=cur,p=find(':/?#',cur,end);
  if(url[p]===':')cur=p+1;
  const authority=cur;
  if(end-cur>=2&&url[cur]==='/'&&url[cur+1]==='/'){
    cur+=2;const aend=find('/?#',cur,end);
    let at=find('@',cur,aend);if(url[at]==='@')cur=at+1;
    if(url[cur]==='['){at=find(']',cur,aend);if(url[at]!==']'||at+1<aend&&url[at+1]!==':')return null;cur=at+1;}
    cur=aend;
  }
  const path=cur;cur=find('?#',cur,end);
  const query=cur;if(url[cur]==='?')cur=find('#',cur,end);
  const fragment=cur;
  return {scheme,authority,path,query,fragment,end};
}
/** append_path: '.' skipped, '..' removes the last output component. */
function appendPath(out:string,root:number,text:string):string{
  let at=0;if(text[0]==='/')at=1;
  while(at<text.length){
    let d=at;while(d<text.length&&text[d]!=='/')d++;
    const next=d+(d<text.length?1:0),part=text.slice(at,d);
    if(part==='.'){/* skip */}
    else if(part==='..'){if(out.length-root>1){let length=out.length;do length--;while(length>root&&out[length-1]!=='/');out=out.slice(0,length);}}
    else out+=text.slice(at,next);
    at=next;
  }
  return out;
}
/** ff_make_absolute_url2(buf, size, base, rel, 0), or null for a syntax error ("invalid:syntax_error"). */
export function concatMakeAbsoluteUrl(base:string,rel:string):string|null{
  const ub=decompose(base),uc=decompose(rel);
  if(!ub||!uc)return null;
  let keep=0,simplify=false;
  const endOf={scheme:'authority',authority_full:'path',path:'query',query:'fragment',fragment:'end'} as const;
  for(const component of ['scheme','authority_full','path','query','fragment'] as const){
    const key=endOf[component];
    if(uc[key]===0&&ub[key]>keep){keep=ub[key];if(component==='authority_full')simplify=true;}
  }
  let out=base.slice(0,keep)+rel.slice(0,uc.path);
  const have=(u:typeof ub,component:'scheme'|'authority'|'path')=>{const value=u!;return component==='scheme'?value.authority>value.scheme:component==='authority'?value.path>value.authority:value.query>value.path;};
  let useBasePath=have(ub,'path')&&keep<=ub.path;
  if(uc.path>0)useBasePath=false;
  if(have(uc,'path')&&rel[uc.path]==='/')useBasePath=false;
  let basePathEnd=ub.query;
  if(useBasePath&&have(uc,'path'))while(basePathEnd>ub.path&&base[basePathEnd-1]!=='/')basePathEnd--;
  if(keep>ub.path)simplify=false;
  if(have(uc,'scheme'))simplify=false;
  if(have(uc,'authority'))simplify=true;
  if(!useBasePath&&!have(uc,'path'))simplify=false;
  if(simplify){
    out+='/';const root=out.length-1;
    if(useBasePath)out=appendPath(out,root,base.slice(ub.path,basePathEnd));
    if(have(uc,'path'))out=appendPath(out,root,rel.slice(uc.path,uc.query));
  }else{
    if(useBasePath)out+=base.slice(ub.path,basePathEnd);
    out+=rel.slice(uc.path,uc.query);
  }
  return out+rel.slice(uc.query);
}
/** add_file's URL: a recognized protocol prefix keeps the name, anything else is resolved against the script URL. */
function resolveFile(name:string,listUrl:string):{readonly url:string;readonly target:ConcatUrl}{
  const protocol=concatFindProtocol(name);
  if(protocol!==null&&name.startsWith(protocol)&&(name[protocol.length]===':'||name[protocol.length]===','))return {url:name,target:{kind:'protocol',protocol}};
  const url=concatMakeAbsoluteUrl(listUrl,name)??'invalid:syntax_error';
  // The file is then opened through url_find_protocol again: a scheme it does not know fails there.
  const opened=concatFindProtocol(url);
  if(opened===null)return {url,target:{kind:'unknown-protocol'}};
  if(opened!=='file')return {url,target:{kind:'protocol',protocol:opened}};
  return {url,target:url.startsWith('file:')?{kind:'protocol',protocol:'file'}:{kind:'path',path:url}};
}
/** strtol(text, NULL, 0) on a 64-bit long: base from the prefix, saturation, 0 when no digits. */
export function concatStrtol(text:string):bigint{
  let at=span(text,0,' \t\n\v\f\r'),negative=false;
  if(text[at]==='+'||text[at]==='-'){negative=text[at]==='-';at++;}
  let base=10;
  if(text[at]==='0'&&(text[at+1]==='x'||text[at+1]==='X')&&/[0-9a-fA-F]/.test(text[at+2]??'')){base=16;at+=2;}
  else if(text[at]==='0')base=8;
  let value=0n,digits=0;
  for(;at<text.length;at++){
    const digit=parseInt(text[at]!,36);
    if(Number.isNaN(digit)||digit>=base)break;
    value=value*BigInt(base)+BigInt(digit);digits++;
    if(value>INT64_MAX+1n)value=INT64_MAX+1n;
  }
  if(!digits)return 0n;
  if(negative)return value>INT64_MAX+1n?INT64_MIN:-value;
  return value>INT64_MAX?INT64_MAX:value;
}
/** ff_read_line_to_bprint_overwrite over the whole script: lines end at CR, LF, CRLF or NUL. */
export function concatScriptLines(bytes:Uint8Array):string[]{
  const lines:string[]=[];let at=0;
  while(true){
    let line='',c=0,read=0;
    for(;;){
      c=at<bytes.length?bytes[at]!:0;at++;
      if(c===13||c===10||c===0)break;
      line+=String.fromCharCode(c);read++;
    }
    if(c===13&&at<bytes.length&&bytes[at]===10)at++;
    if(c===0&&read===0&&at>bytes.length)break;
    lines.push(line);
    if(at>bytes.length)break;
  }
  return lines;
}
interface MutableFile {url:string;target:ConcatUrl;userDuration:bigint|null;inpoint:bigint|null;outpoint:bigint|null;metadata:ConcatDictionary|null}
interface MutableStream {id:number;metadata:ConcatDictionary}
type Directive='ffconcat'|'file'|'duration'|'inpoint'|'outpoint'|'file_packet_meta'|'file_packet_metadata'|'option'|'stream'|'exact_stream_id'|'stream_meta'|'stream_codec'|'stream_extradata'|'chapter';
const NEEDS_UNSAFE=1,NEEDS_FILE=2,NEEDS_STREAM=4;
const SYNTAX:readonly (readonly [Directive,string,number])[]=[
  ['ffconcat','kk',0],['file','s',0],['duration','d',NEEDS_FILE],['inpoint','d',NEEDS_FILE],['outpoint','d',NEEDS_FILE],
  ['file_packet_meta','ks',NEEDS_FILE],['file_packet_metadata','s',NEEDS_FILE],['option','ks',NEEDS_FILE|NEEDS_UNSAFE],
  ['stream','',0],['exact_stream_id','i',NEEDS_STREAM],['stream_meta','ks',NEEDS_STREAM],['stream_codec','k',NEEDS_STREAM],
  ['stream_extradata','k',NEEDS_STREAM],['chapter','idd',0]];
/** av_dict_parse_string(dict, text, "=", "", 0): with an empty pair separator the first value takes the rest of the text. */
function parseMetadataString(dict:ConcatDictionary,text:string):ConcatDictionary|null{
  let at=0;
  while(at<text.length){
    const key=avGetToken(text,at,'=');at=key.end;
    let value:string|null=null;
    if(key.token&&text[at]==='='){at++;const parsed=avGetToken(text,at,'');value=parsed.token;at=parsed.end;}
    if(!key.token||!value)return null;
    dict=concatDictSet(dict,key.token,value);
    if(at<text.length)at++;
  }
  return dict;
}
const sat=(value:bigint)=>value>INT64_MAX?INT64_MAX:value<INT64_MIN?INT64_MIN:value;
const asU64=(value:bigint)=>BigInt.asUintN(64,value);
/**
 * concat_read_header up to open_file(avf, 0): the recursion check, concat_parse_script and the pass that fills
 * user_duration from inpoint/outpoint and computes avf->duration. Native failures throw ConcatScriptError with the
 * lines Native logs; features outside this port's scope throw ConcatScriptRefusal.
 */
export function parseConcatScript(bytes:Uint8Array,options:ConcatScriptOptions&{readonly recursionDepth?:number}):ConcatScript{
  const files:MutableFile[]=[],streams:MutableStream[]=[],chapters:ConcatChapterEntry[]=[],warnings:string[]=[];
  // A failure carries the lines logged before it (deprecation warnings, a chapter error) and its own.
  const fail=(status:ConcatStatus,...log:string[]):never=>{throw new ConcatScriptError(status,[...warnings,...log]);};
  if((options.recursionDepth??10)<=0)fail('INVALIDDATA','Too deep recursion');
  const maxFiles=options.maxFiles??65536;
  let file:MutableFile|null=null,stream:MutableStream|null=null,stopped=false;
  let number=0;
  for(const text of concatScriptLines(bytes)){
    number++;
    const cursor:Cursor={text,at:0},word=keyword(cursor);
    if(!word||word.startsWith('#'))continue;
    const entry=SYNTAX.find(candidate=>candidate[0]===word);
    if(!entry)fail('INVALIDDATA',`Line ${number}: unknown keyword '${word}'`);
    const [name,args,flags]=entry!;
    if(flags&NEEDS_UNSAFE&&options.safe)fail('INVALIDDATA',`Line ${number}: ${word} not allowed if safe`);
    if(flags&NEEDS_FILE&&!files.length)fail('INVALIDDATA',`Line ${number}: ${word} without file`);
    if(flags&NEEDS_STREAM&&!streams.length)fail('INVALIDDATA',`Line ${number}: ${word} without stream`);
    const kw:string[]=[],str:string[]=[],int:bigint[]=[];
    for(let arg=0;arg<args.length;arg++){
      switch(args[arg]){
        case 'd':{
          kw[arg]=keyword(cursor);
          if(kw[arg]!.length>128)throw new ConcatScriptRefusal(`concat demuxer: Line ${number}: durations longer than 128 characters are not implemented`);
          try{int[arg]=parseTimeDuration(kw[arg]!);}
          catch(error){fail(error instanceof TimeRangeError?'ERANGE':'EINVAL',`Line ${number}: invalid duration '${kw[arg]}'`);}
          break;
        }
        case 'i':int[arg]=concatStrtol(keyword(cursor));break;
        case 'k':kw[arg]=keyword(cursor);break;
        case 's':{
          const parsed=avGetToken(cursor.text,cursor.at,SPACE);cursor.at=parsed.end;str[arg]=parsed.token;
          if(!parsed.token)fail('INVALIDDATA',`Line ${number}: string required`);
          break;
        }
      }
    }
    switch(name){
      case 'ffconcat':if(kw[0]!=='version'||kw[1]!=='1.0')fail('INVALIDDATA',`Line ${number}: invalid version`);break;
      case 'file':{
        const filename=str[0]!;
        if(options.safe&&!concatSafeFilename(filename))fail('EPERM',`Unsafe file name '${filename}'`);
        if(files.length>=maxFiles)throw new ConcatScriptRefusal(`concat demuxer: more than ${maxFiles} files are not implemented`);
        const resolved=resolveFile(filename,options.url);
        file={url:resolved.url,target:resolved.target,userDuration:null,inpoint:null,outpoint:null,metadata:null};files.push(file);
        break;
      }
      case 'duration':file!.userDuration=int[0]!;break;
      case 'inpoint':file!.inpoint=int[0]!;break;
      case 'outpoint':file!.outpoint=int[0]!;break;
      case 'file_packet_meta':file!.metadata=concatDictSet(file!.metadata??[],kw[0]!,str[1]!);break;
      case 'file_packet_metadata':{
        const parsed=parseMetadataString(file!.metadata??[],str[0]!);
        if(!parsed)fail('INVALIDDATA',`Line ${number}: failed to parse metadata string`);
        file!.metadata=parsed!.length?parsed:file!.metadata;
        warnings.push('\'file_packet_metadata key=value:key=value\' is deprecated, use multiple \'file_packet_meta key value\' instead');
        break;
      }
      case 'option':throw new ConcatScriptRefusal(`concat demuxer: Line ${number}: the option directive (inner demuxer options) is not implemented`);
      case 'stream':stream={id:0,metadata:[]};streams.push(stream);break;
      case 'exact_stream_id':stream!.id=Number(BigInt.asIntN(32,int[0]!));break;
      case 'stream_meta':stream!.metadata=concatDictSet(stream!.metadata,kw[0]!,str[1]!);break;
      case 'stream_codec':throw new ConcatScriptRefusal(`concat demuxer: Line ${number}: the stream_codec directive is not implemented`);
      case 'stream_extradata':throw new ConcatScriptRefusal(`concat demuxer: Line ${number}: the stream_extradata directive is not implemented`);
      case 'chapter':{
        const [id,start,end]=int as [bigint,bigint,bigint];
        // avpriv_new_chapter fails for an end before the start; concatdec then "fails" with the positive ENOMEM, which
        // concat_read_header takes as success: parsing stops at this line with the files read so far.
        if(end!==INT64_MIN&&start>end){warnings.push(`Chapter end time ${end} before start ${start}`);stopped=true;break;}
        chapters.push({id,start,end});
        break;
      }
    }
    if(stopped)break;
  }
  if(!stopped){
    if(!file)fail('INVALIDDATA');
    if(file!.inpoint!==null&&file!.outpoint!==null&&(file!.inpoint>file!.outpoint||asU64(file!.outpoint-file!.inpoint)>INT64_MAX))fail('INVALIDDATA');
  }
  if(!files.length)fail('INVALIDDATA','No files to concat');
  // concat_read_header: files with a known duration (user, or outpoint - inpoint without overflow) up to the first unknown one.
  let time=0n,index=0;
  for(;index<files.length;index++){
    const current=files[index]!;
    if(current.userDuration===null){
      if(current.inpoint===null||current.outpoint===null||asU64(current.outpoint-current.inpoint)!==asU64(sat(current.outpoint-current.inpoint)))break;
      current.userDuration=BigInt.asIntN(64,current.outpoint-current.inpoint);
    }
    if(asU64(time+asU64(current.userDuration))>INT64_MAX)fail('INVALIDDATA');
    time=BigInt.asIntN(64,time+current.userDuration);
  }
  const freeze=<T extends object>(value:T)=>Object.freeze(value);
  return freeze({
    files:freeze(files.map(entry=>freeze({...entry,metadata:entry.metadata?freeze(entry.metadata.map(pair=>freeze([pair[0],pair[1]] as const))):null}))),
    streams:freeze(streams.map(entry=>freeze({id:entry.id,metadata:freeze(entry.metadata.map(pair=>freeze([pair[0],pair[1]] as const)))}))),
    chapters:freeze(chapters),duration:index===files.length?time:null,warnings:freeze(warnings)
  });
}
