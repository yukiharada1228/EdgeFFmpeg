import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
/** The coefficient and kernel arithmetic models the pinned darwin-arm64 object code (fused multiply-adds, libsystem_m error bounds). */
const darwin=process.platform==='darwin'&&process.arch==='arm64';
const formats={u8:['pcm_u8',1],s16le:['pcm_s16le',2],s32le:['pcm_s32le',4],f32le:['pcm_f32le',4],f64le:['pcm_f64le',8]} as const;
type Raw=keyof typeof formats;
/** Two tones plus a slow ramp, kept inside the integer range and [-1, 1]; a negative zero leads the floating inputs. */
function pcm(raw:Raw,count:number):Uint8Array{
 const width=formats[raw][1],data=new Uint8Array(count*width),view=new DataView(data.buffer);
 for(let i=0;i<count;i++){
  const v=Math.sin(i*0.37)*0.45+Math.sin(i*2.1)*0.3+((i%997)/997-0.5)*0.2;
  if(raw==='u8')view.setUint8(i,Math.round(128+v*120));else if(raw==='s16le')view.setInt16(i*2,Math.round(v*32000),true);else if(raw==='s32le')view.setInt32(i*4,Math.round(v*2.1e9),true);
  else if(raw==='f32le')view.setFloat32(i*4,i===0?-0:v,true);else view.setFloat64(i*8,i===0?-0:v,true);
 }
 return data;
}
async function harness(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<24,maxWriteBytes:1<<24});
 return {root,frontend:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<27,maxBufferBytes:1<<24,maxPendingPackets:2,maxCpuTimeMs:120000}})};
}
type Frontend=Awaited<ReturnType<typeof harness>>['frontend'];
const libmRefusal=/coefficients at \d+ Hz in (float|double) precision depend on the rounding of the platform libm, which is not reproduced$/;
let counter=0;
/** Runs both sides into framecrc on stdout / a file; returns 'match', or 'refused' with the message when allowed. */
async function compare(root:string,frontend:Frontend,input:string,before:readonly string[],after:readonly string[],label:string,mayRefuse?:RegExp):Promise<'match'|'refused'>{
 const expected=execFileSync(native,['-v','error',...before,'-i',join(root,input),...after,'-'],{maxBuffer:1<<26}),out=`/${counter++}.out`,result=await frontend.exec([...before,'-i',`/${input}`,...after,out]);
 if(result.exitCode!==0&&mayRefuse&&mayRefuse.test(result.diagnostics.at(-1)?.message??'')){expect(existsSync(join(root,out.slice(1))),label).toBe(false);return 'refused';}
 expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);
 expect(readFileSync(join(root,out.slice(1))).equals(expected),label).toBe(true);
 return 'match';
}
/** Two configurations per filter: defaults (equalizer's f=0 bypasses) and a non-default width type, gain, poles or order. */
const chains=['highpass','highpass=f=180:p=1','lowpass','lowpass=f=1200:t=s:w=0.7','bandpass','bandpass=f=900:t=h:w=200:csg=1','bandreject','bandreject=f=1500:t=k:w=0.4','allpass','allpass=f=700:o=1',
 'equalizer','equalizer=f=1000:t=o:w=1.5:g=-7','bass','bass=g=9:p=1','treble','treble=g=-6:t=s:w=0.6','lowshelf=g=5','lowshelf=f=250:g=-4:p=1','highshelf=g=-5','highshelf=f=5000:g=4:p=1','tiltshelf=g=4','tiltshelf=f=900:g=-3:p=1',
 'biquad=b0=0.2:b1=0.3:b2=0.2:a1=-0.5:a2=0.2','biquad=1:-0.9:0.25:0.4:0.1:0.3:mix=0.6:n=1'];
it.runIf(darwin)('matches native framecrc for every filter on s16p and fltp: 1/2/6 channels, 8000/44100/48000 Hz, multi-frame inputs',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-biquads-float-');let runs=0;
 try{
  for(const raw of ['s16le','f32le','u8'] as const)for(const channels of [1,2,6])for(const rate of [8000,44100,48000]){
   if(raw==='u8'&&(channels===6||rate===48000))continue;
   writeFileSync(join(root,'input.raw'),pcm(raw,5000*channels));
   for(const chain of chains){await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',formats[raw][0],'-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${chain}`);runs++;}
  }
  expect(runs).toBe(24*(2*9+4));
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it.runIf(darwin)('matches native on s32p and dblp wherever the binary64 coefficients do not depend on libm rounding, and refuses the rest before output',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-biquads-double-');const outcomes:Record<string,number>={match:0,refused:0},matched:string[]=[];
 try{
  for(const raw of ['s32le','f64le'] as const)for(const channels of [1,2])for(const rate of [8000,44100]){
   writeFileSync(join(root,'input.raw'),pcm(raw,5000*channels));
   for(const chain of [...chains,'highpass=f=4000','lowpass=f=4000','equalizer=f=4000:g=3','allpass=f=4000']){
    const outcome=await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',formats[raw][0],'-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${chain}`,libmRefusal);
    outcomes[outcome]!++;if(outcome==='match')matched.push(`${raw}/${channels}/${rate}/${chain}`);
   }
  }
  // Explicit biquad coefficients, equalizer's bypass and the Nyquist-frequency cases (cos(M_PI) = -1 in every admissible libm result) always run.
  for(const raw of ['s32le','f64le'])for(const channels of [1,2])for(const rate of [8000,44100])for(const chain of ['equalizer','biquad=b0=0.2:b1=0.3:b2=0.2:a1=-0.5:a2=0.2','biquad=1:-0.9:0.25:0.4:0.1:0.3:mix=0.6:n=1'])expect(matched).toContain(`${raw}/${channels}/${rate}/${chain}`);
  for(const raw of ['s32le','f64le'])for(const channels of [1,2])for(const chain of ['highpass=f=4000','lowpass=f=4000','equalizer=f=4000:g=3','allpass=f=4000'])expect(matched).toContain(`${raw}/${channels}/8000/${chain}`);
  // 16 of the 56 chain/rate pairs have rounding-independent binary64 coefficients; every other one is refused before output.
  expect(outcomes).toEqual({match:64,refused:160});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it.runIf(darwin)('matches native option forms, channel selections and coefficient edge cases',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-biquads-options-');let runs=0;const refused:string[]=[];
 // Positional shorthand, SI suffixes and expressions, every width type, normalize and mix; channel subsets by name and layout;
 // f exactly at and just above Nyquist, f = 0 and width 0 (bypass), q and octave extremes, slope widths, +/-900 dB gains and sub-hertz frequencies.
 const options=['highpass=1000:q:0.5','equalizer=1000:o:2:5','lowpass=f=1k','lowpass=f=1000*2','bandpass=w=default','equalizer=f=300:g=max','highpass=f=500:p=1:m=0.25:n=1','lowpass=f=300:t=h:w=50',
  'bandreject=f=1000:width_type=k:width=0.2','treble=frequency=2000:gain=6:poles=2','bass=g=-12:t=o:w=1.5','lowshelf=f=50:g=10:t=s:w=1','highshelf=f=6000:g=-9:t=s:w=0.5','allpass=f=500:t=q:w=3',
  'tiltshelf=f=800:g=-6:p=1','equalizer=f=8000:t=q:w=0.05:g=3','equalizer=f=8000:t=q:w=50:g=3','lowpass=f=100:w=0.001','highpass=f=100:w=200','highpass=c=FL','lowpass=c=FR','bandpass=c=stereo',
  'highpass=c=FC','lowpass=c=LFE+FC','highpass=f=4000','highpass=f=4001','lowpass=f=24000','lowpass=w=0','bandpass=w=0.01','bandpass=w=99999','equalizer=f=1000:t=o:w=8:g=6','equalizer=f=1000:t=s:w=1:g=9',
  'treble=t=s:w=0.3:g=12','bass=t=k:w=0.1:g=20','lowpass=f=0.5','highpass=f=0.5','tiltshelf=g=-900','equalizer=f=100:g=900','lowshelf=p=1:g=900','allpass=f=100:o=1:m=0.3','bandpass=csg=1:n=1','biquad=a0=2:b0=1:b1=1','biquad'];
 try{
  for(const raw of ['s16le','f32le'] as const)for(const [channels,rate]of [[2,8000],[6,48000],[1,44100]] as const){
   writeFileSync(join(root,'input.raw'),pcm(raw,3000*channels));
   for(const chain of options){const label=`${raw}/${channels}/${rate}/${chain}`;if(await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',formats[raw][0],'-bitexact','-f','framecrc'],label,libmRefusal)==='refused')refused.push(label);runs++;}
  }
  expect(runs).toBe(2*3*options.length);
  // Sub-hertz cutoffs leave 1 - cos(w0) within the libm uncertainty even in float32.
  expect(refused).toEqual(['s16le/1/44100/lowpass=f=0.5','f32le/1/44100/lowpass=f=0.5']);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it.runIf(darwin)('matches native chains with volume, aformat, asetnsamples and other biquads, and input/output time selection',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-biquads-chains-');let runs=0;
 const chainList=['asetnsamples=n=333,highpass=f=300','volume=0.5,highpass','highpass,volume=0.5','aformat=sample_fmts=fltp,lowpass=f=900','lowpass,aformat=sample_fmts=s16','aformat=sample_fmts=s16p,equalizer=f=600:g=4',
  'highpass=f=200,lowpass=f=3000','bass=g=6,treble=g=-3,asetnsamples=n=77','anull,allpass=f=1200:o=1,anull','asetnsamples=n=1,bandpass=f=1000'];
 const profiles:[string[],string[]][]=[[[],[]],[['-ss','0.05'],[]],[['-t','0.2'],[]],[[],['-ss','0.1']],[[],['-t','0.15']],[[],['-ss','0.03','-to','0.2']],[[],['-frames:a','2']]];
 try{
  for(const raw of ['s16le','f32le'] as const)for(const channels of [1,2]){
   writeFileSync(join(root,'input.raw'),pcm(raw,4000*channels));
   for(const chain of chainList)for(const [input,output]of profiles){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','8000','-ac',String(channels),...input],['-af',chain,...output,'-c:a',formats[raw][0],'-bitexact','-f','framecrc'],`${raw}/${channels}/${chain}/${input.join(' ')}/${output.join(' ')}`);runs++;
   }
  }
  expect(runs).toBe(2*2*chainList.length*profiles.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it.runIf(darwin)('writes native-identical WAV and raw files from WAV and raw inputs, including a 6-channel WAV',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-biquads-files-');let index=0;
 try{
  for(const raw of ['s16le','f32le','u8'] as const)for(const channels of [2,6])for(const source of ['raw','wav'])for(const container of ['wav','raw'] as const)for(const chain of ['equalizer=f=800:g=5:t=q:w=2','lowpass=f=2000:c=FL+FC']){
   writeFileSync(join(root,'input.raw'),pcm(raw,3000*channels));
   const input=source==='raw'?['-f',raw,'-ar','44100','-ac',String(channels),'-i']:['-i'];
   if(source==='wav')execFileSync(native,['-v','error','-y','-f',raw,'-ar','44100','-ac',String(channels),'-i',join(root,'input.raw'),'-c:a','copy',join(root,'input.wav')]);
   const name=`/${index++}.${container==='raw'?'pcm':'wav'}`,reference=join(root,`reference${name.slice(1)}`),after=['-af',chain,'-c:a',formats[raw][0],'-bitexact','-f',container==='raw'?raw:'wav'];
   execFileSync(native,['-v','error','-y','-cpuflags','0',...input,join(root,`input.${source}`),...after,reference]);
   const result=await frontend.exec(['-cpuflags','0',...input,`/input.${source}`,...after,name]);
   expect(result.exitCode,JSON.stringify({raw,channels,source,container,chain,diagnostics:result.diagnostics})).toBe(0);
   expect(readFileSync(join(root,name.slice(1))).equals(readFileSync(reference)),`${raw}/${channels}/${source}/${container}/${chain}`).toBe(true);
  }
  expect(index).toBe(3*2*2*2*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('fails explicitly before output where native fails, and for accepted forms that remain unimplemented',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-biquads-errors-');
 try{
  let index=0;
  const run=async(raw:Raw,args:readonly string[])=>{
   writeFileSync(join(root,`input-${raw}.raw`),pcm(raw,256*2));
   const before=['-cpuflags','0','-f',raw,'-ar','44100','-ac','2'],out=`/${index++}.crc`,result=await frontend.exec([...before,'-i',`/input-${raw}.raw`,...args,'-f','framecrc',out]);
   return {result,out,nativeStatus:spawnSync(native,['-v','error',...before,'-i',join(root,`input-${raw}.raw`),...args,'-f','framecrc','-']).status};
  };
  // [filter, native accepts]: transform types, explicit precision, blocksize, timeline, generic options, unsupported channel strings and libm-dependent binary64 coefficients run natively.
  const cases:readonly (readonly [Raw,string,boolean])[]=[['s16le','highpass=a=dii',true],['s16le','lowpass=transform=zdf',true],['s16le','equalizer=f=1000:g=3:r=f32',true],['s16le','bass=precision=s16',true],
   ['s16le','treble=b=256',true],['s16le','highpass=enable=1',true],['s16le','lowpass=threads=1',true],['s16le','highpass=c=FL|FR',true],['s16le','highpass=c=0x3',true],['s16le','lowpass=p=1+1',true],
   ['s32le','highpass',true],['f64le','equalizer=f=1000:g=6',true],['s16le','biquad=a0=0:b0=1',true],
   ['s16le','highpass=f=-1',false],['s16le','highpass=w=100000',false],['s16le','equalizer=g=901',false],['s16le','lowpass=m=2',false],['s16le','lowpass=p=3',false],['s16le','lowpass=foo=1',false],
   ['s16le','allpass=blocksize=0',false],['s16le','lowpass=t=x',false],['s16le','lowpass=n=2',false],['s16le','highpass=1:q:0.7:2:1:all:0:di:auto:0:7',false]];
  for(const [raw,filter,nativeAccepts]of cases){
   const {result,out,nativeStatus}=await run(raw,['-af',filter]);
   expect(nativeStatus===0,filter).toBe(nativeAccepts);expect(result.exitCode,filter).not.toBe(0);expect(existsSync(join(root,out.slice(1))),filter).toBe(false);
   expect(result.diagnostics.at(-1)?.message,filter).toMatch(/highpass|lowpass|equalizer|bass|treble|allpass|biquad/);
  }
  // Native resamples around the filter; automatic rate conversion with a native format list is not implemented.
  const resampled=await run('s16le',['-af','highpass','-ar','16000']);expect(resampled.nativeStatus).toBe(0);expect(resampled.result.exitCode).not.toBe(0);expect(existsSync(join(root,resampled.out.slice(1)))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
