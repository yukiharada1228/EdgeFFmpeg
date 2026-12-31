// Host-test fixtures for the ffprobe port: Native-encoded files plus hand-built RIFF/FLAC edge cases.
import {execFileSync,spawnSync} from 'node:child_process';
import {writeFileSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';

export const nativeFfmpeg=resolve('.build/reference/ffmpeg'),nativeFfprobe=resolve('.build/reference/ffprobe');

const le16=(v:number)=>Uint8Array.of(v&255,(v>>>8)&255),le32=(v:number)=>Uint8Array.of(v&255,(v>>>8)&255,(v>>>16)&255,(v>>>24)&255);
const ascii=(text:string)=>Uint8Array.from(text,c=>c.charCodeAt(0));
export const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;};
/** A RIFF chunk with its declared size; `pad` appends the even-alignment byte. */
export const chunk=(id:string,payload:Uint8Array,declared=payload.length,pad=true)=>concat(ascii(id),le32(declared),payload,pad&&payload.length&1?Uint8Array.of(0):new Uint8Array());
export const riff=(...chunks:Uint8Array[])=>{const body=concat(ascii('WAVE'),...chunks);return concat(ascii('RIFF'),le32(body.length),body);};
export interface FmtFields {tag:number;channels:number;rate:number;byteRate?:number;blockAlign?:number;bits:number;cbSize?:number|null;extra?:Uint8Array}
export function fmt(f:FmtFields){
 const blockAlign=f.blockAlign??f.channels*Math.ceil(f.bits/8),byteRate=f.byteRate??f.rate*blockAlign;
 return concat(le16(f.tag),le16(f.channels),le32(f.rate),le32(byteRate),le16(blockAlign),le16(f.bits),f.cbSize===null||f.cbSize===undefined?new Uint8Array():le16(f.cbSize),f.extra??new Uint8Array());
}
const pcmGuid=(tag:number)=>concat(le16(tag),Uint8Array.of(0x00,0x00,0x00,0x00,0x10,0x00,0x80,0x00,0x00,0xaa,0x00,0x38,0x9b,0x71));
export function extensible(channels:number,rate:number,bits:number,mask:number,subtag=1,validBits=bits){
 return fmt({tag:0xfffe,channels,rate,bits,cbSize:22,extra:concat(le16(validBits),le32(mask),pcmGuid(subtag))});
}
export const info=(...entries:[string,Uint8Array|string][])=>chunk('LIST',concat(ascii('INFO'),...entries.map(([key,value])=>chunk(key,typeof value==='string'?concat(ascii(value),Uint8Array.of(0)):value))));
const samples=(bytes:number,seed:number)=>Uint8Array.from({length:bytes},(_,i)=>(i*seed*31+7)&255);

/** Hand-built WAV edge cases (name -> bytes), each exercising one wav_read_header/ff_get_wav_header branch. */
export function craftedWavCases():Map<string,Uint8Array>{
 const s16=(channels=2,rate=8000)=>fmt({tag:1,channels,rate,bits:16});
 const data=(bytes:number,seed=3)=>chunk('data',samples(bytes,seed));
 const cases=new Map<string,Uint8Array>();
 cases.set('fmt16.wav',riff(chunk('fmt ',s16()),data(400)));
 cases.set('fmt14.wav',riff(chunk('fmt ',fmt({tag:1,channels:1,rate:11025,bits:8}).subarray(0,14)),data(301)));
 cases.set('fmt18.wav',riff(chunk('fmt ',fmt({tag:1,channels:2,rate:8000,bits:16,cbSize:0})),data(400)));
 cases.set('cbsize-extradata.wav',riff(chunk('fmt ',fmt({tag:1,channels:2,rate:8000,bits:16,cbSize:2,extra:Uint8Array.of(9,9)})),data(400)));
 cases.set('cbsize-clamped.wav',riff(chunk('fmt ',fmt({tag:1,channels:1,rate:8000,bits:16,cbSize:40,extra:Uint8Array.of(1,2,3,4,5)})),data(100)));
 cases.set('fmt-garbage-tail.wav',riff(chunk('fmt ',concat(fmt({tag:3,channels:1,rate:44100,bits:32,cbSize:0}),Uint8Array.of(7,7,7))),data(256)));
 cases.set('bad-byterate.wav',riff(chunk('fmt ',fmt({tag:1,channels:2,rate:8000,bits:16,byteRate:12345})),data(400)));
 cases.set('ext-stereo.wav',riff(chunk('fmt ',extensible(2,48000,16,0x3)),data(800)));
 cases.set('ext-51.wav',riff(chunk('fmt ',extensible(6,48000,24,0x3f)),data(18*30)));
 cases.set('ext-51side.wav',riff(chunk('fmt ',extensible(6,32000,16,0x60f)),data(12*30)));
 cases.set('ext-unnamed.wav',riff(chunk('fmt ',extensible(3,8000,16,0x80003)),data(6*30)));
 cases.set('ext-mask-mismatch.wav',riff(chunk('fmt ',extensible(3,8000,16,0x3)),data(6*30)));
 cases.set('ext-mask-zero.wav',riff(chunk('fmt ',extensible(2,8000,16,0)),data(4*30)));
 cases.set('ext-float.wav',riff(chunk('fmt ',extensible(2,44100,32,0x3,3)),data(8*40)));
 cases.set('ext-alaw.wav',riff(chunk('fmt ',extensible(1,8000,8,0x4,6)),data(90)));
 cases.set('fact-ignored.wav',riff(chunk('fmt ',s16()),chunk('fact',le32(5)),data(400)));
 cases.set('junk-first.wav',riff(chunk('JUNK',new Uint8Array(28)),chunk('fmt ',s16(1,16000)),data(320)));
 cases.set('data-before-fmt.wav',riff(data(400),chunk('fmt ',s16())));
 cases.set('second-fmt-ignored.wav',riff(chunk('fmt ',s16()),chunk('fmt ',s16(1,44100)),data(400)));
 cases.set('odd-data-padded.wav',riff(chunk('fmt ',fmt({tag:1,channels:1,rate:8000,bits:8})),data(101),info(['INAM','after'])));
 cases.set('info-before-data.wav',riff(chunk('fmt ',s16()),info(['INAM','Title'],['IART','Artist'],['ICMT','Comment'],['ISFT','Lavf'],['IENG','Engineer'],['ITRK','7']),data(400)));
 cases.set('info-footer.wav',riff(chunk('fmt ',s16()),data(400),info(['ICRD','2026'],['IGNR','Rock'])));
 cases.set('info-duplicates.wav',riff(chunk('fmt ',s16()),info(['INAM','first'],['IART','a'],['INAM','second'],['ICOP','c']),data(400)));
 cases.set('info-case-conv.wav',riff(chunk('fmt ',s16()),info(['inam','lower'],['Iart','mixed'],['IPRT','3'],['ITRK','4']),data(400)));
 cases.set('info-invalid-utf8.wav',riff(chunk('fmt ',s16()),info(['INAM',Uint8Array.of(0x41,0xff,0x42,0xc3,0x28,0xe2,0x82,0x00)],['IART',Uint8Array.of(0xed,0xa0,0x80,0x43,0xf8,0x88,0x80,0x80,0x80,0x00)]),data(400)));
 cases.set('info-escapes.wav',riff(chunk('fmt ',s16()),info(['ICMT','q"b\\\\s\tt\nn\x01\x7f/']),data(400)));
 cases.set('info-embedded-nul.wav',riff(chunk('fmt ',s16()),info(['INAM',Uint8Array.of(0x61,0x62,0,0x63,0x64,0)]),data(400)));
 cases.set('info-empty-value.wav',riff(chunk('fmt ',s16()),info(['INAM',Uint8Array.of(0)],['IART','x']),data(400)));
 cases.set('info-zero-code.wav',riff(chunk('fmt ',s16()),chunk('LIST',concat(ascii('INFO'),new Uint8Array(8),chunk('INAM',concat(ascii('z'),Uint8Array.of(0)))) ),data(400)));
 cases.set('list-not-info.wav',riff(chunk('fmt ',s16()),chunk('LIST',concat(ascii('adtl'),chunk('labl',le32(1)))),data(400)));
 cases.set('lowercase-list.wav',riff(chunk('fmt ',s16()),chunk('list',concat(ascii('INFO'),chunk('INAM',concat(ascii('lower list'),Uint8Array.of(0))))),data(400)));
 cases.set('unknown-chunk.wav',riff(chunk('fmt ',s16()),chunk('abcd',samples(13,5)),data(400)));
 {const body=riff(chunk('fmt ',s16()),data(4000));cases.set('truncated-data.wav',body.subarray(0,body.length-1001));}
 {const body=riff(chunk('fmt ',s16()),chunk('fact',le32(1000)),data(4000));cases.set('truncated-fact.wav',body.subarray(0,body.length-1001));}
 {const body=riff(chunk('fmt ',s16(2,8000)),chunk('fact',le32(2000)),data(4000));cases.set('truncated-fact-channels.wav',body.subarray(0,body.length-1001));}
 {const body=riff(chunk('fmt ',s16()),chunk('fact',le32(10)),data(4000));cases.set('truncated-fact-wrong.wav',body.subarray(0,body.length-1001));}
 cases.set('riff-size-wrong.wav',(()=>{const b=riff(chunk('fmt ',s16()),data(400));b.set(le32(4),4);return b;})());
 cases.set('missing-data.wav',riff(chunk('fmt ',s16())));
 cases.set('missing-fmt.wav',riff(chunk('JUNK',new Uint8Array(30)),data(400)));
 cases.set('short-list.wav',riff(chunk('fmt ',s16()),chunk('LIST',ascii('IN')),data(400)));
 cases.set('zero-rate.wav',riff(chunk('fmt ',fmt({tag:1,channels:2,rate:0,bits:16,byteRate:0})),data(400)));
 cases.set('fmt-too-short.wav',riff(chunk('fmt ',s16().subarray(0,12)),data(400)));
 return cases;
}
/** Requests the port must refuse: unsupported codecs, chunks and layouts. */
export function refusedWavCases():Map<string,Uint8Array>{
 const s16=fmt({tag:1,channels:2,rate:8000,bits:16}),data=chunk('data',samples(400,3));
 const cases=new Map<string,Uint8Array>();
 cases.set('ima.wav',riff(chunk('fmt ',fmt({tag:0x11,channels:1,rate:8000,bits:4,blockAlign:256,cbSize:2,extra:le16(505)})),data));
 cases.set('bext.wav',riff(chunk('fmt ',s16),chunk('bext',new Uint8Array(602)),data));
 cases.set('cue.wav',riff(chunk('fmt ',s16),chunk('cue ',concat(le32(0))),data));
 cases.set('id3.wav',riff(chunk('fmt ',s16),chunk('id3 ',new Uint8Array(10)),data));
 cases.set('valid-bits.wav',riff(chunk('fmt ',extensible(2,8000,32,3,1,24)),data));
 cases.set('bits12.wav',riff(chunk('fmt ',fmt({tag:1,channels:1,rate:8000,bits:12})),data));
 cases.set('block-align.wav',riff(chunk('fmt ',fmt({tag:1,channels:2,rate:8000,bits:16,blockAlign:6})),data));
 cases.set('spdif.wav',riff(chunk('fmt ',s16),chunk('data',concat(new Uint8Array(16),Uint8Array.of(0x72,0xf8,0x1f,0x4e,1,0,0,8),new Uint8Array(376)))));
 cases.set('rifx.wav',concat(ascii('RIFX'),le32(4),ascii('WAVE'),new Uint8Array(40)));
 cases.set('unknown-size-data.wav',riff(chunk('fmt ',s16),chunk('data',samples(400,3),0xffffffff)));
 return cases;
}

const be24=(v:number)=>Uint8Array.of((v>>>16)&255,(v>>>8)&255,v&255);
/** Rewrites the metadata of a Native-encoded FLAC file: blocks are [type, payload] pairs placed before its frames. */
export function rebuildFlac(source:Uint8Array,blocks:readonly (readonly [number,Uint8Array])[]):Uint8Array{
 let at=4,last=false;while(!last){last=(source[at]!&0x80)!==0;at+=4+((source[at+1]!<<16)|(source[at+2]!<<8)|source[at+3]!);}
 const streamInfo=source.subarray(8,42),frames=source.subarray(at);
 const list:(readonly [number,Uint8Array])[]=blocks.map(([type,payload])=>type===0&&payload.length===0?[0,streamInfo]:[type,payload]);
 return concat(ascii('fLaC'),...list.map(([type,payload],i)=>concat(Uint8Array.of((i===list.length-1?0x80:0)|type),be24(payload.length),payload)),frames);
}
export function vorbisComment(vendor:string,entries:readonly (string|Uint8Array)[]):Uint8Array{
 const enc=(v:string|Uint8Array)=>typeof v==='string'?new TextEncoder().encode(v):v;
 return concat(le32(enc(vendor).length),enc(vendor),le32(entries.length),...entries.map(e=>concat(le32(enc(e).length),enc(e))));
}
export const streamInfoWith=(source:Uint8Array,patch:(info:Uint8Array)=>void)=>{const info=source.slice(8,42);patch(info);return info;};

export interface NativeProbe {readonly status:number;readonly stdout:Buffer;readonly stderr:string}
/** Runs the pinned Native ffprobe in `cwd` so relative names print exactly as given. */
export function nativeProbe(cwd:string,args:readonly string[]):NativeProbe{
 const result=spawnSync(nativeFfprobe,[...args],{cwd,timeout:20000,maxBuffer:16<<20});
 if(result.error)throw result.error;
 return {status:result.status!,stdout:result.stdout,stderr:result.stderr.toString('latin1')};
}
/** Native's demuxer-context lines carry a heap address; the port prints 0x0. */
export const normalizeAddresses=(text:string)=>text.replace(/ @ 0x[0-9a-f]+\]/g,' @ ADDR]');
export function nativeEncode(directory:string,name:string,args:readonly string[]):Uint8Array{
 execFileSync(nativeFfmpeg,['-v','error','-y',...args,join(directory,name)],{timeout:20000,stdio:'pipe'});
 return new Uint8Array(readFileSync(join(directory,name)));
}
export const writeFixture=(directory:string,name:string,bytes:Uint8Array)=>writeFileSync(join(directory,name),bytes);
