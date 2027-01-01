import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend,hevcProbeScore} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadHevcFixtures} from '../helpers/hevc-fixtures.js';

// Raw HEVC Annex B input (hevcdec.c + rawdec.c + the hevc parser through demux.c) compared byte for byte with the pinned
// reference: ffprobe stream, format and packet sections (default and json writers, -framerate, -f hevc), and stream copy
// into framecrc/framemd5, hevc, mp4 (hev1 + ff_isom_write_hvcc), matroska and mpegts, including Native's muxer failures for
// a missing pts with a video delay. Decoding is refused (this port has no HEVC decoder) with no output.
const native=resolve('.build/reference/ffmpeg'),nativeProbe=resolve('.build/reference/ffprobe');
let root='',commands=0;
const inputs:string[]=[],delayed:string[]=[],noDelay:string[]=[];
beforeAll(()=>{
  pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-hevcdemux-'));
  for(const name of loadHevcFixtures()){copyFileSync(join('tests/fixtures/hevc',name),join(root,name));if(name.endsWith('.hevc'))inputs.push(name);}
  for(const name of inputs){const probe=spawnSync(nativeProbe,['-v','error','-show_entries','stream=has_b_frames','-of','default=nw=1:nk=1',join(root,name)],{encoding:'utf8'});(Number(probe.stdout.trim())>0?delayed:noDelay).push(name);}
});
afterAll(()=>{console.log(`raw HEVC demuxer differential: ${commands} outputs compared byte for byte`);if(root)rmSync(root,{recursive:true,force:true});});
const budget={maxResidentBytes:128*1024*1024,maxBufferBytes:1024*1024,maxPendingPackets:32,maxCpuTimeMs:120000};
async function api(){
  const filesystem=await createNodeFileSystem({root,maxReadBytes:1024*1024,maxWriteBytes:1024*1024});
  return new FFmpeg({filesystem,backend:createMediaBackend({}),budget});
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

it('matches Native ffprobe stream, format and packet sections (default and json writers, -framerate, -f hevc) and the probe score',async()=>{
  const probe=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:4096}),maxReadBytes:65536});
  const shapes=[['-show_streams','-show_format'],['-show_packets','-show_format'],['-show_streams','-show_packets','-of','json'],['-framerate','30000/1001','-show_streams','-show_packets'],['-f','hevc','-framerate','12.5','-show_format','-show_streams','-of','json=c=1']];
  for(const name of inputs){
    expect(hevcProbeScore(readFileSync(join(root,name))),name).toBe(51);
    for(const shape of shapes){
      const expected=spawnSync(nativeProbe,['-v','error',...shape,name],{cwd:root,maxBuffer:64*1024*1024});expect(expected.status,name).toBe(0);
      const actual=await probe.exec(['-v','error',...shape,name]);expect(actual.exitCode,`${name} ${actual.stderr}`).toBe(0);
      expect(Buffer.from(actual.stdout).toString(),`${name} ${shape.join(' ')}`).toBe(expected.stdout.toString());commands++;
    }
  }
},600000);

it('matches Native stream copy into framecrc, framemd5, hevc and mp4 (default and bitexact)',async()=>{
  for(const name of inputs){
    await compare(`${name} framecrc`,[],name,['-c','copy','-f','framecrc'],`${name}.crc`);
    await compare(`${name} framemd5`,[],name,['-c','copy','-f','framemd5','-bitexact'],`${name}.md5`);
    await compare(`${name} hevc`,[],name,['-c','copy'],`${name}.copy.hevc`);
    await compare(`${name} mp4`,[],name,['-c','copy'],`${name}.mp4`);
    await compare(`${name} mp4 bitexact`,[],name,['-c','copy','-bitexact'],`${name}.be.mp4`);
  }
},600000);

it('matches Native matroska and mpegts copy without a video delay and their failures with one',async()=>{
  expect(noDelay.length).toBeGreaterThan(4);expect(delayed.length).toBeGreaterThan(4);
  for(const name of noDelay){
    await compare(`${name} mkv`,[],name,['-c','copy','-bitexact'],`${name}.mkv`);
    await compare(`${name} ts`,[],name,['-c','copy'],`${name}.ts`);
  }
  for(const name of delayed){
    await compare(`${name} mkv failure`,[],name,['-c','copy','-bitexact'],`${name}.mkv`,234);
    await compare(`${name} ts failure`,[],name,['-c','copy'],`${name}.ts`,183);
  }
},600000);

it('matches Native -framerate, -frames, maps and the -f hevc spellings',async()=>{
  const name='main-b0.hevc';
  for(const rate of ['30000/1001','12.5','ntsc','60'])await compare(`framerate ${rate}`,['-framerate',rate],name,['-c','copy','-f','framecrc'],`rate-${rate.replace('/','_')}.crc`);
  await compare('framerate mp4',['-framerate','50'],'long-ntsc.hevc',['-c','copy'],'rate50.mp4');
  await compare('frames',[],'main-b4.hevc',['-c','copy','-frames:v','5'],'frames.hevc');
  await compare('declared',['-f','hevc'],name,['-map','0:v:0','-c:v','copy','-f','hevc'],'declared.out');
  await compare('.h265',[],name,['-c','copy'],'out.h265');
  await compare('.265',[],'intra.hevc',['-c','copy'],'out.265');
  await compare('fflags',[],name,['-c','copy','-fflags','+bitexact','-f','matroska'],'fflags.mkv');
  // Native status-234/8 refusals with no Edge output.
  await compare('invalid framerate',['-framerate','abc'],name,['-c','copy','-f','framecrc'],'bad.crc',234);
  await compare('no stream',[],name,['-vn','-c','copy','-f','framecrc'],'vn.crc',234);
  await compare('map audio',[],name,['-map','0:a','-c','copy','-f','framecrc'],'map.crc',234);
  await compare('hevc encoder',[],name,['-c:v','libx265'],'enc.hevc',8);
  await compare('default encoder',[],name,[],'default.hevc',8);
},600000);

it('matches Native through the Node CLI launchers (ffmpeg and ffprobe)',async()=>{
  for(const [name,before,after,out] of [
    ['main-b0.hevc',[],['-c','copy'],'cli.mp4'],
    ['main10-crop.hevc',[],['-c','copy','-bitexact'],'cli.mkv'],
    ['long-ntsc.hevc',[],['-c','copy'],'cli.ts'],
    ['main-b4.hevc',['-f','hevc'],['-c','copy','-f','framecrc'],'cli.crc'],
    ['aud-headers-hash.hevc',[],['-c','copy'],'cli.h265'],
  ] as const){
    const expected=run([...before,'-i',name,...after,`native-${name}.${out}`]);expect(expected.status,expected.stderr).toBe(0);
    const launched=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...before,'-i','/'+name,...after,`/edge-${name}.${out}`],{encoding:'utf8',timeout:120000});
    expect(launched.status,launched.stderr).toBe(0);
    expect(readFileSync(join(root,`edge-${name}.${out}`)).equals(readFileSync(join(root,`native-${name}.${out}`))),`${name} ${out}`).toBe(true);commands++;
  }
  for(const name of ['slices.hevc','no-timing.hevc']){
    const expected=spawnSync(nativeProbe,['-v','error','-show_streams','-show_packets','-show_format',name],{cwd:root,maxBuffer:1<<26});
    const launched=spawnSync(process.execPath,['tools/cli/ffprobe.mjs','--root',root,'--','-v','error','-show_streams','-show_packets','-show_format',name],{maxBuffer:1<<26,timeout:120000});
    expect(launched.status,String(launched.stderr)).toBe(0);expect(Buffer.from(launched.stdout).equals(expected.stdout),name).toBe(true);commands++;
  }
},300000);
