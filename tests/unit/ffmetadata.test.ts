import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {FFMETADATA_NOPTS,FfmetadataOpenError,FfmetadataRefusal,OggDict,computeChaptersEnd,compareTs,ffmetadataProbeScore,mp4CreationTimeString,parseFfmetadata,readMp4UserDataTags,scanInt64,writeFfmetadata} from '@edge-ffmpeg/containers';
import {addMetadata,copyMeta,identifyMuxer,parseStreamSpecifier,streamMatches,strtol0} from '../../packages/avformat/src/metadata-mapping.js';
import type {MetadataInput,MetadataOutput} from '../../packages/avformat/src/metadata-mapping.js';

// ---- Independent naive restatements (plain loops over arrays), not the port. ----
const random=(seed:number)=>{let state=seed>>>0;return ()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state/4294967296;};};
const bytes=(text:string)=>Uint8Array.from(text,c=>c.charCodeAt(0));
const text=(data:Uint8Array)=>String.fromCharCode(...data);
/** write_escape_str in prose: a backslash before each of # ; = \ and newline. */
const naiveEscape=(value:string)=>[...value].map(c=>'#;=\\\n'.includes(c)?'\\'+c:c).join('');
function naiveWrite(global:[string,string][],streams:[string,string][][],chapters:{tb:[number,number];start:bigint;end:bigint;tags:[string,string][]}[]):string{
 const tags=(list:[string,string][])=>list.map(([k,v])=>naiveEscape(k)+'='+naiveEscape(v)+'\n').join('');
 return ';FFMETADATA1\n'+tags(global)+streams.map(s=>'[STREAM]\n'+tags(s)).join('')+chapters.map(c=>`[CHAPTER]\nTIMEBASE=${c.tb[0]}/${c.tb[1]}\nSTART=${c.start}\nEND=${c.end}\n`+tags(c.tags)).join('');
}
/** An AVDictionary as a list: set replaces by moving the last entry into the old slot and appending; null deletes. */
function naiveSet(list:[string,string][],key:string,value:string|null,dontOverwrite=false):void{
 const at=list.findIndex(([k])=>k.toUpperCase()===key.toUpperCase());
 if(at>=0){if(dontOverwrite)return;const last=list.pop()!;if(at<list.length)list[at]=last;}
 if(value!==null)list.push([key,value]);
}
const entries=(dict:OggDict)=>dict.entries.map(entry=>[entry.key,entry.value]);

it('writes ffmetadata like a naive escape-and-join restatement for random byte strings',()=>{
 const next=random(7),alphabet='ab=;#\\\nxyZ éÿ\r';
 const word=()=>{let out='';const length=Math.floor(next()*8);for(let i=0;i<length;i++)out+=alphabet[Math.floor(next()*alphabet.length)];return out;};
 for(let round=0;round<300;round++){
  const global:[string,string][]=Array.from({length:Math.floor(next()*4)},()=>[word(),word()]);
  const streams=Array.from({length:Math.floor(next()*3)},()=>Array.from({length:Math.floor(next()*3)},():[string,string]=>[word(),word()]));
  const chapters=Array.from({length:Math.floor(next()*3)},()=>({tb:[1+Math.floor(next()*1000),1+Math.floor(next()*90000)] as [number,number],start:BigInt(Math.floor(next()*1e6))-500n,end:BigInt(Math.floor(next()*1e9)),tags:[[word(),word()]] as [string,string][]}));
  const written=writeFfmetadata({metadata:global,streams,chapters:chapters.map(c=>({timeBase:{num:c.tb[0],den:c.tb[1]},start:c.start,end:c.end,metadata:c.tags}))});
  expect(text(written)).toBe(naiveWrite(global,streams,chapters));
 }
 // A NUL ends the C string; INT64 values print in full.
 expect(text(writeFfmetadata({metadata:[['a\0b','c\0d']],streams:[],chapters:[{timeBase:{num:1,den:1000000000},start:FFMETADATA_NOPTS,end:(1n<<63n)-1n,metadata:[]}]}))).toBe(';FFMETADATA1\na=c\n[CHAPTER]\nTIMEBASE=1/1000000000\nSTART=-9223372036854775808\nEND=9223372036854775807\n');
});

it('reads back what it writes, and parses comments, line ends, escapes and duplicate keys as ffmetadec.c does',()=>{
 const next=random(11),alphabet='ab=;#\\\nxyZ é';
 const word=(allowEmpty:boolean)=>{let out='';const length=Math.floor(next()*6)+(allowEmpty?0:1);for(let i=0;i<length;i++)out+=alphabet[Math.floor(next()*alphabet.length)];return out;};
 for(let round=0;round<300;round++){
  const global:[string,string][]=[];for(let i=0;i<3;i++)naiveSet(global,'k'+word(false),word(true));
  const stream=word(true),title=word(true);
  // read_line_to_bprint_escaped only looks at the previous byte: a value ending in a backslash (written as an escaped
  // backslash) makes the real line end look escaped, so those rounds are skipped here and covered below.
  if([...global.map(([,v])=>v),stream,title].some(value=>value.endsWith('\\')))continue;
  const chapters=[{tb:[1,1000] as [number,number],start:0n,end:5n,tags:[['title',title]] as [string,string][]},{tb:[1,90000] as [number,number],start:900n,end:90000n,tags:[] as [string,string][]}];
  const parsed=parseFfmetadata(bytes(naiveWrite(global,[[['s',stream]]],chapters)));
  expect(entries(parsed.metadata)).toEqual(global);
  expect(parsed.streams.map(entries)).toEqual([[['s',stream]]]);
  expect(parsed.chapters.map(c=>[c.timeBase.num,c.timeBase.den,c.start,c.end])).toEqual([[1,1000,0n,5n],[1,90000,900n,90000n]]);
 }
 const file=parseFfmetadata(bytes(';FFMETADATA1\r\na=1\r\n#c\r\n;c\r\n\r\nb=2\\\r\nx\rc=3\nA=4\nnoequals\n=e\nk\\=ey=v\\=al\nt=back\\\\\n'));
 expect(entries(file.metadata)).toEqual([['c','3'],['b','2\r'],['A','4'],['','e'],['k=ey','v=al'],['t','back\\\n']]);
 expect(file.duration).toBeNull();expect(file.chapters).toEqual([]);
 // A comment line that ends the file without a line end is still read as a tag (get_bprint_line stops at EOF).
 expect(entries(parseFfmetadata(bytes(';FFMETADATA1\n;x=y')).metadata)).toEqual([[';x','y']]);
 expect(entries(parseFfmetadata(bytes(';FFMETADATA1\na=x\\\\\nb=y\n')).metadata)).toEqual([['a','x\\\nb=y']]);
 expect(ffmetadataProbeScore(bytes(';FFMETADATA1'))).toBe(100);expect(ffmetadataProbeScore(bytes(';FFMETADAT'))).toBe(0);expect(ffmetadataProbeScore(bytes('FFMETADATA1'))).toBe(0);
});

it('reads chapters with TIMEBASE/START/END fallbacks, int narrowing, saturation and compute_chapters_end',()=>{
 const file=parseFfmetadata(bytes(';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nEND=5\ntitle=x\n[CHAPTER]\nSTART=3\nfoo=bar\n[CHAPTER]\nTIMEBASE=1/4294967297\nSTART=1\nEND=9\n[CHAPTER]\nTIMEBASE=7\nSTART=1\nEND=99999999999999999999999\n'));
 expect(file.chapters.map(c=>[c.timeBase.num,c.timeBase.den,c.start,c.end])).toEqual([[1,1000,0n,5n],[1,1000000000,3n,3n],[1,1,1n,9n],[7,1000000000,1n,(1n<<63n)-1n]]);
 expect(file.log).toEqual(['Expected chapter start timestamp, found END=5.','Expected chapter end timestamp, found foo=bar.']);
 expect(entries(file.chapters[0]!.metadata)).toEqual([['title','x']]);
 expect(()=>parseFfmetadata(bytes(';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=10\nEND=5\n'))).toThrow(FfmetadataOpenError);
 expect(()=>parseFfmetadata(bytes(';FFMETADATA1\n[CHAPTER]\nTIMEBASE=-1/1000\nSTART=1\nEND=5\n'))).toThrow(FfmetadataRefusal);
 expect(scanInt64('START= -12x','START=')).toEqual({count:1,value:-12n});expect(scanInt64('START=','START=')).toEqual({count:-1,value:0n});expect(scanInt64('STA','START=')).toEqual({count:-1,value:0n});expect(scanInt64('START=+','START=')).toEqual({count:0,value:0n});expect(scanInt64('END=1','START=')).toEqual({count:0,value:0n});
 // compute_chapters_end in prose: sort by start then id; an open chapter ends at the next later start below max_time, else max_time, else its start.
 const next=random(5);
 for(let round=0;round<200;round++){
  const chapters=Array.from({length:1+Math.floor(next()*5)},(_,id)=>({id:BigInt(id),timeBase:{num:1,den:[10,100,1000][Math.floor(next()*3)]!},start:BigInt(Math.floor(next()*50)),end:next()<0.5?FFMETADATA_NOPTS:BigInt(60+Math.floor(next()*50))}));
  const duration=next()<0.5?null:BigInt(Math.floor(next()*20e6)),expected=chapters.map(c=>({...c}));
  const order=[...expected].sort((a,b)=>a.start*BigInt(b.timeBase.den)-b.start*BigInt(a.timeBase.den)===0n?Number(a.id-b.id):(a.start*BigInt(b.timeBase.den)<b.start*BigInt(a.timeBase.den)?-1:1));
  for(let i=0;i<order.length;i++){const c=order[i]!;if(c.end!==FFMETADATA_NOPTS)continue;const den=BigInt(c.timeBase.den);let end=duration!==null&&duration>0n?(duration*den+500000n)/1000000n:null;const n=order[i+1];if(n){const s=(n.start*den*2n+BigInt(n.timeBase.den))/(2n*BigInt(n.timeBase.den));if(s>c.start&&(end===null||s<end))end=s;}c.end=end===null||end<c.start?c.start:end;}
  computeChaptersEnd(chapters,duration,0n);
  expect(chapters.map(c=>c.end)).toEqual(expected.map(c=>c.end));
 }
 expect(compareTs(1n,{num:1,den:10},100n,{num:1,den:1000})).toBe(0);expect(compareTs(1n<<40n,{num:1,den:3},1n<<40n,{num:1,den:7})).toBe(1);
});

it('sets "encoder" and sweeps "encoder-" keys like mux.c, including the entries the sweep skips',()=>{
 const naive=(input:[string,string][],bitexact:boolean)=>{
  const list=input.map(e=>[...e] as [string,string]);naiveSet(list,'encoder',bitexact?null:'Lavf63.1.102');
  for(let i=0;i<list.length;){const j=list.findIndex(([k],at)=>at>=i&&k.toLowerCase().startsWith('encoder-'));if(j<0)break;naiveSet(list,list[j]![0],null);i=j+1;}
  return list;
 };
 const next=random(3),keys=['encoder-x','a','encoder','b','ENCODER-y','encoder-z','c','Encoder','d'];
 for(let round=0;round<300;round++){
  const input:[string,string][]=[];for(let i=0;i<Math.floor(next()*8);i++)naiveSet(input,keys[Math.floor(next()*keys.length)]!+(next()<0.3?String(i):''),String(i));
  for(const bitexact of [false,true]){const dict=new OggDict();for(const [k,v] of input)dict.set(k,v);identifyMuxer(dict,bitexact);expect(entries(dict)).toEqual(naive(input,bitexact));}
 }
 const dict=new OggDict();for(const [k,v] of [['encoder-x','1'],['a','1'],['encoder','zz'],['b','2'],['encoder-y','2'],['encoder-z','3'],['c','3']] as [string,string][])dict.set(k,v);
 identifyMuxer(dict,false);expect(entries(dict)).toEqual([['encoder','Lavf63.1.102'],['a','1'],['c','3'],['b','2'],['encoder-z','3']]);
});

it('copies metadata and chapters like copy_meta and of_add_metadata',()=>{
 const dict=(list:[string,string][])=>{const d=new OggDict();for(const [k,v] of list)d.set(k,v);return d;};
 const inputs:MetadataInput[]=[
  {url:'/a',metadata:dict([['major_brand','isom'],['creation_time','x'],['title','A'],['product_name','p']]),streams:[{type:'video',attachedPic:false,metadata:dict([['language','und'],['handler_name','V']])},{type:'audio',attachedPic:false,metadata:dict([['language','eng']])}],chapters:[],startTimeUs:0n},
  {url:'/b',metadata:dict([['title','B'],['artist','b']]),streams:[{type:'data',attachedPic:false,metadata:dict([['title','s0']])}],chapters:[{id:0n,timeBase:{num:1,den:1000},start:0n,end:500n,metadata:dict([['title','c0']])},{id:1n,timeBase:{num:1,den:1000},start:500n,end:900n,metadata:dict([['title','c1']])}],startTimeUs:0n},
  {url:'/c',metadata:null,metadataRefusal:'no global',streams:[],chapters:null,chaptersRefusal:'no chapters',startTimeUs:250000n},
 ];
 const out=(maps:[string,string][],chapters=2147483647,streams=[{file:0,stream:1}]):MetadataOutput=>{
  const result:MetadataOutput={metadata:new OggDict(),streams:streams.map(source=>({source,type:inputs[source.file]!.streams[source.stream]!.type,attachedPic:false,metadata:new OggDict()})),chapters:[]};
  copyMeta(inputs,result,maps.map(([outspec,value])=>({outspec,value})),chapters);return result;
 };
 // Default: input 0 global minus creation_time/company_name/product_name/product_version; chapters from the first input with any.
 let result=out([]);
 expect(entries(result.metadata)).toEqual([['major_brand','isom'],['title','A']]);
 expect(entries(result.streams[0]!.metadata)).toEqual([['language','eng']]);
 expect(result.chapters.map(c=>[c.start,c.end,entries(c.metadata)])).toEqual([[0n,500n,[['title','c0']]],[500n,900n,[['title','c1']]]]);
 result=out([['','1']]);expect(entries(result.metadata)).toEqual([['title','B'],['artist','b']]);expect(entries(result.streams[0]!.metadata)).toEqual([['language','eng']]);
 result=out([['','-1']]);expect(entries(result.metadata)).toEqual([]);expect(entries(result.streams[0]!.metadata)).toEqual([]);expect(result.chapters.map(c=>entries(c.metadata))).toEqual([[],[]]);
 result=out([['s:a','1:s:0']]);expect(entries(result.streams[0]!.metadata)).toEqual([['title','s0']]);expect(entries(result.metadata)).toEqual([['major_brand','isom'],['title','A']]);
 result=out([['','1:c:1']]);expect(entries(result.metadata)).toEqual([['title','c1']]);
 result=out([],-1);expect(result.chapters).toEqual([]);
 expect(()=>out([],2)).toThrow('no chapters');
 expect(()=>out([['','2']])).toThrow('no global');
 expect(()=>out([['','3']])).toThrow('Invalid input file index 3 while processing metadata maps');
 expect(()=>out([['c:0','1']])).toThrow('Invalid chapter index 0 while processing metadata maps.');
 expect(()=>out([['','1:s:a']])).toThrow('Stream specifier a does not match  any streams.');
 expect(()=>out([['','1:z']])).toThrow('Invalid metadata type z.');
 expect(()=>out([],5)).toThrow('Invalid input file index 5 in chapter mapping.');
 // -metadata after copy_meta; empty values delete.
 result=out([]);addMetadata(result,[{specifier:'',value:'title='},{specifier:'s:a',value:'language=fra'},{specifier:'c:1',value:'title=new'}],true);
 expect(entries(result.metadata)).toEqual([['major_brand','isom']]);expect(entries(result.streams[0]!.metadata)).toEqual([['language','fra']]);expect(entries(result.chapters[1]!.metadata)).toEqual([['title','new']]);
 expect(()=>addMetadata(result,[{specifier:'',value:'x'}],true)).toThrow("No '=' character in metadata string x.");
 expect(()=>addMetadata(result,[{specifier:'c:2',value:'a=b'}],true)).toThrow('Invalid chapter index 2 in metadata specifier.');
 expect(()=>addMetadata(result,[{specifier:'c:0',value:'a=b'}],false)).toThrow(/not implemented/);
 // Stream specifiers and strtol(..., 0).
 const streams=[{type:'video' as const,attachedPic:false},{type:'audio' as const,attachedPic:false},{type:'video' as const,attachedPic:true},{type:'audio' as const,attachedPic:false}];
 const matches=(spec:string)=>streams.map((_,i)=>streamMatches(parseStreamSpecifier(spec,'test'),streams,i));
 expect(matches('')).toEqual([true,true,true,true]);expect(matches('a:1')).toEqual([false,false,false,true]);expect(matches('V')).toEqual([true,false,false,false]);expect(matches('v:1')).toEqual([false,false,true,false]);expect(matches('2')).toEqual([false,false,true,false]);
 expect(()=>parseStreamSpecifier('m:language:eng','test')).toThrow(/Unsupported stream specifier/);
 expect(strtol0('0x1f:g')).toEqual({value:31,end:4});expect(strtol0('010')).toEqual({value:8,end:3});expect(strtol0(' -3:s')).toEqual({value:-3,end:3});expect(strtol0('g')).toEqual({value:0,end:0});
});

it('reads the scoped MP4 iTunes items and creation times, and rejects every other udta shape',()=>{
 const box=(type:string,...parts:Uint8Array[])=>{const body=parts.reduce((a,b)=>Uint8Array.from([...a,...b]),new Uint8Array(0)),out=new Uint8Array(body.length+8);new DataView(out.buffer).setUint32(0,out.length);out.set(bytes(type),4);out.set(body,8);return out;};
 const u32=(value:number)=>{const out=new Uint8Array(4);new DataView(out.buffer).setUint32(0,value);return out;};
 const data=(type:number,value:Uint8Array)=>box('data',u32(type),u32(0),value);
 const hdlr=box('hdlr',u32(0),u32(0),bytes('mdir'),bytes('appl'),u32(0),u32(0),new Uint8Array(1));
 const udta=(...items:Uint8Array[])=>box('udta',box('meta',u32(0),hdlr,box('ilst',...items)));
 const read=(region:Uint8Array)=>readMp4UserDataTags(region,{type:'udta',start:0,data:8,end:region.length,children:[]},1000,8);
 expect(read(udta(box('©nam',data(1,bytes('Title'))),box('©ART',data(1,bytes('A'))),box('©ART',data(0,bytes('B'))),box('trkn',data(0,Uint8Array.of(0,0,0,3,0,10,0,0))),box('disk',data(0,Uint8Array.of(0,0,0,1,0,0))),box('©too',data(1,bytes('Lavf')))))).toEqual([
  {key:'title',value:'Title',append:true},{key:'artist',value:'A',append:true},{key:'artist',value:'B',append:true},{key:'track',value:'3/10',append:false},{key:'disc',value:'1',append:false},{key:'encoder',value:'Lavf',append:true}]);
 expect(read(udta(box('----',data(1,bytes('x')))))).toBeUndefined();
 expect(read(udta(box('covr',data(13,bytes('x')))))).toBeUndefined();
 expect(read(udta(box('©nam',data(2,bytes('x')))))).toBeUndefined();
 expect(read(udta(box('©nam',data(0,Uint8Array.of(0xe9)))))).toBeUndefined();
 expect(read(udta(box('©nam',data(1,bytes('a')),data(1,bytes('b')))))).toBeUndefined();
 expect(read(box('udta',box('©nam',u32(0x000155c4),bytes('x'))))).toBeUndefined();
 expect(read(box('udta',box('chpl',u32(0))))).toBeUndefined();
 expect(read(box('udta'))).toEqual([]);
 expect(mp4CreationTimeString(2082844800n+1577934245n)).toBe('2020-01-02T03:04:05.000000Z');
 expect(mp4CreationTimeString(5n)).toBeUndefined();expect(mp4CreationTimeString(1n<<63n)).toBeUndefined();
});

it('routes -f ffmetadata and ffmetadata inputs, refusing unported shapes before any output opens',async()=>{
 const files=new Map<string,Uint8Array>([['/meta.txt',bytes(';FFMETADATA1\ntitle=T\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=5\n')],['/tone.wav',bytes('RIFF\0\0\0\0WAVEfmt ')]]);
 const written=new Map<string,Uint8Array>();let opened=0;
 const filesystem:VirtualFileSystem={async openRead(url:string):Promise<ReadHandle>{const data=files.get(url);if(!data)throw new Error('missing '+url);return {size:BigInt(data.length),async readAt(at:bigint,length:number){return data.slice(Number(at),Number(at)+length);}};},
  async openWrite(url:string):Promise<WriteHandle>{opened++;const parts:Uint8Array[]=[];return {async write(part:Uint8Array){parts.push(part.slice());},async commit(){written.set(url,Uint8Array.from(parts.flatMap(part=>[...part])));},async abort(){}};}};
 const exec=(args:string[])=>new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:4096,maxPendingPackets:8,maxCpuTimeMs:10000}}).exec(args);
 let result=await exec(['-i','/meta.txt','-metadata:c:0','title=ch','-bitexact','-f','ffmetadata','/out.txt']);
 expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
 expect(text(written.get('/out.txt')!)).toBe(';FFMETADATA1\ntitle=T\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=5\ntitle=ch\n');
 result=await exec(['-i','/meta.txt','/out2.ffmeta']);expect(result.exitCode).toBe(0);expect(text(written.get('/out2.ffmeta')!)).toContain('encoder=Lavf63.1.102\n');
 opened=0;
 for(const [args,pattern] of [
  [['-i','/tone.wav','-f','ffmetadata','/x.txt'],/not an implemented metadata source/],
  [['-i','/meta.txt','-t','1','-f','ffmetadata','/x.txt'],/Unsupported output option for ffmetadata output: -t/],
  [['-ss','1','-i','/meta.txt','-f','ffmetadata','/x.txt'],/Unsupported input option/],
  [['-i','/meta.txt','-f','ffmetadata','/x.txt','-f','ffmetadata','/y.txt'],/exactly one output/],
  [['-i','/meta.txt','-map','0','-f','ffmetadata','/x.txt'],/matches no streams/],
  [['-f','ffmetadata','-i','/meta.txt','-f','wav','/x.wav'],/ffmetadata demuxer is implemented for -f ffmetadata output/],
  [['-i','/meta.txt','-map_chapters','1.5','-f','ffmetadata','/x.txt'],/Unsupported -map_chapters value/],
  [['-i','/meta.txt','-map_chapters:a','0','-f','ffmetadata','/x.txt'],/Unsupported option -map_chapters:a/],
  [['-i','/meta.txt','-metadata:p:0','a=b','-f','ffmetadata','/x.txt'],/Invalid program index 0/],
 ] as [string[],RegExp][]){
  const failed=await exec(args);expect(failed.exitCode,args.join(' ')).not.toBe(0);expect(failed.diagnostics.at(-1)?.message,args.join(' ')).toMatch(pattern);
 }
 expect(opened).toBe(0);
});
