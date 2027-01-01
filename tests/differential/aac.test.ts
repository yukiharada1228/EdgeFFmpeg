import {beforeAll,describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {InverseMdct,butterfliesFloat,scalarproductFloat,vectorFmulScalar,vectorFmulWindow} from '../../packages/avcodec/src/aac/dsp.js';
import {cbrtTab,kbdLong1024,kbdShort128,pow2sfTab,sine1024,sine128} from '../../packages/avcodec/src/aac/windows.js';
import {pinnedReference} from '../helpers/reference-identity.js';

const ffmpeg=resolve('.build/reference/ffmpeg'),fixtures=resolve('tests/fixtures/aac');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const manifest=JSON.parse(readFileSync(join(fixtures,'manifest.json'),'utf8')) as {files:Record<string,{bytes:number;sha256:string;nativeF32le:string;channels:number;patchedFrom?:string;video?:string}>};
/** Fixtures this port decodes (the MPEG-TS and SBR-signalled ones are refusal cases). */
const decodable=Object.keys(manifest.files).filter(name=>!name.endsWith('.m2t')&&!name.includes('sbr-signalled')).sort();
const native=(args:string[])=>execFileSync(ffmpeg,['-v','error','-nostdin',...args],{maxBuffer:1<<28,timeout:60000});
let seed=0x1b873593;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const floats=(n:number,scale:number)=>Float32Array.from({length:n},()=>Math.fround((random()*2-1)*scale*(random()<0.05?0:random()<0.1?1000:1)));
const frontendFor=async(directory:string)=>{
 const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
 return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:120000}});
};

beforeAll(()=>{
 const identity=pinnedReference().ffmpeg;
 execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','aac'],{timeout:60000,maxBuffer:1<<20});
 const provenance=JSON.parse(readFileSync('.build/oracles/aac/provenance.json','utf8'));
 expect(sha(readFileSync('.build/oracles/aac/native'))).toBe(provenance.binarySha256);
 expect(provenance.reference.artifacts.ffmpeg).toBe(identity);
 expect(sha(readFileSync('tools/differential-runner/aac/oracle.c'))).toBe(provenance.sourceSha256);
},120000);

describe('aac tables and DSP kernels against the pinned static libavcodec and libavutil',()=>{
 it('initializes ff_cbrt_tab, ff_aac_pow2sf_tab and the KBD and sine windows exactly like the reference library',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-tables-'));
  try{
   const out=join(directory,'tables.bin');execFileSync(resolve('.build/oracles/aac/native'),['tables','-',out],{timeout:30000});
   const bin=readFileSync(out);let at=0,values=0;
   const take=(n:number)=>{const copy=new Uint8Array(bin.subarray(at,at+n*4));at+=n*4;return new Uint32Array(copy.buffer);};
   const u=(array:Float32Array)=>new Uint32Array(array.buffer,array.byteOffset,array.length);
   for(const [name,actual] of [['ff_cbrt_tab',cbrtTab],['ff_aac_pow2sf_tab',u(pow2sfTab)],['ff_aac_kbd_long_1024',u(kbdLong1024)],['ff_aac_kbd_short_128',u(kbdShort128)],['ff_sine_1024',u(sine1024)],['ff_sine_128',u(sine128)]] as const){
    const reference=take(actual.length);
    for(let i=0;i<reference.length;i++)if(reference[i]!==actual[i])throw new Error(`${name}[${i}]: ${actual[i]!.toString(16)} != ${reference[i]!.toString(16)}`);
    values+=reference.length;
   }
   expect(at).toBe(bin.length);expect(values).toBe(8192+428+1024+128+1024+128);
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
 it('matches av_tx inverse MDCT 1024/128 and the NEON float_dsp kernels on random vectors',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-dsp-'));
  try{
   const chunks:Buffer[]=[],checks:((view:DataView,at:number)=>number)[]=[];
   const u32=(value:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(value>>>0);return b;};
   const expectFloats=(label:string,expected:Float32Array)=>(view:DataView,at:number)=>{const bits=new Uint32Array(expected.buffer,expected.byteOffset,expected.length);for(let i=0;i<bits.length;i++){const got=view.getUint32(at,true);if(got!==bits[i])throw new Error(`${label}[${i}]: ${bits[i]!.toString(16)} != ${got.toString(16)}`);at+=4;}return at;};
   const mdct1024=new InverseMdct(1024,(1/1024)/32768),mdct128=new InverseMdct(128,(1/128)/32768);
   let cases=0;
   for(let n=0;n<60;n++){
    const long=n%2===0,len=long?1024:128,input=floats(len,8192),out=new Float32Array(len);
    (long?mdct1024:mdct128).run(out,0,input,0);
    chunks.push(Buffer.of(long?0:1),Buffer.from(input.buffer));checks.push(expectFloats(`imdct${len} ${n}`,out));cases++;
   }
   for(let n=0;n<40;n++){
    const len=n%2?64:512,s0=floats(len,4),s1=floats(len,4),win=floats(2*len,1),out=new Float32Array(2*len);
    vectorFmulWindow(out,0,s0,0,s1,0,win,len);
    chunks.push(Buffer.of(2),u32(len),Buffer.from(s0.buffer),Buffer.from(s1.buffer),Buffer.from(win.buffer));checks.push(expectFloats(`window${len} ${n}`,out));cases++;
   }
   for(let n=0;n<80;n++){
    const len=4*(1+Math.floor(random()*64)),a=floats(len,1e9),b=floats(len,1e9);
    chunks.push(Buffer.of(3),u32(len),Buffer.from(a.buffer),Buffer.from(b.buffer));checks.push(expectFloats(`scalarproduct ${len}`,Float32Array.of(scalarproductFloat(a,0,b,0,len))));cases++;
   }
   for(let n=0;n<20;n++){
    const len=4*(1+Math.floor(random()*64)),a=floats(len,100),b=floats(len,100),x=a.slice(),y=b.slice();
    butterfliesFloat(x,0,y,0,len);
    chunks.push(Buffer.of(4),u32(len),Buffer.from(a.buffer),Buffer.from(b.buffer));checks.push((view,at)=>expectFloats(`butterflies v2 ${len}`,y)(view,expectFloats(`butterflies v1 ${len}`,x)(view,at)));cases++;
   }
   for(let n=0;n<20;n++){
    const len=4*(1+Math.floor(random()*64)),a=floats(len,100),scalar=floats(1,10)[0]!,out=new Float32Array(len);
    vectorFmulScalar(out,0,a,0,scalar,len);
    chunks.push(Buffer.of(5),u32(len),Buffer.from(a.buffer),Buffer.from(Float32Array.of(scalar).buffer));checks.push(expectFloats(`fmul_scalar ${len}`,out));cases++;
   }
   const input=join(directory,'dsp.in'),output=join(directory,'dsp.out');
   writeFileSync(input,Buffer.concat([u32(cases),...chunks]));
   execFileSync(resolve('.build/oracles/aac/native'),['dsp',input,output],{timeout:60000});
   const bytes=readFileSync(output),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let at=0;
   for(const check of checks)at=check(view,at);
   expect(at).toBe(bytes.length);expect(cases).toBe(220);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
});

describe('aac decoder against the pinned ffmpeg',()=>{
 it('decodes every MP4, Matroska and ADTS fixture to the native fltp samples (f32le) byte for byte',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-decode-'));
  try{
   const frontend=await frontendFor(directory);let compared=0;
   for(const name of decodable){
    const entry=manifest.files[name]!,bytes=readFileSync(join(fixtures,name));
    expect(sha(bytes),name).toBe(entry.sha256);
    copyFileSync(join(fixtures,name),join(directory,name));
    const result=await frontend.exec(['-y','-i',`/${name}`,'-f','f32le',`/${name}.f32`]);
    expect(result.exitCode,`${name}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
    const expected=native(['-i',join(directory,name),'-f','f32le','-']);
    expect(sha(expected),`${name} native hash drift`).toBe(entry.nativeF32le);
    expect(Buffer.compare(readFileSync(join(directory,`${name}.f32`)),expected),name).toBe(0);compared++;
   }
   expect(compared).toBe(decodable.length);expect(compared).toBe(32);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },600000);
});

describe('aac CLI decoding against native command output',()=>{
 const variants:[string,string[],string[],string][]=[
  ['wav-bitexact',[],['-bitexact'],'wav'],['wav',[],[],'wav'],['wav-f32',[],['-c:a','pcm_f32le','-bitexact'],'wav'],
  ['s16le',[],['-f','s16le'],'raw'],['s32le',[],['-f','s32le'],'raw'],['s16be',[],['-f','s16be'],'raw'],['u8',[],['-f','u8'],'raw'],['alaw',[],['-f','alaw'],'raw'],
  ['framecrc',[],['-f','framecrc'],'crc'],['framemd5',[],['-f','framemd5'],'md5'],['frames3',[],['-frames:a','3','-f','framecrc'],'crc'],
  ['aiff',[],['-f','aiff'],'aiff'],['au',[],['-f','au'],'au'],['explicit-decoder',['-c:a','aac'],['-map','0:a:0','-map_metadata','-1','-vn','-f','framecrc'],'crc']];
 it('matches native bytes for every fixture and output family',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-cli-'));
  try{
   const frontend=await frontendFor(directory);let compared=0;
   for(const name of decodable){
    copyFileSync(join(fixtures,name),join(directory,name));
    for(const [label,inputOptions,outputOptions,extension] of variants){
     // AIFF above two channels is refused (see the refusal test below).
     if(label==='aiff'&&manifest.files[name]!.channels>2)continue;
     const target=`${name}.${label}.${extension}`;
     // The video track next to the AAC track is deselected for the framecrc/framemd5 outputs, which could carry it.
     const output=manifest.files[name]!.video&&!outputOptions.includes('-vn')?['-vn',...outputOptions]:outputOptions;
     const result=await frontend.exec(['-y',...inputOptions,'-i',`/${name}`,...output,`/${target}`]);
     expect(result.exitCode,`${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native(['-y',...inputOptions,'-i',join(directory,name),...output,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);compared++;
    }
   }
   expect(compared).toBe(decodable.length*variants.length-decodable.filter(name=>manifest.files[name]!.channels>2).length);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },1200000);
 it('accepts the declared mp4, mov, m4a, matroska and aac input formats like native',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-declared-'));
  try{
   const frontend=await frontendFor(directory);let compared=0;
   const cases:[string,string,string[]][]=[['s48-stereo-128.m4a','mp4',[]],['s44-mono-128.m4a','mov',[]],['s22-stereo-pns-24.m4a','m4a',[]],['s44-stereo-with-video.mp4','mp4',['-vn']],['s48-stereo-96-mkv.mkv','matroska',[]],['s44-stereo-128-adts.aac','aac',[]],['s48-51-adts.aac','aac',[]]];
   for(const [name,format,extra] of cases){
    copyFileSync(join(fixtures,name),join(directory,name));
    for(const output of [['-bitexact','out.wav'],['-f','framemd5','out.md5']]){
     const target=output.at(-1)!,options=[...extra,...output.slice(0,-1)];rmSync(join(directory,target),{force:true});
     const result=await frontend.exec(['-y','-f',format,'-i',`/${name}`,...options,`/${target}`]);
     expect(result.exitCode,`${name} -f ${format}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native(['-y','-f',format,'-i',join(directory,name),...options,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),`${name} ${target}`).toBe(0);compared++;
    }
   }
   expect(compared).toBe(14);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('runs the Node launcher on MP4, Matroska and ADTS input like native',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-launcher-'));
  try{
   let compared=0;
   for(const [name,args,output] of [['s44-stereo-click-96.m4a',['-bitexact'],'out.wav'],['s48-51-256.m4a',['-f','framecrc'],'out.crc'],['s44-mono-click-mkv.mkv',['-c:a','pcm_f32le'],'out.wav'],['s22-mono-pns-adts.aac',['-f','s16le'],'out.raw']] as const){
    rmSync(join(directory,'native.'+output),{force:true});
    copyFileSync(join(fixtures,name),join(directory,name));rmSync(join(directory,output),{force:true});
    const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',directory,'--','-y','-i',`/${name}`,...args,`/${output}`],{encoding:'utf8',timeout:120000});
    expect(run.status,run.stdout+run.stderr).toBe(0);
    native(['-y','-i',join(directory,name),...args,join(directory,'native.'+output)]);
    expect(Buffer.compare(readFileSync(join(directory,output)),readFileSync(join(directory,'native.'+output))),name).toBe(0);compared++;
   }
   expect(compared).toBe(4);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('refuses HE-AAC signalling, MPEG-TS AAC and multichannel AIFF, which native writes, before any output',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-aac-refusals-'));
  try{
   const frontend=await frontendFor(directory);
   for(const [name,message,format] of [['s44-stereo-sbr-signalled.m4a',/HE-AAC/,'wav'],['s48-stereo-128-ts.m2t',/not supported for decoding/,'wav'],['s48-51-256.m4a',/AIFF output with more than two channels/,'aiff']] as const){
    copyFileSync(join(fixtures,name),join(directory,name));rmSync(join(directory,'native.wav'),{force:true});
    native(['-y','-i',join(directory,name),'-f',format,join(directory,'native.wav')]);
    expect(existsSync(join(directory,'native.wav'))).toBe(true);
    const result=await frontend.exec(['-y','-i',`/${name}`,'-f',format,'/out.wav']);
    expect(result.exitCode,name).not.toBe(0);
    expect(JSON.stringify(result.diagnostics),name).toMatch(message);
    expect(existsSync(join(directory,'out.wav')),name).toBe(false);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
});
