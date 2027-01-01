import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg'),module=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
const raw=(size:string,pixelFormat='yuv420p',rate='25')=>['-f','rawvideo','-s',size,'-pix_fmt',pixelFormat,'-framerate',rate];
/** Sources rendered by the reference: rawvideo clips (rates, sizes, formats) and WAV/FLAC clips (lengths, formats, layouts). */
const fixtures:readonly (readonly [string,readonly string[]])[]=[
 ['v1.yuv',['-f','lavfi','-i','testsrc=s=16x12:r=25:d=0.2','-f','rawvideo','-pix_fmt','yuv420p']],
 ['v2.yuv',['-f','lavfi','-i','testsrc2=s=16x12:r=25:d=0.52','-f','rawvideo','-pix_fmt','yuv420p']],
 ['v3.yuv',['-f','lavfi','-i','rgbtestsrc=s=16x12:r=25:d=0.04','-f','rawvideo','-pix_fmt','yuv420p']],
 ['v4.yuv',['-f','lavfi','-i','testsrc=s=32x24:r=25:d=0.2','-f','rawvideo','-pix_fmt','yuv420p']],
 ['r30.yuv',['-f','lavfi','-i','testsrc2=s=16x12:r=30:d=0.3','-f','rawvideo','-pix_fmt','yuv420p']],
 ['g1.gray',['-f','lavfi','-i','testsrc=s=18x10:r=25:d=0.16','-f','rawvideo','-pix_fmt','gray']],
 ['g2.gray',['-f','lavfi','-i','testsrc2=s=18x10:r=25:d=0.28','-f','rawvideo','-pix_fmt','gray']],
 ['c1.rgb',['-f','lavfi','-i','testsrc=s=16x12:r=25:d=0.12','-f','rawvideo','-pix_fmt','rgb24']],
 ['c2.rgb',['-f','lavfi','-i','testsrc2=s=16x12:r=25:d=0.2','-f','rawvideo','-pix_fmt','rgb24']],
 ['a1.wav',['-f','lavfi','-i','sine=f=440:r=8000:d=0.3']],
 ['a2.wav',['-f','lavfi','-i','sine=f=660:r=8000:d=0.05']],
 ['a3.wav',['-f','lavfi','-i','sine=f=220:r=8000:d=0.61:samples_per_frame=333']],
 ['s1.wav',['-f','lavfi','-i','sine=f=300:r=44100:d=0.25','-ac','2']],
 ['s2.wav',['-f','lavfi','-i','anoisesrc=r=44100:d=0.9:seed=5','-ac','2','-c:a','pcm_s16le']],
 ['f1.wav',['-f','lavfi','-i','anoisesrc=r=48000:d=0.4:seed=7','-c:a','pcm_f32le']],
 ['f2.wav',['-f','lavfi','-i','anoisesrc=r=48000:d=0.1:seed=3','-c:a','pcm_f32le']],
 ['u1.wav',['-f','lavfi','-i','anoisesrc=r=8000:d=0.15:seed=9','-c:a','pcm_u8']],
 ['u2.wav',['-f','lavfi','-i','anoisesrc=r=8000:d=0.45:seed=1','-c:a','pcm_u8']],
 ['r48.wav',['-f','lavfi','-i','sine=f=440:r=48000:d=0.2']],
];
async function harness(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix));
 for(const [name,args]of fixtures)execFileSync(native,['-v','error','-y',...args,join(root,name)]);
 execFileSync(native,['-v','error','-y','-i',join(root,'s1.wav'),join(root,'s1.flac')]);
 execFileSync(native,['-v','error','-y','-i',join(root,'s2.wav'),'-compression_level','0',join(root,'s2.flac')]);
 execFileSync(native,['-v','error','-y','-i',join(root,'a2.wav'),'-f','s16le',join(root,'a2.raw')]);
 // rawvideo whose size is not a whole number of 16x12 yuv420p frames (288 bytes): 5 frames and 60 bytes, 1 frame and 100 bytes.
 writeFileSync(join(root,'t5.yuv'),readFileSync(join(root,'v2.yuv')).subarray(0,1500));
 writeFileSync(join(root,'t1.yuv'),readFileSync(join(root,'v1.yuv')).subarray(0,388));
 // MPEG audio Layer III inputs (reviewed fixtures; the reference has no MP3 encoder): LAME-tagged (start padding skipped) and untagged.
 for(const name of ['s44-joint-cbr128','s44-joint-vbr2','s44-joint-cbr128-notag','s44-mixed-vbr0','s44-tags-cbr96'])copyFileSync(resolve('tests/fixtures/mp3',`${name}.mp3`),join(root,`${name}.mp3`));
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
 const frontend=new FFmpeg({filesystem,backend:createMediaBackend({flac:{module}}),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
 let index=0;
 const argv=(inputs:readonly (string|readonly string[])[],at:(name:string)=>string)=>inputs.flatMap(input=>typeof input==='string'?['-i',at(input)]:[...input.slice(0,-1),'-i',at(input.at(-1)!)]);
 /** The same command through Native (pinned single-threaded filtering) and Edge, every output byte-compared. */
 const compare=async(inputs:readonly (string|readonly string[])[],graph:string,outputs:readonly (readonly [readonly string[],string])[],globals:readonly string[]=[])=>{
  const id=index++;
  execFileSync(native,['-v','error','-y','-filter_complex_threads','1',...globals,...argv(inputs,name=>join(root,name)),'-filter_complex',graph,...outputs.flatMap(([args,ext],output)=>[...args,join(root,`native-${id}-${output}.${ext}`)])]);
  const result=await frontend.exec(['-y','-filter_complex_threads','1',...globals,...argv(inputs,name=>'/'+name),'-filter_complex',graph,...outputs.flatMap(([args,ext],output)=>[...args,`/edge-${id}-${output}.${ext}`])]);
  const label=JSON.stringify({inputs,graph,outputs});
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  for(let output=0;output<outputs.length;output++)expect(readFileSync(join(root,`edge-${id}-${output}.${outputs[output]![1]}`)).equals(readFileSync(join(root,`native-${id}-${output}.${outputs[output]![1]}`))),`${label} output ${output}`).toBe(true);
  return outputs.length;
 };
 /** Native's exit status (when Native also fails) and Edge's refusal before any output file exists. */
 const refuse=async(inputs:readonly (string|readonly string[])[],graph:string,outputs:readonly (readonly [readonly string[],string])[],expected:{readonly native:number|'ok'|'skip';readonly edge:number;readonly message:RegExp})=>{
  const id=index++;
  if(expected.native!=='skip'){const run=spawnSync(native,['-v','error','-y',...argv(inputs,name=>join(root,name)),'-filter_complex',graph,...outputs.flatMap(([args,ext],output)=>[...args,join(root,`native-${id}-${output}.${ext}`)])]);
  expect(expected.native==='ok'?run.status===0:run.status===expected.native,`${graph} native status ${run.status} ${run.stderr}`).toBe(true);}
  const result=await frontend.exec(['-y',...argv(inputs,name=>'/'+name),'-filter_complex',graph,...outputs.flatMap(([args,ext],output)=>[...args,`/edge-${id}-${output}.${ext}`])]);
  expect(result.exitCode,`${graph} ${JSON.stringify(result.diagnostics)}`).toBe(expected.edge);
  expect(result.diagnostics.map(diagnostic=>diagnostic.message).join('\n')).toMatch(expected.message);
  for(let output=0;output<outputs.length;output++)expect(existsSync(join(root,`edge-${id}-${output}.${outputs[output]![1]}`))).toBe(false);
  return 1;
 };
 return {root,compare,refuse};
}
const crc=['-f','framecrc'] as const,md5=['-f','framemd5'] as const,mkv=['-c:v','rawvideo','-c:a','pcm_s16le','-bitexact'] as const;
const maps=(...labels:string[])=>labels.flatMap(label=>['-map',`[${label}]`]);
it('matches native concat of rawvideo and PCM segments with silence padding across framecrc, framemd5 and Matroska',async()=>{
 const {root,compare}=await harness('edgeffmpeg-concat-av-');
 let compared=0;
 try{
  const v1=[...raw('16x12'),'v1.yuv'],v2=[...raw('16x12'),'v2.yuv'],v3=[...raw('16x12'),'v3.yuv'];
  // Audio longer than video (segment end from the audio), shorter (send_silence pads the segment end of the video), equal-ish, one-frame video.
  for(const [inputs,graph]of [
   [[v1,'a1.wav',v2,'a2.wav'],'[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]'],
   [[v1,'a2.wav',v2,'a1.wav'],'[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]'],
   [[v2,'a3.wav',v1,'a2.wav'],'[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]'],
   [[v3,'a2.wav',v1,'a1.wav',v2,'a3.wav'],'[0][1][2][3][4][5]concat=n=3:v=1:a=1[v][a]'],
   [[v1,'a2.wav',v3,'a2.wav',v1,'a1.wav'],'[0:v:0][1:a:0][2:0][3:0][4:v][5:a]concat=3:1:1[v][a]'],
  ] as const){
   compared+=await compare(inputs,graph,[[[...maps('v','a'),...crc],'crc']]);
   compared+=await compare(inputs,graph,[[[...maps('v','a'),...md5],'md5']]);
   compared+=await compare(inputs,graph,[[[...maps('v','a'),...mkv],'mkv']]);
  }
  // Unlabeled pads bind the first unused stream of each type, unlabeled outputs go to the first file (video then audio).
  compared+=await compare([v1,'a2.wav',v2,'a1.wav'],'concat=v=1:a=1',[[crc,'crc']]);
  compared+=await compare([v1,v2,'a2.wav','a1.wav'],'concat=a=1',[[md5,'md5']]);
  // Partly labeled graphs: a labeled binding also marks its stream used, so a later unlabeled pad skips it (ist_find_unused).
  compared+=await compare([v1,'a1.wav',v2,'a2.wav'],'[0][1]concat=v=1:a=1',[[crc,'crc']]);
  compared+=await compare([v2,'a2.wav',v1,'a1.wav'],'[0:v]concat=v=1:a=1',[[crc,'crc']]);
  compared+=await compare([v1,'a1.wav',v2,'a2.wav',v3,'a3.wav'],'[4][5]concat=n=3:v=1:a=1',[[md5,'md5']]);
  compared+=await compare([v1,'a1.wav',v2,'a2.wav'],'[2:v][3:a]concat=v=1:a=1',[[crc,'crc']]);
  // Outputs split across files: video to rawvideo (CFR) and Matroska, audio to WAV.
  compared+=await compare([v1,'a2.wav',v2,'a1.wav'],'[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]',[[[...maps('v'),'-f','rawvideo'],'yuv'],[maps('a'),'wav']]);
  compared+=await compare([v2,'a1.wav',v1,'a3.wav'],'[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]',[[[...maps('v'),'-c:v','rawvideo','-bitexact'],'mkv'],[[...maps('a'),'-c:a','pcm_s16le','-f','framecrc'],'crc']]);
  // Two audio streams and one video per segment, stream order by -map, stereo 44100 Hz with FLAC input.
  compared+=await compare([v1,'s1.wav','s2.wav',v2,'s2.flac','s1.flac'],'[0:v][1:a][2:a][3:v][4:a][5:a]concat=n=2:v=1:a=2[v][x][y]',[[[...maps('y','v','x'),...crc],'crc']]);
  compared+=await compare([v1,'s1.wav','s2.wav',v2,'s2.flac','s1.flac'],'[0:v][1:a][2:a][3:v][4:a][5:a]concat=n=2:v=1:a=2[v][x][y]',[[[...maps('x','v','y'),...mkv],'mkv']]);
  // gray video with unsigned 8-bit audio (av_samples_set_silence writes 0x80) and float audio.
  compared+=await compare([[...raw('18x10','gray'),'g1.gray'],'u2.wav',[...raw('18x10','gray'),'g2.gray'],'u1.wav'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-c:a','pcm_u8',...crc],'crc']]);
  compared+=await compare([[...raw('18x10','gray'),'g2.gray'],'u1.wav',[...raw('18x10','gray'),'g1.gray'],'u2.wav'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-c:a','pcm_u8',...md5],'md5']]);
  compared+=await compare([v3,'f1.wav',v1,'f2.wav'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-c:a','pcm_f32le',...md5],'md5']]);
  compared+=await compare([v1,'f2.wav',v3,'f1.wav'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-c:v','rawvideo','-c:a','pcm_f32le','-bitexact'],'mkv']]);
  // Different segment frame rates: VFR output (1/0 link rate, AV_TIME_BASE_Q encoder clock).
  compared+=await compare([v1,'a1.wav',[...raw('16x12','yuv420p','30'),'r30.yuv'],'a2.wav'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),...crc],'crc']]);
  compared+=await compare([[...raw('16x12','yuv420p','30'),'r30.yuv'],'a2.wav',v1,'a3.wav'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),...mkv],'mkv']]);
  // MP3-decoded audio (mp3float, fltp): the encoder format comes through the auto-inserted format converter.
  compared+=await compare([v2,'s44-joint-cbr128-notag.mp3',v1,'s44-joint-vbr2.mp3'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-c:a','pcm_f32le',...md5],'md5']]);
  compared+=await compare([v1,'s44-joint-cbr128.mp3',v3,'s44-mixed-vbr0.mp3'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-c:a','pcm_f32le',...crc],'crc']]);
  compared+=await compare([v1,'s44-joint-cbr128-notag.mp3',v2,'s44-joint-cbr128-notag.mp3'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-c:v','rawvideo','-c:a','pcm_s16le','-bitexact'],'mkv']],['-cpuflags','0']);
  expect(compared).toBe(5*3+2+2+4+2+2+2+2+2+3);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native video-only and audio-only concat, including CFR rawvideo output and raw PCM input',async()=>{
 const {root,compare}=await harness('edgeffmpeg-concat-one-');
 let compared=0;
 try{
  const v1=[...raw('16x12'),'v1.yuv'],v2=[...raw('16x12'),'v2.yuv'],v3=[...raw('16x12'),'v3.yuv'],r30=[...raw('16x12','yuv420p','30'),'r30.yuv'];
  for(const inputs of [[v1,v2],[v2,v3],[v3,v1,v2],[v1,r30],[r30,v1,v3]] as const){
   const graph=`concat=n=${inputs.length}`;
   for(const output of [[crc,'crc'],[md5,'md5'],[['-f','rawvideo'],'yuv'],[['-c:v','rawvideo','-bitexact'],'mkv']] as const)compared+=await compare(inputs,graph,[output]);
  }
  compared+=await compare([[...raw('16x12','rgb24'),'c1.rgb'],[...raw('16x12','rgb24'),'c2.rgb']],'[0][1]concat=n=2:v=1[out]',[[[...maps('out'),...crc],'crc']]);
  compared+=await compare([[...raw('18x10','gray'),'g2.gray'],[...raw('18x10','gray'),'g1.gray']],'concat',[[['-c:v','rawvideo','-bitexact'],'mkv']]);
  // Two video streams per segment.
  compared+=await compare([v1,v3,v2,v1],'[0][1][2][3]concat=n=2:v=2[x][y]',[[[...maps('x','y'),...crc],'crc']]);
  for(const [inputs,codec]of [[['a1.wav','a2.wav'],'pcm_s16le'],[['a2.wav','a3.wav','a1.wav'],'pcm_s16le'],[['s1.flac','s2.wav'],'pcm_s16le'],[['f1.wav','f2.wav'],'pcm_f32le'],[['u1.wav','u2.wav'],'pcm_u8']] as const){
   const graph=`concat=n=${inputs.length}:v=0:a=1`;
   for(const output of [[['-c:a',codec,...crc],'crc'],[['-c:a',codec,...md5],'md5'],[['-c:a',codec],'wav']] as const)compared+=await compare(inputs,graph,[output]);
   if(codec!=='pcm_u8')compared+=await compare(inputs,graph,[[['-c:a',codec,'-bitexact'],'mkv']]);
  }
  compared+=await compare([['-f','s16le','-ar','8000','-ac','1','a2.raw'],'a1.wav'],'[0][1]concat=v=0:a=1[a]',[[[...maps('a'),...crc],'crc']]);
  compared+=await compare(['s44-joint-cbr128.mp3','s44-joint-vbr2.mp3','s44-mixed-vbr0.mp3'],'concat=n=3:v=0:a=1',[[['-c:a','pcm_f32le',...crc],'crc']]);
  compared+=await compare(['s44-joint-vbr2.mp3','s44-joint-cbr128-notag.mp3'],'concat=v=0:a=1',[[['-c:a','pcm_s16le'],'wav']],['-cpuflags','0']);
  compared+=await compare(['s44-joint-cbr128-notag.mp3','s44-joint-cbr128-notag.mp3'],'concat=v=0:a=1',[[['-c:a','pcm_f32le','-bitexact'],'mkv']]);
  compared+=await compare(['a1.wav','a2.wav','a3.wav','a2.wav'],'[0][1][2][3]concat=n=2:v=0:a=2[x][y]',[[[...maps('x'),...md5],'md5'],[[...maps('y'),'-f','s16le'],'raw']]);
  // n=2.5 rounds like llrint, n=1+1 is an expression, unsafe=1 with matching segments changes nothing.
  for(const graph of ['concat=n=2.5','concat=n=1+1','concat=unsafe=1','concat=2:1:0:yes','concat=n=max/max+1'])compared+=await compare([v1,v2],graph,[[crc,'crc']]);
  // Partly labeled video-only graphs: [0] then the first stream no binding took (v2, not v1 again).
  for(const [inputs,graph]of [[[v1,v2],'[0]concat'],[[v1,v2],'[1]concat'],[[v1,v2,v3],'[1]concat=n=3'],[[v1,v2,v3],'[0][2]concat=n=3']] as const)compared+=await compare(inputs,graph,[[crc,'crc']]);
  // A short last packet: the rawvideo decoder refuses it and decoding goes on with the whole frames (Native exits 0).
  const t5=[...raw('16x12'),'t5.yuv'],t1=[...raw('16x12'),'t1.yuv'];
  for(const inputs of [[v1,t5],[t5,v1],[t1,v3,t5]] as const)for(const output of [[crc,'crc'],[['-f','rawvideo'],'yuv']] as const)compared+=await compare(inputs,`concat=n=${inputs.length}`,[output]);
  compared+=await compare([t5,'a1.wav',t1,'a2.wav'],'[0][1][2][3]concat=v=1:a=1[v][a]',[[[...maps('v','a'),...crc],'crc']]);
  expect(compared).toBe(20+3+19+3+3+5+4+6+1);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('refuses unsupported concat forms before any output, with Native statuses where Native also fails',async()=>{
 const {root,refuse}=await harness('edgeffmpeg-concat-refuse-');
 let refused=0;
 try{
  const v1=[...raw('16x12'),'v1.yuv'],v2=[...raw('16x12'),'v2.yuv'],v4=[...raw('32x24'),'v4.yuv'];
  const output=[[crc,'crc']] as const;
  // Size (or SAR) mismatch: Native's config_output error; unsafe=1 is refused here instead of feeding mismatched frames.
  refused+=await refuse([v1,v4],'concat',output,{native:234,edge:234,message:/Input link in0:v0 parameters \(size 32x24, SAR 0:1\) do not match the corresponding output link in0:v0 parameters \(16x12, SAR 0:1\)/});
  refused+=await refuse([v4,'a1.wav',v1,'a2.wav'],'concat=v=1:a=1',output,{native:234,edge:234,message:/size 16x12, SAR 0:1\) do not match the corresponding output link in0:v0 parameters \(32x24/});
  refused+=await refuse([v1,v4],'concat=unsafe=1',output,{native:'ok',edge:1,message:/unsafe=1 with mismatched segments is not implemented/});
  // Option errors.
  refused+=await refuse([v1,v2],'concat=n=0',output,{native:222,edge:222,message:/Error applying option 'n' to filter 'concat': Result too large/});
  refused+=await refuse([v1,v2],'concat=v=-1',output,{native:222,edge:222,message:/option 'v'/});
  refused+=await refuse([v1,v2],'concat=x=1',output,{native:8,edge:8,message:/Option not found/});
  refused+=await refuse([v1,v2],'concat=unsafe=2',output,{native:234,edge:234,message:/option 'unsafe'/});
  refused+=await refuse([v1,v2],'concat=n=foo',output,{native:234,edge:234,message:/Invalid argument/});
  refused+=await refuse([v1,v2],'concat=2:1:0:1:5',output,{native:234,edge:234,message:/No option name near '5'/});
  refused+=await refuse([v1,v2],'concat=v=0:a=0',output,{native:178,edge:178,message:/zero outputs/});
  refused+=await refuse([v1,v2],'concat=enable=1',output,{native:176,edge:176,message:/Timeline/});
  refused+=await refuse([v1,v2],'concat=n=3',output,{native:234,edge:234,message:/Cannot find an unused video input stream/});
  refused+=await refuse([v1,'a1.wav'],'concat',output,{native:234,edge:234,message:/Cannot find an unused video input stream/});
  // Conversions Native would auto-insert, other filters (sendcmd included, so no process_command) and unported options.
  refused+=await refuse([v1,[...raw('16x12','rgb24'),'c1.rgb']],'concat',output,{native:'ok',edge:1,message:/different pixel formats/});
  refused+=await refuse(['a1.wav','r48.wav'],'concat=v=0:a=1',output,{native:'ok',edge:1,message:/different sample formats, rates or channel layouts/});
  refused+=await refuse(['a1.wav','s1.wav'],'concat=v=0:a=1',output,{native:'ok',edge:1,message:/different sample formats, rates or channel layouts/});
  refused+=await refuse(['f1.wav','f2.wav'],'concat=v=0:a=1',output,{native:'ok',edge:1,message:/-cpuflags 0/});
  refused+=await refuse(['s44-joint-cbr128.mp3','s1.wav'],'concat=v=0:a=1',output,{native:'ok',edge:1,message:/different sample formats/});
  refused+=await refuse(['s44-tags-cbr96.mp3','s44-joint-vbr2.mp3'],'concat=v=0:a=1',[[['-c:a','pcm_f32le'],'wav']],{native:'ok',edge:1,message:/ID3 metadata/});
  refused+=await refuse([v1,v2],"sendcmd=c='0 concat next',concat",output,{native:'ok',edge:1,message:/Only a lone concat filter/});
  refused+=await refuse([v1,v2],'concat,negate',output,{native:'ok',edge:1,message:/Only a lone concat filter/});
  refused+=await refuse([v1,v2],'concat=threads=2',output,{native:'ok',edge:1,message:/generic option threads/});
  refused+=await refuse([v1,v2],'concat',[[['-c:v','rawvideo'],'mkv']],{native:'ok',edge:1,message:/-bitexact/});
  refused+=await refuse([v1,'a1.wav',v2,'a2.wav'],'concat=v=1:a=1[v][a]',[[[...maps('v','a'),'-bitexact'],'mkv']],{native:'ok',edge:1,message:/explicit -c:v rawvideo/});
  refused+=await refuse([v1,'a1.wav',v2,'a2.wav'],'concat=v=1:a=1[v][a]',[[[...maps('v'),...crc],'crc']],{native:234,edge:234,message:/Filter 'concat' has output 1 \(a\) unconnected/});
  refused+=await refuse([v1,'a1.wav',v2,'a2.wav'],'concat=v=1:a=1[v]',[[crc,'crc']],{native:234,edge:234,message:/Filter 'concat' has output 0 \(v\) unconnected/});
  refused+=await refuse([v1,'a1.wav',v2,'a2.wav'],'concat=v=1',[[crc,'crc']],{native:'ok',edge:1,message:/Automatic stream selection/});
  // Decoded video inputs other than rawvideo (the pinned reference build has no PNG codec; H.264 named here by extension).
  refused+=await refuse(['v1.yuv','v2.yuv'].map(name=>['-f','png_pipe',name]),'concat',output,{native:'skip',edge:1,message:/Concat inputs other than declared rawvideo/});
  refused+=await refuse(['a1.wav','a2.wav'].map(name=>['-f','h264',name]),'concat',output,{native:'skip',edge:1,message:/Concat inputs other than declared rawvideo/});
  // Past the 10 s max_interleave_delta Native forces output in arrival order: multi-stream outputs that long are refused.
  execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=s=16x12:r=25:d=10.2','-f','rawvideo','-pix_fmt','yuv420p',join(root,'long.yuv')]);
  refused+=await refuse([[...raw('16x12'),'long.yuv'],'a1.wav',v1,'a2.wav'],'concat=v=1:a=1[v][a]',[[[...maps('v','a'),...crc],'crc']],{native:'ok',edge:1,message:/10 s muxer interleaving delay|max_interleave_delta|10 s/});
  refused+=await refuse([v1,v2],'concat',[[['-frames:v','2',...crc],'crc']],{native:'ok',edge:1,message:/Unsupported output option/});
  // Labeled pads bind in pad order, and the unlabeled pad after [0][1] finds no unused video stream (Native also fails).
  refused+=await refuse([v1,v2],'[0][1]concat=n=3',output,{native:234,edge:234,message:/Cannot find an unused video input stream/});
  expect(refused).toBe(32);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
