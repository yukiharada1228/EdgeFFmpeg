import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend,h264ProbeScore} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Corpus,loadH264Module} from '../helpers/h264-corpus.js';
import {loadH264Mp4Corpus} from '../helpers/h264-mp4-corpus.js';

// Raw H.264 Annex B input (h264dec.c + rawdec.c + the h264 parser through demux.c) compared byte for byte with the pinned
// reference: the ffprobe stream, format and packet sections, H.264 decoding to framemd5/framecrc, stream copy to
// framecrc/framemd5, mp4, matroska, mpegts and h264, the -framerate option, the muxers' failures for a missing pts with a
// video delay, and round trips through the port's own h264 muxer (MP4 corpus -> .h264 -> every output), on the backend
// API and the Node CLI launchers. Streams Native reads through unported paths are refused with no output.
const native=resolve('.build/reference/ffmpeg'),nativeProbe=resolve('.build/reference/ffprobe');
let root='',commands=0,module:WebAssembly.Module;
const inputs:string[]=[],refused:string[]=[],bframes:string[]=[],noDelay:string[]=[];
beforeAll(async()=>{
  pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-h264demux-'));module=await WebAssembly.compile(loadH264Module());
  for(const row of loadH264Corpus()){
    if(row.id.startsWith('hd-'))continue;
    const name=`${row.id}.h264`;writeFileSync(join(root,name),Buffer.concat(row.packets.map(packet=>Buffer.from(packet,'base64'))));
    (/-b-\d--1-/.test(row.id)?refused:inputs).push(name);
  }
  // Beyond max_ts_probe (50 packets): later packets of a stream without SPS timing get r_frame_rate's 1-tick duration.
  writeFileSync(join(root,'loop-legacy.h264'),Buffer.concat(Array.from({length:40},()=>readFileSync(join(root,'legacy-cavlc-0.h264')))));
  writeFileSync(join(root,'loop-moving.h264'),Buffer.concat(Array.from({length:20},()=>readFileSync(join(root,'moving-main-cabac-spatial-none.h264')))));
  inputs.push('loop-legacy.h264','loop-moving.h264');
  // Round-trip sources: the MP4 corpus written to raw .h264 by the port's h264 muxer (h264_mp4toannexb).
  const mp4=loadH264Mp4Corpus(),edge=await api();
  for(const row of mp4.inputs){
    writeFileSync(join(root,`${row.id}.mp4`),Buffer.from(row.data,'base64'));
    const result=await edge.exec(['-y','-i',`/${row.id}.mp4`,'-c:v','copy','-an',`/rt-${row.id}.h264`]);
    expect(result.exitCode,row.id).toBe(0);inputs.push(`rt-${row.id}.h264`);
  }
  for(const name of inputs){const probe=spawnSync(nativeProbe,['-v','error','-show_entries','stream=has_b_frames','-of','default=nw=1:nk=1',join(root,name)],{encoding:'utf8'});(Number(probe.stdout.trim())>0?bframes:noDelay).push(name);}
},240000);
afterAll(()=>{console.log(`raw H.264 demuxer differential: ${commands} commands compared byte for byte`);if(root)rmSync(root,{recursive:true,force:true});});
const budget={maxResidentBytes:128*1024*1024,maxBufferBytes:1024*1024,maxPendingPackets:32,maxCpuTimeMs:120000};
async function api(){
  const filesystem=await createNodeFileSystem({root,maxReadBytes:1024*1024,maxWriteBytes:1024*1024});
  return new FFmpeg({filesystem,backend:createMediaBackend(module?{h264:{module,maxMemoryBytes:67108864,maxPacketBytes:1048576,maxFrameBytes:4194304,maxDisplayBytes:16777216,maxNalUnits:16384}}:{}),budget});
}
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin','-y',...args],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});}
let edgeInstance:FFmpeg|null=null;
/** Native writes native-<out> from a relative argv; Edge writes /edge-<out> through the API with absolute VFS paths. */
async function compare(label:string,before:readonly string[],input:string,after:readonly string[],out:string,expectedStatus=0){
  const expected=run([...before,'-i',input,...after,`native-${out}`]);
  expect(expected.status,`${label} native ${expected.stderr}`).toBe(expectedStatus);
  edgeInstance??=await api();
  const result=await edgeInstance.exec([...before,'-i','/'+input,...after,`/edge-${out}`]);
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(expectedStatus);
  if(expectedStatus===0){
    const a=readFileSync(join(root,`edge-${out}`)),b=readFileSync(join(root,`native-${out}`));
    expect(a.length,label).toBe(b.length);expect(Buffer.compare(a,b),label).toBe(0);
  }else expect(existsSync(join(root,`edge-${out}`)),`${label} output`).toBe(false);
  commands++;
}

it('matches Native ffprobe stream, format and packet sections (default and json writers, -framerate, -f h264) and the probe score',async()=>{
  const probe=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:4096}),maxReadBytes:65536});
  const shapes=[['-show_streams','-show_format'],['-show_packets','-show_format'],['-show_streams','-show_packets','-of','json'],['-framerate','30000/1001','-show_streams','-show_packets'],['-f','h264','-framerate','12.5','-show_format','-show_streams','-of','json=c=1']];
  for(const name of inputs){
    expect(h264ProbeScore(readFileSync(join(root,name))),name).toBe(51);
    for(const shape of shapes){
      const expected=spawnSync(nativeProbe,['-v','error',...shape,name],{cwd:root,maxBuffer:64*1024*1024});expect(expected.status,name).toBe(0);
      const actual=await probe.exec(['-v','error',...shape,name]);expect(actual.exitCode,`${name} ${actual.stderr}`).toBe(0);
      expect(Buffer.from(actual.stdout).equals(expected.stdout),`${name} ${shape.join(' ')}`).toBe(true);commands++;
    }
  }
  // No VUI bitstream_restriction: Native's has_b_frames comes from the decoder's reorder heuristic, which is not ported.
  for(const name of refused){const actual=await probe.exec(['-v','error','-show_streams',name]);expect(actual.exitCode).toBe(1);expect(actual.stderr).toMatch(/bitstream_restriction/);expect(actual.stdout.length).toBe(0);}
},600000);

it('matches Native H.264 decoding to framemd5 and framecrc, with the default and explicit -framerate',async()=>{
  for(const name of inputs){
    await compare(`${name} framemd5`,[],name,['-f','framemd5'],`${name}.md5`);
    await compare(`${name} framecrc 30`,['-framerate','30'],name,['-c:v','rawvideo','-f','framecrc','-bitexact'],`${name}.crc`);
  }
},900000);

it('matches Native stream copy to framecrc, framemd5, mp4, h264, and to matroska and mpegts without a video delay',async()=>{
  for(const name of inputs){
    await compare(`${name} copy framecrc`,[],name,['-c','copy','-f','framecrc'],`${name}.copy.crc`);
    await compare(`${name} copy framemd5 ntsc`,['-framerate','ntsc'],name,['-vcodec','copy','-f','framemd5','-bitexact'],`${name}.copy.md5`);
    await compare(`${name} mp4`,[],name,['-c','copy'],`${name}.mp4`);
    await compare(`${name} mp4 bitexact 24000/1001`,['-framerate','24000/1001'],name,['-c:v','copy','-bitexact'],`${name}.be.mp4`);
    await compare(`${name} h264`,['-f','h264'],name,['-c','copy','-f','h264'],`${name}.raw`);
  }
  for(const name of noDelay){
    await compare(`${name} mkv`,[],name,['-c','copy','-bitexact'],`${name}.mkv`);
    await compare(`${name} mkv 7`,['-framerate','7'],name,['-c:v','copy','-fflags','+bitexact','-f','matroska'],`${name}.7.mkv`);
    await compare(`${name} ts`,[],name,['-c','copy'],`${name}.ts`);
    await compare(`${name} ts 60`,['-framerate','60'],name,['-c','copy','-f','mpegts'],`${name}.60.ts`);
  }
  expect(noDelay.length).toBeGreaterThan(8);expect(bframes.length).toBeGreaterThan(40);
},900000);

it('reproduces Native failure statuses for matroska (EINVAL) and mpegts (AVERROR_INVALIDDATA) copies of streams with a video delay',async()=>{
  for(const name of bframes.slice(0,12)){
    await compare(`${name} mkv`,[],name,['-c','copy','-bitexact'],`${name}.fail.mkv`,234);
    await compare(`${name} ts`,[],name,['-c','copy'],`${name}.fail.ts`,183);
  }
},300000);

it('matches Native -framerate forms, analysis limits and option errors',async()=>{
  for(const rate of ['1','5','12.5','30000/1001','pal','film','120','1000'])
    for(const name of ['legacy-manual.h264','moving-high-cabac-temporal-normal.h264','loop-legacy.h264','rt-multi.h264']){
      await compare(`${name} ${rate} copy`,['-framerate',rate],name,['-c','copy','-f','framecrc'],`${name}.${rate.replace('/','_')}.crc`);
      await compare(`${name} ${rate} decode`,['-framerate',rate],name,['-f','framemd5'],`${name}.${rate.replace('/','_')}.md5`);
    }
  for(const rate of ['0','-1','abc'])await compare(`bad ${rate}`,['-framerate',rate],'poc-0.h264',['-c','copy','-f','framecrc'],`bad.${rate}.crc`,234);
},600000);

it('attributes inputs like Native: other raw video probes and an MPEG-TS named .h264 are not the h264 demuxer',async()=>{
  // A transport stream named .h264: mpegts_probe outscores h264_probe, so both sides take the MPEG-TS demuxer.
  copyFileSync('tests/fixtures/mpegts/h264-main-b1.m2t',join(root,'ts-named.h264'));
  await compare('ts named .h264',[],'ts-named.h264',['-c','copy','-f','framecrc'],'ts-named.crc');
  // MPEG-1/2 video, MPEG-4 part 2 and H.263 elementary streams: Native picks mpegvideo/m4v/h263; h264_probe scores 0.
  for(const [name,codec,format] of [['m2v.h264','mpeg2video','mpegvideo'],['m4v.h264','mpeg4','m4v'],['h263.h264','h263','h263']] as const){
    const made=run(['-f','lavfi','-i','testsrc=size=176x144:rate=25:duration=0.4','-c:v',codec,'-bitexact','-f',codec==='mpeg2video'?'mpeg2video':codec==='mpeg4'?'m4v':'h263',name]);
    expect(made.status,made.stderr).toBe(0);
    const bytes=readFileSync(join(root,name));expect(h264ProbeScore(bytes),name).toBe(0);
    const probe=spawnSync(nativeProbe,['-v','error','-show_entries','format=format_name','-of','default=nw=1:nk=1',name],{cwd:root,encoding:'utf8'});expect(probe.stdout.trim()).toBe(format);
    const result=await (edgeInstance??=await api()).exec(['-i','/'+name,'-c','copy','-f','framecrc','/edge-'+name+'.crc']);
    expect(result.exitCode,name).not.toBe(0);expect(existsSync(join(root,'edge-'+name+'.crc'))).toBe(false);commands++;
  }
  // Native reads the no-restriction streams; the port refuses them before any output.
  for(const name of refused){
    const result=await (edgeInstance??=await api()).exec(['-i','/'+name,'-c','copy','-f','framecrc','/edge-'+name+'.crc']);
    expect(result.exitCode,name).not.toBe(0);expect(JSON.stringify(result.diagnostics)).toMatch(/bitstream_restriction/);expect(existsSync(join(root,'edge-'+name+'.crc'))).toBe(false);
  }
},300000);

it('matches Native through the Node CLI launchers (ffmpeg and ffprobe)',async()=>{
  const wasm=resolve('.build/codecs/openh264/openh264.wasm');
  for(const [name,before,after,out] of [
    ['moving-main-cabac-spatial-normal.h264',[],['-f','framemd5'],'cli.md5'],
    ['legacy-cavlc-0.h264',['-framerate','30'],['-c','copy'],'cli.mp4'],
    ['poc-mmco-repeat-1.h264',[],['-c','copy'],'cli.mp4'],
    ['rt-cabac-1.h264',[],['-c','copy','-bitexact'],'cli.mkv'],
    ['rt-cavlc-0.h264',[],['-c','copy'],'cli.ts'],
    ['loop-legacy.h264',['-f','h264'],['-c','copy','-f','framecrc'],'cli.crc'],
  ] as const){
    const expected=run([...before,'-i',name,...after,`native-${name}.${out}`]);expect(expected.status,expected.stderr).toBe(0);
    const launched=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--h264-wasm',wasm,'--','-y',...before,'-i','/'+name,...after,`/edge-${name}.${out}`],{encoding:'utf8',timeout:120000});
    expect(launched.status,launched.stderr).toBe(0);
    expect(readFileSync(join(root,`edge-${name}.${out}`)).equals(readFileSync(join(root,`native-${name}.${out}`))),`${name} ${out}`).toBe(true);commands++;
  }
  for(const name of ['poc-0.h264','rt-manual.h264']){
    const expected=spawnSync(nativeProbe,['-v','error','-show_streams','-show_packets','-show_format',name],{cwd:root,maxBuffer:1<<26});
    const launched=spawnSync(process.execPath,['tools/cli/ffprobe.mjs','--root',root,'--','-v','error','-show_streams','-show_packets','-show_format',name],{maxBuffer:1<<26,timeout:120000});
    expect(launched.status,String(launched.stderr)).toBe(0);expect(Buffer.from(launched.stdout).equals(expected.stdout),name).toBe(true);commands++;
  }
},300000);
