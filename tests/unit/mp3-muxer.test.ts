import {expect,it} from 'vitest';
import {ExecutionError} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {id3v1Genres} from '@edge-ffmpeg/containers';
import {Mp3Muxer,Mp3MuxError,writeId3v2,id3v1Tag,crc16AnsiLe,bytesToByteString,utf8ByteString} from '../../packages/avformat/src/mp3-mux.js';
import {mp3OutputFormat,mp3OutputMetadata,mp3OutputRequested,preflightMp3Output} from '../../packages/avformat/src/mp3-output.js';
import {Dict} from '../../packages/avformat/src/ffprobe/dict.js';

// ---- Independent naive restatements (bitwise CRC, hand-assembled frames), not the port's tables and sinks. ----
/** CRC-16/ARC bit by bit (reflected polynomial 0x8005, zero initial value). */
function naiveCrc16(data:Uint8Array,length=data.length,initial=0):number{let crc=initial;for(let i=0;i<length;i++){crc^=data[i]!;for(let bit=0;bit<8;bit++)crc=crc&1?(crc>>>1)^0xa001:crc>>>1;}return crc;}
const ascii=(text:string)=>[...text].map(c=>c.charCodeAt(0));
const syncsafe=(v:number)=>[v>>>21&127,v>>>14&127,v>>>7&127,v&127];
/** An ID3v2.4 tag of UTF-8 text frames (encoding byte 3, NUL-terminated) and 10 bytes of padding. */
function naiveId3v24(frames:readonly [string,string][]):Uint8Array{
 const body:number[]=[];
 for(const [id,text] of frames){const payload=[3,...new TextEncoder().encode(text),0];body.push(...ascii(id),...syncsafe(payload.length),0,0,...payload);}
 body.push(...new Array(10).fill(0));
 return Uint8Array.from([...ascii('ID3'),4,0,0,...syncsafe(body.length),...body]);
}
/** MPEG-1 layer III frame of `kbps` at 44.1 kHz stereo, no padding, no CRC (header then zero payload). */
function frame(kbps:number,rate=44100):Uint8Array{
 const rates=[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320],index=rates.indexOf(kbps),size=Math.floor(144*kbps*1000/rate);
 const out=new Uint8Array(size);out.set([0xff,0xfb,(index<<4)|((rate===44100?0:rate===48000?1:2)<<2),0x00]);return out;
}
/** lame's VbrTag.c bag table and TOC, restated with plain arrays. */
function naiveToc(sizes:readonly number[],firstSize:number):{toc:number[];total:number}{
 let want=1,seen=0,total=firstSize;let bags:number[]=[];
 for(const size of sizes){total+=size;seen++;if(seen===want){bags.push(total);seen=0;if(bags.length===400){bags=bags.filter((_,i)=>i%2===1);want*=2;}}}
 const toc=[0];for(let i=1;i<100;i++){const j=Math.floor(i*bags.length/100);toc.push(Math.min(Math.floor(256*(bags[j]??0)/total),255));}
 return {toc,total};
}
const options=(overrides:Partial<ConstructorParameters<typeof Mp3Muxer>[0]>={})=>({id3v2Version:4 as const,writeId3v1:false,writeXing:true,metadata:new Dict(),streamEncoder:null,sampleRate:44100,channels:2,bitRate:128000,replayGain:null,...overrides});

it('computes AV_CRC_16_ANSI_LE like a bitwise CRC-16/ARC, continuing a running value',()=>{
 const data=Uint8Array.from({length:777},(_,i)=>(i*131+7)&255);
 expect(crc16AnsiLe(0,data)).toBe(naiveCrc16(data));
 expect(crc16AnsiLe(crc16AnsiLe(0,data.subarray(0,300)),data.subarray(300))).toBe(naiveCrc16(data));
 expect(crc16AnsiLe(0,data,190)).toBe(naiveCrc16(data,190));
 expect(crc16AnsiLe(0,Uint8Array.from(ascii('123456789')))).toBe(0xbb3d);
});

it('writes ID3v2.4 UTF-8 text frames, generic key conversion and TXXX like a hand-assembled tag',()=>{
 const dict=new Dict();for(const [k,v] of [['title','Song'],['artist','Ünï'],['date','2024'],['custom','x'],['encoder','Lavf63.1.102']] as const)dict.set(utf8ByteString(k),utf8ByteString(v));
 const state={dict},warnings:string[]=[];
 const tag=writeId3v2(4,state,warnings);
 const txxxPayload=[3,...ascii('custom'),0,...ascii('x'),0];
 const expected=naiveId3v24([['TIT2','Song'],['TPE1','Ünï'],['TDRC','2024']]);
 // TXXX and TSSE follow the converted entries in dictionary order.
 const body=[...expected.subarray(10,expected.length-10),...ascii('TXXX'),...syncsafe(txxxPayload.length),0,0,...txxxPayload];
 const tsse=[3,...ascii('Lavf63.1.102'),0];body.push(...ascii('TSSE'),...syncsafe(tsse.length),0,0,...tsse,...new Array(10).fill(0));
 expect([...tag]).toEqual([...ascii('ID3'),4,0,0,...syncsafe(body.length),...body]);
 expect(warnings).toEqual([]);
 // s->metadata is converted in place: the ID3v1 writer sees the frame ids.
 expect(state.dict.entries.map(entry=>entry.key)).toEqual(['TIT2','TPE1','TDRC','custom','TSSE']);
});

it('writes ID3v2.3 with ISO-8859 for ASCII and UTF-16LE+BOM otherwise, 32-bit frame sizes and the split date',()=>{
 const dict=new Dict();dict.set('date','2020-12-31');dict.set('title',utf8ByteString('日本\u{1F600}'));dict.set('k','plain');
 const state={dict},tag=writeId3v2(3,state,[]);
 expect(bytesToByteString(tag.subarray(0,5))).toBe('ID3\x03\x00');
 expect(state.dict.entries.map(entry=>[entry.key,entry.value])).toEqual([['TYER','2020'],['TDAT','3112'],['TIT2',utf8ByteString('日本\u{1F600}')],['k','plain']]);
 const frames:{id:string;payload:number[]}[]=[];
 for(let at=10;at<tag.length&&tag[at];){const id=bytesToByteString(tag.subarray(at,at+4)),size=(tag[at+4]!<<24|tag[at+5]!<<16|tag[at+6]!<<8|tag[at+7]!)>>>0;frames.push({id,payload:[...tag.subarray(at+10,at+10+size)]});at+=10+size;}
 expect(frames.map(entry=>entry.id)).toEqual(['TYER','TDAT','TIT2','TXXX']);
 expect(frames[0]!.payload).toEqual([0,...ascii('2020'),0]);
 // U+65E5 U+672C, then the surrogate pair of U+1F600, little endian after the BOM, and a 16-bit terminator.
 expect(frames[2]!.payload).toEqual([1,0xff,0xfe,0xe5,0x65,0x2c,0x67,0x3d,0xd8,0x00,0xde,0,0]);
 expect(frames[3]!.payload).toEqual([0,...ascii('k'),0,...ascii('plain'),0]);
 // Invalid UTF-8 is skipped with avio_put_str16le's logged error.
 const bad=new Dict();bad.set('title','A\xffB\xc3');const warnings:string[]=[];const out=writeId3v2(3,{dict:bad},warnings);
 expect([...out.subarray(20,20+9)]).toEqual([1,0xff,0xfe,0x41,0,0x42,0,0,0]);
 expect(warnings.length).toBe(2);
});

it('writes PRIV frames with \\x escapes and fails on an invalid escape',()=>{
 const dict=new Dict();dict.set('id3v2_priv.owner','\\x00a\\xFF');
 const tag=writeId3v2(4,{dict},[]);
 expect([...tag.subarray(10,10+10+9)]).toEqual([...ascii('PRIV'),0,0,0,9,0,0,...ascii('owner'),0,0,0x61,0xff]);
 const broken=new Dict();broken.set('id3v2_priv.o','\\xZZ');
 expect(()=>writeId3v2(4,{dict:broken},[])).toThrow(Mp3MuxError);
 expect(()=>writeId3v2(4,{dict:broken},[])).toThrow("Invalid escape '\\xZZ' in metadata tag 'id3v2_priv.o'.");
});

it('creates the ID3v1 tag field by field, with atoi tracks and the genre table',()=>{
 expect(id3v1Genres.length).toBe(192);
 const dict=new Dict();for(const [k,v] of [['TIT2','T'.repeat(40)],['TPE1','Artist'],['TALB','Album'],['TDRC','2024-01'],['comment','C'.repeat(40)],['TRCK','300'],['TCON','hip-hop']] as const)dict.set(k,v);
 const tag=id3v1Tag(dict)!,expected=new Uint8Array(128);
 expected.set(ascii('TAG'));expected.set(ascii('T'.repeat(30)),3);expected.set(ascii('Artist'),33);expected.set(ascii('Album'),63);expected.set(ascii('2024'),93);
 expected.set(ascii('C'.repeat(28)),97);expected[125]=0;expected[126]=300&255;expected[127]=7;
 expect([...tag]).toEqual([...expected]);
 // Only the comment key survives without the ID3v2 conversion; no field at all gives no tag.
 const generic=new Dict();generic.set('title','x');generic.set('comment','c');
 const only=id3v1Tag(generic)!;expect(only[3]).toBe(0);expect(bytesToByteString(only.subarray(97,98))).toBe('c');expect(only[127]).toBe(255);
 const none=new Dict();none.set('title','x');expect(id3v1Tag(none)).toBeNull();
 const odd=new Dict();odd.set('TRCK','  -1x');odd.set('TCON','Nope');const t=id3v1Tag(odd)!;expect(t[126]).toBe(255);expect(t[127]).toBe(255);
});

it('writes the Info frame, frame counts, TOC, music length, CRCs and LAME delay/padding like a restated VbrTag.c',()=>{
 const frames=Array.from({length:1300},()=>frame(128));
 const muxer=new Mp3Muxer(options({metadata:new Dict()}));
 muxer.account(frames[0]!,{skipSamples:1105,discardPadding:0});
 for(let i=1;i<frames.length-1;i++)muxer.account(frames[i]!,null);
 muxer.account(frames.at(-1)!,{skipSamples:0,discardPadding:300});
 muxer.finish();
 const header=muxer.header(),id3Length=10+10,xing=header.subarray(id3Length);
 expect(header.length).toBe(id3Length+417);
 // The dummy header: 128 kbps (index 9) fits the 156-byte tag at offset 36.
 expect([...xing.subarray(0,4)]).toEqual([0xff,0xfb,0x90,0x00]);
 const at=36;
 expect(bytesToByteString(xing.subarray(at,at+4))).toBe('Info');
 const view=new DataView(xing.buffer,xing.byteOffset,xing.byteLength);
 expect(view.getUint32(at+4)).toBe(15);expect(view.getUint32(at+8)).toBe(1300);
 const sizes=frames.map(entry=>entry.length),restated=naiveToc(sizes,417);
 expect(view.getUint32(at+12)).toBe(restated.total);
 expect([...xing.subarray(at+16,at+116)]).toEqual(restated.toc);
 expect(bytesToByteString(xing.subarray(at+120,at+129))).toBe('Lavf\0\0\0\0\0');
 expect([xing[at+141],xing[at+142],xing[at+143]]).toEqual([(576<<12|829)>>>16&255,(576<<12|829)>>>8&255,(576<<12|829)&255]);
 const all=new Uint8Array(sizes.reduce((a,b)=>a+b,0));let offset=0;for(const entry of frames){all.set(entry,offset);offset+=entry.length;}
 expect(view.getUint32(at+148)).toBe(417+all.length);
 expect(view.getUint16(at+152)).toBe(naiveCrc16(all));
 expect(view.getUint16(at+154)).toBe(naiveCrc16(xing,190));
});

it('marks variable bit rates as Xing, writes ReplayGain and the stream encoder string, and honours -write_xing 0',()=>{
 const muxer=new Mp3Muxer(options({id3v2Version:0,streamEncoder:'Lavc libmp3lame',replayGain:{trackGain:-59000,trackPeak:50000,albumGain:12345},bitRate:100000}));
 for(const kbps of [128,96,128,320])muxer.account(frame(kbps),null);
 muxer.finish();
 const xing=muxer.header(),at=36,view=new DataView(xing.buffer,xing.byteOffset,xing.byteLength);
 // The closest bit rate to 100 kb/s is 96 kb/s (index 7).
 expect(xing[2]!>>4).toBe(7);
 expect(bytesToByteString(xing.subarray(at,at+4))).toBe('Xing');
 expect(bytesToByteString(xing.subarray(at+120,at+129))).toBe('Lavf lame');
 expect(view.getUint32(at+131)).toBe(Math.round(50000*(1<<23)/100000));
 expect(view.getUint16(at+135)).toBe(5|1<<9|1<<13);
 expect(view.getUint16(at+137)).toBe(1|1<<14);
 const disabled=new Mp3Muxer(options({writeXing:false,id3v2Version:0}));disabled.account(frame(128),null);disabled.finish();
 expect(disabled.header().length).toBe(0);
 // Packets shorter than 4 bytes are written but not counted; an invalid header is counted with a warning.
 const odd=new Mp3Muxer(options({id3v2Version:0}));odd.account(new Uint8Array(3),null);odd.account(Uint8Array.from([1,2,3,4,5]),null);odd.finish();
 expect(odd.warnings).toEqual(['Audio packet of size 5 (starting with 01020304...) is invalid, writing it anyway.']);
 expect(new DataView(odd.header().buffer).getUint32(36+8)).toBe(1);
 // MPEG-2 mono uses the 9-byte side info offset (xing_offset 13).
 const lsf=new Mp3Muxer(options({id3v2Version:0,sampleRate:22050,channels:1,bitRate:32000}));lsf.finish();
 expect(bytesToByteString(lsf.header().subarray(13,17))).toBe('Info');
});

it('builds the output metadata like copy_meta, of_add_metadata and init_muxer',()=>{
 const input:[string,string][]=[['encoder','LAME'],['title','T'],['creation_time','x'],['duration','5'],['comment','c']];
 const base={metadataMaps:[] as ('0'|'-1')[],metadata:[] as {target:'global'|'stream';key:string;value:string|null}[],bitexact:false,recordingTime:null as bigint|null};
 // The encoder entry replaced in place moves the last entry into its slot.
 expect(mp3OutputMetadata(base,input,[]).format.entries.map(entry=>entry.key)).toEqual(['duration','title','comment','encoder']);
 expect(mp3OutputMetadata({...base,recordingTime:1n},input,[]).format.entries.map(entry=>entry.key)).toEqual(['comment','title','encoder']);
 expect(mp3OutputMetadata({...base,bitexact:true},input,[]).format.entries.map(entry=>entry.key)).toEqual(['duration','title','comment']);
 // -map_metadata 0 keeps creation_time and duration; -1 drops the input global and stream metadata.
 expect(mp3OutputMetadata({...base,metadataMaps:['0']},input,[['encoder','LAME3']]).format.get('creation_time')).toBe('x');
 const none=mp3OutputMetadata({...base,metadataMaps:['-1']},input,[['encoder','LAME3']]);
 expect(none.format.entries.map(entry=>entry.key)).toEqual(['encoder']);expect(none.stream.get('encoder')).toBeNull();
 // encoder-* entries are removed after the encoder entry, skipping the entry moved into a removed slot.
 const removal=mp3OutputMetadata({...base,metadata:[{target:'global',key:'encoder-a',value:'1'},{target:'global',key:'encoder-b',value:'2'},{target:'global',key:'z',value:'3'},{target:'global',key:'encoder-c',value:'4'}]},[],[]);
 expect(removal.format.entries.map(entry=>entry.key)).toEqual(['encoder','encoder-c','z']);
});

it('resolves mp3 outputs and refuses unported requests before any I/O',()=>{
 expect(mp3OutputFormat({url:'/a.MP3',options:[]})).toBe(true);
 expect(mp3OutputFormat({url:'/a.bin',options:[{name:'-f',value:'mp3'}]})).toBe(true);
 expect(mp3OutputFormat({url:'/a.mp3',options:[{name:'-f',value:'mp2'}]})).toBe(false);
 expect(mp3OutputRequested(parseArgv(['-i','/a.mp3','/b.wav']))).toBe(false);
 const plan=(args:string[])=>preflightMp3Output(parseArgv(args));
 const refusal=(args:string[],pattern:RegExp)=>{let error:unknown;try{plan(args);}catch(caught){error=caught;}expect(error,args.join(' ')).toBeInstanceOf(ExecutionError);expect((error as Error).message).toMatch(pattern);};
 refusal(['-i','/a.mp3','-c','copy','-f','mp3','pipe:1'],/absolute normalized/);
 refusal(['-f','wav','-i','/a.wav','-c','copy','/b.mp3'],/not -f wav/);
 refusal(['-ss','1','-i','/a.mp3','-c','copy','/b.mp3'],/Input seeking/);
 refusal(['-i','/a.mp3','-c','copy','-to','1','/b.mp3'],/-to/);
 refusal(['-i','/a.mp3','-c','copy','-map_metadata','0:s:0','/b.mp3'],/metadata mapping/);
 refusal(['-i','/a.mp3','-c','copy','-metadata:c:0','a=b','/b.mp3'],/metadata specifier/);
 refusal(['-i','/a.mp3','-c','copy','-fflags','+genpts','/b.mp3'],/-fflags/);
 refusal(['-i','/a.mp3','-c','copy','-metadata','novalue','/b.mp3'],/No '=' character/);
 refusal(['-i','/a.mp3','/a.mp3'],/must differ/);
 // AVOptions: av_opt_set_dict2 order and the first failure; values parse like set_string_number/set_string_bool.
 expect(plan(['-i','/a.mp3','-c','copy','-id3v2_version','3','-write_id3v1','on','-write_xing','no','/b.mp3'])).toMatchObject({id3v2Version:3,writeId3v1:true,writeXing:false,optionFailure:null});
 expect(plan(['-i','/a.mp3','-c','copy','-id3v2_version','2.5','/b.mp3']).id3v2Version).toBe(2);
 expect(plan(['-i','/a.mp3','-c','copy','-id3v2_version','3.5','/b.mp3']).id3v2Version).toBe(4);
 expect(plan(['-i','/a.mp3','-c','copy','-id3v2_version','9','/b.mp3']).optionFailure).toEqual({logged:["Value 9.000000 for parameter 'id3v2_version' out of range [0 - 4]",'Error setting option id3v2_version to value 9.'],reason:'Result too large',exitCode:222});
 expect(plan(['-i','/a.mp3','-c','copy','-write_xing','x','-id3v2_version','9','/b.mp3']).optionFailure?.logged[0]).toBe('Unable to parse "write_xing" option value "x" as boolean');
 expect(plan(['-i','/a.mp3','-c','copy','-metadata','k=','-metadata:s:a:0','encoder=E','/b.mp3']).metadata).toEqual([{target:'global',key:'k',value:null},{target:'stream',key:'encoder',value:'E'}]);
 expect(plan(['-i','/a.mp3','-c','copy','-t','1.5','-ss','0.25','-frames:a','4','/b.mp3'])).toMatchObject({recordingTime:1500000n,startTime:250000n,frames:4n});
});
