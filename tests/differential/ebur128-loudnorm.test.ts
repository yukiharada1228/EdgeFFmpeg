import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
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
// ebur128 (audio output) and loudnorm (packages/avfilter/src/audio/ebur128.ts, loudnorm.ts, libebur128.ts) against the pinned Native
// build: the filters' stderr messages, with the ' @ 0x...' instance address masked and multi-line messages (ebur128's Summary, loudnorm's
// json/summary block) kept whole, must equal the candidate's filter-log diagnostics, and the audio must be byte-identical (framemd5, WAV, raw).
const native=resolve('.build/reference/ffmpeg'),flacModule=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
let root='';
const sources:readonly (readonly [string,readonly string[]])[]=[
 // Speech-like bursts: tones at three levels with gaps, mono s16 44.1 kHz (5.2 s).
 ['mono44.wav',['-f','lavfi','-i','sine=f=440:d=1.2,volume=0.6','-f','lavfi','-i','anullsrc=r=44100:cl=mono:d=0.6','-f','lavfi','-i','sine=f=880:d=1.5,volume=0.05','-f','lavfi','-i','anoisesrc=d=1.9:a=0.4:seed=4:color=pink','-filter_complex','[0][1][2][3]concat=n=4:v=0:a=1,aformat=channel_layouts=mono','-c:a','pcm_s16le']],
 // Loud tone, quiet noise, faint tone, loud brown noise; the right channel delayed: stereo s16 48 kHz (6.3 s).
 ['stereo48.wav',['-f','lavfi','-i','sine=f=220:d=1.5:r=48000,volume=0.9','-f','lavfi','-i','anoisesrc=d=1.5:a=0.02:seed=1:r=48000','-f','lavfi','-i','sine=f=660:d=1.5:r=48000,volume=0.05','-f','lavfi','-i','anoisesrc=d=1.5:a=0.8:seed=2:r=48000:color=brown','-filter_complex','[0][1][2][3]concat=n=4:v=0:a=1,aformat=channel_layouts=mono,asplit[a][b];[b]adelay=300[c];[a][c]amerge=inputs=2','-c:a','pcm_s16le']],
 // 5.1 (LFE weight 0, back channels 1.41), 5.1(side) and 4.0 (back centre): float and integer WAV.
 ['six.wav',['-f','lavfi','-i','anoisesrc=d=3.5:a=0.3:seed=5:r=48000:color=pink','-f','lavfi','-i','sine=f=300:d=3.5:r=48000','-filter_complex','[0][1]amerge=inputs=2,pan=5.1|c0=c0|c1=c1|c2=0.5*c0+0.5*c1|c3=c1|c4=0.3*c0|c5=0.7*c1','-c:a','pcm_f32le']],
 ['side.wav',['-f','lavfi','-i','anoisesrc=d=3.2:a=0.4:seed=6:r=32000','-af','aformat=channel_layouts=5.1(side)','-c:a','pcm_s16le']],
 ['quad.wav',['-f','lavfi','-i','anoisesrc=d=3.1:a=0.5:seed=7:r=16000','-af','aformat=channel_layouts=4.0','-c:a','pcm_s16le']],
 ['f64.wav',['-f','lavfi','-i','sine=f=500:d=1.5:r=22050,volume=0.7','-f','lavfi','-i','anoisesrc=d=2.5:a=0.1:seed=8:r=22050','-filter_complex','[0][1]concat=n=2:v=0:a=1','-c:a','pcm_f64le']],
 ['s32.wav',['-f','lavfi','-i','anoisesrc=d=3.3:a=0.6:seed=9:r=96000','-f','lavfi','-i','sine=f=1000:d=3.3:r=96000','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_s32le']],
 ['u8.wav',['-f','lavfi','-i','sine=f=400:d=3.4:r=8000,volume=0.9','-c:a','pcm_u8']],
 ['hi.wav',['-f','lavfi','-i','anoisesrc=d=3.5:a=0.5:seed=10:r=192000','-f','lavfi','-i','sine=f=2000:d=3.5:r=192000','-filter_complex','[0][1]amerge=inputs=2','-c:a','pcm_f64le']],
 ['short.wav',['-f','lavfi','-i','sine=f=440:d=2:r=22050,volume=0.8','-c:a','pcm_s16le']],
 ['silence.wav',['-f','lavfi','-i','anullsrc=r=16000:cl=mono','-t','1.5','-c:a','pcm_s16le']],
 ['empty.wav',['-f','lavfi','-i','anullsrc=r=44100:cl=mono','-t','0','-c:a','pcm_s16le']],
 ['one.wav',['-f','lavfi','-i','sine=r=8000:d=0.000125','-c:a','pcm_s16le']],
 // 13 s of alternating loud and quiet passages: several short-term blocks for LRA and the integrated gate.
 ['long.wav',['-f','lavfi','-i','anoisesrc=d=13:a=0.5:seed=11:r=16000:color=pink,volume=\'if(lt(mod(t,4),2),1,0.08)\':eval=frame','-c:a','pcm_s16le']],
 ['raw.s16',['-f','lavfi','-i','sine=f=600:r=16000:d=3.6,volume=0.5','-ac','2','-f','s16le','-c:a','pcm_s16le']],
 ['input.flac',['-f','lavfi','-i','sine=f=440:d=0.5','-c:a','flac']]
];
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-r128-'));
 for(const [name,args]of sources)execFileSync(native,['-v','error','-y',...args,'-bitexact',join(root,name)]);
},120000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const budget={maxResidentBytes:1<<30,maxBufferBytes:1<<26,maxPendingPackets:8,maxCpuTimeMs:600000};
async function frontend(limits=budget){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<26,maxWriteBytes:1<<26});
 return new FFmpeg({filesystem,backend:createMediaBackend({flac:{module:flacModule}}),budget:limits});
}
/** Native stderr as filter messages: '[Parsed_<name>_<n>] <first line>', with the continuation lines of ebur128's Summary (ten lines and
 * three per peak section) and of loudnorm's statistics (twelve lines after its empty first line) joined by newlines. */
function filterMessages(stderr:string):string[] {
 const lines=stderr.split('\n'),messages:string[]=[];
 for(let i=0;i<lines.length;i++){
  const match=/^\[(Parsed_(?:ebur128|loudnorm)_\d+) @ 0x[0-9a-f]+\] (.*)$/.exec(lines[i]!);
  if(!match)continue;
  let message=match[2]!,extra=0;
  if(message==='Summary:'){extra=10;for(let k=i+11;lines[k]===''&&/^ {2}(Sample|True) peak:$/.test(lines[k+1]??'');k+=3)extra+=3;}
  else if(message===''&&(lines[i+1]==='{'||/^Input Integrated:/.test(lines[i+1]??'')))extra=12;
  for(let k=1;k<=extra;k++)message+=`\n${lines[i+k]}`;
  messages.push(`[${match[1]}] ${message}`);i+=extra;
 }
 return messages;
}
const declared=(input:string)=>input.endsWith('.s16')?['-f','s16le','-ar','16000','-ac','2']:[];
let counter=0,comparedLines=0;
function reference(args:readonly string[],output:string|null){
 const mapped=args.map(arg=>arg.startsWith('/')?join(root,arg.slice(1)):arg);
 const out=output===null?'-':join(root,output);
 const run=spawnSync(native,['-hide_banner','-nostats','-y',...mapped,out],{encoding:'buffer',timeout:300000,killSignal:'SIGKILL',maxBuffer:1<<28});
 return {status:run.status,stderr:run.stderr.toString(),lines:filterMessages(run.stderr.toString()),bytes:output===null?run.stdout:run.status===0&&existsSync(out)?readFileSync(out):null};
}
async function candidate(ffmpeg:FFmpeg,args:readonly string[],output:string|null){
 const name=output===null?'-':`/cand-${counter++}`;
 const result=await ffmpeg.exec(['-y',...args,name]);
 const bytes=output===null?null:existsSync(join(root,name.slice(1)))?readFileSync(join(root,name.slice(1))):null;
 return {result,bytes,lines:result.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message)};
}
type Row=readonly [readonly string[],string,readonly string[],'framemd5'|'wav'|'null'|'s16le'];
/** [before -i, input, after -i, output format]: the filter messages and the output bytes match Native's. A null-muxer row compares messages only. */
async function compare(ffmpeg:FFmpeg,rows:readonly Row[]):Promise<number>{
 const failures:string[]=[];
 for(const [before,input,after,format]of rows){
  const args=[...before,...declared(input),'-i',`/${input}`,...after,'-f',format],id=args.join(' ');
  const output=format==='null'||format==='framemd5'?null:`out-${counter}.${format}`;
  const expected=reference(args,output),actual=await candidate(ffmpeg,args,format==='null'?null:format==='framemd5'?'x':output);
  if(expected.status!==0){failures.push(`${id}: native failed ${expected.stderr.slice(-400)}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics.filter(entry=>entry.code!=='filter-log'))}`);continue;}
  if(actual.result.diagnostics.some(entry=>entry.code==='diagnostics-truncated'))failures.push(`${id}: diagnostics truncated`);
  comparedLines+=expected.lines.length;
  if(JSON.stringify(actual.lines)!==JSON.stringify(expected.lines))failures.push(`${id}: messages differ\n${expected.lines.slice(0,3).join('\n')}\n--\n${actual.lines.slice(0,3).join('\n')}`);
  if(format!=='null'&&!(actual.bytes&&actual.bytes.equals(expected.bytes!)))failures.push(`${id}: output differs`);
 }
 expect(failures.slice(0,5).join('\n'),String(failures.length)).toBe('');
 return rows.length;
}
/** dbl samples reach the encoder: integer output converts them as swr's C code does, which the candidate pins with -cpuflags 0. */
const scalar=['-cpuflags','0'];
const ebur128Inputs=['mono44.wav','stereo48.wav','six.wav','side.wav','quad.wav','f64.wav','s32.wav','u8.wav','hi.wav','short.wav','silence.wav','empty.wav','one.wav','long.wav','raw.s16'];
const ebur128Chains=['ebur128','ebur128=peak=sample','ebur128=peak=true','ebur128=peak=sample+true:target=-16:scale=LU','ebur128=dualmono=1:panlaw=-6:peak=sample+true',
 'ebur128=framelog=quiet:peak=true','ebur128=metadata=1','ebur128=metadata=1:framelog=info:peak=sample+true','ebur128=framelog=verbose:peak=sample','ebur128=meter=18:gauge=s:size=320x240:target=0:scale=relative'];
it('matches Native ebur128 frame lines and Summary for every peak mode, dual mono, the relative scale, metadata framing and 1 to 6 channels',async()=>{
 const ffmpeg=await frontend();let rows=0;comparedLines=0;
 for(const input of ebur128Inputs)for(const chain of ebur128Chains)rows+=await compare(ffmpeg,[[scalar,input,['-af',chain],'null']]);
 expect(rows).toBe(ebur128Inputs.length*ebur128Chains.length);
 expect(comparedLines).toBe(EBUR128_LINES);
},1800000);
it('passes ebur128 audio through byte for byte: 100 ms frames with metadata or true peaks, whole frames otherwise, on WAV, raw and framemd5 outputs',async()=>{
 const ffmpeg=await frontend();comparedLines=0;
 const rows=await compare(ffmpeg,[
  ...['mono44.wav','stereo48.wav','six.wav','u8.wav','hi.wav','one.wav','empty.wav','raw.s16'].flatMap(input=>[
   [scalar,input,['-af','ebur128=peak=true'],'framemd5'],[scalar,input,['-af','ebur128=metadata=1'],'framemd5'],[scalar,input,['-af','ebur128=peak=sample'],'framemd5']] as Row[]),
  [[],'f64.wav',['-af','ebur128=peak=true','-c:a','pcm_f64le'],'wav'],
  [[],'six.wav',['-af','ebur128=metadata=1','-c:a','pcm_f32le'],'wav'],
  [scalar,'stereo48.wav',['-af','ebur128','-c:a','pcm_s16le'],'wav'],
  [scalar,'stereo48.wav',['-af','ebur128=peak=true'],'s16le'],
  // Neighbours: a stateless gain before or after, converters before and after.
  [scalar,'mono44.wav',['-af','volume=0.5,ebur128=peak=true,aresample=22050'],'framemd5'],
  [scalar,'stereo48.wav',['-af','ebur128=peak=sample:framelog=quiet,volume=2'],'framemd5'],
  [scalar,'stereo48.wav',['-af','aresample=44100,ebur128=peak=true'],'framemd5'],
  [scalar,'mono44.wav',['-af','ebur128=peak=true,anull'],'null'],
  // Input time options select the frames the filter sees; -ac converts after the chain.
  [['-cpuflags','0','-ss','0.7','-t','3'],'stereo48.wav',['-af','ebur128=peak=sample'],'framemd5'],
  [scalar,'stereo48.wav',['-af','ebur128=peak=true','-ac','1'],'framemd5']
 ]);
 expect(rows).toBe(34);
 expect(comparedLines).toBe(EBUR128_PASS_LINES);
},1800000);
const loudnormChains=['loudnorm=print_format=json','loudnorm=I=-16:TP=-1.5:LRA=11:print_format=summary','loudnorm=I=-14:TP=-6:LRA=3:print_format=json',
 // Linear mode from the measured values, and the measured values without it (TP, linear=0).
 'loudnorm=I=-23:LRA=25:TP=-1:measured_I=-20:measured_LRA=10:measured_TP=-5:measured_thresh=-30:print_format=json',
 'loudnorm=I=-10:TP=-3:measured_I=-20:measured_LRA=5:measured_TP=-2:measured_thresh=-30:print_format=summary',
 'loudnorm=linear=0:measured_I=-20:measured_LRA=5:measured_TP=-5:measured_thresh=-24:print_format=json',
 'loudnorm=offset=3:dual_mono=1:print_format=json','loudnorm'];
const loudnormInputs=['mono44.wav','stereo48.wav','f64.wav','u8.wav','hi.wav','short.wav','silence.wav','empty.wav','one.wav','raw.s16'];
it('matches Native loudnorm output samples and statistics: dynamic mode at 192 kHz with its automatic resampler, limiter, linear mode and short inputs',async()=>{
 const ffmpeg=await frontend();let rows=0;comparedLines=0;
 // pcm_f64le keeps loudnorm's dbl samples: the automatic aresample runs with the NEON resampler of the default CPU flags.
 for(const input of loudnormInputs)for(const chain of loudnormChains)rows+=await compare(ffmpeg,[[[],input,['-af',chain,'-c:a','pcm_f64le'],'wav']]);
 expect(rows).toBe(loudnormInputs.length*loudnormChains.length);
 expect(comparedLines).toBe(LOUDNORM_LINES);
},3600000);
it('matches Native loudnorm with integer output, -cpuflags 0, an explicit output resampler, long and multichannel inputs and neighbours',async()=>{
 const ffmpeg=await frontend();comparedLines=0;
 const rows=await compare(ffmpeg,[
  ...['mono44.wav','stereo48.wav','short.wav','raw.s16'].map(input=>[scalar,input,['-af','loudnorm=print_format=json'],'framemd5'] as Row),
  [scalar,'stereo48.wav',['-af','loudnorm=I=-14:TP=-6:LRA=3:print_format=summary,aresample=48000','-c:a','pcm_s16le'],'wav'],
  [scalar,'mono44.wav',['-af','loudnorm=print_format=json,aresample=44100:osf=s16'],'framemd5'],
  [[],'long.wav',['-af','loudnorm=print_format=json','-c:a','pcm_f64le'],'wav'],
  [[],'long.wav',['-af','loudnorm=I=-18:LRA=4:print_format=summary','-c:a','pcm_f32le'],'wav'],
  [[],'quad.wav',['-af','loudnorm=print_format=json','-c:a','pcm_f64le'],'wav'],
  [[],'s32.wav',['-af','loudnorm=print_format=json:TP=-4','-c:a','pcm_f64le'],'wav'],
  [[],'hi.wav',['-af','loudnorm=print_format=summary','-c:a','pcm_f64le'],'framemd5'],
  // A fixed 192 kHz output in front needs no automatic conversion; linear mode keeps the input rate.
  [scalar,'mono44.wav',['-af','aresample=192000,loudnorm=print_format=json','-c:a','pcm_f64le'],'wav'],
  [scalar,'mono44.wav',['-af','loudnorm=I=-20:LRA=20:TP=-1:measured_I=-18:measured_LRA=9:measured_TP=-6:measured_thresh=-28,volume=0.5','-c:a','pcm_s16le'],'wav'],
  // The two analysis filters together: ebur128 measures loudnorm's output.
  [scalar,'stereo48.wav',['-af','loudnorm=print_format=summary,ebur128=peak=true'],'framemd5'],
  // Input time selection at 192 kHz needs no automatic conversion.
  [['-ss','0.5','-t','2.5'],'hi.wav',['-af','loudnorm=print_format=json','-c:a','pcm_f64le'],'wav']
 ]);
 expect(rows).toBe(15);
 expect(comparedLines).toBe(LOUDNORM_MORE_LINES);
},3600000);
const EBUR128_LINES=4021,EBUR128_PASS_LINES=952,LOUDNORM_LINES=70,LOUDNORM_MORE_LINES=75;
it('attaches lavfi.r128.* metadata and returns loudnorm samples like Native through the library chain API on Native frame boundaries',async()=>{
 let runs=0;
 for(const [input,chain,rate,channels]of [['mono44.wav','ebur128=metadata=1:peak=sample+true',44100,1],['stereo48.wav','ebur128=metadata=1:dualmono=1:peak=true:framelog=info',48000,2],['stereo48.wav','loudnorm=print_format=json',48000,2],['mono44.wav','loudnorm=I=-20:LRA=20:TP=-1:measured_I=-18:measured_LRA=9:measured_TP=-6:measured_thresh=-28:print_format=summary',44100,1]] as const){
  const file=join(root,input),text=join(root,`meta-${runs}.txt`);rmSync(text,{force:true});
  const decoded=execFileSync(native,['-v','error','-i',file,'-f','s16le','-'],{maxBuffer:1<<28});
  const boundaries=execFileSync(native,['-v','error','-i',file,'-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>Number(line.split(',')[3]));
  const metadata=chain.startsWith('ebur128');
  const run=spawnSync(native,['-hide_banner','-nostats','-i',file,'-af',metadata?`${chain},ametadata=mode=print:file=${text}`:chain,'-f','null','-'],{encoding:'utf8'});
  expect(run.status).toBe(0);
  const compiled=compileAudioFilterChain(chain,{outputSampleFormat:'dbl'});
  async function* frames():AsyncIterable<AudioFrameData>{let at=0;for(const n of boundaries){yield {sampleRate:rate,channels,channelLayout:channels===2?'stereo':'mono',sampleFormat:'s16',samples:n,planes:[new Uint8Array(decoded.subarray(at*2*channels,(at+n)*2*channels))],pts:{value:BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}};at+=n;}}
  const printed:string[]=[],logged:string[]=[];let index=0;const md5:string[]=[];
  for await(const frame of compiled.process(frames(),{maxFrameBytes:1<<24,maxStateBytes:1<<28,log:(instance,message)=>logged.push(`[${instance}] ${message}`)})){
   if(frame.metadata){printed.push(`frame:${String(index).padEnd(4)} pts:${String(frame.pts!.value).padEnd(7)} pts_time:${timestampString(frame.pts!.value,frame.pts!.timeBase)}`);for(const [key,value]of Object.entries(frame.metadata))printed.push(`${key}=${value}`);}
   md5.push(createHash('md5').update(frame.planes[0]!).digest('hex'));index++;
  }
  if(metadata)expect(printed.join('\n')+'\n',`${input} ${chain}`).toBe(readFileSync(text,'utf8'));
  expect(logged,`${input} ${chain}`).toEqual(filterMessages(run.stderr));
  const expectedMd5=execFileSync(native,['-v','error','-i',file,'-af',chain,'-c:a','pcm_f64le','-f','framemd5','-']).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',')[5]!.trim());
  expect(md5,`${input} ${chain}`).toEqual(expectedMd5);runs++;
 }
 expect(runs).toBe(4);
},600000);
it('refuses Native option errors with the upstream text and unimplemented forms before opening output',async()=>{
 const ffmpeg=await frontend();
 for(const [chain,status,message]of [
  ['ebur128=meter=19',222,"Value 19.000000 for parameter 'meter' out of range [9 - 18]; Error applying option 'meter' to filter 'ebur128': Result too large"],
  ['ebur128=panlaw=1',222,"Value 1.000000 for parameter 'panlaw' out of range [-10 - 0]"],
  ['ebur128=target=-24',222,"Value -24.000000 for parameter 'target' out of range [-23 - 0]"],
  ['ebur128=peak=foo',234,'Unable to parse "peak" option value "foo"'],
  ['ebur128=peak=sample+bar',234,'Unable to parse "peak" option value "bar"'],
  ['ebur128=size=abc',234,'Unable to parse "size" option value "abc" as image size'],
  ['ebur128=integrated=3',234,"Error applying option 'integrated' to filter 'ebur128': Invalid argument"],
  ['ebur128=gauge=2',222,"Value 2.000000 for parameter 'gauge' out of range [0 - 1]"],
  ['ebur128=dualmono=2',234,'Unable to parse "dualmono" option value "2" as boolean'],
  ['ebur128=x=1',8,"Error applying option 'x' to filter 'ebur128': Option not found"],
  ['ebur128=enable=1',176,"Timeline ('enable' option) not supported with filter 'ebur128'"],
  ['loudnorm=I=-80',222,"Value -80.000000 for parameter 'I' out of range [-70 - -5]; Error applying option 'I' to filter 'loudnorm': Result too large"],
  ['loudnorm=tp=1',222,"Value 1.000000 for parameter 'tp' out of range [-9 - 0]"],
  ['loudnorm=print_format=3',222,"Value 3.000000 for parameter 'print_format' out of range [0 - 2]"],
  ['loudnorm=print_format=xml',234,'Unable to parse "print_format" option value "xml"'],
  ['loudnorm=linear=maybe',234,'Unable to parse "linear" option value "maybe" as boolean'],
  ['loudnorm=stats_file=s.json',234,'stats_file requested but print_format not specified'],
  ['loudnorm=measured_thresh=1',222,"Value 1.000000 for parameter 'measured_thresh' out of range [-99 - 0]"],
  ['loudnorm=enable=1',176,"Timeline ('enable' option) not supported with filter 'loudnorm'"],
  // Native also fails: video=1 adds a second output pad to the simple filtergraph.
  ['ebur128=video=1',234,'ebur128 video output (video=1) is not implemented']
 ] as const){
  const args=['-i','/mono44.wav','-af',chain,'-f','framemd5'],expected=reference(args,'refused.md5'),actual=await candidate(ffmpeg,args,'refused');
  expect(expected.status,chain).toBe(status);
  expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.bytes,chain).toBe(null);
  expect(actual.result.diagnostics.at(-1)?.message,chain).toContain(message);
 }
 // Native runs these; the candidate refuses them explicitly, before any output exists.
 for(const [before,input,after,message]of [
  [[],'mono44.wav',['-af','loudnorm=print_format=json:stats_file=-'],'loudnorm stats_file (writing the statistics to a host file or stdout) is not implemented'],
  [[],'mono44.wav',['-af','volume=0.5,loudnorm'],"loudnorm after volume is not implemented: Native's automatic 192000 Hz conversion would sit earlier in the chain"],
  [[],'mono44.wav',['-af','ebur128,loudnorm'],'loudnorm after ebur128 is not implemented'],
  [[],'mono44.wav',['-af','loudnorm','-ar','48000'],'loudnorm with sample rate conversion is not implemented'],
  [['-t','4'],'mono44.wav',['-af','loudnorm'],'loudnorm with an input -ss, -t or -to is not implemented (Native resamples to 192000 Hz before its input trim)'],
  [[],'mono44.wav',['-af','ebur128','-t','1'],'ebur128 with an output -t, -to or -frames limit is not implemented'],
  [[],'mono44.wav',['-af','loudnorm=print_format=json','-frames:a','2'],'loudnorm with an output -t, -to or -frames limit is not implemented'],
  [[],'mono44.wav',['-af','highpass=f=100,ebur128'],'ebur128 with the highpass filter is not implemented'],
  [[],'mono44.wav',['-af','ebur128,silencedetect'],'ebur128 with the silencedetect filter is not implemented'],
  [[],'mono44.wav',['-af','ebur128=framelog=quiet,ebur128=framelog=quiet'],'More than one frame-logging filter (ebur128, ebur128) in a chain is not implemented'],
  [[],'mono44.wav',['-af','ebur128=panlaw=-abs(3)'],'ebur128 option expressions with function calls are not implemented'],
  [[],'mono44.wav',['-af','loudnorm=threads=1'],'loudnorm option threads is not implemented'],
  [[],'input.flac',['-af','ebur128'],'ebur128'],
  [[],'input.flac',['-af','loudnorm'],'loudnorm']
 ] as const){
  const args=[...before,'-i',`/${input}`,...after,'-f','wav'],expected=reference(args,'runs.wav'),actual=await candidate(ffmpeg,args,'refused.wav'),id=args.join(' ');
  expect(expected.status,`${id}: ${expected.stderr.slice(-300)}`).toBe(0);
  expect(actual.result.exitCode,id).not.toBe(0);expect(actual.bytes,id).toBe(null);
  expect(JSON.stringify(actual.result.diagnostics),id).toContain(message);
 }
},600000);
it('runs through the CLI launcher with Native messages and bytes, refuses on the timed video backend and in -filter_complex, and refuses state beyond the buffer budget',async()=>{
 for(const [input,chain]of [['mono44.wav','ebur128=peak=sample'],['short.wav','loudnorm=print_format=summary']] as const){
  const args=['-cpuflags','0','-i',`/${input}`,'-af',chain,'-f','framemd5'],expected=reference(args,'cli-native.md5'),name=`cli-${counter++}.md5`;
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--max-buffer-bytes','67108864','--max-resident-bytes','1073741824','--',...args,`/${name}`],{encoding:'utf8',timeout:300000});
  expect(run.status,run.stderr).toBe(0);
  const summary=JSON.parse(run.stdout.trim().split('\n').at(-1)!) as {diagnostics:{code:string;message:string}[]};
  expect(summary.diagnostics.filter(entry=>entry.code==='filter-log').map(entry=>entry.message)).toEqual(expected.lines);
  expect(readFileSync(join(root,name)).equals(expected.bytes!)).toBe(true);
 }
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 for(const chain of ['ebur128','loudnorm'])expect((await timed.exec(['-i','/mono44.wav','-af',chain,'-f','null','-'])).exitCode).not.toBe(0);
 const ffmpeg=await frontend();
 const complex=await candidate(ffmpeg,['-cpuflags','0','-i','/mono44.wav','-filter_complex','[0:a]ebur128[o]','-map','[o]','-f','framemd5'],'complex');
 expect(complex.result.exitCode).not.toBe(0);expect(complex.bytes).toBe(null);
 // loudnorm holds 3 s of 192 kHz samples plus two BS.1770 states: one stereo instance needs about 28 MB of filter state.
 const tight=await frontend({...budget,maxBufferBytes:1<<20});
 for(const chain of ['loudnorm','ebur128']){
  const refused=await candidate(tight,['-cpuflags','0','-i','/stereo48.wav','-af',chain,'-f','wav'],'tight.wav');
  expect(refused.result.exitCode,chain).not.toBe(0);expect(refused.bytes,chain).toBe(null);
  expect(refused.result.diagnostics.map(entry=>entry.code),chain).toContain('resource-budget');
 }
},600000);
