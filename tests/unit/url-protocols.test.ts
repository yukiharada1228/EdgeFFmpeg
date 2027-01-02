import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {ExecutionError,InputNotFoundError} from '@edge-ffmpeg/core';
import type {BackendContext,ExecutionBackend,ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {avBase64Decode,dataUriPayload,parseSubfileUrl,collapseDictionary,resolveUrlProtocols,withUrlProtocols,ProtocolOpenFailure,ProtocolRefusal,DATA_URI_MAX_BYTES,MD5_OUTPUT_MUXERS} from '@edge-ffmpeg/avformat';

/** Deterministic LCG. */
const random=(seed:number)=>{let state=seed>>>0;return ()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};};
const ascii=(text:string)=>Uint8Array.from(text,char=>char.charCodeAt(0));
const ALPHABET='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Independent restatement of av_base64_decode: the alphabet prefix decoded the usual way, cut to outSize; invalid when
 * the first non-alphabet byte is neither '=' nor the end of the string. */
function naiveBase64(text:string,outSize:number):Uint8Array|null{
 let end=0;while(end<text.length&&ALPHABET.includes(text[end]!))end++;
 if(end<text.length&&text[end]!=='=')return null;
 const prefix=text.slice(0,end),bits=prefix.length*6,bytes:number[]=[];
 let acc=0n;for(const char of prefix)acc=(acc<<6n)|BigInt(ALPHABET.indexOf(char));
 const whole=Math.floor(bits/8);for(let i=0;i<whole;i++)bytes.push(Number((acc>>BigInt(bits-8*(i+1)))&255n));
 return Uint8Array.from(bytes.slice(0,Math.max(outSize,0)));
}
it('decodes base64 exactly like av_base64_decode, including truncation at outSize and the validity scan',()=>{
 const next=random(7);let checked=0;
 for(let trial=0;trial<3000;trial++){
  const length=Math.floor(next()*40),bytes=Buffer.from(Array.from({length},()=>Math.floor(next()*256)));
  let text=bytes.toString('base64');
  const mutation=Math.floor(next()*6);
  if(mutation===1)text=text.replace(/=+$/,'');
  else if(mutation===2)text+='=='+'!@#'[Math.floor(next()*3)];
  else if(mutation===3&&text.length)text=text.slice(0,Math.floor(next()*text.length))+'*'+text.slice(Math.floor(next()*text.length));
  else if(mutation===4)text+=ALPHABET[Math.floor(next()*64)]!.repeat(Math.floor(next()*5));
  for(const outSize of [3*Math.floor(text.length/4)+1,Math.floor(next()*40),0,1,2,3,4,1000]){
   const actual=avBase64Decode(ascii(text),outSize),expected=naiveBase64(text,outSize);
   if(expected===null)expect(actual,text+' '+outSize).toBeNull();else expect(actual&&Buffer.from(actual).toString('hex'),text+' '+outSize).toBe(Buffer.from(expected).toString('hex'));
   checked++;
  }
 }
 expect(checked).toBe(24000);
 expect(Buffer.from(avBase64Decode(ascii('SGVsbG8='),7)!).toString()).toBe('Hello');
 expect(avBase64Decode(ascii('SGVsbG8@'),7)).toBeNull();
});

/** Independent restatement of data_open's header walk. */
function naiveDataUri(uri:string):{error:string}|{base64:boolean;payload:string}{
 const comma=uri.indexOf(',');
 if(comma<0)return {error:"No ',' delimiter in URI"};
 const parts=uri.slice(0,comma).split(';');
 // An empty header has no parts to check (the loop does not run).
 if(comma>0&&!parts[0]!.includes('/'))return {error:`Invalid content-type '${parts[0]}'`};
 // The option after a trailing ';' starts at the comma and is never visited.
 const options=parts.slice(1);if(options.at(-1)==='')options.pop();
 const base64=comma>0&&options.some(part=>'base64'.startsWith(part.toLowerCase()));
 return {base64,payload:uri.slice(comma+1)};
}
it('parses data: URIs like data_open: content-type check, base64 option prefixes, literal payloads without percent-decoding',()=>{
 const next=random(11),pieces=['a/b','text/plain','abc','','base64','BASE64','b','Base','x=1','base64x','charset=utf-8','/'];let checked=0;
 for(let trial=0;trial<4000;trial++){
  const header=Array.from({length:Math.floor(next()*4)},()=>pieces[Math.floor(next()*pieces.length)]).join(';');
  const body=next()<0.5?Buffer.from(Array.from({length:Math.floor(next()*12)},()=>Math.floor(next()*256))).toString('base64'):'%41%zz'.slice(0,Math.floor(next()*7));
  const uri=next()<0.05?header:`${header},${body}`,expected=naiveDataUri(uri);
  let actual:{error:string}|{payload:Uint8Array};
  try{actual={payload:dataUriPayload(new TextEncoder().encode(uri))};}catch(error){if(!(error instanceof ProtocolOpenFailure))throw error;actual={error:error.log.join('|')};}
  if('error' in expected){
   if('payload' in actual&&!('error' in expected))throw new Error('unreachable');
   expect(actual,uri).toEqual({error:expected.error});
  }else if(expected.base64){
   const decoded=naiveBase64(expected.payload,3*Math.floor(expected.payload.length/4)+1);
   if(decoded===null)expect(actual,uri).toEqual({error:'Invalid base64 in URI'});
   else expect('payload' in actual&&Buffer.from(actual.payload).toString('hex'),uri).toBe(Buffer.from(decoded).toString('hex'));
  }else expect('payload' in actual&&Buffer.from(actual.payload).toString('latin1'),uri).toBe(expected.payload);
  checked++;
 }
 expect(checked).toBe(4000);
 expect(new TextDecoder().decode(dataUriPayload(ascii('text/plain,%41%20')))).toBe('%41%20');
});

/** Independent restatement of url_alloc_for_protocol's option string with the subfile AVOptions (decimal values only). */
function naiveSubfile(url:string):{start:bigint;end:bigint;filename:string}|{error:string}{
 if(!url.startsWith('subfile,'))return {start:0n,end:0n,filename:url};
 const sep=url[8]!,body=url.slice(9),options=url.slice(7);
 const fields=body.split(sep);let start=0n,end=0n,consumed=0;
 for(let i=0;i+2<fields.length&&fields[i]!=='';i+=2){
  const name=fields[i]!,value=fields[i+1]!;
  if(name!=='start'&&name!=='end')return {error:`Key '${name}' not found.|Error parsing options string ${options}`};
  if(BigInt(value)<0n)return {error:`Value ${BigInt(Number(value))}.000000 for parameter '${name}' out of range [0 - 9.22337e+18]|Error parsing options string ${options}`};
  if(name==='start')start=BigInt(value);else end=BigInt(value);
  consumed=i+2;
 }
 // Success needs an empty key right after the last pair.
 if(fields.length<=consumed+1||fields[consumed]!=='')return {error:`Error parsing options string ${options}`};
 return {start,end,filename:'subfile'+fields.slice(consumed+1).join(sep)};
}
it('parses the subfile option string like url_alloc_for_protocol, for any separator and malformed strings',()=>{
 const next=random(19),tokens=['start','end','foo','10','0','-3','777',''];let checked=0;
 for(let trial=0;trial<5000;trial++){
  const sep=[',',':',';','|'][Math.floor(next()*4)]!;
  const pairs=Array.from({length:Math.floor(next()*4)},()=>{const key=tokens[Math.floor(next()*3)]!;return key+sep+['10','0','-3','777','12345'][Math.floor(next()*5)];});
  const tail=[`${sep}${sep}:/x.wav`,`${sep}:/x.wav`,`:/x.wav`,`${sep}${sep}/x`,`${sep}${sep}:concat:/a|/b`][Math.floor(next()*5)]!;
  const url=`subfile,${sep}${pairs.join(sep)}${pairs.length?sep:''}${tail}`;
  if(!url.slice(8).includes(':'))continue;
  const expected=naiveSubfile(url);
  let actual:ReturnType<typeof naiveSubfile>;
  try{actual=parseSubfileUrl(url);}catch(error){if(!(error instanceof ProtocolOpenFailure))throw error;actual={error:error.log.join('|')};}
  expect(actual,url).toEqual(expected);checked++;
 }
 expect(checked).toBeGreaterThan(4000);
 expect(parseSubfileUrl('subfile,,start,5,end,9,,:/a')).toEqual({start:5n,end:9n,filename:'subfile:/a'});
 expect(parseSubfileUrl('subfile:/a')).toEqual({start:0n,end:0n,filename:'subfile:/a'});
 expect(()=>parseSubfileUrl('subfile,,start,1e3,,:/a')).toThrow(ProtocolRefusal);
 expect(()=>parseSubfileUrl(`subfile,,start,${(1n<<53n)+1n},,:/a`)).toThrow(ProtocolRefusal);
});

/** Independent restatement of the start/end dictionary that repeated av_dict_set calls (no flags) leave, as seen by
 * av_opt_set_dict: each key once, ordered by its last assignment, holding its last value. */
function naiveDictionary(entries:readonly (readonly ['start'|'end',string])[]):(readonly ['start'|'end',string])[]{
 const last=new Map<'start'|'end',{value:string;at:number}>();
 entries.forEach(([key,value],at)=>last.set(key,{value,at}));
 return [...last].sort((x,y)=>x[1].at-y[1].at).map(([key,{value}])=>[key,value] as const);
}
it('collapses repeated -start/-end like av_dict_set before av_opt_set_dict',()=>{
 const next=random(23);
 for(let trial=0;trial<3000;trial++){
  const entries=Array.from({length:Math.floor(next()*7)},()=>[next()<0.5?'start':'end',String(Math.floor(next()*21)-10)] as const);
  expect(collapseDictionary(entries),JSON.stringify(entries)).toEqual(naiveDictionary(entries));
 }
 expect(collapseDictionary([['end','-3'],['start','-2'],['end','3']])).toEqual([['start','-2'],['end','3']]);
 expect(()=>parseSubfileUrl('subfile,,start,-9007199254740993,,:/a')).toThrow(ProtocolOpenFailure);
 let log:readonly string[]=[];
 try{parseSubfileUrl('subfile,,end,-12345678901234567890,,:/a');}catch(error){log=(error as ProtocolOpenFailure).log;}
 expect(log[0]).toBe("Value -12345678901234567168.000000 for parameter 'end' out of range [0 - 9.22337e+18]");
});

/** A memory VFS whose reads return at most `chunk` bytes, with collected writes. */
function memoryFs(files:Record<string,Uint8Array>,chunk=5){
 const written=new Map<string,Uint8Array>(),opened:string[]=[];
 const filesystem:VirtualFileSystem={
  async openRead(path){opened.push(path);const data=files[path];if(!data)throw new InputNotFoundError(path);return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,chunk));}} satisfies ReadHandle;},
  async openWrite(path){const parts:Uint8Array[]=[];return {async write(data){parts.push(data.slice());},async commit(){written.set(path,Buffer.concat(parts));},async abort(){parts.length=0;}} satisfies WriteHandle;},
  async outputExists(){return false;}
 };
 return {filesystem,written,opened};
}
const contextOf=(filesystem:VirtualFileSystem,diagnostics:{code:string;message:string}[]=[]):BackendContext=>({filesystem,signal:new AbortController().signal,budget:{maxResidentBytes:1<<20,maxBufferBytes:1<<16,maxCpuTimeMs:1000,maxPendingPackets:4},reportDiagnostic:entry=>diagnostics.push(entry)});
async function readAll(handle:ReadHandle){const parts:Uint8Array[]=[];for(let at=0n;at<handle.size;){const part=await handle.readAt(at,1000);expect(part.length).toBeGreaterThan(0);parts.push(part);at+=BigInt(part.length);}return Buffer.concat(parts);}
it('lays concat nodes and subfile windows out like concat_read and subfile_read (checked against byte slicing)',async()=>{
 const next=random(23),files:Record<string,Uint8Array>={};
 for(const name of ['/a','/b','/c','/d'])files[name]=Uint8Array.from({length:Math.floor(next()*60)},()=>Math.floor(next()*256));
 files['/e']=new Uint8Array(0);
 let checked=0;
 for(let trial=0;trial<300;trial++){
  const names=Array.from({length:1+Math.floor(next()*4)},()=>['/a','/b','/c','/d','/e'][Math.floor(next()*5)]!);
  const joined=Buffer.concat(names.map(name=>files[name]!));
  const useSubfile=next()<0.5&&joined.length>1,start=useSubfile?Math.floor(next()*(joined.length-1)):0,end=useSubfile&&next()<0.5?start+1+Math.floor(next()*(joined.length-start-1)):0;
  // A subfile window over the joined bytes, read through a one-node concat (inside concat the subfile may be nested).
  const url=useSubfile?`concat:subfile,,start,${start},end,${end},,:/joined`:`concat:${names.join('|')}`;
  if(!joined.length)continue;
  const {filesystem}=memoryFs({...files,'/joined':joined}),command=parseArgv(['-i',url,'-f','s16le','/o']);
  const resolution=(await resolveUrlProtocols(command,contextOf(filesystem)))!;
  const handle=await resolution.filesystem.openRead(resolution.command.inputs[0]!.url);
  const expected=joined.subarray(start,end?end:joined.length);
  expect(handle.size,url).toBe(BigInt(expected.length));
  expect((await readAll(handle)).equals(expected),url).toBe(true);
  for(let probe=0;probe<10;probe++){const at=Math.floor(next()*(expected.length+3)),length=Math.floor(next()*20),part=await handle.readAt(BigInt(at),length);expect(Buffer.from(part).equals(expected.subarray(at,at+part.length)),url).toBe(true);if(at<expected.length&&length)expect(part.length).toBeGreaterThan(0);}
  checked++;
 }
 expect(checked).toBeGreaterThan(250);
});
it('hashes md5: outputs like md5proto (node:crypto restatement), writes the target at commit and maps outputs',async()=>{
 const next=random(29);
 for(let trial=0;trial<50;trial++){
  const chunks=Array.from({length:Math.floor(next()*6)},()=>Uint8Array.from({length:Math.floor(next()*300)},()=>Math.floor(next()*256)));
  const {filesystem,written}=memoryFs({'/in':new Uint8Array(4)}),diagnostics:{code:string;message:string}[]=[];
  const target=trial%2?'/digest.txt':null,backend:ExecutionBackend={async execute(command,context){
   const output=command.outputs[0]!;expect(output.url).not.toContain('md5:');
   expect(await context.filesystem.outputExists?.(output.url)).toBe(false);
   const writer=await context.filesystem.openWrite(output.url,{overwrite:false});for(const chunk of chunks)await writer.write(chunk);
   expect(written.size).toBe(0);await writer.commit();return [output.url];
  }};
  const outputs=await withUrlProtocols(backend).execute(parseArgv(['-i','/in','-f','framecrc',target?`md5:${target}`:'md5:']),contextOf(filesystem,diagnostics));
  const hash=createHash('md5');for(const chunk of chunks)hash.update(chunk);const hex=hash.digest('hex');
  if(target){expect(outputs).toEqual([target]);expect(Buffer.from(written.get(target)!).toString()).toBe(hex+'\n');expect(diagnostics).toEqual([]);}
  else{expect(outputs).toEqual([]);expect(diagnostics).toEqual([{code:'protocol-stdout',message:hex}]);}
 }
});
it('checks whitelists, capabilities and nesting like ffurl_open_whitelist and refuses unported shapes before the backend',async()=>{
 const files={'/a.wav':ascii('RIFF....WAVEfmt '),'/x':new Uint8Array(10)};
 let calls=0;const backend:ExecutionBackend={async execute(){calls++;return [];}};
 const attempt=async(argv:readonly string[])=>{const diagnostics:{code:string;message:string}[]=[];try{await withUrlProtocols(backend).execute(parseArgv(argv),contextOf(memoryFs(files).filesystem,diagnostics));return {ok:true,diagnostics};}catch(error){return {error:error as ExecutionError,diagnostics};}};
 const fails=async(url:string,exit:number,messages:readonly string[])=>{const result=await attempt(['-i',url,'-f','s16le','/o']);expect(result.error?.exitCode,url).toBe(exit);expect([...result.diagnostics.map(entry=>entry.message),result.error?.message],url).toEqual(messages);};
 // Inside concat the subfile inherits concat's whitelist, so it may open a concat URL.
 expect(await attempt(['-i','concat:/x|subfile:concat:/x','-f','s16le','/o'])).toMatchObject({ok:true});calls--;
 await fails('subfile:concat:/x',234,["Protocol 'concat' not on whitelist 'file'!",'Error opening input: Invalid argument']);
 await fails('concat:data:a/b,x',234,["Protocol 'data' not on whitelist 'concat,file,subfile'!",'Error opening input: Invalid argument']);
 await fails('concat:/x|tee:/x',251,["Impossible to open the 'tee' protocol for reading",'Error opening input: Input/output error']);
 await fails('concat:/x|nope:/x',8,['Error opening input: Protocol not found']);
 await fails('concat:/missing',254,['Error opening input: No such file or directory']);
 await fails('subfile,,start,4,end,4,,:/x',234,['end before start','Error opening input: Invalid argument']);
 await fails('concat:file,,a,1,,:/x',234,['Error parsing options string ,,a,1,,:/x','Error opening input: Invalid argument']);
 const nested=await attempt(['-i','concat:'+'subfile:'.repeat(20)+'/x','-f','s16le','/o']);expect(nested.error?.message).toMatch(/not on whitelist|nested more than 16/);
 const refusal=async(argv:readonly string[],pattern:RegExp)=>{const result=await attempt(argv);expect(result.error,argv.join(' ')).toBeInstanceOf(ExecutionError);expect(result.error?.code).toBe('unsupported-command');expect(result.error?.message).toMatch(pattern);};
 await refusal(['-i',`data:a/b;base64,${Buffer.alloc(DATA_URI_MAX_BYTES+1).toString('base64')}`,'-f','s16le','/o'],/over 32768 bytes/);
 await refusal(['-i','data:a/b,ID3xxxxxxxxxxxx','-f','s16le','/o'],/RIFF\/WAVE and ISO BMFF/);
 await refusal(['-i','subfile,,start,0,end,11,,:/x','-f','s16le','/o'],/past the end of the 10-byte input/);
 await refusal(['-i','subfile,,start,10,,:/x','-f','s16le','/o'],/at or past the end/);
 await refusal(['-i','subfile:x','-f','s16le','/o'],/absolute virtual paths/);
 await refusal(['-start','1','-i','/x','-f','s16le','/o'],/applies to subfile protocol inputs only/);
 await refusal(['-i','/x','-f','wav','md5:/d'],/wav muxer is not implemented/);
 await refusal(['-i','/x','md5:/d'],/needs -f/);
 for(const protocol of ['concatf','crypto','cache','async'])await refusal(['-i',`${protocol}:/x`,'-f','s16le','/o'],new RegExp(`${protocol} protocol is not implemented`));
 expect(calls).toBe(0);
 // Plain commands pass through untouched, lavfi graphs are never opened as URLs.
 expect(await attempt(['-i','/x','-f','s16le','/o'])).toMatchObject({ok:true});
 expect(await attempt(['-f','lavfi','-i','concat:not-a-file','-f','s16le','/o'])).toMatchObject({ok:true});
 expect(calls).toBe(2);
 expect([...MD5_OUTPUT_MUXERS].every(name=>!['wav','mp4','mp3','flac','null'].includes(name))).toBe(true);
});
