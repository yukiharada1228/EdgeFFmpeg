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
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// astats (packages/avfilter/src/audio/astats.ts) against the pinned Native build: the 'Parsed_astats_<n>' lines of Native's stderr, with
// the ' @ 0x...' instance address masked, must equal the candidate's filter-log diagnostics line for line, the passed-through audio must
// be byte-identical (framemd5, WAV, raw), and metadata=1's lavfi.astats.* frame metadata must equal Native's ametadata=print output.
const native=resolve('.build/reference/ffmpeg'),flacModule=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
let root='';
const sources:readonly (readonly [string,readonly string[]])[]=[
 // Tone then silence: mono s16 44.1 kHz.
 ['mono44.wav',['-f','lavfi','-i','sine=f=440:d=1,apad=pad_dur=0.4','-c:a','pcm_s16le']],
 // Stereo s16 48 kHz: tone left, noise right.
 ['stereo48.wav',['-f','lavfi','-i','sine=f=300:r=48000:d=0.9','-f','lavfi','-i','anoisesrc=r=48000:d=0.9:a=0.2:seed=3','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_s16le']],
 // Digital silence, so every level is -inf and the flat factor counts one long run: stereo s16 22.05 kHz.
 ['silence.wav',['-f','lavfi','-i','anullsrc=r=22050:cl=stereo','-t','0.6','-c:a','pcm_s16le']],
 ['f32.wav',['-f','lavfi','-i','sine=f=300:r=44100:d=0.6,apad=pad_dur=0.3','-f','lavfi','-i','anoisesrc=r=44100:d=0.9:a=0.02:seed=4','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_f32le']],
 ['f64.wav',['-f','lavfi','-i','anoisesrc=r=8000:d=0.5:a=0.5:seed=5','-f','lavfi','-i','sine=r=8000:d=0.5','-filter_complex','[0][1]concat=n=2:v=0:a=1','-c:a','pcm_f64le']],
 ['s32.wav',['-f','lavfi','-i','sine=f=200:r=16000:d=0.5,apad=pad_dur=0.2','-f','lavfi','-i','anoisesrc=r=16000:d=0.7:a=0.3:seed=7','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_s32le']],
 ['u8.wav',['-f','lavfi','-i','sine=f=440:r=11025:d=0.5,apad=pad_dur=0.3,volume=2','-c:a','pcm_u8']],
 ['six.wav',['-f','lavfi','-i','sine=f=700:r=48000:d=0.4,apad=pad_dur=0.2','-ac','6','-c:a','pcm_s16le']],
 ['long.wav',['-f','lavfi','-i','anoisesrc=r=48000:d=5:a=0.7:seed=9:color=pink','-f','lavfi','-i','sine=f=90:r=48000:d=5','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_s16le']],
 ['empty.wav',['-f','lavfi','-i','anullsrc=r=8000:cl=mono','-t','0','-c:a','pcm_s16le']],
 ['one.wav',['-f','lavfi','-i','sine=r=8000:d=0.000125','-c:a','pcm_s16le']],
 ['raw.s16',['-f','lavfi','-i','sine=f=600:r=16000:d=0.5,apad=pad_dur=0.2','-ac','2','-f','s16le','-c:a','pcm_s16le']],
 ['input.flac',['-f','lavfi','-i','sine=f=440:d=0.3','-c:a','flac']],
 ['ima.wav',['-f','lavfi','-i','sine=f=440:d=0.3','-c:a','adpcm_ima_wav']]
];
/** Full scale: alternating 32767 and -32768 with a run of zeros (flat factor, peak counts, 16-bit depth). */
function fullScale():Buffer {
 const samples=new Int16Array(20000);
 for(let i=0;i<samples.length;i++)samples[i]=i>=8000&&i<12000?0:i%2?32767:-32768;
 return Buffer.from(samples.buffer);
}
/** Float samples with NaN, infinities, float denormals, values beyond full scale, an exact 1/128 (a %f tie) and a run of zeros. */
function specialFloat():Buffer {
 const samples=new Float32Array(30000);
 for(let i=0;i<samples.length;i++)samples[i]=Math.sin(i/7)*0.5;
 samples[100]=Number.NaN;samples[200]=Infinity;samples[201]=-Infinity;samples[300]=1e-40;samples[301]=-1e-42;samples[5000]=1.5;samples[5001]=-2;
 samples[6000]=3e38;samples[7000]=0.0078125;samples.fill(0,8000,9000);
 return Buffer.from(samples.buffer);
}
/** Double samples with NaN, +inf, a double denormal and values at and beyond full scale (the saturating llrint of the bit depth). */
function specialDouble():Buffer {
 const samples=new Float64Array(20000);
 for(let i=0;i<samples.length;i++)samples[i]=Math.cos(i/13)*0.7;
 samples[10]=Number.NaN;samples[20]=Infinity;samples[30]=1e-310;samples[40]=1;samples[41]=-1;samples[42]=2.5;samples[43]=1e300;
 return Buffer.from(samples.buffer);
}
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-astats-'));
 for(const [name,args]of sources)execFileSync(native,['-v','error','-y',...args,'-bitexact',join(root,name)]);
 writeFileSync(join(root,'full.s16'),fullScale());writeFileSync(join(root,'special.f32'),specialFloat());writeFileSync(join(root,'special.f64'),specialDouble());
 execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','1','-i',join(root,'full.s16'),'-c:a','pcm_s16le','-bitexact',join(root,'full.wav')]);
 execFileSync(native,['-v','error','-y','-f','f32le','-ar','44100','-ac','2','-i',join(root,'special.f32'),'-c:a','pcm_f32le','-bitexact',join(root,'special32.wav')]);
 execFileSync(native,['-v','error','-y','-f','f64le','-ar','8000','-ac','1','-i',join(root,'special.f64'),'-c:a','pcm_f64le','-bitexact',join(root,'special64.wav')]);
},120000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:120000};
async function frontend(limits=budget){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<24,maxWriteBytes:1<<24});
 return new FFmpeg({filesystem,backend:createMediaBackend({flac:{module:flacModule}}),budget:limits});
}
/** The astats lines of Native's stderr with the instance address masked: '[Parsed_astats_<n>] <message>'. */
const analysis=(stderr:string)=>stderr.split('\n').flatMap(line=>{const match=/^\[(Parsed_astats_\d+) @ 0x[0-9a-f]+\] (.*)$/.exec(line);return match?[`[${match[1]}] ${match[2]}`]:[];});
const declared=(input:string)=>input.endsWith('.s16')?['-f','s16le','-ar',input==='full.s16'?'8000':'16000','-ac',input==='full.s16'?'1':'2']:[];
let counter=0,comparedLines=0;
function reference(args:readonly string[],output:string|null){
 const mapped=args.map(arg=>arg.startsWith('/')?join(root,arg.slice(1)):arg);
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
type Row=readonly [readonly string[],string,readonly string[],'framemd5'|'wav'|'null'|'s16le'];
/** [before -i, input, after -i, output format]: the analysis lines and the output bytes match Native's. A null-muxer row compares lines only. */
async function compare(ffmpeg:FFmpeg,rows:readonly Row[]):Promise<number>{
 const failures:string[]=[];
 for(const [before,input,after,format]of rows){
  const args=[...before,...declared(input),'-i',`/${input}`,...after,'-f',format],id=args.join(' ');
  // framemd5 goes to stdout; files keep seekable WAV headers.
  const output=format==='null'||format==='framemd5'?null:`out-${counter}.${format}`;
  const expected=reference(args,output),actual=await candidate(ffmpeg,args,format==='null'?null:format==='framemd5'?'x':output);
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
/** The encoder whose format astats then works in (FILTER_SAMPLEFMTS shares one list between its links, so the encoder picks it). */
const codecs:Readonly<Record<string,string>>={'f32.wav':'pcm_f32le','special32.wav':'pcm_f32le','f64.wav':'pcm_f64le','special64.wav':'pcm_f64le','s32.wav':'pcm_s32le','u8.wav':'pcm_u8'};
const codec=(input:string)=>['-c:a',codecs[input]??'pcm_s16le'];
/** u8 converts into astats' s16 and back (Native's automatic aresample): scalar swr rounding is pinned with -cpuflags 0. */
const pre=(input:string)=>input==='u8.wav'?['-cpuflags','0']:[];
const inputs=['mono44.wav','stereo48.wav','silence.wav','f32.wav','f64.wav','s32.wav','u8.wav','six.wav','long.wav','empty.wav','one.wav','raw.s16','full.wav','special32.wav','special64.wav'];
it('matches Native astats lines and passthrough audio on s16/s32/flt/dbl/u8 WAV, raw, 1/2/6 channels, silence, empty, one-sample, full-scale and NaN/Inf inputs',async()=>{
 const ffmpeg=await frontend();let rows=0;comparedLines=0;
 for(const input of inputs)rows+=await compare(ffmpeg,[
  [pre(input),input,['-af','astats',...codec(input)],'null'],
  [pre(input),input,['-af','astats',...codec(input)],'framemd5']
 ]);
 // The default null/framemd5 encoder (pcm_s16le) makes astats work in s16 on float and s32 input; WAV and raw output keep their bytes.
 rows+=await compare(ffmpeg,[
  [['-cpuflags','0'],'f32.wav',['-af','astats'],'framemd5'],
  [['-cpuflags','0'],'s32.wav',['-af','astats'],'null'],
  [[],'mono44.wav',['-af','astats','-c:a','pcm_s16le'],'wav'],
  [[],'f32.wav',['-af','astats','-c:a','pcm_f32le'],'wav'],
  [[],'stereo48.wav',['-af','astats','-c:a','pcm_s16le'],'s16le'],
  [[],'f64.wav',['-af','astats','-c:a','pcm_f64le'],'wav']
 ]);
 expect(rows).toBe(2*inputs.length+6);
 expect(comparedLines).toBe(2190);
},900000);
it('matches Native for measure_perchannel/measure_overall flag lists, reset=N, length and positional options',async()=>{
 const ffmpeg=await frontend();let rows=0;comparedLines=0;
 const chains=[
  'astats=measure_perchannel=none','astats=measure_overall=none','astats=measure_perchannel=none:measure_overall=none',
  'astats=measure_perchannel=Peak_level+RMS_level:measure_overall=DC_offset+Bit_depth+Number_of_samples',
  'astats=measure_perchannel=all-Entropy-Noise_floor:measure_overall=+Zero_crossings_rate',
  // Only Min/Max/Peak level: filter_channel takes the update_minmax loop.
  'astats=measure_perchannel=Min_level+Max_level+Peak_level:measure_overall=Peak_level',
  'astats=measure_perchannel=Number_of_NaNs+Number_of_Infs+Number_of_denormals+Abs_Peak_count+Peak_count',
  'astats=measure_overall=Crest_factor+Flat_factor+Dynamic_range+RMS_trough+RMS_peak',
  'astats=reset=1','astats=reset=3','astats=reset=7:measure_perchannel=none','astats=length=0','astats=length=0.01','astats=length=0.5',
  'astats=0.02:0:2:DC_offset+Bit_depth:Min_difference','astats=metadata=1','astats=metadata=1:reset=2'
 ];
 for(const input of ['stereo48.wav','f32.wav','f64.wav','s32.wav','special32.wav','full.wav','one.wav'])for(const chain of chains)rows+=await compare(ffmpeg,[[pre(input),input,['-af',chain,...codec(input)],'framemd5']]);
 expect(rows).toBe(7*chains.length);
 expect(comparedLines).toBe(4539);
},1800000);
it('matches Native planar working formats, neighbours, two astats instances and input time options',async()=>{
 const ffmpeg=await frontend();comparedLines=0;
 const rows=await compare(ffmpeg,[
  [[],'stereo48.wav',['-af','aformat=s16p,astats'],'framemd5'],
  [[],'f32.wav',['-af','aformat=fltp,astats','-c:a','pcm_f32le'],'framemd5'],
  [[],'f64.wav',['-af','aformat=dblp,astats=reset=2','-c:a','pcm_f64le'],'framemd5'],
  [[],'s32.wav',['-af','aformat=s32p,astats=measure_perchannel=none','-c:a','pcm_s32le'],'framemd5'],
  [[],'mono44.wav',['-af','anull,astats'],'framemd5'],
  // avfilter_graph_free frees instance 0, then the last one down to instance 1.
  [[],'mono44.wav',['-af','astats=measure_perchannel=none,astats=measure_overall=Peak_level,astats=measure_perchannel=none:measure_overall=RMS_level'],'null'],
  [['-ss','0.5'],'mono44.wav',['-af','astats'],'framemd5'],
  [['-t','0.7'],'stereo48.wav',['-af','astats=reset=4'],'framemd5'],
  [['-ss','0.25','-to','0.8'],'f32.wav',['-af','astats','-c:a','pcm_f32le'],'framemd5'],
  // -ac converts after the chain: the statistics see the input channels.
  [[],'stereo48.wav',['-af','astats','-ac','1'],'framemd5']
 ]);
 expect(rows).toBe(10);
 expect(comparedLines).toBe(550);
},600000);
it('attaches lavfi.astats.* metadata like Native ametadata=print through the library chain API on Native frame boundaries',async()=>{
 let runs=0;
 for(const [input,chain,format,channels,rate]of [
  ['stereo48.wav','astats=metadata=1','s16',2,48000],['stereo48.wav','astats=metadata=1:reset=3','s16',2,48000],
  ['mono44.wav','astats=metadata=1:measure_perchannel=none','s16',1,44100],
  ['f32.wav','astats=metadata=1','flt',2,44100],['special32.wav','astats=metadata=1:reset=5','flt',2,44100],
  ['f64.wav','astats=metadata=1:length=0.2','dbl',1,8000],['special64.wav','astats=metadata=1','dbl',1,8000],
  ['s32.wav','astats=metadata=1:measure_overall=Peak_level+Bit_depth','s32',2,16000],['one.wav','astats=metadata=1','s16',1,8000],
  ['six.wav','astats=metadata=1:measure_perchannel=Min_level+Max_level+Peak_level:measure_overall=none','s16',6,48000]
 ] as const){
  const file=join(root,input),text=join(root,`meta-${runs}.txt`);rmSync(text,{force:true});
  const raw=({s16:'s16le',s32:'s32le',flt:'f32le',dbl:'f64le'} as const)[format],width=({s16:2,s32:4,flt:4,dbl:8} as const)[format];
  const decoded=execFileSync(native,['-v','error','-i',file,'-f',raw,'-'],{maxBuffer:1<<26});
  const md5Codec=['-c:a',`pcm_${raw}`];
  const boundaries=execFileSync(native,['-v','error','-i',file,...md5Codec,'-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>Number(line.split(',')[3]));
  const run=spawnSync(native,['-hide_banner','-nostats','-i',file,'-af',`${chain},ametadata=mode=print:file=${text}`,...md5Codec,'-f','null','-'],{encoding:'utf8'});
  expect(run.status).toBe(0);
  const compiled=compileAudioFilterChain(chain,{outputSampleFormat:format as AudioSampleFormat});
  const layout=channels===1?'mono':channels===2?'stereo':'unspecified';
  async function* frames():AsyncIterable<AudioFrameData>{let at=0;for(const n of boundaries){yield {sampleRate:rate,channels,channelLayout:layout,sampleFormat:format,samples:n,planes:[new Uint8Array(decoded.subarray(at*width*channels,(at+n)*width*channels))],pts:{value:BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}};at+=n;}}
  const printed:string[]=[],logged:string[]=[],md5:string[]=[];let index=0;
  for await(const frame of compiled.process(frames(),{maxFrameBytes:1<<22,log:(instance,message)=>logged.push(`[${instance}] ${message}`)})){
   if(frame.metadata){printed.push(`frame:${String(index).padEnd(4)} pts:${String(frame.pts!.value).padEnd(7)} pts_time:${timestampString(frame.pts!.value,frame.pts!.timeBase)}`);for(const [key,value]of Object.entries(frame.metadata))printed.push(`${key}=${value}`);}
   md5.push(createHash('md5').update(frame.planes[0]!).digest('hex'));index++;
  }
  expect(printed.join('\n')+'\n',`${input} ${chain}`).toBe(readFileSync(text,'utf8'));
  expect(logged,`${input} ${chain}`).toEqual(analysis(run.stderr));
  const expectedMd5=execFileSync(native,['-v','error','-i',file,'-af',chain,...md5Codec,'-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',')[5]!.trim());
  expect(md5).toEqual(expectedMd5);runs++;
 }
 expect(runs).toBe(10);
},300000);
it('admits length=10 within the buffer budget and refuses it beyond, before output',async()=>{
 comparedLines=0;
 expect(await compare(await frontend({...budget,maxBufferBytes:1<<25}),[[[],'stereo48.wav',['-af','astats=length=10'],'framemd5'],[[],'f64.wav',['-af','astats=length=7.5:reset=2','-c:a','pcm_f64le'],'null']])).toBe(2);
 expect(comparedLines).toBe(115);
 const refused=await candidate(await frontend(),['-i','/stereo48.wav','-af','astats=length=10','-f','wav'],'tight.wav');
 expect(refused.result.exitCode).not.toBe(0);expect(refused.bytes).toBe(null);
 expect(refused.result.diagnostics.map(entry=>entry.code)).toContain('resource-budget');
},300000);
it('refuses Native option errors with the upstream text and unimplemented forms before opening output',async()=>{
 const ffmpeg=await frontend();
 for(const [chain,status,message]of [
  ['astats=length=11',222,"Value 11.000000 for parameter 'length' out of range [0 - 10]; Error applying option 'length' to filter 'astats': Result too large"],
  ['astats=length=-0.5',222,"Value -0.500000 for parameter 'length' out of range [0 - 10]"],
  ['astats=reset=-1',222,"Value -1.000000 for parameter 'reset' out of range [0 - 2.14748e+09]"],
  ['astats=metadata=2',234,'Unable to parse "metadata" option value "2" as boolean'],
  ['astats=measure_perchannel=foo',234,'Unable to parse "measure_perchannel" option value "foo"'],
  ['astats=measure_overall=Peak_level+bar',234,'Unable to parse "measure_overall" option value "bar"'],
  ['astats=length=abc',234,'Unable to parse "length" option value "abc"'],
  ['astats=x=1',8,"Error applying option 'x' to filter 'astats': Option not found"],
  ['astats=0.1:0:1:none:none:9',234,"No option name near '9'"],
  ['astats=enable=1',176,"Timeline ('enable' option) not supported with filter 'astats'"]
 ] as const){
  const args=['-i','/mono44.wav','-af',chain,'-f','framemd5'],expected=reference(args,'refused.md5'),actual=await candidate(ffmpeg,args,'refused');
  expect(expected.status,chain).toBe(status);
  expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.bytes,chain).toBe(null);
  expect(actual.result.diagnostics.at(-1)?.message,chain).toContain(message);
 }
 // Native runs these; the candidate refuses them explicitly, before any output exists.
 for(const [input,after,message]of [
  ['mono44.wav',['-af','astats','-t','1'],'astats with an output -t, -to or -frames limit is not implemented'],
  ['mono44.wav',['-af','astats','-frames:a','3'],'astats with an output -t, -to or -frames limit is not implemented'],
  ['mono44.wav',['-af','astats=length=exp(-3)'],'astats option expressions with function calls are not implemented'],
  ['mono44.wav',['-af','astats=threads=1'],'astats option threads is not implemented'],
  ['mono44.wav',['-af','highpass=f=300,astats'],'astats with the highpass filter is not implemented'],
  ['mono44.wav',['-af','astats,volumedetect'],'astats with the volumedetect filter is not implemented'],
  ['input.flac',['-af','astats'],'FLAC input to astats requires additional Native evidence'],
  ['ima.wav',['-af','astats'],'IMA WAV']
 ] as const){
  const args=['-i',`/${input}`,...after,'-f','wav'],expected=reference(args,'runs.wav'),actual=await candidate(ffmpeg,args,'refused.wav'),id=args.join(' ');
  expect(expected.status,`${id}: ${expected.stderr.slice(-300)}`).toBe(0);
  expect(actual.result.exitCode,id).not.toBe(0);expect(actual.bytes,id).toBe(null);
  expect(JSON.stringify(actual.result.diagnostics),id).toContain(message);
 }
},300000);
it('runs through the CLI launcher with Native lines and bytes, and refuses on the timed video backend',async()=>{
 for(const [input,chain]of [['mono44.wav','astats'],['stereo48.wav','astats=reset=5:measure_overall=none']] as const){
  const args=['-i',`/${input}`,'-af',chain,'-f','framemd5'],expected=reference(args,'cli-native.md5'),name=`cli-${counter++}.md5`;
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--max-buffer-bytes','1048576','--',...args,`/${name}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr).toBe(0);
  const summary=JSON.parse(run.stdout.trim().split('\n').at(-1)!) as {diagnostics:{code:string;message:string}[]};
  expect(summary.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message)).toEqual(expected.lines);
  expect(expected.lines.length).toBeGreaterThan(0);
  expect(readFileSync(join(root,name)).equals(expected.bytes!)).toBe(true);
 }
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 const result=await timed.exec(['-i','/mono44.wav','-af','astats','-f','null','-']);
 expect(result.exitCode).not.toBe(0);
},300000);
