// SPDX-License-Identifier: LGPL-2.1-or-later
// The ffmpeg CLI metadata and chapter semantics of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8):
// fftools/ffmpeg_mux_init.c parse_meta_type, copy_metadata, copy_chapters, copy_meta and of_add_metadata; the
// fftools/ffmpeg_opt.c -map parsing (opt_map) and map_manual's disabled types; fftools/ffmpeg_demux.c ts_offset; and
// libavformat/mux.c's muxer identification ("encoder" and the "encoder-" sweep). Dictionaries follow libavutil/dict.c
// (the swap-with-last replacement), keys and values are byte strings. See ../NOTICE-FFMETADATA.
import {ExecutionError} from '@edge-ffmpeg/core';
import {OggDict,byteStrcasecmp} from '@edge-ffmpeg/containers';
import {AV_ROUND_NEAR_INF,rescaleQRounding} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';

const DONT_OVERWRITE=16;
/** LIBAVFORMAT_IDENT of the pinned build. */
export const LIBAVFORMAT_IDENT='Lavf63.1.102';
export type MetadataStreamType='video'|'audio'|'subtitle'|'data'|'attachment';
/** An input AVStream as the metadata semantics see it; metadata null means it cannot be read faithfully (refusal says why). */
export interface MetadataInputStream {readonly type:MetadataStreamType;readonly attachedPic:boolean;readonly metadata:OggDict|null;readonly refusal?:string}
export interface MetadataChapter {readonly id:bigint;readonly timeBase:{readonly num:number;readonly den:number};readonly start:bigint;readonly end:bigint;readonly metadata:OggDict}
/** An opened input file: its global metadata, streams and chapters after avformat_find_stream_info. */
export interface MetadataInput {
  readonly url:string;
  readonly metadata:OggDict|null;readonly metadataRefusal?:string;
  readonly streams:readonly MetadataInputStream[];
  /** Why -map cannot select streams of this file (attachments, attached pictures, unmodelled track kinds). */
  readonly mapRefusal?:string;
  /** null: this input may carry chapters the port cannot read (chaptersRefusal says why). */
  readonly chapters:readonly MetadataChapter[]|null;readonly chaptersRefusal?:string;
  /** ic->start_time in AV_TIME_BASE units (null is AV_NOPTS_VALUE). */
  readonly startTimeUs:bigint|null;
}
export interface MetadataOutputStream {readonly source:{readonly file:number;readonly stream:number};readonly type:MetadataStreamType;readonly attachedPic:boolean;readonly metadata:OggDict}
export interface MetadataOutputChapter {readonly id:bigint;readonly timeBase:{readonly num:number;readonly den:number};readonly start:bigint;readonly end:bigint;readonly metadata:OggDict}
export interface MetadataOutput {readonly metadata:OggDict;readonly streams:readonly MetadataOutputStream[];readonly chapters:MetadataOutputChapter[]}

const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
/** A fatal of_open / option failure: AVERROR(EINVAL), process status 234. */
export const einval=(message:string):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode:234});};

/** strtol(nptr, &end, 0) on LP64 narrowed to int as the callers store it: whitespace, sign, 0x hex, 0 octal, decimal. */
export function strtol0(text:string,start=0):{value:number;end:number}{
  let i=start;while(/^[ \t\n\v\f\r]$/.test(text[i]??''))i++;
  let negative=false;if(text[i]==='+'||text[i]==='-'){negative=text[i]==='-';i++;}
  let base=10;
  if(text[i]==='0'&&(text[i+1]==='x'||text[i+1]==='X')&&/^[0-9a-fA-F]$/.test(text[i+2]??'')){base=16;i+=2;}else if(text[i]==='0')base=8;
  const digits=i;let value=0n;const limit=negative?(1n<<63n):(1n<<63n)-1n;let overflow=false;
  for(;;i++){const c=text[i];if(c===undefined)break;const d=/^[0-9]$/.test(c)?c.charCodeAt(0)-48:/^[a-f]$/.test(c)?c.charCodeAt(0)-87:/^[A-F]$/.test(c)?c.charCodeAt(0)-55:99;if(d>=base)break;if(!overflow){value=value*BigInt(base)+BigInt(d);if(value>limit)overflow=true;}}
  if(i===digits)return {value:0,end:start};
  const result=overflow?(negative?-(1n<<63n):(1n<<63n)-1n):negative?-value:value;
  return {value:Number(BigInt.asIntN(32,result)),end:i};
}

const TYPE_CHARS:Readonly<Record<string,MetadataStreamType>>={v:'video',V:'video',a:'audio',s:'subtitle',d:'data',t:'attachment'};
/** A parsed stream specifier of the scoped forms: "", N, T and T:N with T one of v V a s d t. */
export interface StreamSpecifier {readonly type:string|null;readonly index:number|null}
export function parseStreamSpecifier(spec:string,purpose:string):StreamSpecifier{
  if(spec==='')return {type:null,index:null};
  const match=/^(?:(\d+)|([vVasdt])(?::(\d+))?)$/.exec(spec);
  if(!match)return unsupported(`Unsupported stream specifier "${spec}" in ${purpose} (implemented: an index, v, V, a, s, d, t and type:index)`);
  if(match[1]!==undefined){const index=Number(match[1]);if(!Number.isSafeInteger(index)||index>2147483647)unsupported(`Unsupported stream specifier "${spec}" in ${purpose}`);return {type:null,index};}
  const index=match[3]===undefined?null:Number(match[3]);
  if(index!==null&&(!Number.isSafeInteger(index)||index>2147483647))unsupported(`Unsupported stream specifier "${spec}" in ${purpose}`);
  return {type:match[2]!,index};
}
/** check_stream_specifier for the scoped forms over one file's stream list. */
export function streamMatches(spec:StreamSpecifier,streams:readonly {readonly type:MetadataStreamType;readonly attachedPic:boolean}[],at:number):boolean{
  if(spec.type===null)return spec.index===null||spec.index===at;
  const typeOf=(stream:{type:MetadataStreamType;attachedPic:boolean})=>stream.type===TYPE_CHARS[spec.type!]&&!(spec.type==='V'&&stream.attachedPic);
  if(!typeOf(streams[at]!))return false;
  if(spec.index===null)return true;
  let nth=0;for(let i=0;i<at;i++)if(typeOf(streams[i]!))nth++;
  return nth===spec.index;
}

/** av_dict_copy(dst, src, flags). */
export function dictCopy(dst:OggDict,src:OggDict,flags:number):void{for(const entry of src.entries)dst.set(entry.key,entry.value,flags);}
export const cloneDict=(dict:OggDict)=>{const copy=new OggDict();dictCopy(copy,dict,0);return copy;};

/** parse_meta_type: g, s[:spec], c[:index], p[:index]; an empty specifier is global. */
interface MetaType {readonly type:'g'|'s'|'c'|'p';readonly index:number;readonly streamSpec:string}
function parseMetaType(arg:string):MetaType{
  if(!arg)return {type:'g',index:0,streamSpec:''};
  const type=arg[0]!;
  if(type==='g')return {type:'g',index:0,streamSpec:''};
  if(type==='s'){
    const rest=arg.slice(1);
    if(rest&&rest[0]!==':')einval(`Invalid metadata specifier ${rest}.`);
    return {type:'s',index:0,streamSpec:rest[0]===':'?rest.slice(1):''};
  }
  if(type==='c'||type==='p'){
    let index=0;if(arg[1]===':'){const parsed=strtol0(arg,2);index=parsed.value;}
    return {type,index,streamSpec:''};
  }
  return einval(`Invalid metadata type ${type}.`);
}
const INT64_MAX=(1n<<63n)-1n;
const US={num:1n,den:1000000n};
/** One -map_metadata[:outspec] value ("file[:inspec]"). */
export interface MetadataMapOption {readonly outspec:string;readonly value:string}
/** -metadata[:spec] key=value. */
export interface MetadataOption {readonly specifier:string;readonly value:string}
/**
 * copy_meta: the -map_metadata maps in order, the chapters (-map_chapters, or the first input that has them), then the
 * default global (input 0, minus creation_time/company_name/product_name/product_version) and stream metadata.
 * chaptersInputFile is INT_MAX without -map_chapters.
 */
export function copyMeta(inputs:readonly MetadataInput[],out:MetadataOutput,maps:readonly MetadataMapOption[],chaptersInputFile:number):void{
  let globalManual=false,streamsManual=false,chaptersManual=false;
  const readable=(input:MetadataInput):OggDict=>input.metadata??unsupported(input.metadataRefusal??`Global metadata of ${input.url} is not implemented`);
  const chaptersOf=(input:MetadataInput):readonly MetadataChapter[]=>input.chapters??unsupported(input.chaptersRefusal??`Chapters of ${input.url} are not implemented`);
  for(const map of maps){
    const parsed=strtol0(map.value),fileIndex=parsed.value,rest=map.value.slice(parsed.end);
    if(fileIndex>=inputs.length)einval(`Invalid input file index ${fileIndex} while processing metadata maps`);
    const ic=fileIndex>=0?inputs[fileIndex]!:null,inspec=rest?rest.slice(1):rest,outspec=map.outspec;
    const typeIn=parseMetaType(inspec),typeOut=parseMetaType(outspec);
    if(typeIn.type==='g'||typeOut.type==='g'||(!outspec&&!ic))globalManual=true;
    if(typeIn.type==='s'||typeOut.type==='s'||(!outspec&&!ic))streamsManual=true;
    if(typeIn.type==='c'||typeOut.type==='c'||(!outspec&&!ic))chaptersManual=true;
    if(!ic)continue;
    let metaIn:OggDict|null=null,metaOut:OggDict|null=null;
    const checkIndex=(index:number,count:number,description:string)=>{if(index<0||index>=count)einval(`Invalid ${description} index ${index} while processing metadata maps.`);};
    if(typeIn.type==='g')metaIn=readable(ic);
    else if(typeIn.type==='c'){const chapters=chaptersOf(ic);checkIndex(typeIn.index,chapters.length,'chapter');metaIn=chapters[typeIn.index]!.metadata;}
    else if(typeIn.type==='p')checkIndex(typeIn.index,0,'program');
    if(typeOut.type==='g')metaOut=out.metadata;
    else if(typeOut.type==='c'){checkIndex(typeOut.index,out.chapters.length,'chapter');metaOut=out.chapters[typeOut.index]!.metadata;}
    else if(typeOut.type==='p')checkIndex(typeOut.index,0,'program');
    if(typeIn.type==='s'){
      // check_stream_specifier parses the specifier per stream: a file without streams never parses it.
      const spec=ic.streams.length?parseStreamSpecifier(typeIn.streamSpec,'-map_metadata'):{type:null,index:null};
      for(let i=0;i<ic.streams.length;i++)if(streamMatches(spec,ic.streams,i)){const stream=ic.streams[i]!;metaIn=stream.metadata??unsupported(stream.refusal??`Stream metadata of ${ic.url} is not implemented`);break;}
      if(!metaIn)einval(`Stream specifier ${typeIn.streamSpec} does not match  any streams.`);
    }
    if(typeOut.type==='s'){
      const spec=out.streams.length?parseStreamSpecifier(typeOut.streamSpec,'-map_metadata'):{type:null,index:null};
      for(let i=0;i<out.streams.length;i++)if(streamMatches(spec,out.streams,i))dictCopy(out.streams[i]!.metadata,metaIn!,DONT_OVERWRITE);
    }else dictCopy(metaOut!,metaIn!,DONT_OVERWRITE);
  }
  // copy chapters
  let chaptersFile=chaptersInputFile;
  if(chaptersFile>=inputs.length){
    if(chaptersFile===2147483647){
      chaptersFile=-1;
      for(let i=0;i<inputs.length;i++){const chapters=inputs[i]!.chapters;if(chapters===null)unsupported(inputs[i]!.chaptersRefusal??`Chapters of ${inputs[i]!.url} are not implemented`);if(chapters!.length){chaptersFile=i;break;}}
    }else einval(`Invalid input file index ${chaptersFile} in chapter mapping.`);
  }
  if(chaptersFile>=0)copyChapters(inputs[chaptersFile]!,chaptersOf(inputs[chaptersFile]!),out,!chaptersManual);
  if(!globalManual&&inputs.length){
    dictCopy(out.metadata,readable(inputs[0]!),DONT_OVERWRITE);
    for(const key of ['creation_time','company_name','product_name','product_version'])out.metadata.set(key,null);
  }
  if(!streamsManual)for(const stream of out.streams){const source=inputs[stream.source.file]!.streams[stream.source.stream]!;dictCopy(stream.metadata,source.metadata??unsupported(source.refusal??'Stream metadata is not implemented'),DONT_OVERWRITE);}
}
/** copy_chapters without -ss/-t: ts_off = av_rescale_q(-ts_offset) where ts_offset = -ic->start_time. */
function copyChapters(input:MetadataInput,chapters:readonly MetadataChapter[],out:MetadataOutput,copyMetadata:boolean):void{
  const tsOffset=input.startTimeUs===null?0n:-input.startTimeUs;
  for(const chapter of chapters){
    const tb={num:BigInt(chapter.timeBase.num),den:BigInt(chapter.timeBase.den)};
    const tsOff=rescaleQRounding(0n-tsOffset,US,tb,AV_ROUND_NEAR_INF),rt=INT64_MAX;
    if(chapter.end<tsOff)continue;
    const start=BigInt.asIntN(64,chapter.start-tsOff),end=BigInt.asIntN(64,chapter.end-tsOff);
    const metadata=new OggDict();if(copyMetadata)dictCopy(metadata,chapter.metadata,0);
    out.chapters.push({id:chapter.id,timeBase:chapter.timeBase,start:start>0n?start:0n,end:end<rt?end:rt,metadata});
  }
}
/** of_add_metadata: -metadata[:g|s[:spec]|c[:index]|p[:index]] key=value in order; an empty value deletes. */
export function addMetadata(out:MetadataOutput,options:readonly MetadataOption[],allowChapters:boolean):void{
  for(const option of options){
    const at=option.value.indexOf('=');
    if(at<0)einval(`No '=' character in metadata string ${option.value}.`);
    const key=option.value.slice(0,at),raw=option.value.slice(at+1),value=raw?raw:null;
    const type=parseMetaType(option.specifier);
    if(type.type==='s'){
      const spec=out.streams.length?parseStreamSpecifier(type.streamSpec,'-metadata'):{type:null,index:null};
      for(let i=0;i<out.streams.length;i++)if(streamMatches(spec,out.streams,i))out.streams[i]!.metadata.set(key,value);
    }else if(type.type==='g')out.metadata.set(key,value);
    else if(type.type==='c'){
      if(type.index<0||type.index>=out.chapters.length)einval(`Invalid chapter index ${type.index} in metadata specifier.`);
      if(!allowChapters)unsupported('-metadata:c (chapter metadata) is not implemented for this muxer');
      out.chapters[type.index]!.metadata.set(key,value);
    }else einval(`Invalid program index ${type.index} in metadata specifier.`);
  }
}
/** mux.c init_muxer: "encoder" set to LIBAVFORMAT_IDENT (deleted under AVFMT_FLAG_BITEXACT), then the "encoder-" sweep. */
export function identifyMuxer(metadata:OggDict,bitexact:boolean):void{
  metadata.set('encoder',bitexact?null:LIBAVFORMAT_IDENT);
  // for (e = NULL; e = av_dict_get(m, "encoder-", e, AV_DICT_IGNORE_SUFFIX); ) av_dict_set(&m, e->key, NULL, 0);
  // The search resumes after the deleted slot, which now holds the former last entry.
  const prefix='encoder-';
  for(let i=0;i<metadata.entries.length;){
    let found=-1;for(let j=i;j<metadata.entries.length;j++){const key=metadata.entries[j]!.key;if(key.length>=prefix.length&&byteStrcasecmp(key.slice(0,prefix.length),prefix)===0){found=j;break;}}
    if(found<0)break;
    metadata.set(metadata.entries[found]!.key,null);i=found+1;
  }
}
/** -map_chapters: parse_number(OPT_TYPE_INT) for the decimal forms the port accepts. */
export function parseChaptersInputFile(value:string|null):number{
  if(value===null||!/^[+-]?\d+$/.test(value))return unsupported(`Unsupported -map_chapters value ${JSON.stringify(value)} (decimal integers are implemented)`);
  const number=Number(value);
  if(!Number.isSafeInteger(number)||number<-2147483648||number>2147483647)return unsupported(`Unsupported -map_chapters value ${value}`);
  return number;
}
/** The -map_metadata values the port accepts: a decimal file index (strtol base 0 forms with 0x or a leading 0 are refused). */
export function checkMetadataMapValue(value:string|null):string{
  if(value===null||!/^-?(0|[1-9]\d{0,8})(?:[^0-9xX].*)?$/.test(value))return unsupported(`Unsupported -map_metadata value ${JSON.stringify(value)}`);
  return value;
}
/** One explicit -map: file index, parsed specifier and the trailing '?'. */
export interface StreamMapOption {readonly file:number;readonly spec:StreamSpecifier;readonly optional:boolean}
/** opt_map for "[-]file[:spec][?]" with the scoped specifiers; negative maps, link labels and view specifiers are refused. */
export function parseStreamMap(value:string|null,inputCount:number):StreamMapOption{
  const text=value??'';
  if(text.startsWith('-')||text.startsWith('['))return unsupported(`Unsupported stream map ${JSON.stringify(text)} (negative maps and filtergraph labels are not implemented)`);
  const match=/^(0|[1-9]\d{0,8})(?::([^?]*))?(\?)?$/.exec(text);
  if(!match)return unsupported(`Unsupported stream map ${JSON.stringify(text)}`);
  const file=Number(match[1]);
  if(file>=inputCount)einval(`Invalid input file index: ${file}.`);
  return {file,spec:parseStreamSpecifier(match[2]??'','-map'),optional:match[3]!==undefined};
}

const utf8=new TextEncoder();
/** UTF-8 bytes of a JS string (a command-line argument or a decoded demuxer string) as a byte string. */
export function byteStringOf(text:string):string{const bytes=utf8.encode(text);let out='';for(let i=0;i<bytes.length;i+=8192)out+=String.fromCharCode(...bytes.subarray(i,i+8192));return out;}
/** The metadata options of one output file, in command order (shared with the Matroska copy route). */
export interface MetadataCliOptions {readonly maps:readonly MetadataMapOption[];readonly metadata:readonly MetadataOption[];readonly chaptersInputFile:number}
/** Splits -map_metadata[:spec], -map_chapters and -metadata[:spec] off an output option list. */
export function takeMetadataOptions(option:Option,into:{maps:MetadataMapOption[];metadata:MetadataOption[];chaptersInputFile:number}):boolean{
  const base=option.name.split(':')[0]!,specifier=option.name.includes(':')?option.name.slice(option.name.indexOf(':')+1):'';
  if(base==='-map_metadata'){into.maps.push({outspec:specifier,value:checkMetadataMapValue(option.value)});return true;}
  if(base==='-map_chapters'){if(specifier)unsupported(`Unsupported option ${option.name}`);into.chaptersInputFile=parseChaptersInputFile(option.value);return true;}
  if(base==='-metadata'){into.metadata.push({specifier,value:byteStringOf(option.value??'')});return true;}
  return false;
}

