import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg'),flacModule=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
/** The swr port reproduces the pinned darwin-arm64 object code: NEON resample_common and float-to-s16 kernels by default, the compiled C (with
 * its fused multiply-adds and vectorized sums) under -cpuflags 0, and libsystem_m sin() in build_filter. */
const darwin=process.platform==='darwin'&&process.arch==='arm64';
/** Noise plus a tone, stereo 44.1 kHz, written by the pinned build in every tested format, plus mono, u8, loud float, 48 kHz and FLAC inputs. */
function inputs(root:string):void{
 const ff=(...args:string[])=>execFileSync(native,['-v','error','-y',...args],{cwd:root});
 ff('-f','lavfi','-i','anoisesrc=r=44100:a=0.9:d=1.1:seed=7','-f','lavfi','-i','sine=f=3000:r=44100:d=1.1','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_f32le','flt.wav');
 for(const [name,codec]of [['s16','pcm_s16le'],['s32','pcm_s32le'],['dbl','pcm_f64le'],['u8','pcm_u8']] as const)ff('-i','flt.wav','-c:a',codec,`${name}.wav`);
 ff('-i','flt.wav','-ac','1','-c:a','pcm_s16le','mono.wav');ff('-i','flt.wav','-af','volume=3','-c:a','pcm_f32le','loud.wav');
 ff('-f','lavfi','-i','anoisesrc=r=48000:a=0.5:d=0.7:seed=3','-ac','2','-c:a','pcm_s16le','r48.wav');
 ff('-i','s16.wav','-t','0.0005','short.wav');ff('-i','s16.wav','-t','0','empty.wav');ff('-i','s16.wav','-f','s16le','raw.s16');
 ff('-i','s16.wav','flac16.flac');ff('-i','s32.wav','-sample_fmt','s32','-bits_per_raw_sample','24','flac24.flac');
}
async function harness(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix));inputs(root);
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<24,maxWriteBytes:1<<24});
 const frontend=new FFmpeg({filesystem,backend:createMediaBackend({flac:{module:flacModule}}),budget:{maxResidentBytes:1<<27,maxBufferBytes:1<<24,maxPendingPackets:2,maxCpuTimeMs:300000}});
 return {root,frontend};
}
type Frontend=Awaited<ReturnType<typeof harness>>['frontend'];
let counter=0;
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
async function compare(root:string,frontend:Frontend,input:string,before:readonly string[],after:readonly string[],label:string):Promise<void>{
 // A seekable file, so WAV headers carry their final sizes.
 const reference=join(root,`${counter}.native`);execFileSync(native,['-v','error','-y',...before,'-i',join(root,input),...after,reference]);
 const expected=readFileSync(reference),out=`/${counter++}.out`;
 const result=await frontend.exec([...before,'-i',`/${input}`,...after,out]);
 expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);
 expect(sha(readFileSync(join(root,out.slice(1)))),label).toBe(sha(expected));
}
/** Native accepts (or, with `nativeFails`, also refuses); ours refuses with `code` before any output exists. */
async function refuse(root:string,frontend:Frontend,input:string,args:readonly string[],code:string,message:RegExp,nativeFails=false):Promise<void>{
 const reference=spawnSync(native,['-v','error','-i',join(root,input),...args,'-f','null','-']);
 expect(reference.status!==0,`native ${args.join(' ')}`).toBe(nativeFails);
 const out=`/${counter++}.refused`,result=await frontend.exec(['-i',`/${input}`,...args,...(args.includes('-f')?[]:['-f','framemd5']),out]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.diagnostics[0]?.code,args.join(' ')).toBe(code);expect(result.diagnostics[0]?.message).toMatch(message);
 expect(existsSync(join(root,out.slice(1))),args.join(' ')).toBe(false);
}
const profiles=[[],['-cpuflags','0']] as const;
it.runIf(darwin)('matches native framemd5 and WAV for the scoped resampling options: s16/flt/dbl/s32 WAV, both CPU profiles',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-aresample-');let runs=0;
 try{
  const scoped=['aresample=22050','aresample=48000:filter_size=32:phase_shift=8','aresample=osf=s16:ochl=mono'];
  const extra=['aresample=8000','aresample=96000','aresample=44101','aresample=32000:linear_interp=0:exact_rational=0','aresample=11025:cutoff=0.8:filter_size=16','aresample=22050:phase_shift=3','aresample=16000:osr=8000','aresample=8000:filter_size=7','aresample=96000:filter_size=3','aresample','aresample=ochl=stereo','aresample=osf=u8','aresample=22050:tsf=dblp','aresample=22050:tsf=s16p'];
  for(const input of ['s16.wav','flt.wav','dbl.wav','s32.wav'])for(const profile of profiles){
   for(const chain of scoped){await compare(root,frontend,input,profile,['-af',chain,'-f','framemd5'],`${input} ${profile.join(' ')} ${chain}`);await compare(root,frontend,input,profile,['-af',chain,'-c:a','pcm_f32le','-f','wav'],`${input} ${profile.join(' ')} ${chain} f32 wav`);runs+=2;}
   for(const chain of extra){await compare(root,frontend,input,profile,['-af',chain,'-f','framemd5'],`${input} ${profile.join(' ')} ${chain}`);runs++;}
  }
  // Output formats after the converter, where the encoder format merges into aresample's output link.
  for(const input of ['s16.wav','flt.wav'])for(const codec of ['pcm_s16le','pcm_s32le','pcm_f32le','pcm_f64le','pcm_u8'])for(const profile of profiles){await compare(root,frontend,input,profile,['-af','aresample=48000','-c:a',codec,'-f','framemd5'],`${input} ${codec} ${profile.join(' ')}`);runs++;}
  // Mono, u8, over-full-scale float and 48 kHz inputs; dither and the integer s16p resampler.
  for(const input of ['mono.wav','u8.wav','loud.wav','r48.wav'])for(const chain of [...scoped,'aresample=96000:ochl=stereo','aresample=44101','aresample=osf=u8:dither_method=triangular','aresample=8000:osf=u8:dither_method=rectangular','aresample=22050:dither_method=triangular','aresample=osf=s16:dither_method=rectangular'])for(const profile of profiles){await compare(root,frontend,input,profile,['-af',chain,'-f','framemd5'],`${input} ${chain} ${profile.join(' ')}`);runs++;}
  expect(runs).toBe(4*2*(3*2+14)+2*5*2+4*9*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},3600000);
it.runIf(darwin)('matches native on FLAC input, raw PCM input, chains with the existing audio filters and output time options',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-aresample-paths-');let runs=0;
 try{
  for(const input of ['flac16.flac','flac24.flac'])for(const chain of ['aresample=22050','aresample=48000:filter_size=32:phase_shift=8','aresample=osf=s16:ochl=mono','aresample=44101','volume=0.5,aresample=22050'])for(const profile of profiles){
   for(const output of [['-c:a','pcm_s16le','-f','wav'],['-c:a','pcm_f32le','-f','wav'],['-c:a','pcm_s32le','-f','framecrc']]){await compare(root,frontend,input,profile,['-af',chain,...output],`${input} ${chain} ${profile.join(' ')} ${output.join(' ')}`);runs++;}
  }
  await compare(root,frontend,'raw.s16',['-f','s16le','-ar','44100','-ac','2'],['-af','aresample=22050','-f','framemd5'],'raw stereo');
  await compare(root,frontend,'raw.s16',['-f','s16le','-ar','8000','-ac','1'],['-af','aresample=44100','-f','framemd5'],'raw mono 8 kHz');runs+=2;
  const chains=['volume=0.5,aresample=22050','aresample=22050,volume=0.5','aresample=48000,aresample=44100','atrim=0:0.5,aresample=16000','aresample=16000,atrim=0.1:0.6','aresample=16000,asetpts=PTS-STARTPTS','anull,aresample=32000,anull','aresample=32000,aformat=sample_fmts=s16','aresample=22050,areverse','areverse,aresample=22050','aresample=22050,asetnsamples=1000','asetnsamples=n=512:p=0,aresample=22050','aresample=16000,lowpass=f=3000','highpass=f=200,aresample=48000','aresample=22050,afade=t=in:d=0.2','aresample=22050,dcshift=0.1','aresample=32000,crystalizer','aresample=22050,aloop=loop=1:size=1000','aresample=22050,pan=mono|c0=c1','volume=2,aresample=48000:osf=s16'];
  for(const input of ['s16.wav','flt.wav'])for(const chain of chains){await compare(root,frontend,input,['-cpuflags','0'],['-af',chain,'-f','framemd5'],`${input} ${chain}`);await compare(root,frontend,input,[],['-af',chain,'-c:a','pcm_f32le','-f','framemd5'],`${input} ${chain} f32`);runs+=2;}
  for(const input of ['short.wav','empty.wav'])for(const chain of ['aresample=22050','aresample=48000','aresample=96000:filter_size=64','aresample'])for(const profile of profiles){await compare(root,frontend,input,profile,['-af',chain,'-f','framemd5'],`${input} ${chain}`);runs++;}
  for(const args of [[['-ss','0.3'],[]],[[],['-t','0.5']],[[],['-ss','0.2']],[[],['-frames:a','3']]] as const){await compare(root,frontend,'s16.wav',args[0],['-af','aresample=22050',...args[1],'-f','framemd5'],`time ${args.flat().join(' ')}`);runs++;}
  for(const output of [['-f','s16le'],['-f','md5'],['-c:a','pcm_s16le','-f','wav'],['-f','framecrc']]){await compare(root,frontend,'s16.wav',[],['-af','aresample=48000',...output],`output ${output.join(' ')}`);runs++;}
  expect(runs).toBe(2*5*2*3+2+2*20*2+2*4*2+4+4);
 }finally{rmSync(root,{recursive:true,force:true});}
},3600000);
it.runIf(darwin)('matches native through the library chain API on Native frame boundaries',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-aresample-api-'));let runs=0;
 try{
  inputs(root);
  const pcm=readFileSync(join(root,'raw.s16')),samples=pcm.length/4;
  for(const [chain,codec,format]of [['aresample=22050','pcm_s16le','s16'],['aresample=48000:filter_size=32:phase_shift=8','pcm_f32le','flt'],['aresample=osf=s16:ochl=mono','pcm_s16le','s16'],['volume=0.5,aresample=8000','pcm_f64le','dbl']] as const)for(const [flags,profile]of [[[],'aarch64'],[['-cpuflags','0'],'scalar']] as const){
   const expected=execFileSync(native,['-v','error',...flags,'-f','s16le','-ar','44100','-ac','2','-i',join(root,'raw.s16'),'-af',chain,'-c:a',codec,'-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').map(field=>field.trim()));
   const compiled=compileAudioFilterChain(chain,{outputSampleFormat:format});
   async function* frames():AsyncIterable<AudioFrameData>{for(let at=0;at<samples;at+=4096){const n=Math.min(4096,samples-at);yield {sampleRate:44100,channels:2,channelLayout:'stereo',sampleFormat:'s16',samples:n,planes:[new Uint8Array(pcm.subarray(at*4,(at+n)*4))],pts:{value:BigInt(at),timeBase:{num:1n,den:44100n}}};}}
   const rows:string[][]=[];
   for await(const frame of compiled.process(frames(),{maxFrameBytes:1<<22,maxStateBytes:1<<24,cpuProfile:profile})){
    expect(frame.sampleFormat).toBe(format);
    rows.push(['0',String(frame.pts!.value),String(frame.pts!.value),String(frame.samples),String(frame.planes[0]!.length),createHash('md5').update(frame.planes[0]!).digest('hex')]);
   }
   expect(rows,`${chain} ${profile}`).toEqual(expected);runs++;
  }
  expect(runs).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it.runIf(darwin)('refuses unsupported forms, conversions native would negotiate into aresample and over-budget state before any output',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-aresample-refusals-');
 try{
  await refuse(root,frontend,'s16.wav',['-af','aresample=resampler=soxr'],'unsupported-filter',/Requested resampling engine is unavailable/,true);
  await refuse(root,frontend,'s16.wav',['-af','aresample=enable=1'],'unsupported-filter',/Timeline \('enable' option\) not supported with filter 'aresample'/,true);
  await refuse(root,frontend,'s16.wav',['-af','aresample=22050:16000'],'unsupported-filter',/No option name near '16000'/,true);
  await refuse(root,frontend,'s16.wav',['-af','aresample=3000000000'],'unsupported-filter',/out of range/,true);
  for(const option of ['async=1','min_comp=0.01','first_pts=0','precision=28','cheby=1','clev=0.5','rmvol=2','kaiser_beta=12','filter_type=cubic','matrix_encoding=dolby','dither_method=shibata','ochl=5.1','osf=s64','tsf=s32p'])await refuse(root,frontend,'s16.wav',['-af',`aresample=22050:${option}`],'unsupported-filter',/aresample .*not implemented/);
  await refuse(root,frontend,'s16.wav',['-af','aresample=22050','-ac','1'],'unsupported-command',/Channel conversion after aresample is not implemented/);
  await refuse(root,frontend,'flac16.flac',['-cpuflags','0','-af','aresample=22050','-ac','1','-f','wav'],'unsupported-command',/Channel conversion after aresample is not implemented/);
  await refuse(root,frontend,'s16.wav',['-af','aresample','-ar','22050'],'unsupported-filter',/aresample with sample rate conversion is not implemented/);
  await refuse(root,frontend,'s16.wav',['-af','aresample=22050,aecho'],'unsupported-filter',/aresample with the aecho filter is not implemented/);
  await refuse(root,frontend,'s16.wav',['-af','aresample=22050,apad=pad_len=10'],'unsupported-filter',/aresample with the apad filter is not implemented/);
  await refuse(root,frontend,'s16.wav',['-af','aresample=22050,volume=0.5','-c:a','pcm_s16le'],'unsupported-command',/requires -cpuflags 0/);
  // A 6.2-million-tap bank (50 MB) beyond the 16 MB buffer; native accepts it (short input keeps its run fast).
  await refuse(root,frontend,'short.wav',['-af','aresample=22050:filter_size=3000000'],'resource-budget',/Audio filter state exceeds/);
  // Without an exact increment reduction resample_init fails on both sides.
  await refuse(root,frontend,'s16.wav',['-af','aresample=22051:phase_shift=24:exact_rational=0'],'execution-failed',/aresample: Failed to initialize resampler/,true);
  // The default launcher buffer holds the 48 kHz bank but not the 1025-phase bank of 44101 Hz or the dither noise.
  const small=new FFmpeg({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536}),backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:60000}});
  for(const chain of ['aresample=44101','aresample=22050:dither_method=triangular']){const out=`/${counter++}.small`,result=await small.exec(['-i','/s16.wav','-af',chain,'-f','framemd5',out]);expect(result.diagnostics[0]?.code,chain).toBe('resource-budget');expect(existsSync(join(root,out.slice(1)))).toBe(false);}
  await compare(root,small,'s16.wav',[],['-af','aresample=48000','-f','framemd5'],'default budget 48 kHz');
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
