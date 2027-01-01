import {beforeAll,describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,rmSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Mp3Decoder} from '@edge-ffmpeg/avcodec';
import {openMp3} from '@edge-ffmpeg/containers';
import {divisionTabs,l1UnscaleOf,l2UnscaleGroup,mpaAllocTables,mpaL2SelectTable,mpaQuantBits,mpaQuantSteps,mpaSblimitTable,scaleFactorModshift,scaleFactorMult,scaleFactorMult2} from '../../packages/avcodec/src/mp3/layer12.js';
import {pinnedReference} from '../helpers/reference-identity.js';

const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe'),fixtures=resolve('tests/fixtures/mp2'),mp3Fixtures=resolve('tests/fixtures/mp3');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const files=readdirSync(fixtures).filter(name=>/\.mp[12]$/.test(name)).sort();
const mp3Files=readdirSync(mp3Fixtures).filter(name=>/\.mp[23]$/.test(name)).sort();
const handle=(data:Uint8Array)=>Object.freeze({size:BigInt(data.length),async readAt(offset:bigint,length:number){return data.slice(Number(offset),Number(offset)+length);}});
const native=(args:string[])=>execFileSync(ffmpeg,['-v','error','-nostdin',...args],{maxBuffer:1<<28,timeout:60000});
const codecOf=(file:string)=>file.endsWith('.mp1')?'mp1':'mp2';
const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:60000};

beforeAll(()=>{
 const identity=pinnedReference().ffmpeg;
 for(const name of ['mp2-float','mp2-fixed']){
  execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs',name],{timeout:120000,maxBuffer:1<<22,stdio:['ignore','ignore','ignore']});
  const provenance=JSON.parse(readFileSync(`.build/oracles/${name}/provenance.json`,'utf8'));
  expect(sha(readFileSync(`.build/oracles/${name}/native`))).toBe(provenance.binarySha256);
  expect(provenance.reference.artifacts.ffmpeg).toBe(identity);
  expect(sha(readFileSync(`tools/differential-runner/mp2/${name.slice(4)}-oracle.c`))).toBe(provenance.sourceSha256);
  expect(provenance.includedSource).toBe('libavcodec/mpegaudiodec_template.c');
 }
},240000);

describe('Layer I/II tables and unscaling against the pinned template compiled with the static libavcodec',()=>{
 for(const arithmetic of ['float','fixed'] as const)it(`matches every ${arithmetic} table, allocation walk, table selection and unscale result`,()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp2-tables-'));
  try{
   const out=join(directory,'tables.bin');execFileSync(resolve(`.build/oracles/mp2-${arithmetic}/native`),['tables','-',out],{timeout:30000});
   const bin=readFileSync(out),view=new DataView(bin.buffer,bin.byteOffset,bin.byteLength);let at=0,values=0;
   const i32=()=>{const v=view.getInt32(at,true);at+=4;return v;},i16=()=>{const v=view.getInt16(at,true);at+=2;return v;};
   const same=(label:string,expected:number,actual:number)=>{if(expected!==actual)throw new Error(`${arithmetic} ${label}: ${actual} != ${expected}`);values++;};
   const mult=scaleFactorMult(arithmetic==='float');
   for(let i=0;i<15;i++)for(let j=0;j<3;j++)same(`scale_factor_mult[${i}][${j}]`,i32(),mult[i]![j]!);
   for(let i=0;i<3;i++)for(let j=0;j<3;j++)same(`scale_factor_mult2[${i}][${j}]`,i32(),scaleFactorMult2[i]![j]!);
   for(let i=0;i<64;i++)same(`modshift[${i}]`,view.getUint16((at+=2)-2,true),scaleFactorModshift[i]!);
   for(const [index,length] of [[0,64],[1,256],[3,2048]] as const)for(let i=0;i<length;i++)same(`division_tabs[${index}][${i}]`,i16(),divisionTabs[index]![i]!);
   for(let i=0;i<17;i++)same(`quant_steps[${i}]`,i32(),mpaQuantSteps[i]!);
   for(let i=0;i<17;i++)same(`quant_bits[${i}]`,i32(),mpaQuantBits[i]!);
   for(let i=0;i<5;i++)same(`sblimit[${i}]`,i32(),mpaSblimitTable[i]!);
   const walked=mpaAllocTables.map((table,t)=>{let j=0;for(let i=0;i<mpaSblimitTable[t]!;i++)j+=1<<table[j]!;return j;});
   for(let t=0;t<5;t++){
    const length=i32(),table=mpaAllocTables[t]!;same(`alloc ${t} walked length`,length,walked[t]!);
    for(let i=0;i<length;i++)same(`alloc ${t}[${i}]`,bin[at++]!,table[i]!);
   }
   const kbps=[[32,48,56,64,80,96,112,128,160,192,224,256,320,384],[8,16,24,32,40,48,56,64,80,96,112,128,144,160]],freqs=[44100,48000,32000,22050,24000,16000,11025,12000,8000];
   for(let lsf=0;lsf<2;lsf++)for(const rate of kbps[lsf]!)for(let ch=1;ch<=2;ch++)for(const freq of freqs)same(`l2_select(${rate},${ch},${freq},${lsf})`,i32(),mpaL2SelectTable(rate,ch,freq,lsf));
   for(const steps of [3,5,9])for(let mant=0;mant<16;mant++)for(let sf=0;sf<64;sf++)same(`l2_unscale_group(${steps},${mant},${sf})`,i32(),l2UnscaleGroup(steps,mant,sf));
   for(let n=1;n<16;n++)for(let sf=0;sf<64;sf++)for(let k=0;k<=32;k++){const mant=Math.trunc(k*(2**(n+1)-1)/32);same(`l1_unscale(${n},${mant},${sf})`,i32(),l1UnscaleOf(arithmetic==='float',n,mant,sf));}
   expect(at).toBe(bin.length);
   expect(values).toBe(45+9+64+64+256+2048+17+17+5+5+walked.reduce((sum,length)=>sum+length,0)+2*14*2*9+3*16*64+15*64*33);
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
});

describe('mp1/mp2 decoders and the mp3 demuxer against the pinned ffmpeg and ffprobe',()=>{
 it('decodes every fixture like native mp1float/mp2float (NEON and -cpuflags 0) and mp1/mp2',async()=>{
  let compared=0;
  for(const file of files){
   const path=join(fixtures,file),data=new Uint8Array(readFileSync(path)),input=await openMp3(handle(data),{maxReadBytes:4096,url:path}),codec=codecOf(file);
   expect(input.info.codec,file).toBe(codec);
   for(const mode of ['neon','scalar','fixed'] as const){
    const decoder=new Mp3Decoder({arithmetic:mode==='fixed'?'fixed':'float',scalar:mode==='scalar'}),chunks:Uint8Array[]=[];
    for await(const packet of input.packets()){
     const frame=decoder.decode(packet.data);if(!frame)continue;
     expect(frame.samples).toBe(codec==='mp1'?384:1152);
     const out=mode==='fixed'?new Int16Array(frame.samples*frame.channels):new Float32Array(frame.samples*frame.channels);
     for(let i=0;i<frame.samples;i++)for(let c=0;c<frame.channels;c++)out[i*frame.channels+c]=frame.planes[c]![i]!;
     chunks.push(new Uint8Array(out.buffer));
    }
    const expected=native([...(mode==='scalar'?['-cpuflags','0']:[]),'-c:a',mode==='fixed'?codec:codec+'float','-i',path,'-f',mode==='fixed'?'s16le':'f32le','-']);
    expect(expected.length,file).toBeGreaterThan(0);
    expect(Buffer.compare(Buffer.concat(chunks),expected),`${file}/${mode}`).toBe(0);compared++;
   }
  }
  expect(compared).toBe(files.length*3);
 },300000);
 it('reports ffprobe format, stream and packet fields for every fixture',async()=>{
  let fields=0,packetsCompared=0;
  const seconds=(value:bigint,den:number)=>(Number(value)*(1/den)).toFixed(6);
  for(const file of files){
   const path=join(fixtures,file),data=new Uint8Array(readFileSync(path)),input=await openMp3(handle(data),{maxReadBytes:4096,url:path}),info=input.info;
   const probe=JSON.parse(execFileSync(ffprobe,['-v','error','-show_format','-show_streams','-show_packets','-of','json',path],{encoding:'utf8',maxBuffer:1<<26,timeout:60000}));
   const stream=probe.streams[0],format=probe.format;
   const pairs:[string,unknown,unknown][]=[
    ['codec_name',info.codec,stream.codec_name],['sample_fmt','fltp',stream.sample_fmt],['sample_rate',String(info.sampleRate),stream.sample_rate],['channels',info.channels,stream.channels],
    ['channel_layout',info.channels===1?'mono':'stereo',stream.channel_layout],['time_base','1/14112000',stream.time_base],['start_pts',Number(info.startPts),stream.start_pts],
    ['start_time',seconds(info.startPts,14112000),stream.start_time],['duration_ts',info.durationTs===null?undefined:Number(info.durationTs),stream.duration_ts],
    ['duration',info.durationTs===null?undefined:seconds(info.durationTs,14112000),stream.duration],['bit_rate',info.bitRate===null?undefined:String(info.bitRate),stream.bit_rate],
    ['stream tags',JSON.stringify(Object.fromEntries(info.streamTags)),JSON.stringify(stream.tags??{})],
    ['format_name','mp3',format.format_name],['nb_streams',1,format.nb_streams],['format start_time',seconds(info.formatStartTimeUs,1000000),format.start_time],
    ['format duration',info.formatDurationUs===null?undefined:seconds(info.formatDurationUs,1000000),format.duration],['size',String(info.size),format.size],
    ['format bit_rate',info.formatBitRate===null?undefined:String(info.formatBitRate),format.bit_rate],['probe_score',info.probeScore,format.probe_score],
    ['format tags',JSON.stringify(Object.fromEntries(info.tags)),JSON.stringify(format.tags??{})]];
   for(const [field,actual,expected] of pairs){expect(actual,`${file} ${field}`).toEqual(expected);fields++;}
   const packets=[];for await(const packet of input.packets())packets.push(packet);
   expect(packets.length,`${file} packets`).toBe(probe.packets.length);
   packets.forEach((packet,i)=>{const p=probe.packets[i];expect([packet.pts,packet.duration,packet.data.length,packet.position,p.side_data_list===undefined].map(String),`${file} packet ${i}`).toEqual([p.pts,p.duration,p.size,p.pos,true].map(String));packetsCompared++;});
  }
  expect(fields).toBe(files.length*20);expect(packetsCompared).toBeGreaterThan(300);
 },300000);
});

describe('mp1/mp2 CLI decoding and stream copy against native command output',()=>{
 // [label, global, input, output, extension]; '%' is replaced by the file's fixed decoder name (mp1/mp2).
 const variants:[string,string[],string[],string[],string][]=[
  ['wav',[],[],['-bitexact'],'wav'],['wav-software',[],[],[],'wav'],['wav-float',[],['-c:a','%float'],['-bitexact'],'wav'],['wav-float-scalar',['-cpuflags','0'],['-c:a','%float'],['-bitexact'],'wav'],
  ['wav-fixed',[],['-c:a','%'],['-bitexact'],'wav'],['wav-mp3float',[],['-c:a','mp3float'],['-bitexact'],'wav'],['wav-mp3',[],['-c:a','mp3'],['-bitexact'],'wav'],
  ['wav-f32',[],[],['-c:a','pcm_f32le','-bitexact'],'wav'],['f32le-float',[],['-c:a','%float'],['-f','f32le'],'raw'],['s16le',[],[],['-f','s16le'],'raw'],
  ['s32le-float-scalar',['-cpuflags','0'],['-c:a','%float'],['-f','s32le'],'raw'],['u8',[],[],['-f','u8'],'raw'],
  ['framecrc',[],[],['-f','framecrc'],'crc'],['framecrc-float',[],['-c:a','%float'],['-f','framecrc'],'crc'],['framemd5',[],[],['-f','framemd5'],'md5'],
  ['frames3',[],[],['-frames:a','3','-f','framecrc'],'crc'],['aiff',[],[],['-f','aiff'],'aiff'],['au-float',[],['-c:a','%float'],['-f','au'],'au'],
  ['copy-framecrc',[],[],['-c','copy','-f','framecrc'],'crc'],['copy-framecrc-bitexact',[],[],['-c:a','copy','-bitexact','-f','framecrc'],'crc'],
  ['copy-framemd5',[],[],['-c','copy','-f','framemd5'],'md5'],['copy-frames2',[],[],['-c','copy','-frames:a','2','-f','framecrc'],'crc'],
  ['copy-declared',[],['-f','mp3'],['-acodec','copy','-f','framecrc'],'crc']];
 it('matches native bytes for every fixture, decoder, arithmetic profile, output family and stream copy',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp2-cli-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget});
   let compared=0;
   for(const file of files){
    copyFileSync(join(fixtures,file),join(directory,file));
    for(const [label,global,inputOptions,outputOptions,extension] of variants){
     const input=inputOptions.map(value=>value.replace('%',codecOf(file)));
     const target=`${file}.${label}.${extension}`,args=[...global,'-y',...input,'-i',`/${file}`,...outputOptions,`/${target}`];
     const result=await frontend.exec(args);
     expect(result.exitCode,`${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native([...global,'-y',...input,'-i',join(directory,file),...outputOptions,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);compared++;
    }
   }
   expect(compared).toBe(files.length*variants.length);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },900000);
 it('stream copies every Layer III and Layer II fixture of the mp3 suite, skip side data included, and decodes them to framemd5',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp3-copy-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget});
   let compared=0;
   for(const file of mp3Files){
    copyFileSync(join(mp3Fixtures,file),join(directory,file));
    for(const [label,options] of [['crc',['-c','copy','-f','framecrc']],['md5',['-c','copy','-f','framemd5']],['crc-bitexact',['-c','copy','-bitexact','-f','framecrc']],['decoded-md5',['-f','framemd5']]] as const){
     const target=`${file}.${label}`,result=await frontend.exec(['-y','-i',`/${file}`,...options,`/${target}`]);
     expect(result.exitCode,`${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native(['-y','-i',join(directory,file),...options,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);compared++;
    }
   }
   expect(compared).toBe(mp3Files.length*4);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },600000);
 it('runs the Node launcher on undeclared and declared Layer I/II input like native',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp2-launcher-'));
  try{
   let compared=0;
   for(const [file,args] of [['s44-stereo-256-mp2fixed.mp2',['-bitexact']],['l1-s48-joint-256.mp1',['-f','framecrc']],['l2-s22-intensity-64-crc.mp2',['-c','copy','-f','framecrc']]] as const){
    const extension=file.slice(file.lastIndexOf('.'));
    copyFileSync(join(fixtures,file),join(directory,`in${extension}`));
    for(const declared of [false,true]){
     const output=(args as readonly string[]).includes('framecrc')?'out.crc':'out.wav';rmSync(join(directory,output),{force:true});
     const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',directory,'--',...(declared?['-f','mp3']:[]),'-i',`/in${extension}`,...args,`/${output}`],{encoding:'utf8',timeout:120000});
     expect(run.status,run.stderr).toBe(0);
     native([...(declared?['-f','mp3']:[]),'-y','-i',join(directory,`in${extension}`),...args,join(directory,`native.${output}`)]);
     expect(Buffer.compare(readFileSync(join(directory,output)),readFileSync(join(directory,`native.${output}`))),`${file}/${declared}`).toBe(0);compared++;
    }
   }
   expect(compared).toBe(6);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('refuses what native would treat differently, with no output, while native proceeds',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp2-refusal-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
   const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget});
   // A damaged allocation bit under the Layer II CRC: native logs the mismatch and decodes on.
   const crc=Buffer.from(readFileSync(join(fixtures,'l2-s44-stereo-96-crc.mp2')));crc[7]!^=0x04;writeFileSync(join(directory,'crc.mp2'),crc);
   copyFileSync(join(fixtures,'s48-stereo-192-mp2.mp2'),join(directory,'in.mp2'));
   const cases:[string[],string,RegExp][]=[
    [['-i','/crc.mp2'],'out.wav',/CRC mismatch/],
    [['-i','/in.mp2','-c','copy'],'out.mp2',/framecrc or -f framemd5/],
    [['-i','/in.mp2','-c','copy'],'out.wav',/framecrc or -f framemd5/],
    [['-i','/in.mp2','-c','copy','-t','0.1','-f','framecrc'],'out.crc',/output time selection/],
    [['-i','/in.mp2','-af','volume=0.5'],'out.wav',/audio filters/]];
   for(const [args,output,message] of cases){
    const result=await frontend.exec(['-y',...args,`/${output}`]);
    expect(result.exitCode,args.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);expect(existsSync(join(directory,output)),args.join(' ')).toBe(false);
    native(['-y',...args.map(arg=>arg.startsWith('/')?join(directory,arg.slice(1)):arg),join(directory,`native.${output}`)]);
    expect(existsSync(join(directory,`native.${output}`)),args.join(' ')).toBe(true);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
});
