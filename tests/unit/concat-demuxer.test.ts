import {expect,it} from 'vitest';
import {FFmpeg,InputNotFoundError} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {ConcatScriptError,ConcatScriptRefusal,avGetToken,concatDictSet,concatFindProtocol,concatMakeAbsoluteUrl,concatProbeScore,concatSafeFilename,concatScriptLines,concatStrtol,packConcatDictionary,parseConcatScript} from '@edge-ffmpeg/containers';
import type {ConcatFileEntry} from '@edge-ffmpeg/containers';
import {formatDoubleF,parseConcatOptions,planConcatTimeline,rescaleNear,wantsConcatDemuxer} from '../../packages/avformat/src/concat-demuxer.js';

// ---- Independent naive restatements of the concatdec.c helpers (character loops and plain arithmetic), not the port. ----
const random=(seed:number)=>{let state=seed>>>0;return ()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state/4294967296;};};
const pick=<T>(next:()=>number,items:readonly T[]):T=>items[Math.floor(next()*items.length)]!;
/** av_get_token in prose: skip whitespace; copy until a terminator; a backslash copies the next character; quotes copy verbatim;
 * an escape or a closed quote protects everything output so far; trailing whitespace after that is trimmed. */
function naiveToken(text:string,term:string):string{
 let i=0;const ws=' \n\t\r';while(i<text.length&&ws.includes(text[i]!))i++;
 let out='',guarded=0;
 while(i<text.length&&!term.includes(text[i]!)){
  const c=text[i++]!;
  if(c==='\\'&&i<text.length){out+=text[i++];guarded=out.length;}
  else if(c==='\''){const close=text.indexOf('\'',i);out+=close<0?text.slice(i):text.slice(i,close);if(close>=0)guarded=out.length;i=close<0?text.length:close+1;}
  else out+=c;
 }
 return out.slice(0,guarded)+out.slice(guarded).replace(/[ \n\t\r]+$/,'');
}
const naiveSafe=(name:string)=>name===''||/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*\/?$/.test(name);
function naiveStrtol(text:string):bigint{
 const match=/^[ \t\n\v\f\r]*([+-]?)(0[xX](?=[0-9a-fA-F])([0-9a-fA-F]+)|0([0-7]*)|([1-9][0-9]*))?/.exec(text)!;
 if(match[2]===undefined)return 0n;
 const value=match[3]!==undefined?BigInt('0x'+match[3]):match[4]!==undefined?(match[4]?BigInt('0o'+match[4]):0n):BigInt(match[5]!);
 const signed=match[1]==='-'?-value:value,max=(1n<<63n)-1n;
 return signed>max?max:signed< -max-1n?-max-1n:signed;
}
/** Lines end at CR, LF, CRLF or NUL; a final terminator adds no empty line. */
function naiveLines(bytes:Uint8Array):string[]{
 const text=String.fromCharCode(...bytes),out:string[]=[];let current='';
 for(let i=0;i<text.length;i++){
  const c=text[i]!;
  if(c==='\r'||c==='\n'||c==='\0'){out.push(current);current='';if(c==='\r'&&text[i+1]==='\n')i++;}
  else current+=c;
 }
 if(current)out.push(current);
 return out;
}
/** Round half away from zero of a / b (b > 0), by division and remainder. */
function naiveRound(a:bigint,b:bigint):bigint{const negative=a<0n,abs=negative?-a:a,q=abs/b,r=abs%b,rounded=2n*r>=b?q+1n:q;return negative?-rounded:rounded;}

it('tokenizes like av_get_token, checks names like safe_filename and reads integers like strtol',()=>{
 const next=random(7);
 for(let trial=0;trial<20000;trial++){
  const length=Math.floor(next()*14);let text='';for(let i=0;i<length;i++)text+=pick(next,['a','b',' ','\t','\\','\'','=','.','/']);
  const term=pick(next,[' \t\r\n','=','']);
  expect(avGetToken(text,0,term).token,JSON.stringify([text,term])).toBe(naiveToken(text,term));
  const name=text.replace(/[ \t\\'=]/g,pick(next,['x','-','_','.','/',':']));
  expect(concatSafeFilename(name),name).toBe(naiveSafe(name));
 }
 for(const name of ['a.wav','dir/a.wav','A-b_9.x','a/','.a','a/.b','/a','a//b','a b','a:b','x..y','a/b/../c'])expect(concatSafeFilename(name),name).toBe(naiveSafe(name));
 for(let trial=0;trial<5000;trial++){
  const length=Math.floor(next()*24);let text='';for(let i=0;i<length;i++)text+=pick(next,['0','1','7','8','9','x','X','f','-','+',' ','z']);
  expect(concatStrtol(text),text).toBe(naiveStrtol(text));
 }
 expect(concatStrtol('99999999999999999999')).toBe((1n<<63n)-1n);expect(concatStrtol('-99999999999999999999')).toBe(-(1n<<63n));
});

it('splits lines like ff_read_line_to_bprint_overwrite and keeps av_dict_set order',()=>{
 const next=random(11);
 for(let trial=0;trial<5000;trial++){
  const length=Math.floor(next()*12),bytes=Uint8Array.from({length},()=>pick(next,[97,98,13,10,0,32]));
  expect(concatScriptLines(bytes),JSON.stringify([...bytes])).toEqual(naiveLines(bytes));
 }
 let dict=concatDictSet([],'a','1');dict=concatDictSet(dict,'b','2');dict=concatDictSet(dict,'c','3');dict=concatDictSet(dict,'A','4');
 // The replaced entry takes the last entry's slot and the new value is appended.
 expect(dict).toEqual([['c','3'],['b','2'],['A','4']]);
 expect([...packConcatDictionary([['k','v'],['key','x y']])]).toEqual([107,0,118,0,107,101,121,0,120,32,121,0]);
 expect(concatProbeScore(new TextEncoder().encode('ffconcat version 1.0\nfile a'))).toBe(100);
 expect(concatProbeScore(new TextEncoder().encode('ffconcat version 1.1'))).toBe(0);
});

it('resolves names against the script URL like add_file and ff_make_absolute_url',()=>{
 const next=random(13);
 for(let trial=0;trial<3000;trial++){
  const depth=Math.floor(next()*3),base='/'+Array.from({length:depth},()=>pick(next,['d','e','x.y'])).concat(pick(next,['list.txt','l'])).join('/');
  const rel=Array.from({length:1+Math.floor(next()*3)},()=>pick(next,['a.wav','b','c-d','..','.'])).join('/');
  const absolute=next()<0.2;
  const expected=absolute?'/'+rel:base.slice(0,base.lastIndexOf('/')+1)+rel;
  expect(concatMakeAbsoluteUrl(base,absolute?'/'+rel:rel),`${base} ${rel}`).toBe(expected);
 }
 expect(concatMakeAbsoluteUrl('/d/list.txt','a#1.wav')).toBe('/d/a#1.wav');
 expect(concatMakeAbsoluteUrl('/d?q/list.txt','a.wav')).toBe('/a.wav');
 expect(concatMakeAbsoluteUrl('http://h/p/list','../m/a.wav')).toBe('http://h/m/a.wav');
 expect(concatFindProtocol('a.wav')).toBe('file');expect(concatFindProtocol('http://x')).toBe('http');expect(concatFindProtocol('crypto+file:x')).toBe('crypto');
 expect(concatFindProtocol('subfile,,start,0,:x')).toBe('subfile');expect(concatFindProtocol('https:x')).toBeNull();expect(concatFindProtocol('Http:x')).toBeNull();
 const script=parseConcatScript(new TextEncoder().encode('file a.wav\nfile file:/x.wav\nfile http://h/a\nfile weird:x\nfile md5:y\n'),{safe:false,url:'/s/list.txt'});
 expect(script.files.map(file=>[file.url,file.target])).toEqual([['/s/a.wav',{kind:'path',path:'/s/a.wav'}],['file:/x.wav',{kind:'protocol',protocol:'file'}],['http://h/a',{kind:'protocol',protocol:'http'}],['weird:x',{kind:'unknown-protocol'}],['md5:y',{kind:'protocol',protocol:'md5'}]]);
});

it('parses every directive and fails with concatdec.c lines and statuses',()=>{
 const parse=(text:string,safe=true)=>parseConcatScript(new TextEncoder().encode(text),{safe,url:'/list.txt'});
 const failure=(text:string,safe=true)=>{try{parse(text,safe);}catch(error){if(error instanceof ConcatScriptError)return [error.status,...error.log];if(error instanceof ConcatScriptRefusal)return ['refused',error.message];throw error;}return null;};
 const script=parse('ffconcat version 1.0\nfile a.wav\nduration 1.5\ninpoint 0.25\noutpoint 1s\nfile_packet_meta k v\nfile_packet_metadata x=y=z\nfile b.wav\ninpoint 1\noutpoint 2\nstream\nexact_stream_id 0x10\nstream_meta t u\nchapter 7 0 1\n');
 expect(script.files.map(file=>[file.url,file.userDuration,file.inpoint,file.outpoint,file.metadata])).toEqual([['/a.wav',1500000n,250000n,1000000n,[['k','v'],['x','y=z']]],['/b.wav',1000000n,1000000n,2000000n,null]]);
 expect(script.duration).toBe(2500000n);
 expect(script.streams).toEqual([{id:16,metadata:[['t','u']]}]);expect(script.chapters).toEqual([{id:7n,start:0n,end:1000000n}]);
 expect(script.warnings).toEqual(['\'file_packet_metadata key=value:key=value\' is deprecated, use multiple \'file_packet_meta key value\' instead']);
 expect(parse('file a.wav\nfile b.wav\nduration 1\n').duration).toBeNull();
 expect(failure('foo\n')).toEqual(['INVALIDDATA','Line 1: unknown keyword \'foo\'']);
 expect(failure('file a.wav\noption a b\n')).toEqual(['INVALIDDATA','Line 2: option not allowed if safe']);
 expect(failure('file a.wav\noption a b\n',false)?.[0]).toBe('refused');
 expect(failure('outpoint 1\n')).toEqual(['INVALIDDATA','Line 1: outpoint without file']);
 expect(failure('stream_meta a b\n')).toEqual(['INVALIDDATA','Line 1: stream_meta without stream']);
 expect(failure('file a.wav\ninpoint 1x\n')).toEqual(['EINVAL','Line 2: invalid duration \'1x\'']);
 expect(failure('file a.wav\nduration 99999999999999999999\n')).toEqual(['ERANGE','Line 2: invalid duration \'99999999999999999999\'']);
 expect(failure('file \'\'\n')).toEqual(['INVALIDDATA','Line 1: string required']);
 expect(failure('file ../a\n')).toEqual(['EPERM','Unsafe file name \'../a\'']);
 expect(failure('file a\nfile_packet_metadata =x\n')).toEqual(['INVALIDDATA','Line 2: failed to parse metadata string']);
 expect(failure('ffconcat version 1.0 extra\nffconcat Version 1.0\n')).toEqual(['INVALIDDATA','Line 2: invalid version']);
 expect(failure('\n# x\n')).toEqual(['INVALIDDATA']);
 expect(failure('file a\ninpoint 2\noutpoint 1\n')).toEqual(['INVALIDDATA']);
 expect(failure('file a\nduration -1\n')).toEqual(['INVALIDDATA']);
 expect(failure('file a\nchapter 1 5 4\nfoo\n')).toBeNull();
 expect(failure('chapter 1 5 4\nfile a\n')).toEqual(['INVALIDDATA','Chapter end time 4000000 before start 5000000','No files to concat']);
 expect(failure('file a\nfile_packet_metadata a=b\nfoo\n')).toEqual(['INVALIDDATA','\'file_packet_metadata key=value:key=value\' is deprecated, use multiple \'file_packet_meta key value\' instead','Line 3: unknown keyword \'foo\'']);
 expect(failure('')).toEqual(['INVALIDDATA']);
 expect(()=>parseConcatScript(new TextEncoder().encode('file a\n'),{safe:true,url:'/l',recursionDepth:0})).toThrow('Too deep recursion');
 expect(failure('stream\nstream_codec pcm_s16le\n')?.[0]).toBe('refused');
 expect(failure('file a\nfile b\n'.repeat(3),true)).toBeNull();
});

it('plans packets like a naive concat_read_packet simulation',()=>{
 const next=random(17);
 for(let trial=0;trial<3000;trial++){
  const rate=pick(next,[8000,11025,22050,44100,48000]),count=1+Math.floor(next()*4);
  const files=Array.from({length:count},()=>({durationSamples:BigInt(1+Math.floor(next()*rate)),sampleRate:rate,byteRate:rate*2,blockAlign:2}));
  const entries:ConcatFileEntry[]=files.map(file=>{
   const maybe=(p:number,value:()=>bigint)=>next()<p?value():null;
   const inpoint=maybe(0.4,()=>BigInt(Math.floor((next()*1.1-0.1)*Number(file.durationSamples)*1e6/rate))),outpoint=maybe(0.4,()=>BigInt(Math.floor(next()*1.2e6)));
   const inside=inpoint!==null&&naiveRound(inpoint*BigInt(rate),1000000n)>=file.durationSamples?null:inpoint;
   return {url:'/a',target:{kind:'path',path:'/a'},inpoint:inside,outpoint,userDuration:maybe(0.3,()=>BigInt(Math.floor((next()-0.2)*1e6))),metadata:next()<0.3?[['k','v']]:null};
  });
  const plans=planConcatTimeline(entries,files,trial%5===0);
  // Naive: build each file's packets from the seek point, drop from the first dts at or after the outpoint, shift by the delta.
  let start=0n;
  files.forEach((file,index)=>{
   const entry=entries[index]!,r=BigInt(rate),span=BigInt(2**Math.floor(Math.log2(rate/10)));
   const seek=entry.inpoint===null?0n:(value=>value<0n?0n:value)(naiveRound(entry.inpoint*r,1000000n));
   const packets:bigint[]=[];for(let dts=seek;dts<file.durationSamples;dts+=span){if(entry.outpoint!==null&&dts*1000000n>=entry.outpoint*r)break;packets.push(dts);}
   const inpoint=entry.inpoint??0n,plan=plans[index]!;
   expect(plan.startSample).toBe(seek);expect(plan.span).toBe(span);
   expect(plan.endSample).toBe(packets.length?(packets.at(-1)!+span<file.durationSamples?packets.at(-1)!+span:file.durationSamples):seek);
   expect(plan.delta).toBe(naiveRound((start-inpoint)*r,1000000n));
   const duration=entry.userDuration??(entry.outpoint!==null?entry.outpoint-inpoint:naiveRound(file.durationSamples*1000000n,r)-inpoint);
   if(trial%5===0){const text=new TextDecoder().decode(plan.sideData!);expect(text).toContain(`lavf.concatdec.start_time\0${start}\0lavf.concatdec.duration\0${duration}\0`);}
   else expect(plan.sideData===null).toBe(entry.metadata===null);
   start+=duration;
  });
 }
 expect(rescaleNear(-5n,1n,2n)).toBe(-3n);expect(rescaleNear(5n,1n,2n)).toBe(3n);expect(rescaleNear(4n,1n,3n)).toBe(1n);
});

/** An in-memory file system: inputs by path, outputs collected on commit. */
function memory(files:Record<string,Uint8Array>):VirtualFileSystem&{readonly written:Map<string,Uint8Array>}{
 const written=new Map<string,Uint8Array>();
 return {written,
  async openRead(path:string):Promise<ReadHandle>{const data=files[path];if(!data)throw new InputNotFoundError(path);return {size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}};},
  async openWrite(path:string):Promise<WriteHandle>{const chunks:Uint8Array[]=[];return {async write(chunk){chunks.push(chunk.slice());},async commit(){written.set(path,Uint8Array.from(chunks.flatMap(chunk=>[...chunk])));},async abort(){}};},
  async outputExists(){return false;}};
}
/** A canonical 16-bit PCM WAV of `samples` mono frames at `rate`. */
function wav(samples:number,rate:number,channels=1,bits=16,tag=1):Uint8Array{
 const align=channels*bits/8,data=samples*align,out=new Uint8Array(44+data),view=new DataView(out.buffer);
 const text=(value:string,at:number)=>{for(let i=0;i<4;i++)out[at+i]=value.charCodeAt(i);};
 text('RIFF',0);view.setUint32(4,36+data,true);text('WAVE',8);text('fmt ',12);view.setUint32(16,16,true);view.setUint16(20,tag,true);view.setUint16(22,channels,true);
 view.setUint32(24,rate,true);view.setUint32(28,rate*align,true);view.setUint16(32,align,true);view.setUint16(34,bits,true);text('data',36);view.setUint32(40,data,true);
 for(let i=0;i<data;i++)out[44+i]=(i*37)&255;
 return out;
}
it('routes -f concat, parses its options and refuses unported requests before any output',async()=>{
 expect(wantsConcatDemuxer(parseArgv(['-f','concat','-safe','0','-i','/l.txt','/o.wav']))).toBe(true);
 expect(wantsConcatDemuxer(parseArgv(['-i','/l.txt','/o.wav']))).toBe(false);
 expect(parseConcatOptions(parseArgv(['-f','concat','-safe','0','-safe','1','-auto_convert','0','-i','/l','/o']).inputs[0]!.options).pending).toEqual([['safe','1'],['auto_convert','0']]);
 expect(()=>parseConcatOptions(parseArgv(['-f','concat','-ss','1','-i','/l','/o']).inputs[0]!.options)).toThrow('Unsupported input option for the concat demuxer: -ss');
 const encode=(text:string)=>new TextEncoder().encode(text);
 const exec=async(files:Record<string,Uint8Array>,args:readonly string[])=>{const filesystem=memory(files);const result=await new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxCpuTimeMs:10000,maxPendingPackets:8}}).exec(args);return {result,filesystem};};
 const base={'/a.wav':wav(1000,8000),'/b.wav':wav(300,8000),'/s.wav':wav(300,8000,2),'/l.txt':encode('file a.wav\nfile b.wav\n')};
 const ok=await exec(base,['-f','concat','-i','/l.txt','-c','copy','/o.wav']);
 expect(ok.result.exitCode,JSON.stringify(ok.result.diagnostics)).toBe(0);
 const out=ok.filesystem.written.get('/o.wav')!;
 // The data chunk is the two files' PCM back to back.
 expect(Buffer.from(out.subarray(out.length-2600)).equals(Buffer.concat([Buffer.from(base['/a.wav'].subarray(44)),Buffer.from(base['/b.wav'].subarray(44))]))).toBe(true);
 const refusals:readonly (readonly [Record<string,Uint8Array>,readonly string[],RegExp])[]=[
  [{...base,'/l.txt':encode('file a.wav\nfile s.wav\n')},['-c','copy','/o.wav'],/differs from the first file/],
  [base,['-c','copy','/o.mp3'],/not implemented for the concat demuxer/],
  [base,['-c:a','aac','/o.wav'],/Encoding concatenated audio with aac/],
  [base,['-af','volume=2','/o.wav'],/Unsupported output option/],
  [{...base,'/l.txt':encode('file a.wav\nfile x.mp3\n'),'/x.mp3':encode('ID3junkjunkjunkjunk')},['-c','copy','/o.wav'],/is not a RIFF\/WAVE file/],
  [{...base,'/a.wav':wav(10,8000,1,32,3),'/l.txt':encode('file a.wav\n')},['/o.wav'],/-cpuflags 0/],
  [{...base,'/l.txt':encode('file a.wav\ninpoint 1\n')},['-c','copy','/o.wav'],/inpoint at or past the end/],
  [{...base,'/l.txt':encode('file a.wav\nduration 2\nfile b.wav\n')},['-c:a','pcm_f32le','/o.wav'],/fact chunk/],
 ];
 for(const [files,outputArgs,pattern] of refusals){
  const {result,filesystem}=await exec(files,['-f','concat','-i','/l.txt',...outputArgs]);
  expect(result.exitCode,String(pattern)).not.toBe(0);expect(result.diagnostics.at(-1)?.message).toMatch(pattern);expect(filesystem.written.size).toBe(0);
 }
 const misplaced=await exec(base,['-f','concat','-i','/l.txt','-safe','0','-c','copy','/o.wav']);
 expect(misplaced.result.diagnostics.at(-1)?.message).toBe('Unsupported output option with the concat demuxer: -safe');
 const bad=await exec(base,['-f','concat','-safe','x','-i','/l.txt','-c','copy','/o.wav']);
 expect([bad.result.exitCode,bad.result.diagnostics.map(entry=>entry.message)]).toEqual([234,['Unable to parse "safe" option value "x" as boolean','Error setting option safe to value x.','Error opening input: Invalid argument']]);
 const late=await exec({...base,'/l.txt':encode('file a.wav\nfile nope.wav\nfile b.wav\n')},['-f','concat','-i','/l.txt','-c','copy','-f','framecrc','/o.crc']);
 expect(late.result.exitCode).toBe(0);expect(late.result.diagnostics.map(entry=>entry.message)).toEqual(['Impossible to open \'/nope.wav\'','Error during demuxing: No such file or directory']);
 const rows=new TextDecoder().decode(late.filesystem.written.get('/o.crc')!).split('\n').filter(line=>line.startsWith('0,'));
 expect(rows.length).toBe(Math.ceil(1000/512));
 // set_string_bool: '' is strtol's 0, 4294967297 truncates to the int 1, LONG_MIN saturation truncates to 0.
 for(const [value,expected] of [['',0],['4294967297',0],['-9223372036854775809',0],['  ',234],['1 ',234],['9223372036854775808',234]] as const){
  const run=await exec(base,['-f','concat','-safe',value,'-i','/l.txt','-c','copy','/o.wav']);
  expect(run.result.exitCode,`-safe '${value}'`).toBe(expected);
 }
 const depth=await exec(base,['-f','concat','-recursion_depth','1000000000000000000000000','-i','/l.txt','-c','copy','/o.wav']);
 expect([depth.result.exitCode,depth.result.diagnostics[0]?.message]).toEqual([222,"Value 999999999999999983222784.000000 for parameter 'recursion_depth' out of range [0 - 2.14748e+09]"]);
 // A '..' after a directory the file system does not have fails open(2) with ENOENT instead of being normalized away.
 const parent=await exec({...base,'/l.txt':encode('file nodir/../a.wav\n')},['-f','concat','-safe','0','-i','/l.txt','-c','copy','/o.wav']);
 expect([parent.result.exitCode,parent.result.diagnostics.map(entry=>entry.message)]).toEqual([254,["Impossible to open '/nodir/../a.wav'",'Error opening input: No such file or directory']]);
 expect(parent.filesystem.written.size).toBe(0);
});

/** printf("%f") of an integer-valued double in prose: the IEEE-754 significand times its power of two, written in decimal. */
function naivePrintfF(value:number):string{
 const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);
 const bits=view.getBigUint64(0),negative=bits>>63n===1n,exponent=Number((bits>>52n)&2047n),fraction=bits&((1n<<52n)-1n);
 if(exponent===2047)return fraction?'nan':negative?'-inf':'inf';
 const significand=exponent?fraction|(1n<<52n):fraction,shift=(exponent||1)-1075;
 const magnitude=shift>=0?significand<<BigInt(shift):significand>>BigInt(-shift);
 return `${negative?'-':''}${magnitude}.000000`;
}
it('prints recursion_depth doubles like %f',()=>{
 for(const value of [0,-1,2147483648,1e20,1e21,1e24,-1e24,123456789012345678901,2**80,1.7976931348623157e308,Infinity,-Infinity])expect(formatDoubleF(value),String(value)).toBe(naivePrintfF(value));
});
