import {expect,it} from 'vitest';
import type {WriteHandle} from '@edge-ffmpeg/core';
import {ExecutionError} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {mpeg4audioGetConfig,Mpeg4AudioConfigError} from '@edge-ffmpeg/avcodec';
import {adtsConfigFromExtradata,adtsFrameHeader,AdtsMuxError,ADTS_MAX_FRAME_BYTES,muxAdts,mp4AudioDecoderConfig} from '@edge-ffmpeg/containers';
import type {AdtsConfig,Mp4TrackInfo} from '@edge-ffmpeg/containers';
import {adtsAacConfiguration,adtsAudioStream,adtsScoredChannels,adtsOutputFormat,adtsOutputRequested,parseAdtsBoolean,preflightAdtsCopy} from '../../packages/avformat/src/adts-output.js';
import {ascHex,bitFields} from '../helpers/adts-fixtures.js';

// ---- Independent naive restatement over bit strings (MSB first), not the BitReader/BitWriter of the port. ----
const bitsOf=(data:Uint8Array)=>[...data].map(byte=>byte.toString(2).padStart(8,'0')).join('');
const bytesOf=(bits:string)=>{const padded=bits.padEnd(Math.ceil(bits.length/8)*8,'0'),out=new Uint8Array(padded.length/8);for(let i=0;i<out.length;i++)out[i]=parseInt(padded.slice(i*8,i*8+8),2);return out;};
const field=(width:number,value:number)=>value.toString(2).padStart(width,'0');
/**
 * ISO/IEC 13818-7 adts_fixed_header + adts_variable_header, protection_absent = 1, buffer fullness 0x7ff, one raw block.
 * Lengths of 8192..16383 carry bit 13 in copyright_identification_start (upstream ORs it there).
 */
function naiveHeader(profile:number,samplingIndex:number,channels:number,frameLength:number,mpeg2:boolean):Uint8Array{
 return bytesOf('111111111111'+(mpeg2?'1':'0')+'00'+'1'+field(2,profile)+field(4,samplingIndex)+'0'+field(3,channels)+'0'+'0'+'0'+field(14,frameLength)+'11111111111'+'00');
}
/** A reader over a bit string that yields zeros past the end (the padded extradata buffer). */
function naiveReader(bits:string){let at=0;return {read(n:number){let v=0;for(let i=0;i<n;i++){v=v*2+(bits[at]==='1'?1:0);at++;}return v;},get at(){return at;},set at(value:number){at=value;},left(){return bits.length-at;}};}
/** GASpecificConfig object types with the AOT escape, sampling index/escape rate and channel configuration. */
function naiveConfig(data:Uint8Array){
 const r=naiveReader(bitsOf(data));
 let aot=r.read(5);if(aot===31)aot=32+r.read(6);
 const sri=r.read(4);if(sri===15)r.read(24);
 const cc=r.read(4);
 let core=aot;
 if(aot===5){const ext=r.read(4);if(ext===15)r.read(24);core=r.read(5);if(core===31)core=32+r.read(6);}
 return {objectType:core,samplingIndex:sri,chanConfig:cc,specific:r.at,reader:r};
}
/** program_config_element copy after ID_PCE: element counts, optional mixdowns, tag lists, byte alignment, comment. */
function naivePce(bits:string,start:number):string{
 const r=naiveReader(bits);r.at=start;let out='';const copy=(n:number)=>{const v=r.read(n);out+=field(n,v);return v;};
 copy(4);copy(2);copy(4);const front=copy(4),side=copy(4),back=copy(4),lfe=copy(2),data=copy(3),coupling=copy(4);
 if(copy(1))copy(4);if(copy(1))copy(4);if(copy(1))copy(3);
 for(let bit=0;bit<(front+side+back+coupling)*5+(lfe+data)*4;bit++)copy(1);
 const total=3+out.length;out+='0'.repeat((8-total%8)%8);r.at+=(8-r.at%8)%8;
 const comment=copy(8);for(let i=0;i<comment;i++)copy(8);
 return out;
}

it('writes the 7-byte header exactly as the naive bit layout, with the MPEG-2 ID bit and the 13-bit length limit',()=>{
 let seed=17;const next=(n:number)=>{seed=(seed*1103515245+12345)>>>0;return seed%n;};
 for(let i=0;i<500;i++){
  const config:AdtsConfig={objectType:next(4),samplingIndex:next(15),channelConfiguration:next(8),pce:new Uint8Array(0)},size=next(16300),pce=next(64),mpeg2=next(2)===1;
  expect(adtsFrameHeader(config,size,pce,mpeg2?1:0)).toEqual(naiveHeader(config.objectType,config.samplingIndex,config.channelConfiguration,7+size+pce,mpeg2));
 }
 const config:AdtsConfig={objectType:1,samplingIndex:4,channelConfiguration:2,pce:new Uint8Array(0)};
 expect(ADTS_MAX_FRAME_BYTES).toBe(16383);
 // Observed from Native on 8191/8192/9007/16383-byte frames: fff15483fffffc, fff15484001ffc, fff1548465fffc, fff15487fffffc.
 expect(Buffer.from(adtsFrameHeader(config,8191-7,0,0)).toString('hex')).toBe('fff15083fffffc');
 expect(Buffer.from(adtsFrameHeader({...config,samplingIndex:5},8185,0,0)).toString('hex')).toBe('fff15484001ffc');
 expect(Buffer.from(adtsFrameHeader({...config,samplingIndex:5},9000,0,0)).toString('hex')).toBe('fff1548465fffc');
 expect(Buffer.from(adtsFrameHeader({...config,samplingIndex:5},16376,0,0)).toString('hex')).toBe('fff15487fffffc');
 expect(()=>adtsFrameHeader(config,16377,0,0)).toThrow('frame size too large: 16384 (max 16383)');
 try{adtsFrameHeader(config,20000,0,0);throw new Error('accepted');}catch(error){expect(error).toBeInstanceOf(AdtsMuxError);expect((error as AdtsMuxError).exitCode).toBe(183);expect((error as Error).message).toBe('frame size too large: 20007 (max 16383)');}
});

it('parses AudioSpecificConfigs like the naive GASpecificConfig reader, including SBR/PS, escapes and sync extensions',()=>{
 for(let aot=0;aot<=45;aot++)for(const sri of [0,3,12,13,15])for(const cc of [0,1,2,7,8,14]){
  if(aot===36||aot===5||aot===29||aot===31)continue;
  const hex=ascHex(aot,sri,cc),parsed=mpeg4audioGetConfig(Buffer.from(hex,'hex'),true),naive=naiveConfig(Buffer.from(hex,'hex'));
  expect(parsed.config.objectType,hex).toBe(naive.objectType);expect(parsed.config.samplingIndex).toBe(naive.samplingIndex);expect(parsed.config.chanConfig).toBe(naive.chanConfig);
  expect(parsed.specificConfigBits,hex).toBe(naive.specific);
  expect(parsed.config.sampleRate).toBe(sri===15?48000:[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350,0,0][sri]);
 }
 // Explicit SBR: the core object type follows the extension sampling index; the core index stays in samplingIndex.
 const sbr=mpeg4audioGetConfig(Buffer.from(bitFields([[5,5],[4,6],[4,2],[4,3],[5,2],[1,0],[1,0],[1,0]]),'hex'),true);
 expect(sbr.config).toMatchObject({objectType:2,samplingIndex:6,sampleRate:24000,extSamplingIndex:3,extSampleRate:48000,sbr:1,extObjectType:5,chanConfig:2,frameLength:1024});
 expect(sbr.specificConfigBits).toBe(22);
 // AOT 29 with the MP3onMP4 draft bit pattern is not treated as PS (no extension rate is read).
 const draft=mpeg4audioGetConfig(Buffer.from(bitFields([[5,29],[4,1],[4,1],[3,0b001],[6,0]]),'hex'),true);
 expect(draft.config).toMatchObject({objectType:29,extObjectType:0,sbr:-1});
 const ps=mpeg4audioGetConfig(Buffer.from(bitFields([[5,29],[4,1],[4,1],[4,3],[5,2],[1,0],[1,0],[1,0]]),'hex'),true);
 expect(ps.config).toMatchObject({objectType:2,extObjectType:5,sbr:1,ps:1,extSampleRate:48000});
 expect(draft.specificConfigBits).toBe(13);
 // Backward-compatible sync extension: SBR (a different rate) and PS.
 const sync=mpeg4audioGetConfig(Buffer.from(bitFields([[5,2],[4,6],[4,1],[1,0],[1,0],[1,0],[11,0x2b7],[5,5],[1,1],[4,3],[11,0x548],[1,1]]),'hex'),true);
 expect(sync.config).toMatchObject({objectType:2,extObjectType:5,sbr:1,extSampleRate:48000,ps:1,frameLength:1024});
 const sameRate=mpeg4audioGetConfig(Buffer.from(bitFields([[5,2],[4,3],[4,1],[3,0],[11,0x2b7],[5,5],[1,1],[4,3]]),'hex'),true);
 expect(sameRate.config.sbr).toBe(-1);
 expect(mpeg4audioGetConfig(Buffer.from(bitFields([[5,2],[4,3],[4,1],[3,0],[11,0x2b7],[5,5],[1,1],[4,3]]),'hex'),false).config.extObjectType).toBe(0);
 // Frame lengths: 960 for the short window, 480/512 for LD/ELD, USAC from the core SBR frame length index.
 expect(mpeg4audioGetConfig(Buffer.from(ascHex(2,3,1,[[1,1]]),'hex'),true).config.frameLength).toBe(960);
 expect(mpeg4audioGetConfig(Buffer.from(ascHex(23,3,1,[[1,1]]),'hex'),true).config.frameLength).toBe(480);
 expect(mpeg4audioGetConfig(Buffer.from(ascHex(39,3,1,[[1,0]]),'hex'),true).config.frameLength).toBe(512);
 for(const [index,length] of [[0,768],[1,1024],[2,2048],[3,2048],[4,1024]] as const)expect(mpeg4audioGetConfig(Buffer.from(ascHex(42,3,1,[[5,3],[3,index]]),'hex'),true).config.frameLength,String(index)).toBe(length);
 // Failures: chan_config 15 (logged), empty extradata and short/mis-tagged ALS (silent), a non-positive ALS rate (logged).
 const failure=(hex:string)=>{try{mpeg4audioGetConfig(Buffer.from(hex,'hex'),true);}catch(error){expect(error).toBeInstanceOf(Mpeg4AudioConfigError);return (error as Mpeg4AudioConfigError).logged;}throw new Error('accepted '+hex);};
 expect(failure(ascHex(2,3,15))).toBe('Invalid chan_config 15');
 expect(failure('')).toBeNull();
 expect(failure(ascHex(36,3,1))).toBeNull();
 const als=(rate:number)=>bitFields([[5,31],[6,4],[4,3],[4,1],[5,0],[32,0x414c5300],[32,rate],[32,0],[16,1],[32,0],[16,0]]);
 expect(failure(als(0))).toBe('Invalid sample rate 0');
 expect(failure(als(0x80000000))).toBe('Invalid sample rate -2147483648');
 expect(mpeg4audioGetConfig(Buffer.from(als(44100),'hex'),true).config).toMatchObject({objectType:36,sampleRate:44100,channels:2,chanConfig:0});
});

it('copies program config elements like the naive restatement and applies every adts_decode_extradata refusal',()=>{
 let seed=5;const next=(n:number)=>{seed=(seed*22695477+1)>>>0;return seed%n;};
 for(let i=0;i<300;i++){
  const counts=[next(16),next(16),next(16),next(4),next(8),next(16)],mixdowns=[next(2),next(2),next(2)],comment=next(40);
  const fields:[number,number][]=[[5,2],[4,next(13)],[4,0],[1,0],[1,0],[1,0],[4,next(16)],[2,next(4)],[4,next(13)],[4,counts[0]!],[4,counts[1]!],[4,counts[2]!],[2,counts[3]!],[3,counts[4]!],[4,counts[5]!]];
  for(const [index,present] of mixdowns.entries()){fields.push([1,present]);if(present)fields.push([index===2?3:4,next(8)]);}
  for(let j=0;j<(counts[0]!+counts[1]!+counts[2]!+counts[5]!);j++)fields.push([5,next(32)]);
  for(let j=0;j<counts[3]!+counts[4]!;j++)fields.push([4,next(16)]);
  let bits=bitsOf(Buffer.from(bitFields(fields),'hex')).slice(0,fields.reduce((sum,[width])=>sum+width,0));
  bits+='0'.repeat((8-bits.length%8)%8)+field(8,comment);for(let j=0;j<comment;j++)bits+=field(8,next(256));
  const extradata=bytesOf(bits),config=adtsConfigFromExtradata(extradata);
  expect(config.channelConfiguration).toBe(0);
  const expected=bytesOf('101'+naivePce(bits,16));
  expect(Buffer.from(config.pce).toString('hex'),String(i)).toBe(Buffer.from(expected).toString('hex'));
 }
 // A truncated PCE reads the zero padding: ID_PCE, zero fields, a zero comment length.
 expect(Buffer.from(adtsConfigFromExtradata(Buffer.from('1180','hex')).pce).toString('hex')).toBe('a00000000000');
 expect(adtsConfigFromExtradata(Buffer.from('1190','hex'))).toEqual({objectType:1,samplingIndex:3,channelConfiguration:2,pce:new Uint8Array(0)});
 const refusal=(hex:string)=>{try{adtsConfigFromExtradata(Buffer.from(hex,'hex'));}catch(error){expect(error).toBeInstanceOf(AdtsMuxError);expect((error as AdtsMuxError).exitCode).toBe(183);return (error as Error).message;}throw new Error('accepted '+hex);};
 expect(refusal(ascHex(0,3,1))).toBe('MPEG-4 AOT 0 is not allowed in ADTS');
 for(const aot of [5,6,17,22,23,29,32,39,42])if(aot!==5&&aot!==29)expect(refusal(ascHex(aot,3,1))).toBe(`MPEG-4 AOT ${aot} is not allowed in ADTS`);
 expect(refusal(ascHex(2,15,1))).toBe('Escape sample rate index illegal in ADTS');
 for(const cc of [8,11,14])expect(refusal(ascHex(2,3,cc))).toBe('channelConfiguration > 7 is not supported in ADTS');
 expect(refusal(ascHex(2,3,1,[[1,1]]))).toBe('960/120 MDCT window is not allowed in ADTS');
 expect(refusal(ascHex(2,3,1,[[1,0],[1,1]]))).toBe('Scalable configurations are not allowed in ADTS');
 expect(refusal(ascHex(2,3,1,[[1,0],[1,0],[1,1]]))).toBe('Extension flag is not allowed in ADTS');
 expect(refusal(ascHex(2,3,15))).toBe('Invalid chan_config 15');
 // The AOT check precedes the sampling index and channel checks, as in adtsenc.c.
 expect(refusal(ascHex(6,15,9))).toBe('MPEG-4 AOT 6 is not allowed in ADTS');
 expect(refusal(ascHex(2,15,9))).toBe('Escape sample rate index illegal in ADTS');
});

function sink(){const parts:Uint8Array[]=[];let committed=false;const handle:WriteHandle={async write(chunk){parts.push(chunk.slice());},async commit(){committed=true;},async abort(){}};
 return {handle,get bytes(){return Buffer.concat(parts);},get committed(){return committed;},writes:parts};}
async function* from(packets:readonly Uint8Array[]){for(const packet of packets)yield packet;}

it('muxes headers, the one-time PCE and bare payloads without extradata, skipping empty packets and bounding writes',async()=>{
 const signal=new AbortController().signal,config=adtsConfigFromExtradata(Buffer.from('1210','hex')),packets=[Uint8Array.of(1,2,3),new Uint8Array(0),Uint8Array.of(4),new Uint8Array(300).fill(9)];
 let out=sink();await muxAdts(out.handle,config,from(packets),{mpeg2:false,maxWriteBytes:4096,signal});
 expect(out.committed).toBe(true);
 expect(out.bytes).toEqual(Buffer.concat([naiveHeader(1,4,2,10,false),Buffer.from([1,2,3]),naiveHeader(1,4,2,8,false),Buffer.from([4]),naiveHeader(1,4,2,307,false),Buffer.alloc(300,9)]));
 const pce=adtsConfigFromExtradata(Buffer.from('1180','hex'));
 out=sink();await muxAdts(out.handle,pce,from([Uint8Array.of(7),Uint8Array.of(8)]),{mpeg2:true,maxWriteBytes:4096,signal});
 expect(out.bytes).toEqual(Buffer.concat([naiveHeader(1,3,0,14,true),pce.pce,Buffer.from([7]),naiveHeader(1,3,0,8,true),Buffer.from([8])]));
 out=sink();await muxAdts(out.handle,null,from(packets),{mpeg2:true,maxWriteBytes:4096,signal});
 expect(out.bytes).toEqual(Buffer.concat(packets.map(packet=>Buffer.from(packet))));
 // Every write stays within maxWriteBytes, including a payload larger than the limit.
 const big=new Uint8Array(5000).map((_,i)=>i&255);
 out=sink();await muxAdts(out.handle,null,from([big,Uint8Array.of(1)]),{mpeg2:false,maxWriteBytes:1024,signal});
 expect(out.writes.every(write=>write.length<=1024)).toBe(true);expect(out.bytes).toEqual(Buffer.concat([Buffer.from(big),Buffer.from([1])]));
 await expect(muxAdts(sink().handle,config,from([new Uint8Array(16377)]),{mpeg2:false,maxWriteBytes:4096,signal})).rejects.toThrow('frame size too large: 16384 (max 16383)');
 await expect(muxAdts(sink().handle,config,from([]),{mpeg2:false,maxWriteBytes:16,signal})).rejects.toThrow('Invalid ADTS write budget');
 const aborted=new AbortController();aborted.abort(new Error('stop'));
 await expect(muxAdts(sink().handle,config,from([Uint8Array.of(1)]),{mpeg2:false,maxWriteBytes:4096,signal:aborted.signal})).rejects.toThrow('stop');
});

/** A version-0 sound sample entry (36 bytes) followed by child boxes. */
function soundEntry(children:readonly Uint8Array[],tag='mp4a',channels=2,rate=44100):Uint8Array{
 const head=Buffer.alloc(36);head.writeUInt32BE(36+children.reduce((sum,child)=>sum+child.length,0));head.write(tag,4,'latin1');head.writeUInt16BE(1,14);head.writeUInt16BE(channels,24);head.writeUInt16BE(16,26);head.writeUInt32BE(rate*65536,32);
 return new Uint8Array(Buffer.concat([head,...children.map(child=>Buffer.from(child))]));
}
const box=(type:string,body:Uint8Array)=>{const out=Buffer.alloc(8+body.length);out.writeUInt32BE(out.length);out.write(type,4,'latin1');Buffer.from(body).copy(out,8);return new Uint8Array(out);};
const descriptor=(tag:number,body:readonly number[],long=true)=>long?[tag,0x80,0x80,0x80,body.length,...body]:[tag,body.length,...body];
function esds(oti:number,asc:readonly number[]|null,options:{esFlags?:number;long?:boolean;noEs?:boolean;noConfig?:boolean}={}){
 const config=[oti,0x15,0,0,0,0,0,0,0,0,0,0,0,...(asc?descriptor(5,asc,options.long??true):descriptor(6,[2],options.long??true))];
 const flags=options.esFlags??0,esFields=[0,1,flags,...(flags&0x80?[0,2]:[]),...(flags&0x40?[3,0x61,0x62,0x63]:[]),...(flags&0x20?[0,3]:[])];
 const body=options.noEs?[0,0,0,0,0x7f,0,0x12,0x34,...(options.noConfig?[]:descriptor(4,config))]:[0,0,0,0,...descriptor(3,[...esFields,...(options.noConfig?descriptor(6,[2]):descriptor(4,config,options.long??true))],options.long??true)];
 return box('esds',Uint8Array.from(body));
}

it('reads esds like ff_mov_read_esds: ES flags, short lengths, the MPEG-1/2 audio skip, the last box and refusals',()=>{
 expect(mp4AudioDecoderConfig(soundEntry([]))).toEqual({kind:'none'});
 expect(mp4AudioDecoderConfig(soundEntry([esds(0x40,[0x12,0x10])]))).toEqual({kind:'config',objectTypeIndication:0x40,decoderSpecificInfo:Uint8Array.of(0x12,0x10)});
 for(const esFlags of [0x80,0x40,0x20,0xe0])expect(mp4AudioDecoderConfig(soundEntry([esds(0x67,[0x11,0x90],{esFlags})]))).toEqual({kind:'config',objectTypeIndication:0x67,decoderSpecificInfo:Uint8Array.of(0x11,0x90)});
 expect(mp4AudioDecoderConfig(soundEntry([esds(0x40,[0x12,0x10],{long:false})]))).toMatchObject({decoderSpecificInfo:Uint8Array.of(0x12,0x10)});
 // A non-ES first descriptor is followed by a 16-bit ID, then the DecoderConfigDescriptor.
 expect(mp4AudioDecoderConfig(soundEntry([esds(0x40,[0x12,0x10],{noEs:true})]))).toMatchObject({objectTypeIndication:0x40,decoderSpecificInfo:Uint8Array.of(0x12,0x10)});
 expect(mp4AudioDecoderConfig(soundEntry([esds(0x40,null,{noConfig:true})]))).toEqual({kind:'no-config'});
 // Without a following descriptor ff_mp4_read_descr would read past the esds box: refused.
 expect(()=>mp4AudioDecoderConfig(soundEntry([box('esds',Uint8Array.of(0,0,0,0,3,3,0,1,0))]))).toThrow('past the esds box');
 expect(mp4AudioDecoderConfig(soundEntry([esds(0x40,null)]))).toEqual({kind:'config',objectTypeIndication:0x40,decoderSpecificInfo:null});
 for(const oti of [0x69,0x6b])expect(mp4AudioDecoderConfig(soundEntry([esds(oti,[0x12,0x10])]))).toEqual({kind:'config',objectTypeIndication:oti,decoderSpecificInfo:null});
 expect(mp4AudioDecoderConfig(soundEntry([esds(0x40,[])]))).toMatchObject({decoderSpecificInfo:new Uint8Array(0)});
 expect(mp4AudioDecoderConfig(soundEntry([esds(0x40,[0x11,0x90]),box('btrt',new Uint8Array(12)),esds(0x40,[0x12,0x10])]))).toMatchObject({decoderSpecificInfo:Uint8Array.of(0x12,0x10)});
 expect(()=>mp4AudioDecoderConfig(soundEntry([box('wave',new Uint8Array(8))]))).toThrow('wave');
 const truncated=esds(0x40,[0x12,0x10]);truncated[truncated.length-6]=40;
 expect(()=>mp4AudioDecoderConfig(soundEntry([truncated]))).toThrow('past the esds box');
 expect(()=>mp4AudioDecoderConfig(soundEntry([box('esds',Uint8Array.of(0,0,0,0,3))]))).toThrow('past the esds box');
});

const track=(entry:Uint8Array,overrides:Partial<Mp4TrackInfo>={}):Mp4TrackInfo=>({index:0,id:1,type:'audio',codecTag:String.fromCharCode(...entry.subarray(4,8)),width:0,height:0,sampleRate:44100,timeBase:{num:1n,den:44100n},duration:0n,sampleCount:1n,sampleEntry:entry,...overrides});

it('derives the mov.c codec, extradata and sample rate of every audio track, and the demuxer configuration hook',()=>{
 expect(adtsAudioStream(track(soundEntry([esds(0x40,[0x12,0x10])])))).toEqual({codec:'aac',extradata:Uint8Array.of(0x12,0x10),sampleRate:44100});
 expect(adtsAudioStream(track(soundEntry([])))).toEqual({codec:'aac',extradata:null,sampleRate:44100});
 expect(adtsAudioStream(track(soundEntry([esds(0x6b,[0x12,0x10])])))).toEqual({codec:'other',sampleRate:44100});
 for(const tag of ['fLaC','alac','Opus','sowt','.mp3'])expect(adtsAudioStream(track(soundEntry([],tag))).codec,tag).toBe('other');
 expect(()=>adtsAudioStream(track(soundEntry([],'zzzz')))).toThrow('is not implemented');
 expect(()=>adtsAudioStream(track(soundEntry([esds(0x41,[0x12,0x10])])))).toThrow('object type 0x41 is not implemented');
 // Explicit SBR exports the extension rate; Layer 1/2/3, ALS and the mp3on4 draft switch the codec.
 expect(adtsAudioStream(track(soundEntry([esds(0x40,[...Buffer.from(bitFields([[5,5],[4,6],[4,2],[4,3],[5,2],[3,0]]),'hex')])])))).toMatchObject({codec:'aac',sampleRate:48000});
 expect(adtsAudioStream(track(soundEntry([esds(0x40,[...Buffer.from(ascHex(34,3,1),'hex')])])))).toEqual({codec:'other',sampleRate:48000});
 // A zero AudioSpecificConfig rate falls back to a time scale above 1, else stays unset.
 expect(adtsAudioStream(track(soundEntry([esds(0x40,[...Buffer.from(ascHex(2,13,1),'hex')])]),{timeBase:{num:1n,den:32000n}}))).toMatchObject({sampleRate:32000});
 expect(adtsAudioStream(track(soundEntry([esds(0x40,[...Buffer.from(ascHex(2,13,1),'hex')])]),{timeBase:{num:1n,den:1n}}))).toMatchObject({sampleRate:0});
 const openFailure=(entry:Uint8Array)=>{try{adtsAudioStream(track(entry));}catch(error){expect(error).toBeInstanceOf(ExecutionError);expect((error as ExecutionError).exitCode).toBe(183);return (error as Error).message;}throw new Error('accepted');};
 expect(openFailure(soundEntry([esds(0x40,[])]))).toBe('error reading header');
 expect(openFailure(soundEntry([esds(0x40,[...Buffer.from(ascHex(2,3,15),'hex')])]))).toBe('Invalid chan_config 15');
 // The configuration hook reaches the demuxer's AAC edit path for every AAC object type and MPEG-1/2 audio.
 expect(adtsAacConfiguration(soundEntry([esds(0x40,[0x12,0x10])]))).toEqual({frameSamples:1024,channels:2,sampleRate:44100});
 expect(adtsAacConfiguration(soundEntry([esds(0x40,[...Buffer.from(ascHex(2,3,0),'hex')])]))).toEqual({frameSamples:1024,channels:0,sampleRate:48000});
 expect(adtsAacConfiguration(soundEntry([esds(0x40,[...Buffer.from(ascHex(23,3,1,[[1,1]]),'hex')])]))).toMatchObject({frameSamples:480});
 expect(adtsAacConfiguration(soundEntry([esds(0x40,[...Buffer.from(ascHex(6,3,1),'hex')])]))).toMatchObject({frameSamples:1024});
 expect(adtsAacConfiguration(soundEntry([esds(0x6b,[0x12,0x10])],'mp4a',1,22050))).toEqual({frameSamples:1152,channels:1,sampleRate:22050});
 expect(adtsAacConfiguration(soundEntry([]))).toBeUndefined();
 expect(adtsAacConfiguration(soundEntry([esds(0x40,null)]))).toBeUndefined();
 expect(()=>adtsAacConfiguration(soundEntry([esds(0x40,[])]))).toThrow('error reading header');
});

/**
 * Naive restatement of the channel counts the AAC decoder reports for a GASpecificConfig-shaped AudioSpecificConfig
 * (no escapes): explicit SBR (AOT 5) or PS (AOT 29) prefixes, or a 0x2b7 SBR sync extension with an optional 0x548 PS flag.
 */
function naiveScoredChannels(bits:string):[number,number]{
 const read=(at:number,width:number)=>parseInt(bits.slice(at,at+width).padEnd(width,'0'),2);
 let at=0,aot=read(at,5);at+=5;const sri=read(at,4);at+=4;const chanConfig=read(at,4);at+=4;
 let sbr=-1,ps=-1;
 if(aot===5||aot===29){sbr=1;if(aot===29)ps=1;at+=4;aot=read(at,5);at+=5;}
 at+=3;
 if(sbr===-1&&bits.length-at>=16&&read(at,11)===0x2b7){
  at+=11;if(read(at,5)===5){at+=5;sbr=read(at,1);at+=1;if(sbr===1){const extSri=read(at,4);at+=4;if(extSri===sri)sbr=-1;}if(bits.length-at>11&&read(at,11)===0x548)ps=read(at+11,1);}
 }
 const channels=[0,1,2,3,4,5,6,8][chanConfig]!;
 if(sbr===0)ps=0;
 if(ps===-1&&aot!==2||channels!==1)ps=0;
 if(channels!==1)return [channels,channels];
 if(ps===1||ps===-1&&sbr===1)return [2,2];
 return ps===-1&&sbr===-1?[1,2]:[1,1];
}

it('reports the decoder channel counts map_auto_audio scores for mono PS/SBR configurations, like the naive restatement',()=>{
 const sync=(core:number,sri:number,chan:number,sbrFlag:number,extSri:number|null,psFlag:number|null)=>bitFields([[5,core],[4,sri],[4,chan],[3,0],[11,0x2b7],[5,5],[1,sbrFlag],...(extSri===null?[]:[[4,extSri]] as const),...(psFlag===null?[]:[[11,0x548],[1,psFlag]] as const)]);
 const cases:string[]=[ascHex(2,3,1),ascHex(2,3,2),ascHex(1,3,1),ascHex(4,3,1),ascHex(2,6,1,[[3,0],[11,0x2b7],[5,5],[1,0]]),'118856e500'];
 for(const core of [1,2,3,4])for(const prefix of [5,29])for(const chan of [1,2])cases.push(bitFields([[5,prefix],[4,3],[4,chan],[4,3],[5,core],[3,0]]));
 for(const core of [1,2])for(const chan of [1,2])for(const [sbrFlag,extSri,psFlag] of [[0,null,null],[1,3,null],[1,6,null],[1,3,1],[1,3,0],[1,6,1]] as const)cases.push(sync(core,6,chan,sbrFlag,extSri,psFlag));
 for(const hex of cases){
  const [low,high]=naiveScoredChannels(bitsOf(Buffer.from(hex,'hex'))),entry=soundEntry([esds(0x40,[...Buffer.from(hex,'hex')])]);
  const channels=adtsAacConfiguration(entry)!.channels;
  expect(adtsScoredChannels(track(entry,{codecChannels:channels})),hex).toEqual({low,high});
  expect(adtsScoredChannels(track(soundEntry([esds(0x67,[...Buffer.from(hex,'hex')])]),{codecChannels:channels})),hex).toEqual({low,high});
 }
 // Native-probed anchors: explicit PS on any core and SBR on an LC core are stereo; SBR on Main stays mono; bare LC mono is unknown.
 const of=(hex:string)=>adtsScoredChannels(track(soundEntry([esds(0x40,[...Buffer.from(hex,'hex')])]),{codecChannels:1}));
 expect(of(bitFields([[5,29],[4,3],[4,1],[4,3],[5,3],[3,0]]))).toEqual({low:2,high:2});
 expect(of(bitFields([[5,5],[4,3],[4,1],[4,3],[5,1],[3,0]]))).toEqual({low:1,high:1});
 expect(of(ascHex(2,3,1))).toEqual({low:1,high:2});
 // Non-AAC or configuration-less tracks keep the demuxer count.
 expect(adtsScoredChannels(track(soundEntry([esds(0x40,null)]),{codecChannels:1}))).toEqual({low:1,high:1});
 expect(adtsScoredChannels(track(soundEntry([],'sowt'),{containerChannels:1}))).toEqual({low:undefined,high:undefined});
 expect(adtsScoredChannels(track(soundEntry([esds(0x40,[...Buffer.from(ascHex(34,3,1),'hex')])]),{codecChannels:1}))).toEqual({low:1,high:1});
});

it('selects the adts muxer by -f or extension and refuses unported commands before any I/O',()=>{
 for(const [format,url,expected] of [['adts','/x.bin',true],[null,'/x.aac',true],[null,'/x.ADTS',true],[null,'/x.Aac',true],[null,'/x.m4a',false],['mp4','/x.aac',false],[null,'/aac',false]] as const)expect(adtsOutputFormat(format,url),url).toBe(expected);
 const command=(argv:string)=>parseArgv(argv.split(' ').filter(Boolean));
 expect(adtsOutputRequested(command('-i /in.mp4 -c:a copy /out.aac'))).toBe(true);
 expect(adtsOutputRequested(command('-i /in.mp4 -c:a copy /out.wav'))).toBe(false);
 expect(preflightAdtsCopy(command('-y -i /in.mp4 -map 0:a -c:a copy -write_mpeg2 on -write_id3v2 0 -bitexact /out.aac'))).toMatchObject({overwrite:true,maps:['0:a'],mpeg2:true,optionFailure:null});
 expect(preflightAdtsCopy(command('-i /in.mp4 -c:a copy -write_mpeg2 1 -write_mpeg2 off /out.aac')).mpeg2).toBe(false);
 expect(preflightAdtsCopy(command('-i /in.mp4 -c:a copy -write_mpeg2 2 /out.aac')).optionFailure?.message).toBe('Unable to parse "write_mpeg2" option value "2" as boolean');
 // A failing entry earlier in dictionary order wins; an enabled tag after it is not reached.
 expect(preflightAdtsCopy(command('-i /in.mp4 -c:a copy -write_apetag x -write_id3v2 1 /out.aac')).optionFailure?.message).toBe('Unable to parse "write_apetag" option value "x" as boolean');
 for(const [argv,message] of [
  ['-i /in.mp4 -c:a copy -write_id3v2 1 /out.aac',/write_id3v2 1 is not implemented/],['-i /in.mp4 -c:a copy -write_apetag true /out.aac',/write_apetag 1 is not implemented/],
  ['-i /in.mp4 -i /b.mp4 -c:a copy /out.aac',/one input and one output/],['-i /in.mp4 -c:a copy /out.aac -c:a copy /b.wav',/one input and one output/],
  ['-i /in.mp4 -c:a copy /in.mp4.aac',null],['-i /out.aac -c:a copy //out.aac',/paths must differ/],['-i in.mp4 -c:a copy /out.aac',/absolute virtual paths/],
  ['-f wav -i /in.wav /out.aac',/not -f wav/],['-i /in.mp4 -c:a copy -ss 1 /out.aac',/output option: -ss/],['-ss 1 -i /in.mp4 -c:a copy /out.aac',/input option: -ss/],
  ['-copyts -i /in.mp4 -c:a copy /out.aac',/global option: -copyts/],['-i /in.mp4 -c:a copy -f mp4 /out.aac',null],['-i /in.mp4 -c:a copy -map 1:a /out.aac',/Unsupported MP4 mapping/],
  ['-i /in.mp4 -c:s copy /out.aac',/codec stream specifier/],
 ] as const){
  if(message===null){if(argv.includes('-f mp4'))expect(()=>preflightAdtsCopy(command(argv))).toThrow('one input and one output');else expect(()=>preflightAdtsCopy(command(argv))).not.toThrow();continue;}
  expect(()=>preflightAdtsCopy(command(argv)),argv).toThrow(message);
 }
});

it('parses the adts booleans as set_string_bool',()=>{
 for(const [text,value] of [['1',true],['0',false],['true',true],['Y',true],['yes',true],['enabled',true],['On',true],['off',false],['n',false],['DISABLE',false],['',false],[' 1',true],['+1',true],['4294967297',true],['4294967296',false],['y,yes',true]] as const)expect(parseAdtsBoolean('write_mpeg2',text),text).toBe(value);
 for(const text of ['2','-1','auto','abc','1.0','1 ','yes,no','0x1','9223372036854775808'])expect(()=>parseAdtsBoolean('write_mpeg2',text),text).toThrow(`Unable to parse "write_mpeg2" option value "${text}" as boolean`);
});
