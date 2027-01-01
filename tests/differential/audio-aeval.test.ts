import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
let root:string;let counter=0;
beforeAll(()=>{root=mkdtempSync(join(tmpdir(),'edgeffmpeg-aeval-'));});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
async function frontend(maxBufferBytes=1<<22){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:maxBufferBytes,maxWriteBytes:maxBufferBytes});
 return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<27,maxBufferBytes,maxPendingPackets:4,maxCpuTimeMs:60000}});
}
/** Native on `args` with the output at a fresh file under root. Input paths name files under root. */
function reference(args:readonly string[],extension:string){
 const out=join(root,`native-${counter++}.${extension}`);
 const run=spawnSync(native,['-hide_banner','-v','error','-y',...args.map(arg=>arg.startsWith('/in')?join(root,arg.slice(1)):arg),out],{encoding:'utf8',timeout:60000});
 return {status:run.status,stderr:run.stderr,bytes:run.status===0?readFileSync(out):null};
}
async function candidate(ffmpeg:FFmpeg,args:readonly string[],extension:string){
 const name=`/edge-${counter++}.${extension}`,result=await ffmpeg.exec(['-y',...args,name]);
 return {result,name,bytes:result.exitCode===0?readFileSync(join(root,name.slice(1))):null,exists:existsSync(join(root,name.slice(1)))};
}
async function compare(ffmpeg:FFmpeg,args:readonly string[],extension:string):Promise<void>{
 const expected=reference(args,extension),actual=await candidate(ffmpeg,args,extension),id=args.join(' ');
 expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
 expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);
 expect(actual.bytes!.equals(expected.bytes!),`${id}: output differs`).toBe(true);
}
/** aevalsrc forms: the issue's sine and seeded noise, per-channel lists, the repeated last expression, explicit layouts, n/t/s/
 * nb_out_channels/nb_in_channels/ch, persistent st/ld and random state per channel, durations and frame sizes. */
const sources=[
 'aevalsrc=sin(440*2*PI*t)|0.1*random(0):d=0.5',
 'aevalsrc=exprs=sin(440*2*PI*t):d=0.2',
 'aevalsrc=0.5*sin(2*PI*1000*t):s=8000:d=0.3:n=100',
 'aevalsrc=sin(220*2*PI*t)|-0.7*sin(331*2*PI*t)*t:d=0.7:s=44100',
 'aevalsrc=random(0)-0.5:c=stereo:d=0.1',
 'aevalsrc=st(0\\,ld(0)+0.001)|n/s|t|nb_out_channels+ch+isnan(nb_in_channels):c=4.0:d=0.05:s=11025',
 'aevalsrc=randomi(3\\,-1\\,1)|random(0)*2-1|gauss(t*20-1):d=0.1:s=22050:nb_samples=333',
 'aevalsrc=1e3*sin(t):d=0.02',
 'aevalsrc=exprs=-2+4*random(1):sample_rate=48000:duration=0.0417:nb_samples=1',
 'aevalsrc=0:c=5.1:d=0.01',
 'aevalsrc=sin(2*PI*t*(100+n))||cos(t):d=0.05',
 'aevalsrc=if(lt(t\\,0.05)\\,1\\,-1):d=0.1:s=1000',
];
it('matches native aevalsrc through -filter_complex in WAV (f64, s16, f32), framecrc and framemd5',async()=>{
 const ffmpeg=await frontend();let count=0;
 for(const graph of sources)for(const [codec,format,extension]of [['pcm_f64le','wav','wav'],['pcm_s16le','wav','wav'],['pcm_f32le','framemd5','md5'],['pcm_s32le','framecrc','crc']] as const){
  await compare(ffmpeg,['-filter_complex',graph,'-c:a',codec,'-f',format],extension);count++;
 }
 // Output limits on an endless source and -ss/-t selection.
 for(const args of [['-filter_complex','aevalsrc=sin(440*2*PI*t)|0.1*random(0)','-t','0.3'],['-filter_complex','aevalsrc=n*1e-4:n=500','-frames:a','3'],['-filter_complex','aevalsrc=t:d=1','-ss','0.2','-t','0.1']]){
  await compare(ffmpeg,[...args,'-c:a','pcm_f64le'],'wav');count++;
 }
 expect(count).toBe(sources.length*4+3);
},600000);
/** A 0.3 s stereo input and a mono one written by Native, the inputs of aeval. */
function inputs(){
 for(const [name,graph]of [['in-stereo.wav','aevalsrc=sin(440*2*PI*t)|0.5*cos(300*2*PI*t):d=0.3:s=44100'],['in-mono.wav','aevalsrc=0.8*sin(1000*2*PI*t):d=0.25:s=8000'],['in-quad.wav','aevalsrc=t|-t|0.5|random(0):c=quad:d=0.1:s=16000']] as const){
  const run=spawnSync(native,['-hide_banner','-v','error','-y','-filter_complex',graph,'-c:a',name==='in-quad.wav'?'pcm_s16le':'pcm_f64le',join(root,name)],{encoding:'utf8'});
  expect(run.status,run.stderr).toBe(0);
 }
}
const filters=[
 ['/in-stereo.wav','aeval=val(0)*0.5'],
 ['/in-stereo.wav','aeval=val(0)*0.5|val(1)*2:c=same'],
 ['/in-stereo.wav','aeval=val(ch)/2:c=same'],
 ['/in-stereo.wav','aeval=(val(0)+val(1))/2:c=mono'],
 ['/in-stereo.wav','aeval=val(1)|val(0)|t|n/s+nb_in_channels*0+nb_out_channels'],
 ['/in-mono.wav','aeval=val(0)*random(0)|val(5):c=stereo'],
 ['/in-mono.wav','aeval=st(0\\,ld(0)*0.9+val(0)*0.1)'],
 ['/in-quad.wav','aeval=val(ch)*-1:c=same'],
 ['/in-quad.wav','aeval=exprs=val(3)-val(2)'],
 ['/in-stereo.wav','volume=0.5,aeval=val(0)+val(1)*0.25|val(1)'],
] as const;
it('matches native aeval on -af chains for same and explicit layouts, val(), ch, n, t and persistent state',async()=>{
 inputs();const ffmpeg=await frontend();let count=0;
 for(const [input,chain]of filters)for(const codec of ['pcm_f64le','pcm_s16le']){
  await compare(ffmpeg,['-cpuflags','0','-i',input,'-af',chain,'-c:a',codec],'wav');count++;
 }
 expect(count).toBe(filters.length*2);
},600000);
it('fails like native for invalid aevalsrc and aeval options, and refuses unported forms before any output',async()=>{
 inputs();const ffmpeg=await frontend();let count=0;
 // [arguments, native status]: Native rejections keep their status; Native-valid but unported forms fail with status 1.
 const cases:readonly (readonly [readonly string[],number])[]=[
  [['-filter_complex','aevalsrc=exprs=:d=0.1'],234],[['-filter_complex','aevalsrc=foo(:d=0.1'],234],[['-filter_complex','aevalsrc=val(0):d=0.1'],234],
  [['-filter_complex','aevalsrc=0|0|0:c=stereo:d=0.1'],234],[['-filter_complex','aevalsrc=0:c=bogus:d=0.1'],234],[['-filter_complex','aevalsrc=0:s=0:d=0.1'],234],
  [['-filter_complex','aevalsrc=0:s=44100.5:d=0.1'],234],[['-filter_complex','aevalsrc=0:d=0.1:foo=1'],8],[['-filter_complex','aevalsrc=0:n=-1:d=0.1'],222],
  [['-filter_complex','aevalsrc=0:d=0.1:enable=1'],176],[['-i','/in-stereo.wav','-af','aeval=foo('],234],[['-i','/in-stereo.wav','-af','aeval=0|0|0:c=stereo'],234],
  [['-i','/in-stereo.wav','-af','aeval=0:c=bogus'],234],[['-i','/in-stereo.wav','-af','aeval=0:bar=1'],8],
  // Native-valid, not ported: the clock, logging, nb_samples=0, SI sample rates, enable=, a missing exprs (ENOMEM natively).
  [['-filter_complex','aevalsrc=time(0):d=0.1'],0],[['-filter_complex','aevalsrc=print(t):d=0.01'],0],[['-filter_complex','aevalsrc=0:s=8k:d=0.1'],0],
  [['-i','/in-stereo.wav','-af','aeval=val(ch)*2:c=same:enable=gt(t\\,0.1)'],0],[['-i','/in-stereo.wav','-af','aeval=val(-1)'],0],
  // av_expr_parse strips whitespace: split names are the same calls and are refused the same way.
  [['-filter_complex','aevalsrc=sin h(n/1000):d=0.1:s=8000'],0],[['-filter_complex','aevalsrc=ti me(0):d=0.1'],0],[['-i','/in-stereo.wav','-af','aeval=val(0)*a tan(t)'],0],
 ];
 for(const [args,status]of cases){
  const expected=reference(args,'wav');
  expect(expected.status,`${args.join(' ')}: ${expected.stderr}`).toBe(status);
  const actual=await candidate(ffmpeg,args,'wav');
  // aevalsrc failures keep Native's status; audio chain (-af) failures exit non-zero, as every audio filter here reports them.
  if(args[0]==='-i')expect(actual.result.exitCode,`${args.join(' ')}: ${JSON.stringify(actual.result.diagnostics)}`).not.toBe(0);
  else expect(actual.result.exitCode,`${args.join(' ')}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status===0?1:status);
  expect(actual.exists,args.join(' ')).toBe(false);count++;
 }
 expect(count).toBe(cases.length);
},300000);
it('reproduces sin/cos/tan up to the libsystem_m large-argument threshold and stops explicitly past it, where Native continues',async()=>{
 const ffmpeg=await frontend();
 // Up to 524288.617 (the Payne-Hanek threshold) the ported Cody-Waite reduction is byte-exact.
 await compare(ffmpeg,['-filter_complex','aevalsrc=sin(524200+n*0.0011)|cos(-524200-n*0.0011)|tan(524200+n*0.0011):d=1:s=8000','-c:a','pcm_f64le'],'wav');
 // Past it the large-argument reduction is not reproduced: Native writes the whole output, the port fails with an explicit error
 // when the first such sample is evaluated (documented known limit) and commits no output file.
 for(const graph of ['aevalsrc=sin(524200+n*0.01):d=2:s=8000','aevalsrc=0|cos(t*2e6):d=0.5:s=8000']){
  const expected=reference(['-filter_complex',graph,'-c:a','pcm_s16le'],'wav');expect(expected.status,`${graph}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(ffmpeg,['-filter_complex',graph,'-c:a','pcm_s16le'],'wav');
  expect(actual.result.exitCode,graph).toBe(1);expect(JSON.stringify(actual.result.diagnostics),graph).toMatch(/beyond the reproduced libsystem_m range/);
  expect(actual.exists,graph).toBe(false);
 }
},120000);
