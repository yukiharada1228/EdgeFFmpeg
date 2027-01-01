import {describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,existsSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Mp3Decoder} from '@edge-ffmpeg/avcodec';
import {frameCrcListing,muxMpegAudioCopyListing,openMp3} from '@edge-ffmpeg/containers';
import type {Mp3Packet} from '@edge-ffmpeg/containers';
import {divisionTabs,l1UnscaleOf,l2UnscaleGroup,mpaAllocTables,mpaL2SelectTable,mpaQuantBits,mpaQuantSteps,mpaSblimitTable,scaleFactorModshift,scaleFactorMult,scaleFactorMult2} from '../../packages/avcodec/src/mp3/layer12.js';

const fixtures='tests/fixtures/mp2';
type Native={f32Default:string;f32Scalar:string;s16Fixed:string;wavDefault:string;framecrcCopy:string};
const manifest=JSON.parse(readFileSync(`${fixtures}/manifest.json`,'utf8')) as {files:Record<string,{bytes:number;sha256:string;native:Native}>};
const files=Object.keys(manifest.files);
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const handle=(data:Uint8Array)=>Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}});
const load=(file:string)=>new Uint8Array(readFileSync(`${fixtures}/${file}`));
const budget={maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000};

/* Independent restatements of the decode_init_static / mpegaudiodec_common.c
 * arithmetic: BigInt for the 64-bit fixed-point products and the Float32Array
 * store for binary32 rounding. */
const FRAC=23n;
function naiveScaleFactorMult(float:boolean):number[][]{
 const rows:number[][]=[];
 for(let n=2;n<=16;n++){
  const norm=((1n<<BigInt(n))<<FRAC)/((1n<<BigInt(n))-1n),f32=new Float32Array(1);
  rows.push([2.0,1.5874010518,1.2599210498].map(c=>{
   if(float){f32[0]=c;f32[0]=f32[0]!*Number(norm);return Math.trunc(f32[0]!);}
   const fixr=BigInt(Math.floor(c*2**23+0.5));return Number((norm*fixr)>>FRAC);
  }));
 }
 return rows;
}
function naiveL1(mult:number[][],n:number,mant:number,sf:number):number{
 const shift=BigInt(Math.floor(sf/3)+n),value=BigInt(mant-(1<<n)+1)*BigInt(mult[n-1]![sf%3]!);
 return Number(BigInt.asIntN(32,(value+(1n<<(shift-1n)))>>shift));
}
function naiveL2(steps:number,mant:number,sf:number):number{
 const mult2=[4/3,4/5,4/9].map(v=>[1.0,0.7937005259,0.6299605249].map(c=>Math.floor(c*v*2**23+0.5)));
 const shift=BigInt(Math.floor(sf/3)),value=BigInt(mant-Math.floor(steps/2))*BigInt(mult2[Math.floor(steps/4)]![sf%3]!);
 return Number(shift>0n?(value+(1n<<(shift-1n)))>>shift:value);
}
/** ISO 11172-3 Table B.2 selection as the reference restates it, written as explicit conditions. */
function naiveSelect(kbps:number,channels:number,freq:number,lsf:number):number{
 if(lsf)return 4;
 const perChannel=Math.floor(kbps/channels);
 if(perChannel>=56&&(freq===48000||perChannel<=80))return 0;
 if(perChannel>=96)return freq===48000?3:1;
 if(perChannel<=48)return freq===32000?3:2;
 return 3;
}

describe('MPEG audio Layer I/II tables and unscaling',()=>{
 it('derives scale_factor_mult (float and fixed), scale_factor_mult2, modshift and the division tables like independent restatements',()=>{
  for(const float of [true,false])expect(scaleFactorMult(float).map(row=>Array.from(row))).toEqual(naiveScaleFactorMult(float));
  // The float build truncates a binary32 product, so it differs from the fixed build in low bits.
  expect(scaleFactorMult(true).some((row,i)=>row.some((v,j)=>v!==scaleFactorMult(false)[i]![j]))).toBe(true);
  expect(scaleFactorMult2.map(row=>Array.from(row))).toEqual([4/3,4/5,4/9].map(v=>[1.0,0.7937005259,0.6299605249].map(c=>Math.floor(c*v*2**23+0.5))));
  for(let i=0;i<64;i++)expect([scaleFactorModshift[i]!&3,scaleFactorModshift[i]!>>2]).toEqual([i%3,Math.floor(i/3)]);
  for(const [index,steps] of [[0,3],[1,5],[3,9]] as const){
   const table=divisionTabs[index]!;
   for(let v=0;v<table.length;v++)expect([table[v]!&15,(table[v]!>>4)&15,table[v]!>>8]).toEqual([v%steps,Math.floor(v/steps)%steps,Math.floor(v/steps/steps)]);
  }
  expect([divisionTabs[0]!.length,divisionTabs[1]!.length,divisionTabs[2],divisionTabs[3]!.length]).toEqual([64,256,null,2048]);
 });
 it('walks every allocation table and selects tables like ISO 11172-3 Table B.2',()=>{
  expect(mpaSblimitTable).toEqual([27,30,8,12,30]);
  for(let q=0;q<17;q++)expect(mpaQuantBits[q]!<0?Math.ceil(Math.log2(mpaQuantSteps[q]!**3)):mpaQuantBits[q]).toBe(Math.abs(mpaQuantBits[q]!));
  for(let t=0;t<5;t++){
   const table=mpaAllocTables[t]!;let j=0;
   for(let i=0;i<mpaSblimitTable[t]!;i++){const nbal=table[j]!;expect(nbal).toBeGreaterThanOrEqual(2);const row=Array.from(table.subarray(j+1,j+(1<<nbal)));expect(row[0]).toBe(0);expect([...row].sort((a,b)=>a-b)).toEqual(row);j+=1<<nbal;}
   expect(j).toBeLessThanOrEqual(table.length);
  }
  let checked=0;
  for(const lsf of [0,1])for(const kbps of [8,16,24,32,40,48,56,64,80,96,112,128,144,160,176,192,224,256,320,384])for(const channels of [1,2])for(const freq of [48000,44100,32000,24000,22050,16000]){expect(mpaL2SelectTable(kbps,channels,freq,lsf),`${kbps}/${channels}/${freq}/${lsf}`).toBe(naiveSelect(kbps,channels,freq,lsf));checked++;}
  expect(checked).toBe(480);
 });
 it('unscales Layer I and non-grouped Layer II samples and grouped Layer II triples like BigInt restatements',()=>{
  let checked=0;
  for(const float of [true,false]){
   const mult=naiveScaleFactorMult(float);
   for(let n=1;n<16;n++)for(let sf=0;sf<64;sf++){
    const top=(1<<(n+1))-1,mants=n<=8?Array.from({length:top+1},(_,i)=>i):[0,1,2,(1<<n)-1,1<<n,(1<<n)+1,top-1,top,Math.floor(top/3),Math.floor(top*2/3)];
    for(const mant of mants){expect(l1UnscaleOf(float,n,mant,sf)).toBe(naiveL1(mult,n,mant,sf));checked++;}
   }
  }
  for(const steps of [3,5,9])for(let mant=0;mant<16;mant++)for(let sf=0;sf<64;sf++){expect(l2UnscaleGroup(steps,mant,sf)).toBe(naiveL2(steps,mant,sf));checked++;}
  expect(checked).toBeGreaterThan(80000);
 });
});

describe('mp1/mp2 decoding, demuxing and stream copy against recorded native digests',()=>{
 it('records every fixture unchanged',()=>{
  for(const file of files)expect([load(file).length,sha(load(file))],file).toEqual([manifest.files[file]!.bytes,manifest.files[file]!.sha256]);
  expect(files.length).toBe(28);
 });
 it('decodes every fixture untrimmed like native float (NEON and -cpuflags 0) and fixed output',async()=>{
  let compared=0;
  for(const file of files){
   const input=await openMp3(handle(load(file)),{maxReadBytes:4096,url:`/${file}`}),layer=file.endsWith('.mp1')?1:2;
   expect([input.info.codec,input.info.layer,input.info.samplesPerFrame,input.info.startSkipSamples,input.info.vbr],file).toEqual([layer===1?'mp1':'mp2',layer,layer===1?384:1152,0,null]);
   for(const mode of ['f32Default','f32Scalar','s16Fixed'] as const){
    const decoder=new Mp3Decoder({arithmetic:mode==='s16Fixed'?'fixed':'float',scalar:mode==='f32Scalar'}),chunks:Uint8Array[]=[];
    for await(const packet of input.packets()){
     expect(packet.duration).toBe(BigInt((layer===1?384:1152)*14112000/input.info.sampleRate));
     const frame=decoder.decode(packet.data)!;
     const out=mode==='s16Fixed'?new Int16Array(frame.samples*frame.channels):new Float32Array(frame.samples*frame.channels);
     for(let i=0;i<frame.samples;i++)for(let c=0;c<frame.channels;c++)out[i*frame.channels+c]=frame.planes[c]![i]!;
     chunks.push(new Uint8Array(out.buffer));
    }
    const bytes=new Uint8Array(chunks.reduce((n,c)=>n+c.length,0));let at=0;for(const c of chunks){bytes.set(c,at);at+=c.length;}
    expect(sha(bytes),`${file}/${mode}`).toBe(manifest.files[file]!.native[mode]);compared++;
   }
  }
  expect(compared).toBe(files.length*3);
 },120000);
 it('writes the default (fixed decoder) WAV and the stream copy framecrc like native through the CLI',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp2-unit-cli-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget});
   let compared=0;
   for(const file of files){
    copyFileSync(`${fixtures}/${file}`,join(directory,file));
    for(const [key,args,target] of [['wavDefault',['-bitexact'],'out.wav'],['framecrcCopy',['-c','copy','-bitexact','-f','framecrc'],'out.crc']] as const){
     const result=await frontend.exec(['-y','-i',`/${file}`,...args,`/${target}`]);
     expect(result.exitCode,`${file} ${JSON.stringify(result.diagnostics)}`).toBe(0);
     expect(sha(new Uint8Array(readFileSync(join(directory,target)))),`${file}/${key}`).toBe(manifest.files[file]!.native[key]);compared++;
    }
   }
   expect(compared).toBe(files.length*2);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
 it('lists copied packets with skip side data, frame limits and the start-time offset',async()=>{
  const chunks:Uint8Array[]=[];let committed=false;
  const writer={async write(chunk:Uint8Array){chunks.push(chunk.slice());},async commit(){committed=true;},async abort(){throw new Error('unexpected abort');}};
  const packet=(pts:bigint,skip=0,discard=0):Mp3Packet=>({data:Uint8Array.of(1,2,3),position:0n,pts,duration:368640n,skipSamples:skip,discardPadding:discard});
  async function* packets(){yield packet(0n,1105);yield packet(368640n);yield packet(737280n,0,300);yield packet(1105920n);}
  await muxMpegAudioCopyListing(writer,{codec:'mp3',sampleRate:44100,channelLayout:'stereo',timestampOffset:-353604n},packets(),{listing:frameCrcListing,maxWriteBytes:7,bitexact:true,maxPackets:3n});
  const text=new TextDecoder().decode(Buffer.concat(chunks));
  // Adler-32 of [1,2,3] is 0x000a0006 (seed 0); the side data are le32 skip, le32 discard and two zero bytes.
  const side=(skip:number,discard:number)=>{const b=Buffer.alloc(10);b.writeUInt32LE(skip,0);b.writeUInt32LE(discard,4);let a=0,s=0;for(const x of b){a=(a+x)%65521;s=(s+a)%65521;}return `0x${((s*65536+a)>>>0).toString(16).padStart(8,'0')}`;};
  expect(text).toBe(`#tb 0: 1/14112000\n#media_type 0: audio\n#codec_id 0: mp3\n#sample_rate 0: 44100\n#channel_layout_name 0: stereo\n`+
   `0,    -353604,    -353604,   368640,        3, 0x000a0006, S=1, Skip Samples,       10, ${side(1105,0)}\n`+
   `0,      15036,      15036,   368640,        3, 0x000a0006\n`+
   `0,     383676,     383676,   368640,        3, 0x000a0006, S=1, Skip Samples,       10, ${side(0,300)}\n`);
  expect(committed).toBe(true);
 });
});

describe('mp1/mp2 refusals',()=>{
 it('refuses CRC mismatches in Layer I and Layer II frames and free-format headers in the decoder',async()=>{
  for(const file of ['l1-s32-mono-128-crc.mp1','l2-s44-stereo-96-crc.mp2','l2-s22-intensity-64-crc.mp2']){
   const input=await openMp3(handle(load(file)),{maxReadBytes:4096});
   let first:Uint8Array|undefined;for await(const packet of input.packets()){first=packet.data.slice();break;}
   expect(new Mp3Decoder({arithmetic:'fixed'}).decode(first!)!.samples).toBe(file.endsWith('.mp1')?384:1152);
   first![6]=first![6]!^0x01;
   for(const arithmetic of ['fixed','float'] as const)expect(()=>new Mp3Decoder({arithmetic}).decode(first!),file).toThrow(/CRC mismatch/);
  }
  // Layer II free format (bitrate index 0).
  expect(()=>new Mp3Decoder({arithmetic:'float'}).decode(Uint8Array.of(0xff,0xfd,0x00,0x44,...new Array(400).fill(0)))).toThrow(/Free-format/);
 });
 it('refuses junk between Layer II frames and layer changes within a stream',async()=>{
  const base=load('s48-stereo-192-mp2.mp2');
  const junk=new Uint8Array([...base.subarray(0,576*2),9,9,9,...base.subarray(576*2)]);
  const opened=await openMp3(handle(junk),{maxReadBytes:512});
  await expect((async()=>{for await(const packet of opened.packets())void packet;})()).rejects.toThrow(/Junk between MP3 frames/);
  const mixed=new Uint8Array([...load('l2-s48-intensity-128.mp2'),...load('l1-s48-joint-256.mp1')]);
  const changing=await openMp3(handle(mixed),{maxReadBytes:512});
  await expect((async()=>{for await(const packet of changing.packets())void packet;})()).rejects.toThrow(/parameter changes/);
 });
 it('refuses unsupported stream copy and decode requests before any output is opened',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp2-refuse-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget});
   copyFileSync(`${fixtures}/s44-stereo-160-mp2.mp2`,join(directory,'in.mp2'));copyFileSync(`${fixtures}/l1-s44-stereo-384.mp1`,join(directory,'in.mp1'));
   writeFileSync(join(directory,'crc.mp2'),(()=>{const b=load('l2-s44-stereo-96-crc.mp2');b[7]=b[7]!^0x04;return b;})());
   const cases:[string[],string,RegExp][]=[
    [['-i','/in.mp2','-c','copy'],'out.wav',/framecrc or -f framemd5/],
    [['-i','/in.mp2','-c','copy','-f','mp2'],'out.mp2',/framecrc or -f framemd5/],
    [['-i','/in.mp1','-c:a','copy','-ss','0.1','-f','framecrc'],'out.crc',/output time selection/],
    [['-ss','0.1','-i','/in.mp1','-c','copy','-f','framecrc'],'out.crc',/time selection and seeking/],
    [['-i','/in.mp2','-c','copy','-af','volume=2','-f','framecrc'],'out.crc',/Unsupported MPEG audio stream copy output option/],
    [['-i','/in.mp2','-c','copy','-cpuflags','0','-f','framecrc'],'out.crc',/Unsupported MPEG audio stream copy (global|output) option: -cpuflags/],
    [['-c:a','mp2adu','-i','/in.mp2'],'out.wav',/Unsupported MP3 decoder: mp2adu/],
    [['-i','/in.mp1','-ar','22050'],'out.wav',/channel and sample-rate/],
    [['-i','/crc.mp2'],'out.wav',/CRC mismatch/]];
   for(const [args,output,message] of cases){
    const result=await ffmpeg.exec(['-y',...args,`/${output}`]);
    expect(result.exitCode,args.join(' ')).not.toBe(0);
    expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);
    expect(existsSync(join(directory,output)),args.join(' ')).toBe(false);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
});
