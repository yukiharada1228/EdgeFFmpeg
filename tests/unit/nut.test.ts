import {expect,it} from 'vitest';
import {containerFormat,containerOutputOptions,detectAudioContainer,muxFrameCrc,outputContainerFor} from '@edge-ffmpeg/containers';
import type {MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {nut} from '../../packages/containers/src/nut/descriptor.js';
import {openNut,probeNut} from '../../packages/containers/src/nut/demux.js';
import {buildNutFrameCodes,muxNut,nutHeaderBytes,validateNutOutput} from '../../packages/containers/src/nut/mux.js';
import type {NutMuxFormat} from '../../packages/containers/src/nut/mux.js';
import {lsb2full,nutCrc,putS,putV,NUT_PCM_TAGS} from '../../packages/containers/src/nut/common.js';
import {parseNutOptions,parseSyncpoints,parseWriteIndex} from '../../packages/containers/src/nut/options.js';
import {nativePcmPacketSizes} from '../../packages/containers/src/pcm-native-packets.js';
import {pcmTimeRange,timeOptions,setTimeOption} from '../../packages/avformat/src/time-range.js';
import {memoryInput} from '../helpers/wav.js';
import {collectingOutput} from '../helpers/output.js';

// Independent restatement: byte-at-a-time arithmetic, bitwise CRC and hand-derived tables, not the module's helpers.
const naiveV=(value:number|bigint)=>{let v=BigInt(value);const groups=[Number(v&127n)];v>>=7n;while(v>0n){groups.unshift(Number(v&127n)|128);v>>=7n;}return groups;};
const naiveCrc=(bytes:readonly number[])=>{let crc=0;for(const byte of bytes){crc^=byte<<24;for(let bit=0;bit<8;bit++)crc=crc&0x80000000?((crc<<1)^0x04c11db7)>>>0:(crc<<1)>>>0;}return crc>>>0;};
const be32=(value:number)=>[value>>>24,value>>>16&255,value>>>8&255,value&255];
const code=(low:string,tag:string)=>[tag.charCodeAt(0),tag.charCodeAt(1),...low.match(/../g)!.map(pair=>parseInt(pair,16))];
const MAIN=code('7A561F5F04AD','NM'),STREAM=code('11405BF2F9DB','NS'),SYNC=code('E4ADEECA4569','NK'),INDEX=code('DD672F23E64E','NX'),INFO=code('AB68B596BA78','NI');
const naivePacket=(startcode:number[],payload:number[])=>{const head=[...startcode,...naiveV(payload.length+4)];return [...head,...(payload.length+4>4096?be32(naiveCrc(head)):[]),...payload,...be32(naiveCrc(payload))];};
const ascii=(text:string)=>[...text].map(char=>char.charCodeAt(0));
/** The default frame-code table of one PCM stream as write_mainheader runs: (flags, fields, field values...) rows. */
function naiveMainPayload(rate:number,frameBytes:number,version=3,flags=0){
  const rows=[[0x2000,6,0,0,0,0,0,1],[0x1000,2,1,1],[0x28,1,0],[0x29,0],[1,4,0,frameBytes+2,0,frameBytes],[1,4,1,frameBytes+2,0,frameBytes],[0x21,2,1,246],[0x2000,6,0,0,0,0,0,1]];
  return [...naiveV(version),...(version>3?naiveV(1):[]),...naiveV(1),...naiveV(32767),...naiveV(1),...naiveV(1),...naiveV(rate),...rows.flatMap(row=>row.flatMap(naiveV)),
    6,3,0,0,1,4,0,0,1,0xb6,2,0xff,0xfa,2,0xff,0xfb,2,0xff,0xfc,2,0xff,0xfd,...(version>3?naiveV(flags):[])];
}
function naiveHeader(codec:PcmCodec,channels:number,rate:number,bitexact:boolean,encoder:string|null,frameBytes:number,version=3,flags=0){
  const tag=NUT_PCM_TAGS[codec],info=(id:number,entries:[string,string][])=>[...naiveV(id),0,0,0,...naiveV(entries.length),...entries.flatMap(([key,value])=>[...naiveV(key.length),...ascii(key),2,...naiveV(value.length),...ascii(value)])];
  return [...ascii('nut/multimedia container'),0,...naivePacket(MAIN,naiveMainPayload(rate,frameBytes,version,flags)),
    ...naivePacket(STREAM,[0,1,4,tag&255,tag>>>8&255,tag>>>16&255,tag>>>24,0,...naiveV(rate<=1000?7:14),...naiveV(rate),0,0,0,...naiveV(rate),1,...naiveV(channels)]),
    ...naivePacket(INFO,info(0,bitexact?[]:[['encoder','Lavf63.1.102']])),...(encoder===null?[]:naivePacket(INFO,info(1,[['encoder',encoder]])))];
}
async function* chunks(data:Uint8Array,blockAlign:number,rate:number,size=blockAlign):AsyncIterable<MediaPacket>{
  for(let offset=0;offset<data.length;offset+=size){const piece=data.subarray(offset,Math.min(data.length,offset+size)),pts=BigInt(offset/blockAlign);yield {streamIndex:0,data:piece,pts,dts:pts,duration:BigInt(piece.length/blockAlign),timeBase:{num:1n,den:BigInt(rate)},flags:1};}
}
const format=(fields:Partial<NutMuxFormat>={}):NutMuxFormat=>({codec:'pcm_s16le',channels:1,sampleRate:8000,bitexact:true,streamEncoder:null,flags:0,writeIndex:true,...fields});
async function mux(data:Uint8Array,fields:Partial<NutMuxFormat>={},span=2n,maxWriteBytes=7){
  const spec=format(fields),blockAlign=({pcm_s16le:2,pcm_u8:1,pcm_s24be:3} as Record<string,number>)[spec.codec]!*spec.channels,samples=BigInt(data.length/blockAlign),sink=collectingOutput();
  await muxNut(sink.output,spec,chunks(data,blockAlign,spec.sampleRate,3*blockAlign),{maxWriteBytes,sampleCount:samples,framing:{blockAlign,samplesPerPacket:span,sampleCount:samples}});
  expect(sink.committed).toBe(true);expect(Math.max(0,...sink.lengths)).toBeLessThanOrEqual(maxWriteBytes);
  return sink.bytes();
}
it('codes varints, signed values, CRCs and lsb timestamps like nutenc/nutdec',()=>{
  for(const value of [0,1,127,128,16383,16384,2**32,2**53-1]){const out:number[]=[];putV(out,value);expect(out).toEqual(naiveV(value));}
  const negative:number[]=[];putV(negative,1n-(1n<<62n));expect(negative.length).toBe(10);
  for(const [value,coded] of [[0,0],[1,1],[-1,2],[2,3],[-2,4]] as const){const out:number[]=[];putS(out,value);expect(out).toEqual(naiveV(coded));}
  const data=Array.from({length:300},(_,i)=>(i*131+7)&255);expect(nutCrc(0,data)).toBe(naiveCrc(data));
  // CRC over the data followed by its big-endian CRC is zero: the residue nutdec's checksum tests rely on.
  expect(nutCrc(0,[...data,...be32(naiveCrc(data))])).toBe(0);
  expect(lsb2full(0n,14,5n)).toBe(5n);expect(lsb2full(16380n,14,3n)).toBe(16387n);expect(lsb2full(10000n,7,100n)).toBe(9956n);
});
it('builds the default frame-code table and header packets exactly as restated from nutenc',()=>{
  const table=buildNutFrameCodes(4);
  expect(table[0]!.flags).toBe(8192);expect(table[78]!.flags).toBe(8192);expect(table[255]!.flags).toBe(8192);
  expect(table.slice(1,8).map(entry=>[entry.flags,entry.sizeMul,entry.sizeLsb,entry.ptsDelta])).toEqual([[4096,1,0,1],[40,1,0,0],[41,1,0,0],[1,6,4,0],[1,6,5,0],[1,6,4,1],[1,6,5,1]]);
  expect(table.slice(8,255).filter((_,i)=>i!==70).map(entry=>[entry.flags,entry.sizeMul,entry.ptsDelta])).toEqual(Array.from({length:246},()=>[33,246,1]));
  expect(table.slice(8,255).filter((_,i)=>i!==70).map(entry=>entry.sizeLsb)).toEqual(Array.from({length:246},(_,i)=>i));
  for(const [codec,channels,rate,bitexact,encoder] of [['pcm_s16le',2,8000,false,'Lavc63.1.102 pcm_s16le'],['pcm_alaw',1,1000,true,null],['pcm_f64be',6,96000,true,'Lavc pcm_f64be'],['pcm_u8',3,100,false,null]] as const){
    const bytes=[2,1,8,1][['pcm_s16le','pcm_alaw','pcm_f64be','pcm_u8'].indexOf(codec)]!*channels;
    expect([...nutHeaderBytes(format({codec,channels,sampleRate:rate,bitexact,streamEncoder:encoder}))].map(b=>b.toString(16)).join(" "),codec).toEqual(naiveHeader(codec,channels,rate,bitexact,encoder,bytes).map(b=>b.toString(16)).join(" "));
  }
  expect([...nutHeaderBytes(format({flags:2}))]).toEqual(naiveHeader('pcm_s16le',1,8000,true,null,2,4,2));
  expect(()=>buildNutFrameCodes(65534)).toThrow('frame-code field width');
});
it('muxes packets, syncpoints, elision headers and the index as restated, and demuxes them back with index seeks',async()=>{
  // Two 2-sample mono packets: one syncpoint at the first packet, frame code 3 with coded pts, and the trailing index.
  const data=Uint8Array.of(1,2,3,4,5,6,7,8),bytes=await mux(data);
  const header=naiveHeader('pcm_s16le',1,8000,true,null,2),sp=header.length,index=[...naiveV(2),1,...naiveV(sp>>4),3],size=index.length+12;
  const expected=[...header,...naivePacket(SYNC,[0,0]),3,0,4,1,2,3,4,3,2,4,5,6,7,8,...naivePacket(INDEX,[...index,0,0,0,0,0,0,0,8+size+Math.floor(Math.log2(size)/7)+1])];
  expect([...bytes]).toEqual(expected);
  // Elision: a packet that starts with 00 00 01 B6 picks frame code 1 (coded flags), which estimates the elided length but writes no header index.
  const elided=await mux(Uint8Array.of(0,0,1,0xb6,9,9),{},3n);
  expect([...elided.subarray(header.length+naivePacket(SYNC,[0,0]).length,header.length+naivePacket(SYNC,[0,0]).length+8)]).toEqual([1,41,0,6,0,0,1,0xb6]);
  // Round trip through the demuxer, with a mid-file start and a packet budget smaller than the native packet.
  const long=new Uint8Array(2*20000);for(let i=0;i<long.length;i++)long[i]=(i*37+11)&255;
  const file=await mux(long,{},512n,64),input=await openNut(memoryInput(file),{maxReadBytes:64});
  expect(input.info).toMatchObject({container:'nut',codec:'pcm_s16le',channels:1,sampleRate:8000,channelMask:null,blockAlign:2,durationSamples:20000n,packetSamples:512n,packetCount:40,version:3,flags:0});
  expect(input.info.syncpointCount).toBeGreaterThan(1);expect(input.info.index.length).toBe(input.info.syncpointCount-1);
  const read=async(start:bigint,budget:number)=>{const parts:number[]=[];let next=start;for await(const packet of input.packets(start,budget)){expect(packet.pts).toBe(next);expect(packet.data.length).toBeLessThanOrEqual(budget);next+=packet.duration!;parts.push(...packet.data);}return Uint8Array.from(parts);};
  expect(await read(0n,64)).toEqual(long);expect(await read(17777n,60)).toEqual(long.subarray(2*17777));expect(await read(20000n,64)).toEqual(new Uint8Array(0));
  await expect(read(20001n,64)).rejects.toThrow('outside');
  // Elided headers are restored; 3-byte sample frames keep frame boundaries.
  const vop=new Uint8Array(2*700);vop.set([0,0,1,0xb6]);const restored=await openNut(memoryInput(await mux(vop,{},512n)),{maxReadBytes:16});
  const parts:number[]=[];for await(const packet of restored.packets(0n,16))parts.push(...packet.data);expect(Uint8Array.from(parts)).toEqual(vop);
  const s24=new Uint8Array(3*2*101).map((_,i)=>i&255),s24file=await mux(s24,{codec:'pcm_s24be',channels:2},50n),s24in=await openNut(memoryInput(s24file),{maxReadBytes:32});
  expect(s24in.info).toMatchObject({codec:'pcm_s24be',blockAlign:6,durationSamples:101n,packetSamples:50n});
  // syncpoints none keeps the first syncpoint; write_index 0 drops the index.
  const pipe=await openNut(memoryInput(await mux(long,{flags:2},512n)),{maxReadBytes:64});expect([pipe.info.version,pipe.info.flags,pipe.info.syncpointCount,pipe.info.index.length]).toEqual([4,2,1,0]);
  await expect(openNut(memoryInput(await mux(long,{flags:2},512n)),{maxReadBytes:64,seek:1n})).rejects.toThrow('native cannot seek it');
  const noIndex=await mux(long,{writeIndex:false},512n);expect(noIndex.length).toBeLessThan(file.length);expect((await openNut(memoryInput(noIndex),{maxReadBytes:64})).info.index).toEqual([]);
  expect(await probeNut(memoryInput(file),4)).toBe(true);expect(await detectAudioContainer(memoryInput(file),4)).toBe('nut');
  expect(await probeNut(memoryInput(file.subarray(0,32)),4)).toBe(false);
});
it('refuses damaged, multi-stream, non-audio, unimplemented-codec and unmirrored NUT inputs',async()=>{
  const base=await mux(new Uint8Array(2*1500).map((_,i)=>i&255),{},512n),headerEnd=naiveHeader('pcm_s16le',1,8000,true,null,2).length;
  const refused=async(bytes:Uint8Array,message:RegExp,exitCode?:number)=>{const error=await openNut(memoryInput(bytes),{maxReadBytes:64}).then(()=>null,(failure:unknown)=>failure as {message:string;exitCode?:number});expect(error?.message).toMatch(message);if(exitCode!==undefined)expect(error?.exitCode).toBe(exitCode);};
  const mainEnd=25+naivePacket(MAIN,naiveMainPayload(8000,2)).length,flipped=base.slice();flipped[mainEnd-1]=flipped[mainEnd-1]!^1;await refused(flipped,/main header checksum mismatch/,183);
  const zeroRate=base.slice();zeroRate[40]=0;await refused(zeroRate,/Error nut->time_base\[i\]\.num is \(0\)/,183);
  await refused(base.subarray(0,20),/ID string/);
  // A forged stream header: class 0 (video) and an unknown audio tag, with valid checksums.
  const streamStart=25+naivePacket(MAIN,naiveMainPayload(8000,2)).length;
  const forge=(payload:number[])=>Uint8Array.from([...base.subarray(0,streamStart),...naivePacket(STREAM,payload),...base.subarray(streamStart+naivePacket(STREAM,[0,1,4,0x50,0x53,0x44,16,0,14,...naiveV(8000),0,0,0,...naiveV(8000),1,1]).length)]);
  await refused(forge([0,0,4,0x50,0x53,0x44,16,0,14,...naiveV(8000),0,0,0,1,1,0,0,0]),/video streams are not implemented/);
  await refused(forge([0,1,4,0x4d,0x50,0x33,0x20,0,14,...naiveV(8000),0,0,0,...naiveV(8000),1,1]),/codec tag 0x2033504d is not implemented/);
  await refused(forge([0,1,4,0x50,0x53,0x44,16,0,14,...naiveV(8000),0,0,2,7,7,...naiveV(8000),1,1]),/extradata/);
  await refused(forge([0,1,4,0x50,0x53,0x44,16,0,14,...naiveV(8000),0,0,0,...naiveV(44100),1,1]),/time bases other than 1\/sample_rate/);
  // Metadata other than the encoder tags is flagged; chapters are refused.
  const withInfo=(payload:number[])=>Uint8Array.from([...base.subarray(0,headerEnd),...naivePacket(INFO,payload),...base.subarray(headerEnd)]);
  expect((await openNut(memoryInput(withInfo([0,0,0,0,1,5,...ascii('title'),2,1,...ascii('x')])),{maxReadBytes:64})).info.metadata).toBe(true);
  expect((await openNut(memoryInput(withInfo([1,0,0,0,1,7,...ascii('encoder'),2,3,...ascii('abc')])),{maxReadBytes:64})).info).toMatchObject({streamEncoder:'abc'});
  expect((await openNut(memoryInput(base),{maxReadBytes:64})).info.metadata).toBeUndefined();
  await refused(withInfo([0,2,0,0,0]),/chapters are not implemented/);
  // nut_read_header ignores decode_info_header failures (native logs them and continues): refused as unimplemented, not as INVALIDDATA.
  const damagedInfo=async(bytes:Uint8Array,message:RegExp)=>{const error=await openNut(memoryInput(bytes),{maxReadBytes:64}).then(()=>null,(failure:unknown)=>failure as {message:string;exitCode?:number});expect(error?.message).toMatch(message);expect(error?.message).toMatch(/Damaged NUT info packet .*native logs it and continues/);expect(error?.exitCode).not.toBe(183);};
  const badInfoChecksum=withInfo([0,0,0,0,1,5,...ascii('title'),2,1,...ascii('x')]);const infoLast=headerEnd+naivePacket(INFO,[0,0,0,0,1,5,...ascii('title'),2,1,...ascii('x')]).length-1;badInfoChecksum[infoLast]=badInfoChecksum[infoLast]!^1;
  await damagedInfo(badInfoChecksum,/info header checksum mismatch/);
  await damagedInfo(withInfo([3,0,0,0,0]),/Error stream_id_plus1 is \(3\)/);
  // Header-only file (native muxed zero samples): EOF before frames as native INVALIDDATA.
  await refused(nutHeaderBytes(format()),/EOF before video frames/,183);
  // Truncated frame data and trailing garbage.
  await refused(base.subarray(0,base.length-200),/Truncated NUT frame|resync|Damaged/);
});
it('parses the syncpoints, write_index and strict options like AVOption and applies the version check',()=>{
  expect(['default','none','timestamped','0','2','+none','none+default','none-none','4','max','all','+none+timestamped-none'].map(parseSyncpoints)).toEqual([0,2,1,0,2,2,2,0,4,2147483647,-1,1]);
  for(const bad of ['bogus','fast']){let status:unknown;try{parseSyncpoints(bad);}catch(error){status=(error as {exitCode?:number}).exitCode;}expect(status,bad).toBe(234);}
  expect(()=>parseSyncpoints('PI')).toThrow('not implemented');expect(()=>parseSyncpoints('1e3')).toThrow('not implemented');expect(()=>parseSyncpoints('3000000000')).toThrow('beyond INT_MAX');
  expect(['1','0','true','FALSE','Yes','off','+1',' 0'].map(parseWriteIndex)).toEqual([true,false,true,false,true,false,true,false]);
  for(const bad of ['2','auto','-1','x']){let status:unknown;try{parseWriteIndex(bad);}catch(error){status=(error as {exitCode?:number}).exitCode;}expect(status,bad).toBe(234);}
  const option=(name:string,value:string|null)=>({name,value});
  expect(parseNutOptions([])).toEqual({flags:0,writeIndex:true,strict:0});
  expect(parseNutOptions([option('-syncpoints','none'),option('-f_strict','experimental'),option('-write_index','0')])).toEqual({flags:2,writeIndex:false,strict:-2});
  expect(parseNutOptions([option('-syncpoints','none'),option('-strict','-3')]).flags).toBe(2);
  const exit=(options:{name:string;value:string|null}[])=>{try{parseNutOptions(options);return 0;}catch(error){return (error as {exitCode?:number}).exitCode;}};
  expect(exit([option('-syncpoints','none')])).toBe(88);expect(exit([option('-syncpoints','none'),option('-f_strict','unofficial')])).toBe(88);
  expect(exit([option('-syncpoints','timestamped')])).toBe(88);expect(exit([option('-syncpoints','timestamped'),option('-f_strict','experimental')])).toBe(1);
  expect(exit([option('-syncpoints','all'),option('-f_strict','experimental')])).toBe(1);expect(exit([option('-strict','weird')])).toBe(1);
  expect(()=>validateNutOutput(format({flags:1}))).toThrow('broadcast');expect(()=>validateNutOutput(format({channels:0}))).toThrow('Invalid NUT output parameters');
});
it('groups framed PCM into the packets framecrc prints',async()=>{
  const cases=[{blockAlign:2,samplesPerPacket:512n,sampleCount:2000n},{blockAlign:2,samplesPerPacket:512n,firstPacketSamples:160n,sampleCount:1500n},
    {blockAlign:2,samplesPerPacket:64n,sampleCount:300n,sections:[{samples:100n,span:64n,firstPacketSamples:10n},{samples:200n,span:128n}]},
    {blockAlign:2,samplesPerPacket:64n,sampleCount:100n,packetSchedule:{sampleCount:100n,packetCount:3n,samplesForPackets:(count:bigint)=>[0n,7n,60n,100n][Number(count)]!}}];
  for(const framing of cases){
    const sink=collectingOutput(),data=new Uint8Array(Number(framing.sampleCount)*2);
    await muxFrameCrc(sink.output,{codec:'pcm_s16le',sampleRate:8000,channelLayout:'mono'},chunks(data,2,8000,6),{maxWriteBytes:64,bitexact:true,framing});
    const rows=new TextDecoder().decode(sink.bytes()).split('\n').filter(line=>line.startsWith('0,')).map(line=>BigInt(line.split(',')[3]!.trim()));
    expect([...nativePcmPacketSizes(framing)]).toEqual(rows);
  }
});
it('aborts once on failures and cancellation and never commits partial output',async()=>{
  const sink=collectingOutput();let aborts=0;const output={...sink.output,abort:async(reason?:unknown)=>{aborts++;await sink.output.abort(reason);}};
  await expect(muxNut(output,format(),chunks(new Uint8Array(6),2,8000),{maxWriteBytes:16,sampleCount:2n,framing:{blockAlign:2,samplesPerPacket:2n,sampleCount:2n}})).rejects.toThrow('exceeds the declared sample count');
  expect([aborts,sink.committed]).toEqual([1,false]);
  const controller=new AbortController();controller.abort();const second=collectingOutput();
  await expect(muxNut(second.output,format(),chunks(new Uint8Array(4),2,8000),{maxWriteBytes:16,sampleCount:2n,signal:controller.signal})).rejects.toThrow();
  expect([second.aborted,second.committed]).toEqual([true,false]);
  const negative=collectingOutput();
  async function* early():AsyncIterable<MediaPacket>{yield {streamIndex:0,data:new Uint8Array(2),pts:-1n,dts:-1n,duration:1n,timeBase:{num:1n,den:8000n},flags:1};}
  await expect(muxNut(negative.output,format(),early(),{maxWriteBytes:16,sampleCount:1n})).rejects.toThrow('Negative pts not supported stream 0, pts -1');expect(negative.aborted).toBe(true);
});
it('registers the nut descriptor and plans native default codec, input seek and stream encoder semantics in the backend',async()=>{
  expect(containerFormat('nut')).toBe(nut);expect(outputContainerFor('/x.NUT')?.name).toBe('nut');
  expect(nut.demux).toMatchObject({headerBytes:2048,packetSeek:true});expect(nut.demux.probe.precedence).toBe(110);
  expect(nut.mux).toMatchObject({label:'NUT',defaultCodec:'pcm_s16le',nativeDefaultCodec:'mp2',scratchBytes:4096});
  for(const name of ['-syncpoints','-write_index','-f_strict','-strict'])expect(containerOutputOptions.has(name)).toBe(true);
  expect(Object.keys(NUT_PCM_TAGS).every(codec=>nut.mux.supports(codec as PcmCodec))).toBe(true);
  // Packet-aligned input seek: the first decoded packet ends at the input packet boundary after the target.
  const input=timeOptions();setTimeOption(input,'-ss','0.3');
  expect(pcmTimeRange(40000n,8000,input,timeOptions(),false,null,8000,512n,true)).toMatchObject({start:2400n,firstPacketSamples:160n,span:512n});
  expect(pcmTimeRange(40000n,8000,input,timeOptions(),false,null,8000,512n,false).firstPacketSamples).toBe(512n);
  // The backend refuses nut output without -c before opening anything.
  const filesystem={openRead:async()=>{throw new Error('opened');},openWrite:async()=>{throw new Error('opened');}};
  const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<20,maxBufferBytes:128,maxPendingPackets:2,maxCpuTimeMs:5000}});
  const result=await ffmpeg.exec(['-f','s16le','-i','/in.raw','/out.nut']);
  expect([result.exitCode,result.diagnostics.at(-1)?.message]).toEqual([1,'NUT default audio codec mp2 is not implemented; select an implemented codec with -c:a']);
  const unknown=await ffmpeg.exec(['-f','s16le','-i','/in.raw','-c:a','pcm_s16le','-syncpoints','none','/out.wav']);
  expect([unknown.exitCode,unknown.diagnostics.at(-1)?.message]).toEqual([1,'Unsupported output option: -syncpoints']);
  // Paths that do not plan the stream encoder tag (filter graphs, concat) leave streamEncoder absent: refused, never written without it.
  const stream={codec:'pcm_s16le' as const,channels:1,sampleRate:8000,channelMask:null,layoutMask:null,channelLayout:'mono',samples:1n,bitexact:true,options:[]};
  expect(()=>nut.mux.validate!(stream)).toThrow('NUT output from this processing path is not implemented (its stream encoder tag is not planned)');
  expect(()=>nut.mux.validate!({...stream,streamEncoder:null})).not.toThrow();expect(()=>nut.mux.validate!({...stream,streamEncoder:'Lavc pcm_s16le'})).not.toThrow();
});
