import {beforeAll,describe,expect,it} from 'vitest';
import {readFileSync,mkdtempSync,copyFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend} from '@edge-ffmpeg/avformat';
import {openMatroskaFile} from '@edge-ffmpeg/containers';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {InverseMdct,vectorFmulWindow} from '../../packages/avcodec/src/aac/dsp.js';
import {inverseCoupling,vectorFmul} from '../../packages/avcodec/src/vorbis/dsp.js';
import {floor1InverseDbTable,vorbisWindows} from '../../packages/avcodec/src/vorbis/tables.js';
import {pinnedReference} from '../helpers/reference-identity.js';

const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe'),fixtures=resolve('tests/fixtures/vorbis');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const manifest=JSON.parse(readFileSync(join(fixtures,'manifest.json'),'utf8')) as {files:Record<string,{bytes:number;sha256:string;channels:number;sampleRate:number;nativeF32le:string|null}>};
/** n-: reference-encoded stereo; w-: the test writer (mono .. 7.1, every block size and residue type); e-: one rejected packet. */
const decodable=Object.keys(manifest.files).filter(name=>!name.startsWith('r-')).sort();
const native=(args:string[])=>execFileSync(ffmpeg,['-v','error','-nostdin',...args],{maxBuffer:1<<28,timeout:60000,stdio:['ignore','pipe','pipe']});
let seed=0x5bd1e995;
const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
const floats=(n:number,scale:number)=>Float32Array.from({length:n},()=>Math.fround((random()*2-1)*scale*(random()<0.05?0:random()<0.1?1000:1)));
const frontendFor=async(directory:string)=>{
 const filesystem=await createNodeFileSystem({root:directory,maxReadBytes:65536,maxWriteBytes:65536});
 return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:64,maxCpuTimeMs:120000}});
};
const copyFixture=(directory:string,name:string)=>{const bytes=readFileSync(join(fixtures,name));expect(sha(bytes),name).toBe(manifest.files[name]!.sha256);copyFileSync(join(fixtures,name),join(directory,name));};

beforeAll(()=>{
 const identity=pinnedReference().ffmpeg;
 execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','vorbis'],{timeout:60000,maxBuffer:1<<20});
 const provenance=JSON.parse(readFileSync('.build/oracles/vorbis/provenance.json','utf8'));
 expect(sha(readFileSync('.build/oracles/vorbis/native'))).toBe(provenance.binarySha256);
 expect(provenance.reference.artifacts.ffmpeg).toBe(identity);
 expect(sha(readFileSync('tools/differential-runner/vorbis/oracle.c'))).toBe(provenance.sourceSha256);
},120000);

describe('vorbis tables and DSP kernels against the pinned static libavcodec and libavutil',()=>{
 it('holds ff_vorbis_vwin[0..7] and ff_vorbis_floor1_inverse_db_table exactly like the reference library',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-tables-'));
  try{
   const out=join(directory,'tables.bin');execFileSync(resolve('.build/oracles/vorbis/native'),['tables','-',out],{timeout:30000});
   const bin=new Uint8Array(readFileSync(out)),reference=new Uint32Array(bin.buffer,bin.byteOffset,bin.byteLength/4);let at=0;
   for(const [index,table] of [...vorbisWindows,floor1InverseDbTable].entries()){
    const bits=new Uint32Array(table.buffer,table.byteOffset,table.length);
    for(let i=0;i<bits.length;i++)if(bits[i]!==reference[at+i])throw new Error(`table ${index}[${i}]: ${bits[i]!.toString(16)} != ${reference[at+i]!.toString(16)}`);
    at+=bits.length;
   }
   expect(at).toBe(reference.length);expect(at).toBe(32*255+256);
  }finally{rmSync(directory,{recursive:true,force:true});}
 });
 it('matches av_tx inverse MDCT (scale -1, 32 .. 4096 coefficients) and the NEON coupling, vector_fmul and fmul_window kernels',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-dsp-'));
  try{
   const chunks:Buffer[]=[],expected:Float32Array[]=[],labels:string[]=[];
   const u32=(value:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(value>>>0);return b;};
   const mdct=new Map<number,InverseMdct>();
   for(let n=0;n<48;n++){
    const len=32<<(n%8),input=floats(len,4),out=new Float32Array(len);
    if(!mdct.has(len))mdct.set(len,new InverseMdct(len,-1));
    mdct.get(len)!.run(out,0,input,0);
    chunks.push(Buffer.of(0),u32(len),Buffer.from(input.buffer));expected.push(out);labels.push(`imdct${len} ${n}`);
   }
   for(let n=0;n<24;n++){
    const len=16<<(n%8),mag=floats(len,2),ang=floats(len,2);
    // Signed zeros and equal magnitudes: where the NEON routine and vorbis_inverse_coupling_c differ.
    const specials=[0,-0,1,-1,Number.MIN_VALUE,-Number.MIN_VALUE];
    for(let i=0;i<Math.min(len,36);i++){mag[i]=Math.fround(specials[i%6]!);ang[i]=Math.fround(specials[Math.floor(i/6)%6]!);}
    const m=mag.slice(),a=ang.slice();inverseCoupling(m,0,a,0,len);
    const both=new Float32Array(2*len);both.set(m);both.set(a,len);
    chunks.push(Buffer.of(1),u32(len),Buffer.from(mag.buffer),Buffer.from(ang.buffer));expected.push(both);labels.push(`coupling${len} ${n}`);
   }
   for(let n=0;n<16;n++){
    const len=16<<(n%8),a=floats(len,100),b=floats(len,0.01),out=new Float32Array(len);vectorFmul(out,0,a,0,b,0,len);
    chunks.push(Buffer.of(2),u32(len),Buffer.from(a.buffer),Buffer.from(b.buffer));expected.push(out);labels.push(`fmul${len}`);
   }
   for(let n=0;n<16;n++){
    const len=16<<(n%8),s0=floats(len,4),s1=floats(len,4),win=floats(2*len,1),out=new Float32Array(2*len);vectorFmulWindow(out,0,s0,0,s1,0,win,len);
    chunks.push(Buffer.of(3),u32(len),Buffer.from(s0.buffer),Buffer.from(s1.buffer),Buffer.from(win.buffer));expected.push(out);labels.push(`window${len}`);
   }
   const input=join(directory,'dsp.in'),output=join(directory,'dsp.out');
   writeFileSync(input,Buffer.concat([u32(expected.length),...chunks]));
   execFileSync(resolve('.build/oracles/vorbis/native'),['dsp',input,output],{timeout:60000});
   const bytes=new Uint8Array(readFileSync(output)),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let at=0;
   expected.forEach((values,k)=>{const bits=new Uint32Array(values.buffer);for(let i=0;i<bits.length;i++){const got=view.getUint32(at,true);if(got!==bits[i])throw new Error(`${labels[k]}[${i}]: ${bits[i]!.toString(16)} != ${got.toString(16)}`);at+=4;}});
   expect(at).toBe(bytes.length);expect(expected.length).toBe(104);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
});

describe('vorbis decoder against the pinned ffmpeg',()=>{
 it('decodes every Ogg, Matroska and WebM fixture to the native fltp samples (f32le) byte for byte',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-decode-'));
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
   expect(compared).toBe(decodable.length);expect(compared).toBe(21);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },600000);
});

describe('vorbis CLI decoding against native command output',()=>{
 const variants:[string,string[],string[],string][]=[
  ['wav-bitexact',[],['-bitexact'],'wav'],['wav',[],[],'wav'],['wav-f32',[],['-c:a','pcm_f32le','-bitexact'],'wav'],['wav-s24',[],['-c:a','pcm_s24le'],'wav'],
  ['s16le',[],['-f','s16le'],'raw'],['s32le',[],['-f','s32le'],'raw'],['s16be',[],['-f','s16be'],'raw'],['u8',[],['-f','u8'],'raw'],['mulaw',[],['-f','mulaw'],'raw'],
  ['framecrc',[],['-f','framecrc'],'crc'],['framemd5',[],['-f','framemd5'],'md5'],['frames3',[],['-frames:a','3','-f','framecrc'],'crc'],
  ['aiff',[],['-f','aiff'],'aiff'],['au',[],['-f','au'],'au'],['explicit-decoder',['-c:a','vorbis'],['-map','0:a:0','-map_metadata','-1','-f','framemd5'],'md5']];
 /** The WAV fact chunk (non-PCM tags) counts maxpts - minpts + last duration: refused when the decoded timestamps have gaps. */
 const gapped=new Set(['e-badpacket.ogg','w-51-44-plain.ogg','w-51-48-submaps.mkv','w-51-48-submaps.ogg','w-mono22-short.ogg','w-mono44-bug.ogg','w-mono44-extreme.ogg','w-mono48-offset.ogg','w-stereo44-split.ogg','w-stereo48-coupled.ogg']);
 it('matches native bytes for every fixture and output family',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-cli-'));
  try{
   const frontend=await frontendFor(directory);let compared=0,skipped=0;
   for(const name of decodable){
    copyFixture(directory,name);
    for(const [label,inputOptions,outputOptions,extension] of variants){
     // AIFF above two channels and fact-chunk WAV over timestamp gaps are refused (see the refusal test below).
     if(label==='aiff'&&manifest.files[name]!.channels>2||label==='wav-f32'&&gapped.has(name)){skipped++;continue;}
     const target=`${name}.${label}.${extension}`;
     const result=await frontend.exec(['-y',...inputOptions,'-i',`/${name}`,...outputOptions,`/${target}`]);
     expect(result.exitCode,`${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
     native(['-y',...inputOptions,'-i',join(directory,name),...outputOptions,join(directory,`native.${target}`)]);
     expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);compared++;
    }
   }
   expect(compared+skipped).toBe(decodable.length*variants.length);
   expect(skipped).toBe(decodable.filter(name=>manifest.files[name]!.channels>2).length+gapped.size);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },1200000);
 it('accepts the declared ogg, matroska and webm input formats like native',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-declared-'));
  try{
   const frontend=await frontendFor(directory);let compared=0;
   const cases:[string,string][]=[['n-s44-q3.ogg','ogg'],['w-51-48-submaps.ogg','ogg'],['n-s44-mkv.mkv','matroska'],['w-51-48-submaps.mkv','matroska'],['n-s22-webm.webm','webm'],['n-s48-mka.mka','matroska,webm']];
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
   expect(compared).toBe(12);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('runs the Node launcher on Ogg, Matroska and WebM input like native',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-launcher-'));
  try{
   let compared=0;
   for(const [name,args,output] of [['n-s48-q8.ogg',['-bitexact'],'out.wav'],['w-71-48.ogg',['-f','framecrc'],'out.crc'],['n-s44-mkv.mkv',['-c:a','pcm_f32le'],'out.wav'],['n-s22-webm.webm',['-f','s16le'],'out.raw'],['w-mono44-extreme.ogg',['-f','framemd5'],'out.md5']] as const){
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
 it('reports the ffprobe stream and format fields of every decodable fixture like native',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-probe-'));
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
 it('refuses floor type 0, high decode error rates, fact-chunk WAV over timestamp gaps and multichannel AIFF, which native writes, before any output',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-refusals-'));
  try{
   const frontend=await frontendFor(directory);
   const cases:[string,string[],RegExp,number][]=[
    ['r-floor0.ogg',['out.wav'],/floor type 0 is not implemented/,0],
    // Native drops eight of twelve packets, writes the output and exits 69 (-max_error_rate); the packets without
    // timestamps are refused by the Ogg timing port first.
    ['r-errors.ogg',['out.wav'],/not implemented/,69],
    ['w-mono22-short.ogg',['-c:a','pcm_f32le','out.wav'],/timestamps with gaps/,0],
    ['w-51-44-plain.ogg',['-f','aiff','out.aiff'],/AIFF output with more than two channels/,0],
   ];
   for(const [name,args,message,status] of cases){
    const target=args.at(-1)!;
    copyFixture(directory,name);rmSync(join(directory,`native.${target}`),{force:true});rmSync(join(directory,target),{force:true});
    const run=spawnSync(ffmpeg,['-v','error','-nostdin','-y','-i',join(directory,name),...args.slice(0,-1),join(directory,`native.${target}`)]);
    expect(run.status,name).toBe(status);expect(existsSync(join(directory,`native.${target}`)),name).toBe(true);
    const result=await frontend.exec(['-y','-i',`/${name}`,...args.slice(0,-1),`/${target}`]);
    expect(result.exitCode,name).not.toBe(0);
    expect(JSON.stringify(result.diagnostics),name).toMatch(message);
    expect(result.diagnostics.at(-1)?.code,name).toBe('unsupported-command');
    expect(existsSync(join(directory,target)),name).toBe(false);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
 it('takes ts_offset from the earliest of several Matroska Vorbis tracks like native and refuses other codecs next to them',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-multitrack-'));
  try{
   const frontend=await frontendFor(directory);let compared=0;
   for(const name of ['n-s44-mkv.mkv','n-s48-mka.mka','n-s44-q3.ogg'])copyFixture(directory,name);
   // The selected track is not always the one that starts first: format start_time is the minimum over every track.
   native(['-y','-i',join(directory,'n-s44-mkv.mkv'),'-itsoffset','0.5','-i',join(directory,'n-s48-mka.mka'),'-map','0','-map','1','-c','copy','-fflags','+bitexact',join(directory,'late1.mkv')]);
   native(['-y','-itsoffset','0.5','-i',join(directory,'n-s44-mkv.mkv'),'-i',join(directory,'n-s48-mka.mka'),'-map','0','-map','1','-c','copy','-fflags','+bitexact',join(directory,'late0.mkv')]);
   for(const name of ['late1.mkv','late0.mkv']){
    for(const map of ['0:a:0','0:a:1','0:1','0:0']){
     for(const output of [['-f','framecrc','out.crc'],['-f','framemd5','out.md5'],['-bitexact','out.wav']]){
      const target=output.at(-1)!,options=output.slice(0,-1);rmSync(join(directory,target),{force:true});
      const result=await frontend.exec(['-y','-i',`/${name}`,'-map',map,...options,`/${target}`]);
      expect(result.exitCode,`${name} ${map} ${target}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
      native(['-y','-i',join(directory,name),'-map',map,...options,join(directory,`native.${target}`)]);
      expect(readFileSync(join(directory,target),'latin1'),`${name} ${map} ${target}`).toBe(readFileSync(join(directory,`native.${target}`),'latin1'));compared++;
     }
    }
   }
   expect(compared).toBe(24);
   // A FLAC track next to the Vorbis one enters the format start_time through timing this route does not model.
   native(['-y','-i',join(directory,'n-s44-mkv.mkv'),'-itsoffset','0.3','-i',join(directory,'n-s44-q3.ogg'),'-map','0','-map','1','-c:a:0','copy','-c:a:1','flac','-fflags','+bitexact',join(directory,'mixed.mkv')]);
   rmSync(join(directory,'native.crc'),{force:true});
   const run=spawnSync(ffmpeg,['-v','error','-nostdin','-y','-i',join(directory,'mixed.mkv'),'-map','0:a:0','-f','framecrc',join(directory,'native.crc')]);
   expect(run.status).toBe(0);expect(existsSync(join(directory,'native.crc'))).toBe(true);
   rmSync(join(directory,'out.crc'),{force:true});
   const result=await frontend.exec(['-y','-i','/mixed.mkv','-map','0:a:0','-f','framecrc','/out.crc']);
   expect(result.exitCode).not.toBe(0);expect(result.diagnostics.at(-1)?.code).toBe('unsupported-command');
   expect(JSON.stringify(result.diagnostics)).toMatch(/A_FLAC.{0,4} next to the decoded Vorbis track is not implemented/);
   expect(existsSync(join(directory,'out.crc'))).toBe(false);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('counts type 5 packets after the setup header as decode errors like native (Not a Vorbis I audio packet)',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-type5-'));
  try{
   const frontend=await frontendFor(directory);
   copyFixture(directory,'n-s44-mkv.mkv');
   native(['-y','-i',join(directory,'n-s44-mkv.mkv'),'-c','copy','-write_crc32','0','-fflags','+bitexact',join(directory,'base.mkv')]);
   const base=new Uint8Array(readFileSync(join(directory,'base.mkv')));
   const file=await openMatroskaFile({size:BigInt(base.length),readAt:async(offset:bigint,length:number)=>base.slice(Number(offset),Number(offset)+length)},{maxReadBytes:65536});
   const frames=file.frames.filter(frame=>frame.size>7);expect(frames.length).toBeGreaterThan(12);
   /** Audio blocks rewritten to start with 0x05: vorbis_decode_frame ignores them only before a setup header. */
   const patched=(name:string,indexes:readonly number[])=>{const bytes=base.slice();for(const index of indexes)bytes[frames[index]!.offset]=5;writeFileSync(join(directory,name),bytes);};
   patched('one.mkv',[3]);
   patched('many.mkv',frames.map((_,index)=>index).filter(index=>index>=2));
   // One rejected packet: both drop it and its neighbour's overlap; the outputs match and the status is 0.
   for(const output of [['-f','framecrc','out.crc'],['-bitexact','out.wav']]){
    const target=output.at(-1)!,options=output.slice(0,-1);
    const result=await frontend.exec(['-y','-i','/one.mkv',...options,`/${target}`]);
    expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
    const run=spawnSync(ffmpeg,['-v','error','-nostdin','-y','-i',join(directory,'one.mkv'),...options,join(directory,`native.${target}`)],{encoding:'utf8'});
    expect(run.status).toBe(0);expect(run.stderr).toMatch(/Not a Vorbis I audio packet/);
    expect(Buffer.compare(readFileSync(join(directory,target)),readFileSync(join(directory,`native.${target}`))),target).toBe(0);
   }
   // Every packet after the second rejected: native exceeds -max_error_rate (writes the output, status 69); the port
   // refuses before opening the output instead of accepting the stream with status 0.
   rmSync(join(directory,'native.wav'),{force:true});rmSync(join(directory,'out.wav'),{force:true});
   const run=spawnSync(ffmpeg,['-v','error','-nostdin','-y','-i',join(directory,'many.mkv'),join(directory,'native.wav')],{encoding:'utf8'});
   expect(run.status).toBe(69);expect(existsSync(join(directory,'native.wav'))).toBe(true);
   const result=await frontend.exec(['-y','-i','/many.mkv','/out.wav']);
   expect(result.exitCode).not.toBe(0);expect(result.diagnostics.at(-1)?.code).toBe('unsupported-command');
   expect(JSON.stringify(result.diagnostics)).toMatch(/error rate \d+\/\d+ exceeds -max_error_rate/);
   expect(existsSync(join(directory,'out.wav'))).toBe(false);
  }finally{rmSync(directory,{recursive:true,force:true});}
 },300000);
 it('fails like native on corrupt and missing setup headers and lookup type 2 codebooks: status 183, no output',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-vorbis-errors-'));
  try{
   const frontend=await frontendFor(directory);
   for(const [name,message] of [['r-badsync.ogg',/Codebook setup data corrupt.*codebooks/],['r-lookup2.ogg',/Codebook lookup type not supported/],['r-nosetup.ogg',/Ogg header processing failed/]] as const){
    copyFixture(directory,name);rmSync(join(directory,'native.wav'),{force:true});
    const run=spawnSync(ffmpeg,['-v','error','-nostdin','-y','-i',join(directory,name),join(directory,'native.wav')],{encoding:'utf8'});
    expect(run.status,name).toBe(183);expect(existsSync(join(directory,'native.wav')),name).toBe(false);
    const result=await frontend.exec(['-y','-i',`/${name}`,'/out.wav']);
    expect(result.exitCode,name).toBe(183);
    expect(result.diagnostics.at(-1)?.code,name).toBe('invalid-data');
    expect(JSON.stringify(result.diagnostics),name).toMatch(message);
    expect(existsSync(join(directory,'out.wav')),name).toBe(false);
   }
  }finally{rmSync(directory,{recursive:true,force:true});}
 },120000);
});
