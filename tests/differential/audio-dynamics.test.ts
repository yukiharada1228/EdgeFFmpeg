import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
/** acompressor and agate (af_sidechaincompress.c, af_agate.c) against the pinned Native reference.
 * Their double output depends on the reference's fmadd contraction and on libsystem_m exp()/log(), which darwin-libm.ts reproduces
 * for the pinned darwin-arm64 reference host; other hosts' natives (glibc libm, no contraction on x86-64) give other double bits.
 */
const native=resolve('.build/reference/ffmpeg'),pinned=process.platform==='darwin'&&process.arch==='arm64';
if(!pinned)console.warn('acompressor/agate differential tests skipped: double results are pinned to the darwin-arm64 reference (fmadd contraction and libsystem_m)');
const formats=[['u8','pcm_u8',1],['s16le','pcm_s16le',2],['s32le','pcm_s32le',4],['f32le','pcm_f32le',4],['f64le','pcm_f64le',8]] as const;
/** Deterministic PCM with dynamics: loud, medium, quiet and silent sections (with a -0 and full-scale peaks), so both detectors cross every knee in both directions. */
function pcm(width:number,format:string,count:number,channels:number):Uint8Array {
  const data=new Uint8Array(count*channels*width),view=new DataView(data.buffer);
  for(let n=0;n<count;n++)for(let c=0;c<channels;c++){
    const section=Math.floor(n/701)%5,envelope=[0.95,0.3,0.04,0.0005,0.6][section]!*(1+0.3*Math.sin(n*0.0123+c));
    let value=n===0?-0:Math.max(-1,Math.min(1,envelope*Math.sin(n*(0.071+0.013*c))+(n%331===0?0.99*(c%2?-1:1):0)));
    if(section===3&&n%2)value=0;
    const at=(n*channels+c)*width;
    if(format==='u8')view.setUint8(at,Math.max(0,Math.min(255,Math.round(value*127)+128)));
    else if(format==='s16le')view.setInt16(at,Math.max(-32768,Math.min(32767,Math.round(value*32767))),true);
    else if(format==='s32le')view.setInt32(at,Math.max(-2147483648,Math.min(2147483647,Math.round(value*2147483647))),true);
    else if(format==='f32le')view.setFloat32(at,value,true);
    else view.setFloat64(at,value,true);
  }
  return data;
}
async function harness(prefix:string,budget=1<<23){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:budget,maxWriteBytes:budget});
  return {root,frontend:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<25,maxBufferBytes:budget,maxPendingPackets:2,maxCpuTimeMs:60000}})};
}
type Frontend=Awaited<ReturnType<typeof harness>>['frontend'];
let index=0;
/** Native writes a seekable file too, so WAV/AIFF headers are finalised the same way. Returns the number of comparisons (1). */
async function compare(root:string,frontend:Frontend,input:string,before:readonly string[],after:readonly string[],label:string):Promise<number> {
  const out=`/${index++}.out`,reference=join(root,`reference${index}.out`);
  execFileSync(native,['-v','error','-y',...before,'-i',join(root,input),...after,reference]);
  const result=await frontend.exec([...before,'-i',`/${input}`,...after,out]);
  expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);
  expect(readFileSync(join(root,out.slice(1))).equals(readFileSync(reference)),label).toBe(true);
  return 1;
}
/** Defaults, positional forms, both modes, both links, both detections, every knee/ratio corner and the option bounds. */
const compressors=['acompressor','acompressor=threshold=0.05:ratio=8:attack=5:release=100:makeup=2:knee=4','acompressor=mode=upward:detection=peak:link=maximum:mix=0.5',
  'acompressor=2:upward:0.5:4:1:50:1:1:maximum:peak:1:0.5','acompressor=level_in=0.5:threshold=0.000976563:ratio=20:attack=0.01:release=0.01:knee=8:makeup=64',
  'acompressor=threshold=1:ratio=1:knee=1:mix=0','acompressor=level_in=64:threshold=0.2:attack=2000:release=9000:detection=rms:link=maximum','acompressor=mode=upward:threshold=0.01:ratio=3:knee=1:level_sc=0.015625',
  'acompressor=link=average:detection=peak:threshold=0.1:ratio=2.5:knee=2.5:mix=0.25'];
const gates=['agate','agate=threshold=0.05:range=0.01:ratio=4:attack=2:release=80:makeup=2:knee=1','agate=mode=upward:threshold=0.2:ratio=3:detection=peak',
  'agate=2:upward:0.2:0.3:3:1:50:1:1:peak:maximum:1','agate=range=0:threshold=0.5:ratio=9000:knee=8:attack=0.01:release=0.01','agate=range=1:threshold=0.01',
  'agate=threshold=0:makeup=3','agate=level_in=0.015625:threshold=1:ratio=1:knee=1:link=maximum','agate=mode=upward:threshold=0.02:ratio=1.5:range=0.5:makeup=4:knee=2:level_sc=64'];
it.runIf(pinned)('matches native framecrc bytes for every option set on all source formats, 1-3 channels and f64/f32/s16 outputs',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-dynamics-grid-');let total=0;
  try{
    for(const [raw,,width]of formats)for(const channels of [1,2,3]){
      writeFileSync(join(root,'input.raw'),pcm(width,raw,3600,channels));
      for(const chain of [...compressors,...gates])for(const codec of ['pcm_f64le','pcm_f32le','pcm_s16le'])
        total+=await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','44100','-ac',String(channels)],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${chain}/${codec}`);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(total).toBe(5*3*18*3);
},900000);
it.runIf(pinned)('matches native on synthesized real-audio material (sine, pink noise, modulated speech-like envelopes) at 8000, 44100 and 48000 Hz',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-dynamics-real-',1<<24);let total=0;
  // Native lavfi sources write the WAV inputs both sides read.
  const sources=[
    ['sine','sine=frequency=440:beep_factor=4:sample_rate=RATE:duration=1.5'],
    ['noise','anoisesrc=color=pink:amplitude=0.7:seed=1234:sample_rate=RATE:duration=1.5'],
    ['speech','aevalsrc=0.9*sin(2*PI*180*t)*(0.55+0.45*sin(2*PI*3.1*t))*if(lt(mod(t\\,0.8)\\,0.5)\\,1\\,0.004)+0.2*sin(2*PI*2300*t)*(0.5+0.5*sin(2*PI*5*t))|0.6*sin(2*PI*230*t+1)*(0.5+0.5*cos(2*PI*1.7*t))*if(lt(mod(t+0.3\\,1.1)\\,0.7)\\,1\\,0.01):s=RATE:d=1.5']
  ] as const;
  try{
    for(const rate of ['8000','44100','48000'])for(const [name,source]of sources)for(const [codec,suffix]of [['pcm_s16le','s16'],['pcm_f64le','f64']] as const){
      const file=`${name}-${rate}-${suffix}.wav`;
      execFileSync(native,['-v','error','-y','-f','lavfi','-i',source.replace('RATE',rate),...(name==='sine'?['-ac','1']:[]),'-c:a',codec,join(root,file)]);
      for(const chain of [compressors[0]!,compressors[1]!,compressors[2]!,compressors[6]!,gates[0]!,gates[1]!,gates[2]!,gates[4]!])for(const output of ['pcm_s16le','pcm_f64le'])
        total+=await compare(root,frontend,file,['-cpuflags','0'],['-af',chain,'-c:a',output,'-bitexact','-f',output==='pcm_s16le'?'wav':'framecrc'],`${file}/${chain}/${output}`);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(total).toBe(3*3*2*8*2);
},900000);
it.runIf(pinned)('matches native across composed chains, frame splits, output time selection, input time selection and empty input',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-dynamics-chain-');let total=0;
  const chains=['asetnsamples=7:p=0,acompressor=0.5:0:0.1','asetnsamples=1,agate=threshold=0.3','acompressor,asetnsamples=500','asetnsamples=333,agate,asetnsamples=5:p=0','volume=0.5,acompressor=threshold=0.05:ratio=8',
    'acompressor=makeup=4,volume=0.5:precision=double','aformat=s32p,agate=threshold=0.2,aformat=fltp','acompressor,apad=pad_len=100','apad=pad_len=100,agate','acompressor,agate=threshold=0.1','agate,acompressor=mode=upward','adelay=5S|9S,acompressor'];
  const profiles=[[],['-ss','0.01'],['-t','0.03'],['-ss','0.02','-t','0.01'],['-frames:a','2'],['-to','0.05']];
  try{
    for(const [raw,codec,width]of [formats[1],formats[4]])for(const channels of [1,2]){
      writeFileSync(join(root,'input.raw'),pcm(width,raw,3600,channels));
      for(const chain of chains)for(const output of profiles)for(const target of codec==='pcm_s16le'?[codec,'pcm_f64le']:[codec,'pcm_s16le'])
        total+=await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','44100','-ac',String(channels)],['-af',chain,...output,'-c:a',target,'-bitexact','-f','framecrc'],`${raw}/${channels}/${chain}/${output.join(' ')}/${target}`);
    }
    writeFileSync(join(root,'input.raw'),pcm(8,'f64le',4000,2));
    for(const rate of ['8000','22050','96000'])for(const input of [[],['-ss','0.01'],['-t','0.05']])for(const chain of ['acompressor=attack=1:release=10','agate=attack=1:release=10'])
      total+=await compare(root,frontend,'input.raw',['-cpuflags','0','-f','f64le','-ar',rate,'-ac','2',...input],['-af',chain,'-c:a','pcm_f64le','-bitexact','-f','framecrc'],`rate ${rate} ${input.join(' ')} ${chain}`);
    writeFileSync(join(root,'empty.raw'),new Uint8Array(0));
    for(const chain of ['acompressor','agate','acompressor,apad=pad_len=10'])
      total+=await compare(root,frontend,'empty.raw',['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'],['-af',chain,'-c:a','pcm_s16le','-bitexact','-f','framecrc'],`empty ${chain}`);
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(total).toBe(2*2*12*6*2+3*3*2+3);
},900000);
it.runIf(pinned)('writes native-identical WAV, AIFF and raw PCM files from WAV and raw inputs',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-dynamics-files-');let total=0;
  try{
    for(const [raw,codec,width]of formats)for(const source of ['raw','wav'])for(const container of ['wav','aiff','raw'] as const)for(const chain of ['acompressor=threshold=0.1:ratio=4','agate=threshold=0.2']){
      writeFileSync(join(root,'input.raw'),pcm(width,raw,2000,2));
      const input=source==='raw'?['-f',raw,'-ar','44100','-ac','2']:[];
      if(source==='wav')execFileSync(native,['-v','error','-y','-f',raw,'-ar','44100','-ac','2','-i',join(root,'input.raw'),'-c:a','copy',join(root,'input.wav')]);
      total+=await compare(root,frontend,`input.${source}`,['-cpuflags','0',...input],['-af',chain,'-c:a',container==='aiff'?'pcm_s16be':codec,'-bitexact','-f',container==='raw'?raw:container],`${raw}/${source}/${container}/${chain}`);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(total).toBe(5*2*3*2);
},300000);
it('fails explicitly before output for native errors, unimplemented option forms, timeline enable, commands, sidechain filters and rate conversion',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-dynamics-errors-');
  try{
    writeFileSync(join(root,'input.raw'),pcm(2,'s16le',64,2));
    const run=async(args:readonly string[])=>{const before=['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'],out=`/${index++}.crc`,result=await frontend.exec([...before,'-i','/input.raw',...args,'-f','framecrc',out]);return {result,out,nativeStatus:spawnSync(native,['-v','error',...before,'-i',join(root,'input.raw'),...args,'-f','framecrc','-']).status};};
    const cases:readonly (readonly [string,boolean,RegExp])[]=[
      // Native rejects these too.
      ['acompressor=threshold=0',false,/out of range/],['acompressor=ratio=21',false,/out of range/],['acompressor=level_in=0',false,/out of range/],['acompressor=knee=9',false,/out of range/],
      ['acompressor=mix=2',false,/out of range/],['acompressor=attack=0',false,/out of range/],['acompressor=link=2',false,/out of range/],['acompressor=detection=-1',false,/out of range/],
      ['acompressor=mode=foo',false,/Only downward, upward or an integer/],['acompressor=1:0:0.5:2:20:250:1:2:0:1:1:1:9',false,/No acompressor option name near '9'/],['acompressor=foo=1',false,/Unsupported acompressor option: foo/],
      ['acompressor=threshold=',false,/Only plain decimal acompressor threshold/],['acompressor=:0',false,/Only plain decimal acompressor level_in/],['acompressor=enable=1',false,/acompressor timeline enable is not implemented/],
      ['agate=range=2',false,/out of range/],['agate=ratio=9001',false,/out of range/],['agate=mode=2',false,/out of range/],['agate=threshold=-0.1',false,/out of range/],
      ['sidechaincompress',false,/Unsupported audio filter: sidechaincompress/],['sidechaingate',false,/Unsupported audio filter: sidechaingate/],
      // Native accepts these; they stay unimplemented and are not approximated.
      ['acompressor=threshold=-20dB',true,/Only plain decimal acompressor threshold/],['acompressor=threshold=0.1+0.1',true,/Only plain decimal/],['acompressor=attack=1k',true,/Only plain decimal/],
      ['acompressor=threshold=default',true,/Only plain decimal/],['acompressor=mode=0.4',true,/Only downward, upward or an integer/],['acompressor=threads=2',true,/Unsupported acompressor option: threads/],
      ['agate=enable=1',true,/agate timeline enable is not implemented/],['agate=enable=gte(t\\,1)',true,/Quoted or escaped agate options/],['agate=mode=upward:threshold=0',true,/agate upward mode with threshold 0/],
      ["acompressor=threshold='0.5'",true,/Quoted or escaped acompressor options/],
      // Runtime commands: no command source reaches the audio chain, and asendcmd is refused.
      ["asendcmd=c='0 acompressor threshold 0.5',acompressor",true,/Unsupported audio filter: asendcmd/]
    ];
    for(const [chain,nativeAccepts,message]of cases){
      const {result,out,nativeStatus}=await run(['-af',chain]);
      expect(nativeStatus===0,chain).toBe(nativeAccepts);expect(result.exitCode,chain).not.toBe(0);expect(result.diagnostics.at(-1)?.message,chain).toMatch(message);expect(existsSync(join(root,out.slice(1))),chain).toBe(false);
    }
    // Native multiplies by an overflowed exp() gain (inf, and NaN on silent samples); non-finite output is refused when it first occurs.
    for(const chain of ['agate=mode=upward:ratio=9000:threshold=0.3','agate=2:upward:0.2:0.3:9000:1:50:1:1:peak:maximum:1']){
      const {result,nativeStatus}=await run(['-af',chain,'-c:a','pcm_f64le']);
      expect(nativeStatus,chain).toBe(0);expect(result.exitCode,chain).not.toBe(0);expect(result.diagnostics.at(-1)?.message,chain).toMatch(/gain is not finite; non-finite output is not implemented/);
    }
    for(const filter of ['acompressor','agate']){
      const {result,out,nativeStatus}=await run(['-af',filter,'-ar','16000']);
      expect(nativeStatus).toBe(0);expect(result.exitCode).not.toBe(0);expect(result.diagnostics.at(-1)?.message).toMatch(new RegExp(`${filter} with sample rate conversion is not implemented`));expect(existsSync(join(root,out.slice(1)))).toBe(false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
