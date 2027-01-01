import {describe,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend} from '@edge-ffmpeg/avformat';
import {OggMuxer,OggDict,demuxOgg,oggCrc,oggProbeScore,parseOggMuxerOptions,splitXiphHeaders,vorbisMetadataConv,xiphLacing,createVorbisParser,vorbisPacketDuration,containerFormat} from '@edge-ffmpeg/containers';
import {flacFrameHeader,oggCopyClock,oggDemuxClock} from '../../packages/avformat/src/ogg-input-timing.js';
import {oggGlobalMetadata,oggOutputFormat,preflightOggOutput} from '../../packages/avformat/src/ogg-output.js';
import {concat,naiveOggCrc,readPackets,readPages,repage,writePage} from '../helpers/ogg-pages.js';
import type {NaivePacket} from '../helpers/ogg-pages.js';

// Unit evidence for the Ogg demuxer/muxer port: independent restatements (bitwise CRC, page reassembly, the Opus
// granule/pre-skip/end-trimming rules, oggenc.c's page filling and page_duration flush, the FLAC frame header check,
// xiph lacing), the recorded Native listings of the committed fixtures, option parsing, metadata order, refusals,
// budgets and cancellation.
function random(seed:number){let x=seed>>>0||1;return ()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)/4294967296;};}
const fixture=(name:string)=>new Uint8Array(readFileSync(`tests/fixtures/ogg/${name}`));
const text=(value:string)=>Uint8Array.from(value,character=>character.charCodeAt(0));

/** A synthetic Opus stream: OpusHead, OpusTags and data packets with random TOC bytes and sizes. */
function opusStream(rand:()=>number,count:number,options:{preSkip:number;trim:number}):{packets:NaivePacket[];durations:number[]}{
  const head=new Uint8Array(19);head.set(text('OpusHead'));head[8]=1;head[9]=1;head[10]=options.preSkip&255;head[11]=options.preSkip>>8;head.set([0x80,0xbb,0,0],12);
  const tags=concat([text('OpusTags'),Uint8Array.from([6,0,0,0]),text('vendor'),Uint8Array.from([1,0,0,0,7,0,0,0]),text('TITLE=x')]);
  const packets:NaivePacket[]=[{serial:9,data:head,granule:0n,bos:true,eos:false},{serial:9,data:tags,granule:0n,bos:false,eos:false}],durations:number[]=[];
  let granule=BigInt(options.preSkip);
  for(let i=0;i<count;i++){
    const config=[0,1,3,12,14,16,17,19,31][Math.floor(rand()*9)]!,code=Math.floor(rand()*3);
    const size=1+Math.floor(rand()*(rand()<0.1?1400:300)),data=new Uint8Array(size);for(let j=0;j<size;j++)data[j]=Math.floor(rand()*256);
    data[0]=(config<<3)|code;
    const frame=config<12?Math.max(480,960*(config&3)):config<16?480<<(config&1):120<<(config&3);
    const duration=frame*(code?2:1);durations.push(duration);granule+=BigInt(duration);
    packets.push({serial:9,data,granule:i===count-1?granule-BigInt(options.trim):granule,bos:false,eos:i===count-1});
  }
  return {packets,durations};
}

describe('Ogg pages and packets',()=>{
  it('computes the page CRC like a bitwise restatement and finds the Native CRC of every fixture page',()=>{
    const rand=random(3);
    for(let n=0;n<200;n++){const bytes=new Uint8Array(Math.floor(rand()*700));for(let i=0;i<bytes.length;i++)bytes[i]=Math.floor(rand()*256);expect(oggCrc(bytes)).toBe(naiveOggCrc(bytes));}
    for(const name of ['flac-short.ogg','vorbis-short.oga','opus-short.opus'])for(const page of readPages(fixture(name)))expect(page.crcValid,name).toBe(true);
    expect(xiphLacing(0)).toEqual([0]);expect(xiphLacing(255)).toEqual([255,0]);expect(xiphLacing(600)).toEqual([255,255,90]);
  });
  it('probes "OggS" plus a version byte up to 7, as ogg_probe does',()=>{
    expect(oggProbeScore(text('OggS\0\x07'))).toBe(100);
    expect(oggProbeScore(text('OggS\0\x08'))).toBe(0);
    expect(oggProbeScore(text('OggS\x01\x00'))).toBe(0);
    expect(oggProbeScore(text('OggS\0'))).toBe(0);
  });
  it('demuxes re-paged synthetic Opus streams into the packets, pts, durations and trimming a naive reading gives',()=>{
    const rand=random(11);
    for(let n=0;n<120;n++){
      const preSkip=Math.floor(rand()*1000),{packets,durations}=opusStream(rand,1+Math.floor(rand()*60),{preSkip,trim:0});
      const last=durations.at(-1)!,trim=rand()<0.5?Math.floor(rand()*last):0;
      const trimmed=packets.map((packet,i)=>i===packets.length-1?{...packet,granule:packet.granule-BigInt(trim)}:packet);
      const bytes=concat(repage(trimmed,{serial:9,headers:2,maxSegments:1+Math.floor(rand()*254),...(rand()<0.5?{flushEvery:1+Math.floor(rand()*8)}:{})}));
      const file=demuxOgg(bytes),stream=file.streams[0]!;
      expect(stream.codec).toBe('opus');expect(stream.initialPadding).toBe(preSkip);expect(stream.metadata).toEqual([{key:'TITLE',value:'x'}]);
      const naive=readPackets(bytes).slice(2);
      expect(file.packets.map(packet=>[...packet.data])).toEqual(naive.map(packet=>[...packet.data]));
      const clock=oggDemuxClock(file.packets,{codec:'opus',timeBase:stream.timeBase,decoderSampleRate:48000},stream.startTime);
      // opus_packet measures the first page only when it is not the EOS page; otherwise the first pts is -pre_skip,
      // which also shifts the end trimming (cur_dts - granule + pre_skip).
      let completed=0,eosFirst=false;
      for(const page of readPages(bytes)){completed+=page.segments.filter(segment=>segment<255).length;if(completed>=3){eosFirst=(page.flags&4)!==0;break;}}
      const startPts=eosFirst?-BigInt(preSkip):0n,skip=startPts+BigInt(trim);
      let pts=startPts;
      clock.packets.forEach((packet,i)=>{
        const lastOne=i===durations.length-1,duration=BigInt(durations[i]!),clamped=skip>duration?duration:skip;
        const expected=lastOne&&clamped>0n?(clamped<duration?duration-clamped:1n):duration;
        expect(packet.pts,`${n}:${i}`).toBe(pts);expect(packet.duration,`${n}:${i}`).toBe(expected);
        const skips=packet.sideData.filter(side=>side.type==='skip-samples').map(side=>[...side.data]);
        const want:number[][]=[];
        const end=lastOne&&clamped>0n?Number(clamped):0,start=i===0?preSkip:0;
        if(start||end)want.push([start&255,start>>8,0,0,end&255,end>>8,0,0,0,0]);
        expect(skips,`${n}:${i}`).toEqual(want);
        pts+=BigInt(durations[i]!);
      });
      // st->start_time is the measured first-page pts before the pre-skip is subtracted.
      expect(clock.startTime).toBe(eosFirst?0n:BigInt(preSkip));
    }
  });
  it('round-trips synthetic Opus packets through the muxer and demuxer and matches a naive oggenc page restatement',()=>{
    const rand=random(29);
    for(let n=0;n<150;n++){
      const preSkip=Math.floor(rand()*400),{packets,durations}=opusStream(rand,1+Math.floor(rand()*150),{preSkip,trim:0});
      const pageDuration=[0n,1000000n,20000n,250000n,BigInt(Math.floor(rand()*3000000))][Math.floor(rand()*5)]!;
      const muxer=new OggMuxer({codec:'opus',extradata:packets[0]!.data,sampleRate:48000,initialPadding:preSkip,metadata:[{key:'title',value:'T'}]},{bitexact:true,globalMetadata:[],serialOffset:n,pageDuration});
      const parts=[...muxer.header()];let pts=0n;
      const data=packets.slice(2).map((packet,i)=>{const row={data:packet.data,pts,duration:BigInt(durations[i]!)};pts+=BigInt(durations[i]!);return row;});
      for(const row of data)parts.push(...muxer.packet(row));
      parts.push(...muxer.trailer());
      const bytes=concat(parts);
      expect([...bytes],`${n}`).toEqual([...naiveMux(packets[0]!.data,muxer.headers[1]!,data.map(row=>({...row,granule:row.pts+row.duration+BigInt(preSkip)})),n,pageDuration,48000n)]);
      const file=demuxOgg(bytes);
      expect(file.packets.map(packet=>[...packet.data])).toEqual(data.map(row=>[...row.data]));
      expect(file.streams[0]!.metadata).toEqual([{key:'title',value:'T'}]);
      const clock=oggDemuxClock(file.packets,{codec:'opus',timeBase:{num:1n,den:48000n},decoderSampleRate:48000},file.streams[0]!.startTime);
      const single=readPages(bytes).filter(page=>page.granule!==0n).length===1;
      expect(clock.packets.map(packet=>packet.pts)).toEqual(data.map(row=>row.pts-(single?BigInt(preSkip):0n)));
    }
  });
});

/**
 * Prose restatement of oggenc.c for one stream: the first header alone on a BOS page, the other headers on the next
 * page(s); data packets laced into pages closed at 255 segments, before a packet that would not fit 65025 bytes, or
 * when a packet ends at least page_duration after the previous page's granule time; the last page flagged EOS.
 */
function naiveMux(first:Uint8Array,second:Uint8Array,packets:readonly {data:Uint8Array;pts:bigint;granule:bigint}[],serial:number,pageDuration:bigint,den:bigint):Uint8Array{
  const us=(granule:bigint)=>{const a=granule*1000000n;return a>=0n?(a+den/2n)/den:-((-a+den/2n)/den);};
  interface P {segments:number[];data:number[];granule:bigint;flags:number}
  const pages:P[]=[];let page:P={segments:[],data:[],granule:-1n,flags:0},start=0n;
  const close=()=>{pages.push(page);start=page.granule;page={segments:[],data:[],granule:-1n,flags:0};};
  const lace=(data:Uint8Array,granule:bigint,header:boolean)=>{
    if(!header&&page.data.length&&65025-page.data.length<data.length)close();
    const laces:number[]=[];for(let left=data.length;;left-=255){laces.push(Math.min(255,left));if(left<255)break;}
    let at=0;
    laces.forEach((size,i)=>{
      if(i&&!page.segments.length)page.flags|=1;
      page.segments.push(size);page.data.push(...data.subarray(at,at+size));at+=size;
      if(i===laces.length-1)page.granule=granule;
      if(page.segments.length===255)close();
      else if(i===laces.length-1&&!header&&pageDuration>0n&&us(page.granule)-us(start)>=pageDuration)close();
    });
  };
  lace(first,0n,true);page.flags|=2;close();
  lace(second,0n,true);close();
  let firstData=true;
  for(const packet of packets){if(firstData){start=packet.pts;firstData=false;}lace(packet.data,packet.granule,false);}
  if(page.segments.length)close();
  return concat(pages.map((entry,index)=>{
    const out=new Uint8Array(27+entry.segments.length+entry.data.length),view=new DataView(out.buffer);
    out.set([0x4f,0x67,0x67,0x53,0,entry.flags|(index===pages.length-1&&index>1?4:0)]);view.setBigUint64(6,BigInt.asUintN(64,entry.granule),true);view.setUint32(14,serial,true);view.setUint32(18,index,true);
    out[26]=entry.segments.length;out.set(entry.segments,27);out.set(entry.data,27+entry.segments.length);view.setUint32(22,naiveOggCrc(out),true);return out;
  }));
}

describe('codec details',()=>{
  /** A FLAC frame header with its CRC-8, restated from the FLAC format description. */
  function flacHeader(fields:{blockCode:number;rateCode:number;channels:number;bpsCode:number;number:number;extra:number[];subframe:number}):Uint8Array{
    const utf8=(value:number)=>value<0x80?[value]:value<0x800?[0xc0|(value>>6),0x80|(value&63)]:[0xe0|(value>>12),0x80|((value>>6)&63),0x80|(value&63)];
    const bytes=[0xff,0xf8,(fields.blockCode<<4)|fields.rateCode,(fields.channels<<4)|(fields.bpsCode<<1),...utf8(fields.number),...fields.extra];
    let crc=0;for(const byte of bytes){crc^=byte;for(let bit=0;bit<8;bit++)crc=crc&0x80?((crc<<1)^7)&255:(crc<<1)&255;}
    return Uint8Array.from([...bytes,crc,fields.subframe]);
  }
  it('accepts FLAC frame headers as frame_header_is_valid does and derives the block size and rate',()=>{
    const rand=random(41),sizes=[0,192,576,1152,2304,4608,0,0,256,512,1024,2048,4096,8192,16384,32768],rates=[0,88200,176400,192000,8000,16000,22050,24000,32000,44100,48000,96000];
    for(let n=0;n<2000;n++){
      const blockCode=1+Math.floor(rand()*15),rateCode=Math.floor(rand()*15),channels=Math.floor(rand()*11),bpsCode=[0,1,2,4,5,6,7][Math.floor(rand()*7)]!;
      const extra:number[]=[];let blocksize=sizes[blockCode]!,samplerate=rates[rateCode]??0;
      if(blockCode===6){const v=Math.floor(rand()*256);extra.push(v);blocksize=v+1;}
      if(blockCode===7){const v=Math.floor(rand()*65536);extra.push(v>>8,v&255);blocksize=v+1;}
      if(rateCode===12){const v=Math.floor(rand()*256);extra.push(v);samplerate=v*1000;}
      if(rateCode===13){const v=Math.floor(rand()*65536);extra.push(v>>8,v&255);samplerate=v;}
      if(rateCode===14){const v=Math.floor(rand()*65536);extra.push(v>>8,v&255);samplerate=v*10;}
      const subframe=[0,2,16,18,24,26,64,66,128][Math.floor(rand()*9)]!,valid=![26,128].includes(subframe);
      const header=flacHeader({blockCode,rateCode,channels,bpsCode,number:Math.floor(rand()*65536),extra,subframe});
      expect(flacFrameHeader(header),`${n}`).toEqual(valid?{blocksize,samplerate}:null);
      const broken=header.slice();broken[3]!^=1;expect(flacFrameHeader(broken)).toBeNull();
    }
    expect(flacFrameHeader(flacHeader({blockCode:0,rateCode:9,channels:1,bpsCode:4,number:0,extra:[],subframe:0}))).toBeNull();
    expect(flacFrameHeader(flacHeader({blockCode:12,rateCode:15,channels:1,bpsCode:4,number:0,extra:[],subframe:0}))).toBeNull();
  });
  it('splits xiph extradata and reads the Vorbis mode block sizes of the Native fixture',()=>{
    const file=demuxOgg(fixture('vorbis-short.oga')),extradata=file.streams[0]!.extradata!;
    const headers=splitXiphHeaders(extradata,30)!;
    expect(headers.map(header=>header[0])).toEqual([1,3,5]);
    expect(headers[0].length).toBe(30);
    // The comment header keeps only the vendor string (the demuxer drops the comments from the extradata).
    const vendor=new DataView(headers[1].buffer,headers[1].byteOffset).getUint32(7,true);expect(headers[1].length).toBe(7+4+vendor+4+1);
    const parser=createVorbisParser(extradata)!;
    expect(parser.blocksize).toEqual([1<<(headers[0][28]!&15),1<<(headers[0][28]!>>4)]);
    expect(vorbisPacketDuration(parser,0,{value:0})).toBeGreaterThan(0);
    const flags={value:0};expect(vorbisPacketDuration(parser,3,flags)).toBe(0);expect(flags.value).toBe(2);
    expect(splitXiphHeaders(Uint8Array.from([2,200,1]),30)).toBeNull();
  });
  it('merges and converts Vorbis comment metadata in av_dict order',()=>{
    const dict=new OggDict();dict.set('Title','a');dict.set('TITLE','b');dict.set('artist','c');
    expect(dict.entries).toEqual([{key:'TITLE',value:'b'},{key:'artist',value:'c'}]);
    expect(vorbisMetadataConv(Object.assign(new OggDict(),{entries:[{key:'album_artist',value:'x'},{key:'track',value:'1'},{key:'TRACKNUMBER',value:'1'},{key:'comment',value:'c'}]}),'mux').entries)
      .toEqual([{key:'ALBUMARTIST',value:'x'},{key:'TRACKNUMBER',value:'1'},{key:'DESCRIPTION',value:'c'}]);
    expect(oggGlobalMetadata([{key:'encoder',value:'Lavf62'},{key:'title',value:'t'},{key:'creation_time',value:'x'},{key:'encoder-extra',value:'y'}],{bitexact:false,recordingTime:true}))
      .toEqual([{key:'encoder',value:'Lavf63.1.102'},{key:'title',value:'t'}]);
    expect(oggGlobalMetadata([{key:'encoder',value:'Lavf62'},{key:'duration',value:'1'}],{bitexact:true,recordingTime:true})).toEqual([]);
  });
});

describe('options and routing',()=>{
  it('detects the ogg, oga and opus muxers by -f or extension and parses their AVOptions',()=>{
    const out=(url:string,options:{name:string;value:string|null}[]=[])=>({outputs:[{url,options}]});
    expect(oggOutputFormat(out('/a.OGG'))).toBe('ogg');expect(oggOutputFormat(out('/a.oga'))).toBe('oga');expect(oggOutputFormat(out('/a.opus'))).toBe('opus');
    expect(oggOutputFormat(out('/a.wav',[{name:'-f',value:'ogg'}]))).toBe('ogg');expect(oggOutputFormat(out('/a.ogg',[{name:'-f',value:'wav'}]))).toBeNull();
    expect(preflightOggOutput(out('/a.ogg'))).toMatchObject({muxer:'ogg',nonstrict:true,serialOffset:0,pageDuration:1000000n});
    expect(preflightOggOutput(out('/a.opus',[{name:'-page_duration',value:'0'},{name:'-serial_offset',value:'5'}]))).toMatchObject({muxer:'opus',nonstrict:false,serialOffset:5,pageDuration:0n});
    expect(()=>preflightOggOutput(out('/a.ogv'))).toThrow(/ogv muxer/);expect(()=>preflightOggOutput(out('/a.spx'))).toThrow(/spx muxer/);
    expect(()=>preflightOggOutput(out('pipe:1',[{name:'-f',value:'ogg'}]))).toThrow(/absolute virtual file path/);
    expect(()=>parseOggMuxerOptions([{name:'-serial_offset',value:'2147483648'}])).toThrow(expect.objectContaining({exitCode:222}));
    expect(()=>parseOggMuxerOptions([{name:'-page_duration',value:'-1'}])).toThrow(/out of range/);
    expect(()=>parseOggMuxerOptions([{name:'-page_duration',value:'1.5'}])).toThrow(/Unsupported value/);
    expect(parseOggMuxerOptions([{name:'-serial_offset',value:'1'},{name:'-serial_offset',value:'2'}]).serialOffset).toBe(2);
    expect(containerFormat('ogg')?.mux?.encoder?.codec).toBe('flac');expect(containerFormat('oga')?.mux?.extensions).toEqual(['.oga']);
  });
  it('refuses Ogg FLAC copy time options and keeps the muxer in a failed state after a header error',()=>{
    expect(()=>new OggMuxer({codec:'vorbis',extradata:Uint8Array.from([9,9,9]),sampleRate:44100,initialPadding:0,metadata:[]},{bitexact:true,globalMetadata:[]})).toThrow(/Extradata corrupted/);
    expect(()=>new OggMuxer({codec:'opus',extradata:new Uint8Array(0),sampleRate:48000,initialPadding:0,metadata:[]},{bitexact:true,globalMetadata:[]})).toThrow(/No extradata present/);
    expect(()=>new OggMuxer({codec:'flac',extradata:new Uint8Array(20),sampleRate:44100,initialPadding:0,metadata:[]},{bitexact:true,globalMetadata:[]})).toThrow(/FLAC headers/);
    const random=new OggMuxer({codec:'opus',extradata:fixture('opus-short.opus').subarray(28,47),sampleRate:48000,initialPadding:0,metadata:[]},{bitexact:false,globalMetadata:[],randomSeed:()=>0xdeadbeef});
    expect(random.serial).toBe(0xdeadbeef);
  });
  it('applies the 10 s discontinuity correction of AVFMT_TS_DISCONT inputs and the strict DTS repair',()=>{
    const packet=(pts:bigint)=>({data:new Uint8Array(1),pts,dts:pts,duration:10n,flags:1,pos:0n,sideData:[]});
    const tb={num:1n,den:1000n};
    const out=oggCopyClock([packet(0n),packet(10n),packet(20000n),packet(20010n)],tb,{startUs:0n,outputTimeBase:tb,sampleRate:1000,strict:false});
    expect(out.map(row=>row.dts)).toEqual([0n,10n,10n,20n]);
    const late=oggCopyClock([packet(15000n),packet(15010n)],tb,{startUs:0n,outputTimeBase:tb,sampleRate:1000,strict:false});
    expect(late.map(row=>row.dts)).toEqual([0n,10n]);
    const strict=oggCopyClock([packet(0n),packet(0n),packet(5n)],tb,{startUs:0n,outputTimeBase:tb,sampleRate:1000,strict:true});
    expect(strict.map(row=>row.dts)).toEqual([0n,1n,5n]);
    const nonstrict=oggCopyClock([packet(0n),packet(0n)],tb,{startUs:0n,outputTimeBase:tb,sampleRate:1000,strict:false});
    expect(nonstrict.map(row=>row.dts)).toEqual([0n,0n]);
  });
});

function memory(files:Record<string,Uint8Array>){
  const written=new Map<string,Uint8Array>();let opens=0;
  const filesystem:VirtualFileSystem={
    async openRead(path){const bytes=files[path];if(!bytes)throw new Error('missing '+path);return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,777));}};},
    async openWrite(path){opens++;const parts:Uint8Array[]=[];const handle:WriteHandle={async write(chunk){parts.push(chunk.slice());},async commit(){written.set(path,concat(parts));},async abort(){}};return handle;},
  };
  return {filesystem,written,opens:()=>opens};
}
const budget={maxResidentBytes:16*1024*1024,maxBufferBytes:65536,maxPendingPackets:64,maxCpuTimeMs:60000};

describe('backend routes over the committed Native fixtures',()=>{
  it('reproduces the recorded Native framemd5 listings and copies each file back byte for byte',async()=>{
    for(const name of ['flac-short.ogg','vorbis-short.oga','opus-short.opus']){
      const io=memory({['/'+name]:fixture(name)});
      const listing=await new FFmpeg({filesystem:io.filesystem,backend:createMediaBackend(),budget}).exec(['-i','/'+name,'-c','copy','-f','framemd5','/out.md5']);
      expect(listing.exitCode,JSON.stringify(listing.diagnostics)).toBe(0);
      expect(new TextDecoder().decode(io.written.get('/out.md5'))).toBe(readFileSync(`tests/fixtures/ogg/${name}.framemd5`,'utf8'));
      const extension=name.slice(name.lastIndexOf('.'));
      const copy=await new FFmpeg({filesystem:io.filesystem,backend:createMediaBackend(),budget}).exec(['-i','/'+name,'-c','copy','-fflags','+bitexact','/copy'+extension]);
      expect(copy.exitCode).toBe(0);
      // Native copies FLAC and Opus back unchanged; the Vorbis end page gets pts + the wrapped unsigned duration.
      const digest=createHash('sha256').update(io.written.get('/copy'+extension)!).digest('hex');
      expect(digest,name).toBe({'flac-short.ogg':'306b3fce335d2fbddb840866df0bfc1427fe7955b9707ca4873fae7c1f9f02ef','vorbis-short.oga':'f9c23dc0e193a18241a50b7e2929b211b9536576bc66fcd3d089ce2d8b245813','opus-short.opus':'1f897a441c57b975162e70f2d2250ba2504bdf3ea91859f5aeb1ae745ac403c8'}[name]);
    }
  });
  it('prints ffprobe packet rows with the skip-samples and metadata side data',async()=>{
    const io=memory({'/v.oga':fixture('vorbis-short.oga')});
    const result=await new FFprobe({filesystem:io.filesystem}).exec(['-v','error','-show_packets','-of','json=c=1','/v.oga']);
    const text=new TextDecoder().decode(result.stdout);
    expect(result.exitCode).toBe(0);
    expect(text).toContain('"tags": { "encoder": "Lavc vorbis" }');
    expect(text).toContain('"side_data_type": "Skip Samples", "skip_samples": 0, "discard_padding": 1856');
    expect(text).toContain('"duration": 4294966464');
  });
  it('refuses before any output: budgets, cancellation, chained streams, filtered Opus and Vorbis decoding and unknown codecs',async()=>{
    const flac=fixture('flac-short.ogg'),chained=concat([flac,...readPages(flac).map(page=>writePage({serial:page.serial+1,flags:page.flags,granule:page.granule,sequence:page.sequence,segments:page.segments,data:page.data}))]);
    const cases:[Record<string,Uint8Array>,string[],RegExp][]=[
      [{'/a.ogg':fixture('vorbis-short.oga')},['-i','/a.ogg','-af','volume=2','/o.wav'],/Audio filters after Vorbis decoding are not supported/],
      [{'/a.ogg':fixture('opus-short.opus')},['-i','/a.ogg','-af','volume=2','-c:a','pcm_s16le','/o.wav'],/Audio filters after Opus decoding are not supported/],
      [{'/a.ogg':fixture('opus-short.opus')},['-i','/a.ogg','-c','copy','/o.mkv'],/Matroska output requires -bitexact/],
      [{'/a.ogg':fixture('flac-short.ogg')},['-i','/a.ogg','-c','copy','-f','framecrc','-metadata','a=b','/o.crc'],/-metadata/],
      [{'/a.ogg':chained},['-i','/a.ogg','-c','copy','-f','framemd5','/o.md5'],/Chained Ogg streams/],
      [{'/a.ogg':concat([text('OggS'),new Uint8Array(40)])},['-f','ogg','-i','/a.ogg','-c','copy','-f','framemd5','/o.md5'],/./],
    ];
    for(const [files,args,message] of cases){
      const io=memory(files);
      const result=await new FFmpeg({filesystem:io.filesystem,backend:createMediaBackend(),budget}).exec(args);
      expect(result.exitCode,args.join(' ')+JSON.stringify(result.diagnostics)).not.toBe(0);
      expect(result.diagnostics.at(-1)?.message,args.join(' ')).toMatch(message);
      expect(io.written.size,args.join(' ')).toBe(0);
    }
    const big=memory({'/a.ogg':fixture('vorbis-short.oga')});
    const limited=await new FFmpeg({filesystem:big.filesystem,backend:createMediaBackend(),budget:{...budget,maxResidentBytes:8192,maxBufferBytes:4096}}).exec(['-i','/a.ogg','-c','copy','-f','framemd5','/o.md5']);
    expect(limited.exitCode).not.toBe(0);expect(big.written.size).toBe(0);
    const controller=new AbortController();controller.abort(new Error('stop'));
    const cancelled=memory({'/a.ogg':flac});
    const aborted=await new FFmpeg({filesystem:cancelled.filesystem,backend:createMediaBackend(),budget}).exec(['-i','/a.ogg','-c','copy','-fflags','+bitexact','/o.ogg'],{signal:controller.signal});
    expect(aborted.exitCode).not.toBe(0);expect(cancelled.written.size).toBe(0);
    const probe=await new FFprobe({filesystem:memory({'/a.wav':new Uint8Array(0)}).filesystem}).exec(['-v','error','-show_packets','-f','wav','/a.wav']);
    expect(probe.exitCode).toBe(1);
  });
});
