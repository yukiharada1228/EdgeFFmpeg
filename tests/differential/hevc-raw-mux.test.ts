import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import {HevcMp4ToAnnexB} from '@edge-ffmpeg/avcodec';
import {FFprobe,HevcRawInput,createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadHevcFixtures} from '../helpers/hevc-fixtures.js';

// The raw hevc muxer (rawenc.c ff_hevc_muxer with the auto-inserted hevc_mp4toannexb) fed from MP4 (hev1/hvc1, the
// reference's own hev1 output of every raw fixture) and Matroska (V_MPEGH/ISO/HEVC), plus the mov demuxer names mp4 and
// mj2 as forced input formats, compared byte for byte with the pinned reference on the backend API and the Node CLI.
const native=resolve('.build/reference/ffmpeg'),nativeProbe=resolve('.build/reference/ffprobe');
let root='',commands=0;
const mp4:string[]=[],mkv:string[]=[];
beforeAll(()=>{
  pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-hevcmux-'));
  for(const name of loadHevcFixtures()){
    copyFileSync(join('tests/fixtures/hevc',name),join(root,name));
    if(name.endsWith('.mp4'))mp4.push(name);else if(name.endsWith('.mkv'))mkv.push(name);
    if(!name.endsWith('.hevc'))continue;
    // The reference's own MP4 (hev1, in-band parameter sets) and, without a video delay, Matroska copies of every raw fixture.
    const base=name.slice(0,-5);
    expect(run(['-i',name,'-c','copy','-bitexact',`ref-${base}.mp4`]).status).toBe(0);mp4.push(`ref-${base}.mp4`);
    if(run(['-i',name,'-c','copy','-bitexact',`ref-${base}.mkv`]).status===0)mkv.push(`ref-${base}.mkv`);
  }
},240000);
afterAll(()=>{console.log(`raw HEVC muxer differential: ${commands} outputs compared byte for byte`);if(root)rmSync(root,{recursive:true,force:true});});
const budget={maxResidentBytes:128*1024*1024,maxBufferBytes:1024*1024,maxPendingPackets:32,maxCpuTimeMs:120000};
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin','-y',...args],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});}
let edgeInstance:FFmpeg|null=null;
async function compare(label:string,before:readonly string[],input:string,after:readonly string[],out:string,expectedStatus=0){
  const expected=run([...before,'-i',input,...after,`native-${out}`]);
  expect(expected.status,`${label} native ${expected.stderr}`).toBe(expectedStatus);
  edgeInstance??=new FFmpeg({filesystem:await createNodeFileSystem({root,maxReadBytes:1024*1024,maxWriteBytes:1024*1024}),backend:createMediaBackend({}),budget});
  const result=await edgeInstance.exec([...before,'-i','/'+input,...after,`/edge-${out}`]);
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(expectedStatus);
  if(expectedStatus===0){
    const a=readFileSync(join(root,`edge-${out}`)),b=readFileSync(join(root,`native-${out}`));
    expect(a.length,label).toBe(b.length);expect(Buffer.compare(a,b),label).toBe(0);
  }else expect(existsSync(join(root,`edge-${out}`)),`${label} output`).toBe(false);
  commands++;
}

it('matches Native MP4 (hev1/hvc1) to hevc stream copy, declared as mov/mp4/mj2 and probed',async()=>{
  expect(mp4.length).toBeGreaterThan(15);
  for(const name of mp4){
    await compare(`${name} hevc`,[],name,['-c','copy'],`${name}.hevc`);
    await compare(`${name} -f mp4`,['-f','mp4'],name,['-c:v','copy','-f','hevc'],`${name}.f.hevc`);
  }
  await compare('mj2',['-f','mj2'],'main-b0.mp4',['-c','copy'],'mj2.h265');
  await compare('mov frames',['-f','mov'],'ref-main-b4.mp4',['-map','0:v:0','-c','copy','-frames:v','7'],'frames.265');
  await compare('fflags -autobsf',[],'main-b0.mp4',['-c','copy','-fflags','-autobsf'],'noautobsf.hevc');
  await compare('fflags bitexact',[],'main-b0.mp4',['-c','copy','-fflags','bitexact'],'bitexactonly.hevc');
  await compare('no stream',[],'main-b0.mp4',['-vn','-c','copy'],'none.hevc',234);
  await compare('encoder',[],'main-b0.mp4',['-c:v','libx265'],'enc.hevc',8);
},600000);

it('matches Native Matroska (V_MPEGH/ISO/HEVC) to hevc stream copy',async()=>{
  expect(mkv.length).toBeGreaterThan(6);
  for(const name of mkv){
    await compare(`${name} hevc`,[],name,['-c','copy'],`${name}.hevc`);
    await compare(`${name} -f matroska`,['-f','matroska'],name,['-map','0:v','-c:v','copy','-f','hevc'],`${name}.f.hevc`);
  }
  await compare('mkv frames',[],'x265.mkv',['-c','copy','-frames:v','4'],'mkvframes.hevc');
},600000);

it('matches Native through the Node CLI launcher (MP4 and Matroska to hevc)',async()=>{
  for(const [name,out] of [['main-b0.mp4','cli1.hevc'],['x265-hvc1.mp4','cli2.hevc'],['main10-crop.mkv','cli3.hevc'],['x265.mkv','cli4.265']] as const){
    const expected=run(['-i',name,'-c','copy',`native-${out}`]);expect(expected.status,expected.stderr).toBe(0);
    const launched=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i','/'+name,'-c','copy',`/edge-${out}`],{encoding:'utf8',timeout:120000});
    expect(launched.status,launched.stderr).toBe(0);
    expect(readFileSync(join(root,`edge-${out}`)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);commands++;
  }
},300000);

it('matches Native ffprobe format_name for the mov demuxer forced as mp4, mj2, m4a, 3gp and 3g2',async()=>{
  const probe=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:4096}),maxReadBytes:65536});
  // A plain H.264 MP4 (the ffprobe MOV port does not read HEVC sample entries).
  const h264=JSON.parse(readFileSync('compat/behavior-specs/h264/mp4.json','utf8')) as {inputs:{id:string;data:string}[]};
  writeFileSync(join(root,'h264.mp4'),Buffer.from(h264.inputs[0]!.data,'base64'));
  for(const format of ['mp4','mj2','m4a','3gp','3g2','mov']){
    const expected=spawnSync(nativeProbe,['-v','error','-f',format,'-show_format','-show_streams','h264.mp4'],{cwd:root});expect(expected.status).toBe(0);
    const actual=await probe.exec(['-v','error','-f',format,'-show_format','-show_streams','h264.mp4']);expect(actual.exitCode,actual.stderr).toBe(0);
    expect(Buffer.from(actual.stdout).toString(),format).toBe(expected.stdout.toString());commands++;
  }
},120000);

it('matches the extradata Native -bsf:v hevc_mp4toannexb leaves in par_out (hvcC converted, Annex B passed through)',async()=>{
  // framemd5 prints the output stream extradata (par_out of the filter) as '#extradata 0, <size>, <md5>'.
  const nativeExtradata=(name:string)=>{
    const result=run(['-i',name,'-c','copy','-bsf:v','hevc_mp4toannexb','-f','framemd5','-']);expect(result.status,`${name} ${result.stderr}`).toBe(0);
    const match=/^#extradata 0,\s+(\d+), ([0-9a-f]{32})$/m.exec(result.stdout);expect(match,name).not.toBeNull();return `${match![1]} ${match![2]}`;
  };
  const summary=(bytes:Uint8Array)=>`${bytes.length} ${createHash('md5').update(bytes).digest('hex')}`;
  const hvcc=(file:Uint8Array)=>{for(let i=0;i+8<file.length;i++)if(String.fromCharCode(...file.subarray(i+4,i+8))==='hvcC'){const size=(file[i]!<<24|file[i+1]!<<16|file[i+2]!<<8|file[i+3]!)>>>0;return file.subarray(i+8,i+size);}throw new Error('no hvcC');};
  const signal=new AbortController().signal;
  for(const name of mp4){
    const filter=new HevcMp4ToAnnexB(hvcc(new Uint8Array(readFileSync(join(root,name)))),{maxOutputBytes:1<<20});
    expect(summary(filter.outputExtradata),name).toBe(nativeExtradata(name));commands++;
  }
  // Raw HEVC input: the extradata starts with a start code, the filter leaves it alone and par_out keeps the input's.
  for(const name of ['main-b0.hevc','main10-crop.hevc','aud-headers-hash.hevc']){
    const bytes=new Uint8Array(readFileSync(join(root,name))),source={size:BigInt(bytes.length),readAt:async(offset:bigint,length:number)=>bytes.slice(Number(offset),Number(offset)+length)};
    const extradata=(await HevcRawInput.open(source,{framerate:{num:25n,den:1n},maxReadBytes:4096,signal,probeScore:51})).info.stream.extradata;
    const filter=new HevcMp4ToAnnexB(extradata,{maxOutputBytes:1<<20});
    expect(summary(filter.outputExtradata),name).toBe(nativeExtradata(name));commands++;
  }
},300000);
