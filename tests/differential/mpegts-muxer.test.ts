import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';
import {loadMp4VideoEdits} from '../helpers/mp4-video-edits.js';
import {ascHex,rewriteDecoderSpecificInfo} from '../helpers/adts-fixtures.js';

// MPEG-TS output (libavformat/mpegtsenc.c with its default options) by stream copy from MP4/MOV (H.264 through the
// auto-inserted h264_mp4toannexb, AAC through the nested adts muxer), MP3/MP2 files and MPEG-TS inputs: complete files
// byte-identical to the pinned Native reference on the backend API and the Node CLI launcher, Native's failures with the
// same message and status (and no output here), refusals before any output, and Edge's own TS read back by the mpegts
// demuxer as Native reads it.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0;
beforeAll(()=>{
 pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-mpegts-mux-'));
 const corpus=loadH264Mp4Corpus();for(const row of corpus.inputs)writeFileSync(join(root,`${row.id}.mp4`),Buffer.from(row.data,'base64'));
 for(const directory of ['mp3','mp2'])for(const name of readdirSync(`tests/fixtures/${directory}`).filter(file=>/\.(mp[123])$/.test(file)))copyFileSync(join(`tests/fixtures/${directory}`,name),join(root,name));
 for(const name of readdirSync('tests/fixtures/mpegts').filter(file=>file.endsWith('.m2t')))copyFileSync(join('tests/fixtures/mpegts',name),join(root,name));
 for(const name of readdirSync('tests/fixtures/matroska').filter(file=>file.endsWith('.mkv')))copyFileSync(join('tests/fixtures/matroska',name),join(root,name));
});
afterAll(()=>{console.log(`mpegts muxer differential: ${commands} commands compared byte for byte`);if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin',...args],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:256*1024*1024});}
function generate(args:readonly string[]){const result=run(['-y',...args]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}
const budget={maxResidentBytes:256*1024*1024,maxBufferBytes:8*1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
async function edge(args:readonly string[],overrides:Partial<typeof budget>={}){const filesystem=await createNodeFileSystem({root,maxReadBytes:8*1024*1024,maxWriteBytes:8*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{...budget,...overrides}}).exec(args);}
const file=(name:string)=>existsSync(join(root,name))?readFileSync(join(root,name)):null;
function clear(...names:string[]){for(const name of names)rmSync(join(root,name),{force:true});}
/** Native writes <name>.native.<ext> from a relative argv; Edge writes /<name>.edge.<ext> from the same argv with VFS paths. */
async function compare(name:string,input:string,outputArgs:readonly string[],options:{inputArgs?:readonly string[];extension?:string;overrides?:Partial<typeof budget>}={}):Promise<Buffer>{
 const extension=options.extension??'ts',inputArgs=options.inputArgs??[],nativeFile=`${name}.native.${extension}`,edgeFile=`${name}.edge.${extension}`;
 clear(nativeFile,edgeFile);
 const reference=run([...inputArgs,'-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,`${name} native: ${reference.stderr}`).toBe(0);
 const result=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,'/'+edgeFile],options.overrides);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(0);
 const expected=file(nativeFile)!,actual=file(edgeFile)!;
 expect(actual.length,name).toBe(expected.length);expect(Buffer.compare(actual,expected),name).toBe(0);commands++;
 return expected;
}
/** Native fails with `message` and `exitCode`; Edge reports the same message and status and leaves no output file. */
async function failsLikeNative(name:string,input:string,outputArgs:readonly string[],message:string,exitCode:number,muxerMessage?:string):Promise<void>{
 const nativeFile=`${name}.native.ts`,edgeFile=`${name}.edge.ts`;clear(nativeFile,edgeFile);
 const reference=run(['-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,name+' native status '+reference.stderr).toBe(exitCode);expect(reference.stderr,name).toContain(message);
 if(muxerMessage)expect(reference.stderr,name).toContain(muxerMessage);
 const result=await edge(['-y','-i','/'+input,...outputArgs,'/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(exitCode);
 expect(result.diagnostics.at(-1)?.message,name).toBe(message);
 if(muxerMessage)expect(result.diagnostics.map(entry=>entry.message),name).toContain(muxerMessage);
 expect(existsSync(join(root,edgeFile)),name).toBe(false);commands++;
}
/** Edge refuses before any output; Native would write a file. */
async function refused(name:string,args:readonly string[],pattern:RegExp):Promise<void>{
 const output=args.at(-1)!;clear(output.slice(1));
 const result=await edge(['-y',...args]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(1);
 expect(result.diagnostics.at(-1)?.message,name).toMatch(pattern);
 expect(existsSync(join(root,output.slice(1))),name).toBe(false);
}
function launcher(args:readonly string[]){return spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});}
/** An H.264 corpus video muxed with a Native-encoded AAC track (the aac encoder's AudioSpecificConfig signals sbr 0). */
function withAac(name:string,video:string,rate:number,channels:number,seconds:number,extra:readonly string[]=[]):string{
 const target=`${name}.mp4`;
 if(!existsSync(join(root,target)))generate(['-f','lavfi','-i',`sine=frequency=${200+rate%991}:sample_rate=${rate}:duration=${seconds}`,'-i',video,'-map','1:v','-map','0:a','-c:v','copy','-c:a','aac','-ac',String(channels),...extra,target]);
 return target;
}
function aacOnly(name:string,rate:number,channels:number,seconds:number):string{
 const target=`${name}.mp4`;
 if(!existsSync(join(root,target)))generate(['-f','lavfi','-i',`sine=frequency=${300+rate%997}:sample_rate=${rate}:duration=${seconds}`,'-c:a','aac','-ac',String(channels),target]);
 return target;
}

it('matches Native for every frozen H.264 MP4 input, including the cropped HD inputs and multi-track maps',async()=>{
 const corpus=loadH264Mp4Corpus();expect(corpus.inputs.length).toBe(26);
 for(const row of corpus.inputs){
  const bytes=await compare('mp4-'+row.id,`${row.id}.mp4`,['-c','copy']);
  expect(bytes.length%188,row.id).toBe(0);
 }
 await compare('multi-first','multi.mp4',['-map','0:v:0','-c','copy']);
 await compare('multi-second','multi.mp4',['-map','0:1','-c:v','copy']);
 await compare('multi-both','multi.mp4',['-map','0','-c','copy']);
 await compare('multi-reversed','multi.mp4',['-map','0:1','-map','0:0','-c','copy']);
},600000);

it('matches Native for the 71 edited MP4 inputs (edit lists, empty edits, media times and rates)',async()=>{
 const rows=loadMp4VideoEdits().inputs;expect(rows.length).toBe(71);
 for(const row of rows){writeFileSync(join(root,`edit-${row.id}.mp4`),Buffer.from(row.input,'base64'));await compare('edit-'+row.id,`edit-${row.id}.mp4`,['-map','0:v:0','-c','copy']);}
},600000);

it('matches Native for H.264 + AAC MP4 inputs: rates, channels, B-frames, long interleaving and audio-only output',async()=>{
 const videos=['manual.mp4','cavlc-0.mp4','moving-high-cabac-temporal-normal.mp4','moving-main-cavlc-spatial-none.mp4'];
 for(const [i,rate] of [8000,11025,16000,22050,24000,32000,44100,48000,88200,96000].entries()){
  const input=withAac(`av-${rate}`,videos[i%videos.length]!,rate,1+i%2,1+(i%3)*0.5);
  await compare(`av-${rate}`,input,['-c','copy']);
  await compare(`av-${rate}-audio`,input,['-vn','-c:a','copy']);
  await compare(`av-${rate}-video`,input,['-c:v','copy','-an']);
 }
 // Six channels (channelConfiguration 6), a PCE layout (channelConfiguration 0 with the PCE before the first frame),
 // faststart, a 30 s track with 0.35 s PES grouping and SDT/PAT retransmission, and audio that outlasts the video by more
 // than max_interleave_delta.
 await compare('av-51',withAac('av-51','cabac-1.mp4',48000,6,0.8),['-c','copy']);
 const pce=`av-pce.mp4`;if(!existsSync(join(root,pce)))generate(['-f','lavfi','-i','sine=sample_rate=44100:duration=0.8,aformat=channel_layouts=quad','-i','manual.mp4','-map','1:v','-map','0:a','-c:v','copy','-c:a','aac',pce]);
 await compare('av-pce',pce,['-c','copy']);
 await compare('av-faststart',withAac('av-faststart','skip-direct.mp4',44100,2,0.7,['-movflags','+faststart']),['-c','copy']);
 const long='long-video.mp4';if(!existsSync(join(root,long)))generate(['-stream_loop','40','-i','moving-high-cabac-temporal-normal.mp4','-c','copy',long]);
 await compare('long-video',long,['-c','copy']);
 const longAv='long-av.mp4';if(!existsSync(join(root,longAv)))generate(['-f','lavfi','-i','sine=frequency=700:sample_rate=48000:duration=30','-i',long,'-map','1:v','-map','0:a','-c:v','copy','-c:a','aac',longAv]);
 await compare('long-av',longAv,['-c','copy']);
 await compare('long-av-reversed',longAv,['-map','0:a','-map','0:v','-c','copy']);
 // A 0.24 s video with 15 s of audio: the interleaver flushes on max_interleave_delta once the video has ended.
 await compare('outlast',withAac('outlast','manual.mp4',44100,2,15),['-c','copy']);
 await compare('outlast-reversed','outlast.mp4',['-map','0:a','-map','0:v','-c','copy']);
 await compare('long-aac',aacOnly('long-aac',44100,2,30),['-c','copy']);
 for(const [rate,channels] of [[7350,1],[12000,2],[64000,2]] as const)await compare(`aac-${rate}`,aacOnly(`aac-${rate}`,rate,channels,0.6),['-c','copy']);
},600000);

it('matches Native command spellings: -f mpegts, .mts/.m2t names, declared input, maps and codec options',async()=>{
 const input=withAac('spell','cavlc-1.mp4',44100,2,1);
 await compare('spell-f',input,['-c','copy','-f','mpegts'],{extension:'out'});
 await compare('spell-mts',input,['-c','copy'],{extension:'mts'});
 await compare('spell-m2t',input,['-codec','copy'],{extension:'M2T'});
 await compare('spell-declared',input,['-c','copy'],{inputArgs:['-f','mp4']});
 await compare('spell-mov',input,['-c','copy'],{inputArgs:['-f','mov']});
 await compare('spell-vcodec',input,['-vcodec','copy','-acodec','copy']);
 await compare('spell-per-type',input,['-c:v','copy','-c:a','copy']);
 await compare('spell-index',input,['-map','0:1','-map','0:0','-c:0','copy','-c:1','copy']);
 await compare('spell-map-audio',input,['-map','0:a','-c','copy']);
 await compare('spell-bitexact',input,['-c','copy','-bitexact','-fflags','+bitexact']);
 await compare('spell-autobsf',input,['-c','copy','-fflags','bitexact+autobsf']);
 await compare('spell-input-bitexact',input,['-c','copy'],{inputArgs:['-fflags','+bitexact']});
 await compare('spell-hide',input,['-c','copy','-sn','-dn']);
},300000);

it('matches Native for every MP3 and MP2 fixture (stream types 0x03/0x04, ID3 titles as service names)',async()=>{
 const names=readdirSync(root).filter(name=>/\.mp[23]$/.test(name)).sort();expect(names.length).toBeGreaterThanOrEqual(40);
 for(const name of names)await compare('mpa-'+name.replace(/\W/g,'-'),name,['-c','copy']);
 await compare('mpa-declared','s44-tags-cbr96.mp3',['-c:a','copy'],{inputArgs:['-f','mp3']});
 await compare('mpa-map','s22-mono-vbr4.mp3',['-map','0:a:0','-acodec','copy']);
 // The ID3v2 title names the service (encode_str8).
 expect(file('mpa-s44-tags-cbr96-mp3.edge.ts')!.includes(Buffer.from('FFmpeg'))).toBe(true);
},300000);

it('matches Native MPEG-TS to MPEG-TS remuxes through the mpegts demuxer',async()=>{
 const names=readdirSync(root).filter(name=>name.endsWith('.m2t')&&name!=='h264-aac.m2t').sort();expect(names.length).toBe(10);
 for(const name of names)await compare('remux-'+name.replace(/\W/g,'-'),name,['-c','copy']);
 await compare('remux-aac-video','h264-aac.m2t',['-map','0:v','-c','copy']);
 await compare('remux-declared','h264-b2-mp3-44k.m2t',['-c','copy'],{inputArgs:['-f','mpegts']});
 await compare('remux-video-only','h264-long-mp3-vbr.m2t',['-an','-c:v','copy']);
 await compare('remux-audio-only','h264-wrap-mp3-32k.m2t',['-vn','-c:a','copy']);
 await compare('remux-reversed','h264-b2-mp3-44k.m2t',['-map','0:a','-map','0:v','-c','copy']);
},300000);

it('reads Edge TS output back like Native: framecrc of the demuxed packets and a second remux',async()=>{
 // The mpegts demuxer port reads H.264 and MPEG audio (not AAC), so AAC outputs are read back through their video.
 const sources:[string,string,readonly string[]][]=[['rt-av',withAac('rt-av','moving-main-cabac-temporal-normal.mp4',48000,2,1),['-c:v','copy','-an']],['rt-mp3','s44-joint-cbr128.mp3',['-c','copy']],['rt-remux','h264-b2-mp3-44k.m2t',['-c','copy']],['rt-video','cabac-0.mp4',['-c','copy']],['rt-long','long-video.mp4',['-c','copy']],['rt-mp2','l2-s22-intensity-64-crc.mp2',['-c','copy']]];
 for(const [name,input,args] of sources){
  const produced=await compare(name,input,args);
  // Edge's own TS through Edge's demuxer (stream copy to framecrc), against Native reading the identical bytes.
  const reference=run(['-i',`${name}.native.ts`,'-c','copy','-f','framecrc','-y',`${name}.native.crc`]);
  expect(reference.status,reference.stderr).toBe(0);
  const result=await edge(['-y','-i',`/${name}.edge.ts`,'-c','copy','-f','framecrc',`/${name}.edge.crc`]);
  expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
  expect(file(`${name}.edge.crc`)!.toString()).toBe(file(`${name}.native.crc`)!.toString());
  // Edge TS -> Edge TS equals Native TS -> Native TS.
  expect(produced.length).toBeGreaterThan(0);
  writeFileSync(join(root,`${name}-again.ts`),produced);
  await compare(`${name}-again`,`${name}-again.ts`,['-c','copy']);
 }
},300000);

it("reproduces Native's failures with the same message and status and no output",async()=>{
 const input=withAac('fail','manual.mp4',44100,2,0.5);
 // -fflags without a sign replaces autobsf: AVCC reaches the muxer, whose first H.264 packet has no start code.
 const malformed="h264 bitstream malformed, no startcode found, use the video bitstream filter 'h264_mp4toannexb' to fix it ('-bsf:v h264_mp4toannexb' option with ffmpeg)";
 await failsLikeNative('fail-bitexact',input,['-c','copy','-fflags','bitexact'],'Error submitting a packet to the muxer: Invalid data found when processing input',183,malformed);
 await failsLikeNative('fail-noautobsf','manual.mp4',['-c','copy','-fflags','-autobsf'],'Error submitting a packet to the muxer: Invalid data found when processing input',183,malformed);
 await failsLikeNative('fail-nostream',input,['-vn','-an','-c','copy'],'Output file does not contain any stream',234);
 // The nested adts muxer refuses AudioSpecificConfigs ADTS cannot carry: mpegts_init fails in avformat_write_header.
 const mono=aacOnly('fail-mono',22050,1,0.5),source=readFileSync(join(root,mono));
 const header='Could not write header (incorrect codec parameters ?): Invalid data found when processing input';
 for(const [name,asc,message] of [['fail-chan8',ascHex(2,7,8),'channelConfiguration > 7 is not supported in ADTS'],['fail-aot6',ascHex(6,7,1,[[1,0],[1,0],[1,0],[1,0],[14,0]]),'MPEG-4 AOT 6 is not allowed in ADTS'],['fail-escape',ascHex(2,15,1),'Escape sample rate index illegal in ADTS'],['fail-960',ascHex(2,7,1,[[1,1],[1,0],[1,0]]),'960/120 MDCT window is not allowed in ADTS']] as const){
  writeFileSync(join(root,`${name}.mp4`),rewriteDecoderSpecificInfo(source,asc));
  await failsLikeNative(name,`${name}.mp4`,['-c','copy'],header,183,message);
 }
},300000);

it('refuses unported shapes before any output',async()=>{
 const input=withAac('refuse','manual.mp4',44100,2,0.5);
 await refused('m2ts',['-i','/'+input,'-c','copy','/refuse.m2ts'],/M2TS output/);
 // Muxer AVOptions, -muxdelay, -metadata and hls options are refused by the command parser (or, past it, by the route).
 for(const [name,option,value] of [['muxrate','-muxrate','1000000'],['flags','-mpegts_flags','resend_headers'],['service','-mpegts_service_id','7'],['copyts','-mpegts_copyts','1'],['pes','-pes_payload_size','100'],['muxdelay','-muxdelay','0'],['hls','-hls_time','2'],['metadata','-metadata','title=x']] as const)
  await refused(name,['-i','/'+input,'-c','copy',option,value,'/refuse.ts'],new RegExp(`(Unsupported option: |stream copy output option: |MPEG-TS muxer option |HLS options \\()${option}`));
 await refused('encode',['-i','/'+input,'-c:v','mpeg2video','-c:a','copy','/refuse.ts'],/only stream copy/);
 await refused('default-encoders',['-i','/'+input,'/refuse.ts'],/requires stream copy/);
 await refused('seek',['-ss','0.1','-i','/'+input,'-c','copy','/refuse.ts'],/time selection/);
 await refused('frames',['-i','/'+input,'-c','copy','-frames','2','/refuse.ts'],/Unsupported MPEG-TS stream copy output option: -frames/);
 await refused('duration',['-i','/'+input,'-c','copy','-t','0.2','/refuse.ts'],/Unsupported MPEG-TS stream copy output option: -t/);
 await refused('matroska',['-i','/h264-flac-pcm.mkv','-c','copy','/refuse.ts'],/Matroska input/);
 await refused('matroska-declared',['-f','matroska','-i','/h264-flac-pcm.mkv','-c','copy','/refuse.ts'],/not -f matroska/);
 await refused('mp1',['-i','/l1-s44-stereo-384.mp1','-c','copy','/refuse.ts'],/layer I/);
 await refused('ts-aac',['-i','/h264-aac.m2t','-c','copy','/refuse.ts'],/aac, stream type 0xf/);
 // An AAC-LC configuration without a sync extension may carry implicit SBR; alone it is the PCR stream.
 const mono=aacOnly('refuse-mono',22050,1,0.5);
 writeFileSync(join(root,'refuse-implicit.mp4'),rewriteDecoderSpecificInfo(readFileSync(join(root,mono)),ascHex(2,7,1)));
 await refused('implicit-sbr',['-i','/refuse-implicit.mp4','-c','copy','/refuse.ts'],/implicit SBR/);
 await refused('pipe',['-i','/'+input,'-c','copy','-f','mpegts','pipe:'],/absolute virtual paths/);
});

it('produces the same bytes through the Node CLI launcher for MP4, MP3 and MPEG-TS inputs',()=>{
 for(const [name,input,args] of [['cli-av','av-44100.mp4',['-c','copy']],['cli-video','cabac-1.mp4',['-c:v','copy','-an']],['cli-mp3','s22-click-joint-cbr64.mp3',['-c','copy']],['cli-remux','h264-main-b1.m2t',['-c','copy']]] as const){
  const reference=run(['-i',input,...args,'-y',`${name}.native.ts`]);expect(reference.status,reference.stderr).toBe(0);
  const result=launcher(['-y','-i','/'+input,...args,`/${name}.edge.ts`]);
  expect(result.status,result.stdout+result.stderr).toBe(0);
  expect(Buffer.compare(file(`${name}.edge.ts`)!,file(`${name}.native.ts`)!),name).toBe(0);commands++;
 }
},300000);
