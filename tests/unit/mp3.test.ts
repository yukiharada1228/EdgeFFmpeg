import {describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,existsSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Mp3Decoder,Mp3Error,decodeMpaHeader,emptyMpaHeader} from '@edge-ffmpeg/avcodec';
import {openMp3,probeMp3,Mp3DemuxError} from '@edge-ffmpeg/containers';
import {convertFloatPlanarToS16} from '@edge-ffmpeg/swresample';
import {fusedMultiplyAdd} from '../../packages/swresample/src/fma.js';
import {fmaf} from '../../packages/avcodec/src/mp3/fmaf.js';
import {mulh,mull} from '../../packages/avcodec/src/mp3/dsp-fixed.js';
import {applyWindowFloatC,applyWindowFloatNeon} from '../../packages/avcodec/src/mp3/dsp-float.js';
import {mp3DerivedTables} from '../../packages/avcodec/src/mp3/derived-tables.js';
import {BitReader} from '../../packages/avcodec/src/mp3/bits.js';
import {huffBooks} from '../../packages/avcodec/src/mp3/tables.js';
import {mpaHuffLens,mpaHuffSizesMinusOne,mpaHuffSymbols} from '../../packages/avcodec/src/mp3/huffman-tables.js';

const fixtures='tests/fixtures/mp3';
const manifest=JSON.parse(readFileSync(`${fixtures}/manifest.json`,'utf8')) as {files:Record<string,{bytes:number;sha256:string;native?:{f32Default:string;f32Scalar:string;s16Fixed:string;wavDefault:string}}>};
const names=Object.keys(manifest.files).filter(name=>manifest.files[name]!.native);
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const handle=(data:Uint8Array)=>Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}});
const load=(name:string)=>new Uint8Array(readFileSync(`${fixtures}/${name}${name==='s44-layer2'?'.mp2':'.mp3'}`));
let seed=0x2545f491;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const randomFloat=(scale:number)=>Math.fround((random()*2-1)*scale);

describe('mp3 arithmetic primitives',()=>{
 it('fmaf matches the exact single-rounding restatement, including constructed binary32 midpoints',()=>{
  let checked=0;
  for(let i=0;i<20000;i++){
   const a=randomFloat(2**(Math.floor(random()*40)-20)),b=randomFloat(2**(Math.floor(random()*40)-20)),c=randomFloat(2**(Math.floor(random()*40)-20));
   expect(Object.is(fmaf(a,b,c),fusedMultiplyAdd(a,b,c,24))).toBe(true);checked++;
  }
  // Midpoint ties: c chosen so a*b+c lands exactly between two binary32 values plus a tiny product tail.
  for(let i=0;i<5000;i++){
   const base=Math.fround(1+random()),half=2**-24,a=Math.fround(1+2**-23*Math.floor(random()*8)),b=Math.fround(2**-30*(1+Math.floor(random()*4)));
   const c=Math.fround(base+half*(random()<0.5?1:0)),values=[[a,b,c],[-a,b,c],[a,b,-c],[half,1,base],[half,-1,base]];
   for(const [x,y,z] of values)expect(Object.is(fmaf(x!,y!,z!),fusedMultiplyAdd(x!,y!,z!,24))).toBe(true);
   checked+=values.length;
  }
  expect(checked).toBe(45000);
 });
 it('MULH and MULL agree with 64-bit BigInt products for int32 operands',()=>{
  const edges=[0,1,-1,2147483647,-2147483648,65535,65536,-65536,0x7fff0001,-0x7fff0001];
  const values=[...edges,...Array.from({length:400},()=>Math.floor(random()*4294967296)|0)];
  for(const a of values)for(const b of values.slice(0,60)){
   const p=BigInt(a)*BigInt(b);
   expect(mulh(a,b)).toBe(Number(BigInt.asIntN(32,p>>32n)));
   expect(mull(a,b,23)).toBe(Number(BigInt.asIntN(32,p>>23n)));
  }
 });
 it('decodes every MPEG audio header like an independent restatement of the frame-size rules',()=>{
  const rates=[44100,48000,32000],kbps=[[[0,32,64,96,128,160,192,224,256,288,320,352,384,416,448],[0,32,48,56,64,80,96,112,128,160,192,224,256,320,384],[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]],[[0,32,48,56,64,80,96,112,128,144,160,176,192,224,256],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]]];
  let valid=0;const h=emptyMpaHeader();
  for(let version=0;version<4;version++)for(let layerBits=0;layerBits<4;layerBits++)for(let br=0;br<16;br++)for(let fr=0;fr<4;fr++)for(let pad=0;pad<2;pad++)for(let mode=0;mode<4;mode++){
   const header=(0xffe00000|(version<<19)|(layerBits<<17)|(br<<12)|(fr<<10)|(pad<<9)|(mode<<6))>>>0,ret=decodeMpaHeader(h,header);
   if(version===1||layerBits===0||br===15||fr===3){expect(ret).toBe(-1);continue;}
   const mpeg25=version===0,lsf=version!==3,layer=4-layerBits,rate=rates[fr]!/(mpeg25?4:lsf?2:1);
   if(br===0){expect(ret).toBe(1);continue;}
   const k=kbps[lsf?1:0]![layer-1]![br]!,size=layer===1?(Math.floor(k*12000/rate)+pad)*4:layer===2?Math.floor(k*144000/rate)+pad:Math.floor(k*(lsf?72000:144000)/rate)+pad;
   expect(ret).toBe(0);expect([h.frameSize,h.sampleRate,h.layer,h.lsf,h.nbChannels,h.bitRate]).toEqual([size,rate,layer,lsf?1:0,mode===3?1:2,k*1000]);valid++;
  }
  expect(valid).toBe(3*3*14*3*2*4);
 });
 it('builds the big-value Huffman books in listing order and decodes random symbol streams',()=>{
  let offset=0,decoded=0;
  for(let table=1;table<=15;table++){
   const count=mpaHuffSizesMinusOne[table-1]!+1,codes:string[]=[],symbols:number[]=[];let code=0;
   for(let j=0;j<count;j++){const len=mpaHuffLens[offset+j]!;codes.push(code.toString(2).padStart(32,'0').slice(0,len));code+=2**(32-len);const v=mpaHuffSymbols[offset+j]!,hi=v&0xf0,lo=v&0xf;symbols.push(hi<<1|((hi&&lo)?16:0)|lo);}
   expect(code).toBe(2**32);
   const picks=Array.from({length:300},()=>Math.floor(random()*count)),bits=picks.map(i=>codes[i]).join('')+'0'.repeat(32),bytes=new Uint8Array(Math.ceil(bits.length/8));
   for(let i=0;i<bits.length;i++)if(bits[i]==='1')bytes[i>>3]!|=0x80>>(i&7);
   const reader=new BitReader();reader.init(bytes,0,bits.length);
   for(const pick of picks){expect(reader.readCode(huffBooks[table]!)).toBe(symbols[pick]);decoded++;}
   offset+=count;
  }
  expect(decoded).toBe(4500);
 });
 it('initializes the libm-derived tables used by both decoders with the reference shapes',()=>{
  const t=mp3DerivedTables();
  expect([t.table43Value.length,t.expvalFloat.length,t.mdctWinFloat.length,t.synthWindowFloat.length]).toEqual([32828,8192,8,768]);
  // value^(4/3)*2^(e/4) mantissas are normalized to [2^30, 2^31].
  for(let i=4;i<t.table43Value.length;i++){expect(t.table43Value[i]!).toBeGreaterThanOrEqual(2**30);expect(t.table43Value[i]!).toBeLessThanOrEqual(2**31);}
  expect(t.synthWindowFixed[256]).toBe(75038);expect(t.synthWindowFloat[256]).toBe(Math.fround(75038/2**39));
  expect(Array.from(t.isTableLsfFixed[0]![0]!.subarray(0,3))).toEqual([8388608,7053950,8388608]);
 });
});

describe('mp3 synthesis window and swresample conversion',()=>{
 const window=mp3DerivedTables().synthWindowFloat;
 const synthBuffer=()=>{const b=new Float32Array(1024);for(let i=0;i<1024;i++)b[i]=randomFloat(0.02);return b;};
 /** Naive C order: MACS/MLSS fused one term at a time from dither 0, second sums accumulated directly. */
 const naiveC=(synth:Float32Array)=>{
  const s=Float32Array.from(synth);s.copyWithin(512,0,32);const out=new Float32Array(32),F=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24);
  let sum=0;for(let k=0;k<8;k++)sum=F(window[k*64]!,s[16+k*64]!,sum);for(let k=0;k<8;k++)sum=F(-window[32+k*64]!,s[48+k*64]!,sum);out[0]=sum;
  for(let j=1;j<16;j++){
   let a=0,b=0;
   for(let k=0;k<8;k++){a=F(window[j+k*64]!,s[16+j+k*64]!,a);b=F(-window[32-j+k*64]!,s[16+j+k*64]!,b);}
   for(let k=0;k<8;k++){a=F(-window[32+j+k*64]!,s[48-j+k*64]!,a);b=F(-window[64-j+k*64]!,s[48-j+k*64]!,b);}
   out[j]=a;out[32-j]=b;
  }
  let c=0;for(let k=0;k<8;k++)c=F(-window[48+k*64]!,s[32+k*64]!,c);out[16]=c;return out;
 };
 /** Naive NEON order: each lane interleaves the two halves per tap. */
 const naiveNeon=(synth:Float32Array)=>{
  const s=Float32Array.from(synth);s.copyWithin(512,0,32);const out=new Float32Array(32),F=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24);
  for(let j=0;j<16;j++){let a=0;for(let k=0;k<8;k++){a=F(window[j+k*64]!,s[16+j+k*64]!,a);a=F(-window[32+j+k*64]!,s[48-j+k*64]!,a);}out[j]=a;}
  for(let j=1;j<16;j++){let b=0;for(let k=0;k<8;k++){b=F(-window[32-j+k*64]!,s[16+j+k*64]!,b);b=F(-window[64-j+k*64]!,s[48-j+k*64]!,b);}out[32-j]=b;}
  let c=0;for(let k=0;k<8;k++)c=F(-window[48+k*64]!,s[32+k*64]!,c);out[16]=c;return out;
 };
 it('matches the naive fused summation orders of the C and NEON windows',()=>{
  let compared=0;
  for(let n=0;n<40;n++){
   const synth=synthBuffer(),c=new Float32Array(32),neon=new Float32Array(32);
   applyWindowFloatC(Float32Array.from(synth),0,window,c,0,1);applyWindowFloatNeon(Float32Array.from(synth),0,window,neon,0,1);
   const expectedC=naiveC(synth),expectedNeon=naiveNeon(synth);
   for(let i=0;i<32;i++){expect(c[i]).toBe(expectedC[i]);expect(neon[i]).toBe(expectedNeon[i]);compared+=2;}
  }
  expect(compared).toBe(2560);
 });
 it('converts planar float to s16 with the aarch64 NEON prefix and the C lrintf tail',()=>{
  const naive=(planes:Float32Array[],n:number,neon:boolean)=>{
   const ch=planes.length,out:number[]=[],simd=neon&&ch<=2?n-n%16:0;
   for(let i=0;i<n;i++)for(let c=0;c<ch;c++){
    const x=planes[c]![i]!;
    if(i<simd){let q=BigInt(Math.trunc(x*2**31));if(q>2147483647n)q=2147483647n;if(q< -2147483648n)q=-2147483648n;let v=ch===2?q>>16n:(q+32768n)>>16n;if(v>32767n)v=32767n;if(v< -32768n)v=-32768n;out.push(Number(v));}
    else{const v=x*32768,r=v-Math.floor(v)===0.5?(Math.floor(v)%2===0?Math.floor(v):Math.floor(v)+1):Math.round(v);out.push(Math.max(-32768,Math.min(32767,r)));}
   }
   return out;
  };
  let compared=0;
  for(const channels of [1,2])for(const n of [1,15,16,17,47,576,1152]){
   const planes=Array.from({length:channels},()=>Float32Array.from({length:n},(_,i)=>i%9===0?[1,-1,1.5,-1.5,0.5/32768,1.5/32768,-2.5/32768,0.999,-0][i%9]!:randomFloat(1.2)));
   for(const neon of [true,false]){const actual=Array.from(convertFloatPlanarToS16(planes,n,neon?'aarch64':'scalar'));expect(actual).toEqual(naive(planes,n,neon));compared+=actual.length;}
  }
  expect(compared).toBe(2*(1+15+16+17+47+576+1152)*3);
 });
});

describe('mp3 decoder and demuxer against recorded native evidence',()=>{
 it('reproduces untrimmed native mp3float (NEON and scalar) and mp3 output for every fixture',async()=>{
  let checked=0;
  for(const name of names){
   const data=load(name),input=await openMp3(handle(data),{maxReadBytes:4096,url:`/${name}.mp3`});
   for(const [mode,key] of [['neon','f32Default'],['scalar','f32Scalar'],['fixed','s16Fixed']] as const){
    const decoder=new Mp3Decoder({arithmetic:mode==='fixed'?'fixed':'float',scalar:mode==='scalar'}),chunks:Uint8Array[]=[];
    for await(const packet of input.packets()){
     const frame=decoder.decode(packet.data);if(!frame)continue;
     const out=mode==='fixed'?new Int16Array(frame.samples*frame.channels):new Float32Array(frame.samples*frame.channels);
     for(let i=0;i<frame.samples;i++)for(let c=0;c<frame.channels;c++)out[i*frame.channels+c]=frame.planes[c]![i]!;
     chunks.push(new Uint8Array(out.buffer));
    }
    expect(sha(Buffer.concat(chunks)),`${name}/${mode}`).toBe(manifest.files[name]!.native![key]);checked++;
   }
  }
  expect(checked).toBe(names.length*3);
 },120000);
 it('writes the native default WAV (skip/discard, NEON s16 conversion) through the CLI backend',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-unit-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000}});
   for(const name of names){
    copyFileSync(`${fixtures}/${name}.mp3`,join(directory,`${name}.mp3`));
    const result=await ffmpeg.exec(['-y','-i',`/${name}.mp3`,'-map_metadata','-1','-bitexact',`/${name}.wav`]);
    expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
    expect(sha(readFileSync(join(directory,`${name}.wav`))),name).toBe(manifest.files[name]!.native!.wavDefault);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
 it('parses ID3v2 text, comment and genre frames, ID3v1 tails, LAME delays and VBRI headers',async()=>{
  const tags=(await openMp3(handle(load('s44-tags-cbr96')),{maxReadBytes:512})).info;
  expect(Object.fromEntries(tags.tags)).toMatchObject({title:'Edge Tone',artist:'EdgeFFmpeg',album:'Fixtures',date:'2026',comment:'synthetic',track:'3',genre:'Other'});
  const v1=(await openMp3(handle(load('s44-id3v1-cbr96')),{maxReadBytes:512})).info;
  expect(v1.tags).toContainEqual(['title','Only V1']);
  const lame=(await openMp3(handle(load('s44-joint-cbr128')),{maxReadBytes:512})).info;
  expect([lame.vbr?.kind,lame.startSkipSamples,lame.startPts,lame.streamTags[0]?.[0]]).toEqual(['info',1105,353600n,'encoder']);
  const vbri=(await openMp3(handle(load('s44-vbri-cbr128')),{maxReadBytes:512})).info;
  expect(vbri.vbr?.kind).toBe('vbri');expect(vbri.startSkipSamples).toBe(0);
  const notag=(await openMp3(handle(load('s44-joint-cbr128-notag')),{maxReadBytes:512})).info;
  expect([notag.vbr,notag.bitRate,notag.startPts]).toEqual([null,128000,0n]);
  // APE and ID3v1 tails end the packet stream without a decodable frame.
  const ape=await openMp3(handle(load('s44-apetag-cbr128')),{maxReadBytes:512}),plain=await openMp3(handle(load('s44-joint-cbr128')),{maxReadBytes:512});
  const count=async(input:typeof ape)=>{let n=0;for await(const packet of input.packets())n+=packet.data.length>0?1:0;return n;};
  expect(await count(ape)).toBe(await count(plain));
 });
 it('keeps the raw ID3v1 and ID3v2 UTF-8 field bytes of the native dictionary',async()=>{
  // Independent restatement of id3v1.c get_string and id3v2.c decode_str
  // encoding 3: bytes are copied up to NUL, trailing spaces trimmed, no
  // charset conversion.
  const field=(bytes:number[],size:number)=>[...bytes,...new Array(size-bytes.length).fill(0)];
  const ascii=(text:string)=>[...text].map(ch=>ch.charCodeAt(0));
  const title=[...ascii('Caf'),0xe9,0x20,0xc0,...ascii(' la mode  ')],artist=[...new TextEncoder().encode('日本')],album=[0xff,0xfe,0x80,...ascii(' bad')];
  const tail=[...ascii('TAG'),...field(title,30),...field(artist,30),...field(album,30),...ascii('1999'),...field([0x63,0xe8,0xa0],28),0,7,13];
  expect(tail.length).toBe(128);
  const base=load('s44-joint-cbr128-notag'),v1=new Uint8Array([...base,...tail]);
  const info=(await openMp3(handle(v1),{maxReadBytes:512})).info;
  const raw=Object.fromEntries(info.tagBytes.map(([key,value])=>[new TextDecoder().decode(key),Array.from(value)]));
  expect(raw).toEqual({title:title.slice(0,title.length-2),artist,album,date:ascii('1999'),comment:[0x63,0xe8,0xa0],track:ascii('7'),genre:ascii('Pop')});
  expect(info.tags).toContainEqual(['artist','日本']);expect(info.tags).toContainEqual(['title','Caf� � la mode']);
  // ID3v2.3: TIT2 and a TXXX description in encoding 3 with invalid UTF-8.
  const frame=(id:string,body:number[])=>[...ascii(id),0,0,body.length>>8,body.length&255,0,0,...body];
  const frames=[...frame('TIT2',[3,0x4c,0xe9,0x6f]),...frame('TXXX',[3,0x6b,0xff,0,0x76,0xe0])];
  const v2=new Uint8Array([...ascii('ID3'),3,0,0,0,0,frames.length>>7,frames.length&127,...frames,...base]);
  const tagged=(await openMp3(handle(v2),{maxReadBytes:512})).info;
  expect(tagged.tagBytes.map(([key,value])=>[Array.from(key),Array.from(value)])).toEqual([[ascii('title'),[0x4c,0xe9,0x6f]],[[0x6b,0xff],[0x76,0xe0]]]);
  expect(tagged.tags).toEqual([['title','L�o'],['k�','v�']]);
  expect(tagged.streamTagBytes).toEqual([]);
  const lame=(await openMp3(handle(load('s44-joint-cbr128')),{maxReadBytes:512})).info;
  expect(lame.streamTagBytes.map(([key,value])=>[new TextDecoder().decode(key),new TextDecoder().decode(value)])).toEqual(lame.streamTags.map(entry=>[...entry]));
 });
 it('emits packets with the parser timeline and LAME skip/discard side data',async()=>{
  const input=await openMp3(handle(load('s44-joint-cbr128')),{maxReadBytes:1024});
  const packets=[];for await(const packet of input.packets())packets.push(packet);
  expect(packets.length).toBe(17);
  packets.forEach((packet,i)=>{expect(packet.pts).toBe(BigInt(i)*368640n);expect(packet.duration).toBe(368640n);});
  expect(packets[0]!.skipSamples).toBe(1105);expect(packets.slice(1).every(packet=>packet.skipSamples===0)).toBe(true);
  expect(packets.at(-1)!.discardPadding).toBeGreaterThan(0);
  const score=await probeMp3(handle(load('s44-joint-cbr128')),{maxReadBytes:2048});
  expect(score).toEqual({score:52,strong:true});
 });
});

describe('mp3 refusals',()=>{
 it('accepts Layer II and refuses free format, CRC mismatches and damaged side information explicitly',async()=>{
  // Layer II is decoded since the mp1/mp2 work (tests/unit/mp2.test.ts covers it).
  const layer2=await openMp3(handle(load('s44-layer2')),{maxReadBytes:512});
  expect([layer2.info.codec,layer2.info.layer,layer2.info.samplesPerFrame]).toEqual(['mp2',2,1152]);
  const decoder=new Mp3Decoder({arithmetic:'float'});
  expect(()=>decoder.decode(Uint8Array.of(0xff,0xfb,0x00,0x44,...new Array(400).fill(0)))).toThrow(/Free-format/);
  const silent=decoder.decode(Uint8Array.of(0xff,0xfd,0x90,0x44,...new Array(400).fill(0)))!;
  expect([silent.samples,silent.channels,silent.planes.every(plane=>plane.every(value=>value===0))]).toEqual([1152,2,true]);
  expect(()=>decoder.decode(Uint8Array.of(1,2))).toThrow(Mp3Error);
  // Flip a main-data bit in the CRC-protected fixture: the side-info CRC still matches; flip a side-info bit: refused.
  const crc=load('s44-joint-cbr128-crc'),input=await openMp3(handle(crc),{maxReadBytes:1024});
  let first:Uint8Array|undefined;for await(const packet of input.packets()){first=packet.data.slice();break;}
  first![8]=first![8]!^0x10;
  expect(()=>new Mp3Decoder({arithmetic:'fixed'}).decode(first!)).toThrow(/CRC mismatch/);
 });
 it('refuses attached pictures, private frames, junk between frames and parameter changes',async()=>{
  const base=load('s44-joint-cbr128-notag');
  const id3=(frame:string,body:Uint8Array)=>{const header=new Uint8Array(10+10+body.length);header.set([0x49,0x44,0x33,3,0,0,0,0,0,10+body.length]);header.set(Array.from(frame,c=>c.charCodeAt(0)),10);header.set([0,0,0,body.length,0,0],14);header.set(body,20);return header;};
  for(const frame of ['APIC','PRIV','CHAP']){
   const data=new Uint8Array([...id3(frame,Uint8Array.of(0,1,2,3,4,5)),...base]);
   await expect(openMp3(handle(data),{maxReadBytes:512})).rejects.toThrow(Mp3DemuxError);
  }
  const junk=new Uint8Array([...base.subarray(0,1254),1,2,3,...base.subarray(1254)]);
  const opened=await openMp3(handle(junk),{maxReadBytes:512});
  await expect((async()=>{for await(const packet of opened.packets())void packet;})()).rejects.toThrow(/Junk between MP3 frames/);
  const other=load('s22-mono-vbr4'),mixed=new Uint8Array([...base,...other]);
  const changing=await openMp3(handle(mixed),{maxReadBytes:512});
  await expect((async()=>{for await(const packet of changing.packets())void packet;})()).rejects.toThrow(/parameter changes|channel count changes/);
 });
 it('decodes a WAV with an MP3 extension as WAV but still refuses an unclaimed weak MP3 candidate',async()=>{
  // PCM noise gives the mp3 probe a stray score of 1; the wav content probe
  // claims the file first, as Native's 99 outranks it.
  let state=0x1234567;const pcm=new Uint8Array(44100*2);
  for(let i=0;i<pcm.length;i++){state^=state<<13;state^=state>>>17;state^=state<<5;pcm[i]=state&255;}
  const header=new Uint8Array(44),view=new DataView(header.buffer),ascii=(at:number,text:string)=>{for(let i=0;i<4;i++)header[at+i]=text.charCodeAt(i);};
  ascii(0,'RIFF');view.setUint32(4,36+pcm.length,true);ascii(8,'WAVE');ascii(12,'fmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
  view.setUint32(24,44100,true);view.setUint32(28,88200,true);view.setUint16(32,2,true);view.setUint16(34,16,true);ascii(36,'data');view.setUint32(40,pcm.length,true);
  const wav=new Uint8Array([...header,...pcm]);
  expect((await probeMp3(handle(wav),{maxReadBytes:65536,url:'/noise.mp3'})).score).toBeGreaterThan(0);
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-wav-ext-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:1<<20});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:64,maxCpuTimeMs:60000}});
   for(const extension of ['mp3','mp2','m2a','mpa']){
    writeFileSync(join(directory,`noise.${extension}`),wav);
    const result=await frontend.exec(['-y','-i',`/noise.${extension}`,'-bitexact',`/${extension}.wav`]);
    expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
    const out=new Uint8Array(readFileSync(join(directory,`${extension}.wav`)));
    expect(Buffer.compare(out.subarray(out.length-pcm.length),pcm),extension).toBe(0);
   }
   writeFileSync(join(directory,'raw.mp3'),pcm);
   expect((await probeMp3(handle(pcm),{maxReadBytes:65536,url:'/raw.mp3'})).score).toBeGreaterThan(0);
   const refused=await frontend.exec(['-y','-i','/raw.mp3','/raw.wav']);
   expect(refused.exitCode).not.toBe(0);expect(JSON.stringify(refused.diagnostics)).toMatch(/low probe score \d+; specify -f mp3/);
   expect(existsSync(join(directory,'raw.wav'))).toBe(false);
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
 it('refuses unsupported CLI requests before any output is opened',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-refuse-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000}});
   for(const name of ['s44-joint-cbr128','s44-tags-cbr96'])copyFileSync(`${fixtures}/${name}.mp3`,join(directory,`${name}.mp3`));
   copyFileSync(`${fixtures}/s44-layer2.mp2`,join(directory,'layer2.mp2'));
   writeFileSync(join(directory,'weak.mp3'),new Uint8Array(3000));
   const cases:[string[],RegExp][]=[
    [['-ss','0.1','-i','/s44-joint-cbr128.mp3','/out.wav'],/time selection and seeking/],
    [['-i','/s44-joint-cbr128.mp3','-t','0.1','/out.wav'],/output time selection/],
    [['-i','/s44-joint-cbr128.mp3','-af','volume=0.5','/out.wav'],/audio filters/],
    [['-i','/s44-joint-cbr128.mp3','-ac','1','/out.wav'],/channel and sample-rate/],
    [['-cpuflags','neon','-i','/s44-joint-cbr128.mp3','/out.wav'],/cpuflags 0/],
    [['-c:a','mp3adu','-i','/s44-joint-cbr128.mp3','/out.wav'],/Unsupported MP3 decoder/],
    [['-i','/s44-tags-cbr96.mp3','/out.wav'],/map_metadata -1/],
    [['-i','/layer2.mp2','-c','copy','/out.wav'],/framecrc or -f framemd5/],
    [['-f','mp3','-i','/weak.mp3','/out.wav'],/No MPEG audio frame|two consecutive/],
   ];
   for(const [args,message] of cases){
    const result=await ffmpeg.exec(['-y',...args]);
    expect(result.exitCode,args.join(' ')).not.toBe(0);
    expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);
    expect(existsSync(join(directory,'out.wav')),args.join(' ')).toBe(false);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
});
