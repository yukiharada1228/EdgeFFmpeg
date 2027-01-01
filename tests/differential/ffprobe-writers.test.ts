import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFprobe} from '@edge-ffmpeg/avformat';
import {InputNotFoundError} from '@edge-ffmpeg/core';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {verifyH264Reference} from '../helpers/h264-mp4-corpus.js';
import {craftedWavCases,nativeEncode,nativeProbe,normalizeAddresses,writeFixture} from '../helpers/ffprobe-cases.js';
import {buildContainerFixtures} from '../helpers/ffprobe-container-cases.js';

// ffprobe -of compact/csv/flat/ini/xml (fftools/textformat tf_compact.c, tf_flat.c, tf_ini.c, tf_xml.c) and
// -show_entries (ffprobe.c opt_show_entries, the entry selection and the implied sections) against the pinned Native
// ffprobe, byte for byte on stdout, exit status and stderr (heap addresses normalised), through the Node VFS, the
// in-memory VFS with short reads and the Node CLI launcher. Inputs: Native-encoded WAV/FLAC with escaping-heavy tags,
// crafted RIFF INFO escapes and invalid UTF-8, the MP4/MOV, MPEG-TS and MP3 fixtures, Matroska, Ogg and text subtitles.

/** In-memory VFS: the library path without any runtime adapter, with short reads. */
const memoryProbe=(files:ReadonlyMap<string,Uint8Array>)=>new FFprobe({filesystem:{async openRead(path){const bytes=files.get(path.replace(/^\//,''));if(!bytes)throw new InputNotFoundError(path);return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,1000));}};},async openWrite(){throw new Error('ffprobe never writes');}},maxReadBytes:1000});

/** Every writer with its defaults, then each private option (and alias) the writers define. */
const writers=['compact','csv','flat','ini','xml'] as const;
const writerOptions=['compact=nk=1','compact=p=0:s=;','compact=item_sep=,:print_section=0','compact=e=csv','compact=escape=none','csv=p=0','csv=nokey=0','csv=e=c:s=|','csv=s=\\:','flat=h=0','flat=s=_','flat=sep_char=:','flat=hierarchical=0:s=/','ini=h=0','ini=hierarchical=1','xml=q=1','xml=fully_qualified=1','xml=x=1','xml=xsd_strict=0:q=0','default=nokey=1:noprint_wrappers=1','default=nw=1','json=c=1'];
/** Common -show_entries forms: single sections, key lists, tags, dispositions, implied program/stream-group sections. */
const entryForms=['stream=codec_name,width,height','stream=index,codec_type:format=duration,size','format=duration','format','stream','stream_tags','format_tags','format_tags=title,TITLE,encoder','stream_tags=language:stream=index','disposition=default','stream_disposition=default,forced:stream=index','program=program_id,program_num,nb_streams,pmt_pid,pcr_pid','program_stream=codec_name','streams','stream=','stream=,','stream=a,,b:format=nb_streams',' stream = index , codec_type : format ','stream=INDEX','format_tags=ENCODER'];

interface Result {status:number;stdout:Buffer|Uint8Array;stderr:string}
function differ(native:Result,ours:{exitCode:number;stdout:Uint8Array;stderr:string}):string|null{
 if(native.status!==ours.exitCode)return `exit ${native.status} vs ${ours.exitCode}: ${ours.stderr}`;
 if(!Buffer.from(ours.stdout).equals(native.stdout))return `stdout\n--native--\n${Buffer.from(native.stdout).toString('latin1')}\n--ours--\n${Buffer.from(ours.stdout).toString('latin1')}`;
 if(normalizeAddresses(native.stderr)!==normalizeAddresses(ours.stderr))return `stderr ${JSON.stringify(native.stderr)} vs ${JSON.stringify(ours.stderr)}`;
 return null;
}

it('matches Native ffprobe for every writer, writer option and -show_entries form through the library, memory and Node paths',async()=>{
 verifyH264Reference();
 const root=mkdtempSync(join(tmpdir(),'edge-ffprobe-writers-'));
 try{
  const containers=buildContainerFixtures(root),files=new Map(containers.files);
  const add=(name:string,bytes:Uint8Array)=>{files.set(name,bytes);writeFixture(root,name,bytes);};
  const copy=(source:string,name:string)=>{copyFileSync(resolve(source),join(root,name));files.set(name,new Uint8Array(readFileSync(join(root,name))));};
  // Tags exercising every escaping rule: item separators, quotes, '=', ':', '#', '\\', '$', '`', '<', '&' and non-ASCII.
  files.set('tags.wav',nativeEncode(root,'tags.wav',['-f','lavfi','-i','sine=d=0.3:r=22050','-metadata','title=a|b,c"d=e:f#g\\h','-metadata','artist=x$y`z <&> \'q\'','-metadata','comment=caf\u00e9 \u6f22']));
  files.set('tags.flac',nativeEncode(root,'tags.flac',['-f','lavfi','-i','sine=d=0.4:r=44100','-ac','2','-metadata','TITLE=t;1,2','-metadata','Weird Key=v','-metadata','k.e-y=1']));
  files.set('plain.wav',nativeEncode(root,'plain.wav',['-f','lavfi','-i','sine=d=0.2:r=8000','-ac','6','-bitexact']));
  // Raw video inputs: YUV4MPEG2 and an Annex B H.264 elementary stream (which also lists packets).
  files.set('video.y4m',nativeEncode(root,'video.y4m',['-f','lavfi','-i','testsrc=s=64x48:d=0.2:r=10','-pix_fmt','yuv420p']));
  files.set('video.h264',nativeEncode(root,'video.h264',['-i',join(root,'h264-b2-mp3-44k.m2t'),'-map','0:v','-c','copy','-bsf:v','h264_mp4toannexb','-f','h264']));
  const crafted=craftedWavCases();
  for(const name of ['info-escapes.wav','info-invalid-utf8.wav','info-duplicates.wav','info-empty-value.wav','ext-51.wav'])add(name,crafted.get(name)!);
  // Printed file names exercise each writer's string escaping (print_str_validate).
  for(const name of ['q"uote.wav','a|b,c=d:e#f$g`h<j>&.wav','tone \u00e9\u6f22.wav'])add(name,files.get('plain.wav')!);
  for(const name of ['pcm-tagged-8k.mkv','flac-51-48k.mkv','flac-mono-44k.mkv'])copy(`tests/fixtures/matroska/${name}`,name);
  for(const name of ['flac-short.ogg','opus-short.opus','vorbis-short.oga'])copy(`tests/fixtures/ogg/${name}`,name);
  for(const name of ['bom-crlf.srt','karaoke.vtt','movtext.ass','plain.lrc'])copy(`tests/fixtures/subtitles/${name}`,name);
  const local=['video.y4m','video.h264','tags.wav','tags.flac','plain.wav','info-escapes.wav','info-invalid-utf8.wav','info-duplicates.wav','info-empty-value.wav','ext-51.wav','q"uote.wav','a|b,c=d:e#f$g`h<j>&.wav','tone \u00e9\u6f22.wav','pcm-tagged-8k.mkv','flac-51-48k.mkv','flac-mono-44k.mkv','flac-short.ogg','opus-short.opus','vorbis-short.oga','bom-crlf.srt','karaoke.vtt','movtext.ass','plain.lrc'];
  const packetInputs=['video.h264','flac-short.ogg','opus-short.opus','vorbis-short.oga','bom-crlf.srt','karaoke.vtt','movtext.ass','plain.lrc'];
  const requests:string[][]=[];
  // Every writer with its defaults on every fixture, -show_streams -show_format.
  for(const name of [...local,...containers.supported])for(const writer of writers)requests.push(['-v','error','-of',writer,'-show_streams','-show_format',name]);
  // Every writer option on a representative set (tags, escapes, video+audio, MPEG-TS programs, Replay Gain side data).
  const representative=['tags.wav','info-escapes.wav','tags.flac','multi-track.mp4','h264-b2-mp3-44k.m2t','s44-tags-cbr96.mp3','pcm-tagged-8k.mkv','karaoke.vtt'];
  for(const name of representative)for(const writer of writerOptions)requests.push(['-v','error','-of',writer,'-show_streams','-show_format',name]);
  // -show_entries forms with every writer.
  for(const name of ['tags.wav','multi-track.mp4','h264-b2-mp3-44k.m2t','s44-tags-cbr96.mp3','tags.flac','flac-51-48k.mkv'])
   for(const entries of entryForms)for(const writer of ['default',...writers,'json','default=nw=1:nk=1','csv=p=0'])requests.push(['-v','error','-of',writer,'-show_entries',entries,name]);
  // The common select_streams + show_entries forms.
  for(const name of ['multi-track.mp4','multi-video.mp4','h264-b2-mp3-44k.m2t','av-aac.mp4','flac-51-48k.mkv','tags.wav'])
   for(const select of ['v:0','a','a:1','0','1','s'])requests.push(['-v','error','-select_streams',select,'-show_entries','stream=width,height','-of','csv=p=0',name],['-v','error','-select_streams',select,'-show_entries','stream=index,codec_name:program=program_id','-of','json',name],['-v','error','-select_streams',select,'-show_entries','stream=codec_name','-of','default=noprint_wrappers=1:nokey=1',name]);
  // Packets (Ogg and text subtitles) with every writer, packet tags and side data (typed sections), selected keys.
  for(const name of packetInputs)for(const writer of [...writers,'json','default'])requests.push(['-v','error','-of',writer,'-show_packets',name],['-v','error','-of',writer,'-show_entries','packet=pts,duration_time,flags:packet_tags:packet_side_data=side_data_type:stream=codec_name,nb_read_packets',name]);
  // Option order: -show_entries after -show_streams narrows the stream keys; before it, -show_streams restores them all.
  for(const name of ['tags.wav','h264-b2-mp3-44k.m2t'])requests.push(['-v','error','-show_streams','-show_entries','stream=index',name],['-v','error','-show_entries','stream=index','-show_streams',name],['-v','error','-show_format','-show_entries','format=size','-of','flat',name],['-v','error','-show_programs','-show_stream_groups','-of','xml',name.endsWith('.m2t')?'tags.wav':name],['-v','error','-show_stream_groups','-show_entries','stream=index','-of','json',name]);
  // Inputs without programs print the empty programs array for -show_programs and a bare program section name.
  for(const name of ['tags.wav','multi-track.mp4','s44-tags-cbr96.mp3','flac-short.ogg'])for(const writer of ['default',...writers,'json'])requests.push(['-v','error','-of',writer,'-show_programs','-show_streams',name],['-v','error','-of',writer,'-show_entries','program:program_tags',name]);
  // Native failures: unknown sections, writer option errors (unknown option, boolean parse, separator, escape mode, option string).
  for(const args of [['-show_entries','foo'],['-show_entries','stream=index:nosuch'],['-show_entries',''],['-of','compact=nk=2'],['-of','compact=foo=1'],['-of','csv=s=ab'],['-of','csv=e=xx'],['-of','flat=s='],['-of','flat=sep_char=ab'],['-of','compact=nk'],['-of','json=nk=1'],['-of','xml=q=auto'],['-of','ini=h=-1'],['-of','default=nokey=maybe'],['-of','compact=s=\\:'],['-of',"compact=s='|'"],['-of','compact=NK=1'],['-of','compact=nk=1:nk=0'],['-of','xml=q=yes'],['-of','default=nokey=true:nw=ON'],['-of','compact=nk=+1'],['-of','compact=s= '],['-of',"compact=s=' '"]])
   requests.push(['-v','error',...args,'-show_format','tags.wav']);
  requests.push(['-v','error','-show_entries','stream=index'],['-v','quiet','-show_entries','nosuch','tags.wav'],['-v','error','-of','csv=s=ab','-show_format'],['-v','error','-show_entries','stream=index','missing.wav'],['-v','error','-of','xml','-show_format','missing.wav']);
  const node=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:4096}),maxReadBytes:65536}),memory=memoryProbe(files);
  const mismatches:string[]=[];let compared=0;
  for(const args of requests){
   const expected=nativeProbe(root,args);
   for(const [path,probe] of [['node',node],['memory',memory]] as const){const detail=differ(expected,await probe.exec(args));if(detail)mismatches.push(`[${path}] ${args.join(' ')}\n${detail}`);}
   compared++;
  }
  expect(mismatches.slice(0,6).join('\n\n'),`${mismatches.length} mismatches`).toBe('');
  expect(compared).toBe(requests.length);
  expect(compared).toBeGreaterThan(2000);
  // The Node CLI launcher prints the same bytes.
  for(const args of [['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','csv=p=0','multi-track.mp4'],['-v','error','-of','xml','-show_streams','-show_format','h264-b2-mp3-44k.m2t'],['-v','error','-of','flat','-show_format','tags.wav'],['-v','error','-of','ini','-show_streams','tags.flac'],['-v','error','-of','compact','-show_entries','packet=pts:stream=index','karaoke.vtt'],['-v','error','-of','csv=s=ab','-show_format','tags.wav'],['-v','error','-show_entries','foo','tags.wav']]){
   const expected=nativeProbe(root,args),cli=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',root,'--',...args],{timeout:60000,maxBuffer:16<<20});
   expect(differ(expected,{exitCode:cli.status!,stdout:cli.stdout,stderr:cli.stderr.toString('latin1')}),args.join(' ')).toBeNull();
  }
  // Refusals where Native succeeds: exit 1, no stdout, a reason, on both library paths and the CLI.
  const refusals:[string[],RegExp][]=[
   [['-show_entries','tags','tags.wav'],/frame listing/],[['-show_entries','frame=pts','tags.wav'],/frame listing/],[['-show_entries','subtitle','bom-crlf.srt'],/frame listing/],
   [['-show_entries','chapter','tags.wav'],/chapter sections/],[['-show_entries','chapter_tags','tags.wav'],/chapter sections/],[['-show_entries','error','tags.wav'],/error sections/],
   [['-show_entries','program_version','tags.wav'],/version sections/],[['-show_entries','library_versions','tags.wav'],/version sections/],[['-show_entries','pixel_format','tags.wav'],/pixel format sections/],
   [['-show_programs','h264-b2-mp3-44k.m2t'],/Program tags/],[['-show_entries','program','h264-b2-mp3-44k.m2t'],/Program tags/],[['-show_entries','program_tags','h264-b2-mp3-44k.m2t'],/Program tags/],[['-show_entries','packet=pts','tags.wav'],/-show_packets is implemented/],
   [['-of','mermaid','-show_format','tags.wav'],/Unsupported ffprobe writer/],[['-of','compact=sv=fail','-show_format','tags.wav'],/string validation/],[['-of','xml=svr=x','-show_format','tags.wav'],/string validation/],
   [['-show_data','-show_format','tags.wav'],/data dumps/],[['-show_data_hash','md5','-show_format','tags.wav'],/data hashes/],[['-read_intervals','%+1','-show_format','tags.wav'],/read intervals/],[['-show_frames','tags.wav'],/frame listing/],
  ];
  for(const [args,reason] of refusals){
   const full=['-v','error',...args];
   // The pinned Native mermaid writer crashes (SIGSEGV) on ffprobe output; every other request succeeds natively.
   const status=spawnSync(resolve('.build/reference/ffprobe'),full,{cwd:root,timeout:20000});
   if(args.includes('mermaid'))expect(status.signal,full.join(' ')).toBe('SIGSEGV');else expect(status.status,full.join(' ')).toBe(0);
   for(const probe of [node,memory]){const result=await probe.exec(full);expect(result.exitCode,full.join(' ')).toBe(1);expect(result.stdout.length,full.join(' ')).toBe(0);expect(result.error?.code,full.join(' ')).toBe('unsupported-command');expect(result.stderr,full.join(' ')).toMatch(reason);}
  }
  {const cli=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',root,'--','-v','error','-show_programs','h264-b2-mp3-44k.m2t'],{timeout:60000});expect(cli.status).toBe(1);expect(cli.stdout.length).toBe(0);expect(cli.stderr.toString()).toMatch(/Program tags/);}
  console.log(`ffprobe writers differential: ${compared} command lines x 2 paths, ${refusals.length} refusals`);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
