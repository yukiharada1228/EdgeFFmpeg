import {describe,expect,it} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {ApeDecodeError,ApeDecoder,APE_BLOCKS_PER_LOOP,scalarproductAndMaddInt16} from '@edge-ffmpeg/avcodec';
import type {ApeDecodedFrame} from '@edge-ffmpeg/avcodec';
import {ApeContainerError,apeProbeScore,openApeDemux} from '@edge-ffmpeg/containers';
import type {ApeDemux} from '@edge-ffmpeg/containers';
import {ExecutionError} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {firstFilteredFrame,planApeCommand} from '../../packages/avformat/src/ape-decode.js';
import {flacEncodedHeader} from '../../packages/containers/src/flac/encode-mux.js';
import {APE_SIGNAL_CASES,apeSignal} from '../helpers/ape-signal.js';

const fixtureDir='tests/fixtures/ape',fateDir=join(fixtureDir,'fate');
const handle=(data:Uint8Array)=>Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+Math.min(length,997));}});
const open=(data:Uint8Array)=>openApeDemux(handle(data),{maxReadBytes:4096,maxPacketBytes:1<<24,maxFrames:1<<20});
let seed=0x9e3779b9;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const int16=()=>Math.floor(random()*65536)-32768;

/** Every decoded frame of a file, as ape_decode_frame calls produce them packet by packet. */
async function decodeAll(demux:ApeDemux):Promise<{frames:ApeDecodedFrame[];perPacket:number[][];errors:number}>{
 const decoder=new ApeDecoder({extradata:demux.stream.extradata,channels:demux.stream.channels,bitsPerCodedSample:demux.stream.bitsPerCodedSample});
 const frames:ApeDecodedFrame[]=[],perPacket:number[][]=[];let errors=0;
 for await(const packet of demux.packets()){
  const sizes:number[]=[];perPacket.push(sizes);
  for(;;){const step=decoder.decode(packet.data);if(step.error){errors++;break;}if(step.frame){frames.push(step.frame);sizes.push(step.frame.samples);}if(step.done)break;}
 }
 return {frames,perPacket,errors};
}

describe('lossless_audiodsp scalarproduct_and_madd_int16',()=>{
 it('matches a naive restatement: the uint32 dot product of v1 and v2, then v1 += mul * v3 stored as int16',()=>{
  for(let trial=0;trial<300;trial++){
   const order=[16,32,64,256,1280][trial%5]!,mul=[-1,0,1,-32768,32767][trial%5]!;
   // One buffer as the filter holds them: coeffs [0, order), then v2 and v3 regions after it.
   const buf=new Int16Array(order*3);for(let i=0;i<buf.length;i++)buf[i]=trial%7===0?(i%2?32767:-32768):int16();
   const copy=Int16Array.from(buf);
   let expected=0n;
   for(let i=0;i<order;i++)expected+=BigInt(copy[i]!)*BigInt(copy[order*2+i]!);
   const naive=Int16Array.from(copy);for(let i=0;i<order;i++)naive[i]=Number(BigInt.asIntN(16,BigInt(copy[i]!)+BigInt(mul)*BigInt(copy[order+i]!)));
   const result=scalarproductAndMaddInt16(buf,0,order*2,order,order,mul);
   expect(result).toBe(Number(BigInt.asIntN(32,expected)));
   expect(Array.from(buf)).toEqual(Array.from(naive));
  }
 });
});

describe('ape demuxer',()=>{
 it('ape_probe scores MAC with supported versions 100, others 25, anything else 0',()=>{
  const head=(version:number)=>Uint8Array.of(0x4d,0x41,0x43,0x20,version&255,version>>8);
  expect(apeProbeScore(head(3800))).toBe(100);expect(apeProbeScore(head(3990))).toBe(100);
  expect(apeProbeScore(head(3799))).toBe(25);expect(apeProbeScore(head(3991))).toBe(25);expect(apeProbeScore(head(0))).toBe(25);
  expect(apeProbeScore(Uint8Array.of(0x4d,0x41,0x43,0x21,0xa6,0x0e))).toBe(0);expect(apeProbeScore(Uint8Array.of(0x4d,0x41,0x43))).toBe(0);
 });
 it('parses every fixture header, seek table and bit table like an independent reading of ape.c',async()=>{
  const files=[...readdirSync(fixtureDir).filter(name=>name.endsWith('.ape')).map(name=>join(fixtureDir,name)),...readdirSync(fateDir).filter(name=>name.endsWith('.ape')).map(name=>join(fateDir,name))];
  expect(files.length).toBe(38);
  for(const file of files){
   const bytes=readFileSync(file),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),demux=await open(bytes);
   const version=view.getInt16(4,true);
   let at:number,seek:number,total:number,final:number,blocks:number,bps:number,channels:number,rate:number,level:number,flags:number,first:number,wavtail:number;
   if(version>=3980){
    const descriptor=view.getUint32(8,true),header=view.getUint32(12,true);seek=view.getUint32(16,true);const wavheader=view.getUint32(20,true);wavtail=view.getUint32(32,true);
    at=descriptor;level=view.getUint16(at,true);flags=view.getUint16(at+2,true);blocks=view.getUint32(at+4,true);final=view.getUint32(at+8,true);total=view.getUint32(at+12,true);bps=view.getUint16(at+16,true);channels=view.getUint16(at+18,true);rate=view.getUint32(at+20,true);
    at+=24;first=descriptor+header+seek+wavheader;
   }else{
    level=view.getUint16(6,true);flags=view.getUint16(8,true);channels=view.getUint16(10,true);rate=view.getUint32(12,true);const wavheader=view.getUint32(16,true);wavtail=view.getUint32(20,true);total=view.getUint32(24,true);final=view.getUint32(28,true);
    let header=32;at=32;if(flags&4){at+=4;header+=4;}
    if(flags&16){seek=view.getUint32(at,true)*4;at+=4;header+=4;}else seek=total*4;
    bps=flags&1?8:flags&8?24:16;blocks=version>=3950?294912:version>=3900||level>=4000?73728:9216;
    if(!(flags&32))at+=wavheader;
    first=header+seek+wavheader+(version<3810?total:0);
   }
   expect(demux.stream,file).toMatchObject({fileVersion:version,compressionType:level,formatFlags:flags,blocksPerFrame:blocks,finalFrameBlocks:final,totalFrames:total,bitsPerCodedSample:bps,channels,sampleRate:rate});
   expect(demux.stream.durationSamples).toBe(BigInt(total-1)*BigInt(blocks)+BigInt(final));
   // Positions from the seek table, aligned down to 4 bytes from the first frame (the skip), sizes rounded up to 4.
   const pos=[first],skip=[0];for(let i=1;i<total;i++){pos.push(view.getUint32(at+i*4,true));skip.push((pos[i]!-pos[0]!)&3);}
   const sizes=pos.map((p,i)=>i+1<total?pos[i+1]!-p:(()=>{let s=bytes.length-p-wavtail;s-=s&3;return s>0?s:final*8;})());
   const bits=version<3810?Array.from(bytes.subarray(at+seek,at+seek+total)):null;
   for(let i=0;i<total;i++){
    let size=sizes[i]!+skip[i]!;size=(size+3)&~3;if(bits&&i+1<total&&bits[i+1])size+=4;
    expect(demux.frames[i],`${file} frame ${i}`).toEqual({pos:BigInt(pos[i]!-skip[i]!),size,nblocks:i+1<total?blocks:final,skip:bits?(skip[i]!<<3)+bits[i]!:skip[i]!,pts:BigInt(i*blocks)});
   }
  }
 });
 it('seeks like av_index_search_timestamp with AVSEEK_FLAG_BACKWARD and builds nblocks/skip packets',async()=>{
  const bytes=readFileSync(join(fixtureDir,'s16-frames-c2000.ape')),demux=await open(bytes);
  expect(demux.frames.length).toBe(3);
  for(let trial=0;trial<200;trial++){
   const timestamp=BigInt(Math.floor(random()*400000)-20000);
   let naive=-1;for(let i=0;i<demux.frames.length;i++)if(demux.frames[i]!.pts<=timestamp)naive=i;
   expect(demux.seekFrame(timestamp)).toBe(naive);
  }
  let total=0n,index=0;
  for await(const packet of demux.packets()){
   const view=new DataView(packet.data.buffer,packet.data.byteOffset);
   expect(view.getUint32(0,true)).toBe(packet.duration);expect(view.getUint32(4,true)).toBe(demux.frames[index]!.skip);
   expect(packet.pts).toBe(demux.frames[index]!.pts);expect(packet.frame).toBe(index);
   expect(packet.data.length).toBe(8+Math.min(demux.frames[index]!.size,bytes.length-Number(demux.frames[index]!.pos)));
   total+=BigInt(packet.duration);index++;
  }
  expect(total).toBe(demux.stream.durationSamples);
  const fromSecond=[];for await(const packet of demux.packets(2))fromSecond.push(packet.frame);
  expect(fromSecond).toEqual([2]);
 });
 it('reads APEv2 text items with av_dict_set semantics and refuses binary items, ID3v2 prefixes and unsupported versions',async()=>{
  const plain=readFileSync(join(fixtureDir,'s16-stereo-c2000.ape'));
  const item=(key:string,value:string,flags=0)=>{const v=Buffer.from(value,'latin1'),h=Buffer.alloc(8);h.writeUInt32LE(v.length,0);h.writeUInt32LE(flags,4);return Buffer.concat([h,Buffer.from(key+'\0','latin1'),v]);};
  const tag=(items:Buffer[],flags=0)=>{const body=Buffer.concat(items),f=Buffer.alloc(32);f.write('APETAGEX');f.writeUInt32LE(2000,8);f.writeUInt32LE(body.length+32,12);f.writeUInt32LE(items.length,16);f.writeUInt32LE(flags,20);return Buffer.concat([body,f]);};
  const demux=await open(Buffer.concat([plain,tag([item('A','1'),item('B','2'),item('a','3'),item('C','x\0y'),item('D','')])]));
  // "a" replaces "A": the last entry moves into its slot, then the new value is appended.
  expect(demux.metadata.entries).toEqual([{key:'B',value:'2'},{key:'a',value:'3'},{key:'C',value:'x'},{key:'D',value:''}]);
  expect((await open(Buffer.concat([plain,tag([item('A','1')],1<<29)]))).messages).toEqual(['APE Tag is a header']);
  await expect(open(Buffer.concat([plain,tag([item('Cover Art (Front)','a.jpg\0xx',2)])]))).rejects.toThrow(/Binary APE tag items/);
  await expect(open(Buffer.concat([Buffer.from('ID3\x04\0\0\0\0\0\0','latin1'),plain]))).rejects.toThrow(/ID3v2/);
  const future=Uint8Array.from(plain);future[4]=0x97;
  await expect(open(future)).rejects.toMatchObject({code:'patch-welcome',message:'Unsupported file version - 3.99'});
  const none=Uint8Array.from(plain);new DataView(none.buffer).setUint32(64,0,true);
  await expect(open(none)).rejects.toThrow(new ApeContainerError('einval','No frames in the file!'));
 });
});

describe('ape decoder',()=>{
 const extradata=(version:number,level:number,flags=0)=>{const bytes=new Uint8Array(6),view=new DataView(bytes.buffer);view.setUint16(0,version,true);view.setUint16(2,level,true);view.setUint16(4,flags,true);return bytes;};
 it('refuses the streams ape_decode_init refuses, with its messages',()=>{
  const make=(config:Partial<{extradata:Uint8Array;channels:number;bitsPerCodedSample:number}>)=>()=>new ApeDecoder({extradata:extradata(3990,2000),channels:2,bitsPerCodedSample:16,...config});
  expect(make({extradata:new Uint8Array(5)})).toThrow('Incorrect extradata');
  expect(make({channels:3})).toThrow('Only mono and stereo is supported');
  expect(make({bitsPerCodedSample:32})).toThrow(new ApeDecodeError('32 bits per coded sample is not implemented','unsupported'));
  for(const level of [0,1500,6000])expect(make({extradata:extradata(3990,level)})).toThrow(`Incorrect compression level ${level}`);
  expect(make({extradata:extradata(3920,5000)})).toThrow('Incorrect compression level 5000');
  expect(new ApeDecoder({extradata:extradata(3930,5000),channels:1,bitsPerCodedSample:8}).sampleFormat).toBe('u8p');
  expect(new ApeDecoder({extradata:extradata(3990,1000),channels:2,bitsPerCodedSample:24}).sampleFormat).toBe('s32p');
 });
 it('reports the ape_decode_frame packet errors and drops the packet',()=>{
  const decoder=new ApeDecoder({extradata:extradata(3990,2000),channels:2,bitsPerCodedSample:16});
  const packet=(words:number[])=>{const bytes=new Uint8Array(words.length*4),view=new DataView(bytes.buffer);words.forEach((word,index)=>view.setUint32(index*4,word,true));return bytes;};
  expect(decoder.decode(new Uint8Array(7))).toEqual({frame:null,done:true,messages:['Packet is too small'],error:true});
  expect(decoder.decode(packet([10,4,0,0])).messages).toEqual(['Incorrect offset passed']);
  expect(decoder.decode(packet([0,0,0,0])).messages).toEqual(['Invalid sample count: 0.']);
  expect(decoder.decode(packet([268435448,0,0,0])).messages).toEqual(['Invalid sample count: 268435448.']);
  expect(decoder.decode(packet([10,0,0])).messages).toEqual(['Error reading frame header']);
  expect(decoder.decode(new Uint8Array(0))).toEqual({frame:null,done:true,messages:[],error:false});
  const odd=decoder.decode(Uint8Array.of(1,0,0,0,0,0,0,0,0x80,0,0,0,0,0,0,0,0,0,0,0,0,0));
  expect(odd.messages[0]).toBe('packet size is not a multiple of 4. extra bytes at the end will be skipped.');
 });
 it('decodes every encoder-made fixture to its lossless source signal, split into max_samples frames per packet',async()=>{
  for(const [index,[name,signal]] of APE_SIGNAL_CASES.entries()){
   const demux=await open(readFileSync(join(fixtureDir,name))),{frames,perPacket,errors}=await decodeAll(demux);
   expect(errors,name).toBe(0);
   // Each packet: 4608-sample frames, the last one shorter, summing to the packet's nblocks.
   demux.frames.forEach((frame,i)=>{const sizes=perPacket[i]!;expect(sizes.reduce((a,b)=>a+b,0),name).toBe(frame.nblocks);expect(sizes.slice(0,-1).every(size=>size===APE_BLOCKS_PER_LOOP),name).toBe(true);expect(sizes.at(-1)!<=APE_BLOCKS_PER_LOOP).toBe(true);});
   const expected=apeSignal(index),out=new Int32Array(expected.length);let at=0;
   for(const frame of frames){
    expect(frame.sampleFormat,name).toBe(signal.bits===8?'u8p':signal.bits===16?'s16p':'s32p');
    for(let i=0;i<frame.samples;i++)for(let c=0;c<frame.channels;c++){
     const v=frame.planes[c]![i]!;
     // u8p holds the sample + 0x80; s32p holds the 24-bit sample << 8 (the low byte stays zero).
     if(signal.bits===24)expect(v&0xff).toBe(0);
     out[at++]=signal.bits===8?v-0x80:signal.bits===16?v:v>>8;
    }
   }
   expect(at,name).toBe(expected.length);
   let first=-1;for(let i=0;i<expected.length;i++)if(out[i]!==expected[i]){first=i;break;}
   expect(first,name).toBe(-1);
  }
 });
 it('decodes files before 3930 one whole frame per call and reports the truncated last frame as a decode error',async()=>{
  const demux=await open(readFileSync(join(fateDir,'mac380-c2000.ape'))),{perPacket,errors}=await decodeAll(demux);
  expect(demux.stream.fileVersion).toBe(3800);
  expect(perPacket.slice(0,3)).toEqual([[9216],[9216],[9216]]);
  expect(errors).toBe(1);expect(perPacket[3]).toEqual([]);
 });
 it('bounds whole-frame decoding by maxDecodeSamples',async()=>{
  const demux=await open(readFileSync(join(fateDir,'mac380-c2000.ape')));
  const decoder=new ApeDecoder({extradata:demux.stream.extradata,channels:2,bitsPerCodedSample:16,maxDecodeSamples:9000});
  const first=await demux.packets().next();
  expect(()=>decoder.decode((first.value as {data:Uint8Array}).data)).toThrow(new ApeDecodeError('APE frame of 9216 samples exceeds the decode budget','resource-limit'));
 });
});

describe('ape decode route',()=>{
 const plan=(line:string)=>planApeCommand(parseArgv(line.split(' ')));
 it('plans PCM and FLAC outputs and refuses unported options before any I/O',()=>{
  expect(plan('-i /in.ape /out.wav').output).toEqual({kind:'pcm',configuration:{format:'wav',codec:'pcm_s16le'}});
  expect(plan('-f ape -c:a ape -ss 1 -t 2 -i /in.ape -f framemd5 -c:a pcm_s32le /out.md5').output).toEqual({kind:'pcm',configuration:{format:'framemd5',codec:'pcm_s32le'}});
  expect(plan('-i /in.ape -compression_level 8 -metadata a=b /out.flac').output).toEqual({kind:'flac',options:[{name:'-compression_level',value:'8'}]});
  expect(plan('-i /in.ape -f flac -c:a flac /out.bin').output.kind).toBe('flac');
  const refused:readonly (readonly [string,RegExp])[]=[
   ['-i /in.ape -c:a copy /out.wav',/stream copy/],['-i /in.ape -c:a pcm_s16le /out.flac',/flac encoder/],['-i /in.ape -c:a flac /out.wav',/flac muxer only/],
   ['-i /in.ape -ac 1 /out.wav',/conversion/],['-i /in.ape -ss 1 /out.wav',/output -ss/],
   ['-f wv -i /in.ape /out.wav',/input format/],['-c:a wavpack -i /in.ape /out.wav',/decoder/],['-i /in.ape -map 0:v /out.wav',/mapping/],
   ['-i /in.ape -an /out.wav',/without its audio/],['-i /in.ape -lpc_type fixed /out.wav',/requires FLAC output/],['-i /in.ape -map_chapters 0 /out.wav',/chapters/],
   ['-i /in.ape /in.ape',/differ/],['-i in.ape /out.wav',/absolute/],['-cpuflags 0 -i /in.ape /out.wav',/global option/],
  ];
  for(const [line,pattern] of refused){let error:unknown;try{plan(line);}catch(caught){error=caught;}expect(error,line).toBeInstanceOf(ExecutionError);expect(String((error as Error).message),line).toMatch(pattern);}
  // Decoder AVOptions the CLI parser passes through are refused by name.
  let samples:unknown;try{planApeCommand({global:[],inputs:[{url:'/in.ape',options:[{name:'-max_samples',value:'all'}]}],outputs:[{url:'/out.wav',options:[]}]});}catch(caught){samples=caught;}
  expect(String((samples as Error).message)).toMatch(/max_samples option is not implemented/);
  let filter:unknown;try{plan('-i /in.ape -af volume=2 /out.wav');}catch(caught){filter=caught;}
  expect((filter as ExecutionError).code).toBe('unsupported-filter');
 });
 it('takes the FLAC frame size from the first decoder frame the seek and recording trims keep (a naive per-sample restatement)',()=>{
  for(let trial=0;trial<400;trial++){
   const frames:{pts:bigint;samples:number}[]=[];let pts=BigInt(Math.floor(random()*3)*9216);
   for(let i=0;i<6;i++){const samples=1+Math.floor(random()*6000);frames.push({pts,samples});pts+=BigInt(samples);}
   const target=frames[0]!.pts+BigInt(Math.floor(random()*12000)),startSample=BigInt(Math.floor(random()*3000)),end=random()<0.3?null:startSample+BigInt(Math.floor(random()*15000));
   const range={startSample,endSampleExclusive:end,outputPtsSamples:0n};
   // Naive: label every kept sample with its decoder frame, then the first frame label surviving both trims.
   const labels:number[]=[];frames.forEach((frame,index)=>{for(let s=0;s<frame.samples;s++)if(frame.pts+BigInt(s)>=target)labels.push(index);});
   const kept=labels.slice(Number(startSample),end===null?undefined:Number(end));
   const naive=kept.length?kept.filter(label=>label===kept[0]).length:0;
   expect(firstFilteredFrame(frames,target,range,44100),`trial ${trial}`).toBe(naive);
  }
  expect(firstFilteredFrame([{pts:0n,samples:100}],0n,null,44100)).toBe(0);
 });
 it('writes the muxer metadata as VORBIS_COMMENT byte strings after the vendor string',()=>{
  const streamInfo=new Uint8Array(34);
  const header=flacEncodedHeader(streamInfo,{bitexact:false,channelMask:3,comments:[['Artist','Ã©'],['encoder','Lavf63.1.102']]});
  const view=new DataView(header.buffer);
  expect(header[42]).toBe(0x04);
  const vendor=view.getUint32(46,true);expect(Buffer.from(header.subarray(50,50+vendor)).toString()).toBe('Lavf63.1.102');
  let at=50+vendor;expect(view.getUint32(at,true)).toBe(2);at+=4;
  const first=view.getUint32(at,true);expect(Array.from(header.subarray(at+4,at+4+first))).toEqual([...Buffer.from('Artist='),0xc3,0xa9]);at+=4+first;
  const second=view.getUint32(at,true);expect(Buffer.from(header.subarray(at+4,at+4+second)).toString()).toBe('encoder=Lavf63.1.102');
  expect(()=>flacEncodedHeader(streamInfo,{bitexact:true,channelMask:null,comments:[['k','Ā']]})).toThrow(RangeError);
  // Without comments the default encoder entry stays (the encoding muxer path for WAV input is unchanged).
  expect(Buffer.from(flacEncodedHeader(streamInfo,{bitexact:false,channelMask:3})).includes(Buffer.from('encoder=Lavf63.1.102'))).toBe(true);
 });
});
