import {describe,expect,it} from 'vitest';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {CafError,aacCookieParameters,cafCodecForTag,cafPacketsUntilError,cafChanPayload,cafCodecFlags,cafCodecTag,cafHeader,cafLpcmCodec,cafPacketTable,cafPacketsOrThrow,cafProbeScore,cafSamplesPerPacket,containerFormat,detectAudioContainer,muxCaf,openCafDemux,outputContainerFor} from '@edge-ffmpeg/containers';
import type {CafMuxStream} from '@edge-ffmpeg/containers';
import {cafOutputMetadata} from '../../packages/avformat/src/caf-input.js';
import {ascii,caf,chan,chunk,concat,data,desc,info,noise,pakt,u32,varlen} from '../helpers/caf-synth.js';

const handle=(bytes:Uint8Array,maxRead=Infinity):ReadHandle=>({size:BigInt(bytes.length),async readAt(offset,length){const at=Number(offset);return bytes.slice(at,at+Math.min(length,maxRead));}});
const open=(bytes:Uint8Array,options:{maxIndexEntries?:number;maxReadBytes?:number;signal?:AbortSignal}={})=>openCafDemux(handle(bytes),{maxReadBytes:options.maxReadBytes??4096,maxIndexEntries:options.maxIndexEntries??1024,...(options.signal?{signal:options.signal}:{})});
async function packets(bytes:Uint8Array,seek?:bigint){const demux=await open(bytes),out=[];for await(const packet of cafPacketsOrThrow(demux,seek))out.push(packet);return out;}

/** An independent reading of the chunk list: tag, declared size and payload, stopping at a size of -1. */
function naiveChunks(bytes:Uint8Array){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),out:{tag:string;size:bigint;payload:Uint8Array}[]=[];
  for(let at=8;at+12<=bytes.length;){
    const tag=String.fromCharCode(...bytes.subarray(at,at+4)),size=view.getBigInt64(at+4);
    const end=size<0n?bytes.length:at+12+Number(size);out.push({tag,size,payload:bytes.slice(at+12,end)});at=end;
  }
  return out;
}

describe('CAF tables restated from caf.c, isom.h, cafenc.c and isom.c',()=>{
  it('maps lpcm bits and flags like ff_mov_get_lpcm_codec_id and every tag like ff_codec_caf_tags',()=>{
    // (bits, float, little-endian) -> codec, written out by hand from ff_get_pcm_codec_id with the lpcm flag rewrite.
    const expected:[number,number,string|null][]=[[8,0,'pcm_s8'],[8,2,'pcm_s8'],[16,0,'pcm_s16be'],[16,2,'pcm_s16le'],[12,2,'pcm_s16le'],[20,0,'pcm_s24be'],[24,2,'pcm_s24le'],[32,0,'pcm_s32be'],[32,2,'pcm_s32le'],
      [32,1,'pcm_f32be'],[32,3,'pcm_f32le'],[64,1,'pcm_f64be'],[64,3,'pcm_f64le'],[64,0,'pcm_s64be'],[64,2,'pcm_s64le'],[16,1,null],[40,0,null],[0,0,null],[65,0,null],[-8,0,null]];
    for(const [bits,flags,codec] of expected)expect(cafLpcmCodec(bits,flags),`${bits}/${flags}`).toBe(codec);
    const tags:Record<string,string|undefined>={aac:'aac ',ac3:'ac-3',adpcm_ima_qt:'ima4',adpcm_ima_wav:'ms\x00\x11',adpcm_ms:'ms\x00\x02',alac:'alac',mp3:'.mp3',opus:'opus',pcm_alaw:'alaw',pcm_mulaw:'ulaw',pcm_s16le:'lpcm',pcm_f64be:'lpcm',pcm_u8:undefined,pcm_s64be:undefined,flac:'flac',qdm2:'QDM2'};
    for(const [codec,tag] of Object.entries(tags))expect(cafCodecTag(codec),codec).toBe(tag);
  });
  it('writes codec_flags, samples_per_packet and the chan tags like cafenc.c and ff_mov_write_chan',()=>{
    for(const [codec,flags] of [['pcm_f32be',1],['pcm_f64be',1],['pcm_s16le',2],['pcm_s24le',2],['pcm_s32le',2],['pcm_f32le',3],['pcm_f64le',3],['pcm_s16be',0],['pcm_s8',0],['alac',0],['pcm_alaw',0]] as const)expect(cafCodecFlags(codec),codec).toBe(flags);
    for(const [codec,channels,blockAlign,frameSize,rate,expected] of [['pcm_s24be',2,6,0,44100,1],['pcm_mulaw',1,1,0,8000,1],['adpcm_ima_qt',2,68,64,44100,64],['alac',2,0,4096,44100,4096],['mp3',1,0,1152,44100,1152],
      ['ac3',2,0,1536,48000,1536],['qdm2',2,0,0,44100,4096],['gsm_ms',1,65,320,8000,320],['adpcm_ima_wav',2,2048,0,44100,2041],['adpcm_ms',2,2048,0,44100,2036],['opus',2,0,960,48000,960],['opus',1,0,480,24000,960],['aac',2,0,1024,44100,0]] as const)
      expect(cafSamplesPerPacket(codec,channels,blockAlign,frameSize,rate),codec).toBe(expected);
    // isom.c mov_channel_layout, first match per mask; otherwise kCAFChannelLayoutTag_UseChannelBitmap with the mask.
    const tags:[bigint,number,number][]=[[0x4n,100<<16|1,0],[0x3n,101<<16|2,0],[0x7n,113<<16|3,0],[0x103n,131<<16|3,0],[0x33n,132<<16|4,0],[0x603n,132<<16|4,0],[0x107n,115<<16|4,0],[0x37n,117<<16|5,0],[0x607n,117<<16|5,0],
      [0x3fn,121<<16|6,0],[0x60fn,121<<16|6,0],[0x63fn,128<<16|8,0],[0x6cfn,126<<16|8,0],[0x6000003fn,130<<16|8,0],[0xbn,133<<16|3,0],[0x10bn,134<<16|4,0],[0x3bn,135<<16|4,0],[0x60bn,135<<16|4,0],[0xfn,136<<16|4,0],[0x10fn,137<<16|5,0],
      [0x13fn,0x10000,0x13f],[0xffn,0x10000,0xff],[0x1n,0x10000,1]];
    for(const [mask,tag,bitmap] of tags){const payload=cafChanPayload(mask),view=new DataView(payload.buffer);expect([view.getUint32(0),view.getUint32(4),view.getUint32(8)],mask.toString(16)).toEqual([tag>>>0,bitmap,0]);}
  });
  it('probes like read_probe on the zero-padded probe buffer',()=>{
    const good=caf(desc());
    expect(cafProbeScore(good)).toBe(100);
    expect(cafProbeScore(good.subarray(0,20))).toBe(100);
    expect(cafProbeScore(good.subarray(0,19))).toBe(0);
    for(const patch of [[0,0x43],[5,2],[11,0x44],[19,33]] as const){const bytes=good.slice();bytes[patch[0]]=patch[1];expect(cafProbeScore(bytes),String(patch)).toBe(0);}
  });
});

describe('CAF muxer bytes against an independent reading',()=>{
  it('lays out desc, chan, kuki, info and data like caf_write_header, and pakt like caf_write_trailer',()=>{
    const cookie=noise(36,7),stream:CafMuxStream={codec:'alac',channels:2,sampleRate:44100,blockAlign:0,frameSize:4096,layoutMask:3n,extradata:cookie,metadata:[['title','x'],['encoder','Lavf63.1.102']]};
    const header=cafHeader(stream,1000n),chunks=naiveChunks(header);
    expect(String.fromCharCode(...header.subarray(0,4))).toBe('caff');expect([header[4],header[5],header[6],header[7]]).toEqual([0,1,0,0]);
    expect(chunks.map(entry=>entry.tag)).toEqual(['desc','chan','kuki','info','data']);
    const d=new DataView(chunks[0]!.payload.buffer);
    expect([d.getFloat64(0),String.fromCharCode(...chunks[0]!.payload.subarray(8,12)),d.getUint32(12),d.getUint32(16),d.getUint32(20),d.getUint32(24),d.getUint32(28)]).toEqual([44100,'alac',0,0,4096,2,0]);
    expect(chunks[2]!.payload).toEqual(concat(Uint8Array.of(0,0,0,12),ascii('frmaalac'),cookie));
    expect(chunks[3]!.payload).toEqual(concat(u32(2),ascii('title\0x\0encoder\0Lavf63.1.102\0')));
    expect(chunks[4]!.size).toBe(1004n);expect(chunks[4]!.payload.length).toBe(4);
    // Remainder = packets * 4096 - total duration; the valid count excludes it; one size per packet.
    const sizes=[700,130,5000,20000,2**21],durations=[4096n,4096n,4096n,4096n,1000n],table=cafPacketTable(stream,sizes.map((size,i)=>({size,duration:durations[i]!})))!;
    const [p]=naiveChunks(concat(ascii('caff'),new Uint8Array(4),table)),view=new DataView(p!.payload.buffer);
    expect(p!.tag).toBe('pakt');
    expect([view.getBigInt64(0),view.getBigInt64(8),view.getUint32(16),view.getUint32(20)]).toEqual([5n,4n*4096n+1000n,0,4096-1000]);
    expect(p!.payload.subarray(24)).toEqual(concat(...sizes.map(varlen)));
  });
  it('writes no pakt for constant packets without priming or remainder, and one for the remainder of a short last block',()=>{
    const pcm:CafMuxStream={codec:'pcm_s16be',channels:2,sampleRate:8000,blockAlign:4,frameSize:1,layoutMask:null,metadata:[]};
    expect(cafPacketTable(pcm,[{size:4096,duration:1024n},{size:8,duration:2n}])).toBeNull();
    expect(naiveChunks(cafHeader(pcm,null)).map(entry=>[entry.tag,entry.size])).toEqual([['desc',32n],['data',-1n]]);
    const ima:CafMuxStream={codec:'adpcm_ima_qt',channels:1,sampleRate:8000,blockAlign:34,frameSize:64,layoutMask:4n,metadata:[],initialPadding:0};
    const table=new DataView(cafPacketTable(ima,[{size:34,duration:64n},{size:34,duration:20n}])!.buffer);
    expect([table.getBigInt64(4),table.getBigInt64(12),table.getBigInt64(20),table.getUint32(28),table.getUint32(32)]).toEqual([24n,0n,84n,0,44]);
    expect(()=>cafHeader({...pcm,codec:'aac'},0n)).toThrow(/muxing codec currently unsupported/);
    expect(()=>cafHeader({...pcm,codec:'pcm_u8'},0n)).toThrow(/unsupported codec/);
  });
  it('muxes packets through a write handle, refusing changed totals and table budgets, and aborts once',async()=>{
    const written:Uint8Array[]=[];let committed=0,aborted=0;
    const output:WriteHandle={async write(bytes:Uint8Array){written.push(bytes.slice());},async commit(){committed++;},async abort(){aborted++;}} as unknown as WriteHandle;
    const stream:CafMuxStream={codec:'alac',channels:1,sampleRate:8000,blockAlign:0,frameSize:4096,layoutMask:4n,extradata:new Uint8Array(36),metadata:[]};
    const source=async function*(){yield {data:noise(10,1),duration:4096n};yield {data:noise(5,2),duration:7n};};
    await muxCaf(output,stream,source(),{dataBytes:15n,maxWriteBytes:7,maxTableEntries:8});
    expect([committed,aborted]).toEqual([1,0]);expect(written.every(part=>part.length<=7)).toBe(true);
    const bytes=concat(...written),chunks=naiveChunks(bytes);
    expect(chunks.map(entry=>entry.tag)).toEqual(['desc','chan','kuki','data','pakt']);
    await expect(muxCaf(output,stream,source(),{dataBytes:16n,maxWriteBytes:64,maxTableEntries:8})).rejects.toThrow(/changed between passes/);
    await expect(muxCaf(output,stream,source(),{dataBytes:15n,maxWriteBytes:64,maxTableEntries:1})).rejects.toThrow(/packet table exceeds/);
    expect(aborted).toBe(2);
  });
});

describe('CAF demuxer against a naive read_packet model',()=>{
  it('reads constant PCM packets of 4096 bytes rounded down to whole frames, and seeks to exact frames',async()=>{
    for(const blockAlign of [1,2,3,6,8,4096]){
      const frames=3000,payload=noise(frames*blockAlign,blockAlign),file=caf(desc({bytesPerPacket:blockAlign,channels:blockAlign>1?blockAlign/(blockAlign%3?blockAlign%2?1:2:3):1,bits:8}),data(payload));
      const demux=await open(file);
      if(!demux.stream.codec)continue;
      const got=await packets(file),step=Math.floor(4096/blockAlign)*blockAlign;
      // Naive: slices of `step` bytes from the data start.
      const expected:{pts:bigint;size:number}[]=[];for(let at=0;at<payload.length;at+=step)expected.push({pts:BigInt(at/blockAlign),size:Math.min(step,payload.length-at)});
      expect(got.map(packet=>({pts:packet.pts,size:packet.data.length})),String(blockAlign)).toEqual(expected);
      expect(concat(...got.map(packet=>packet.data))).toEqual(payload);
      const seeked=await packets(file,1234n);
      expect(seeked[0]!.pts).toBe(1234n);expect(seeked[0]!.data).toEqual(payload.subarray(1234*blockAlign,1234*blockAlign+step));
      expect(await packets(file,100000n)).toEqual([]);
    }
  });
  it('indexes variable packet tables with priming and remainder like read_pakt_chunk and times packets like read_packet',async()=>{
    const sizes=[10,300,5000,1,70],frames=1024,priming=2112,remainder=500,payload=noise(sizes.reduce((a,b)=>a+b,0),3);
    const valid=sizes.length*frames-priming-remainder;
    const file=caf(desc({tag:'aac ',bytesPerPacket:0,framesPerPacket:frames,channels:2,bits:0,rate:44100}),chunk('kuki',concat(u32(0),Uint8Array.of(3,3,0,0,0),Uint8Array.of(4,17,0x40,0x15,0,0,0,0,0,0,0,0,0,0,0),Uint8Array.of(5,2,0x12,0x10))),pakt(sizes.length,valid,priming,remainder,sizes),data(payload));
    const demux=await open(file),stream=demux.stream;
    expect([stream.codec,stream.sampleRate,stream.channels,stream.initialPadding,stream.remainder,stream.nbFrames,stream.duration,stream.indexEntries]).toEqual(['aac',44100,2,priming,remainder,BigInt(sizes.length*frames),BigInt(valid),sizes.length]);
    expect(stream.extradata).toEqual(Uint8Array.of(0x12,0x10));
    expect(stream.bitRate).toBe(44100n*8n*(BigInt(payload.length)/BigInt(valid)));
    const got=await packets(file);
    // Naive: packet n starts at -priming + n*frames; the last lasts up to the valid end; side data on the first and last.
    let offset=0;
    const expected=sizes.map((size,n)=>{const entry={pts:BigInt(-priming+n*frames),duration:BigInt(n===sizes.length-1?valid+priming-n*frames:frames),data:payload.slice(offset,offset+size),skipSamples:n===0?{start:priming,end:0}:n===sizes.length-1?{start:0,end:remainder}:null,index:n};offset+=size;return entry;});
    expect(got).toEqual(expected);
    const seeked=await packets(file,BigInt(frames-1000));
    expect(seeked.map(packet=>packet.index)).toEqual([2,3,4]);
  });
  it('reads chan layouts, kuki cookies and info dictionaries like ff_mov_read_chan, read_kuki_chunk and av_dict_set',async()=>{
    const stereo=desc({bytesPerPacket:4,channels:2}),body=data(noise(40,1));
    const layout=async(...chunks:Uint8Array[])=>(await open(caf(stereo,...chunks,body))).stream.layout;
    expect(await layout()).toEqual({kind:'unspec'});
    expect(await layout(chan(101<<16|2))).toEqual({kind:'native',mask:3n});
    expect(await layout(chan(103<<16|2))).toEqual({kind:'native',mask:(1n<<29n)|(1n<<30n)});
    expect(await layout(chan(0x10000,3))).toEqual({kind:'native',mask:3n});
    expect(await layout(chan(0x10000,7))).toEqual({kind:'unspec'});
    expect(await layout(chan(0,0,[1,2]))).toEqual({kind:'native',mask:3n});
    expect((await layout(chan(0,0,[2,1]))).kind).toBe('custom');
    expect(await layout(chan(100<<16|1))).toEqual({kind:'unspec'});
    expect(await layout(chan(147<<16))).toEqual({kind:'unspec'});
    // New-style (24-byte) and old-style (frmaalac + 36) ALAC cookies give the same 36-byte extradata.
    const config=noise(24,5),alac=desc({tag:'alac',bytesPerPacket:0,framesPerPacket:4096,channels:2,bits:0}),table=pakt(1,100,0,3996,[40]);
    const fresh=(await open(caf(alac,chunk('kuki',config),table,body))).stream.extradata!,old=(await open(caf(alac,chunk('kuki',concat(Uint8Array.of(0,0,0,12),ascii('frmaalac'),Uint8Array.of(0,0,0,36),ascii('alac'),new Uint8Array(4),config)),table,body))).stream.extradata!;
    expect(fresh).toEqual(concat(Uint8Array.of(0,0,0,36),ascii('alac'),new Uint8Array(4),config.subarray(0,12),config.subarray(12)));
    expect(old).toEqual(fresh);
    // av_dict_set replaces a case-insensitive match by moving the last entry into its slot and appending the new one; empty keys are skipped.
    const demux=await open(caf(stereo,info([['a','1'],['B','2'],['c','3'],['b','4'],['','5'],['k'.repeat(40),'v'.repeat(1100)]]),body));
    expect(demux.metadata).toEqual([['a','1'],['c','3'],['b','4'],['k'.repeat(31),'v'.repeat(1023)]]);
    expect(cafOutputMetadata([['creation_time','x'],['title','t'],['ENCODER','old'],['artist','a']],false,false)).toEqual([['artist','a'],['title','t'],['encoder','Lavf63.1.102']]);
    expect(cafOutputMetadata([['title','t'],['encoder','old']],false,true)).toEqual([['title','t']]);
    expect(cafOutputMetadata([['title','t']],true,false)).toEqual([['encoder','Lavf63.1.102']]);
  });
  it('fails with invalid data, refusals and budgets exactly where read_header does, and honours cancellation',async()=>{
    const stereo=desc({bytesPerPacket:4,channels:2}),body=data(noise(40,1)),alac=desc({tag:'alac',bytesPerPacket:0,framesPerPacket:4096,channels:2,bits:0});
    const code=async(bytes:Uint8Array,options={})=>{try{await open(bytes,options);return 'ok';}catch(error){return error instanceof CafError?`${error.code}:${error.message}`:String(error);}};
    expect(await code(caf(body))).toBe('invalid-data:desc chunk not present');
    expect(await code(caf(stereo))).toBe('invalid-data:Invalid data found when processing input');
    expect(await code(caf(alac,body))).toMatch(/^invalid-data:Missing packet table/);
    expect(await code(caf(alac,chunk('kuki',new Uint8Array(23)),pakt(1,1,0,0,[40]),body))).toBe('invalid-data:invalid ALAC magic cookie');
    expect(await code(caf(alac,pakt(2,1,0,0,[40]),body))).toBe('invalid-data:error reading packet table');
    expect(await code(caf(desc({tag:'ima4',bytesPerPacket:34,framesPerPacket:64}),pakt(0,1,0,65,[]),body))).toBe('invalid-data:Invalid data found when processing input');
    expect(await code(caf(stereo,chan(0,0,[1]),body))).toBe('invalid-data:got 1 channel descriptions when at least 2 were needed');
    expect(await code(caf(stereo,data(noise(8,1),100)))).toMatch(/^unsupported:CAF data chunk extends past/);
    expect(await code(caf(stereo,chunk('free',new Uint8Array(1),-1n),body))).toBe('invalid-data:Invalid data found when processing input');
    expect(await code(caf(stereo,body,chunk('free',new Uint8Array(1),-1n)))).toBe('ok');
    expect(await code(caf(desc({rate:0}),body))).toMatch(/^unsupported:CAF input without a positive sample rate/);
    expect(await code(caf(alac,pakt(3,1,0,0,[1,1,1]),body),{maxIndexEntries:2})).toMatch(/^resource-limit:/);
    const controller=new AbortController();controller.abort(new Error('stop'));
    expect(await code(caf(stereo,body),{signal:controller.signal})).toBe('Error: stop');
    // Reads are chunked to the read budget.
    const demux=await openCafDemux(handle(caf(stereo,data(noise(4000,2))),3),{maxReadBytes:3,maxIndexEntries:4});
    expect((await (async()=>{let n=0;for await(const packet of cafPacketsOrThrow(demux))n+=packet.data.length;return n;})())).toBe(4000);
  });
});

describe('CAF in the container registry',()=>{
  it('registers caf for probing, the .caf extension and the PCM muxer refusals',async()=>{
    const format=containerFormat('caf')!;
    expect(format.demux?.probe?.precedence).toBe(35);expect(outputContainerFor('/x.CAF')?.name).toBe('caf');
    const file=caf(desc({bytesPerPacket:2}),data(noise(20,1)));
    expect(await detectAudioContainer(handle(file),64)).toBe('caf');
    expect(format.mux!.supports('pcm_s24le')).toBe(true);expect(format.mux!.supports('pcm_u8')).toBe(false);
    expect((format.mux!.refuse!('pcm_u8') as unknown as {exitCode:number}).exitCode).toBe(183);
    expect((format.mux!.refuse!('adpcm_ms') as unknown as {exitCode:number}).exitCode).toBe(1);
    expect(format.mux!.defaultCodec).toBe('pcm_s16be');
  });
});

describe('CAF review regressions restated from utils.c, mpeg4audio.c and fftools',()=>{
  it('maps format IDs like ff_codec_get_id: exact first, then the first ASCII-uppercased match',()=>{
    // Written out by hand from ff_codec_caf_tags: exact tags, tags differing only in ASCII case, and no match.
    const expected:Record<string,string|null>={'ulaw':'pcm_mulaw','ULAW':'pcm_mulaw','uLaW':'pcm_mulaw','ALAC':'alac','AAC ':'aac','AACL':'aac','aacL':'aac','IMA4':'adpcm_ima_qt','MAC3':'mace3','mac3':'mace3',
      'qclp':'qcelp','QCLP':'qcelp','qdm2':'qdm2','LPCM':'pcm_s8','MS\x00\x02':'adpcm_ms','xxxx':null,'ulaq':null,'\xe1lac':null};
    for(const [tag,codec] of Object.entries(expected))expect(cafCodecForTag(tag),JSON.stringify(tag)).toBe(codec);
  });
  it('reads the 0x2b7 sync extension bit by bit like ff_mpeg4audio_get_config_gb and reports the decoder rate',()=>{
    // [AudioSpecificConfig, time-base rate, decoder sample_rate, cfg.sbr == 1]; bits decoded by hand (LC 44100 stereo = 12 10).
    const cases:[string,number,number,boolean][]=[['1210',44100,44100,false],['121056e588',88200,88200,true],['121056e598',48000,88200,true],['121056e5b8',22050,44100,true],
      ['121056e5a0',44100,44100,false],['121056e500',44100,44100,false],['12102b72c400',88200,88200,true],['1190',48000,48000,false],['119056e5a0',44100,48000,true],['1210000056e588',88200,88200,true],['1210000000',44100,44100,false]];
    for(const [asc,rate,decoded,sbr] of cases){
      const bytes=Uint8Array.from(asc.match(/../g)!.map(byte=>parseInt(byte,16)));
      expect(aacCookieParameters(bytes),asc).toEqual({channels:2,sampleRate:rate,decodedSampleRate:decoded,sbr});
    }
    expect(()=>aacCookieParameters(Uint8Array.of(0x12,0x08,0x56,0xe5,0x88))).toThrow(/Mono HE-AAC/);
    expect(()=>aacCookieParameters(Uint8Array.of(0x2a,0x10))).toThrow(/explicit SBR/);
  });
  it('ends the packets at a read_packet error and reports it once after the last good packet',async()=>{
    const alac=desc({tag:'alac',bytesPerPacket:0,framesPerPacket:4096,channels:2,bits:0}),cookie=chunk('kuki',new Uint8Array(24));
    const demux=await open(caf(alac,cookie,pakt(2,8192,0,0,[30,40]),data(noise(170,4))));
    const seen:string[]=[];
    for await(const packet of cafPacketsUntilError(demux,message=>seen.push(`error ${message}`)))seen.push(`packet ${packet.data.length}`);
    expect(seen).toEqual(['packet 30','packet 40','error Invalid data found when processing input']);
    const clean:string[]=[];
    for await(const packet of cafPacketsUntilError(await open(caf(alac,cookie,pakt(2,8192,0,0,[30,40]),data(noise(70,4)))),message=>clean.push(message)))clean.push(String(packet.data.length));
    expect(clean).toEqual(['30','40']);
  });
});
