import {describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {crc32 as zlibCrc32} from 'node:zlib';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseArgv,CliError} from '@edge-ffmpeg/cli';
import {containerFormat,containerOutputListing,containerOutputOptions,muxFrameCrc} from '@edge-ffmpeg/containers';
import {classifyDigestName} from '../../packages/containers/src/hash/digests.js';
import {framehash,framemd5,frameHashListing,muxHash,resolveHashAlgorithm} from '../../packages/containers/src/hash/hash-mux.js';
import {muxNull,nullMuxer} from '../../packages/containers/src/hash/null-mux.js';
import {retimedOutputMode} from '../../packages/avformat/src/retimed-output.js';
import {collectingOutput} from '../helpers/output.js';

/** Independent restatement of each av_hash_final_hex: node:crypto for MD5/SHA, zlib for CRC-32, modular sums for adler32 seeded 1. */
function naiveHex(algorithm:string,data:Uint8Array):string{
  const name=algorithm.toLowerCase();
  if(name==='crc32')return (zlibCrc32(data)>>>0).toString(16).padStart(8,'0');
  if(name==='adler32'){let a=1,b=0;for(const v of data){a=(a+v)%65521;b=(b+a)%65521;}return ((b*65536+a)>>>0).toString(16).padStart(8,'0');}
  return createHash({md5:'md5',sha160:'sha1',sha224:'sha224',sha256:'sha256'}[name]!).update(data).digest('hex');
}
const canonical:Record<string,string>={md5:'MD5',sha160:'SHA160',sha224:'SHA224',sha256:'SHA256',crc32:'CRC32',adler32:'adler32'};
/** hashenc.c framehash_write_header + framehash.c ff_framehash_write_header + framehash_write_packet, spelled out with printf widths. */
function naiveListing(algorithm:string,rows:readonly {pts:bigint;duration:bigint;data:Uint8Array}[],options:{bitexact:boolean;rate:number;codec:string;layout:string}):string{
  const pad=(value:bigint|number,width:number)=>String(value).padStart(width,' ');
  let text=`#format: frame checksums\n#version: 2\n#hash: ${canonical[algorithm.toLowerCase()]}\n`;
  if(!options.bitexact)text+='#software: Lavf63.1.102\n';
  text+=`#tb 0: 1/${options.rate}\n#media_type 0: audio\n#codec_id 0: ${options.codec}\n#sample_rate 0: ${options.rate}\n#channel_layout_name 0: ${options.layout}\n`;
  text+='#stream#, dts,        pts, duration,     size, hash\n';
  for(const row of rows)text+=`0, ${pad(row.pts,10)}, ${pad(row.pts,10)}, ${pad(row.duration,8)}, ${pad(row.data.length,8)}, ${naiveHex(algorithm,row.data)}\n`;
  return text;
}
const pseudo=(length:number,seed=7)=>{const bytes=new Uint8Array(length);let x=seed>>>0;for(let i=0;i<length;i++){x=(Math.imul(x,1103515245)+12345)>>>0;bytes[i]=x>>>24;}return bytes;};
async function* packetsOf(parts:readonly Uint8Array[],align:number,rate:number,streamIndex=0):AsyncIterable<MediaPacket>{let pts=0n;for(const data of parts){const duration=BigInt(data.length/align);yield {streamIndex,data,pts,dts:pts,duration,timeBase:{num:1n,den:BigInt(rate)},flags:1};pts+=duration;}}
const decode=(bytes:Uint8Array)=>new TextDecoder().decode(bytes);

describe('framemd5 and framehash listings',()=>{
  it('match an independent restatement for every implemented digest, with and without bitexact',async()=>{
    const align=4,data=pseudo(align*1100),rows=[0,512,1024].map(start=>({pts:BigInt(start),duration:BigInt(Math.min(512,1100-start)),data:data.subarray(start*align,Math.min(1100,start+512)*align)}));
    for(const algorithm of ['md5','SHA160','sha224','Sha256','crc32','ADLER32'])for(const bitexact of [false,true]){
      const sink=collectingOutput();
      await muxFrameCrc(sink.output,{codec:'pcm_s16le',sampleRate:8000,channelLayout:'stereo'},packetsOf(rows.map(row=>row.data),align,8000),{maxWriteBytes:13,bitexact,...(bitexact?{}:{metadataProfile:'ffmpeg-9.0.2' as const}),listing:frameHashListing(algorithm)});
      expect(decode(sink.bytes()),`${algorithm}/${bitexact}`).toBe(naiveListing(algorithm,rows,{bitexact,rate:8000,codec:'pcm_s16le',layout:'stereo'}));
      expect(sink.committed).toBe(true);expect(Math.max(...sink.lengths)).toBeLessThanOrEqual(13);
    }
  });
  it('regroup arbitrary chunks to the planned packet boundaries exactly as framecrc does',async()=>{
    const align=6,total=4097n,data=pseudo(Number(total)*align,3);
    // Odd input chunking: rows must still follow the 1024-sample span with a 200-sample first packet.
    const chunks:Uint8Array[]=[];for(let offset=0,i=0;offset<data.length;i++){const size=Math.min(data.length-offset,align*(1+(i*37)%301));chunks.push(data.subarray(offset,offset+size));offset+=size;}
    const framing={blockAlign:align,samplesPerPacket:1024n,firstPacketSamples:200n,sampleCount:total};
    const expectedRows:{pts:bigint;duration:bigint;data:Uint8Array}[]=[];for(let start=0n;start<total;){const span=start===0n?200n:1024n,count=total-start<span?total-start:span;expectedRows.push({pts:start,duration:count,data:data.subarray(Number(start)*align,Number(start+count)*align)});start+=count;}
    const sink=collectingOutput();
    await muxFrameCrc(sink.output,{codec:'pcm_s24le',sampleRate:44100,channelLayout:'stereo'},packetsOf(chunks,align,44100),{maxWriteBytes:64,bitexact:true,framing,listing:frameHashListing('md5')});
    expect(decode(sink.bytes())).toBe(naiveListing('md5',expectedRows,{bitexact:true,rate:44100,codec:'pcm_s24le',layout:'stereo'}));
    // The framecrc listing is unchanged by the shared row abstraction.
    const crc=collectingOutput();
    await muxFrameCrc(crc.output,{codec:'pcm_s24le',sampleRate:44100,channelLayout:'stereo'},packetsOf(chunks,align,44100),{maxWriteBytes:64,bitexact:true,framing});
    const adler0=(bytes:Uint8Array)=>{let a=0,b=0;for(const v of bytes){a=(a+v)%65521;b=(b+a)%65521;}return ((b*65536+a)>>>0).toString(16).padStart(8,'0');};
    expect(decode(crc.bytes())).toBe('#tb 0: 1/44100\n#media_type 0: audio\n#codec_id 0: pcm_s24le\n#sample_rate 0: 44100\n#channel_layout_name 0: stereo\n'+expectedRows.map(row=>`0, ${String(row.pts).padStart(10)}, ${String(row.pts).padStart(10)}, ${String(row.duration).padStart(8)}, ${String(row.data.length).padStart(8)}, 0x${adler0(row.data)}\n`).join(''));
  });
  it('write the header alone for an empty stream and print non-key packets without framecrc flags',async()=>{
    const empty=collectingOutput();
    await muxFrameCrc(empty.output,{codec:'pcm_f64be',sampleRate:8000,channelLayout:'5.1'},packetsOf([],48,8000),{maxWriteBytes:128,bitexact:true,listing:frameHashListing('sha256')});
    expect(decode(empty.bytes())).toBe(naiveListing('sha256',[],{bitexact:true,rate:8000,codec:'pcm_f64be',layout:'5.1'}));
    async function* flagged():AsyncIterable<MediaPacket>{yield {streamIndex:0,data:new Uint8Array([1,2]),pts:-3n,dts:-3n,duration:null,timeBase:{num:1n,den:8000n},flags:0};}
    const sink=collectingOutput();
    await muxFrameCrc(sink.output,{codec:'pcm_s16le',sampleRate:8000,channelLayout:'mono'},flagged(),{maxWriteBytes:128,bitexact:true,listing:frameHashListing('md5')});
    expect(decode(sink.bytes()).split('\n').at(-2)).toBe(`0,         -3,         -3,        0,        2, ${naiveHex('md5',new Uint8Array([1,2]))}`);
  });
  it('register two output-only descriptors with the native defaults, the -hash option and refusals',()=>{
    for(const [descriptor,name] of [[framemd5,'framemd5'],[framehash,'framehash']] as const){
      expect(containerFormat(name)).toBe(descriptor);expect('demux' in descriptor).toBe(false);
      expect(descriptor.mux).toMatchObject({label:name,defaultCodec:'pcm_s16le',scratchBytes:512,dropsMetadata:true});expect(descriptor.mux.options).toEqual(['-hash']);
      expect('extensions' in descriptor.mux).toBe(false);expect(Object.isFrozen(descriptor.mux)).toBe(true);
      const stream={codec:'pcm_s16le' as const,channels:2,sampleRate:8000,channelMask:null,layoutMask:null,channelLayout:'stereo',samples:0n,bitexact:false};
      expect(()=>descriptor.mux.validate!({...stream,options:[]})).not.toThrow();
      expect(()=>descriptor.mux.validate!({...stream,channelLayout:'',options:[]})).toThrow(`Unknown channel mask for ${name} output`);
      expect(()=>descriptor.mux.validate!({...stream,options:[{name:'-hash',value:'sha512'}]})).toThrow(expect.objectContaining({code:'unsupported-command'}));
      expect(()=>descriptor.mux.validate!({...stream,options:[{name:'-hash',value:'nope'}]})).toThrow(expect.objectContaining({code:'invalid-arguments',exitCode:234}));
    }
    expect(resolveHashAlgorithm('framemd5',[])).toBe('md5');expect(resolveHashAlgorithm('framehash',[])).toBe('sha256');
    expect(resolveHashAlgorithm('framehash',[{name:'-hash',value:'CRC32'}])).toBe('CRC32');
    expect(containerOutputOptions.has('-hash')).toBe(true);
    const listed=containerOutputListing.split(', ');expect(listed.filter(name=>['framecrc','crc','framehash','framemd5','md5','null'].includes(name))).toEqual(['framecrc','crc','framehash','framemd5','md5','null']);
  });
  it('use the -hash digest in whole-stream trailers',async()=>{
    const data=pseudo(999);
    for(const [algorithm,label] of [['sha160','SHA160'],['CRC32','CRC32'],['adler32','adler32'],['sha224','SHA224']] as const){
      const sink=collectingOutput();await muxHash(sink.output,'streamhash',packetsOf([data.subarray(0,1),data.subarray(1)],1,8000),{maxWriteBytes:5,algorithm});
      expect(decode(sink.bytes())).toBe(`0,a,${label}=${naiveHex(algorithm,data)}\n`);
    }
    await expect(muxHash(collectingOutput().output,'md5',packetsOf([],1,8000),{maxWriteBytes:5,algorithm:'murmur3'})).rejects.toThrow('Unsupported hash muxer algorithm');
  });
  it('classify av_hash_alloc names with ASCII-only case folding',()=>{
    for(const name of ['md5','MD5','sha160','SHA224','sHa256','crc32','Adler32'])expect(classifyDigestName(name),name).toBe('implemented');
    for(const name of ['murmur3','MURMUR3','ripemd128','RIPEMD320','sha512/224','SHA512/256','sha384','sha512'])expect(classifyDigestName(name),name).toBe('unimplemented');
    // av_tolower folds only A-Z; U+0130 and U+212A must not alias to ASCII names.
    for(const name of ['','md','md5\u0000','sha-256','constructor','__proto__','İ','ADLER32K','sha512/'])expect(classifyDigestName(name),name).toBe('unknown');
  });
});

describe('null muxer',()=>{
  it('registers an AVFMT_NOFILE output-only descriptor with the little-endian default codec',()=>{
    expect(containerFormat('null')).toBe(nullMuxer);expect(nullMuxer.name).toBe('null');expect('demux' in nullMuxer).toBe(false);
    expect(nullMuxer.mux).toMatchObject({label:'null',defaultCodec:'pcm_s16le',noFile:true,dropsMetadata:true,scratchBytes:0});
    expect('options' in nullMuxer.mux).toBe(false);expect('extensions' in nullMuxer.mux).toBe(false);
    for(const codec of ['pcm_u8','pcm_s16be','pcm_f64le','pcm_mulaw'] as const)expect(nullMuxer.mux.supports(codec)).toBe(true);
  });
  it('drains every packet without writing and aborts once on invalid packets or cancellation',async()=>{
    let pulled=0;async function* counted():AsyncIterable<MediaPacket>{for await(const packet of packetsOf([pseudo(4),pseudo(6)],2,8000)){pulled++;yield packet;}}
    const sink=collectingOutput();await muxNull(sink.output,counted());expect(pulled).toBe(2);expect(sink.lengths).toEqual([]);expect(sink.committed).toBe(true);
    const bad=collectingOutput();await expect(muxNull(bad.output,packetsOf([pseudo(2)],2,8000,1))).rejects.toThrow('Invalid null muxer packet');expect(bad.aborted).toBe(true);
    const controller=new AbortController(),cancelled=collectingOutput();
    async function* stop():AsyncIterable<MediaPacket>{yield* packetsOf([pseudo(2)],2,8000);controller.abort(new Error('cancelled'));yield* packetsOf([pseudo(2)],2,8000);}
    await expect(muxNull(cancelled.output,stop(),controller.signal)).rejects.toThrow('cancelled');expect(cancelled.aborted).toBe(true);expect(cancelled.committed).toBe(false);
  });
});

describe('retimed (asetpts) output modes',()=>{
  it('prints AVFMT_TS_NONSTRICT timestamps for framemd5 and framehash and ignores them for null',()=>{
    for(const format of ['framecrc','framemd5','framehash'])expect(retimedOutputMode(format,'pcm_s16be')).toBe('framecrc');
    for(const format of ['null','md5','hash','crc','streamhash'])expect(retimedOutputMode(format,'pcm_s16be')).toBe('samples');
  });
});

describe('-hash command line option',()=>{
  it('is an output option for implemented and unknown names and refuses unported native digests before any backend',()=>{
    for(const value of ['md5','SHA256','sha160','sha224','crc32','adler32','foo',''])expect(parseArgv(['-i','/in','-hash',value,'/out']).outputs[0]!.options).toEqual([{name:'-hash',value}]);
    for(const value of ['murmur3','Murmur3','RIPEMD160','ripemd128','ripemd256','ripemd320','sha384','SHA512','sha512/224','sha512/256']){
      expect(()=>parseArgv(['-i','/in','-hash',value,'/out']),value).toThrow(CliError);
      expect(()=>parseArgv(['-i','/in','-hash',value,'/out']),value).toThrow(`Unsupported -hash algorithm: ${value}`);
    }
    expect(()=>parseArgv(['-i','/in','-f','md5','/out','-hash'])).toThrow('Missing value for -hash');
  });
});

describe('PCM backend with the new muxers',()=>{
  function memory(input:Uint8Array,existing:readonly string[]=[]){
    const opened:string[]=[],checked:string[]=[],sinks=new Map<string,ReturnType<typeof collectingOutput>>();
    const filesystem:VirtualFileSystem={
      async openRead(){return {size:BigInt(input.length),async readAt(offset:bigint,length:number){return input.slice(Number(offset),Number(offset)+length);}};},
      async openWrite(path:string){opened.push(path);const sink=collectingOutput();sinks.set(path,sink);return sink.output;},
      async outputExists(path:string){checked.push(path);return existing.includes(path);}
    };
    return {ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:65536,maxBufferBytes:256,maxPendingPackets:2,maxCpuTimeMs:10000}}),opened,checked,sinks};
  }
  const raw=pseudo(2*2*3000,11),args=['-f','s16le','-ar','8000','-ac','2','-i','/in.raw'];
  it('never checks, opens or publishes the null output URL',async()=>{
    for(const [prefix,target] of [[['-y'],'-'],[['-y'],'/dev/null'],[[],'relative/out'],[['-n'],'/in.raw'],[['-y','-n'],'/exists'],[[],'/exists']] as const){
      const {ffmpeg,opened,checked}=memory(raw,['/exists','/in.raw']);
      const result=await ffmpeg.exec(['-cpuflags','0',...prefix,...args,'-af','volume=0.5','-c:a','pcm_s24be','-f','null',target]);
      expect(result.exitCode,`${target} ${JSON.stringify(result.diagnostics)}`).toBe(0);expect(result.outputs).toEqual([]);expect(result.diagnostics).toEqual([]);expect(opened).toEqual([]);expect(checked).toEqual([]);
    }
    // Packet drains still surface encoder refusals before the (absent) output.
    const {ffmpeg,opened}=memory(raw);const refused=await ffmpeg.exec([...args,'-c:a','pcm_bogus','-f','null','-']);
    expect(refused.exitCode).not.toBe(0);expect(opened).toEqual([]);
  });
  it('writes framemd5 and framehash with -hash and refuses unported or unknown digests without any output',async()=>{
    const {ffmpeg,sinks}=memory(raw);
    const result=await ffmpeg.exec([...args,'-hash','sha224','-bitexact','-f','framehash','/out.txt']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
    const text=decode(sinks.get('/out.txt')!.bytes());expect(text.split('\n').slice(0,3)).toEqual(['#format: frame checksums','#version: 2','#hash: SHA224']);
    expect(text.split('\n').at(-2)).toBe(`0,       2560,       2560,      440,     1760, ${naiveHex('sha224',raw.subarray(2560*4))}`);
    for(const [option,value,code,exitCode] of [['-hash','murmur3','invalid-arguments',1],['-hash','sha512','invalid-arguments',1],['-hash','bogus','invalid-arguments',234]] as const)for(const format of ['framemd5','framehash','md5','hash','streamhash']){
      const run=memory(raw),refused=await run.ffmpeg.exec([...args,option,value,'-f',format,'/out']);
      expect(refused.exitCode,`${format}/${value}`).toBe(exitCode);expect(refused.diagnostics.at(-1)?.code).toBe(code);expect(run.opened).toEqual([]);
    }
    for(const format of ['wav','crc','null','framecrc']){
      const run=memory(raw),refused=await run.ffmpeg.exec([...args,'-hash','md5','-f',format,'/out']);
      expect(refused.exitCode,format).toBe(1);expect(refused.diagnostics.at(-1)).toMatchObject({code:'unsupported-command',message:'Unsupported output option: -hash'});expect(run.opened).toEqual([]);
    }
  });
});
