import {describe,expect,it} from 'vitest';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,MpegTsInput,mpegTsFormatSection,mpegTsStreamSections,probeMpegTsInput} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {MpegTsDemuxer,analyzeSync,mpegCrc32,mpegTsProbeScore,parsePesPts} from '../../packages/avformat/src/mpegts-input-ts.js';
import {H264Parser,MpegAudioParser,ParserState,decodeMpaHeader,extractH264Extradata} from '../../packages/avformat/src/mpegts-input-parse.js';
import {firstMpegAudioFrames} from '../../packages/avformat/src/mpegts-input-demux.js';

const fixtures='tests/fixtures/mpegts';
const manifest=JSON.parse(readFileSync(`${fixtures}/manifest.json`,'utf8')) as {files:Record<string,{bytes:number;sha256:string;native:Record<string,string>}>};
const names=Object.keys(manifest.files).sort();
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const load=(name:string)=>new Uint8Array(readFileSync(`${fixtures}/${name}.m2t`));
const handle=(data:Uint8Array)=>Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}});
const signal=new AbortController().signal;
const open=async(data:Uint8Array)=>MpegTsInput.open(handle(data),{maxReadBytes:4096,signal,probeScore:100});
const COMMANDS:Record<string,string[]>={'copy-framecrc':['-c','copy','-f','framecrc'],'copy-all-framemd5':['-map','0','-c','copy','-f','framemd5'],'copy-video-framecrc':['-map','0:v','-c:v','copy','-f','framecrc'],'decode-audio-wav':['-map','0:a','-f','wav']};
let seed=0x1234567;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
/** Bitwise CRC-32/MPEG-2 (poly 0x04C11DB7, MSB first, init all ones, no final xor). */
function naiveCrc(data:Uint8Array):number{let crc=0xffffffff;for(const byte of data)for(let bit=7;bit>=0;bit--){const top=(crc>>>31)^((byte>>bit)&1);crc=((crc<<1)>>>0)^(top?0x04c11db7:0);crc>>>=0;}return crc>>>0;}
/** The 188-byte packets of a TS with its framing removed. */
function packets(data:Uint8Array,size:number):Uint8Array[]{const out:Uint8Array[]=[];const lead=size===192?4:0;for(let at=0;at+size<=data.length;at+=size)out.push(data.subarray(at+lead,at+lead+188));return out;}
const pid=(packet:Uint8Array)=>((packet[1]!<<8)|packet[2]!)&0x1fff;
/** Rewrites every PMT section of a 188-byte TS (single-packet sections) and its CRC. */
function rewritePmt(data:Uint8Array,edit:(body:number[])=>number[]):Uint8Array{
 const out=data.slice();
 for(const packet of packets(out,188)){
  if(pid(packet)!==0x1000||!(packet[1]!&0x40))continue;
  const start=5+packet[4]!,length=((packet[start+1]!&0x0f)<<8)|packet[start+2]!,body=Array.from(packet.subarray(start+3,start+3+length-4)),next=edit(body),section=[packet[start]!,0xb0|((next.length+4)>>8),(next.length+4)&255,...next];
  const crc=mpegCrc32(Uint8Array.from(section));section.push(crc>>>24,(crc>>>16)&255,(crc>>>8)&255,crc&255);
  packet.fill(0xff,start);packet.set(section,start);
 }
 return out;
}
async function cli(files:Record<string,Uint8Array>,args:string[]){
 const directory=mkdtempSync(join(tmpdir(),'edge-mpegts-unit-'));
 try{
  for(const [name,data] of Object.entries(files))writeFileSync(join(directory,name),data);
  const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
  const result=await new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<16,maxPendingPackets:64,maxCpuTimeMs:60000}}).exec(args);
  const output=args.at(-1)!,path=join(directory,output.slice(1));
  return {error:result.error as (Error&{code?:string})|undefined,output:existsSync(path)?new Uint8Array(readFileSync(path)):null};
 }finally{rmSync(directory,{recursive:true,force:true});}
}
describe('MPEG-TS transport layer',()=>{
 it('computes CRC-32/MPEG-2 like a bitwise restatement and validates every fixture PSI section',()=>{
  for(let i=0;i<300;i++){const data=Uint8Array.from({length:Math.floor(random()*300)},()=>Math.floor(random()*256));expect(mpegCrc32(data)).toBe(naiveCrc(data));}
  let sections=0;
  for(const name of names){
   const data=load(name),size=data.length%188===0?188:data.length%192===0?192:204;
   for(const packet of packets(data,size))if((pid(packet)===0||pid(packet)===0x1000||pid(packet)===0x11)&&packet[1]!&0x40){const start=5+packet[4]!,length=(((packet[start+1]!&0x0f)<<8)|packet[start+2]!)+3;expect(mpegCrc32(packet.subarray(start,start+length)),name).toBe(0);sections++;}
  }
  expect(sections).toBeGreaterThan(30);
 });
 it('reads 33-bit PES timestamps like a bit-by-bit restatement',()=>{
  for(let i=0;i<2000;i++){
   const bytes=Uint8Array.from({length:5},()=>Math.floor(random()*256));let expected=0n;
   const bits=(byte:number,from:number,count:number)=>{for(let b=from;b>from-count;b--)expected=(expected<<1n)|BigInt((bytes[byte]!>>b)&1);};
   bits(0,3,3);bits(1,7,8);bits(2,7,7);bits(3,7,8);bits(4,7,7);
   expect(parsePesPts(bytes,0)).toBe(expected);
  }
 });
 it('scores sync positions and packet sizes like an independent restatement of analyze/mpegts_probe',()=>{
  const naiveAnalyze=(buf:Uint8Array,size:number,packetSize:number,probe:boolean)=>{const counts=new Map<number,number>();let all=0;for(let i=0;i<size-3;i++){if(buf[i]!==0x47)continue;const p=((buf[1]!<<8)|buf[2]!)&0x1fff;if(probe&&p!==0x1fff&&!(buf[i+3]!&0x30))continue;counts.set(i%packetSize,(counts.get(i%packetSize)??0)+1);all++;}const best=Math.max(0,...counts.values());return best-Math.trunc(Math.max(all-10*best,0)/10);};
  for(const name of names){const data=load(name);for(const size of [188,192,204])for(const probe of [false,true])expect(analyzeSync(data,Math.min(data.length,8192),size,probe),name).toBe(naiveAnalyze(data,Math.min(data.length,8192),size,probe));expect(mpegTsProbeScore(data.subarray(0,2048)),name).toBe(100);}
  for(let i=0;i<200;i++){const data=Uint8Array.from({length:2048},()=>random()<0.02?0x47:Math.floor(random()*256));for(const size of [188,192,204])expect(analyzeSync(data,data.length,size,true)).toBe(naiveAnalyze(data,data.length,size,true));}
 });
 it('reads within a read budget smaller than one packet and gets the same stream parameters',async()=>{
  const data=load('h264-m2ts-mp3-48k'),limited=Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){if(length>100)throw new RangeError('read too large');return data.slice(Number(offset),Number(offset)+length);}});
  expect(await probeMpegTsInput(limited,signal,100)).toBe(100);
  const a=(await MpegTsInput.open(limited,{maxReadBytes:100,signal,probeScore:100})).info,b=(await open(data)).info;
  expect(mpegTsStreamSections(a)+mpegTsFormatSection(a,'x')).toBe(mpegTsStreamSections(b)+mpegTsFormatSection(b,'x'));
 });
 it('detects 188, 192 (M2TS) and 204 (FEC) byte packets and the PMT streams',async()=>{
  for(const [name,size] of [['h264-b2-mp3-44k',188],['h264-m2ts-mp3-48k',192],['h264-main-b1-fec204',204]] as const){
   const demuxer=new MpegTsDemuxer(handle(load(name)),{maxReadBytes:4096,signal});await demuxer.readHeader();
   expect(demuxer.rawPacketSize,name).toBe(size);expect(demuxer.programNumber).toBe(1);expect(demuxer.streams.length).toBeGreaterThan(0);
  }
 });
});
describe('MPEG-TS codec parsers',()=>{
 it('splits H.264 PES payloads into the access units an AUD-delimited restatement finds',async()=>{
  for(const name of ['h264-b2-mp3-44k','h264-long-mp3-vbr','h264-main-b1','h264-notiming']){
   const demuxer=new MpegTsDemuxer(handle(load(name)),{maxReadBytes:4096,signal});await demuxer.readHeader();
   const video=demuxer.streams.find(stream=>stream.codec==='h264')!,payloads:Uint8Array[]=[];
   for(;;){const packet=await demuxer.readPacket();if(!packet)break;if(packet.streamIndex===video.index)payloads.push(packet.data);}
   const all=new Uint8Array(payloads.reduce((n,p)=>n+p.length,0));let at=0;for(const p of payloads){all.set(p,at);at+=p.length;}
   const starts:number[]=[];for(let i=0;i+4<all.length;i++)if(all[i]===0&&all[i+1]===0&&all[i+2]===0&&all[i+3]===1&&(all[i+4]!&31)===9)starts.push(i);
   const naive=starts.map((start,i)=>all.subarray(start,starts[i+1]??all.length));
   const parser=new ParserState(new H264Parser()),frames:Uint8Array[]=[];
   for(const payload of payloads){let data=payload;while(data.length){const result=parser.parse2(data,-(1n<<63n),-(1n<<63n),0);data=data.subarray(result.consumed);if(result.out)frames.push(result.out);}}
   for(;;){const result=parser.parse2(new Uint8Array(0),-(1n<<63n),-(1n<<63n),-1);if(!result.out)break;frames.push(result.out);}
   expect(frames.length,name).toBe(naive.length);frames.forEach((frame,i)=>expect(sha(frame),name+i).toBe(sha(naive[i]!)));
   expect(extractH264Extradata(naive[0]!)?.length,name).toBe(name==='h264-main-b1'||name==='h264-notiming'?(name==='h264-notiming'?26:35):37);
  }
 });
 it('splits MPEG audio into frames like a header walk and averages the bit rate as mpegaudio_parse does',async()=>{
  for(const name of ['h264-long-mp3-vbr','mp3-22k-probe','mp2-44k','h264-wrap-mp3-32k']){
   const demuxer=new MpegTsDemuxer(handle(load(name)),{maxReadBytes:4096,signal});await demuxer.readHeader();
   const audio=demuxer.streams.find(stream=>stream.codecType==='audio')!,chunks:Uint8Array[]=[];
   for(;;){const packet=await demuxer.readPacket();if(!packet)break;if(packet.streamIndex===audio.index)chunks.push(packet.data);}
   const all=Uint8Array.from(chunks.flatMap(chunk=>Array.from(chunk)));const naive:Uint8Array[]=[];let at=0,average=0,count=0;
   while(at+4<=all.length){const info=decodeMpaHeader(((all[at]!<<24)|(all[at+1]!<<16)|(all[at+2]!<<8)|all[at+3]!)>>>0)!;naive.push(all.subarray(at,Math.min(all.length,at+info.frameSize)));count++;average+=Math.trunc((info.bitRate-average)/count);at+=info.frameSize;}
   const context={codec:'mp3' as const,sampleRate:0,channels:0,bitRate:0},parser=new ParserState(new MpegAudioParser(context)),frames:Uint8Array[]=[];
   for(const chunk of chunks){let data=chunk;while(data.length){const result=parser.parse2(data,-(1n<<63n),-(1n<<63n),0);data=data.subarray(result.consumed);if(result.out)frames.push(result.out);}}
   for(;;){const result=parser.parse2(new Uint8Array(0),-(1n<<63n),-(1n<<63n),-1);if(!result.out)break;frames.push(result.out);}
   expect(frames.map(sha),name).toEqual(naive.map(sha));expect(context.bitRate,name).toBe(average);expect(firstMpegAudioFrames(all),name).toBeGreaterThanOrEqual(Math.min(7,naive.length));
  }
 });
});
describe('MPEG-TS input against recorded native digests',()=>{
 it('matches the fixture digests recorded from the reference',()=>{for(const name of names){const data=load(name);expect(data.length,name).toBe(manifest.files[name]!.bytes);expect(sha(data),name).toBe(manifest.files[name]!.sha256);}});
 it('reproduces ffprobe -show_streams -show_format text for every analyzed fixture',async()=>{
  let checked=0;
  for(const name of names){const expected=manifest.files[name]!.native.ffprobe;if(!expected)continue;const data=load(name),score=await probeMpegTsInput(handle(data),signal);expect(score).toBe(100);const info=(await MpegTsInput.open(handle(data),{maxReadBytes:4096,signal,probeScore:score})).info;expect(sha(new TextEncoder().encode(mpegTsStreamSections(info)+mpegTsFormatSection(info,name+'.ts'))),name).toBe(expected);checked++;}
  expect(checked).toBe(names.length-1);
 });
 it('writes stream copy framecrc/framemd5 and MP3 WAV outputs identical to native for every fixture',async()=>{
  let checked=0;
  for(const name of names)for(const [key,digest] of Object.entries(manifest.files[name]!.native)){
   if(key==='ffprobe')continue;const result=await cli({'in.ts':load(name)},['-y','-i','/in.ts',...COMMANDS[key]!,'/out.bin']);
   expect(result.error,`${name} ${key}`).toBeUndefined();expect(sha(result.output!),`${name} ${key}`).toBe(digest);checked++;
  }
  expect(checked).toBe(Object.values(manifest.files).reduce((n,file)=>n+Object.keys(file.native).filter(key=>key!=='ffprobe').length,0));
 },120000);
 it('accepts -f mpegts and an undeclared input alike',async()=>{
  const data=load('h264-b2-mp3-44k'),a=await cli({'in.bin':data},['-f','mpegts','-i','/in.bin','-c','copy','-f','framecrc','/a.crc']),b=await cli({'in.bin':data},['-i','/in.bin','-c','copy','-f','framecrc','/b.crc']);
  expect(a.error).toBeUndefined();expect(sha(a.output!)).toBe(manifest.files['h264-b2-mp3-44k']!.native['copy-framecrc']);expect(sha(b.output!)).toBe(sha(a.output!));
 },60000);
});
describe('MPEG-TS refusals',()=>{
 const refused=async(data:Uint8Array,args:string[],pattern:RegExp)=>{const result=await cli({'in.ts':data},['-y','-i','/in.ts',...args,'/out.bin']);expect(result.error?.code,args.join(' ')).toBe('unsupported-command');expect(result.error?.message).toMatch(pattern);expect(result.output).toBeNull();};
 it('refuses scrambled packets before any output exists',async()=>{
  const data=load('h264-b2-mp3-44k').slice();for(const packet of packets(data,188))if(pid(packet)===0x100)packet[3]=packet[3]!|0x80;
  await refused(data,['-c','copy','-f','framecrc'],/Scrambled/);
 },60000);
 it('records HEVC, AC-3, teletext and DVB subtitle streams but refuses selecting them',async()=>{
  const base=load('h264-b2-mp3-44k');
  // PMT body: program(2) version(1) section(2) PCR PID(2) program_info_length(2), then type(1) PID(2) ES_info_length(2) per stream.
  const hevc=rewritePmt(base,body=>{const copy=[...body];copy[9]=0x24;return copy;});
  const hevcInfo=(await open(hevc)).info;expect(hevcInfo.streams.map(stream=>[stream.codec,stream.supported])).toEqual([['hevc',false],['mp3',true]]);
  await refused(hevc,['-c','copy','-f','framecrc'],/hevc/);
  const copied=await cli({'in.ts':hevc},['-y','-i','/in.ts','-map','0:a','-c','copy','-f','framemd5','/out.bin']);expect(copied.error).toBeUndefined();
  for(const [tag,codec,type] of [[0x6a,'ac3','audio'],[0x56,'dvb_teletext','subtitle'],[0x59,'dvb_subtitle','subtitle']] as const){
   const data=rewritePmt(base,body=>{const copy=[...body];copy[14]=0x06;copy.splice(17,2,0xf0,5,tag,3,0x65,0x6e,0x67);return copy;});
   const info=(await open(data)).info;expect(info.streams[1]).toMatchObject({codec,codecType:type,supported:false});
   await refused(data,type==='audio'?['-map','0:a','-f','wav']:['-c','copy','-f','framecrc'],/not supported/);
   expect(()=>mpegTsStreamSections(info)).toThrow(/not implemented/);
  }
 },120000);
 it('refuses AAC selection, layer II decoding, seeking and unsupported descriptors',async()=>{
  await refused(load('h264-aac'),['-c','copy','-f','framecrc'],/aac/);
  await refused(load('h264-aac'),['-map','0:a','-f','wav'],/aac/);
  await refused(load('mp2-44k'),['-f','wav'],/layer III/);
  const seek=await cli({'in.ts':load('h264-m2ts-mp3-48k')},['-y','-ss','0.2','-i','/in.ts','-c','copy','-f','framecrc','/out.bin']);expect(seek.error?.code).toBe('unsupported-command');expect(seek.error?.message).toMatch(/M2TS seeking/);expect(seek.output).toBeNull();
  const descriptor=rewritePmt(load('h264-b2-mp3-44k'),body=>{const copy=[...body];copy.splice(12,2,0xf0,3,0x0b,1,0);return copy;});
  await refused(descriptor,['-c','copy','-f','framecrc'],/descriptor 0xb/);
  const twoPrograms=load('h264-b2-mp3-44k').slice();
  for(const packet of packets(twoPrograms,188)){if(pid(packet)!==0||!(packet[1]!&0x40))continue;const start=5+packet[4]!,section=[...packet.subarray(start,start+12),0,2,0xf0,1];section[2]=section.length+4-3;const crc=mpegCrc32(Uint8Array.from(section));section.push(crc>>>24,(crc>>>16)&255,(crc>>>8)&255,crc&255);packet.fill(0xff,start);packet.set(section,start);}
  await refused(twoPrograms,['-c','copy','-f','framecrc'],/more than one program/);
  await refused(load('h264-b2-mp3-44k'),['-c','copy','-f','nut'],/framecrc or -f framemd5/);
 },120000);
 it('keeps ISO 639 language descriptors as stream metadata',async()=>{
  const data=rewritePmt(load('h264-b2-mp3-44k'),body=>{const copy=[...body];copy.splice(17,2,0xf0,6,0x0a,4,0x6a,0x70,0x6e,0);return copy;});
  const info=(await open(data)).info;expect(info.streams[1]!.language).toBe('jpn');expect(mpegTsStreamSections(info)).toContain('TAG:language=jpn');
 },60000);
 it('copies to a fresh directory without leaving partial outputs when cancelled',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mpegts-cancel-'));
  try{
   copyFileSync(`${fixtures}/h264-long-mp3-vbr.m2t`,join(directory,'in.ts'));
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536}),controller=new AbortController();
   const pending=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<16,maxPendingPackets:64,maxCpuTimeMs:60000}}).exec(['-i','/in.ts','-c','copy','-f','framecrc','/out.crc'],{signal:controller.signal});
   controller.abort();const result=await pending;expect(result.exitCode).not.toBe(0);expect(existsSync(join(directory,'out.crc'))).toBe(false);
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
});
