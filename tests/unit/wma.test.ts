import {describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {WmaDecoder,WmaDecodeError,wmaFrameLenBits,wmaSineWindow,wmaTotalGainToBits} from '@edge-ffmpeg/avcodec';
import {WmaWavError,muxFrameMd5,openWmaWav,probeWavFormatTag,readWmaWavPackets,wmaPacketDuration} from '@edge-ffmpeg/containers';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {convertFltpToS16Neon} from '@edge-ffmpeg/swresample';
import {planWmaCommand} from '../../packages/avformat/src/wma-decode.js';
import {WmaBitReader} from '../../packages/avcodec/src/wma/bits.js';
import {vlcFromCodes,vlcFromLengths} from '../../packages/avcodec/src/wma/vlc.js';
import {FullInverseMdct} from '../../packages/avcodec/src/wma/mdct.js';
import {aacScalefactorBits,aacScalefactorCode,coefVlcs,hgainHufftab,powTab} from '../../packages/avcodec/src/wma/tables.js';
import {synthesizeWma,wav} from '../helpers/wma-synth.js';

const reader=(bytes:Uint8Array):ReadHandle=>({size:BigInt(bytes.length),async readAt(at:bigint,length:number){return bytes.slice(Number(at),Number(at)+length);}});
const extradata=(version:1|2,flags2:number)=>{const e=new Uint8Array(version===1?4:6);e[e.length-2]=flags2&255;e[e.length-1]=flags2>>8;return e;};
/** Naive MSB-first bit extraction with the reader's saturation at size + 8 bits and zero bytes past the buffer. */
function naiveBits(bytes:Uint8Array,index:number,n:number){let v=0;for(let i=0;i<n;i++){const at=index+i,byte=bytes[at>>3]??0;v=v*2+((byte>>(7-(at&7)))&1);}return v;}

describe('WMA bit reader and VLC tables',()=>{
 it('reads bits like a naive MSB-first extraction, saturating the index at size + 8 bits',()=>{
  const bytes=Uint8Array.from({length:64},(_,i)=>(i*97+13)&255),gb=new WmaBitReader();
  gb.init(bytes,3,200);let index=0;
  for(let k=0;k<120;k++){
   const n=1+(k*7)%25,expected=naiveBits(bytes.subarray(3),index,n);
   expect(gb.bits(n),`read ${k}`).toBe(expected);
   index=Math.min(208,index+n);expect(gb.index).toBe(index);
  }
  expect(gb.left()).toBe(200-208);
  gb.init(bytes,0,12);gb.skip(5);gb.align();expect(gb.index).toBe(8);gb.skip(100);expect(gb.index).toBe(20);
  expect(gb.bit()).toBe((bytes[2]!>>7)&1);expect(gb.index).toBe(20);
 });
 it('decodes every code of every table back to its symbol (codes written from the upstream code/length tables)',()=>{
  const tables:[ReturnType<typeof vlcFromCodes>,number,number,number[],number[],number[]][]=[];
  for(const spec of coefVlcs)tables.push([vlcFromCodes(9,spec.huffbits,spec.huffcodes),9,3,Array.from(spec.huffcodes),Array.from(spec.huffbits),Array.from({length:spec.n},(_,i)=>i)]);
  tables.push([vlcFromCodes(8,aacScalefactorBits,aacScalefactorCode),8,3,Array.from(aacScalefactorCode),Array.from(aacScalefactorBits),Array.from({length:121},(_,i)=>i)]);
  // Canonical codes from the (symbol, length) pairs, assigned in table order.
  const lens:number[]=[],syms:number[]=[],codes:number[]=[];let code=0;
  for(let i=0;i<37;i++){syms.push(hgainHufftab[2*i]!-18);lens.push(hgainHufftab[2*i+1]!);codes.push(code/2**(32-lens[i]!));code+=2**(32-lens[i]!);}
  expect(code).toBe(2**32);
  tables.push([vlcFromLengths(9,lens,syms.map(s=>s+18),-18),9,2,codes,lens,syms]);
  for(const [table,bits,depth,values,lengths,symbols] of tables){
   const order=Array.from({length:values.length},(_,i)=>i).filter(i=>lengths[i]!>0).sort((a,b)=>(a*7919)%values.length-(b*7919)%values.length);
   const stream:number[]=[];for(const i of order)for(let b=lengths[i]!-1;b>=0;b--)stream.push(Math.floor(values[i]!/2**b)%2);
   const bytes=new Uint8Array(Math.ceil(stream.length/8)+8);stream.forEach((bit,i)=>{if(bit)bytes[i>>3]=bytes[i>>3]!|(0x80>>(i&7));});
   const gb=new WmaBitReader();gb.init(bytes,0,stream.length);
   for(const i of order)expect(gb.vlc(table,bits,depth)).toBe(symbols[i]);
   expect(gb.index).toBe(stream.length);
  }
 });
});

describe('WMA decoder initialisation restated',()=>{
 it('selects frame lengths, gain bits and the pow_tab like the upstream formulas',()=>{
  for(const [rate,v1,v2] of [[8000,9,9],[16000,9,9],[16001,10,10],[22050,10,10],[32000,10,11],[32001,11,11],[44100,11,11],[48000,11,11]] as const){expect(wmaFrameLenBits(rate,1)).toBe(v1);expect(wmaFrameLenBits(rate,2)).toBe(v2);}
  for(let g=0;g<200;g++)expect(wmaTotalGainToBits(g)).toBe(g<15?13:g<32?12:g<40?11:g<45?10:9);
  expect(powTab.length).toBe(156);
  for(let i=0;i<156;i++)expect(Math.abs(powTab[i]!/10**((i-60)/16)-1)).toBeLessThan(1e-6);
 });
 it('builds sine windows within one ulp of the correctly rounded sine, exactly at the recorded libsystem_m neighbours',()=>{
  for(let bits=7;bits<=11;bits++){
   const n=1<<bits,window=wmaSineWindow(bits),words=new Uint32Array(window.buffer),naive=new Float32Array(1),naiveWord=new Uint32Array(naive.buffer);let neighbours=0;
   for(let i=0;i<n;i++){naive[0]=Math.sin(Math.fround((i+0.5)*(Math.PI/(2*n))));const d=Math.abs(words[i]!-naiveWord[0]!);expect(d).toBeLessThanOrEqual(1);neighbours+=d;}
   expect(neighbours).toBe({128:3,256:6,512:4,1024:14,2048:22}[n]);
  }
 });
 it('fills the noise table from the 32-bit LCG and derives bands that tile every block length',()=>{
  for(const [version,rate,channels,bitRate,flags2] of [[2,44100,2,32000,0x1f],[1,22050,1,16000,0x1a],[2,8000,1,8000,0x0f],[2,48000,2,320000,5]] as const){
   const d=new WmaDecoder({version,sampleRate:rate,channels,bitRate,blockAlign:500,extradata:extradata(version,flags2)});
   if(d.useNoiseCoding){
    const norm=Math.fround((1/2**31)*Math.sqrt(3)*d.noiseMult);let seed=1n;
    for(let i=0;i<8192;i++){seed=(seed*314159n+1n)&0xffffffffn;const signed=Number(seed>=2n**31n?seed-2n**32n:seed);expect(d.noiseTable[i]).toBe(Math.fround(Math.fround(signed)*norm));}
   }
   for(let k=0;k<d.nbBlockSizes;k++){
    const blockLen=d.frameLen>>k,row=version===1?0:k,sizes=Array.from(d.exponentBands[row]!.subarray(0,d.exponentSizes[row]!));
    if(version===2||d.nbBlockSizes===1)expect(sizes.reduce((a,b)=>a+b,0),`${version}/${rate} block ${blockLen}`).toBe(blockLen);
    expect(d.coefsEnd[k]).toBe((d.frameLen-Math.trunc(d.frameLen*9/100))>>k);
    expect(Array.from(d.exponentHighBands[k]!.subarray(0,d.exponentHighSizes[k]!)).reduce((a,b)=>a+b,0)).toBeLessThanOrEqual(Math.max(0,d.coefsEnd[k]!-Math.min(d.highBandStart[k]!,d.coefsEnd[k]!)));
   }
  }
 });
 it('refuses the stream parameters avcodec_open2 refuses, and the unmodelled v1 VLC/variable-block combination',()=>{
  const ok={version:2 as const,sampleRate:44100,channels:2,bitRate:64000,blockAlign:1000,extradata:extradata(2,1)};
  // Native statuses: avcodec_open2/wma_decode_init AVERROR(EINVAL) 234, ff_wma_init's -1 255, byte_offset_bits 176.
  for(const [change,code,status] of [[{blockAlign:0},'invalid-data',234],[{channels:0},'invalid-data',234],[{channels:0,sampleRate:96000},'invalid-data',234],[{sampleRate:50001},'invalid-data',255],[{channels:3},'invalid-data',255],[{bitRate:0},'invalid-data',255],[{channels:3,version:1 as const,extradata:extradata(1,5)},'invalid-data',255],[{bitRate:1000000000},'unsupported',176],[{version:1 as const,extradata:extradata(1,5)},'unsupported',undefined]] as const){
   let error:unknown;try{new WmaDecoder({...ok,...change});}catch(caught){error=caught;}
   expect(error).toBeInstanceOf(WmaDecodeError);expect((error as WmaDecodeError).code).toBe(code);expect((error as WmaDecodeError).exitCode,JSON.stringify(change)).toBe(status);
  }
  // The 0xd workaround needs 8 extradata bytes.
  const e8=new Uint8Array(8);e8[4]=0x0d;
  const workaround=new WmaDecoder({...ok,extradata:e8});expect([workaround.useVariableBlockLen,workaround.useExpVlc,workaround.initWarnings.length]).toEqual([false,true,1]);
  expect(new WmaDecoder({...ok,extradata:e8.subarray(0,6)}).useVariableBlockLen).toBe(true);
 });
});

describe('WMA transform and output conversion',()=>{
 it('computes the full inverse MDCT of the naive definition -scale * sum X[k] cos(pi/N (n + 1/2 + N/2)(k + 1/2))',()=>{
  for(const n of [128,256,512]){
   const x=Float32Array.from({length:n},(_,i)=>Math.fround(Math.sin(i*1.7)*1000)),out=new Float32Array(2*n);
   new FullInverseMdct(n,1/32768).run(out,x);
   for(let j=0;j<2*n;j++){let s=0;for(let k=0;k<n;k++)s+=x[k]!*Math.cos(Math.PI/n*(j+0.5+n/2)*(k+0.5));expect(Math.abs(-s/32768-out[j]!)).toBeLessThan(2e-5);}
  }
 });
 it('converts planar float to s16 with the NEON rounding for whole vectors and lrintf for the tail',()=>{
  const samples=19,left=Float32Array.from({length:samples},(_,i)=>(i-9)/32768*1.5),right=Float32Array.from({length:samples},(_,i)=>-(i-9)/32768*0.5);
  const out=new DataView(convertFltpToS16Neon([left,right],samples).buffer),mono=new DataView(convertFltpToS16Neon([left],samples).buffer);
  for(let i=0;i<samples;i++){
   const q=(x:number)=>Math.trunc(x*2**31),even=(x:number)=>{const f=Math.floor(x),r=x-f;return (r<0.5?f:r>0.5?f+1:f%2===0?f:f+1)|0;};
   expect(out.getInt16(4*i,true)).toBe(i<16?Math.floor(q(left[i]!)/65536)|0:even(Math.fround(left[i]!*32768)));
   expect(out.getInt16(4*i+2,true)).toBe(i<16?Math.floor(q(right[i]!)/65536)|0:even(Math.fround(right[i]!*32768)));
   expect(mono.getInt16(2*i,true)).toBe(i<16?Math.floor((q(left[i]!)+32768)/65536)|0:even(Math.fround(left[i]!*32768)));
  }
 });
});

describe('WMA in WAV',()=>{
 it('reads the WAVEFORMATEX extradata, Native packet sizes and bit-rate durations',async()=>{
  const data=new Uint8Array(1000*9+300),bytes=wav(2,2,44100,64000,1000,Uint8Array.of(0,0,0,0,1,0,9,9,9),data);
  expect(await probeWavFormatTag(reader(bytes),{maxReadBytes:64})).toBe(0x161);
  const info=await openWmaWav(reader(bytes),{maxReadBytes:64});
  expect([info.codec,info.channels,info.sampleRate,info.bitRate,info.blockAlign,info.dataBytes,info.metadata]).toEqual(['wmav2',2,44100,64000,1000,9300n,'none']);
  expect(Array.from(info.extradata)).toEqual([0,0,0,0,1,0,9,9,9]);
  // ff_pcm_default_packet_size: 1 << av_log2(bit_rate / 8 / 10 / block_align), at least one block.
  expect(info.packetBytes).toBe(1000*Math.max(1,2**Math.floor(Math.log2(Math.max(1,Math.floor(64000/8/10/1000))))));
  const packets=[];for await(const packet of readWmaWavPackets(reader(bytes),info,{maxReadBytes:64}))packets.push(packet);
  let pts=0n;for(const packet of packets){expect(packet.pts).toBe(pts);expect(packet.duration).toBe(BigInt(packet.data.length)*8n*44100n/64000n);pts+=packet.duration;}
  expect(packets.reduce((n,p)=>n+p.data.length,0)).toBe(9300);expect(wmaPacketDuration(info,1)).toBe(5n);
  // cbSize larger than the chunk is clamped to the chunk; a LIST INFO with only ISFT is the encoder tag.
  const clamped=Uint8Array.from(bytes);new DataView(clamped.buffer).setUint16(36,200,true);
  expect((await openWmaWav(reader(clamped),{maxReadBytes:64})).extradata.length).toBe(9);
 });
 it('refuses other WMA codecs, extensible and big-endian layouts',async()=>{
  const bytes=wav(2,1,22050,32000,400,new Uint8Array(6),new Uint8Array(800));
  for(const [tag,message] of [[0x162,/wmapro/],[0x163,/wmalossless/],[0x0a,/wmavoice/],[0xfffe,/EXTENSIBLE/],[0x55,/not WMA/]] as const){
   const copy=Uint8Array.from(bytes);new DataView(copy.buffer).setUint16(20,tag,true);
   await expect(openWmaWav(reader(copy),{maxReadBytes:64})).rejects.toThrow(message);
  }
  const rifx=Uint8Array.from(bytes);rifx.set([0x52,0x49,0x46,0x58],0);
  await expect(openWmaWav(reader(rifx),{maxReadBytes:64})).rejects.toBeInstanceOf(WmaWavError);
 });
 it('walks chunks like wav_read_header on seekable input: last data chunk, data before fmt, ignored and metadata chunks',async()=>{
  const base=wav(2,2,44100,64000,1000,Uint8Array.of(0,0,0,0,1,0),new Uint8Array(0)),fmt=base.subarray(12,12+8+24);
  const chunk=(id:string,payload:Uint8Array)=>{const out=new Uint8Array(8+payload.length+(payload.length&1));for(let i=0;i<4;i++)out[i]=id.charCodeAt(i);new DataView(out.buffer).setUint32(4,payload.length,true);out.set(payload,8);return out;};
  const riff=(...chunks:Uint8Array[])=>{const body=chunks.reduce((n,c)=>n+c.length,0),out=new Uint8Array(12+body);out.set([0x52,0x49,0x46,0x46],0);new DataView(out.buffer).setUint32(4,4+body,true);out.set([0x57,0x41,0x56,0x45],8);let at=12;for(const c of chunks){out.set(c,at);at+=c.length;}return out;};
  const first=new Uint8Array(3000).fill(1),second=new Uint8Array(5000).fill(2);
  // Independent restatement: the decoded data is the payload of the last 'data' chunk (offset = its header + 8).
  const two=riff(fmt,chunk('data',first),chunk('abcd',new Uint8Array(3)),chunk('data',second));
  const info=await openWmaWav(reader(two),{maxReadBytes:64});
  expect([info.dataOffset,info.dataBytes,info.metadata]).toEqual([BigInt(12+fmt.length+8+3000+8+4+8),5000n,'none']);
  const dataFirst=riff(chunk('data',first),fmt);
  expect(await probeWavFormatTag(reader(dataFirst),{maxReadBytes:64})).toBe(0x161);
  expect((await openWmaWav(reader(dataFirst),{maxReadBytes:64})).dataOffset).toBe(20n);
  const meta=async(...extra:Uint8Array[])=>(await openWmaWav(reader(riff(fmt,...extra,chunk('data',first))),{maxReadBytes:64})).metadata;
  const bext=new Uint8Array(602);expect(await meta(chunk('bext',bext))).toBe('none');
  for(const at of [0,256,320]){const b=Uint8Array.from(bext);b[at]=65;expect(await meta(chunk('bext',b)),`bext byte ${at}`).toBe('other');}
  const b288=Uint8Array.from(bext);b288[288]=65;expect(await meta(chunk('bext',b288))).toBe('none');
  expect(await meta(chunk('LIST',Uint8Array.of(0x61,0x64,0x74,0x6c)))).toBe('none');
  expect(await meta(chunk('list',Uint8Array.from([...'INFOISFT'].map(c=>c.charCodeAt(0)).concat([2,0,0,0,65,0]))))).toBe('encoder');
  expect(await meta(chunk('XMA2',new Uint8Array(34)),chunk('fact',new Uint8Array(4)))).toBe('none');
  expect(await meta(chunk('cue ',new Uint8Array(4)))).toBe('other');
  for(const [bytes,message,status] of [
   [riff(fmt,chunk('LIST',Uint8Array.of(73,78)),chunk('data',first)),/too short LIST/,183],[riff(fmt,chunk('data',first),chunk('list',new Uint8Array(0))),/too short LIST/,183],
   [riff(fmt),/no 'data' tag/,183],[riff(fmt,chunk('data',first),chunk('bext',new Uint8Array(100))),/bext/,183],
   [riff(fmt,chunk('SMV0',new Uint8Array(40)),chunk('data',first)),/SMV/,undefined],[riff(chunk('XMA2',new Uint8Array(34)),fmt,chunk('data',first)),/XMA2/,undefined],
  ] as const){
   let error:unknown;try{await openWmaWav(reader(bytes),{maxReadBytes:64});}catch(caught){error=caught;}
   expect(error).toBeInstanceOf(WmaWavError);expect((error as WmaWavError).message).toMatch(message);expect((error as WmaWavError).exitCode).toBe(status);
  }
  // block_align 0 is left to the decoder (wma_decode_init); packets are never read for it.
  const ba0=Uint8Array.from(two);new DataView(ba0.buffer).setUint16(32,0,true);
  const ba0Info=await openWmaWav(reader(ba0),{maxReadBytes:64});expect(ba0Info.packetBytes).toBe(0);
  await expect(readWmaWavPackets(reader(ba0),ba0Info,{maxReadBytes:64}).next()).rejects.toThrow(/block_align/);
 });
 it('writes framemd5 rows like av_hash MD5 with the framehash header',async()=>{
  const chunks:Uint8Array[]=[];let committed=false;
  const output:WriteHandle={async write(bytes:Uint8Array){chunks.push(Uint8Array.from(bytes));},async commit(){committed=true;},async abort(){}} as unknown as WriteHandle;
  const data=Uint8Array.from({length:40},(_,i)=>i);
  async function* packets(){yield {streamIndex:0,data,pts:4095n,dts:4095n,duration:10n,timeBase:{num:1n,den:44100n},flags:1};}
  await muxFrameMd5(output,{codec:'pcm_s16le',sampleRate:44100,channelLayout:'stereo'},packets(),{maxWriteBytes:16,bitexact:true});
  const text=Buffer.concat(chunks).toString();
  expect(committed).toBe(true);
  expect(text).toBe(`#format: frame checksums\n#version: 2\n#hash: MD5\n#tb 0: 1/44100\n#media_type 0: audio\n#codec_id 0: pcm_s16le\n#sample_rate 0: 44100\n#channel_layout_name 0: stereo\n#stream#, dts,        pts, duration,     size, hash\n0,       4095,       4095,       10,       40, ${createHash('md5').update(data).digest('hex')}\n`);
 });
});

describe('WMA decoding',()=>{
 it('decodes a synthesized reservoir stream in whole superframes, drops a short packet, and drains once',async()=>{
  const file=synthesizeWma({seed:21,version:2,sampleRate:22050,channels:2,bitRate:48000,blockAlign:500,flags2:0x0f,frames:10});
  const info=await openWmaWav(reader(file),{maxReadBytes:4096});
  const decoder=new WmaDecoder({version:2,sampleRate:22050,channels:2,bitRate:info.bitRate,blockAlign:info.blockAlign,extradata:info.extradata});
  let samples=0;
  for await(const packet of readWmaWavPackets(reader(file),info,{maxReadBytes:4096})){
   let data=packet.data;
   while(data.length){const result=decoder.decode(data);expect(result.error).toBeNull();if(result.frame){expect(result.frame.samples%1024).toBe(0);samples+=result.frame.samples;}data=data.subarray(result.consumed);}
  }
  expect(samples).toBe(10*1024);
  expect(decoder.decode(new Uint8Array(10)).error).toMatch(/too small/);
  const drained=decoder.decode(new Uint8Array(0));expect(drained.frame?.samples).toBe(1024);
  expect(decoder.decode(new Uint8Array(0)).frame).toBeNull();
 });
 it('plans the supported outputs and refuses everything else before reading the input',()=>{
  const command=(inputOptions:[string,string|null][],outputOptions:[string,string|null][],url='/o.raw',global:[string,string|null][]=[['-y',null]])=>({global:global.map(([name,value])=>({name,value})),inputs:[{url:'/in.wav',options:inputOptions.map(([name,value])=>({name,value}))}],outputs:[{url,options:outputOptions.map(([name,value])=>({name,value}))}]});
  expect(planWmaCommand(command([],[['-f','s16le']]))).toMatchObject({format:'s16le',codec:'pcm_s16le'});
  expect(planWmaCommand(command([['-f','wav'],['-c:a','wmav1']],[['-c:a','pcm_f32le'],['-bitexact',null]],'/o.wav'))).toMatchObject({format:'wav',codec:'pcm_f32le',inputCodec:'wmav1',bitexact:true});
  expect(planWmaCommand(command([],[['-f','framemd5'],['-map','0:a'],['-map_metadata','-1']]))).toMatchObject({format:'framemd5',codec:'pcm_s16le',stripMetadata:true});
  for(const [bad,message] of [[command([],[['-f','mp3']]),/output format/],[command([['-f','asf']],[['-f','s16le']]),/wav demuxer/],[command([],[['-f','s16le'],['-ss','1']]),/-ss/],[command([],[['-f','wav'],['-c:a','pcm_s24le']]),/output codec/],[command([],[['-f','s16le']],'/o.raw',[['-threads','2']]),/global option/]] as const)
   expect(()=>planWmaCommand(bad)).toThrow(message);
 });
});
