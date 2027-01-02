// SPDX-License-Identifier: LGPL-2.1-or-later
// URL protocols over the virtual filesystem, following the pinned FFmpeg 9.0.2 libavformat/data_uri.c (data_open,
// data_read), md5proto.c (md5_open, md5_write, md5_close), concat.c (concat_open, concat_read, concat_seek), subfile.c
// (subfile_options, subfile_open, subfile_read, subfile_seek), avio.c (url_find_protocol through concatFindProtocol,
// url_alloc_for_protocol's read/write capability check and "proto,,key,value,,:" option string, ffurl_open_whitelist's
// av_opt_set_dict, ffurl_connect's protocol whitelist and default_whitelist) and libavutil/base64.c (av_base64_decode).
// The command's protocol URLs are resolved here, before any backend runs: inputs become synthetic virtual files every
// demuxer reads like a plain file, md5: outputs become synthetic write handles that hash what the muxer writes and
// write the digest where md5_close does. Only the shapes whose Native bytes equal those of a seekable file are accepted;
// the rest is refused before any output is opened. See ../NOTICE-URL-PROTOCOLS.
import {ExecutionError,InputNotFoundError,InputReadError,OutputIsDirectoryError,OutputParentNotFoundError,PathNotDirectoryError,PermissionDeniedError} from '@edge-ffmpeg/core';
import type {BackendContext,ExecutionBackend,ReadHandle,VirtualFileSystem,WriteHandle,WriteOptions} from '@edge-ffmpeg/core';
import type {FileContext,Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {CONCAT_WRITE_ONLY_PROTOCOLS,concatFindProtocol,createDigest,digestHex} from '@edge-ffmpeg/containers';

/** AVERROR values a protocol open reports: av_err2str text and the process status (the low byte of the negative errno). */
export const PROTOCOL_STATUS={
 EINVAL:{text:'Invalid argument',exit:234,code:'invalid-arguments'},
 ENOENT:{text:'No such file or directory',exit:254,code:'input-not-found'},
 ENOTDIR:{text:'Not a directory',exit:236,code:'path-not-directory'},
 EACCES:{text:'Permission denied',exit:243,code:'permission-denied'},
 EISDIR:{text:'Is a directory',exit:235,code:'output-is-directory'},
 EIO:{text:'Input/output error',exit:251,code:'invalid-data'},
 ERANGE:{text:'Result too large',exit:222,code:'invalid-arguments'},
 INVALIDDATA:{text:'Invalid data found when processing input',exit:183,code:'invalid-data'},
 PROTOCOL_NOT_FOUND:{text:'Protocol not found',exit:8,code:'invalid-arguments'}
} as const;
export type ProtocolStatus=keyof typeof PROTOCOL_STATUS;
/** A Native protocol open failure: the lines av_log prints (context prefixes dropped) and the AVERROR. */
export class ProtocolOpenFailure extends Error {
 constructor(readonly status:ProtocolStatus,readonly log:readonly string[]){super(log.at(-1)??PROTOCOL_STATUS[status].text);}
}
/** A shape Native accepts whose Edge behaviour is not ported. */
export class ProtocolRefusal extends Error {}
const refuse=(message:string):never=>{throw new ProtocolRefusal(message);};
const fail=(status:ProtocolStatus,...log:string[]):never=>{throw new ProtocolOpenFailure(status,log);};
const INT64_MAX=(1n<<63n)-1n;
/** The AVIOContext buffer (IO_BUFFER_SIZE) a data: URL is read through: Native cannot seek or size a data: input (no
 * url_seek), so only payloads that stay whole in that buffer behave like a file for every demuxer seek. */
export const DATA_URI_MAX_BYTES=32768;
/** Demuxer names a data: payload may declare with -f (wavdec.c and the mov demuxer's comma-separated name list). */
const DATA_URI_FORMATS=new Set(['wav','mov','mp4','m4a','3gp','3g2','mj2']);
/** ffurl_connect's default_whitelist of the ported protocols (data has none). */
const DEFAULT_WHITELIST:Readonly<Record<string,string>>={concat:'concat,file,subfile',subfile:'file',file:'file,crypto,data'};
/** Muxers whose output bytes do not depend on a seekable AVIOContext (no trailer seek-back, no seekable check): the md5
 * protocol has no url_seek, so every other muxer writes its non-seekable layout (or fails) there. */
export const MD5_OUTPUT_MUXERS:ReadonlySet<string>=new Set(['crc','framecrc','framemd5','framehash','hash','md5','streamhash','rawvideo',
 's8','u8','s16le','s16be','u16le','u16be','s24le','s24be','u24le','u24be','s32le','s32be','u32le','u32be','f32le','f32be','f64le','f64be','alaw','mulaw']);
/** Protocols of the reference Native opens for reading whose behaviour is not ported here. */
const UNPORTED_INPUT_PROTOCOLS=new Set(['concatf','crypto','cache','async']);

// ---------------------------------------------------------------- libavutil/base64.c
const MAP2=(()=>{
 const map=new Uint8Array(256).fill(0xff);map[0]=0xfe;map[61]=0xfe;map[43]=0x3e;map[47]=0x3f;
 for(let i=0;i<10;i++)map[48+i]=0x34+i;
 for(let i=0;i<26;i++){map[65+i]=i;map[97+i]=0x1a+i;}
 return map;
})();
/**
 * av_base64_decode(out, in, outSize) over the NUL-terminated input: the decoded bytes, or null for AVERROR_INVALIDDATA
 * (the character that stopped decoding is not '=' or the terminator). Decoding stops silently once outSize is reached.
 */
export function avBase64Decode(input:Uint8Array,outSize:number):Uint8Array|null{
 const text=new Uint8Array(input.length+1);text.set(input);
 const out=new Uint8Array(Math.max(outSize,0)+3);
 let dst=0,at=0,bits=0xff,v=0;
 // BASE64_DEC_STEP(i): false when the character jumps to out<i>.
 const step=(i:number):boolean=>{bits=MAP2[text[at+i]??0]!;if(bits&0x80)return false;v=i?((v<<6)+bits)>>>0:bits;return true;};
 const finish=(label:0|1|2|3):Uint8Array|null=>{
  if(label===3){if(outSize-dst)out[dst++]=(v>>>10)&0xff;v=(v<<2)>>>0;}
  if(label>=2){if(outSize-dst)out[dst++]=(v>>>4)&0xff;}
  return bits&1?null:out.slice(0,dst);
 };
 while(outSize-dst>3){
  for(let i=0;i<4;i++)if(!step(i))return finish(i as 0|1|2|3);
  out[dst]=(v>>>16)&0xff;out[dst+1]=(v>>>8)&0xff;out[dst+2]=v&0xff;dst+=3;at+=4;
 }
 if(outSize-dst){
  for(let i=0;i<4;i++)if(!step(i))return finish(i as 0|1|2|3);
  out[dst++]=(v>>>16)&0xff;
  if(outSize-dst)out[dst++]=(v>>>8)&0xff;
  if(outSize-dst)out[dst++]=v&0xff;
  at+=4;
 }
 // validity_check: the remaining characters are consumed without output.
 for(;;){if(!step(0))return finish(0);at++;}
}

// ---------------------------------------------------------------- data_uri.c
const latin1=(bytes:Uint8Array)=>new TextDecoder().decode(bytes);
/** data_open over the URL bytes after "data:": the payload bytes data_read returns. */
export function dataUriPayload(uri:Uint8Array):Uint8Array{
 const comma=uri.indexOf(0x2c);
 if(comma<0)fail('EINVAL',"No ',' delimiter in URI");
 let base64=false;
 for(let opt=0;opt<comma;){
  const semicolon=uri.subarray(opt,comma).indexOf(0x3b),next=semicolon<0?comma:opt+semicolon;
  if(opt===0){
   if(!uri.subarray(opt,next).includes(0x2f))fail('EINVAL',`Invalid content-type '${latin1(uri.subarray(opt,next))}'`);
  }else if(asciiPrefixFold(uri.subarray(opt,next),'base64'))base64=true;
  opt=next+1;
 }
 const data=uri.subarray(comma+1);
 if(!base64)return data.slice();
 const decoded=avBase64Decode(data,3*Math.floor(data.length/4)+1);
 if(decoded===null)fail('INVALIDDATA','Invalid base64 in URI');
 return decoded!;
}
/** !av_strncasecmp(opt, word, length): opt (length bytes) is an ASCII case-insensitive prefix of word, or longer text
 * that matches through word's terminator (never: the terminator differs from any byte of opt). */
function asciiPrefixFold(opt:Uint8Array,word:string):boolean{
 if(opt.length>word.length)return false;
 for(let i=0;i<opt.length;i++){const c=opt[i]!;if((c>=65&&c<=90?c+32:c)!==word.charCodeAt(i))return false;}
 return true;
}

// ---------------------------------------------------------------- subfile.c options
/**
 * A subfile AVOption value as set_string_number reads it. Only plain decimal integers are ported. The out-of-range
 * line prints the double strtod made of the text with %f: BigInt(Number(text)) is that double's exact decimal
 * expansion (Number rounds to nearest like strtod), so -9007199254740993 prints as -9007199254740992.000000.
 */
function subfileNumber(name:string,value:string,form:'url'|'dict',urlOptions:string):bigint{
 if(!/^[+-]?\d{1,20}$/.test(value))refuse(`subfile: the ${name} value '${value}' is not a plain decimal integer (av_expr option values are not implemented)`);
 const number=BigInt(value);
 if(number<0n){
  const line=`Value ${BigInt(Number(value))}.000000 for parameter '${name}' out of range [0 - 9.22337e+18]`;
  if(form==='url')fail('EINVAL',line,`Error parsing options string ${urlOptions}`);
  fail('ERANGE',line,`Error setting option ${name} to value ${value}.`);
 }
 if(number>1n<<53n)refuse(`subfile: the ${name} value ${value} exceeds 2^53 (Native rounds it through a double)`);
 return number;
}
export interface SubfileUrl {readonly start:bigint;readonly end:bigint;readonly filename:string}
/**
 * url_alloc_for_protocol's option string for the subfile protocol ("subfile" followed by ',' and a separator character,
 * then key<sep>value<sep> pairs until an empty key), applied over subfile_options' defaults, and the filename it leaves.
 */
export function parseSubfileUrl(url:string):SubfileUrl{
 let start=0n,end=0n,filename=url;
 if(url.startsWith('subfile')&&url[7]===','){
  const options=url.slice(7),sep=url[8]!;
  let p=9,key=-1;
  for(;;){
   key=url.indexOf(sep,p);
   if(key<0||!(p<key))break;
   const val=url.indexOf(sep,key+1);
   if(val<0)break;
   const name=url.slice(p,key),value=url.slice(key+1,val);
   if(name!=='start'&&name!=='end')fail('EINVAL',`Key '${name}' not found.`,`Error parsing options string ${options}`);
   const number=subfileNumber(name,value,'url',options);
   if(name==='start')start=number;else end=number;
   p=val+1;
  }
  if(p!==key)fail('EINVAL',`Error parsing options string ${options}`);
  filename='subfile'+url.slice(key+1);
 }
 return {start,end,filename};
}

// ---------------------------------------------------------------- sources
/** A random-access byte source with the size avio_size reports. */
interface Source {readonly size:bigint;readAt(offset:bigint,length:number,signal?:AbortSignal):Promise<Uint8Array>;readonly probeRead?:(signal?:AbortSignal)=>Promise<void>}
const EMPTY=new Uint8Array(0);
function memorySource(bytes:Uint8Array):Source{
 return Object.freeze({size:BigInt(bytes.length),async readAt(offset:bigint,length:number,signal?:AbortSignal){signal?.throwIfAborted();if(offset<0n||length<0)throw new RangeError('Invalid read range');if(offset>=BigInt(bytes.length))return EMPTY;const at=Number(offset);return bytes.slice(at,Math.min(bytes.length,at+length));}});
}
/** concat_read/concat_seek: the nodes laid end to end; a read stops at the node holding its first byte (a short read). */
function concatSource(nodes:readonly Source[]):Source{
 const starts:bigint[]=[];let total=0n;
 for(const node of nodes){starts.push(total);total+=node.size;}
 return Object.freeze({size:total,async readAt(offset:bigint,length:number,signal?:AbortSignal){
  signal?.throwIfAborted();if(offset<0n||length<0)throw new RangeError('Invalid read range');
  if(offset>=total||length===0)return EMPTY;
  let index=nodes.length-1;while(index>0&&starts[index]!>offset)index--;
  // Zero-size nodes are skipped the way concat_read moves to the next node at EOF.
  while(index<nodes.length-1&&offset-starts[index]!>=nodes[index]!.size)index++;
  const node=nodes[index]!,local=offset-starts[index]!,available=node.size-local;
  return node.readAt(local,Number(BigInt(length)<available?BigInt(length):available),signal);
 },...(nodes[0]?.probeRead?{probeRead:nodes[0].probeRead}:{})});
}
/** subfile_read/subfile_seek over [start, end) of the inner source. */
function windowSource(inner:Source,start:bigint,end:bigint):Source{
 const size=end-start;
 return Object.freeze({size,async readAt(offset:bigint,length:number,signal?:AbortSignal){
  signal?.throwIfAborted();if(offset<0n||length<0)throw new RangeError('Invalid read range');
  if(offset>=size||length===0)return EMPTY;
  const rest=size-offset;
  return inner.readAt(start+offset,Number(BigInt(length)<rest?BigInt(length):rest),signal);
 },...(inner.probeRead?{probeRead:inner.probeRead}:{})});
}

// ---------------------------------------------------------------- ffurl_open_whitelist
/** The errno of an initial VFS open, or null for other errors. */
function openErrno(error:unknown):ProtocolStatus|null{
 if(error instanceof InputNotFoundError)return 'ENOENT';
 if(error instanceof PathNotDirectoryError)return 'ENOTDIR';
 if(error instanceof PermissionDeniedError)return 'EACCES';
 return null;
}
const MAX_NESTING=16;
interface OpenOptions {readonly filesystem:VirtualFileSystem;readonly signal:AbortSignal}
/** file_open over the VFS: absolute virtual paths only (the host working directory Native resolves relative names
 * against does not exist here). */
async function openFile(url:string,options:OpenOptions):Promise<Source>{
 const path=url.startsWith('file:')?url.slice(5):url;
 if(path==='')fail('ENOENT');
 if(!path.startsWith('/'))refuse(`'${url}': protocol inner files must be absolute virtual paths`);
 if(/[\\\0]/.test(path)||path.split('/').some(part=>part==='.'||part==='..'))refuse(`'${url}': protocol inner paths with '.', '..' or backslash components are not implemented`);
 options.signal.throwIfAborted();
 let handle:ReadHandle;
 try{handle=await options.filesystem.openRead(path);await handle.probeRead?.(options.signal);}
 catch(error){
  const errno=openErrno(error);if(errno!==null)fail(errno);
  if(error instanceof InputReadError&&error.message==='Is a directory')refuse(`'${url}': a directory as a protocol inner file is not implemented`);
  throw error;
 }
 return Object.freeze({size:handle.size,readAt:handle.readAt.bind(handle),...(handle.probeRead?{probeRead:handle.probeRead.bind(handle)}:{})});
}
/** -start/-end given to the input as the AVDictionary av_opt_set_dict walks on the subfile context: one entry per key
 * holding its last value, in dictionary order (see collapseDictionary). */
export type SubfileDictionary=readonly (readonly ['start'|'end',string])[];
/**
 * ffurl_open_whitelist(url, AVIO_FLAG_READ, whitelist): the protocol, url_alloc_for_protocol's read check and option
 * string, the subfile dictionary options, ffurl_connect's whitelist check and default whitelist, then url_open.
 */
async function openUrl(url:string,whitelist:string|null,dict:SubfileDictionary|null,options:OpenOptions,depth:number):Promise<Source>{
 if(depth>MAX_NESTING)refuse('Protocol URLs nested more than 16 levels deep are not implemented');
 const name=concatFindProtocol(url);
 if(name===null)fail('PROTOCOL_NOT_FOUND');
 if(CONCAT_WRITE_ONLY_PROTOCOLS.includes(name!))fail('EIO',`Impossible to open the '${name}' protocol for reading`);
 let subfile:SubfileUrl|null=null;
 if(name==='file'&&url.startsWith('file,'))fail('EINVAL',`Error parsing options string ${url.slice(4)}`);
 if(name==='subfile')subfile=parseSubfileUrl(url);
 if(dict&&name==='subfile'){
  let {start,end}=subfile!;
  for(const [key,value] of dict){const number=subfileNumber(key,value,'dict','');if(key==='start')start=number;else end=number;}
  subfile={...subfile!,start,end};
 }
 if(whitelist!==null&&!whitelist.split(',').includes(name!))fail('EINVAL',`Protocol '${name}' not on whitelist '${whitelist}'!`);
 const effective=whitelist??DEFAULT_WHITELIST[name!]??null;
 switch(name){
  case 'file':return openFile(url,options);
  case 'data':return memorySource(dataUriPayload(new TextEncoder().encode(url.slice(5))));
  case 'concat':{
   // concat_open: nodes split at '|', runs of separators skipped, every node opened with the inherited whitelist.
   const uri=url.slice(7);
   if(!uri)fail('ENOENT');
   const nodes:Source[]=[];
   for(let at=0;at<uri.length;){
    let length=0;while(at+length<uri.length&&uri[at+length]!=='|')length++;
    const node=uri.slice(at,at+length);
    at+=length;while(at<uri.length&&uri[at]==='|')at++;
    nodes.push(await openUrl(node,effective,null,options,depth+1));
   }
   return concatSource(nodes);
  }
  case 'subfile':{
   const {start,filename}=subfile!,end=subfile!.end===0n?INT64_MAX:subfile!.end;
   if(end<=start)fail('EINVAL','end before start');
   const inner=await openUrl(filename.startsWith('subfile:')?filename.slice(8):filename,effective,null,options,depth+1);
   if(start>=inner.size)refuse(`subfile: start ${start} is at or past the end of the ${inner.size}-byte input (Native reads an empty input there)`);
   if(end!==INT64_MAX&&end>inner.size)refuse(`subfile: end ${end} is past the end of the ${inner.size}-byte input (Native reports the requested end as the input size)`);
   return windowSource(inner,start,end===INT64_MAX?inner.size:end);
  }
  default:return refuse(`The '${name}' protocol is not implemented as a protocol inner URL`);
 }
}

// ---------------------------------------------------------------- command resolution
const declared=(options:readonly Option[])=>options.filter(option=>option.name==='-f').at(-1)?.value??null;
const INPUT_PREFIX='/edge-ffmpeg-protocol-input-',OUTPUT_PREFIX='/edge-ffmpeg-protocol-output-';
/** The extension av_match_ext sees in the whole URL (after its last '.'), kept when it can name a virtual file. */
function urlExtension(url:string):string{
 const dot=url.lastIndexOf('.');
 if(dot<0)return '';
 const ext=url.slice(dot+1);
 return /^[A-Za-z0-9_+-]{1,16}$/.test(ext)?'.'+ext:'';
}
/** md5_close's digest destination: a virtual file, or standard output when the URL names none. */
interface Md5Output {readonly url:string;readonly target:string|null}
export interface ProtocolResolution {
 readonly command:ParsedCommand;
 readonly filesystem:VirtualFileSystem;
 /** Backend output paths as the caller sees them: md5: outputs become their digest file, or disappear (stdout). */
 mapOutputs(outputs:readonly string[]):string[];
}
/**
 * fftools' av_dict_set of each -start/-end occurrence into the input's dictionary. av_dict_set on an existing key frees
 * its entry, moves the dictionary's last entry into that slot and appends the new value at the end, so the dictionary
 * keeps only the last value per key, and the key set last comes after the other one (the moved unrelated entries never
 * reorder these two). av_opt_set_dict then applies exactly these entries in this order: an earlier invalid value that
 * a later one replaces is never checked.
 */
export function collapseDictionary(entries:SubfileDictionary):SubfileDictionary{
 const dict:(readonly ['start'|'end',string])[]=[];
 for(const entry of entries){
  const at=dict.findIndex(([key])=>key===entry[0]);
  if(at>=0){const last=dict.pop()!;if(at<dict.length)dict[at]=last;}
  dict.push(entry);
 }
 return dict;
}
/** The -start/-end dictionary of one input, and its other options. Forms with a stream specifier are refused. */
function takeSubfileOptions(file:FileContext):{readonly dict:SubfileDictionary;readonly options:Option[]}{
 const dict:(readonly ['start'|'end',string])[]=[],options:Option[]=[];
 for(const option of file.options){
  const base=option.name.split(':')[0];
  if(base!=='-start'&&base!=='-end'){options.push(option);continue;}
  if(option.name!==base)refuse(`${option.name}: stream specifiers on the subfile protocol options are not implemented`);
  dict.push([base.slice(1) as 'start'|'end',option.value??'']);
 }
 return {dict:collapseDictionary(dict),options};
}
const failure=(error:unknown,output:string|null):unknown=>{
 if(error instanceof ProtocolRefusal)return new ExecutionError('unsupported-command',error.message);
 if(error instanceof ProtocolOpenFailure){
  const value=PROTOCOL_STATUS[error.status];
  return new ExecutionError(value.code,output===null?`Error opening input: ${value.text}`:`Error opening output ${output}: ${value.text}`,{exitCode:value.exit});
 }
 return error;
};
/**
 * Resolves the command's protocol URLs before any output opens: data:, concat: and subfile inputs become synthetic
 * virtual files, md5: outputs synthetic digest writers. Native failures are reported with their log lines and status;
 * unported shapes are refused.
 */
export async function resolveUrlProtocols(command:ParsedCommand,context:BackendContext):Promise<ProtocolResolution|null>{
 const base=context.filesystem,inputs=new Map<string,Source>(),outputs=new Map<string,Md5Output>();
 const report=(log:readonly string[])=>{for(const message of log)context.reportDiagnostic?.({code:'protocol',message});};
 const resolvedInputs:FileContext[]=[],resolvedOutputs:FileContext[]=[];
 for(const file of command.outputs)for(const option of file.options){const name=option.name.split(':')[0];if(name==='-start'||name==='-end')throw new ExecutionError('unsupported-command',`${option.name} is a subfile protocol input option; it is not implemented for outputs`);}
 for(const [index,file] of command.inputs.entries()){
  const format=declared(file.options),name=format==='lavfi'?null:concatFindProtocol(file.url);
  let dict:SubfileDictionary=[],options:Option[]=file.options;
  try{
   ({dict,options}=takeSubfileOptions(file));
   if(name!=='subfile'&&dict.length)refuse(`-${dict[0]![0]} applies to subfile protocol inputs only (Native reports "Option ${dict[0]![0]} not found." for '${file.url}')`);
   if(name==='data'||name==='concat'||name==='subfile'){
    if(format==='image2'||format==='concat')refuse(`-f ${format} over the ${name} protocol is not implemented (the demuxer opens further files relative to the URL)`);
    const source=await openUrl(file.url,null,name==='subfile'?dict:null,{filesystem:base,signal:context.signal},0);
    if(name==='data')await acceptDataPayload(source,format);
    const path=INPUT_PREFIX+index+urlExtension(file.url);
    inputs.set(path,source);resolvedInputs.push({url:path,options});continue;
   }
   if(name!==null&&CONCAT_WRITE_ONLY_PROTOCOLS.includes(name))fail('EIO',`Impossible to open the '${name}' protocol for reading`);
   if(name!==null&&UNPORTED_INPUT_PROTOCOLS.has(name))refuse(`The ${name} protocol is not implemented ('${file.url}')`);
  }catch(error){if(error instanceof ProtocolOpenFailure)report(error.log);throw failure(error,null);}
  resolvedInputs.push(dict.length?{url:file.url,options}:file);
 }
 for(const [index,file] of command.outputs.entries()){
  const format=declared(file.options),name=concatFindProtocol(file.url);
  try{
   if(name==='data'||name==='concat'||name==='subfile')fail('EIO',`Impossible to open the '${name}' protocol for writing`);
   if(name==='md5'&&format!=='null'){
    if(format===null)refuse(`md5: output '${file.url}' needs -f (format guessing from the digest URL is not implemented)`);
    if(!MD5_OUTPUT_MUXERS.has(format!))refuse(`md5: output with the ${format} muxer is not implemented (the md5 protocol is not seekable; only muxers whose bytes do not depend on seeking are ported: ${[...MD5_OUTPUT_MUXERS].join(', ')})`);
    const rest=file.url.slice(4),target=rest===''?null:rest.startsWith('file:')?rest.slice(5):rest;
    if(target!==null&&(!target.startsWith('/')||target==='/'||/[\\\0]/.test(target)))refuse(`md5: digest destination '${rest}' must be an absolute virtual file path (nested protocols and relative names are not implemented)`);
    const path=OUTPUT_PREFIX+index;
    outputs.set(path,{url:file.url,target});resolvedOutputs.push({url:path,options:file.options});continue;
   }
  }catch(error){if(error instanceof ProtocolOpenFailure)report(error.log);throw failure(error,file.url);}
  resolvedOutputs.push(file);
 }
 if(!inputs.size&&!outputs.size&&resolvedInputs.every((file,index)=>file===command.inputs[index]))return null;
 const filesystem:VirtualFileSystem={
  openRead:path=>{const source=inputs.get(path);return source?Promise.resolve(source):base.openRead(path);},
  openWrite:(path,options)=>{const output=outputs.get(path);return output?Promise.resolve(md5Writer(output,base,context)):base.openWrite(path,options);},
  ...(base.outputExists?{outputExists:(path:string,signal?:AbortSignal,options?:WriteOptions)=>outputs.has(path)?Promise.resolve(false):base.outputExists!(path,signal,options)}:{})
 };
 return {
  command:{global:command.global,inputs:resolvedInputs,outputs:resolvedOutputs},
  filesystem,
  mapOutputs:list=>list.flatMap(path=>{const output=outputs.get(path);return output?output.target===null?[]:[output.target]:[path];})
 };
}
/** A data: payload is accepted when it fits the AVIOContext buffer and is a WAV or ISO BMFF file. */
async function acceptDataPayload(source:Source,format:string|null):Promise<void>{
 if(source.size>BigInt(DATA_URI_MAX_BYTES))refuse(`data: payloads over ${DATA_URI_MAX_BYTES} bytes are not implemented (Native reads data: URLs without seeking or a known size, which changes demuxing past its ${DATA_URI_MAX_BYTES}-byte I/O buffer)`);
 if(format!==null&&!DATA_URI_FORMATS.has(format))refuse(`-f ${format} over the data protocol is not implemented (only wav and mov/mp4 payloads are ported)`);
 const head=await source.readAt(0n,12);
 const tag=(at:number)=>String.fromCharCode(...head.subarray(at,at+4));
 if(!(head.length===12&&(tag(0)==='RIFF'&&tag(8)==='WAVE'||tag(4)==='ftyp')))refuse('data: payloads other than RIFF/WAVE and ISO BMFF (ftyp) files are not implemented (Native demuxes data: URLs without a known size, which changes the duration and padding logic of other demuxers such as mp3)');
}
/** md5_write/md5_close: the digest of every written byte, lowercase hex and a newline, written to the target (opened only
 * at close, always truncating: fftools' overwrite check applies to file URLs only) or to standard output. */
function md5Writer(output:Md5Output,base:VirtualFileSystem,context:BackendContext):WriteHandle{
 const digest=createDigest('MD5')!;let state:'open'|'closed'='open';
 return {
  async write(chunk){if(state!=='open')throw new Error('md5 output is closed');digest.update(chunk,context.signal);},
  async commit(){
   if(state!=='open')throw new Error('md5 output is closed');
   state='closed';
   const text=digestHex(digest);
   if(output.target===null){context.reportDiagnostic?.({code:'protocol-stdout',message:text});return;}
   let writer:WriteHandle;
   try{writer=await base.openWrite(output.target,{overwrite:true});}
   catch(error){
    const status:ProtocolStatus|null=error instanceof OutputParentNotFoundError?'ENOENT':error instanceof PathNotDirectoryError?'ENOTDIR':error instanceof PermissionDeniedError?'EACCES':error instanceof OutputIsDirectoryError?'EISDIR':null;
    if(status===null)throw error;
    const value=PROTOCOL_STATUS[status];
    throw new ExecutionError(value.code,`Error closing file: ${value.text}`,{exitCode:value.exit});
   }
   try{await writer.write(new TextEncoder().encode(text+'\n'));await writer.commit();}
   catch(error){try{await writer.abort(error);}catch{/* the write error is reported */}throw error;}
  },
  async abort(){state='closed';}
 };
}
/** A backend that resolves the command's URL protocols first and runs the inner backend over the synthetic files. */
export function withUrlProtocols(backend:ExecutionBackend):ExecutionBackend{
 return Object.freeze({async execute(command,context){
  const resolution=await resolveUrlProtocols(command,context);
  if(!resolution)return backend.execute(command,context);
  const outputs=await backend.execute(resolution.command,{...context,filesystem:resolution.filesystem});
  return resolution.mapOutputs(outputs);
 }} satisfies ExecutionBackend);
}
