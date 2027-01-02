import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';

// The FLV muxer (libavformat/flvenc.c, classic subset, default flvflags) and demuxer (flvdec.c): complete files
// byte-identical to the pinned Native reference for stream copy from MP4/MOV (H.264 + AAC), MP3 and WAV/raw PCM inputs
// (plus pcm_s16le/pcm_u8 encoding), FLV input listed with framecrc/framemd5, remuxed into FLV and its AAC/MP3 decoded to
// PCM outputs, on the backend API and the Node CLI launcher; Native's failures with the same message and status; and
// refusals before any output for the enhanced-FLV, flvflags, live RTMP and MP4-output shapes that are not ported.
const native=resolve('.build/reference/ffmpeg');
let root='';
let commands=0;
beforeAll(()=>{
 pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-flv-'));
 const corpus=loadH264Mp4Corpus();for(const row of corpus.inputs)writeFileSync(join(root,`${row.id}.mp4`),Buffer.from(row.data,'base64'));
 for(const name of readdirSync('tests/fixtures/mp3').filter(file=>file.endsWith('.mp3')))copyFileSync(join('tests/fixtures/mp3',name),join(root,name));
 for(const name of readdirSync('tests/fixtures/aac').filter(file=>/\.(m4a|mp4)$/.test(file)))copyFileSync(join('tests/fixtures/aac',name),join(root,name));
 copyFileSync('tests/fixtures/mp2/l2-s44-joint-192.mp2',join(root,'l2-s44-joint-192.mp2'));
});
afterAll(()=>{console.log(`flv differential: ${commands} commands compared byte for byte`);if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin',...args],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:256*1024*1024});}
function generate(args:readonly string[]){const result=run(['-y',...args]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}
const budget={maxResidentBytes:256*1024*1024,maxBufferBytes:8*1024*1024,maxPendingPackets:64,maxCpuTimeMs:120000};
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:8*1024*1024,maxWriteBytes:8*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget}).exec(args);}
const file=(name:string)=>existsSync(join(root,name))?readFileSync(join(root,name)):null;
function clear(...names:string[]){for(const name of names)rmSync(join(root,name),{force:true});}
/** Native writes <name>.native.<ext> from a relative argv; Edge writes /<name>.edge.<ext> from the same argv with VFS paths. */
async function compare(name:string,input:string,outputArgs:readonly string[],options:{inputArgs?:readonly string[];extension?:string}={}):Promise<Buffer>{
 const extension=options.extension??'flv',inputArgs=options.inputArgs??[],nativeFile=`${name}.native.${extension}`,edgeFile=`${name}.edge.${extension}`;
 clear(nativeFile,edgeFile);
 const reference=run([...inputArgs,'-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,`${name} native: ${reference.stderr}`).toBe(0);
 const result=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,'/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(0);
 const expected=file(nativeFile)!,actual=file(edgeFile)!;
 expect(actual.length,name).toBe(expected.length);expect(Buffer.compare(actual,expected),name).toBe(0);commands++;
 return expected;
}
/** Native fails with `message` and `exitCode`; Edge reports the same final message and status and leaves no output file. */
async function failsLikeNative(name:string,input:string,outputArgs:readonly string[],message:string,exitCode:number,logged:readonly string[]=[]):Promise<void>{
 const nativeFile=`${name}.native.flv`,edgeFile=`${name}.edge.flv`;clear(nativeFile,edgeFile);
 const reference=run(['-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,name+' native status '+reference.stderr).toBe(exitCode);expect(reference.stderr,name).toContain(message);
 for(const line of logged)expect(reference.stderr,name).toContain(line);
 const result=await edge(['-y','-i','/'+input,...outputArgs,'/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(exitCode);
 expect(result.diagnostics.at(-1)?.message,name).toBe(message);
 for(const line of logged)expect(result.diagnostics.map(entry=>entry.message),name).toContain(line);
 expect(existsSync(join(root,edgeFile)),name).toBe(false);commands++;
}
/** Edge refuses before any output; Native would write a file. */
async function refused(name:string,args:readonly string[],pattern:RegExp):Promise<void>{
 const output=args.at(-1)!;clear(output.slice(1));
 const result=await edge(['-y',...args]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).not.toBe(0);
 expect(result.diagnostics.at(-1)?.message,name).toMatch(pattern);
 expect(existsSync(join(root,output.slice(1))),name).toBe(false);
}
function launcher(args:readonly string[]){return spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});}
/** An H.264 corpus video muxed with a Native-encoded AAC track. */
function withAac(name:string,video:string,rate:number,channels:number,seconds:number,extra:readonly string[]=[]):string{
 const target=`${name}.mp4`;
 if(!existsSync(join(root,target)))generate(['-f','lavfi','-i',`sine=frequency=${200+rate%991}:sample_rate=${rate}:duration=${seconds}`,'-i',video,'-map','1:v','-map','0:a','-c:v','copy','-c:a','aac','-ac',String(channels),...extra,target]);
 return target;
}
function wav(name:string,rate:number,channels:number,codec:string,seconds:number):string{
 const target=`${name}.wav`;
 if(!existsSync(join(root,target)))generate(['-f','lavfi','-i',`sine=frequency=${300+rate%700}:sample_rate=${rate}:duration=${seconds}`,'-ac',String(channels),'-c:a',codec,target]);
 return target;
}

it('matches Native for every frozen H.264 MP4 input and multi-track maps',async()=>{
 const corpus=loadH264Mp4Corpus();expect(corpus.inputs.length).toBe(26);
 for(const row of corpus.inputs)await compare('mp4-'+row.id,`${row.id}.mp4`,['-c','copy']);
 await compare('multi-first','multi.mp4',['-map','0:v:0','-c','copy']);
 await compare('multi-second','multi.mp4',['-map','0:1','-c:v','copy']);
},600000);

it('matches Native for H.264 + AAC MP4 inputs: rates, channels, B-frames, long interleaving and single-stream outputs',async()=>{
 const videos=['manual.mp4','cavlc-0.mp4','moving-high-cabac-temporal-normal.mp4','moving-main-cavlc-spatial-none.mp4'];
 for(const [i,rate] of [8000,11025,16000,22050,24000,32000,44100,48000,88200,96000].entries()){
  const input=withAac(`av-${rate}`,videos[i%videos.length]!,rate,1+i%2,1+(i%3)*0.5);
  await compare(`av-${rate}`,input,['-c','copy']);
  await compare(`av-${rate}-audio`,input,['-vn','-c:a','copy']);
  await compare(`av-${rate}-video`,input,['-c:v','copy','-an']);
 }
 // Six channels and a quad PCE layout need the AudioPacketTypeMultichannelConfig tag.
 await compare('av-51',withAac('av-51','cabac-1.mp4',48000,6,0.8),['-c','copy']);
 const pce='av-pce.mp4';if(!existsSync(join(root,pce)))generate(['-f','lavfi','-i','sine=sample_rate=44100:duration=0.8,aformat=channel_layouts=quad','-i','manual.mp4','-map','1:v','-map','0:a','-c:v','copy','-c:a','aac',pce]);
 await compare('av-pce',pce,['-c','copy']);
 await compare('av-faststart',withAac('av-faststart','skip-direct.mp4',44100,2,0.7,['-movflags','+faststart']),['-c','copy']);
 const long='long-video.mp4';if(!existsSync(join(root,long)))generate(['-stream_loop','40','-i','moving-high-cabac-temporal-normal.mp4','-c','copy',long]);
 await compare('long-video',long,['-c','copy']);
 const longAv='long-av.mp4';if(!existsSync(join(root,longAv)))generate(['-f','lavfi','-i','sine=frequency=700:sample_rate=48000:duration=30','-i',long,'-map','1:v','-map','0:a','-c:v','copy','-c:a','aac',longAv]);
 await compare('long-av',longAv,['-c','copy']);
 await compare('long-av-reversed',longAv,['-map','0:a','-map','0:v','-c','copy']);
 // A short video with 15 s of audio: max_interleave_delta flushes once the video has ended.
 await compare('outlast',withAac('outlast','manual.mp4',44100,2,15),['-c','copy']);
},600000);

it('matches Native for every AAC fixture (rates, PNS, intensity stereo, PCE and multichannel layouts)',async()=>{
 const names=readdirSync(root).filter(name=>name.endsWith('.m4a')&&!name.includes('sbr')).sort();expect(names.length).toBe(26);
 for(const name of names)await compare('aac-'+name.replace(/\W/g,'-'),name,['-c','copy']);
 await compare('aac-with-video-audio','s44-stereo-with-video.mp4',['-map','0:a','-c','copy']);
},600000);

it('matches Native command spellings, the bitexact flags and the implemented flvflags',async()=>{
 const input=withAac('spell','cavlc-1.mp4',44100,2,1);
 await compare('spell-f',input,['-c','copy','-f','flv'],{extension:'out'});
 await compare('spell-upper',input,['-codec','copy'],{extension:'FLV'});
 await compare('spell-declared',input,['-c','copy'],{inputArgs:['-f','mp4']});
 await compare('spell-mov',input,['-c','copy'],{inputArgs:['-f','mov']});
 await compare('spell-vcodec',input,['-vcodec','copy','-acodec','copy']);
 await compare('spell-index',input,['-map','0:1','-map','0:0','-c:0','copy','-c:1','copy']);
 await compare('spell-bitexact',input,['-c','copy','-bitexact']);
 await compare('spell-fflags',input,['-c','copy','-fflags','+bitexact']);
 await compare('spell-input-bitexact',input,['-c','copy'],{inputArgs:['-fflags','+bitexact']});
 for(const flags of ['no_sequence_end','no_metadata','no_duration_filesize','+no_sequence_end+no_duration_filesize','no_metadata-no_metadata','no_sequence_end+no_metadata'])
  await compare('flags-'+flags.replace(/\W/g,'_'),input,['-c','copy','-flvflags',flags]);
 await compare('spell-hide',input,['-c','copy','-sn','-dn']);
},300000);

it('matches Native for every MP3 fixture (FLV rates succeed, the others fail in flv_init like Native)',async()=>{
 const names=readdirSync(root).filter(name=>name.endsWith('.mp3')).sort();expect(names.length).toBe(29);
 let copied=0,failed=0;
 for(const name of names){
  // Native decides: flv_init accepts 44100/22050/11025 Hz and 48 kHz MP3 and logs the rate it refuses.
  const probe=run(['-i',name,'-c','copy','-f','flv','-y',`probe-${name}.flv`]);
  const rate=/FLV does not support sample rate (\d+)/.exec(probe.stderr)?.[1];
  if(probe.status===0){await compare('mp3-'+name.replace(/\W/g,'-'),name,['-c','copy']);copied++;}
  else{expect(rate,name).toBeDefined();await failsLikeNative('mp3-fail-'+name.replace(/\W/g,'-'),name,['-c','copy'],'Could not write header (incorrect codec parameters ?): Function not implemented',178,[`FLV does not support sample rate ${rate}, choose from (44100, 22050, 11025)`,'Audio codec mp3 not compatible with flv']);failed++;}
 }
 expect(copied).toBeGreaterThanOrEqual(18);expect(failed).toBeGreaterThanOrEqual(8);
 await compare('mp3-declared','s44-joint-cbr128.mp3',['-c:a','copy'],{inputArgs:['-f','mp3']});
 await compare('mp3-map','s22-mono-vbr4.mp3',['-map','0:a:0','-acodec','copy']);
},600000);

it('matches Native for WAV and raw PCM inputs through the registry flv muxer (copy and pcm_s16le/pcm_u8 encoding)',async()=>{
 for(const [rate,channels] of [[44100,2],[22050,1],[11025,2],[8000,1],[16000,2],[5512,1]] as const){
  const s16=wav(`pcm-s16-${rate}-${channels}`,rate,channels,'pcm_s16le',0.6),u8=wav(`pcm-u8-${rate}-${channels}`,rate,channels,'pcm_u8',0.6);
  await compare(`pcm-s16-copy-${rate}-${channels}`,s16,['-c','copy']);
  await compare(`pcm-u8-copy-${rate}-${channels}`,u8,['-c','copy']);
  await compare(`pcm-s16-u8-${rate}-${channels}`,s16,['-c:a','pcm_u8']);
  await compare(`pcm-u8-s16-${rate}-${channels}`,u8,['-c:a','pcm_s16le']);
 }
 const long=wav('pcm-long',44100,2,'pcm_s16le',5);
 await compare('pcm-long',long,['-c','copy']);
 await compare('pcm-bitexact',long,['-c','copy','-bitexact']);
 await compare('pcm-f',long,['-c:a','pcm_s16le','-f','flv'],{extension:'out'});
 generate(['-i',long,'-f','s16le','pcm-raw.s16le']);
 await compare('pcm-raw',`pcm-raw.s16le`,['-c','copy'],{inputArgs:['-f','s16le','-ar','44100','-ac','2']});
},300000);

it('lists, remuxes and decodes FLV input like Native (framecrc/framemd5, FLV, WAV and raw PCM)',async()=>{
 const sources:[string,string,readonly string[]][]=[
  ['in-av',withAac('in-av','moving-main-cabac-spatial-normal.mp4',44100,2,1),['-c','copy']],
  ['in-av48',withAac('in-av48','moving-high-cabac-temporal-normal.mp4',48000,1,1.5),['-c','copy']],
  ['in-long',withAac('in-long','moving-high-cabac-spatial-none.mp4',22050,2,2),['-c','copy']],
  ['in-video','skip-direct.mp4',['-c','copy']],
  ['in-nometa',withAac('in-nometa','moving-main-cabac-spatial-normal.mp4',44100,1,0.6),['-c','copy','-flvflags','no_metadata']],
  ['in-mp3','s44-joint-cbr128.mp3',['-c','copy']],
  ['in-mp3-11k','s11-mono-cbr16.mp3',['-c','copy']],
  ['in-mp3-48k','s48-stereo-cbr192.mp3',['-c','copy']],
  ['in-mp3-vbr','s44-click-joint-vbr0.mp3',['-c','copy']],
  ['in-aac-mono','s22-mono-pns-16.m4a',['-c','copy']],
  ['in-aac-51','s48-51-256.m4a',['-c','copy']],
  ['in-aac-pce','s48-51-pce-256.m4a',['-c','copy']],
  ['in-pcm-s16',wav('in-pcm-s16',44100,2,'pcm_s16le',0.5),['-c','copy']],
  ['in-pcm-u8',wav('in-pcm-u8',22050,1,'pcm_u8',0.5),['-c','copy']],
 ];
 for(const [name,input,args] of sources){
  await compare(name,input,args);
  const flv=`${name}.native.flv`;
  await compare(`${name}-md5`,flv,['-c','copy','-f','framemd5'],{extension:'md5'});
  await compare(`${name}-crc`,flv,['-c','copy','-f','framecrc'],{extension:'crc'});
  // Every input above but the one without onMetaData carries the framerate (avg_frame_rate) FLV-to-FLV copy needs.
  if(name!=='in-nometa')await compare(`${name}-remux`,flv,['-c','copy']);
  // The multichannel AAC inputs keep their container parameters (no decode in find_stream_info): decoding them is refused.
  if(!name.startsWith('in-pcm')&&name!=='in-video'&&name!=='in-aac-51'&&name!=='in-aac-pce'){
   await compare(`${name}-wav`,flv,['-vn'],{extension:'wav'});
   await compare(`${name}-s16`,flv,['-vn','-f','s16le'],{extension:'raw'});
  }
 }
 await compare('in-map-audio','in-av.native.flv',['-map','0:a','-c','copy','-f','framemd5'],{extension:'md5'});
 await compare('in-map-reversed','in-av.native.flv',['-map','0:1','-map','0:0','-c','copy','-f','framecrc'],{extension:'crc'});
 await compare('in-declared','in-av.native.flv',['-c','copy','-f','framemd5'],{extension:'md5',inputArgs:['-f','flv']});
 await compare('in-bitexact','in-av.native.flv',['-c','copy','-f','framemd5','-bitexact'],{extension:'md5'});
 await compare('in-remux-bitexact','in-av.native.flv',['-c','copy','-bitexact']);
 await compare('in-remux-video','in-av.native.flv',['-an','-c','copy']);
 await compare('in-aiff','in-av.native.flv',['-vn'],{extension:'aiff'});
 // Edge's own FLV reads back like Native's bytes (they are identical).
 await compare('in-edge-md5','in-av.edge.flv',['-c','copy','-f','framemd5'],{extension:'md5'});
},600000);

it("reproduces Native's failures with the same message and status and no output",async()=>{
 const input=withAac('fail','manual.mp4',44100,2,0.5);
 await failsLikeNative('fail-nostream',input,['-vn','-an','-c','copy'],'Output file does not contain any stream',234);
 await failsLikeNative('fail-mp3-32k','s32-mono-cbr64.mp3',['-c','copy'],'Could not write header (incorrect codec parameters ?): Function not implemented',178,['FLV does not support sample rate 32000, choose from (44100, 22050, 11025)']);
 await failsLikeNative('fail-pcm-48k',wav('fail-48k',48000,2,'pcm_s16le',0.2),['-c','copy'],'Could not write header (incorrect codec parameters ?): Function not implemented',178);
 await failsLikeNative('fail-aac-none','s44-mono-128.m4a',['-an','-c','copy'],'Output file does not contain any stream',234);
},300000);

it('refuses unported shapes before any output',async()=>{
 const input=withAac('refuse','manual.mp4',44100,2,0.5);
 await refused('keyframe-index',['-i','/'+input,'-c','copy','-flvflags','add_keyframe_index','/refuse.flv'],/add_keyframe_index/);
 await refused('aac-detect',['-i','/'+input,'-c','copy','-flvflags','aac_seq_header_detect','/refuse.flv'],/aac_seq_header_detect/);
 await refused('flags-unknown',['-i','/'+input,'-c','copy','-flvflags','bogus','/refuse.flv'],/Unsupported -flvflags value/);
 await refused('encode',['-i','/'+input,'-c:v','flv1','-c:a','copy','/refuse.flv'],/only stream copy/);
 await refused('default-encoders',['-i','/'+input,'/refuse.flv'],/requires stream copy/);
 await refused('seek',['-ss','0.1','-i','/'+input,'-c','copy','/refuse.flv'],/time selection/);
 await refused('muxdelay',['-i','/'+input,'-c','copy','-muxdelay','0','/refuse.flv'],/(Unsupported option|muxing option)/);
 await refused('metadata',['-i','/'+input,'-c','copy','-metadata','title=x','/refuse.flv'],/(Unsupported option|muxing option)/);
 await refused('pipe',['-i','/'+input,'-c','copy','-f','flv','pipe:'],/absolute virtual paths|live RTMP/);
 await refused('mp2',['-i','/l2-s44-joint-192.mp2','-c','copy','/refuse.flv'],/layer 2/);
 await refused('sbr',['-i','/s44-stereo-sbr-signalled.m4a','-c','copy','/refuse.flv'],/SBR/);
 await refused('mpeg4-video',['-i','/s44-stereo-with-video.mp4','-c','copy','/refuse.flv'],/only H.264/);
 // flvenc.c's default audio codec (adpcm_swf without libmp3lame) encodes like Native.
 await compare('pcm-default','pcm-s16-44100-2.wav',[]);
 await refused('pcm-f32',['-i','/pcm-s16-44100-2.wav','-c:a','pcm_f32le','/refuse.flv'],/FLV muxer does not support pcm_f32le/);
 await refused('pcm-surround',['-i','/'+wav('refuse-6ch',44100,6,'pcm_s16le',0.2),'-c','copy','/refuse.flv'],/more than two channels/);
 // FLV input: outputs and decodes outside the scope.
 await refused('flv-to-mp4',['-i','/in-av.native.flv','-c','copy','/refuse.mp4'],/MP4\/MOV output from FLV input/);
 await refused('flv-to-ts',['-i','/in-av.native.flv','-c','copy','/refuse.ts'],/MPEG-TS output (from FLV input )?is/);
 await refused('flv-video-decode',['-i','/in-av.native.flv','-f','framemd5','/refuse.md5'],/framemd5 of decoded FLV audio|Decoding FLV H.264/);
 await refused('flv-pcm-decode',['-i','/in-pcm-s16.native.flv','/refuse.wav'],/Decoding FLV pcm_s16le/);
 await refused('flv-multichannel-decode',['-i','/in-aac-51.native.flv','/refuse.wav'],/multichannel configuration tag/);
 await refused('flv-float-wav',['-i','/in-av.native.flv','-vn','-c:a','pcm_f32le','/refuse.wav'],/fact chunk/);
 await refused('flv-nometa-remux',['-i','/in-nometa.native.flv','-c','copy','/refuse.flv'],/onMetaData framerate/);
 generate(['-i','multi.mp4','-map','0:v:0','-c','copy','-flvflags','no_metadata','nometa-novui.flv']);
 await refused('novui-nometa',['-i','/nometa-novui.flv','-c','copy','-f','framemd5','/refuse.md5'],/onMetaData framerate/);
 await refused('live-flv',['-f','live_flv','-i','/in-av.native.flv','-c','copy','-f','framemd5','/refuse.md5'],/live_flv/);
 // Enhanced FLV: an ex-header (HEVC FourCC) video tag.
 const header=Buffer.from('464c5601010000000900000000','hex');
 const body=Buffer.concat([Buffer.from([0x80|0x10|0x00]),Buffer.from('hvc1'),Buffer.alloc(8)]);
 const tag=Buffer.concat([Buffer.from([9,0,0,body.length,0,0,0,0,0,0,0]),body]),size=Buffer.alloc(4);size.writeUInt32BE(tag.length);
 writeFileSync(join(root,'enhanced.flv'),Buffer.concat([header,tag,size,Buffer.alloc(120)]));
 await refused('enhanced',['-f','flv','-i','/enhanced.flv','-c','copy','-f','framemd5','/refuse.md5'],/Enhanced FLV video/);
},300000);

it('produces the same bytes through the Node CLI launcher and refuses FLV on the timed backend',async()=>{
 for(const [name,input,args,extension] of [['cli-av','av-44100.mp4',['-c','copy'],'flv'],['cli-mp3','s22-click-joint-cbr64.mp3',['-c','copy'],'flv'],['cli-pcm','pcm-s16-44100-2.wav',['-c','copy'],'flv'],['cli-md5','in-av.native.flv',['-c','copy','-f','framemd5'],'md5'],['cli-wav','in-mp3.native.flv',['-vn'],'wav']] as const){
  const reference=run(['-i',input,...args,'-y',`${name}.native.${extension}`]);expect(reference.status,reference.stderr).toBe(0);
  const result=launcher(['-y','-i','/'+input,...args,`/${name}.edge.${extension}`]);
  expect(result.status,result.stdout+result.stderr).toBe(0);
  expect(Buffer.compare(file(`${name}.edge.${extension}`)!,file(`${name}.native.${extension}`)!),name).toBe(0);commands++;
 }
 const filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=new FFmpeg({filesystem,backend:createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}}),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:10000}});
 const result=await timed.exec(['-i','/in-av.native.flv','-c','copy','/timed.flv']);
 expect(result.exitCode).not.toBe(0);expect(existsSync(join(root,'timed.flv'))).toBe(false);
},600000);
