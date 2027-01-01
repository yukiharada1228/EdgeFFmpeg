import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {randomVtt} from '../helpers/subtitle-fuzz.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';

// The webm muxer (matroskaenc.c MODE_WEBM) against the pinned Native reference, run at test time: whole files byte for
// byte plus the framemd5 Native reads back from both, for the three WebM routes on the backend API and the Node CLI
// launcher: Ogg Opus/Vorbis stream copy (also into the matroska muxer), WebVTT/SRT/ASS subtitles (webvtt copy and the
// webvtt encoder, with the CLI time options), and Matroska/WebM VP8/VP9/Opus stream copy (maps, CodecDelay,
// DiscardPadding, display size, VP9 decoder colour); the cluster_size_limit/cluster_time_limit/live/dash options;
// Native's header failure for codecs outside WebM (same message and status, no Edge output) and refusals before output.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0;
beforeAll(()=>{
  pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-webm-'));
  for(const dir of ['tests/fixtures/ogg','tests/fixtures/subtitles','tests/fixtures/webm'])for(const name of readdirSync(dir).filter(file=>/\.(opus|oga|ogg|vtt|srt|ass|webm)$/.test(file)))copyFileSync(join(dir,name),join(root,name));
});
afterAll(()=>{console.log(`webm differential: ${commands} commands compared`);if(root)rmSync(root,{recursive:true,force:true});});
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin',...args],{cwd:root,encoding:'latin1',timeout:60000,maxBuffer:64*1024*1024});}
function gen(name:string,args:readonly string[]):string{if(!existsSync(join(root,name))){const result=run([...args,'-y',name]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}return name;}
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:1024*1024,maxWriteBytes:1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget}).exec(args);}
const abs=(args:readonly string[])=>args.map((arg,i)=>args[i-1]==='-i'?'/'+arg:arg);
/** Native's framemd5 of a file (its status too: Native cannot read back some of its own WebVTT cluster layouts). */
function framemd5(file:string):string{const result=run(['-i',file,'-map','0','-c','copy','-f','framemd5','-']);return `${result.status}\n${result.stdout}`;}
let serial=0;
/** Native writes n<k>.<ext> and Edge /e<k>.<ext> from the same argv (input names made absolute); identical files. */
async function compare(line:string,extension='webm'):Promise<void>{
  const args=line.trim().split(/\s+/),k=++serial,nativeFile=`n${k}.${extension}`,edgeFile=`e${k}.${extension}`;
  const reference=run([...args,'-y',nativeFile]);
  expect(reference.status,`${line}\n${reference.stderr}`).toBe(0);
  const result=await edge(['-y',...abs(args),'/'+edgeFile]);
  expect(result.exitCode,`${line} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  const expected=readFileSync(join(root,nativeFile)),actual=readFileSync(join(root,edgeFile));
  expect(actual.length,line).toBe(expected.length);
  expect(Buffer.compare(actual,expected),line).toBe(0);
  expect(framemd5(edgeFile),line).toBe(framemd5(nativeFile));
  rmSync(join(root,nativeFile),{force:true});rmSync(join(root,edgeFile),{force:true});
  commands++;
}
/** Native fails with `nativeLine` in stderr and `status`; Edge reports the same lines and status and writes nothing. */
async function failsLikeNative(line:string,status:number,nativeLines:readonly string[],extension='webm'):Promise<void>{
  const args=line.trim().split(/\s+/),k=++serial,nativeFile=`f${k}.${extension}`,edgeFile=`g${k}.${extension}`;
  const reference=run([...args,'-y',nativeFile]);
  expect(reference.status,`${line}\n${reference.stderr}`).toBe(status);
  for(const text of nativeLines)expect(reference.stderr,line).toContain(text);
  const result=await edge(['-y',...abs(args),'/'+edgeFile]);
  expect(result.exitCode,`${line} ${JSON.stringify(result.diagnostics)}`).toBe(status);
  expect(result.diagnostics.slice(-nativeLines.length).map(entry=>entry.message),line).toEqual(nativeLines);
  expect(existsSync(join(root,edgeFile)),line).toBe(false);
  rmSync(join(root,nativeFile),{force:true});
  commands++;
}
async function refused(line:string,pattern:RegExp,extension='webm'):Promise<void>{
  const args=line.trim().split(/\s+/),output=`/r${++serial}.${extension}`;
  const result=await edge(['-y',...abs(args),output]);
  expect(result.exitCode,`${line} ${JSON.stringify(result.diagnostics)}`).toBe(1);
  expect(result.diagnostics.at(-1)?.message,line).toMatch(pattern);
  expect(existsSync(join(root,output.slice(1))),line).toBe(false);
}
/** Native fails (or, with nativeStatus 0, re-encodes with a default encoder) where Edge refuses before any output. */
async function refusedAgainstNative(line:string,nativeStatus:number,nativeText:string,pattern:RegExp,extension='webm'):Promise<void>{
  const args=line.trim().split(/\s+/),nativeFile=`q${++serial}.${extension}`;
  const reference=spawnSync(native,['-hide_banner','-nostdin',...args,'-y',nativeFile],{cwd:root,encoding:'latin1',timeout:60000,maxBuffer:64*1024*1024});
  expect(reference.status,`${line}\n${reference.stderr}`).toBe(nativeStatus);
  expect(reference.stderr,line).toContain(nativeText);
  rmSync(join(root,nativeFile),{force:true});
  await refused(line,pattern,extension);
  commands++;
}
function launcher(line:string,expected:string):void{
  const args=line.trim().split(/\s+/),output=`l${++serial}.webm`;
  const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...abs(args),'/'+output],{encoding:'utf8',timeout:120000});
  expect(result.status,result.stderr+result.stdout).toBe(0);
  expect(Buffer.compare(readFileSync(join(root,output)),readFileSync(join(root,expected))),line).toBe(0);
}
function launcherFails(line:string,status:number,text:string):void{
  const args=line.trim().split(/\s+/),output=`m${++serial}.webm`;
  const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...abs(args),'/'+output],{encoding:'utf8',timeout:120000});
  expect(result.status,result.stdout).toBe(status);expect(result.stdout+result.stderr).toContain(text);
  expect(existsSync(join(root,output)),line).toBe(false);
}

const CODEC_ERROR='Only VP8 or VP9 or AV1 video and Vorbis or Opus audio and WebVTT subtitles are supported for WebM.';
const HEADER_EINVAL='Could not write header (incorrect codec parameters ?): Invalid argument';

it('matches Native for Ogg Opus and Vorbis stream copy into WebM and Matroska, with the muxer options',async()=>{
  const opus=(name:string,seconds:number,channels:number,extra:readonly string[]=[])=>gen(name,['-f','lavfi','-i',`sine=frequency=523:sample_rate=48000:duration=${seconds}`,'-ac',String(channels),'-c:a','opus','-strict','-2',...extra,'-fflags','+bitexact']);
  const vorbis=(name:string,seconds:number,rate:number,channels:number)=>gen(name,['-f','lavfi','-i',`sine=frequency=440:sample_rate=${rate}:duration=${seconds}`,'-ac',String(channels),'-c:a','vorbis','-strict','-2','-fflags','+bitexact']);
  const inputs=['opus-short.opus','vorbis-short.oga',opus('om05.opus',0.5,1),opus('os73.opus',7.3,2),opus('od5.opus',1.2,1,['-opus_delay','5']),opus('od10.opus',1.1,2,['-opus_delay','10']),opus('od40.opus',2.3,1,['-opus_delay','40']),
    vorbis('vs22.oga',3,22050,2),vorbis('vs48.oga',6.2,48000,2),vorbis('vs8.oga',0.4,8000,2)];
  for(const input of inputs){
    await compare(`-i ${input} -c copy -bitexact`);
    await compare(`-i ${input} -c:a copy -fflags +bitexact -f webm`,'bin');
    await compare(`-i ${input} -c copy -bitexact`,'mkv');
  }
  // cluster_size_limit/cluster_time_limit split clusters; live/dash 0 and -1 are the defaults.
  for(const options of ['-cluster_size_limit 200','-cluster_time_limit 100','-cluster_time_limit 0','-cluster_size_limit 1 -cluster_time_limit 1000000','-live 0 -dash 0','-live false -dash no','-cluster_size_limit -1 -cluster_time_limit -1','-cluster_size_limit 2147483647'])
    for(const input of ['os73.opus','vs48.oga'])await compare(`-i ${input} -c copy -bitexact ${options}`);
  await compare('-i os73.opus -map 0 -acodec copy -bitexact');
  await compare('-i vorbis-short.oga -map 0:a:0 -c copy -bitexact -f webm');
  // Out-of-range values fail in av_opt_set with Native's lines and ERANGE.
  await failsLikeNative('-i opus-short.opus -c copy -bitexact -cluster_size_limit -5',222,["Value -5.000000 for parameter 'cluster_size_limit' out of range [-1 - 2.14748e+09]",'Error setting option cluster_size_limit to value -5.','Could not write header (incorrect codec parameters ?): Result too large']);
  await failsLikeNative('-i vorbis-short.oga -c copy -bitexact -cluster_size_limit 3000000000',222,["Value 3000000000.000000 for parameter 'cluster_size_limit' out of range [-1 - 2.14748e+09]",'Error setting option cluster_size_limit to value 3000000000.','Could not write header (incorrect codec parameters ?): Result too large']);
  await failsLikeNative('-i vorbis-short.oga -c copy -bitexact -cluster_time_limit -2',222,["Value -2.000000 for parameter 'cluster_time_limit' out of range [-1 - 9.22337e+18]",'Error setting option cluster_time_limit to value -2.','Could not write header (incorrect codec parameters ?): Result too large']);
  // Ogg FLAC is not a WebM codec.
  gen('flac-long.ogg',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=0.5','-c:a','flac','-fflags','+bitexact']);
  await failsLikeNative('-i flac-long.ogg -c copy -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i flac-short.ogg -c copy',234,[CODEC_ERROR,HEADER_EINVAL]);
},300000);

it('matches Native for WebVTT, SRT and ASS subtitles into WebM (copy, the webvtt encoder and the CLI time options)',async()=>{
  const vtt=readdirSync(root).filter(name=>/\.vtt$/.test(name)&&/^(\xef\xbb\xbf)?WEBVTT([\n\r\t ]|$)/.test(readFileSync(join(root,name)).subarray(0,10).toString('latin1')));
  const shapes=['-bitexact','-c copy -bitexact','-c:s webvtt -fflags +bitexact','-scodec copy -bitexact','-ss 2.5 -bitexact','-ss 2.5 -c copy -bitexact','-t 4 -c copy -bitexact','-to 3 -bitexact','-bitexact -cluster_time_limit 500','-c copy -bitexact -cluster_size_limit 10'];
  for(const file of vtt)for(const shape of shapes)await compare(`-i ${file} ${shape}`);
  // Input -ss/-t and -itsoffset (ifile_open's seek and ts_offset), including timestamps made negative.
  for(const file of vtt)for(const [before,after] of [['-ss 1.5','-c copy -bitexact'],['-ss 2.5 -t 3','-c copy -bitexact'],['-itsoffset -2.5','-c copy -bitexact'],['-itsoffset 0.75','-bitexact']] as const)await compare(`${before} -i ${file} ${after}`);
  for(const file of readdirSync(root).filter(name=>/^[a-z-]+\.(srt|ass)$/.test(name)&&!['latin1.srt','nul.srt','malformed.srt'].includes(name)))await compare(`-i ${file} -bitexact`);
  // A generated corpus of WebVTT files through copy and re-encoding.
  for(let seed=1;seed<=40;seed++){writeFileSync(join(root,`wz${seed}.vtt`),Buffer.from(randomVtt(seed*7919),'latin1'));for(const shape of ['-c copy -bitexact','-bitexact'])await compare(`-f webvtt -i wz${seed}.vtt ${shape}`);}
  // Codecs other than webvtt fail in mkv_write_track.
  await failsLikeNative('-i styled.srt -c copy -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i styled.vtt -c:s ass -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i styled.ass -c copy',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i styled.vtt -c:s srt -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
},300000);

it('matches Native for Matroska and WebM VP8, VP9 and Opus stream copy into WebM',async()=>{
  gen('vp9.mkv',['-i','vp9.webm','-c','copy','-bitexact']);
  gen('vp9-opus.mkv',['-i','vp9-opus.webm','-c','copy','-bitexact']);
  gen('opus-enc.webm',['-f','lavfi','-i','sine=frequency=700:sample_rate=48000:duration=2.2','-c:a','opus','-strict','-2','-bitexact']);
  gen('opus-enc10.webm',['-f','lavfi','-i','sine=frequency=700:sample_rate=48000:duration=1.3','-ac','2','-c:a','opus','-strict','-2','-opus_delay','10','-bitexact']);
  gen('opus-tagged.webm',['-i','opus-short.opus','-c','copy','-metadata','title=Song','-metadata:s:a:0','language=fra','-metadata:s:a:0','title=Voice','-bitexact']);
  gen('vp8-tagged.mkv',['-i','vp8.webm','-c','copy','-metadata','artist=Someone','-bitexact']);
  const inputs=['vp8.webm','vp8-sar.webm','vp9.webm','vp9-rgb.webm','vp9-opus.webm','opus-trim.webm','vp9.mkv','vp9-opus.mkv','opus-enc.webm','opus-enc10.webm','opus-tagged.webm','vp8-tagged.mkv'];
  for(const input of inputs)await compare(`-i ${input} -c copy -bitexact`);
  for(const shape of ['-map 0:v -c copy -bitexact','-map 0:a -c copy -bitexact','-an -c copy -bitexact','-vn -c copy -bitexact','-map 0:1 -map 0:0 -c copy -bitexact','-c:v copy -c:a copy -fflags +bitexact','-c copy -bitexact -cluster_size_limit 4000','-c copy -bitexact -cluster_time_limit 700','-c copy -bitexact -f webm -live 0'])
    await compare(`-i vp9-opus.webm ${shape}`);
  await compare('-f matroska -i vp9-opus.mkv -c copy -bitexact');
  await compare('-i vp8-sar.webm -c copy -bitexact -f webm','out');
  // The WebM output of the Ogg route copies again to the same bytes as Native.
  gen('from-ogg.webm',['-i','os73.opus','-c','copy','-bitexact']);
  await compare('-i from-ogg.webm -c copy -bitexact');
  // Codecs outside WebM fail in mkv_write_track.
  gen('pcm.mkv',['-f','lavfi','-i','sine=d=0.2','-c:a','pcm_s16le','-bitexact']);
  await failsLikeNative('-i pcm.mkv -c copy -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
},300000);

it('fails like Native for FLAC, MP4 and PCM inputs whose codecs WebM lacks',async()=>{
  gen('tone.flac',['-f','lavfi','-i','sine=frequency=500:sample_rate=44100:duration=0.3','-c:a','flac','-bitexact']);
  gen('tone.wav',['-f','lavfi','-i','sine=frequency=500:sample_rate=44100:duration=0.3','-c:a','pcm_s16le','-bitexact']);
  await failsLikeNative('-i tone.flac -c copy -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i tone.flac -c:a copy',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i tone.wav -c:a pcm_s16le -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i tone.wav -c copy -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
  await failsLikeNative('-i tone.flac -c:a flac -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
  for(const entry of loadH264Mp4Corpus().inputs.slice(0,3)){writeFileSync(join(root,`${entry.id}.mp4`),Buffer.from(entry.data,'base64'));await failsLikeNative(`-i ${entry.id}.mp4 -c copy -bitexact`,234,[CODEC_ERROR,HEADER_EINVAL]);}
},300000);

it('refuses unported WebM requests before any output',async()=>{
  await refused('-i opus-short.opus -c copy',/WebM output requires -bitexact/);
  await refused('-i styled.vtt',/WebM output requires -bitexact/);
  await refused('-i vp9.webm -c copy',/WebM output requires -bitexact/);
  await refused('-i opus-short.opus -c copy -bitexact -live 1',/-live 1/);
  await refused('-i opus-short.opus -c copy -bitexact -dash 1',/-dash 1/);
  await refused('-i opus-short.opus -c copy -bitexact -cluster_size_limit 1k',/decimal integers/);
  await refused('-i opus-short.opus -bitexact',/requires stream copy/);
  await refused('-i vp9.webm -bitexact',/default vp8\/vorbis encoders/);
  await refused('-i vp9-opus.webm -c copy -bitexact -frames:v 3',/Unsupported output option/);
  await refused('-i tone.wav -bitexact',/needs an encoder/);
  await refused('-i opus-short.opus -c copy -bitexact -cluster_size_limit 100 -f matroska',/only for WebM outputs/);
  gen('vorbis.webm',['-i','vorbis-short.oga','-c','copy','-bitexact']);
  await refused('-i vorbis.webm -c copy -bitexact',/vorbis tracks are not implemented for WebM stream copy/);
  gen('subs.webm',['-i','styled.vtt','-c','copy','-bitexact']);
  await refused('-i subs.webm -c copy -bitexact',/subtitle tracks/);
},120000);

it('applies each codec option only to the streams its specifier names (unnamed streams go to the default encoders)',async()=>{
  gen('tone.flac',['-f','lavfi','-i','sine=frequency=500:sample_rate=44100:duration=0.3','-c:a','flac','-bitexact']);
  const VORBIS="The encoder 'vorbis' is experimental but experimental codecs are not enabled",VP8='Default encoder for format webm (codec vp8) is probably disabled';
  // Matroska/WebM input: -c:v copy leaves the audio to vorbis, -c:a/-c:s copy leaves the video to vp8.
  await refusedAgainstNative('-i vp9-opus.webm -c:v copy -bitexact',88,VORBIS,/stream #1 \(audio\) has no -c copy option/);
  await refusedAgainstNative('-i vp9-opus.webm -c:a copy -bitexact',8,VP8,/stream #0 \(video\) has no -c copy option/);
  await refusedAgainstNative('-i vp8.webm -c:a copy -bitexact',8,VP8,/stream #0 \(video\) has no -c copy option/);
  await refusedAgainstNative('-i vp8.webm -c:s copy -bitexact',8,VP8,/stream #0 \(video\) has no -c copy option/);
  await refusedAgainstNative('-i vp9-opus.webm -acodec copy -an -bitexact',8,VP8,/stream #0 \(video\) has no -c copy option/);
  await refusedAgainstNative('-i opus-trim.webm -c:v copy -bitexact',88,VORBIS,/stream #0 \(audio\) has no -c copy option/);
  await refusedAgainstNative('-i vp9-opus.webm -c copy -c:a vorbis -bitexact',88,VORBIS,/stream copy \(-c copy\) only/);
  // Ogg input: -c:v copy re-encodes the audio (vorbis for webm fails; ac3 for matroska succeeds with other bytes).
  await refusedAgainstNative('-i opus-short.opus -c:v copy -bitexact',88,VORBIS,/No -c copy option applies to the Ogg audio stream/);
  await refusedAgainstNative('-i vorbis-short.oga -vcodec copy -bitexact',88,VORBIS,/No -c copy option applies to the Ogg audio stream/);
  await refusedAgainstNative('-i opus-short.opus -c:v copy -bitexact',0,'',/No -c copy option applies to the Ogg audio stream/,'mkv');
  expect(spawnSync(native,['-v','error','-i','opus-short.opus','-c:v','copy','-bitexact','-y','ac3.mkv'],{cwd:root}).status).toBe(0);
  expect(run(['-i','ac3.mkv','-map','0','-c','copy','-f','framemd5','-']).stdout).toContain('#codec_id 0: ac3');
  // FLAC/PCM input: -c:v copy or a -c:v encoder leaves the audio to vorbis, not to mkv_write_track's codec check.
  await refusedAgainstNative('-i tone.flac -c:v copy -bitexact',88,VORBIS,/WebM output of this input is not implemented/);
  await refusedAgainstNative('-i tone.flac -c:v pcm_s16le -bitexact',88,VORBIS,/WebM output of this input is not implemented/);
  // Specifiers that do name every output stream copy like Native (type:ordinal and output indices, unused -c:a).
  for(const shape of ['-c:0 copy -c:1 copy -bitexact','-c:v copy -c:a:0 copy -bitexact','-map 0:1 -map 0:0 -c:0 copy -c:1 copy -bitexact','-vcodec copy -acodec copy -bitexact'])await compare(`-i vp9-opus.webm ${shape}`);
  await compare('-i vp8.webm -c:v copy -c:a vorbis -bitexact');
  for(const shape of ['-c:0 copy -bitexact','-c:a:0 copy -bitexact','-codec:a copy -bitexact','-c:v copy -c:a copy -bitexact'])await compare(`-i opus-short.opus ${shape}`);
  await compare('-i opus-short.opus -c:a:0 copy -bitexact','mkv');
  await failsLikeNative('-i tone.flac -c:v copy -c:a copy -bitexact',234,[CODEC_ERROR,HEADER_EINVAL]);
},300000);

it('writes the same WebM files through the Node CLI launcher',async()=>{
  expect(run(['-i','opus-short.opus','-c','copy','-bitexact','-y','cli1.webm']).status).toBe(0);launcher('-i opus-short.opus -c copy -bitexact','cli1.webm');
  expect(run(['-i','styled.vtt','-bitexact','-y','cli2.webm']).status).toBe(0);launcher('-i styled.vtt -bitexact','cli2.webm');
  expect(run(['-i','vp9-opus.webm','-c','copy','-bitexact','-y','cli3.webm']).status).toBe(0);launcher('-i vp9-opus.webm -c copy -bitexact','cli3.webm');
  launcherFails('-i styled.srt -c copy -bitexact',234,CODEC_ERROR);
  launcherFails('-i vp9-opus.webm -c:v copy -bitexact',1,'has no -c copy option');
  launcherFails('-i opus-short.opus -c:v copy -bitexact',1,'No -c copy option applies to the Ogg audio stream');
},300000);
