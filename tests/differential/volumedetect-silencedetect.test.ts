import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {timestampString} from '@edge-ffmpeg/avutil';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// volumedetect and silencedetect (packages/avfilter/src/audio/volumedetect.ts, silencedetect.ts) against the pinned Native build: the
// analysis lines of Native's stderr, with the ' @ 0x...' instance address masked, must equal the candidate's filter-log diagnostics
// line for line, and the passed-through audio must be byte-identical (framemd5, WAV, raw).
const native=resolve('.build/reference/ffmpeg'),flacModule=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
let root='';
const sources:readonly (readonly [string,readonly string[]])[]=[
 // Tone, 1.3 s of silence after a quieter tone, tone: mono s16 44.1 kHz.
 ['mono44.wav',['-f','lavfi','-i','sine=f=440:d=1,apad=pad_dur=1.3,volume=0.5','-f','lavfi','-i','sine=f=660:d=0.7','-filter_complex','[0][1]concat=n=2:v=0:a=1','-ac','1','-c:a','pcm_s16le']],
 // Left: tone with a gap; right: noise ending in silence. Stereo s16 48 kHz.
 ['stereo48.wav',['-f','lavfi','-i','sine=f=300:r=48000:d=0.6,apad=pad_dur=0.9','-f','lavfi','-i','sine=f=500:r=48000:d=1','-f','lavfi','-i','anoisesrc=r=48000:d=1.2:a=0.2:seed=3,apad=pad_dur=1.3','-filter_complex','[0][1]concat=n=2:v=0:a=1[l];[l][2]amerge=inputs=2','-c:a','pcm_s16le']],
 // Ends in silence, so uninit closes it: mono s16 22.05 kHz.
 ['tail.wav',['-f','lavfi','-i','sine=f=1000:r=22050:d=0.8,apad=pad_dur=1.1','-c:a','pcm_s16le']],
 ['f32.wav',['-f','lavfi','-i','sine=f=300:r=44100:d=0.6,apad=pad_dur=0.9','-f','lavfi','-i','anoisesrc=r=44100:d=1.5:a=0.02:seed=4','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_f32le']],
 // Loud noise, quiet noise near the default 0.001 threshold, tone: mono f64 8 kHz.
 ['f64.wav',['-f','lavfi','-i','anoisesrc=r=8000:d=0.5:a=0.5:seed=5','-f','lavfi','-i','anoisesrc=r=8000:d=1:a=0.0012:seed=6','-f','lavfi','-i','sine=r=8000:d=0.5','-filter_complex','[0][1][2]concat=n=3:v=0:a=1','-c:a','pcm_f64le']],
 ['s32.wav',['-f','lavfi','-i','sine=f=200:r=16000:d=0.5,apad=pad_dur=0.7','-f','lavfi','-i','anoisesrc=r=16000:d=1.2:a=0.3:seed=7','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_s32le']],
 ['u8.wav',['-f','lavfi','-i','sine=f=440:r=11025:d=0.5,apad=pad_dur=0.8,volume=2','-c:a','pcm_u8']],
 ['six.wav',['-f','lavfi','-i','sine=f=700:r=48000:d=0.4,apad=pad_dur=0.6','-ac','6','-c:a','pcm_s16le']],
 ['planar.wav',['-f','lavfi','-i','anoisesrc=r=32000:d=0.9:a=0.4:seed=8,apad=pad_dur=0.5','-ac','2','-c:a','pcm_s16le']],
 ['long.wav',['-f','lavfi','-i','anoisesrc=r=48000:d=6:a=0.7:seed=9:color=pink','-f','lavfi','-i','sine=f=90:r=48000:d=6','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_s16le']],
 ['empty.wav',['-f','lavfi','-i','anullsrc=r=8000:cl=mono','-t','0','-c:a','pcm_s16le']],
 ['one.wav',['-f','lavfi','-i','sine=r=8000:d=0.000125','-c:a','pcm_s16le']],
 ['raw.s16',['-f','lavfi','-i','sine=f=600:r=16000:d=0.5,apad=pad_dur=0.6','-ac','2','-f','s16le','-c:a','pcm_s16le']],
 ['input.flac',['-f','lavfi','-i','sine=f=440:d=0.3','-c:a','flac']],
 ['ima.wav',['-f','lavfi','-i','sine=f=440:d=0.3','-c:a','adpcm_ima_wav']],
 // Low-level noise hovering around 0.001: d=0 reports hundreds of thousands of silent runs.
 ['noise.wav',['-f','lavfi','-i','anoisesrc=d=20:a=0.002:seed=1','-c:a','pcm_s16le']]
];
/** Full scale: alternating 32767 and -32768 with a run of zeros, so mean_volume prints -0.0 and max_volume 0.0. */
function fullScale():Buffer {
 const samples=new Int16Array(20000);
 for(let i=0;i<samples.length;i++)samples[i]=i>=8000&&i<12000?0:i%2?32767:-32768;
 return Buffer.from(samples.buffer);
}
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-vdsd-'));
 for(const [name,args]of sources)execFileSync(native,['-v','error','-y',...args,'-bitexact',join(root,name)]);
 writeFileSync(join(root,'full.s16'),fullScale());
 execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','1','-i',join(root,'full.s16'),'-c:a','pcm_s16le','-bitexact',join(root,'full.wav')]);
},120000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:120000};
async function frontend(limits=budget){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<24,maxWriteBytes:1<<24});
 return new FFmpeg({filesystem,backend:createMediaBackend({flac:{module:flacModule}}),budget:limits});
}
/** The volumedetect/silencedetect lines of Native's stderr with the instance address masked: '[Parsed_<name>_<n>] <message>'. */
const analysis=(stderr:string)=>stderr.split('\n').flatMap(line=>{const match=/^\[(Parsed_(?:volumedetect|silencedetect)_\d+) @ 0x[0-9a-f]+\] (.*)$/.exec(line);return match?[`[${match[1]}] ${match[2]}`]:[];});
const declared=(input:string)=>input.endsWith('.s16')?['-f','s16le','-ar',input==='full.s16'?'8000':'16000','-ac',input==='full.s16'?'1':'2']:[];
let counter=0,comparedLines=0;
function reference(args:readonly string[],output:string|null){
 const mapped=args.map(arg=>arg.startsWith('/')&&!arg.startsWith('/out')?join(root,arg.slice(1)):arg);
 const out=output===null?'-':join(root,output);
 const run=spawnSync(native,['-hide_banner','-nostats','-y',...mapped,out],{encoding:'buffer',timeout:60000,killSignal:'SIGKILL',maxBuffer:1<<26});
 return {status:run.status,stderr:run.stderr.toString(),lines:analysis(run.stderr.toString()),bytes:output===null?run.stdout:run.status===0&&existsSync(out)?readFileSync(out):null};
}
async function candidate(ffmpeg:FFmpeg,args:readonly string[],output:string|null){
 const name=output===null?'-':`/cand-${counter++}`;
 const result=await ffmpeg.exec([...args,name]);
 const bytes=output===null?null:existsSync(join(root,name.slice(1)))?readFileSync(join(root,name.slice(1))):null;
 return {result,bytes,lines:result.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message)};
}
/** [before -i, input, after -i, output format]: the analysis lines and the output bytes match Native's. A null-muxer row compares lines only. */
async function compare(ffmpeg:FFmpeg,rows:readonly (readonly [readonly string[],string,readonly string[],'framemd5'|'wav'|'null'|'s16le'])[]):Promise<number>{
 const failures:string[]=[];
 for(const [before,input,after,format]of rows){
  const args=[...before,...declared(input),'-i',`/${input}`,...after,'-f',format],id=args.join(' ');
  // framemd5 goes to stdout; files keep seekable WAV headers.
  const output=format==='null'?null:format==='framemd5'?null:`out-${counter}.${format}`;
  const expected=reference(args,output),actual=await candidate(ffmpeg,args,format==='null'?null:format==='framemd5'?`x`:output);
  if(expected.status!==0){failures.push(`${id}: native failed ${expected.stderr.slice(-400)}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(actual.result.diagnostics.some(entry=>entry.code==='diagnostics-truncated'))failures.push(`${id}: diagnostics truncated`);
  comparedLines+=expected.lines.length;
  if(JSON.stringify(actual.lines)!==JSON.stringify(expected.lines))failures.push(`${id}: lines differ\n${expected.lines.join('\n')}\n--\n${actual.lines.join('\n')}`);
  if(format!=='null'&&!(actual.bytes&&actual.bytes.equals(expected.bytes!)))failures.push(`${id}: output differs`);
 }
 expect(failures.slice(0,5).join('\n'),String(failures.length)).toBe('');
 return rows.length;
}
const integerInputs=['mono44.wav','stereo48.wav','tail.wav','six.wav','planar.wav','long.wav','full.wav','raw.s16','one.wav','empty.wav'];
const floatInputs=['f32.wav','f64.wav','s32.wav','u8.wav'];
/** float/s32/u8 inputs convert into volumedetect's s16 (and the encoder converts back): scalar swr rounding is pinned with -cpuflags 0. */
const pre=(input:string)=>floatInputs.includes(input)?['-cpuflags','0']:[];
it('matches Native volumedetect lines and passthrough audio: s16/s32/flt/dbl/u8 WAV, raw, 1/2/6 channels, empty and one-sample inputs, full scale',async()=>{
 const ffmpeg=await frontend();let rows=0;comparedLines=0;
 for(const input of [...integerInputs,...floatInputs])rows+=await compare(ffmpeg,[
  [pre(input),input,['-af','volumedetect'],'null'],
  [pre(input),input,['-af','volumedetect'],'framemd5']
 ]);
 // WAV output in the input's own codec, and raw output.
 rows+=await compare(ffmpeg,[[[],'mono44.wav',['-af','volumedetect','-c:a','pcm_s16le'],'wav'],[['-cpuflags','0'],'f32.wav',['-af','volumedetect','-c:a','pcm_f32le'],'wav'],[[],'stereo48.wav',['-af','volumedetect','-c:a','pcm_s16le'],'s16le'],[['-cpuflags','0'],'f64.wav',['-af','volumedetect','-c:a','pcm_f64le'],'wav']]);
 expect(rows).toBe(2*(integerInputs.length+floatInputs.length)+4);
 // Every analysis line Native printed, including fg_create's 'n_samples: 0'.
 expect(comparedLines).toBe(161);
},900000);
it('matches Native silencedetect lines and passthrough audio for the noise, duration and mono options on every upstream sample format',async()=>{
 const ffmpeg=await frontend();let rows=0;comparedLines=0;
 const chains=['silencedetect','silencedetect=n=-30dB:d=0.5','silencedetect=noise=0.01:duration=0.2:mono=1','silencedetect=0.02:0.25:1','silencedetect=n=-45dB:d=0.1:m=true','silencedetect=noise=0.0012:d=0.35','silencedetect=n=0:d=0','silencedetect=n=1.5:d=1'];
 for(const input of [...integerInputs,...floatInputs])for(const chain of chains)rows+=await compare(ffmpeg,[[pre(input),input,['-af',chain],'framemd5']]);
 // d=0 reports every silent run; -60 dB over noise gives many short runs.
 for(const input of ['mono44.wav','f64.wav','u8.wav'])rows+=await compare(ffmpeg,[[pre(input),input,['-af','silencedetect=n=-60dB:d=0'],'null'],[pre(input),input,['-af','silencedetect=n=0.001:d=0:mono=1'],'null']]);
 rows+=await compare(ffmpeg,[[[],'mono44.wav',['-af','silencedetect=n=-30dB:d=0.5','-c:a','pcm_s16le'],'wav'],[['-cpuflags','0'],'f32.wav',['-af','silencedetect=d=0.3:m=1','-c:a','pcm_f32le'],'wav'],[['-cpuflags','0'],'s32.wav',['-af','silencedetect=d=0.3','-c:a','pcm_s32le'],'wav']]);
 expect(rows).toBe(chains.length*(integerInputs.length+floatInputs.length)+6+3);
 expect(comparedLines).toBe(7318);
},1800000);
it('matches Native planar working formats, neighbours, two analysis filters, input time options and output -ss',async()=>{
 const ffmpeg=await frontend();comparedLines=0;
 const rows=await compare(ffmpeg,[
  [[],'stereo48.wav',['-af','aformat=s16p,volumedetect'],'framemd5'],
  [[],'stereo48.wav',['-af','aformat=s16p,silencedetect=d=0.3:m=1'],'framemd5'],
  [['-cpuflags','0'],'f32.wav',['-af','aformat=fltp,silencedetect=n=0.03:d=0.2:m=1'],'framemd5'],
  [['-cpuflags','0'],'f64.wav',['-af','aformat=dblp,silencedetect=d=0.2'],'framemd5'],
  [['-cpuflags','0'],'s32.wav',['-af','aformat=s32p,silencedetect=d=0.2:mono=1'],'framemd5'],
  [[],'mono44.wav',['-af','volumedetect,silencedetect=n=-30dB:d=0.3'],'framemd5'],
  [[],'stereo48.wav',['-af','silencedetect=m=1:d=0.4,volumedetect'],'framemd5'],
  [[],'mono44.wav',['-af','volumedetect,volumedetect'],'framemd5'],
  [[],'mono44.wav',['-af','volumedetect,anull,volumedetect'],'null'],
  // avfilter_graph_free frees instance 0, then the last one down to instance 1: lines print for 0, 3, 1.
  [[],'mono44.wav',['-af','volumedetect,volumedetect,anull,volumedetect'],'null'],
  // set_string_bool: strtol over the whole value, the int keeping the low 32 bits of a saturated long, av_match_name's names.
  ...['4294967297','-99999999999999999999','','+1','01','off','ENABLED','y'].map(mono=>[[],'stereo48.wav',['-af',`silencedetect=n=0.01:d=0.3:m=${mono}`],'null'] as const),
  [['-cpuflags','0'],'tail.wav',['-af','volume=0.25,volumedetect'],'framemd5'],
  [[],'mono44.wav',['-af','highpass=f=300,silencedetect=n=-40dB:d=0.3'],'framemd5'],
  [[],'mono44.wav',['-af','silencedetect=d=0.2,apad=pad_len=1000'],'framemd5'],
  [['-ss','0.5'],'mono44.wav',['-af','silencedetect=n=-30dB:d=0.5'],'framemd5'],
  [['-t','1.5'],'mono44.wav',['-af','volumedetect,silencedetect=d=0.2'],'framemd5'],
  [['-ss','0.25','-to','2.5'],'stereo48.wav',['-af','volumedetect'],'framemd5'],
  [[],'mono44.wav',['-af','silencedetect=d=0.4','-ss','0.5'],'framemd5'],
  [[],'long.wav',['-af','volumedetect','-ss','2'],'null'],
  // -ac converts after the chain: the analysis sees the input channels.
  [[],'stereo48.wav',['-af','volumedetect','-ac','1'],'framemd5'],
  [[],'stereo48.wav',['-af','silencedetect=d=0.3:m=1','-ac','1'],'framemd5'],
  [[],'mono44.wav',['-af','silencedetect=d=0.3,volumedetect','-ac','2'],'framemd5']
 ]);
 expect(rows).toBe(29);
 expect(comparedLines).toBe(145);
},900000);
it('analyses the whole decoded input like Native when the output -ss is at or past the end of the input',async()=>{
 const ffmpeg=await frontend();comparedLines=0;
 // tail.wav is 41,895 samples at 22,050 Hz (1.9 s): -ss 1.9 and later select no output samples, yet Native's filter sees every frame.
 const rows=await compare(ffmpeg,[
  ...['1.85','1.899','1.9','1.95','2.5'].map(seek=>[[],'tail.wav',['-af','silencedetect=d=0.2,volumedetect','-ss',seek],'null'] as const),
  [[],'tail.wav',['-af','silencedetect=d=0.2,volumedetect','-ss','1.9'],'framemd5'],
  [[],'mono44.wav',['-af','volumedetect','-ss','5'],'s16le'],
  [[],'mono44.wav',['-af','volumedetect','-ss','10'],'null'],
  [[],'mono44.wav',['-af','silencedetect=n=-30dB:d=0.5','-ss','10'],'wav'],
  [['-ss','0.5'],'mono44.wav',['-af','volumedetect','-ss','5'],'null'],
  [[],'empty.wav',['-af','volumedetect','-ss','1'],'null']
 ]);
 expect(rows).toBe(11);
 expect(comparedLines).toBe(61);
},300000);
it('prints no parse-graph line when the input fails before the filter graph exists, like Native',async()=>{
 const ffmpeg=await frontend();
 for(const [before,input]of [[['-ss','0.5','-to','0.2'],'tail.wav'],[['-ss','1','-to','1'],'mono44.wav'],[[],'missing.wav']] as const){
  const args=[...before,'-i',`/${input}`,'-af','volumedetect','-f','null'],expected=reference(args,null),actual=await candidate(ffmpeg,args,null),id=args.join(' ');
  expect(expected.status,id).not.toBe(0);expect(expected.lines,id).toEqual([]);
  expect(actual.result.exitCode,id).not.toBe(0);expect(actual.lines,id).toEqual([]);
 }
 // Native prints fg_create's line before refusing an existing output without -y; so does the candidate.
 writeFileSync(join(root,'exists.wav'),'x');
 const native=spawnSync(resolve('.build/reference/ffmpeg'),['-hide_banner','-nostats','-n','-i',join(root,'tail.wav'),'-af','volumedetect',join(root,'exists.wav')],{encoding:'utf8'});
 const exists=await ffmpeg.exec(['-n','-i','/tail.wav','-af','volumedetect','/exists.wav']);
 expect(exists.exitCode).toBe(native.status);expect(readFileSync(join(root,'exists.wav'),'utf8')).toBe('x');
 expect(analysis(native.stderr)).toEqual(['[Parsed_volumedetect_0] n_samples: 0']);
 expect(exists.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message)).toEqual(analysis(native.stderr));
},120000);
it('keeps a prefix of the Native analysis lines and reports diagnostics-truncated when they exceed the diagnostics budget',async()=>{
 const args=['-i','/noise.wav','-af','silencedetect=n=0.001:d=0,volumedetect','-f','null'],expected=reference(args,null);
 expect(expected.status).toBe(0);
 expect(expected.lines.length).toBe(479052);
 expect(expected.lines.at(-1)).toMatch(/^\[Parsed_volumedetect_1\] histogram_\d+db: \d+$/);
 // The launcher's default budget (maxBufferBytes 64 KiB) caps retained diagnostics: the run succeeds and says it dropped lines.
 const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args,'-'],{encoding:'utf8',timeout:300000,maxBuffer:1<<26});
 expect(run.status,run.stderr).toBe(0);
 const summary=JSON.parse(run.stdout.trim().split('\n').at(-1)!) as {exitCode:number;diagnostics:{code:string;message:string}[]};
 expect(summary.exitCode).toBe(0);
 expect(summary.diagnostics.at(-1)?.code).toBe('diagnostics-truncated');
 const kept=summary.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message);
 expect(kept.length).toBeGreaterThan(0);expect(kept.length).toBeLessThan(expected.lines.length);
 // The parse-graph line, then Native's first silencedetect lines in order; volumedetect's final statistics are among the dropped.
 expect(kept).toEqual(expected.lines.slice(0,kept.length));
},600000);
it('refuses Native option errors with the upstream text and unimplemented forms before opening output',async()=>{
 const ffmpeg=await frontend();
 for(const [chain,status,message]of [
  ['silencedetect=n=-1',222,"Value -1.000000 for parameter 'n' out of range [0 - 1.79769e+308]; Error applying option 'n' to filter 'silencedetect': Result too large"],
  ['silencedetect=n=1e400',222,"Value inf for parameter 'n' out of range [0 - 1.79769e+308]"],
  ['silencedetect=d=-1',222,"Value -1.000000 for parameter 'd' out of range [0 - 86400]"],
  ['silencedetect=d=86400.000001',222,"Value 86400.000001 for parameter 'd' out of range [0 - 86400]"],
  ['silencedetect=m=2',234,'Unable to parse "m" option value "2" as boolean; Error applying option \'m\' to filter \'silencedetect\': Invalid argument'],
  ['silencedetect=mono=auto',234,'Unable to parse "mono" option value "auto" as boolean'],
  ['silencedetect=d=abc',234,'Unable to parse "d" option value "abc" as duration'],
  ['silencedetect=n=abc',234,'Unable to parse "n" option value "abc"'],
  ['silencedetect=n=nan',234,'Unable to parse "n" option value "nan"'],
  ['silencedetect=x=1',8,"Error applying option 'x' to filter 'silencedetect': Option not found"],
  ['silencedetect=1:1:1:9',234,"No option name near '9'"],
  ['silencedetect=enable=1',176,"Timeline ('enable' option) not supported with filter 'silencedetect'"],
  ['volumedetect=1',234,"No option name near '1'"],
  ['volumedetect=enable=1',176,"Timeline ('enable' option) not supported with filter 'volumedetect'"]
 ] as const){
  const args=['-i','/mono44.wav','-af',chain,'-f','framemd5'],expected=reference(args,'refused.md5'),actual=await candidate(ffmpeg,args,'refused');
  expect(expected.status,chain).toBe(status);
  expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.bytes,chain).toBe(null);
  expect(actual.result.diagnostics.at(-1)?.message,chain).toContain(message);
 }
 // Native runs these; the candidate refuses them explicitly, before any output exists.
 for(const [input,before,after,message]of [
  ['mono44.wav',[],['-af','volumedetect','-t','1'],'volumedetect with an output -t, -to or -frames limit is not implemented'],
  ['mono44.wav',[],['-af','silencedetect','-frames:a','3'],'silencedetect with an output -t, -to or -frames limit is not implemented'],
  ['mono44.wav',[],['-af','volumedetect','-to','2'],'volumedetect with an output -t, -to or -frames limit is not implemented'],
  ['mono44.wav',[],['-af','volumedetect','-ar','22050'],'volumedetect with sample rate conversion is not implemented'],
  ['mono44.wav',[],['-af','silencedetect,asetpts=PTS+100'],'asetpts with the silencedetect filter is not implemented'],
  ['mono44.wav',[],['-af','volumedetect,aresample=22050'],'volumedetect with the aresample filter is not implemented'],
  ['mono44.wav',[],['-af','silencedetect,silencedetect=d=1'],'More than one frame-logging filter (silencedetect, silencedetect) in a chain is not implemented'],
  ['mono44.wav',[],['-af','silencedetect=n=exp(-3)'],'silencedetect option expressions with function calls are not implemented'],
  ['mono44.wav',[],['-af','volumedetect=threads=1'],'volumedetect generic option threads is not implemented'],
  ['input.flac',[],['-af','volumedetect'],'volumedetect'],
  ['ima.wav',[],['-af','silencedetect'],'IMA WAV']
 ] as const){
  const args=[...before,'-i',`/${input}`,...after,'-f','wav'],expected=reference(args,'runs.wav'),actual=await candidate(ffmpeg,args,'refused.wav'),id=args.join(' ');
  expect(expected.status,`${id}: ${expected.stderr.slice(-300)}`).toBe(0);
  expect(actual.result.exitCode,id).not.toBe(0);expect(actual.bytes,id).toBe(null);
  expect(JSON.stringify(actual.result.diagnostics),id).toContain(message);
 }
},300000);
it('refuses a dB noise whose working threshold depends on the last ulp of the host exp2, and accepts every other dB value',async()=>{
 const ffmpeg=await frontend();
 // -36.5 dB: Math.pow and the reference exp2 differ by one ulp; the s16 threshold (noise * 32767 truncated) is the same either way.
 expect(await compare(ffmpeg,[[[],'mono44.wav',['-af','silencedetect=n=-36.5dB:d=0.3'],'framemd5'],[['-cpuflags','0'],'f32.wav',['-af','silencedetect=n=-27.7dB:d=0.3'],'framemd5']])).toBe(2);
 // 20*log10(13/32767) dB: noise*32767 lands within an ulp of 13, so the s16 threshold is 12 or 13 depending on the exp2 result.
 const boundary=`${20*Math.log10(13/32767)}dB`,args=['-i','/mono44.wav','-af',`silencedetect=n=${boundary}:d=0.3`,'-f','wav'];
 expect(reference(args,'boundary.wav').status).toBe(0);
 const refused=await candidate(ffmpeg,args,'boundary.wav');
 expect(refused.result.exitCode).not.toBe(0);expect(refused.bytes).toBe(null);
 expect(refused.result.diagnostics.at(-1)?.message).toContain('is within one ulp of a s16 threshold boundary');
},120000);
it('attaches lavfi.silence_* metadata like Native through the library chain API on Native frame boundaries',async()=>{
 let runs=0;
 for(const [input,chain,format]of [['mono44.wav','silencedetect=n=-30dB:d=0.5','s16'],['stereo48.wav','silencedetect=d=0.3:m=1','s16'],['tail.wav','silencedetect=n=0.01:d=0.2','s16'],['stereo48.wav','aformat=s16p,silencedetect=d=0.1:mono=1,silencedetect=d=0.1','s16']] as const){
  if(chain.split('silencedetect').length>2){expect(()=>compileAudioFilterChain(chain,{outputSampleFormat:format})).toThrow('More than one frame-logging filter');continue;}
  const file=join(root,input),text=join(root,`meta-${runs}.txt`);rmSync(text,{force:true});
  const decoded=execFileSync(native,['-v','error','-i',file,'-f','s16le','-']),channels=input.startsWith('stereo')?2:1,rate=input.startsWith('stereo')?48000:input.startsWith('tail')?22050:44100;
  const boundaries=execFileSync(native,['-v','error','-i',file,'-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>Number(line.split(',')[3]));
  const run=spawnSync(native,['-hide_banner','-nostats','-i',file,'-af',`${chain},ametadata=mode=print:file=${text}`,'-f','null','-'],{encoding:'utf8'});
  expect(run.status).toBe(0);
  const compiled=compileAudioFilterChain(chain,{outputSampleFormat:format});
  async function* frames():AsyncIterable<AudioFrameData>{let at=0;for(const n of boundaries){yield {sampleRate:rate,channels,channelLayout:channels===2?'stereo':'mono',sampleFormat:'s16',samples:n,planes:[new Uint8Array(decoded.subarray(at*2*channels,(at+n)*2*channels))],pts:{value:BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}};at+=n;}}
  const printed:string[]=[],logged:string[]=[];let index=0;const md5:string[]=[];
  for await(const frame of compiled.process(frames(),{maxFrameBytes:1<<22,log:(instance,message)=>logged.push(`[${instance}] ${message}`)})){
   if(frame.metadata){printed.push(`frame:${String(index).padEnd(4)} pts:${String(frame.pts!.value).padEnd(7)} pts_time:${timestampString(frame.pts!.value,frame.pts!.timeBase)}`);for(const [key,value]of Object.entries(frame.metadata))printed.push(`${key}=${value}`);}
   md5.push(createHash('md5').update(frame.planes[0]!).digest('hex'));index++;
  }
  expect(printed.join('\n')+'\n',`${input} ${chain}`).toBe(readFileSync(text,'utf8'));
  expect(logged,`${input} ${chain}`).toEqual(analysis(run.stderr));
  const expectedMd5=execFileSync(native,['-v','error','-i',file,'-af',chain,'-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',')[5]!.trim());
  expect(md5).toEqual(expectedMd5);runs++;
 }
 expect(runs).toBe(3);
},300000);
it('runs through the CLI launcher with Native lines and bytes, refuses on the timed video backend, and refuses state beyond the buffer budget',async()=>{
 for(const [input,chain]of [['mono44.wav','volumedetect'],['stereo48.wav','silencedetect=n=-30dB:d=0.5:m=1']] as const){
  const args=['-i',`/${input}`,'-af',chain,'-f','framemd5'],expected=reference(args,'cli-native.md5'),name=`cli-${counter++}.md5`;
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args,`/${name}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr).toBe(0);
  const summary=JSON.parse(run.stdout.trim().split('\n').at(-1)!) as {diagnostics:{code:string;message:string}[]};
  expect(summary.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message)).toEqual(expected.lines);
  expect(readFileSync(join(root,name)).equals(expected.bytes!)).toBe(true);
 }
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 const result=await timed.exec(['-i','/mono44.wav','-af','volumedetect','-f','null','-']);
 expect(result.exitCode).not.toBe(0);
 const tight=await frontend({...budget,maxBufferBytes:256});
 const refused=await candidate(tight,['-i','/stereo48.wav','-af','volumedetect','-f','wav'],'tight.wav');
 expect(refused.result.exitCode).not.toBe(0);expect(refused.bytes).toBe(null);
 expect(refused.result.diagnostics.map(entry=>entry.code)).toContain('resource-budget');
},300000);
