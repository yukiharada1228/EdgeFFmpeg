import {describe,expect,it} from 'vitest';
import {FFprobe} from '@edge-ffmpeg/avformat';
import {openMp4} from '@edge-ffmpeg/containers';
import type {Mp3Info,Mp4Input,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {InputNotFoundError} from '@edge-ffmpeg/core';
import {audioSpecificConfig,creationTime,movProbeScore,mp4ProbedFile,streamBitRate} from '../../packages/avformat/src/ffprobe/mp4.js';
import {mp3ProbedFile} from '../../packages/avformat/src/ffprobe/mp3.js';
import {mpegTsProbedFile} from '../../packages/avformat/src/ffprobe/mpegts.js';
import {FFprobeRefusal} from '../../packages/avformat/src/ffprobe/options.js';
import {sections,showFormat,showStreams} from '../../packages/avformat/src/ffprobe/show.js';
import type {ProbeStream} from '../../packages/avformat/src/ffprobe/show.js';
import {TextFormatContext} from '../../packages/avformat/src/ffprobe/textformat.js';
import type {TsInputInfo,TsStreamInfo} from '../../packages/avformat/src/mpegts-input-demux.js';
import type {H264Sps} from '../../packages/avformat/src/mpegts-input-parse.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';

const ascii=(text:string)=>Uint8Array.from(text,c=>c.charCodeAt(0));
const box=(type:string,payload:Uint8Array,size=8+payload.length)=>{const out=new Uint8Array(8+payload.length);new DataView(out.buffer).setUint32(0,size);out.set(ascii(type),4);out.set(payload,8);return out;};
const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;};
const render=(name:'default'|'json',print:(context:TextFormatContext)=>void,options={})=>{const context=new TextFormatContext(name,options,-1,()=>{});context.sectionHeader(sections.root);print(context);context.sectionFooter();return context.output();};

/** Independent restatement of mov_probe's tag table: walk boxes with plain arithmetic and a lookup of per-tag scores. */
function naiveMovProbe(buffer:Uint8Array):number{
 const table:Record<string,number>={moov:100,mdat:100,pnot:100,udta:100,ftyp:100,ediw:95,wide:95,free:95,junk:95,pict:95,skip:50,uuid:50,prfl:50};
 let best=0,moov=-1;
 for(let at=0;at+8<=buffer.length;){
  const view=new DataView(buffer.buffer,buffer.byteOffset+at);let size=view.getUint32(0),min=8;
  if(size===1&&at+16<=buffer.length){size=Number(view.getBigUint64(8));min=16;}else if(size===0)size=buffer.length-at;
  if(size<min){at+=4;continue;}
  const type=String.fromCharCode(...buffer.subarray(at+4,at+8));let score=table[type]??(type==='\x82\x82\x7f\x7d'?45:0);
  if(type==='ftyp'&&['jp2 ','jpx ','jxl '].includes(String.fromCharCode(...buffer.subarray(at+8,at+12))))score=5;
  if(type==='moov')moov=at+4;
  best=Math.max(best,score);at+=size;
 }
 // MOV-packed MPEG-PS: an 'hdlr' .... 'mhlr' 'MPEG' pattern at an even distance from the last moov tag.
 if(best>50&&moov>=0)for(let at=moov;at+16<buffer.length;at+=2){
  const text=String.fromCharCode(...buffer.subarray(at,at+16));
  if(text.startsWith('hdlr')&&text.slice(8)==='mhlrMPEG')return 5;
 }
 return best;
}

describe('mov_probe',()=>{
 it('scores box sequences like an independent table walk',()=>{
  expect(movProbeScore(box('ftyp',ascii('isom\0\0\x02\0isomiso2')))).toBe(100);
  expect(movProbeScore(box('ftyp',ascii('jp2 \0\0\0\0')))).toBe(5);
  expect(movProbeScore(concat(box('free',new Uint8Array(4)),box('skip',new Uint8Array(0))))).toBe(95);
  expect(movProbeScore(box('skip',new Uint8Array(12)))).toBe(50);
  expect(movProbeScore(new Uint8Array(64))).toBe(0);
  const mpegHdlr=box('hdlr',ascii('\0\0\0\0mhlrMPEG\0\0\0\0'));
  expect(movProbeScore(concat(box('ftyp',ascii('qt  \0\0\x02\0')),box('moov',box('mdia',mpegHdlr))))).toBe(5);
  expect(movProbeScore(concat(box('moov',box('mdia',box('hdlr',ascii('\0\0\0\0mhlrvide\0\0\0\0'))))))).toBe(100);
  expect(movProbeScore(concat(box('mdat',mpegHdlr),box('free',new Uint8Array(4))))).toBe(100); // no moov
  expect(movProbeScore(concat(mpegHdlr,box('moov',new Uint8Array(8))))).toBe(100); // the pattern before moov
  expect(movProbeScore(concat(box('skip',new Uint8Array(0)),mpegHdlr))).toBe(50); // no moov
  expect(movProbeScore(concat(box('moov',new Uint8Array(1)),mpegHdlr))).toBe(100); // odd distance from the moov tag
  let seed=7;const next=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed;};
  const types=['ftyp','moov','mdat','free','wide','skip','uuid','junk','abcd','pict','prfl','udta','hdlr','\x82\x82\x7f\x7d'];
  let packed=0;
  for(let round=0;round<400;round++){
   const parts:Uint8Array[]=[];const count=next()%4;
   for(let i=0;i<count;i++){const payload=new Uint8Array(next()%24);for(let j=0;j<payload.length;j++)payload[j]=next()&255;if(payload.length>=12&&next()%2)payload.set(ascii('mhlrMPEG'),4);parts.push(box(types[next()%types.length]!,payload,next()%9===0?next()%7:8+payload.length));}
   const buffer=concat(...parts,Uint8Array.from({length:next()%9},()=>next()&255));
   const expected=naiveMovProbe(buffer);if(expected===5&&parts.some(p=>String.fromCharCode(...p.subarray(4,8))==='moov'))packed++;
   expect(movProbeScore(buffer),`round ${round}`).toBe(expected);
  }
  expect(packed).toBeGreaterThan(0);
 });
});

/** Independent AudioSpecificConfig reader: a string of bits, the 0x2b7 sync word searched bit by bit. */
function naiveAsc(bytes:Uint8Array){
 const bits=[...bytes].map(b=>b.toString(2).padStart(8,'0')).join('');let at=0;
 const take=(n:number)=>{const value=parseInt(bits.slice(at,at+n).padEnd(n,'0'),2);at+=n;return value;};
 let type=take(5);if(type===31)type=32+take(6);
 const index=take(4),rate=index===15?take(24):[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350][index]??0,channels=take(4);
 let sbr=-1;
 for(;bits.length-at>15;at++)if(bits.slice(at,at+11)==='01010110111'){at+=11;const extension=take(5);if(extension===5)sbr=take(1);break;}
 return {objectType:type,sampleRate:rate,channelConfig:channels,sbr};
}

describe('AudioSpecificConfig fields',()=>{
 it('reads the object type, rate, channels and the backward-compatible SBR flag like a bit-string scan',()=>{
  const cases=[Uint8Array.of(0x12,0x08),Uint8Array.of(0x12,0x10),Uint8Array.of(0x11,0x90,0x56,0xe5,0x00),Uint8Array.of(0x15,0x88,0x56,0xe5,0x00),Uint8Array.of(0x17,0x80,0x00,0x07,0xd0,0x80),Uint8Array.of(0x13,0x90)];
  for(const bytes of cases)expect(audioSpecificConfig(bytes),Buffer.from(bytes).toString('hex')).toEqual(naiveAsc(bytes));
  expect(audioSpecificConfig(Uint8Array.of(0x11,0x90,0x56,0xe5,0x00))).toEqual({objectType:2,sampleRate:48000,channelConfig:2,sbr:0});
 });
 it('refuses explicit and backward-compatible SBR or PS signalling',()=>{
  expect(()=>audioSpecificConfig(Uint8Array.of(0x2b,0x92,0x08,0x00))).toThrow(FFprobeRefusal);
  expect(()=>audioSpecificConfig(Uint8Array.of(0x13,0x10,0x56,0xe5,0x98))).toThrow(/HE-AAC/);
 });
});

/** Proleptic Gregorian date from days since 1970 (Howard Hinnant's civil_from_days). */
function civil(seconds:number):string{
 const days=Math.floor(seconds/86400),rest=seconds-days*86400,z=days+719468,era=Math.floor(z/146097),doe=z-era*146097,yoe=Math.floor((doe-Math.floor(doe/1460)+Math.floor(doe/36524)-Math.floor(doe/146096))/365);
 const doy=doe-(365*yoe+Math.floor(yoe/4)-Math.floor(yoe/100)),mp=Math.floor((5*doy+2)/153),d=doy-Math.floor((153*mp+2)/5)+1,m=mp<10?mp+3:mp-9,y=yoe+era*400+(m<=2?1:0);
 const two=(n:number)=>String(n).padStart(2,'0');
 return `${String(y).padStart(4,'0')}-${two(m)}-${two(d)}T${two(Math.floor(rest/3600))}:${two(Math.floor(rest%3600/60))}:${two(rest%60)}.000000Z`;
}

describe('creation_time',()=>{
 it('formats ff_dict_set_timestamp like a civil-calendar restatement, with the version-0 pre-1970 fallback',()=>{
  const epoch=2082844800n;
  expect(creationTime(0n,false)).toBeNull();
  expect(creationTime(epoch+1714979289n,false)).toBe('2024-05-06T07:08:09.000000Z');
  expect(creationTime(1714979289n,false)).toBe('2024-05-06T07:08:09.000000Z');
  let seed=99;const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  for(let i=0;i<500;i++){const unix=next()*3+(next()&1);expect(creationTime(epoch+BigInt(unix),true)).toBe(civil(unix));}
  expect(()=>creationTime(epoch-5n,true)).toThrow(FFprobeRefusal);
 });
});

const sps=(fields:Partial<H264Sps>={}):H264Sps=>({id:0,profileIdc:100,constraintFlags:0,levelIdc:30,chromaFormatIdc:1,bitDepth:8,log2MaxFrameNum:4,pocType:0,log2MaxPocLsb:6,deltaPicOrderAlwaysZero:false,offsetForNonRefPic:0,offsetForTopToBottomField:0,offsetForRefFrame:[],refFrameCount:4,mbWidth:20,mbHeight:15,frameMbsOnly:true,crop:{left:0,right:0,top:0,bottom:0},timingInfo:false,numUnitsInTick:0,timeScale:0,hrd:false,picStructPresent:false,bitstreamRestriction:true,numReorderFrames:2,videoSignalType:false,fullRange:false,colourDescription:false,chromaLocation:1,sar:{num:4,den:3},raw:new Uint8Array(),...fields});
const tsStream=(fields:Partial<TsStreamInfo>):TsStreamInfo=>({index:0,pid:0x100,streamType:0x1b,codec:'h264',codecType:'video',language:null,supported:true,startTime:900n,duration:9000n,timeBase:{num:1n,den:90000n},...fields} as TsStreamInfo);
const tsInfo=(streams:TsStreamInfo[]):TsInputInfo=>({streams,startTime:10000n,duration:100000n,bitRate:123456n,size:18800n,packetSize:188,transportStreamId:7,programNumber:1,pmtPid:4096,pcrPid:256,probeScore:100});

describe('MPEG-TS stream model',()=>{
 it('maps analysed H.264 and MPEG audio streams to show_stream fields with the exported decoder and demuxer options',()=>{
  const video=tsStream({video:{width:320,height:240,codedWidth:320,codedHeight:240,hasBFrames:2,rFrameRate:{num:25n,den:1n},avgFrameRate:{num:25n,den:1n},codecFrameRate:{num:0n,den:1n},extradata:new Uint8Array(30),sps:sps(),fieldOrder:1,profile:100,level:30}});
  const audio=tsStream({index:1,pid:0x101,streamType:3,codec:'mp3',codecType:'audio',language:'jpn',audio:{sampleRate:44100,channels:1,bitRate:64000,frameSize:1152,codec:'mp3'}});
  const file=mpegTsProbedFile(tsInfo([video,audio]));
  const [v,a]=file.streams as [ProbeStream,ProbeStream];
  expect(v.privateFields).toEqual([['is_avc','false'],['nal_length_size','0'],['ts_id','7'],['ts_packetsize','188']]);
  expect(v.video).toMatchObject({sampleAspectRatio:{num:4,den:3},pixelFormat:'yuv420p',chromaLocation:'left',fieldOrder:'progressive',hasBFrames:2});
  expect(a.audio).toMatchObject({sampleFormat:'fltp',channelLayout:'mono'});expect(a.tags?.entries).toEqual([{key:'language',value:'jpn'}]);
  expect(file.format.nbPrograms).toBe(1);
  const text=render('default',context=>{showStreams(context,file.streams,[true,false]);});
  // 320x240 at 4:3 SAR: DAR 1280:720 reduced to 16:9.
  expect(text).toContain('sample_aspect_ratio=4:3\ndisplay_aspect_ratio=16:9\n');expect(text).toContain('ts_packetsize=188\nid=0x100\n');
 });
 it('refuses unanalysed streams and unported VUI colour descriptions',()=>{
  expect(()=>mpegTsProbedFile(tsInfo([tsStream({supported:false,codec:'aac',streamType:0x0f})]))).toThrow(/not implemented/);
  const colour=tsStream({video:{width:16,height:16,codedWidth:16,codedHeight:16,hasBFrames:0,rFrameRate:{num:25n,den:1n},avgFrameRate:{num:25n,den:1n},codecFrameRate:{num:0n,den:1n},extradata:null,sps:sps({colourDescription:true,videoSignalType:true}),fieldOrder:1,profile:100,level:30}});
  expect(()=>mpegTsProbedFile(tsInfo([colour]))).toThrow(/colour description/);
 });
});

const mp3Info=(fields:Partial<Mp3Info>={}):Mp3Info=>({codec:'mp3',sampleRate:44100,channels:2,samplesPerFrame:1152,lsf:false,layer:3,timeBase:{num:1n,den:14112000n},startPts:353600n,durationTs:5644800n,bitRate:128000,formatStartTimeUs:25057n,formatDurationUs:400000n,formatBitRate:150440,size:7522n,probeScore:52,dataOffset:0n,startSkipSamples:0,firstDiscardSample:0n,lastDiscardSample:0n,vbr:null,tags:[],tagBytes:[[ascii('title'),Uint8Array.of(0xc9,0x41)]],streamTags:[],streamTagBytes:[[ascii('encoder'),ascii('LAME4.0 ')]],replayGain:{trackGain:null,trackPeak:0,albumGain:null,albumPeak:0},...fields});

describe('MP3 stream model',()=>{
 it('keeps raw dictionary bytes and lists Replay Gain coded side data in both writers',()=>{
  const file=mp3ProbedFile(mp3Info(),52);
  expect(file.format.tags?.entries).toEqual([{key:'title',value:'\xc9A'}]);
  const text=render('default',context=>showStreams(context,file.streams,[true]));
  expect(text.endsWith('TAG:encoder=LAME4.0 \n[SIDE_DATA]\nside_data_type=Replay Gain\n[/SIDE_DATA]\n[/STREAM]\n')).toBe(true);
  const json=render('json',context=>showStreams(context,file.streams,[true]));
  expect(json).toContain('"side_data_list": [\n                {\n                    "side_data_type": "Replay Gain"\n                }\n            ]');
  expect(mp3ProbedFile(mp3Info({replayGain:null}),52).streams[0]!.sideData).toBeUndefined();
 });
 it('refuses windowed bit-rate estimates it does not reproduce',()=>{
  expect(()=>mp3ProbedFile(mp3Info({bitRate:null}),52)).toThrow(FFprobeRefusal);
 });
});

describe('MP4/MOV stream model',()=>{
 const corpusFile=()=>{const input=loadH264Mp4Corpus().inputs.find(row=>row.id==='moving-high-cabac-temporal-normal')!;return new Uint8Array(Buffer.from(input.data,'base64'));};
 const open=async(bytes:Uint8Array)=>openMp4({size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}},{maxReadBytes:4096,maxMoovBytes:1<<20,maxIndexBytes:1<<20,maxPacketBytes:1<<20,maxSamples:4096,maxTracks:8,maxBoxes:4096,maxDepth:16});
 const withTrack=(source:Mp4Input,change:(track:Mp4TrackInfo)=>Mp4TrackInfo):Mp4Input=>({...source,info:{...source.info,tracks:source.info.tracks.map(change)}});
 it('derives the stream-size bit rate in truncating 64-bit arithmetic like a naive restatement',async()=>{
  const source=await open(corpusFile()),track=source.info.tracks[0]!,probe=track.probe!;
  const naive=BigInt(Math.floor(Number(probe.dataSize)*8*Number(track.timeBase.den)/Number(probe.indexDuration)));
  expect(streamBitRate(track)).toBe(naive);
  const file=mp4ProbedFile(source,BigInt(corpusFile().length),100),stream=file.streams[0]!;
  expect(stream.rFrameRate).toEqual({num:25,den:1});expect(stream.privateFields).toEqual([['is_avc','true'],['nal_length_size','4']]);expect(stream.id).toBe(1);
  expect(stream.video).toMatchObject({hasBFrames:2,codedWidth:96,codedHeight:64});
  expect(file.format.tags?.entries.map(entry=>entry.key)).toEqual(['major_brand','minor_version','compatible_brands']);
 });
 it('refuses display matrices, variable stts, unknown mdhd durations and user data before any output',async()=>{
  const source=await open(corpusFile()),size=BigInt(corpusFile().length);
  const cases:[string,Mp4Input,RegExp][]=[
   ['matrix',withTrack(source,t=>({...t,probe:{...t.probe!,matrix:[0,65536,0,-65536,0,0,0,0,1073741824]}})),/display matrix/],
   ['vfr',withTrack(source,t=>({...t,probe:{...t.probe!,constantDuration:null}})),/variable stts/],
   ['mdhd',withTrack(source,t=>({...t,probe:{...t.probe!,indexDuration:null}})),/all-ones/],
   ['trak udta',withTrack(source,t=>({...t,userData:true})),/track user data/],
   ['codec',withTrack(source,t=>({...t,codecTag:'hvc1'})),/only H.264/],
   ['pre-1970 mdhd',withTrack(source,t=>({...t,creationTime:1000n})),/before 1970/],
   ['udta',{...source,info:{...source.info,metadata:{userData:'other'}}},/user data other than/],
  ];
  for(const [name,input,pattern] of cases)expect(()=>mp4ProbedFile(input,size,100),name).toThrow(pattern);
 });
});

describe('FFprobe container detection',()=>{
 const probe=(files:Record<string,Uint8Array>)=>new FFprobe({filesystem:{async openRead(path){const bytes=files[path.slice(1)];if(!bytes)throw new InputNotFoundError(path);return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}};},async openWrite(){throw new Error('never');}}});
 it('reports a missing moov like Native and refuses weak or unattributable inputs without output',async()=>{
  const ftyp=box('ftyp',ascii('isom\0\0\x02\0isom'));
  const missing=await probe({'a.mp4':concat(ftyp,box('free',new Uint8Array(8)))}).exec(['-v','error','-show_format','a.mp4']);
  expect(missing.exitCode).toBe(1);expect(missing.stderr).toBe('[mov,mp4,m4a,3gp,3g2,mj2 @ 0x0] moov atom not found\na.mp4: Invalid data found when processing input\n');
  expect(new TextDecoder().decode(missing.stdout)).toBe('');
  const junk=await probe({'x.bin':Uint8Array.from({length:4096},(_,i)=>(i*131+7)&255)}).exec(['-v','error','-show_format','x.bin']);
  expect(junk.exitCode).toBe(1);expect(junk.stdout.length).toBe(0);expect(junk.error?.code).toBe('unsupported-command');expect(junk.stderr).toMatch(/MP4\/MOV, MPEG-TS, MP3/);
 });
 it('renders a default-writer video stream with every optional field and the json view without them',()=>{
  const stream:ProbeStream={index:0,codecName:'h264',codecLongName:'H.264',profile:'Main',codecType:'video',codecTag:0x31637661,mimeCodecString:null,video:{width:16,height:16,codedWidth:16,codedHeight:16,hasBFrames:0,sampleAspectRatio:null,pixelFormat:null,level:10,colorRange:null,colorSpace:null,colorTransfer:null,colorPrimaries:null,chromaLocation:null,fieldOrder:null},rFrameRate:{num:25,den:1},avgFrameRate:{num:25,den:1},timeBase:{num:1,den:12800},startTime:0n,duration:512n,bitRate:0n,bitsPerRawSample:8,nbFrames:1n,extradataSize:0,disposition:1,tags:null};
  const text=render('default',context=>showStreams(context,[stream],[true]));
  expect(text).toContain('has_b_frames=0\nsample_aspect_ratio=N/A\ndisplay_aspect_ratio=N/A\npix_fmt=unknown\nlevel=10\ncolor_range=unknown\ncolor_space=unknown\ncolor_transfer=unknown\ncolor_primaries=unknown\nchroma_location=unspecified\nfield_order=unknown\nid=N/A\n');
  const json=render('json',context=>{showStreams(context,[stream],[true]);showFormat(context,{filename:'f',nbStreams:1,nbPrograms:2,formatName:'x',formatLongName:'y',startTime:0n,duration:1n,size:1n,bitRate:0n,probeScore:100,tags:null});});
  expect(json).not.toContain('color_range');expect(json).toContain('"has_b_frames": 0,\n            "level": 10,\n            "r_frame_rate": "25/1"');expect(json).toContain('"nb_programs": 2');
 });
});
