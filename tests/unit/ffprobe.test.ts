import {describe,expect,it} from 'vitest';
import {FFprobe} from '@edge-ffmpeg/avformat';
import {InputNotFoundError} from '@edge-ffmpeg/core';
import {AV_DICT_APPEND,AV_DICT_DONT_OVERWRITE,AV_DICT_MULTIKEY,AV_DICT_DEDUP,Dict,metadataConv} from '../../packages/avformat/src/ffprobe/dict.js';
import {formatFixed6,fourccString} from '../../packages/avformat/src/ffprobe/show.js';
import {validateUtf8,TextFormatContext} from '../../packages/avformat/src/ffprobe/textformat.js';
import {parseFFprobeArgv,FFprobeRefusal,FFprobeUsageError} from '../../packages/avformat/src/ffprobe/options.js';
import {strtolBase0} from '../../packages/avformat/src/ffprobe/flac.js';
import {estimateTimings} from '../../packages/avformat/src/ffprobe/timing.js';
import {craftedWavCases,refusedWavCases,riff,chunk,fmt} from '../helpers/ffprobe-cases.js';

/** Independent "%f": long division of the exact binary rational, then round-half-even on the seventh digit and remainder. */
function naiveFixed6(value:number):string{
 const negative=value<0||Object.is(value,-0);let x=Math.abs(value),num=0n,den=1n;
 // Decompose with repeated doubling/halving instead of bit extraction.
 let exponent=0;while(x!==0&&x<2**52){x*=2;exponent--;}while(x>=2**53){x/=2;exponent++;}
 num=BigInt(x);if(exponent>=0)num<<=BigInt(exponent);else den<<=BigInt(-exponent);
 const integer=num/den;let remainder=num%den;const digits:number[]=[];
 for(let i=0;i<7;i++){remainder*=10n;digits.push(Number(remainder/den));remainder%=den;}
 const seventh=digits.pop()!;let six=BigInt(digits.join(''))+integer*1000000n;
 if(seventh>5||(seventh===5&&(remainder>0n||(six&1n)===1n)))six++;
 const text=six.toString().padStart(7,'0');return (negative?'-':'')+text.slice(0,-6)+'.'+text.slice(-6);
}

describe('ffprobe value formatting',()=>{
 it('prints C %f half-to-even on exact binary ties where Number#toFixed rounds up',()=>{
  expect(formatFixed6(1/128)).toBe('0.007812');expect((1/128).toFixed(6)).toBe('0.007813');
  expect(formatFixed6(3/128)).toBe('0.023438');expect(formatFixed6(0)).toBe('0.000000');expect(formatFixed6(-0)).toBe('-0.000000');
  expect(formatFixed6(1e22)).toBe('10000000000000000000000.000000');expect(formatFixed6(5e-324)).toBe('0.000000');
  let seed=12345;const next=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed;};
  for(let i=0;i<4000;i++){
   const candidates=[next()/next(),next()/1000000,(next()%100000)/128,(next()%7)*(1/1024)+next()/(2**32),Number(BigInt(next())*BigInt(next()))/44100,-(next()/97)];
   for(const value of candidates)expect(formatFixed6(value),String(value)).toBe(naiveFixed6(value));
  }
 });
 it('formats fourcc tags like av_fourcc2str',()=>{
  expect(fourccString(1)).toBe('[1][0][0][0]');expect(fourccString(0x31637661)).toBe('avc1');expect(fourccString(0x2d5f2e20)).toBe(' ._-');expect(fourccString(0xffffffff)).toBe('[255][255][255][255]');
 });
});

describe('AVDictionary semantics',()=>{
 /** Naive model: an array where replacement moves the last entry into the vacated slot. */
 const naiveSet=(list:[string,string][],key:string,value:string|null,append=false)=>{
  const index=list.findIndex(([k])=>k.toUpperCase()===key.toUpperCase());
  let next=value;if(index>=0){if(append&&value!==null)next=list[index]![1]+value;const last=list.pop()!;if(index<list.length)list[index]=last;}
  if(next!==null)list.push([key,next]);
 };
 it('replaces case-insensitively by swapping the last entry in, as av_dict_set does',()=>{
  const dict=new Dict(),list:[string,string][]=[];
  const ops:[string,string|null,boolean][]=[['A','1',false],['b','2',false],['C','3',false],['a','4',false],['D','5',false],['B',';',true],['b','x',true],['C',null,false],['e','6',false],['D',null,false]];
  for(const [key,value,append] of ops){dict.set(key,value,append?AV_DICT_APPEND:0);naiveSet(list,key,value,append);expect(dict.entries.map(e=>[e.key,e.value])).toEqual(list);}
  dict.set('A','ignored',AV_DICT_DONT_OVERWRITE);expect(dict.get('a')).toBe('4');
 });
 it('rebuilds in order with MULTIKEY|DEDUP during metadata conversion',()=>{
  const source=new Dict();for(const [k,v] of [['INAM','t'],['IART','a'],['ITRK','1'],['IPRT','1'],['IPRT','2'],['ieng','e']] as const)source.set(k,v,AV_DICT_MULTIKEY);
  const converted=metadataConv(source,[{native:'INAM',generic:'title'},{native:'IART',generic:'artist'},{native:'IPRT',generic:'track'},{native:'ITRK',generic:'track'}]);
  expect(converted.entries.map(e=>`${e.key}=${e.value}`)).toEqual(['title=t','artist=a','track=1','track=2','ieng=e']);
  const dedup=new Dict();dedup.set('k','v',AV_DICT_MULTIKEY|AV_DICT_DEDUP);dedup.set('K','v',AV_DICT_MULTIKEY|AV_DICT_DEDUP);dedup.set('K','w',AV_DICT_MULTIKEY|AV_DICT_DEDUP);expect(dedup.count).toBe(2);
 });
});

describe('string validation and parsing helpers',()=>{
 it('replaces each invalid UTF-8 sequence with U+FFFD the way av_utf8_decode consumes it',()=>{
  const bytes=(...values:number[])=>String.fromCharCode(...values),R='\xef\xbf\xbd';
  expect(validateUtf8(bytes(0x41,0xff,0x42)).text).toBe('A'+R+'B');
  expect(validateUtf8(bytes(0xc3,0x28)).text).toBe(R+'(');
  expect(validateUtf8(bytes(0xe2,0x82)).text).toBe(R+R);
  expect(validateUtf8(bytes(0xc0,0x80)).text).toBe(R);
  expect(validateUtf8(bytes(0xed,0xa0,0x80)).text).toBe(R);
  expect(validateUtf8(bytes(0xef,0xbf,0xbe)).text).toBe(R);
  expect(validateUtf8(bytes(0xf4,0x90,0x80,0x80)).text).toBe(R);
  expect(validateUtf8(bytes(0xf8,0x88,0x80,0x80,0x80)).text).toBe(R);
  expect(validateUtf8(bytes(0xc3,0xa9)).text).toBe(bytes(0xc3,0xa9));
  expect(validateUtf8(bytes(0xc3,0xa9)).invalid).toBe(0);
 });
 it('parses channel masks with C strtol base 0',()=>{
  expect(strtolBase0('0x3f')).toBe(0x3fn);expect(strtolBase0(' 017')).toBe(15n);expect(strtolBase0('12abc')).toBe(12n);expect(strtolBase0('0x')).toBe(0n);expect(strtolBase0('08')).toBe(0n);
  expect(strtolBase0('-3')).toBe((1n<<64n)-3n);expect(strtolBase0('99999999999999999999')).toBe((1n<<63n)-1n);expect(strtolBase0('')).toBe(0n);
 });
});

describe('ffprobe option parsing',()=>{
 it('accepts the scoped options in Native order and resolves the writer after parsing',()=>{
  const command=parseFFprobeArgv(['-show_format','-v','error','-of','json=c=1','in.wav','-show_streams','-select_streams','a:0','-hide_banner']);
  expect(command).toMatchObject({logLevel:16,showFormat:true,showStreams:true,formatter:'json',formatterOptions:{compact:true},selectStreams:'a:0',inputFilename:'in.wav'});
  expect(parseFFprobeArgv(['-loglevel','quiet','-print_format','default=nk=1:nw=0','--','-odd-name.wav'])).toMatchObject({logLevel:-8,formatter:'default',formatterOptions:{nokey:true,noprintWrappers:false},inputFilename:'-odd-name.wav'});
  expect(parseFFprobeArgv(['-v','error','-f','s16le','-sample_rate','8000','-ch_layout','stereo','x']).formatOptions.get('sample_rate')).toBe('8000');
 });
 it('refuses every out-of-scope option, writer, log level and specifier before probing',()=>{
  // -show_packets parses (it is implemented for Ogg and SRT/ASS inputs and refused at probe time for every other input).
  expect(parseFFprobeArgv(['-v','error','-show_packets','in.srt']).showPackets).toBe(true);
  for(const option of ['-show_frames','-count_frames','-count_packets','-read_intervals','-show_error','-show_data','-show_chapters','-show_data_hash','-show_log','-bitexact','-pretty','-unit','-sexagesimal','-show_private_data','-noprivate','-o','-c','-print_filename','-analyze_frames','-bogus'])
   expect(()=>parseFFprobeArgv(['-v','error',option,'x','in.wav']),option).toThrow(FFprobeRefusal);
  for(const writer of ['mermaid','mermaidhtml'])expect(()=>parseFFprobeArgv(['-v','error','-of',writer,'in.wav'])).toThrow(/Unsupported ffprobe writer/);
  for(const writer of ['xml','csv','flat','ini','compact'])expect(parseFFprobeArgv(['-v','error','-of',writer,'in.wav']).formatter).toBe(writer);
  for(const level of ['info','warning','verbose','32','+level+error','repeat+error'])expect(()=>parseFFprobeArgv(['-v',level,'in.wav']),level).toThrow(FFprobeRefusal);
  expect(()=>parseFFprobeArgv(['in.wav'])).toThrow(/Only -v error/);
  for(const spec of ['m:language:eng','p:1','#1','a:-1','01','u','0:1','a:0x1'])expect(()=>parseFFprobeArgv(['-v','error','-select_streams',spec,'in.wav']),spec).toThrow(/stream specifier/);
  for(const args of ['json=sv=fail','xml=string_validation=ignore','csv=svr=x'])expect(()=>parseFFprobeArgv(['-v','error','-of',args,'in.wav']),args).toThrow(/string validation modes are not implemented/);
  expect(()=>parseFFprobeArgv(['-v','error','-f','avi','in.wav'])).toThrow(/Unsupported input format/);
  expect(()=>parseFFprobeArgv(['-v','error','-sample_rate','8000','in.wav'])).toThrow(/forced raw PCM/);
  expect(()=>parseFFprobeArgv(['-v','error','-'])).toThrow(/Standard input/);
  expect(()=>parseFFprobeArgv(['-v','error','-show_format:0','in.wav'])).toThrow(/stream-specifier suffixes/);
 });
 it('reproduces the Native usage failures with the log level in effect',()=>{
  const usage=(argv:string[])=>{try{parseFFprobeArgv(argv);}catch(error){if(error instanceof FFprobeUsageError)return [error.nativeMessage,error.logLevel];}return null;};
  expect(usage(['-v','error','a','b'])).toEqual(["Argument 'b' provided as input filename, but 'a' was already specified.",16]);
  expect(usage(['-v','quiet','-of'])).toEqual(["Missing argument for option 'of'",-8]);
  expect(usage(['-v','error','-of','what','a'])).toEqual(["Unknown output format with name 'what'",16]);
  expect(usage(['-v','error','-of','==','a'])).toEqual(['No name specified for the output format',16]);
 });
});

describe('timing estimation',()=>{
 it('derives the bitrate-estimated duration and the filesize bitrate like estimate_timings',()=>{
  const stream={timeBase:{num:1,den:48000},startTime:-(1n<<63n),duration:-(1n<<63n),bitRate:1536000n},format={startTime:-(1n<<63n),duration:-(1n<<63n),bitRate:0n};
  estimateTimings([stream],format,264600n,0n);
  expect(stream.duration).toBe(66150n);expect(format.duration).toBe(1378125n);expect(format.bitRate).toBe(1536000n);
  const flac={timeBase:{num:1,den:44100},startTime:0n,duration:1001n,bitRate:0n},flacFormat={startTime:-(1n<<63n),duration:-(1n<<63n),bitRate:0n};
  estimateTimings([flac],flacFormat,5000n,42n);
  expect(flacFormat.startTime).toBe(0n);expect(flacFormat.duration).toBe(22698n);expect(flacFormat.bitRate).toBe(BigInt(Math.trunc(5000*8*1e6/22698)));expect(flac.duration).toBe(1001n);
 });
});

const memory=(files:Record<string,Uint8Array>,options:{maxProbeBytes?:number;onRead?:()=>void}={})=>new FFprobe({maxReadBytes:512,...(options.maxProbeBytes?{maxProbeBytes:options.maxProbeBytes}:{}),filesystem:{
 async openRead(path){const bytes=files[path.slice(1)];if(!bytes)throw new InputNotFoundError(path);return {size:BigInt(bytes.length),async readAt(offset,length){options.onRead?.();return bytes.slice(Number(offset),Number(offset)+length);}};},
 async openWrite(){throw new Error('ffprobe never writes');}}});
const text=(bytes:Uint8Array)=>Buffer.from(bytes).toString('latin1');

describe('FFprobe library API',()=>{
 it('renders WAV fields through both writers with optional fields only in the default writer',async()=>{
  const wav=craftedWavCases().get('info-before-data.wav')!;
  const plain=await memory({'a.wav':wav}).exec(['-v','error','-show_streams','-show_format','a.wav']);
  expect(plain.exitCode).toBe(0);
  expect(text(plain.stdout)).toContain('[STREAM]\nindex=0\ncodec_name=pcm_s16le\n');
  expect(text(plain.stdout)).toContain('start_time=N/A\nduration_ts=100\nduration=0.012500\nbit_rate=256000\n');
  expect(text(plain.stdout)).toContain('TAG:title=Title\nTAG:artist=Artist\nTAG:comment=Comment\nTAG:encoder=Lavf\nTAG:IENG=Engineer\nTAG:track=7\n[/FORMAT]\n');
  const json=await memory({'a.wav':wav}).exec(['-v','error','-of','json','-show_streams','-show_format','a.wav']);
  const parsed=JSON.parse(text(json.stdout)) as {streams:Record<string,unknown>[];format:Record<string,unknown>};
  expect(parsed.streams[0]).not.toHaveProperty('start_time');expect(parsed.streams[0]!['duration']).toBe('0.012500');expect(parsed.format['probe_score']).toBe(99);
  expect(parsed.format['tags']).toEqual({title:'Title',artist:'Artist',comment:'Comment',encoder:'Lavf',IENG:'Engineer',track:'7'});
 });
 it('refuses unsupported inputs with empty stdout and a reason',async()=>{
  const cases:Record<string,Uint8Array>={...Object.fromEntries(refusedWavCases()),'movie.mp4':Uint8Array.of(0,0,0,24,...Buffer.from('ftypisom'),0,0,2,0,...Buffer.from('isomiso2'),0,0,0,8,...Buffer.from('moof')),'image.png':Uint8Array.of(0x89,0x50,0x4e,0x47,13,10,26,10,0,0,0,13),'image.bmp':Uint8Array.from(Buffer.from('BM\0\0\0\0\0\0\0\0\x36\0\0\0\x28\0\0\0')),'noise.bin':Uint8Array.from({length:600},(_,i)=>(i*91+3)&255)};
  for(const name of Object.keys(cases)){
   const result=await memory(cases).exec(['-v','error','-of','json','-show_format',name]);
   expect(result.exitCode,name).toBe(1);expect(result.stdout.length,name).toBe(0);expect(result.error?.code,name).toBe('unsupported-command');
  }
  expect((await memory(cases).exec(['-v','error','-show_format','movie.mp4'])).stderr).toMatch(/Fragmented MP4 is not implemented/);
  expect((await memory(cases).exec(['-v','error','-show_format','image.bmp'])).stderr).toMatch(/Image pipes/);
  const option=await memory(cases).exec(['-v','error','-show_frames','noise.bin']);
  expect(option).toMatchObject({exitCode:1,stderr:"Unsupported ffprobe option '-show_frames': frame listing is not implemented in the ffprobe port\n"});
 });
 it('reports missing inputs like Native and keeps the json root wrapper',async()=>{
  expect(await memory({}).exec(['-v','error','-of','json','-show_format','gone.wav'])).toMatchObject({exitCode:1,stderr:'gone.wav: No such file or directory\n'});
  expect(text((await memory({}).exec(['-v','error','-of','json','-show_format','gone.wav'])).stdout)).toBe('{\n\n}\n');
  expect(await memory({}).exec(['-v','quiet','-show_format','gone.wav'])).toMatchObject({exitCode:1,stderr:''});
  const missingData=riff(chunk('fmt ',fmt({tag:1,channels:1,rate:8000,bits:16})));
  expect((await memory({'m.wav':missingData}).exec(['-v','error','-show_format','m.wav'])).stderr).toBe("[wav @ 0x0] no 'data' tag found\nm.wav: Invalid data found when processing input\n");
 });
 it('bounds probe reads and honours cancellation',async()=>{
  const wav=riff(chunk('fmt ',fmt({tag:1,channels:1,rate:8000,bits:16})),chunk('data',new Uint8Array(200000)));
  expect(await memory({'big.wav':wav},{maxProbeBytes:1000}).exec(['-v','error','-show_format','big.wav'])).toMatchObject({exitCode:1,stderr:'Probe read budget of 1000 bytes exceeded\n'});
  const controller=new AbortController();
  const probe=memory({'big.wav':wav},{onRead:()=>controller.abort(new Error('stop'))});
  const cancelled=await probe.exec(['-v','error','-show_format','big.wav'],{signal:controller.signal});
  expect(cancelled).toMatchObject({exitCode:1,stderr:''});expect(cancelled.stdout.length).toBe(0);expect(cancelled.error).toMatchObject({code:'cancelled',message:'stop'});
  const aborted=new AbortController();aborted.abort(new Error('early'));
  expect((await memory({}).exec(['-v','error','x'],{signal:aborted.signal})).error).toMatchObject({code:'cancelled',message:'early'});
 });
 it('validates construction limits and writes nothing for an empty request',async()=>{
  expect(()=>new FFprobe({filesystem:{openRead:async()=>{throw new Error();},openWrite:async()=>{throw new Error();}},maxReadBytes:0})).toThrow(RangeError);
  const empty=await memory({}).exec(['-v','error']);
  expect(empty).toMatchObject({exitCode:1,stderr:"You have to specify one input file.\nUse -h to get full help or, even better, run 'man ffprobe'.\n"});
  const context=new TextFormatContext('json',{},-1,()=>{});expect(context.output()).toBe('');
 });
});
