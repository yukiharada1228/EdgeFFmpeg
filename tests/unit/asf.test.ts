import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {createMediaBackend,openAsfDemux,probeAsfInput} from '@edge-ffmpeg/avformat';
import {openAsf,probeAsf,AsfError} from '@edge-ffmpeg/containers';
import type {AsfRawPacket} from '@edge-ffmpeg/containers';
import {AsfDictionary,asfTimestamp} from '../../packages/containers/src/asf/header.js';
import {asfLanguage} from '../../packages/containers/src/asf/language.js';
import {audioFrameDuration} from '../../packages/containers/src/asf/codecs.js';
import {buildAsf,packObjects,extendedContent,contentDescription,metadataObject,headerExtension,languageList,extStreamProperties} from '../helpers/asf-writer.js';
import type {AsfFile,DataPacket,StreamSpec} from '../helpers/asf-writer.js';
import {objects,interleave,bytes,pcmStereo,pcmMono} from '../helpers/asf-cases.js';
import {memoryInput} from '../helpers/wav.js';
const options={maxReadBytes:4096,maxHeaderBytes:1<<20,maxPacketBytes:1<<24};
const file=(packets:DataPacket[],extra:Partial<AsfFile>={})=>buildAsf({file:{playDuration:30000000n,preroll:3100,minPacket:512,maxPacket:512},streams:[pcmStereo],packets,packetSize:512,...extra});
async function raw(bytes:Uint8Array,read=4096):Promise<AsfRawPacket[]>{
  const input=await openAsf(memoryInput(bytes),{...options,maxReadBytes:read}),reader=input.packets(),out:AsfRawPacket[]=[];
  for(let p=await reader.next();p;p=await reader.next())out.push(p);
  return out;
}
/** Independent restatement: every media object comes back whole, in order, with its time minus the preroll as DTS. */
const expected=(list:readonly {stream:number;time:number;data:Uint8Array;key?:boolean}[],index:(stream:number)=>number=()=>0,preroll=3100)=>list.map(o=>({streamIndex:index(o.stream),dts:BigInt(o.time-preroll),size:o.data.length,data:Array.from(o.data),key:o.key??true}));
const actual=(packets:readonly AsfRawPacket[])=>packets.map(p=>({streamIndex:p.streamIndex,dts:p.dts,size:p.data.length,data:Array.from(p.data),key:p.key}));
it('reassembles media objects from fragments, multiple payloads and every length-field width',async()=>{
  const list=objects(1,25,300,3100,40);
  expect(actual(await raw(file(packObjects(list,512,1,{lengthType:0}))))).toEqual(expected(list));
  expect(actual(await raw(file(packObjects(list,512,6)),7))).toEqual(expected(list));
  for(const [offsetType,replicatedType,numberType,segmentType,paddingType,lengthType,ecc] of [[1,1,0,1,1,1,'std'],[2,2,2,2,3,2,'none'],[3,3,3,3,2,3,'std'],[3,1,1,2,0,2,'none']] as const){
    const size=offsetType===1?255:512,small=objects(1,20,offsetType===1?90:200,3100,25);
    const bytes=buildAsf({file:{playDuration:30000000n,preroll:3100,minPacket:size,maxPacket:size},streams:[pcmStereo],packets:packObjects(small,size,4,{offsetType,replicatedType,numberType,segmentType,paddingType,lengthType,ecc}),packetSize:size});
    expect(actual(await raw(bytes)),`${offsetType}${replicatedType}${numberType}${segmentType}${paddingType}${lengthType}${ecc}`).toEqual(expected(small));
  }
  // Two streams keep their own AVStream indices; stream numbers need not be contiguous.
  const two=interleave(objects(1,12,160,3100,20),objects(2,12,110,3105,20));
  expect(actual(await raw(file(packObjects(two,512,4),{streams:[pcmStereo,pcmMono]})))).toEqual(expected(two,stream=>stream===1?0:1));
});
it('splits compressed payload groups at the offset-field time plus the delta for each sub-payload',async()=>{
  const groups:DataPacket[]=[],want:{stream:number;time:number;data:Uint8Array}[]=[];
  for(let p=0;p<6;p++){
    const subs=[bytes(50,p),bytes(70,p+10),bytes(30,p+20)];
    groups.push({sendTime:3100+p*90,multiple:p%2===0,payloads:[{stream:1,seq:p,time:3100+p*90,delta:30,objects:subs}]});
    subs.forEach((data,k)=>want.push({stream:1,time:3100+p*90+k*30,data}));
  }
  expect(actual(await raw(file(groups)))).toEqual(expected(want));
});
it('drops continuations without a start and frees an object restarted before completion',async()=>{
  const packets:DataPacket[]=[
    {sendTime:3100,payloads:[{stream:1,offset:50,objectSize:100,time:3100,data:bytes(50,1)}]},
    {sendTime:3150,payloads:[{stream:1,offset:0,objectSize:100,time:3150,data:bytes(60,2)}]},
    {sendTime:3200,payloads:[{stream:1,offset:0,objectSize:80,time:3200,data:bytes(80,3)}]},
  ];
  expect(actual(await raw(file(packets)))).toEqual(expected([{stream:1,time:3200,data:bytes(80,3)}]));
});
it('reads the header with bounded requests and probes only the first 16 bytes',async()=>{
  const bytes=file(packObjects(objects(1,10,160,3100,20),512,3)),requests:{offset:bigint;length:number}[]=[];
  expect(await probeAsf(memoryInput(bytes,requests),64)).toBe(true);
  expect(requests).toEqual([{offset:0n,length:16}]);
  expect(await probeAsf(memoryInput(bytes.slice(0,15)),64)).toBe(false);
  const other=bytes.slice();other[3]=other[3]!^1;expect(await probeAsf(memoryInput(other),64)).toBe(false);
  requests.length=0;await openAsf(memoryInput(bytes,requests),{...options,maxReadBytes:5});
  expect(requests.length).toBeGreaterThan(0);expect(requests.every(r=>r.length<=5)).toBe(true);
  // Opening never touches the data packets.
  const header=await openAsf(memoryInput(bytes),options);
  requests.length=0;await openAsf(memoryInput(bytes,requests),options);
  expect(requests.every(r=>r.offset<header.header.dataOffset)).toBe(true);
});
it('parses stream, file and metadata objects into native codec parameters and dictionary order',async()=>{
  const video:StreamSpec={kind:'video',number:3,width:64,height:48,fourcc:'MP43',extra:Uint8Array.of(1,2)};
  const bytes=file(packObjects(objects(1,4,160,3100,20),512,3),{streams:[{kind:'audio',number:1,format:{tag:0xfffe,channels:2,rate:22050,avgBytes:1,blockAlign:4,bits:16,mask:0x3,subformat:1,extra:Uint8Array.of(9)}},video],objects:[
    contentDescription({title:'T',author:'A',comment:'C'}),
    extendedContent([['WM/AlbumTitle',{type:0,text:'Al'}],['Title',{type:0,text:'T2'}],['IsVBR',{type:2,value:1}],['Author',{type:0,text:'A2'}],['WM/Tool',{type:0,text:'x'}],['WM/EncodingSettings',{type:0,text:'x'}],['Skip',{type:6,bytes:new Uint8Array(16)}],['Empty',{type:0,text:''}]]),
    headerExtension([languageList(['ja-JP']),extStreamProperties({number:3,languageIndex:0,leakRate:123456}),metadataObject([[3,'AspectRatioX',{type:3,value:8}],[3,'AspectRatioY',{type:3,value:6}]])])]});
  const {header}=await openAsf(memoryInput(bytes),options);
  // av_dict_set replaces a key by moving the last entry into its slot; ff_metadata_conv keeps MULTIKEY duplicates that differ.
  // Title replaces title (case-insensitive) and keeps its own spelling; the two encoder sources carry the same value, so DEDUP keeps one.
  expect(header.metadata).toEqual([['creation_time','1970-01-01T00:00:00.000000Z'],['album','Al'],['IsVBR','1'],['comment','C'],['Title','T2'],['artist','A2'],['encoder','x']]);
  expect(header.streams.map(s=>({codec:s.codec,tag:s.codecTag,rate:s.sampleRate,channels:s.channels,mask:s.channelMask,bitRate:s.bitRate,extra:s.extradata&&Array.from(s.extradata),sar:s.sampleAspectRatio,metadata:s.metadata,duration:s.duration}))).toEqual([
    {codec:'pcm_s16le',tag:1,rate:22050,channels:2,mask:3n,bitRate:705600n,extra:[9],sar:{num:0,den:1},metadata:[],duration:-100n},
    {codec:'msmpeg4v3',tag:0x3334504d,rate:0,channels:0,mask:null,bitRate:123456n,extra:[1,2],sar:{num:4,den:3},metadata:[['language','jpn']],duration:-100n}]);
  expect(header.streamIndexById.get(3)).toBe(1);
});
it('keeps libavutil dictionary and ff_dict_set_timestamp semantics',()=>{
  const dict=new AsfDictionary();
  dict.set('a','1');dict.set('b','2');dict.set('c','3');dict.set('A','4');
  expect(dict.entries).toEqual([['c','3'],['b','2'],['A','4']]);
  dict.setDedup('b','2');dict.setDedup('B','5');expect(dict.entries).toEqual([['c','3'],['b','2'],['A','4'],['B','5']]);
  expect(asfTimestamp(0n)).toBe('1970-01-01T00:00:00.000000Z');
  expect(asfTimestamp(1700000000123456n)).toBe('2023-11-14T22:13:20.123456Z');
  expect(asfTimestamp(-11644473600000000n)).toBe('1601-01-01T00:00:00.000000Z');
  // C truncating division: the seconds round toward zero and the fraction keeps its sign.
  expect(asfTimestamp(-1500000n)).toBe('1969-12-31T23:59:59.-500000Z');
  expect(asfTimestamp(-5n)).toBe('1970-01-01T00:00:00.-00005Z');
});
it('resolves two-letter language tags through the unsorted ISO 639-1 table like darwin bsearch',()=>{
  // A naive linear restatement agrees for every sorted row; the deprecated tail rows and rows bsearch walks past do not resolve.
  const sorted:[string,string][]=[['en','eng'],['fr','fre'],['de','ger'],['ja','jpn'],['tw','twi'],['aa','aar'],['cy','wel'],['sq','alb']];
  for(const [code,iso] of sorted)expect(asfLanguage(code),code).toBe(iso);
  for(const code of ['in','iw','ji','jw','mo','sh','zh','yo','zu','EN','e','xx'])expect(asfLanguage(code),code).toBeNull();
});
it('derives frame durations like get_audio_frame_duration for the scoped codecs',()=>{
  const p=(codec:'pcm_s16le'|'pcm_u8'|'adpcm_ms'|'wmav2',channels:number,blockAlign:number,bitRate=0n)=>({codec,sampleRate:44100,channels,blockAlign,bitRate,frameSize:0});
  expect(audioFrameDuration(p('pcm_s16le',2,4),4096)).toBe(1024);
  expect(audioFrameDuration(p('pcm_u8',1,1),333)).toBe(333);
  // ADPCM MS: blocks * (2 + (block_align - 7 * channels) * 2 / channels).
  expect(audioFrameDuration(p('adpcm_ms',2,1024),2048)).toBe(2*(2+Math.trunc((1024-14)*2/2)));
  // WMA: CBR assumption from the bit rate.
  expect(audioFrameDuration(p('wmav2',1,371,64000n),371)).toBe(Math.trunc(371*8*44100/64000));
  expect(audioFrameDuration(p('wmav2',1,371,0n),371)).toBe(0);
});
it('estimates r_frame_rate and avg_frame_rate from millisecond timestamps and gives later video packets durations',async()=>{
  const video:StreamSpec={kind:'video',number:1,width:32,height:24,fourcc:'WMV2',extra:Uint8Array.of(0,0,0,0)};
  const run=async(times:(i:number)=>number,count:number)=>{
    const list=objects(1,count,60,3100,times,i=>i%10===0);
    const demux=await openAsfDemux(memoryInput(file(packObjects(list,512,4),{streams:[video]})),{...options,maxBufferedBytes:1<<24});
    const durations:bigint[]=[];for(let p=await demux.next();p;p=await demux.next())durations.push(p.duration);
    return {r:demux.streams[0]!.rFrameRate,avg:demux.streams[0]!.avgFrameRate,durations};
  };
  const regular=await run(i=>i*40,60);
  expect([regular.r,regular.avg]).toEqual([{num:25,den:1},{num:25,den:1}]);
  // Packets buffered by stream probing (41 frames) keep no duration; the rest get floor(1000 / rate).
  expect(regular.durations).toEqual([...Array(41).fill(0n),...Array(19).fill(40n)]);
  const ntsc=await run(i=>Math.round(i*1001/30),60);
  expect([ntsc.r,ntsc.avg]).toEqual([{num:30000,den:1001},{num:30000,den:1001}]);
  expect(ntsc.durations.slice(41)).toEqual(Array(19).fill(33n));
  const film=await run(i=>Math.round(i*1001/24),50);
  expect(film.r).toEqual({num:24000,den:1001});expect(film.durations.slice(41)).toEqual(Array(9).fill(41n));
  const single=await run(()=>0,1);
  expect([single.r,single.avg,single.durations]).toEqual([{num:1000,den:1},{num:0,den:0},[0n]]);
});
it('refuses unsupported structures, budgets and cancellation explicitly',async()=>{
  const bytes=file(packObjects(objects(1,10,160,3100,20),512,3));
  await expect(openAsf(memoryInput(bytes),{...options,maxHeaderBytes:100})).rejects.toThrow('header read budget');
  await expect(raw(bytes.slice(0,bytes.length-20))).rejects.toThrow('Truncated ASF data object');
  const input=await openAsf(memoryInput(file(packObjects(objects(1,4,300,3100,20),512,1))),{...options,maxPacketBytes:200});
  await expect(input.packets().next()).rejects.toThrow('packet budget');
  const controller=new AbortController();controller.abort(new Error('stop'));
  await expect(openAsf(memoryInput(bytes),{...options,signal:controller.signal})).rejects.toThrow('stop');
  await expect(openAsf(memoryInput(bytes),{...options,maxPacketBytes:0})).rejects.toThrow('maxPacketBytes');
  const broken=bytes.slice();broken[0]=0;
  const error=await openAsf(memoryInput(broken),options).catch((e:unknown)=>e);
  expect(error).toBeInstanceOf(AsfError);expect((error as AsfError).native).toBe(183);
  await expect(probeAsfInput(memoryInput(file([],{file:{playDuration:0n,preroll:0,minPacket:512,maxPacket:512,flags:1}})),'x.asf',{...options,maxBufferedBytes:1<<20})).rejects.toThrow('broadcast');
});
it('routes magic-probed and declared ASF input on the CLI and refuses before creating outputs',async()=>{
  const files=createMemoryFileSystem({'/in.bin':file(packObjects(objects(1,6,160,3100,20),512,3)),'/exists.crc':new Uint8Array(1)});
  const ffmpeg=new FFmpeg({filesystem:files,backend:createMediaBackend(),budget:{maxResidentBytes:1<<20,maxBufferBytes:64,maxPendingPackets:4,maxCpuTimeMs:5000}});
  const ok=await ffmpeg.exec(['-i','/in.bin','-c','copy','-bitexact','-f','framecrc','/out.crc']);
  expect(ok.exitCode,JSON.stringify(ok.diagnostics)).toBe(0);
  expect(new TextDecoder().decode(files.get('/out.crc')!)).toBe(['#tb 0: 1/1000','#media_type 0: audio','#codec_id 0: pcm_s16le','#sample_rate 0: 8000','#channel_layout_name 0: stereo',
    ...[0,1,2,3,4,5].map(i=>`0, ${String(i*20).padStart(10)}, ${String(i*20).padStart(10)}, ${'5'.padStart(8)}, ${'160'.padStart(8)}, 0x${adler(bytes(160,1000+i)).toString(16).padStart(8,'0')}`),''].join('\n'));
  const exists=await ffmpeg.exec(['-n','-i','/in.bin','-c','copy','-f','framecrc','/exists.crc']);
  expect(exists.exitCode).toBe(0);expect(files.get('/exists.crc')!.length).toBe(1);
  const declared=await ffmpeg.exec(['-f','asf','-i','/exists.crc','-c','copy','-f','framecrc','/bad.crc']);
  expect(declared.exitCode).toBe(183);expect(files.has('/bad.crc')).toBe(false);
});
/** Map-backed VFS: outputs appear only on commit. */
function createMemoryFileSystem(initial:Record<string,Uint8Array>):VirtualFileSystem&{get(path:string):Uint8Array|undefined;has(path:string):boolean}{
  const files=new Map(Object.entries(initial));
  return {get:(path:string)=>files.get(path),has:(path:string)=>files.has(path),
    async openRead(path:string){const data=files.get(path);if(!data)throw new Error('missing '+path);return {size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}};},
    async openWrite(path:string):Promise<WriteHandle>{const chunks:Uint8Array[]=[];return {async write(chunk){chunks.push(chunk.slice());},async commit(){files.set(path,Uint8Array.from(chunks.flatMap(chunk=>[...chunk])));},async abort(){}};},
    async outputExists(path:string){return files.has(path);}} as never;
}
/** av_adler32_update from 0, restated. */
function adler(data:Uint8Array):number{let a=0,b=0;for(const byte of data){a=(a+byte)%65521;b=(b+a)%65521;}return (b*65536+a)>>>0;}
