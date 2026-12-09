import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {referenceRemixArithmetic} from '../helpers/remix-profile.js';
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm')),remixArithmetic=referenceRemixArithmetic();
let root:string;const inputs=new Map<string,Uint8Array>();
/** Deterministic stereo 8000 Hz sources made by the pinned build: PCM WAV (512-sample packets), raw s16le, FLAC and IMA ADPCM WAV (1017-sample blocks). */
beforeAll(()=>{
  root=mkdtempSync(join(tmpdir(),'edgeffmpeg-asetpts-'));
  const pcm=Buffer.alloc(3001*4);for(let i=0;i<3001;i++){pcm.writeInt16LE((i*173%65536)-32768,i*4);pcm.writeInt16LE((i*79%65536)-32768,i*4+2);}
  writeFileSync(join(root,'source.raw'),pcm);inputs.set('raw',pcm);writeFileSync(join(root,'input.raw'),pcm);
  for(const [name,codec,format]of [['wav','pcm_s16le','wav'],['flac','flac','flac'],['ima','adpcm_ima_wav','wav']] as const){
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','2','-i',join(root,'source.raw'),'-c:a',codec,'-bitexact','-f',format,join(root,`input.${name}`)]);
    inputs.set(name,readFileSync(join(root,`input.${name}`)));
  }
  // 44100 Hz stereo PCM WAV (4096-sample packets): the recording-time rescale overflows above pts 4.07e17 here, above 7.38e16 at 8000 Hz.
  const wide=Buffer.alloc(26460*4);for(let i=0;i<26460;i++){wide.writeInt16LE((i*211%65536)-32768,i*4);wide.writeInt16LE((i*97%65536)-32768,i*4+2);}
  writeFileSync(join(root,'source44.raw'),wide);
  execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'source44.raw'),'-c:a','pcm_s16le','-bitexact','-f','wav',join(root,'input.a44')]);
  inputs.set('a44',readFileSync(join(root,'input.a44')));
});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
async function run(input:Uint8Array,args:readonly string[]){
  const chunks:Uint8Array[]=[];let opens=0,commits=0;
  const frontend=new FFmpeg({backend:createMediaBackend({remixArithmetic,flac:{module}}),budget:{maxResidentBytes:1<<26,maxBufferBytes:65536,maxPendingPackets:8,maxCpuTimeMs:30000},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.subarray(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});
  const result=await frontend.exec(args);
  return {result,bytes:Buffer.concat(chunks),opens,commits};
}
function reference(name:string,args:readonly string[]){
  const out=join(root,'reference.out'),mapped=args.map(arg=>arg==='/in'?join(root,`input.${name}`):arg==='/out'?out:arg);rmSync(out,{force:true});
  const status=spawnSync(native,['-v','error','-y',...mapped],{encoding:'utf8'});
  return {status:status.status,bytes:status.status===0?readFileSync(out):null,stderr:status.stderr};
}
const declared=(name:string)=>name==='raw'?['-f','s16le','-ar','8000','-ac','2']:[];
/** Common rebases, sample-count clocks, shifts, gaps, overlaps, a reordering, quoted multi-argument functions, previous-frame variables and atrim on either side. */
export const chains=[
  'asetpts=PTS-STARTPTS','asetpts=N/SR/TB','asetpts','asetpts=expr=PTS+0.05/TB','asetpts=NB_CONSUMED_SAMPLES/SR/TB','asetpts=PTS-1000','asetpts=T*SR',
  'asetpts=PTS*2','asetpts=(PTS-STARTPTS)/2','asetpts=-PTS',"asetpts='if(gte(N,1024),PTS+64,PTS)'","asetpts='max(PTS-600,0)'",
  "asetpts='if(isnan(PREV_INPTS),STARTPTS,PTS-PREV_INPTS+PREV_OUTPTS)'",'asetpts=STARTT/TB+N+S*INTERLACED+round(T_CHANGE)',
  'atrim=start=0.1:end=0.25,asetpts=PTS-STARTPTS','atrim=start_sample=43,asetpts=N/SR/TB','asetpts=PTS-STARTPTS,atrim=start=0.1',
  'asetpts=PTS+800,atrim=end=0.2','aformat=sample_fmts=flt,asetpts=PTS-STARTPTS,volume=2:precision=double','asetpts=PTS-STARTPTS,asetpts=PTS+SR',
  "asetpts=expr=\\'min(PTS\\,1000)\\'"
];
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.03'],[]],[['-t','0.2'],[]],[['-ss','0.03','-t','0.15'],[]],[[],['-ss','0.12']],[[],['-t','0.07']],[[],['-ss','0.12','-t','0.05']],[[],['-to','0.2']],[[],['-frames:a','2']],[[],['-t','0.0001']],[[],['-ss','0.02','-t','0']],[['-ss','0.03'],['-ss','0.1','-t','0.06']]];
it.each(['wav','raw','flac','ima'])('matches Native asetpts output, timestamps and frame boundaries on %s input',async name=>{
  const input=inputs.get(name)!,failures:string[]=[];let checked=0,nativeFailures=0;
  const copyts=['flac','ima'].includes(name)?[false,true]:[false];
  for(const chain of chains)for(const [before,after]of times)for(const flag of copyts)for(const output of [['-c:a','pcm_s16le','-f','framecrc'],['-c:a','pcm_s16le','-f','s16le'],['-c:a','pcm_s16le','-f','wav'],...(name==='wav'?[['-ac','1','-c:a','pcm_s16le','-f','framecrc']]:[])]){
    if(flag&&!before.includes('-ss'))continue;
    const args=['-cpuflags','0',...(flag?['-copyts']:[]),...before,...declared(name),'-i','/in','-af',chain,...after,'-bitexact',...output,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    checked++;
    if(expected.status!==0){nativeFailures++;if(actual.result.exitCode===0)failures.push(`${id}: native failed, candidate succeeded`);continue;}
    if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
    if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString().slice(0,700)}\n--\n${actual.bytes.toString().slice(0,700)}`);
  }
  expect(failures.slice(0,8).join('\n'),String(failures.length)).toBe('');
  expect([checked,nativeFailures]).toEqual([{wav:1008,raw:756,flac:945,ima:945}[name],0]);
},1800000);
it.each(['wav','raw','flac','ima'])('matches Native gapless asetpts on timestamp-writing containers from %s input',async name=>{
  // A WAV fact chunk (float and G.711 codecs), AIFF and AU take gapless retimed timestamps like any other stream.
  const input=inputs.get(name)!;let checked=0;
  for(const chain of ['asetpts=PTS-STARTPTS','asetpts=PTS+800','atrim=start=0.1:end=0.25,asetpts=PTS-STARTPTS'])for(const output of [['-c:a','pcm_f32le','-f','wav'],['-c:a','pcm_alaw','-f','wav'],['-f','aiff'],['-f','au']])for(const after of [[],['-t','0.1']]){
    const args=['-cpuflags','0',...declared(name),'-i','/in','-af',chain,...after,'-bitexact',...output,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    expect(expected.status,id).toBe(0);expect(actual.result.diagnostics,id).toEqual([]);expect(actual.bytes.equals(expected.bytes!),id).toBe(true);checked++;
  }
  expect(checked).toBe(24);
},300000);
it.each(['wav','raw','flac','ima'])('refuses unproven asetpts combinations on %s input before opening output',async name=>{
  const input=inputs.get(name)!,refusals:[readonly string[],string][]=[
    [['-af','asetpts=RTCTIME'],'The nondeterministic asetpts variable RTCTIME is not implemented'],
    [['-af','asetpts=RTCSTART+PTS'],'The nondeterministic asetpts variable RTCSTART is not implemented'],
    [['-af','asetpts=NAN'],'Non-finite asetpts expression literals are not implemented'],
    [['-af','asetpts=PTS/0*0'],'asetpts results without a timestamp (NaN) are not implemented'],
    [['-af','asetpts=PTS+1e30'],'asetpts results beyond the signed 64-bit timestamp range are not implemented'],
    [['-af','asetpts=sin(PTS)+PTS'],'The asetpts expression function sin() is not implemented'],
    [['-af','asetpts=ld(0)+PTS'],'The asetpts expression function ld() is not implemented'],
    [['-af','asetpts=PTS^1'],'The asetpts expression operator ^ is not implemented'],
    [['-af','asetpts=PTS+0x10'],'Hexadecimal asetpts expression numbers are not implemented'],
    [['-af','asetpts=PTS+0dB'],'dB asetpts expression numbers are not implemented'],
    [['-af','asetpts=PTS-STARTPTS,asetnsamples=64'],'asetpts with the asetnsamples filter is not implemented'],
    [['-af','apad=pad_len=5,asetpts=PTS'],'asetpts with the apad filter is not implemented'],
    [['-af','asetpts=PTS-STARTPTS','-ar','16000'],'asetpts with sample rate conversion is not implemented'],
    [['-af','asetpts=PTS*2','-c:a','pcm_f32le','-f','wav'],'asetpts timestamps with gaps, overlaps or reordering are not implemented for wav output'],
    [['-af','asetpts=-PTS','-c:a','pcm_alaw','-f','wav'],'asetpts timestamps with gaps, overlaps or reordering are not implemented for wav output'],
    [['-af','asetpts=(PTS-STARTPTS)/2','-f','aiff'],'asetpts timestamps with gaps, overlaps or reordering are not implemented for aiff output']
  ];
  for(const [options,message]of refusals){
    const tail=options.includes('-f')?[]:['-c:a','pcm_s16le','-f','s16le'];
    const args=['-cpuflags','0',...declared(name),'-i','/in',...options,...tail,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
    expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);
    expect(JSON.stringify(actual.result.diagnostics),id).toContain(message);
    expect(actual.result.diagnostics[0]?.code,id).toBe('unsupported-filter');
  }
  // Invalid syntax fails in both builds, before output.
  for(const chain of ['asetpts=FOO','asetpts=PTS+','asetpts=foo=1','asetpts=PTS:N','asetpts=(PTS','asetpts=if(PTS)','asetpts=PTS)','asetpts=2PTS']){
    const args=['-cpuflags','0',...declared(name),'-i','/in','-af',chain,'-c:a','pcm_s16le','-f','s16le','/out'],expected=reference(name,args),actual=await run(input,args);
    expect(expected.status,chain).not.toBe(0);expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);
  }
},300000);
it.each(['wav','raw','flac','a44'])('matches Native -t/-to on retimed timestamps whose microsecond rescale overflows int64 on %s input',async name=>{
  // ffmpeg_enc.c check_recording_time uses av_compare_ts, whose av_rescale_rnd returns INT64_MIN on overflow: such frames are kept
  // and only the output atrim limits the stream. The 7.378e16 offsets straddle the 8000 Hz threshold frame by frame.
  const input=inputs.get(name)!,failures:string[]=[];let checked=0;
  for(const chain of ['asetpts=PTS+4e17','asetpts=PTS+8e17','asetpts=PTS+9.2e17','asetpts=PTS+1e18','asetpts=PTS+4e18','asetpts=PTS+9e18','asetpts=73786976294839000-PTS','asetpts=PTS+73786976294837000'])
  for(const after of [['-t','0.2'],['-to','0.2'],['-ss','0.05','-t','0.1'],['-frames:a','2','-t','0.2']])for(const output of [['-c:a','pcm_s16le','-f','framecrc'],['-c:a','pcm_s16le','-f','s16le']]){
    const args=['-cpuflags','0',...declared(name),'-i','/in','-af',chain,...after,'-bitexact',...output,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    checked++;
    if(expected.status!==0){failures.push(`${id}: native failed ${expected.stderr}`);continue;}
    if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
    if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs (${expected.bytes!.length} vs ${actual.bytes.length} bytes)`);
  }
  expect(failures.slice(0,8).join('\n'),String(failures.length)).toBe('');
  expect(checked).toBe(64);
},600000);
it.each(['wav','raw','flac','ima'])('refuses retimed timestamps whose aresample rescale overflows int64 before an automatic conversion on %s input',async name=>{
  // Native inserts aresample between asetpts and the encoder aformat; af_aresample.c av_rescale(pts, rate*rate, rate) yields INT64_MIN
  // beyond int64 and the output timestamps (and the output trim) then follow swr state. IMA decodes to s16p, so it always converts.
  const input=inputs.get(name)!,conversions=name==='ima'?[[]]:[['-ac','1'],['-c:a','pcm_f32le']];
  for(const chain of ['asetpts=PTS+8e17','asetpts=PTS+4e16','asetpts=-PTS-2e15'])for(const conversion of conversions)for(const after of [[],['-t','0.2']]){
    const args=['-cpuflags','0',...declared(name),'-i','/in','-af',chain,...after,...conversion,'-bitexact','-f','framecrc','/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
    expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);
    expect(actual.result.diagnostics[0],id).toMatchObject({code:'unsupported-filter',message:expect.stringContaining('sample-rate rescale overflows int64')});
  }
  // Just inside the int64 range at 8000 Hz (1.1e15*8000 < 2^63) the converted timestamps stay exact and match.
  for(const after of [[],['-t','0.2']]){
    const args=['-cpuflags','0',...declared(name),'-i','/in','-af','asetpts=PTS+1.1e15',...after,...conversions[0]!,'-bitexact','-f','framecrc','/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    expect(expected.status,id).toBe(0);expect(actual.result.diagnostics,id).toEqual([]);expect(actual.bytes.equals(expected.bytes!),id).toBe(true);
  }
},300000);
it.each(['wav','flac'])('accepts the generic AVFilterContext options Native accepts for asetpts on %s input',async name=>{
  const input=inputs.get(name)!;
  // threads, thread_type and extra_hw_frames are set on the filter context through AV_OPT_SEARCH_CHILDREN and change nothing here.
  for(const chain of ['asetpts=PTS*2:threads=1','asetpts=PTS*2:thread_type=slice','asetpts=PTS*2:extra_hw_frames=1','asetpts=threads=auto:expr=PTS-STARTPTS','asetpts=PTS+64:extra_hw_frames=-1:threads=0:thread_type=0','asetpts= PTS-1000 : threads = 4 '])for(const output of [['-f','framecrc'],['-f','s16le']]){
    const args=['-cpuflags','0','-i','/in','-af',chain,'-t','0.2','-bitexact','-c:a','pcm_s16le',...output,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.diagnostics,id).toEqual([]);expect(actual.bytes.equals(expected.bytes!),id).toBe(true);
  }
  // Native also evaluates option expressions; those stay explicit refusals before output.
  for(const [chain,message]of [['asetpts=PTS:threads=1+1',"asetpts generic option threads value '1+1' is not implemented"],['asetpts=PTS:thread_type=+slice',"asetpts generic option thread_type value '+slice' is not implemented"]] as const){
    const args=['-cpuflags','0','-i','/in','-af',chain,'-c:a','pcm_s16le','-f','s16le','/out'],expected=reference(name,args),actual=await run(input,args);
    expect(expected.status,`${chain}: ${expected.stderr}`).toBe(0);expect(actual.opens,chain).toBe(0);
    expect(actual.result.diagnostics[0],chain).toMatchObject({code:'unsupported-filter'});expect(JSON.stringify(actual.result.diagnostics),chain).toContain(message);
  }
  // The timeline option and out-of-range values fail in both builds.
  for(const chain of ['asetpts=PTS*2:enable=1','asetpts=PTS:threads=-1','asetpts=PTS:extra_hw_frames=-2','asetpts=PTS:threads=2147483648']){
    const args=['-cpuflags','0','-i','/in','-af',chain,'-c:a','pcm_s16le','-f','s16le','/out'],expected=reference(name,args),actual=await run(input,args);
    expect(expected.status,chain).not.toBe(0);expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);
  }
},300000);
it.each(['wav','raw'])('matches Native gapped and reordered asetpts on data-hash outputs from %s input',async name=>{
  // md5, hash, streamhash (hashenc.c) and crc (crcenc.c) hash packet data only, so gaps, overlaps and reordering do not change the bytes.
  const input=inputs.get(name)!;let checked=0;
  for(const chain of ['asetpts=-PTS','asetpts=PTS*2','asetpts=(PTS-STARTPTS)/2',"asetpts='if(gte(N,1024),PTS+64,PTS)'"])for(const format of ['md5','crc','streamhash','hash'])for(const after of [[],['-t','0.1']]){
    const args=['-cpuflags','0',...declared(name),'-i','/in','-af',chain,...after,'-bitexact','-c:a','pcm_s16le','-f',format,'/out'],expected=reference(name,args),actual=await run(input,args),id=`${name} ${args.join(' ')}`;
    expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.diagnostics,id).toEqual([]);expect(actual.bytes.equals(expected.bytes!),id).toBe(true);checked++;
  }
  expect(checked).toBe(32);
},300000);
