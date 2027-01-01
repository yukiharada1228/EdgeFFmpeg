import {beforeAll,describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Mdct15} from '../../packages/avcodec/src/opus/mdct.js';
import {opusDeemphasis,opusPostfilter} from '../../packages/avcodec/src/opus/dsp.js';
import {darwinExp2f,darwinSincosf} from '../../packages/avcodec/src/opus/libm.js';
import {celtAlphaCoef,celtBetaCoef,celtMeanEnergy,celtPostfilterTaps,celtWindow2,celtWindowPadded,opusDeemphWeights} from '../../packages/avcodec/src/opus/tables.js';
import {pinnedReference} from '../helpers/reference-identity.js';

const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe'),fixtures=resolve('tests/fixtures/opus');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const manifest=JSON.parse(readFileSync(join(fixtures,'manifest.json'),'utf8')) as {files:Record<string,{bytes:number;sha256:string;channels:number;nativeF32le:string|null}>};
/** n-: the reference's native (CELT-only) encoder; v-: RFC 6716/8251 test vector runs; m-: multistream; g-/t-: gain,
 * pre-skip and end trimming; e-: one rejected packet; r-: refused mapping families. */
const decodable=Object.keys(manifest.files).filter(name=>!name.startsWith('r-')).sort();
const native=(args:string[])=>execFileSync(ffmpeg,['-v','error','-nostdin',...args],{maxBuffer:1<<28,timeout:60000,stdio:['ignore','pipe','pipe']});
let seed=0x3c6ef372;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const floats=(n:number,scale:number)=>Float32Array.from({length:n},()=>Math.fround((random()*2-1)*scale*(random()<0.05?0:random()<0.1?100:1)));
const frontendFor=async(directory:string)=>{
 const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
 return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:120000}});
};
const copyFixture=(directory:string,name:string)=>{const bytes=readFileSync(join(fixtures,name));expect(sha(bytes),name).toBe(manifest.files[name]!.sha256);copyFileSync(join(fixtures,name),join(directory,name));};

beforeAll(()=>{
 const identity=pinnedReference().ffmpeg;
 execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','opus'],{timeout:120000,maxBuffer:1<<20});
 const provenance=JSON.parse(readFileSync('.build/oracles/opus/provenance.json','utf8'));
 expect(sha(readFileSync('.build/oracles/opus/native'))).toBe(provenance.binarySha256);
 expect(provenance.reference.artifacts.ffmpeg).toBe(identity);
 expect(sha(readFileSync('tools/differential-runner/opus/oracle.c'))).toBe(provenance.sourceSha256);
},180000);

const u32=(value:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(value>>>0);return b;};
const f32=(value:number)=>{const b=Buffer.alloc(4);b.writeFloatLE(value);return b;};
/** Runs the oracle's "dsp" mode over cases and compares every output float bit for bit. */
function runOracle(mode:string,chunks:Buffer[],expected:Float32Array[],labels:string[]):void{
 const directory=mkdtempSync(join(tmpdir(),`edge-opus-${mode}-`));
 try{
  const input=join(directory,'in'),output=join(directory,'out');
  writeFileSync(input,Buffer.concat([u32(expected.length),...chunks]));
  execFileSync(resolve('.build/oracles/opus/native'),[mode,input,output],{timeout:120000});
  const bytes=new Uint8Array(readFileSync(output)),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let at=0;
  expected.forEach((values,k)=>{const bits=new Uint32Array(values.buffer,values.byteOffset,values.length);for(let i=0;i<bits.length;i++){const got=view.getUint32(at,true);if(got!==bits[i])throw new Error(`${labels[k]}[${i}]: ${bits[i]!.toString(16)} != ${got.toString(16)}`);at+=4;}});
  expect(at).toBe(bytes.length);
 }finally{rmSync(directory,{recursive:true,force:true});}
}

describe('opus tables, libm and DSP kernels against the pinned static libavcodec, libavutil and host libm',()=>{
 it('holds the CELT float tables exactly like the reference library',()=>{
  const tables=[celtMeanEnergy,celtAlphaCoef,celtBetaCoef,celtPostfilterTaps,celtWindowPadded,celtWindow2,opusDeemphWeights];
  runOracle('tables',[],tables.map(t=>Float32Array.from(t)),['mean','alpha','beta','taps','window','window2','deemph']);
 });
 it('reproduces the host exp2f and __sincosf_stret over dense and edge arguments',()=>{
  const chunks:Buffer[]=[],expected:Float32Array[]=[],labels:string[]=[];
  const exp:number[]=[];
  for(let i=0;i<20000;i++)exp.push(Math.fround((random()*2-1)*(random()<0.1?300:40)));
  exp.push(...[0,-0,1,-1,31.999998,32,-150,-149.5,-126,127.99999,128,255.99998,256,-256,-1e30,1e30,Infinity,-Infinity,2**-24,-(2**-24),0x171546/2**20*2**-24].map(Math.fround));
  chunks.push(Buffer.of(0),u32(exp.length),...exp.map(f32));expected.push(Float32Array.from(exp,darwinExp2f));labels.push('exp2f');
  const angles:number[]=[];
  for(let len=2;len<=176;len++)for(let spread=1;spread<=3;spread++)for(let k=1;2*k<len;k++){const gain=Math.fround(Math.fround(len)/Math.fround(len+(20-5*spread)*k));angles.push(Math.fround(Math.PI*gain*gain*0.25));}
  for(let i=0;i<5000;i++)angles.push(Math.fround((random()*2-1)*119));
  const sc=new Float32Array(2*angles.length);angles.forEach((x,i)=>{const [s,c]=darwinSincosf(x);sc[2*i]=s;sc[2*i+1]=c;});
  chunks.push(Buffer.of(1),u32(angles.length),...angles.map(f32));expected.push(sc);labels.push('sincosf');
  runOracle('libm',chunks,expected,labels);
 },120000);
 it('matches the av_tx 15xM inverse MDCTs, ff_opus_postfilter_neon and ff_opus_deemphasis_neon',()=>{
  const chunks:Buffer[]=[],expected:Float32Array[]=[],labels:string[]=[];
  const mdcts=new Map<number,Mdct15>();
  for(let n=0;n<32;n++){
   const len=120<<(n%4),stride=n%3===0?1:n%3===1?2:4,input=floats(len*stride,30000),out=new Float32Array(len);
   if(!mdcts.has(len))mdcts.set(len,new Mdct15(len,-1/32768));
   mdcts.get(len)!.run(out,0,input,0,stride);
   chunks.push(Buffer.of(0),u32(len),u32(stride),Buffer.from(input.buffer));expected.push(out);labels.push(`imdct${len}x${stride} ${n}`);
  }
  for(let n=0;n<24;n++){
   const period=15+Math.floor(random()*1010),len=(1+Math.floor(random()*8))*120,data=floats(1024+len,1),gains=Float32Array.of(Math.fround(random()*0.8),Math.fround(random()*0.3),Math.fround(random()*0.15));
   const out=data.slice();opusPostfilter(out,1024,period,gains,len);
   chunks.push(Buffer.of(1),u32(period),u32(len),Buffer.from(gains.buffer),Buffer.from(data.buffer));expected.push(out);labels.push(`postfilter ${period} ${len}`);
  }
  for(let n=0;n<24;n++){
   const len=120<<(n%4),x=floats(len,1),coeff=n%5===0?0:Math.fround(random()*2-1),y=new Float32Array(len+1);
   y[len]=opusDeemphasis(y,0,x,0,coeff,opusDeemphWeights,len);
   chunks.push(Buffer.of(2),u32(len),f32(coeff),Buffer.from(x.buffer));expected.push(y);labels.push(`deemphasis ${len}`);
  }
  runOracle('dsp',chunks,expected,labels);
 },120000);
});

describe('opus decoder against the pinned ffmpeg',()=>{
 it('decodes every Ogg, Matroska and WebM fixture to the native fltp samples (f32le) byte for byte',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-opus-decode-'));
  try{
   const frontend=await frontendFor(directory);let compared=0;
   for(const name of decodable){
    copyFixture(directory,name);
    const result=await frontend.exec(['-y','-i',`/${name}`,'-f','f32le',`/${name}.f32`]);
    expect(result.exitCode,`${name}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
    const expected=native(['-i',join(directory,name),'-f','f32le','-']);
    expect(sha(expected),`${name} native hash drift`).toBe(manifest.files[name]!.nativeF32le);
    expect(Buffer.compare(readFileSync(join(directory,`${name}.f32`)),expected),name).toBe(0);compared++;
   }
   expect(compared).toBe(decodable.length);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },600000);
});

describe('opus CLI decoding against native command output',()=>{
 const variants:[string,string[],string[],string][]=[
  ['wav-bitexact',[],['-bitexact'],'wav'],['wav',[],[],'wav'],['wav-f32',[],['-c:a','pcm_f32le','-bitexact'],'wav'],['wav-s24',[],['-c:a','pcm_s24le'],'wav'],
  ['s16le',[],['-f','s16le'],'raw'],['s32le',[],['-f','s32le'],'raw'],['s16be',[],['-f','s16be'],'raw'],['u8',[],['-f','u8'],'raw'],['mulaw',[],['-f','mulaw'],'raw'],
  ['framecrc',[],['-f','framecrc'],'crc'],['framemd5',[],['-f','framemd5'],'md5'],['frames3',[],['-frames:a','3','-f','framecrc'],'crc'],
  ['aiff',[],['-f','aiff'],'aiff'],['au',[],['-f','au'],'au'],['explicit-decoder',['-c:a','opus'],['-map','0:a:0','-map_metadata','-1','-f','framemd5'],'md5'],
  ['phase-inv-off',['-apply_phase_inv','0'],['-f','framecrc'],'crc']];
 const gapped=new Set(['t-drain.ogg','v-redundancy.ogg','v-silk-nb.ogg','v-switch.mka','v-switch.ogg']);
 it('matches native bytes for every fixture and output family',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-opus-cli-'));
  try{
   const frontend=await frontendFor(directory);let compared=0,skipped=0;const refused:string[]=[];
   for(const name of decodable){
    copyFixture(directory,name);
    for(const [label,inputOptions,outputOptions,extension] of variants){
     if(label==='aiff'&&manifest.files[name]!.channels>2){skipped++;continue;}
     const target=`${name}.${label}.${extension}`;
     const result=await frontend.exec(['-y',...inputOptions,'-i',`/${name}`,...outputOptions,`/${target}`]);
     if(label==='wav-f32'&&result.exitCode!==0&&JSON.stringify(result.diagnostics).includes('timestamps with gaps')){refused.push(name);skipped++;expect(existsSync(join(directory,target))).toBe(false);continue;}
     expect(result.exitCode,`${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native(['-y',...inputOptions,'-i',join(directory,name),...outputOptions,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);compared++;
    }
   }
   expect(compared+skipped).toBe(decodable.length*variants.length);
   // The SILK resampler drain after the last packet carries that packet's pts again (decode.c last_pkt_props), which
   // the WAV fact chunk (maxpts - minpts + last duration) would count: refused for the streams ending in SILK.
   expect(refused).toEqual([...gapped].sort());
   expect(skipped).toBe(decodable.filter(name=>manifest.files[name]!.channels>2).length+gapped.size);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },1200000);
});

describe('opus CLI input forms, launcher and refusals',()=>{
 it('accepts the declared ogg, matroska and webm input formats like native',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-opus-declared-'));
  try{
   const frontend=await frontendFor(directory);let compared=0;
   const cases:[string,string][]=[['n-stereo.opus','ogg'],['m-51.ogg','ogg'],['m-51.mka','matroska'],['v-silk-wb.mkv','matroska'],['n-stereo.webm','webm'],['v-hybrid-swb.webm','matroska,webm'],['v-switch.mka','matroska,webm']];
   for(const [name,format] of cases){
    copyFixture(directory,name);
    for(const output of [['-bitexact','out.wav'],['-f','framemd5','out.md5']]){
     const target=output.at(-1)!,options=output.slice(0,-1);rmSync(join(directory,target),{force:true});
     const result=await frontend.exec(['-y','-f',format,'-i',`/${name}`,...options,`/${target}`]);
     expect(result.exitCode,`${name} -f ${format}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native(['-y','-f',format,'-i',join(directory,name),...options,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),`${name} ${target}`).toBe(0);compared++;
    }
   }
   expect(compared).toBe(14);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('runs the Node launcher on Ogg, Matroska and WebM Opus input like native',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-opus-launcher-'));
  try{
   let compared=0;
   for(const [name,args,output] of [['n-stereo.opus',['-bitexact'],'out.wav'],['m-51.ogg',['-f','framecrc'],'out.crc'],['v-silk-wb.mkv',['-c:a','pcm_f32le'],'out.wav'],['n-stereo.webm',['-f','s16le'],'out.raw'],['v-hybrid-fb-mono.ogg',['-f','framemd5'],'out.md5']] as const){
    rmSync(join(directory,'native.'+output),{force:true});rmSync(join(directory,output),{force:true});
    copyFixture(directory,name);
    const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',directory,'--','-y','-i',`/${name}`,...args,`/${output}`],{encoding:'utf8',timeout:120000});
    expect(run.status,run.stdout+run.stderr).toBe(0);
    native(['-y','-i',join(directory,name),...args,join(directory,'native.'+output)]);
    expect(Buffer.compare(readFileSync(join(directory,output)),readFileSync(join(directory,'native.'+output))),name).toBe(0);compared++;
   }
   expect(compared).toBe(5);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('drops a rejected packet like native (Error parsing the packet header) and keeps decoding',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-opus-badpacket-'));
  try{
   const frontend=await frontendFor(directory);
   copyFixture(directory,'e-badpacket.ogg');
   for(const output of [['-f','framecrc','out.crc'],['-bitexact','out.wav']]){
    const target=output.at(-1)!,options=output.slice(0,-1);
    const result=await frontend.exec(['-y','-i','/e-badpacket.ogg',...options,`/${target}`]);
    expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
    const run=spawnSync(ffmpeg,['-v','error','-nostdin','-y','-i',join(directory,'e-badpacket.ogg'),...options,join(directory,`native.${target}`)],{encoding:'utf8'});
    expect(run.status).toBe(0);expect(run.stderr).toMatch(/Error parsing the packet header/);
    expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
 it('refuses mapping families 2 and 255, a silent channel after its stream channel, fact-chunk WAV over the drain and multichannel AIFF before any output',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-opus-refusals-'));
  try{
   const frontend=await frontendFor(directory);
   const cases:[string,string[],RegExp][]=[
    ['r-family255.ogg',['out.wav'],/channel mapping family 255 is not implemented/],
    ['r-family2.ogg',['out.wav'],/channel mapping family 2 is not implemented/],
    ['r-silence-after.ogg',['out.wav'],/silent channel 2 after channel 0 .*is not implemented/],
    ['v-silk-nb.ogg',['-c:a','pcm_f32le','out.wav'],/timestamps with gaps/],
    ['m-51.ogg',['-f','aiff','out.aiff'],/AIFF output with more than two channels/],
    ['n-stereo.opus',['-c:a','libopus','out.wav'],/The libopus decoder is not in the reference build/],
    ['n-stereo.opus',['-apply_phase_inv','maybe','out.wav'],/Unsupported -apply_phase_inv value/],
    ['n-stereo.opus',['-ss','0.5','out.wav'],/-ss on decoded Opus input is not implemented/],
   ];
   for(const [name,args,message] of cases){
    const target=args.at(-1)!;
    copyFixture(directory,name);rmSync(join(directory,target),{force:true});
    const inputSide=args[0]==='-c:a'&&args[1]==='libopus'||args[0]==='-apply_phase_inv'||args[0]==='-ss';
    const command=inputSide?['-y',...args.slice(0,-1),'-i',`/${name}`,`/${target}`]:['-y','-i',`/${name}`,...args.slice(0,-1),`/${target}`];
    const result=await frontend.exec(command);
    expect(result.exitCode,name).not.toBe(0);
    expect(JSON.stringify(result.diagnostics),`${name} ${args.join(' ')}`).toMatch(message);
    expect(result.diagnostics.at(-1)?.code,name).toBe('unsupported-command');
    expect(existsSync(join(directory,target)),name).toBe(false);
   }
   // Native decodes the refused mapping families and the fact-chunk WAV (status 0, output written).
   for(const [name,args] of [['r-family255.ogg',[]],['v-silk-nb.ogg',['-c:a','pcm_f32le']]] as const){
    rmSync(join(directory,'native.wav'),{force:true});
    const run=spawnSync(ffmpeg,['-v','error','-nostdin','-y','-i',join(directory,name),...args,join(directory,'native.wav')]);
    expect(run.status,name).toBe(0);expect(existsSync(join(directory,'native.wav')),name).toBe(true);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },180000);
});

describe('opus ffprobe against the pinned ffprobe',()=>{
 it('reports the stream and format fields of every Ogg, Matroska and WebM fixture like native',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-opus-probe-'));
  try{
   const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});let compared=0;
   for(const name of decodable){
    copyFixture(directory,name);
    const args=['-v','error','-show_streams','-show_format'];
    const result=await new FFprobe({filesystem}).exec([...args,`/${name}`]);
    expect(result.exitCode,`${name}: ${result.stderr}`).toBe(0);
    const expected=execFileSync(ffprobe,[...args,name],{cwd:directory,encoding:'utf8'});
    const text=typeof result.stdout==='string'?result.stdout:new TextDecoder().decode(result.stdout);
    expect(text.replace(`filename=/${name}`,`filename=${name}`),name).toBe(expected);compared++;
   }
   expect(compared).toBe(decodable.length);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
});
