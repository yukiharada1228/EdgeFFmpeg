import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend,FFprobe} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Module} from '../helpers/h264-corpus.js';
import {acceptedMatroskaCases,refusedMatroskaCases} from '../helpers/matroska-handmade.js';

// Matroska input against the pinned Native reference, run at test time: -c copy framecrc/framemd5 listings, decoded
// PCM/FLAC/rawvideo/H.264 outputs and ffprobe fields, over the committed reference files, inputs the reference muxes
// here (every PCM codec, the 24 frozen H.264 MP4 inputs, rawvideo formats, several tracks) and hand-built layouts
// (lacing, BlockGroups, header stripping, unknown sizes, Tags and SeekHead), on the backend API, the Node CLI
// launchers and the timed backend; plus inputs Native accepts that Edge refuses before any output.
const native=resolve('.build/reference/ffmpeg'),nativeProbe=resolve('.build/reference/ffprobe');
let root='';
const flac=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm')),h264=new WebAssembly.Module(loadH264Module());
const budget={maxResidentBytes:256*1024*1024,maxBufferBytes:4*1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
const backend=()=>createMediaBackend({flac:{module:flac},h264:{module:h264,maxMemoryBytes:67108864,maxPacketBytes:4194304,maxFrameBytes:16777216,maxDisplayBytes:67108864,maxNalUnits:16384}});
let counter=0;
beforeAll(()=>{
  pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-matroska-demux-'));
  for(const name of readdirSync('tests/fixtures/matroska').filter(n=>n.endsWith('.mkv')))copyFileSync(join('tests/fixtures/matroska',name),join(root,name));
  for(const c of acceptedMatroskaCases())writeFileSync(join(root,`hand-${c.name}.mkv`),c.data);
  for(const c of refusedMatroskaCases())writeFileSync(join(root,`refused-${c.name}.mkv`),c.data);
  const corpus=JSON.parse(readFileSync('compat/behavior-specs/h264/mp4.json','utf8')) as {inputs:{id:string;data:string}[]};
  for(const input of corpus.inputs){writeFileSync(join(root,`${input.id}.mp4`),Buffer.from(input.data,'base64'));make(['-i',`${input.id}.mp4`,'-c','copy','-bitexact'],`corpus-${input.id}.mkv`);}
  // Inputs the reference muxes here: every PCM codec Native reads back, several rates/layouts and timestamp offsets.
  const sine=(rate:number,seconds:number)=>['-f','lavfi','-i',`sine=frequency=441:sample_rate=${rate}:duration=${seconds}`];
  for(const codec of ['pcm_s16le','pcm_s24le','pcm_s32le','pcm_f32le','pcm_f64le','pcm_u8','pcm_s16be','pcm_s24be','pcm_s32be'])make([...sine(44100,0.7),'-ac','2','-c:a',codec,'-bitexact'],`gen-${codec}.mkv`);
  make([...sine(48000,6.5),'-ac','1','-c:a','pcm_s16le','-bitexact'],'gen-long-clusters.mkv');
  make([...sine(22050,0.5),'-ac','4','-c:a','flac','-bitexact'],'gen-flac-quad.mkv');
  make(['-itsoffset','2.25','-i','moving-main-cavlc-temporal-normal.mp4','-c','copy','-bitexact'],'gen-h264-offset.mkv');
  make(['-itsscale','1.001','-i','moving-high-cavlc-spatial-normal.mp4','-c','copy','-bitexact'],'gen-h264-ntsc.mkv');
  make(['-i','hd-main-cavlc-spatial-none.mp4','-c','copy','-bitexact'],'gen-h264-hd.mkv');
  for(const format of ['yuv420p','yuv422p','gray','nv12','nv21','rgba'])make(['-f','lavfi','-i','testsrc=size=40x24:rate=30000/1001','-t','0.3','-pix_fmt',format,'-c:v','rawvideo','-bitexact'],`gen-raw-${format}.mkv`);
  make(['-i','cabac-1.mp4',...sine(8000,0.24),...sine(44100,0.24),'-map','0','-map','1','-map','2','-c:v','copy','-c:a:0','pcm_s16le','-c:a:1','flac','-bitexact'],'gen-three.mkv');
});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
function make(args:readonly string[],name:string){const result=spawnSync(native,['-hide_banner','-v','error','-y',...args,name],{cwd:root,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);return name;}
function nativeRun(args:readonly string[],output:string){if(existsSync(join(root,output)))rmSync(join(root,output));return spawnSync(native,['-hide_banner','-v','error',...args,'-y',output],{cwd:root,encoding:'utf8',maxBuffer:1<<28});}
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024});return new FFmpeg({filesystem,backend:backend(),budget}).exec(args);}
/** Runs Native (relative paths, cwd root) and Edge (absolute VFS paths) on the same arguments; outputs must be byte-identical. */
async function compare(pre:readonly string[],input:string,post:readonly string[],failures:string[]):Promise<void>{
  const name=`out-${counter++}`;
  const result=nativeRun([...pre,'-i',input,...post],`${name}.native`);
  if(result.status!==0)throw new Error(`Native failed: ${[...pre,'-i',input,...post].join(' ')}\n${result.stderr}`);
  const run=await edge([...pre,'-i','/'+input,...post,`/${name}.edge`]);
  const label=[...pre,'-i',input,...post].join(' ');
  if(run.exitCode!==0){failures.push(`${label}: ${JSON.stringify(run.diagnostics.at(-1))}`);return;}
  if(!readFileSync(join(root,`${name}.edge`)).equals(readFileSync(join(root,`${name}.native`))))failures.push(`${label}: output differs`);
}
const mkvs=(prefix:string)=>readdirSync(root).filter(n=>n.endsWith('.mkv')&&n.startsWith(prefix)).sort();

it('copies every scoped stream to framecrc and framemd5 like Native, for reference-muxed, frozen H.264 and hand-built inputs',async()=>{
  const failures:string[]=[];let cases=0;
  for(const input of [...mkvs('gen-'),...mkvs('corpus-'),...mkvs('hand-'),...readdirSync('tests/fixtures/matroska').filter(n=>n.endsWith('.mkv'))])
    for(const format of ['framecrc','framemd5']){await compare([],input,['-map','0','-c','copy','-f',format],failures);cases++;}
  // Default stream selection, maps, -an/-vn, frame limits, -bitexact and per-type codec options.
  const variants:[string,string[]][]=[
    ['gen-three.mkv',['-c','copy','-f','framecrc']],['gen-three.mkv',['-map','0:a','-c','copy','-f','framecrc']],['gen-three.mkv',['-map','0:2','-map','0:0','-c','copy','-f','framemd5']],
    ['gen-three.mkv',['-vn','-c','copy','-f','framecrc']],['gen-three.mkv',['-map','0:a:1','-c:a','copy','-f','framecrc']],['gen-three.mkv',['-map','0:v','-frames:v','4','-c','copy','-f','framecrc']],
    ['hand-two-audio.mkv',['-c','copy','-f','framecrc']],['hand-track-order.mkv',['-c','copy','-f','framecrc']],['h264-reorder2.mkv',['-c','copy','-bitexact','-f','framecrc']],
    ['gen-pcm_s24le.mkv',['-c:a','copy','-frames:a','5','-f','framemd5']],['h264-flac-pcm.mkv',['-map','0:1','-acodec','copy','-f','framecrc']],
  ];
  for(const [input,args] of variants){await compare([],input,args,failures);cases++;}
  expect(failures).toEqual([]);
  expect(cases).toBe(2*(21+26+18+14)+11);
},600000);

it('decodes PCM, FLAC, rawvideo and H.264 tracks like Native',async()=>{
  const failures:string[]=[];let cases=0;
  const audio=['pcm-s16-stereo-8k.mkv','pcm-s24-mono-22k.mkv','pcm-f32-3ch-16k.mkv','pcm-offset-8k.mkv','pcm-lavf-8k.mkv','flac-mono-44k.mkv','flac-51-48k.mkv','h264-reorder1-pcm.mkv','h264-flac-pcm.mkv',...mkvs('gen-pcm'),'gen-flac-quad.mkv','gen-three.mkv',...mkvs('hand-').filter(n=>!n.includes('rawvideo')&&!n.includes('tags'))];
  for(const input of audio){
    for(const args of [['-vn','-bitexact','-f','wav'],['-vn','-f','s16le'],['-vn','-c:a','pcm_s24le','-bitexact','-f','wav'],['-vn','-bitexact','-c:a','pcm_s16be','-f','au']]){await compare(['-cpuflags','0'],input,args,failures);cases++;}
  }
  // Sample format conversion, remixing and resampling through the PCM path; stream selection by map.
  for(const [input,args] of [['pcm-s16-stereo-8k.mkv',['-ac','1','-bitexact','-f','wav']],['pcm-s24-mono-22k.mkv',['-ar','8000','-bitexact','-f','wav']],['pcm-s16-stereo-8k.mkv',['-c:a','pcm_f32le','-bitexact','-f','wav']],
    ['flac-mono-44k.mkv',['-ar','22050','-bitexact','-f','wav']],['gen-three.mkv',['-map','0:2','-bitexact','-f','wav']],['hand-two-audio.mkv',['-map','0:0','-bitexact','-f','wav']],['pcm-tagged-8k.mkv',['-f','s16le']],
    // Outputs whose bytes do not depend on the packet boundaries the Matroska blocks set.
    ['pcm-s16-stereo-8k.mkv',['-f','md5']],['pcm-s24-mono-22k.mkv',['-f','crc']],['pcm-f32-3ch-16k.mkv',['-bitexact','-f','w64']],['pcm-s16-stereo-8k.mkv',['-bitexact','-f','sox']],['pcm-offset-8k.mkv',['-bitexact','-f','ircam']]] as const){await compare(['-cpuflags','0'],input,[...args],failures);cases++;}
  // rawvideo: copy-identical decode, conversion, yuv4mpegpipe and framecrc with the stream sample aspect ratio.
  for(const input of [...mkvs('gen-raw-'),'rawvideo-nv12-ntsc.mkv','rawvideo-gray.mkv','hand-rawvideo-sar.mkv','hand-rawvideo-dar.mkv'])
    for(const args of [['-f','rawvideo'],['-f','framecrc'],['-bitexact','-f','framecrc']]){await compare([],input,args,failures);cases++;}
  for(const [input,args] of [['gen-raw-yuv420p.mkv',['-f','yuv4mpegpipe']],['gen-raw-yuv422p.mkv',['-f','yuv4mpegpipe']],['gen-raw-nv12.mkv',['-pix_fmt','yuv420p','-f','rawvideo']],['gen-raw-yuv422p.mkv',['-pix_fmt','yuv420p','-f','framecrc']],['gen-raw-nv21.mkv',['-frames:v','3','-f','rawvideo']]] as const){await compare([],input,[...args],failures);cases++;}
  // H.264 with passthrough timing.
  for(const input of [...mkvs('corpus-'),'h264-reorder2.mkv','h264-reorder1-pcm.mkv','h264-noreorder-offset.mkv','h264-flac-pcm.mkv','gen-h264-offset.mkv','gen-h264-ntsc.mkv','gen-h264-hd.mkv','gen-three.mkv'])
    for(const args of [['-an','-fps_mode','passthrough','-f','rawvideo'],['-an','-fps_mode','passthrough','-bitexact','-f','framecrc']]){await compare([],input,args,failures);cases++;}
  await compare([],'h264-reorder2.mkv',['-fps_mode','passthrough','-frames:v','5','-f','framecrc'],failures);cases++;
  expect(failures).toEqual([]);
  expect(cases).toBe(4*(9+9+2+13)+12+3*10+5+2*34+1);
},900000);

it('matches Native ffprobe -show_streams/-show_format for Matroska audio files and refuses video files',async()=>{
  const failures:string[]=[];let cases=0;
  const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536}),probe=new FFprobe({filesystem});
  const inputs=[...mkvs('gen-pcm'),'gen-flac-quad.mkv','gen-long-clusters.mkv',...readdirSync(root).filter(n=>/^(pcm|flac)-.*\.mkv$/.test(n)),...mkvs('hand-').filter(n=>!n.includes('rawvideo'))];
  for(const input of inputs)for(const args of [['-show_streams','-show_format'],['-show_format','-of','json'],['-show_streams','-select_streams','a:0']]){
    const expected=spawnSync(nativeProbe,['-v','error',...args,input],{cwd:root,encoding:'utf8'}),actual=await probe.exec(['-v','error',...args,input]);cases++;
    if(expected.status!==0||actual.exitCode!==0||new TextDecoder().decode(actual.stdout)!==expected.stdout)failures.push(`${args.join(' ')} ${input}: ${actual.exitCode} ${actual.stderr}`);
  }
  const forced=spawnSync(nativeProbe,['-v','error','-f','matroska','-show_format','pcm-s16-stereo-8k.mkv'],{cwd:root,encoding:'utf8'}),ported=await probe.exec(['-v','error','-f','matroska','-show_format','pcm-s16-stereo-8k.mkv']);
  expect(new TextDecoder().decode(ported.stdout)).toBe(forced.stdout);
  expect(failures).toEqual([]);expect(cases).toBe(3*(9+2+8+15));
  for(const input of ['h264-reorder2.mkv','rawvideo-gray.mkv']){const refused=await probe.exec(['-v','error','-show_streams',input]);expect(refused.exitCode).toBe(1);expect(refused.error?.code).toBe('unsupported-command');expect(refused.stderr).toMatch(/video streams are not supported by the ffprobe port/);}
},300000);

it('refuses inputs Native accepts when the port does not reproduce them, before any output exists',async()=>{
  for(const c of refusedMatroskaCases()){
    const input=`refused-${c.name}.mkv`;
    // Native reads every one of them (zlib passes compressed bytes through; VP9 only warns).
    const reference=nativeRun(['-i',input,'-map','0','-c','copy','-f','framecrc'],`${input}.native.crc`);
    expect(reference.status,c.name).toBe(0);
    const result=await edge(['-i','/'+input,'-map','0','-c','copy','-f','framecrc',`/${input}.edge.crc`]);
    expect(result.exitCode,c.name).not.toBe(0);expect(result.diagnostics.at(-1)?.message,c.name).toMatch(c.message);expect(existsSync(join(root,`${input}.edge.crc`)),c.name).toBe(false);
  }
  // Native output exists for these commands; Edge refuses with named reasons.
  const commands:[string,string[],RegExp][]=[
    ['pcm-tagged-8k.mkv',['-bitexact','-f','wav'],/Input metadata for the WAV muxer/],
    ['hand-lace-xiph-nodur.mkv',['-c:a','pcm_f32le','-bitexact','-f','wav'],/fact chunk/],
    ['pcm-f32-3ch-16k.mkv',['-c:a','pcm_s16be','-bitexact','-f','aiff'],/AIFF output of Matroska audio with more than two channels/],
    ['hand-rawvideo-blockgroup.mkv',['-f','rawvideo'],/constant DefaultDuration clock/],
    ['rawvideo-gray.mkv',['-pix_fmt','yuv420p','-f','rawvideo'],/Colour element/],
    ['h264-reorder2.mkv',['-an','-f','rawvideo'],/passthrough frame timing/],
    ['gen-three.mkv',['-map','0','-frames:v','2','-c','copy','-f','framecrc'],/-frames with more than one copied Matroska stream/],
    ['pcm-s16-stereo-8k.mkv',['-ss','0.1','-f','wav'],/-ss on decoded Matroska input/],
    // Native's PCM decoder emits one frame per Matroska block; these muxers/encoders keep that packetization.
    ...['pcm-s16-stereo-8k.mkv','pcm-s24-mono-22k.mkv','pcm-offset-8k.mkv','pcm-lavf-8k.mkv'].flatMap((input):[string,string[],RegExp][]=>[
      [input,['-c:a','pcm_s16le','-bitexact','-f','matroska'],/Decoded Matroska audio to Matroska output is not implemented/],
      [input,['-bitexact','-f','flac'],/Decoded Matroska audio to FLAC output is not implemented/],
      [input,['-c:a','pcm_s16le','-bitexact','-f','avi'],/Decoded Matroska audio to AVI output is not implemented/],
    ]),
    ['pcm-s24-mono-22k.mkv',['-c:a','pcm_s24le','-bitexact','-f','matroska'],/Decoded Matroska audio to Matroska output is not implemented/],
    ['flac-mono-44k.mkv',['-c:a','pcm_s16le','-bitexact','-f','matroska'],/Decoded Matroska audio to Matroska output is not implemented/],
    ['h264-reorder1-pcm.mkv',['-vn','-c:a','pcm_s16le','-bitexact','-f','matroska'],/Decoded Matroska audio to Matroska output is not implemented/],
  ];
  for(const [input,args,message] of commands){
    const name=`refusal-${counter++}`;
    expect(nativeRun(['-cpuflags','0','-i',input,...args],`${name}.native`).status,args.join(' ')).toBe(0);
    const result=await edge(['-cpuflags','0','-i','/'+input,...args,`/${name}.edge`]);
    expect(result.exitCode,args.join(' ')).not.toBe(0);expect(result.diagnostics.at(-1)?.message,args.join(' ')).toMatch(message);expect(existsSync(join(root,`${name}.edge`))).toBe(false);
  }
  // Output by extension takes the same refusal (no -f).
  for(const [output,codec,message] of [['ext.mkv',['-c:a','pcm_s16le'],/to Matroska output/],['ext.flac',[],/to FLAC output/],['ext.avi',['-c:a','pcm_s16le'],/to AVI output/]] as const){
    if(existsSync(join(root,output)))rmSync(join(root,output));
    expect(spawnSync(native,['-hide_banner','-v','error','-y','-i','pcm-s16-stereo-8k.mkv',...codec,'-bitexact',output],{cwd:root}).status,output).toBe(0);
    rmSync(join(root,output));
    const result=await edge(['-i','/pcm-s16-stereo-8k.mkv',...codec,'-bitexact',`/${output}`]);
    expect(result.exitCode,output).not.toBe(0);expect(result.diagnostics.at(-1)?.message,output).toMatch(message);expect(existsSync(join(root,output))).toBe(false);
  }
  // The null and AVI muxers have a default audio codec: audio-only input selects its audio stream, as Native does.
  for(const input of ['pcm-s16-stereo-8k.mkv','pcm-s24-mono-22k.mkv','pcm-f32-3ch-16k.mkv','pcm-offset-8k.mkv','pcm-lavf-8k.mkv','gen-pcm_s16le.mkv','gen-pcm_f64le.mkv'])
    for(const args of [['-f','null'],['-bitexact','-f','null']]){
      expect(nativeRun(['-cpuflags','0','-i',input,...args],'null.native').status,`${input} ${args.join(' ')}`).toBe(0);
      const result=await edge(['-cpuflags','0','-i','/'+input,...args,'/null.edge']);
      expect([result.exitCode,result.diagnostics],`${input} ${args.join(' ')}`).toEqual([0,[]]);
    }
  const video=await edge(['-i','/h264-reorder1-pcm.mkv','-vn','-f','null','/null.edge']);
  expect(nativeRun(['-i','h264-reorder1-pcm.mkv','-vn','-f','null'],'null.native').status).toBe(0);
  expect(video.exitCode).toBe(0);
  // -f avi without -c:a: Native writes its default codec; the stream is selected and the AVI route refused by name.
  expect(nativeRun(['-i','pcm-s16-stereo-8k.mkv','-bitexact','-f','avi'],'avi.native').status).toBe(0);
  const avi=await edge(['-i','/pcm-s16-stereo-8k.mkv','-bitexact','-f','avi','/avi.edge']);
  expect(avi.exitCode).toBe(1);expect(avi.diagnostics.at(-1)?.message).toMatch(/to AVI output is not implemented/);expect(existsSync(join(root,'avi.edge'))).toBe(false);
  // No stream for the output: Native's exit status 234 and message.
  const empty=await edge(['-i','/pcm-s16-stereo-8k.mkv','-f','rawvideo','/empty.raw']);
  expect([empty.exitCode,empty.diagnostics.at(-1)?.message]).toEqual([234,'Output file does not contain any stream']);
  expect(nativeRun(['-i','pcm-s16-stereo-8k.mkv','-f','rawvideo'],'empty.native').status).toBe(234);
},300000);

it('runs through the Node CLI launchers and refuses Matroska input on the timed backend',async()=>{
  const launcher=(args:readonly string[],wasm:readonly string[]=[])=>spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,...wasm,'--',...args],{encoding:'utf8',timeout:180000});
  const commands:[string[],string[],string[]][]=[
    [['-i','h264-reorder1-pcm.mkv'],['-map','0','-c','copy','-f','framecrc'],[]],
    [['-cpuflags','0','-i','pcm-s24-mono-22k.mkv'],['-bitexact','-f','wav'],[]],
    [['-i','flac-51-48k.mkv'],['-bitexact','-f','wav'],['--flac-wasm','.build/codecs/flac/edge-flac.wasm']],
    [['-i','rawvideo-nv12-ntsc.mkv'],['-f','framecrc'],[]],
    [['-i','h264-reorder2.mkv'],['-fps_mode','passthrough','-f','rawvideo'],['--h264-wasm','.build/codecs/openh264/openh264.wasm']],
  ];
  for(const [pre,post,wasm] of commands){
    const name=`cli-${counter++}`;
    expect(nativeRun([...pre,...post],`${name}.native`).status).toBe(0);
    const run=launcher([...pre.map(arg=>arg.endsWith('.mkv')?'/'+arg:arg),...post,`/${name}.edge`],wasm);
    expect(run.status,run.stderr+run.stdout).toBe(0);
    expect(readFileSync(join(root,`${name}.edge`)).equals(readFileSync(join(root,`${name}.native`))),post.join(' ')).toBe(true);
  }
  const refused=launcher(['-i','/refused-zlib.mkv','-c','copy','-f','framecrc','/cli-refused.crc']);
  expect(refused.status).not.toBe(0);expect(refused.stdout+refused.stderr).toMatch(/zlib ContentCompression/);expect(existsSync(join(root,'cli-refused.crc'))).toBe(false);
  const probed=spawnSync(process.execPath,['tools/cli/ffprobe.mjs','--root',root,'--','-v','error','-show_streams','-show_format','flac-mono-44k.mkv'],{encoding:'utf8'});
  expect(probed.stdout).toBe(spawnSync(nativeProbe,['-v','error','-show_streams','-show_format','flac-mono-44k.mkv'],{cwd:root,encoding:'utf8'}).stdout);
  const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
  const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
  const result=await timed.exec(['-i','/rawvideo-gray.mkv','-f','rawvideo','/timed.raw']);
  expect(result.exitCode).not.toBe(0);expect(existsSync(join(root,'timed.raw'))).toBe(false);
},600000);
