import {beforeAll,describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,rmSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Mp3Decoder} from '@edge-ffmpeg/avcodec';
import {openMp3,probeMp3} from '@edge-ffmpeg/containers';
import {mp3DerivedTables} from '../../packages/avcodec/src/mp3/derived-tables.js';
import {applyWindowFloatC,applyWindowFloatNeon,dct32Float,imdct36BlocksFloat} from '../../packages/avcodec/src/mp3/dsp-float.js';
import {applyWindowFixed,dct32Fixed,imdct36BlocksFixed} from '../../packages/avcodec/src/mp3/dsp-fixed.js';
import {pinnedReference} from '../helpers/reference-identity.js';

const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe'),fixtures=resolve('tests/fixtures/mp3');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const names=readdirSync(fixtures).filter(name=>name.endsWith('.mp3')).map(name=>name.slice(0,-4)).sort();
const handle=(data:Uint8Array)=>Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}});
const native=(args:string[])=>execFileSync(ffmpeg,['-v','error','-nostdin',...args],{maxBuffer:1<<28,timeout:60000});
let seed=0x9e3779b9;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};

beforeAll(()=>{
 const identity=pinnedReference().ffmpeg;
 execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','mp3'],{timeout:60000,maxBuffer:1<<20});
 const provenance=JSON.parse(readFileSync('.build/oracles/mp3/provenance.json','utf8'));
 expect(sha(readFileSync('.build/oracles/mp3/native'))).toBe(provenance.binarySha256);
 expect(provenance.reference.artifacts.ffmpeg).toBe(identity);
 expect(sha(readFileSync('tools/differential-runner/mp3/oracle.c'))).toBe(provenance.sourceSha256);
},120000);

describe('mp3 tables and DSP kernels against the pinned static libavcodec',()=>{
 it('initializes every derived table exactly like the reference library and host libm',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-tables-'));
  try{
   const out=join(directory,'tables.bin');execFileSync(resolve('.build/oracles/mp3/native'),['tables','-',out],{timeout:30000});
   const bin=readFileSync(out),t=mp3DerivedTables();let at=0;
   const take=<T>(make:(buffer:ArrayBuffer)=>T,bytes:number)=>{const copy=new Uint8Array(bin.subarray(at,at+bytes));at+=bytes;return make(copy.buffer);};
   const flat=(rows:readonly ArrayLike<number>[])=>rows.flatMap(row=>Array.from(row));
   const expected:[string,ArrayLike<number>,ArrayLike<number>][]=[
    ['table_4_3_value',take(b=>new Uint32Array(b),32828*4),t.table43Value],['table_4_3_exp',take(b=>new Int8Array(b),32828),t.table43Exp],
    ['expval_float',take(b=>new Float32Array(b),8192*4),t.expvalFloat],['expval_fixed',take(b=>new Uint32Array(b),8192*4),t.expvalFixed],
    ['mdct_win_float',take(b=>new Float32Array(b),320*4),flat(t.mdctWinFloat)],['mdct_win_fixed',take(b=>new Int32Array(b),320*4),flat(t.mdctWinFixed)],
    ['synth_window_float',take(b=>new Float32Array(b),768*4),t.synthWindowFloat],['synth_window_fixed',take(b=>new Int32Array(b),768*4),t.synthWindowFixed],
    ['is_table_lsf_float',take(b=>new Float32Array(b),64*4),t.isTableLsfFloat.flatMap(flat)],['is_table_lsf_fixed',take(b=>new Int32Array(b),64*4),t.isTableLsfFixed.flatMap(flat)]];
   expect(at).toBe(bin.length);
   let values=0;
   for(const [name,reference,actual] of expected){expect(actual.length,name).toBe(reference.length);for(let i=0;i<reference.length;i++)if(!Object.is(reference[i],actual[i]))throw new Error(`${name}[${i}]: ${actual[i]} != ${reference[i]}`);values+=reference.length;}
   expect(values).toBe(32828*2+8192*2+320*2+768*2+64*2);
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
 it('matches dct32, imdct36 blocks and the C and NEON synthesis windows on random vectors',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-dsp-'));
  try{
   const t=mp3DerivedTables(),chunks:Buffer[]=[],checks:((out:DataView,at:number)=>number)[]=[];
   const u32=(v:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(v>>>0);return b;};
   const floats=(n:number,scale:number)=>Float32Array.from({length:n},()=>(random()*2-1)*scale*(random()<0.05?0:1));
   const ints=(n:number,scale:number)=>Int32Array.from({length:n},()=>Math.floor((random()*2-1)*scale));
   let cases=0;
   for(let n=0;n<200;n++){
    const fixed=n%2===1,src=fixed?ints(32,1<<26):floats(32,1<<8);
    chunks.push(Buffer.of(fixed?1:0),Buffer.from(src.buffer));
    const out=fixed?new Int32Array(32):new Float32Array(32);
    if(fixed)dct32Fixed(out as Int32Array,0,src as Int32Array,0);else dct32Float(out as Float32Array,0,src as Float32Array,0);
    checks.push((view,at)=>{for(let i=0;i<32;i++)expect(view.getUint32(at+i*4,true),`dct32 ${n}/${i}`).toBe(new Uint32Array(out.buffer)[i]);return at+128;});cases++;
   }
   for(let n=0;n<240;n++){
    const fixed=n%2===1,count=1+Math.floor(random()*32),switchPoint=random()<0.3?1:0,blockType=[0,1,3][Math.floor(random()*3)]!;
    const input=fixed?ints(576,1<<24):floats(576,1<<4),buf=fixed?ints(576,1<<22):floats(576,1<<2);
    chunks.push(Buffer.of(fixed?3:2),Buffer.from(Int32Array.of(count,switchPoint,blockType).buffer),Buffer.from(input.buffer.slice(0)),Buffer.from(buf.buffer.slice(0)));
    const out=fixed?new Int32Array(576):new Float32Array(576);
    if(fixed)imdct36BlocksFixed(out as Int32Array,0,buf as Int32Array,0,input as Int32Array,0,count,switchPoint,blockType,t.mdctWinFixed);
    else imdct36BlocksFloat(out as Float32Array,0,buf as Float32Array,0,input as Float32Array,0,count,switchPoint,blockType,t.mdctWinFloat);
    checks.push((view,at)=>{for(const [label,array] of [['out',out],['buf',buf],['in',input]] as const)for(let i=0;i<576;i++){expect(view.getUint32(at,true),`imdct36 ${n} ${label}[${i}]`).toBe(new Uint32Array(array.buffer)[i]);at+=4;}return at;});cases++;
   }
   for(let n=0;n<160;n++){
    const kind=4+(n%4),fixed=kind===5||kind===7,synth=fixed?ints(1024,1<<28):floats(1024,1/64),dither=fixed?Math.floor(random()*(1<<24)):0;
    chunks.push(Buffer.of(kind),Buffer.from(synth.buffer.slice(0)),u32(dither));
    const samples=fixed?new Int16Array(32):new Float32Array(32),copy=fixed?Int32Array.from(synth as Int32Array):Float32Array.from(synth as Float32Array);
    let state=dither;
    if(kind===4)applyWindowFloatC(copy as Float32Array,0,t.synthWindowFloat,samples as Float32Array,0,1);
    else if(kind===6)applyWindowFloatNeon(copy as Float32Array,0,t.synthWindowFloat,samples as Float32Array,0,1);
    else state=applyWindowFixed(copy as Int32Array,0,t.synthWindowFixed,dither,samples as Int16Array,0,1);
    checks.push((view,at)=>{
     for(let i=0;i<32;i++){if(fixed){expect(view.getInt16(at,true),`window ${kind} ${n}/${i}`).toBe(samples[i]);at+=2;}else{expect(view.getUint32(at,true),`window ${kind} ${n}/${i}`).toBe(new Uint32Array(samples.buffer)[i]);at+=4;}}
     if(!fixed)state=view.getInt32(at,true);
     expect(view.getInt32(at,true),`dither ${kind} ${n}`).toBe(state);at+=4;
     for(let i=0;i<1024;i++){expect(view.getUint32(at,true)).toBe(new Uint32Array(copy.buffer)[i]);at+=4;}
     return at;
    });cases++;
   }
   const input=join(directory,'dsp.in'),output=join(directory,'dsp.out');
   writeFileSync(input,Buffer.concat([u32(cases),...chunks]));
   execFileSync(resolve('.build/oracles/mp3/native'),['dsp',input,output],{timeout:60000});
   const bytes=readFileSync(output),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let at=0;
   for(const check of checks)at=check(view,at);
   expect(at).toBe(bytes.length);expect(cases).toBe(600);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
});

describe('mp3 decoder and demuxer against the pinned ffmpeg and ffprobe',()=>{
 it('decodes every fixture like native mp3float (NEON, -cpuflags 0) and mp3 without sample trimming',async()=>{
  let compared=0;
  for(const name of names){
   const file=join(fixtures,`${name}.mp3`),data=new Uint8Array(readFileSync(file)),input=await openMp3(handle(data),{maxReadBytes:4096,url:file});
   for(const mode of ['neon','scalar','fixed'] as const){
    const decoder=new Mp3Decoder({arithmetic:mode==='fixed'?'fixed':'float',scalar:mode==='scalar'}),chunks:Uint8Array[]=[];
    for await(const packet of input.packets()){
     const frame=decoder.decode(packet.data);if(!frame)continue;
     const out=mode==='fixed'?new Int16Array(frame.samples*frame.channels):new Float32Array(frame.samples*frame.channels);
     for(let i=0;i<frame.samples;i++)for(let c=0;c<frame.channels;c++)out[i*frame.channels+c]=frame.planes[c]![i]!;
     chunks.push(new Uint8Array(out.buffer));
    }
    const expected=native([...(mode==='scalar'?['-cpuflags','0']:[]),'-flags2','+skip_manual',...(mode==='fixed'?['-c:a','mp3']:[]),'-i',file,'-f',mode==='fixed'?'s16le':'f32le','-']);
    expect(Buffer.compare(Buffer.concat(chunks),expected),`${name}/${mode}`).toBe(0);compared++;
   }
  }
  expect(compared).toBe(names.length*3);
 },300000);
 it('reports ffprobe format, stream, tag and packet fields for every fixture',async()=>{
  let fields=0,packetsCompared=0;
  const seconds=(value:bigint,den:number)=>(Number(value)*(1/den)).toFixed(6);
  for(const name of names){
   const file=join(fixtures,`${name}.mp3`),data=new Uint8Array(readFileSync(file)),input=await openMp3(handle(data),{maxReadBytes:4096,url:file}),info=input.info;
   const probe=JSON.parse(execFileSync(ffprobe,['-v','error','-show_format','-show_streams','-show_packets','-of','json',file],{encoding:'utf8',maxBuffer:1<<26,timeout:60000}));
   const stream=probe.streams[0],format=probe.format;
   const pairs:[string,unknown,unknown][]=[
    ['codec_name','mp3',stream.codec_name],['sample_fmt','fltp',stream.sample_fmt],['sample_rate',String(info.sampleRate),stream.sample_rate],['channels',info.channels,stream.channels],
    ['channel_layout',info.channels===1?'mono':'stereo',stream.channel_layout],['time_base','1/14112000',stream.time_base],['start_pts',Number(info.startPts),stream.start_pts],
    ['start_time',seconds(info.startPts,14112000),stream.start_time],['duration_ts',info.durationTs===null?undefined:Number(info.durationTs),stream.duration_ts],
    ['duration',info.durationTs===null?undefined:seconds(info.durationTs,14112000),stream.duration],['bit_rate',info.bitRate===null?undefined:String(info.bitRate),stream.bit_rate],
    ['stream tags',JSON.stringify(Object.fromEntries(info.streamTags)),JSON.stringify(stream.tags??{})],['replay gain side data',info.replayGain!==null,(stream.side_data_list??[]).some((entry:{side_data_type:string})=>entry.side_data_type==='Replay Gain')],
    ['format_name','mp3',format.format_name],['nb_streams',1,format.nb_streams],['format start_time',seconds(info.formatStartTimeUs,1000000),format.start_time],
    ['format duration',info.formatDurationUs===null?undefined:seconds(info.formatDurationUs,1000000),format.duration],['size',String(info.size),format.size],
    ['format bit_rate',info.formatBitRate===null?undefined:String(info.formatBitRate),format.bit_rate],['probe_score',info.probeScore,format.probe_score],
    ['format tags',JSON.stringify(Object.fromEntries(info.tags)),JSON.stringify(format.tags??{})]];
   for(const [field,actual,expected] of pairs){expect(actual,`${name} ${field}`).toEqual(expected);fields++;}
   const packets=[];for await(const packet of input.packets())packets.push(packet);
   expect(packets.length,`${name} packets`).toBe(probe.packets.length);
   packets.forEach((packet,i)=>{const p=probe.packets[i],side=p.side_data_list?.[0];expect([packet.pts,packet.duration,packet.data.length,packet.position,packet.skipSamples,packet.discardPadding].map(String),`${name} packet ${i}`).toEqual([p.pts,p.duration,p.size,p.pos,side?.skip_samples??0,side?.discard_padding??0].map(String));packetsCompared++;});
  }
  expect(fields).toBe(names.length*21);expect(packetsCompared).toBeGreaterThan(400);
 },300000);
});

describe('mp3 metadata bytes against the native dictionary',()=>{
 it('keeps raw ID3v1 and ID3v2 encoding-3 bytes exactly as ffprobe reports them without string validation',async()=>{
  const base=readFileSync(join(fixtures,'s44-joint-cbr128-notag.mp3')),directory=mkdtempSync(join(tmpdir(),'edge-mp3-tagbytes-'));
  const field=(bytes:Buffer,size:number)=>Buffer.concat([bytes,Buffer.alloc(size-bytes.length)]);
  const frame=(id:string,body:Buffer)=>Buffer.concat([Buffer.from(id,'latin1'),Buffer.from([0,0,body.length>>8,body.length&255,0,0]),body]);
  const v2=(frames:Buffer)=>Buffer.concat([Buffer.from([0x49,0x44,0x33,3,0,0,0,0,frames.length>>7,frames.length&127]),frames]);
  const cases:[string,Buffer][]=[
   ['v1-latin1',Buffer.concat([base,Buffer.from('TAG','latin1'),field(Buffer.from('Caf\xe9 \xc0 la mode  ','latin1'),30),field(Buffer.from('日本','utf8'),30),field(Buffer.from([0xff,0xfe,0x80,0x20,0x62]),30),Buffer.from('1999'),field(Buffer.from([0x63,0xe8,0xa0]),28),Buffer.from([0,7,13])])],
   ['v1-utf8',Buffer.concat([base,Buffer.from('TAG','latin1'),field(Buffer.from('Ünïcode','utf8'),30),field(Buffer.from('x'),30),field(Buffer.alloc(0),30),Buffer.from('2001'),field(Buffer.from([0xc3]),30),Buffer.from([255])])],
   ['v2-raw',Buffer.concat([v2(Buffer.concat([frame('TIT2',Buffer.from([3,0x4c,0xe9,0x6f])),frame('TXXX',Buffer.from([3,0x6b,0xff,0,0x76,0xe0])),frame('TPE1',Buffer.from([0,0xe9,0x41]))])),base])]];
  try{
   let entries=0;
   for(const [name,bytes] of cases){
    const file=join(directory,`${name}.mp3`);writeFileSync(file,bytes);
    const info=(await openMp3(handle(new Uint8Array(bytes)),{maxReadBytes:4096,url:file})).info;
    // sv=ignore prints dictionary bytes unchanged; latin1 maps each byte to one char.
    const probe=JSON.parse(execFileSync(ffprobe,['-v','error','-show_format','-show_streams','-of','json=sv=ignore',file],{maxBuffer:1<<24,timeout:60000}).toString('latin1'));
    const latin1=(entries:readonly (readonly [Uint8Array,Uint8Array])[])=>entries.map(([key,value])=>[Buffer.from(key).toString('latin1'),Buffer.from(value).toString('latin1')]);
    expect(latin1(info.tagBytes),name).toEqual(Object.entries(probe.format.tags??{}));
    expect(latin1(info.streamTagBytes),name).toEqual(Object.entries(probe.streams[0].tags??{}));
    entries+=info.tagBytes.length;
   }
   expect(entries).toBe(14);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },60000);
});

describe('mp3 CLI decoding against native command output',()=>{
 const variants:[string,string[],string[],string[],string][]=[
  ['wav',[],[],['-map_metadata','-1','-bitexact'],'wav'],['wav-scalar',['-cpuflags','0'],[],['-map_metadata','-1','-bitexact'],'wav'],
  ['wav-fixed',[],['-c:a','mp3'],['-map_metadata','-1','-bitexact'],'wav'],['wav-software',[],[],['-map_metadata','-1'],'wav'],
  ['wav-f32',[],['-c:a','mp3float'],['-c:a','pcm_f32le','-map_metadata','-1','-bitexact'],'wav'],
  ['f32le',[],[],['-f','f32le'],'raw'],['f32le-scalar',['-cpuflags','0'],[],['-f','f32le'],'raw'],['s16le-fixed',[],['-c:a','mp3'],['-f','s16le'],'raw'],
  ['s32le',[],[],['-f','s32le'],'raw'],['s16be-scalar',['-cpuflags','0'],[],['-f','s16be'],'raw'],['u8-fixed',[],['-c:a','mp3'],['-f','u8'],'raw'],['alaw',[],[],['-f','alaw'],'raw'],
  ['framecrc',[],[],['-f','framecrc'],'crc'],['framecrc-scalar',['-cpuflags','0'],[],['-f','framecrc'],'crc'],['framecrc-fixed',[],['-c:a','mp3'],['-f','framecrc'],'crc'],
  ['frames3',[],[],['-frames:a','3','-f','framecrc'],'crc'],['aiff',[],[],['-map_metadata','-1','-f','aiff'],'aiff'],['au-scalar',['-cpuflags','0'],[],['-map_metadata','-1','-f','au'],'au']];
 it('matches native bytes for every fixture, decoder, arithmetic profile and output family',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-cli-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000}});
   let compared=0;
   for(const name of names){
    copyFileSync(join(fixtures,`${name}.mp3`),join(directory,`${name}.mp3`));
    for(const [label,global,inputOptions,outputOptions,extension] of variants){
     const target=`${name}.${label}.${extension}`,args=[...global,'-y',...inputOptions,'-i',`/${name}.mp3`,...outputOptions,`/${target}`];
     const result=await frontend.exec(args);
     expect(result.exitCode,`${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native([...global,'-y',...inputOptions,'-i',join(directory,`${name}.mp3`),...outputOptions,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);compared++;
    }
   }
   expect(compared).toBe(names.length*variants.length);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },600000);
 it('runs the Node launcher on undeclared and declared MP3 input like native',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-launcher-'));
  try{
   let compared=0;
   for(const [name,args] of [['s44-joint-vbr2',['-map_metadata','-1','-bitexact']],['s8-mono-cbr8',['-f','framecrc']],['s22-click-joint-cbr64',['-c:a','pcm_f32le','-map_metadata','-1']]] as const){
    copyFileSync(join(fixtures,`${name}.mp3`),join(directory,'in.mp3'));
    for(const declared of [false,true]){
     const output=(args as readonly string[]).includes('framecrc')?'out.crc':'out.wav';rmSync(join(directory,output),{force:true});
     const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',directory,'--',...(declared?['-f','mp3']:[]),'-i','/in.mp3',...args,`/${output}`],{encoding:'utf8',timeout:120000});
     expect(run.status,run.stderr).toBe(0);
     native([...(declared?['-f','mp3']:[]),'-y','-i',join(directory,'in.mp3'),...args,join(directory,`native.${output}`)]);
     expect(Buffer.compare(readFileSync(join(directory,output)),readFileSync(join(directory,`native.${output}`))),`${name}/${declared}`).toBe(0);compared++;
    }
   }
   expect(compared).toBe(6);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('decodes native-generated WAV files carrying an MP3 extension as WAV, like native',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-wav-ext-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:1<<20});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:64,maxCpuTimeMs:60000}});
   let compared=0;
   for(const [name,source] of [['white','anoisesrc=d=1:c=white:seed=7:r=44100'],['pink','anoisesrc=d=1:c=pink:seed=3:r=22050']] as const){
    native(['-y','-f','lavfi','-i',source,...(name==='pink'?['-ac','2']:[]),'-bitexact',join(directory,`${name}.wav`)]);
    const bytes=new Uint8Array(readFileSync(join(directory,`${name}.wav`)));
    for(const extension of ['mp3','mp2','m2a','mpa']){
     const file=`${name}.${extension}`;writeFileSync(join(directory,file),bytes);
     // The stray MPEG sync in the PCM is what made the extension path refuse.
     expect((await probeMp3(handle(bytes),{maxReadBytes:65536,url:`/${file}`})).score,file).toBeGreaterThan(0);
     for(const [label,options] of [['wav',['-bitexact']],['f32',['-c:a','pcm_f32le','-bitexact']],['crc',['-f','framecrc']]] as const){
      const target=`${file}.${label}.${label==='crc'?'crc':'wav'}`;
      const result=await frontend.exec(['-y','-i',`/${file}`,...options,`/${target}`]);
      expect(result.exitCode,`${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
      native(['-y','-i',join(directory,file),...options,join(directory,`native.${target}`)]);
      expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);compared++;
     }
    }
   }
   expect(compared).toBe(2*4*3);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
 it('refuses what native would decode differently, with no output, while native proceeds',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-refusal-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000}});
   copyFileSync(join(fixtures,'s44-layer2.mp2'),join(directory,'layer2.mp2'));
   const crc=readFileSync(join(fixtures,'s44-joint-cbr128-crc.mp3')),first=(await openMp3(handle(new Uint8Array(crc)),{maxReadBytes:4096})).info.dataOffset,damaged=Buffer.from(crc);damaged[Number(first)+8]!^=0x10;writeFileSync(join(directory,'crc.mp3'),damaged);
   copyFileSync(join(fixtures,'s44-tags-cbr96.mp3'),join(directory,'tags.mp3'));
   const cases:[string[],RegExp][]=[[['-i','/layer2.mp2','-c','copy','/out.wav'],/framecrc or -f framemd5/],[['-i','/crc.mp3','/out.wav'],/CRC mismatch/],[['-i','/tags.mp3','/out.wav'],/map_metadata -1/]];
   for(const [args,message] of cases){
    const result=await frontend.exec(['-y',...args]);
    expect(result.exitCode).not.toBe(0);expect(JSON.stringify(result.diagnostics)).toMatch(message);expect(existsSync(join(directory,'out.wav'))).toBe(false);
    native(['-y',...args.map(arg=>arg.startsWith('/')?join(directory,arg.slice(1)):arg).slice(0,-1),join(directory,'native.wav')]);
    expect(existsSync(join(directory,'native.wav'))).toBe(true);rmSync(join(directory,'native.wav'));
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
});
