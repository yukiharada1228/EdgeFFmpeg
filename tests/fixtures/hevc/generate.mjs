// Regenerates the HEVC fixtures. The reference build has no HEVC encoder, so the elementary streams are encoded from
// synthetic lavfi test patterns (testsrc/testsrc2/mandelbrot) with an ffmpeg that links libx265 (set HEVC_FFMPEG, default
// /opt/homebrew/bin/ffmpeg). MP4 and Matroska wrappers come from the same encoder and from the pinned reference's muxers.
// No third-party media is involved. manifest.json records each file's size and SHA-256; tests check the digests.
// Run from the repository root: node tests/fixtures/hevc/generate.mjs
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const encoder=process.env.HEVC_FFMPEG??'/opt/homebrew/bin/ffmpeg',reference=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/hevc');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const src=(size,rate,frames,pattern='testsrc')=>['-f','lavfi','-i',`${pattern}=size=${size}:rate=${rate}`,'-frames:v',String(frames)];
const x265=(params,pixFmt='yuv420p')=>['-c:v','libx265','-pix_fmt',pixFmt,'-x265-params',`log-level=error:${params}`];
// [name, args] for raw .hevc elementary streams (libx265 Annex B output).
const raw=[
  ['main-b0',[...src('64x48',25,12),...x265('bframes=0:keyint=10')]],
  ['main-b4',[...src('64x48',25,20),...x265('keyint=12')]],
  ['main-b2-open-gop',[...src('64x48',25,24),...x265('bframes=2:keyint=8:open-gop=1:min-keyint=8')]],
  ['main10-crop',[...src('66x50',25,10),...x265('bframes=0','yuv420p10le')]],
  ['main422-10',[...src('64x48',25,8),...x265('bframes=1','yuv422p10le')]],
  ['main444-8',[...src('64x48',25,8),...x265('bframes=0','yuv444p')]],
  ['main444-12',[...src('64x48',25,6),...x265('bframes=0','yuv444p12le')]],
  ['gray',[...src('64x48',25,8),...x265('bframes=0','gray')]],
  ['long-ntsc',[...src('64x48','30000/1001',80,'testsrc2'),...x265('bframes=0:keyint=30')]],
  ['no-timing',[...src('64x48',25,70),...x265('bframes=0:keyint=25:vui-timing-info=0')]],
  ['no-timing-b',[...src('64x48',25,16),...x265('bframes=3:keyint=16:vui-timing-info=0')]],
  ['aud-headers-hash',[...src('64x48',25,12),...x265('bframes=2:keyint=6:aud=1:repeat-headers=1:hash=1')]],
  ['full-range-sar',[...src('64x48',25,8),...x265('bframes=0:range=full:sar=4\\:3:chromaloc=2')]],
  ['hrd',[...src('64x48',25,10),...x265('bframes=0:vbv-bufsize=200:vbv-maxrate=100:hrd=1')]],
  ['slices',[...src('128x96',25,8,'mandelbrot'),...x265('bframes=1:slices=3:keyint=4')]],
  ['intra',[...src('64x48',50,6),...x265('keyint=1:bframes=0')]],
  ['level2-320x240',[...src('320x240',25,3),...x265('bframes=0:keyint=10')]],
  ['temporal',[...src('64x48',25,16),...x265('bframes=3:b-pyramid=1:temporal-layers=3:keyint=16')]],
];
// [name, source args] for container wrappers written by the libx265 ffmpeg.
const wrapped=[
  ['x265-hev1.mp4',[...src('64x48',25,16),...x265('bframes=2:keyint=8'),'-tag:v','hev1','-bitexact']],
  ['x265-hvc1.mp4',[...src('64x48',25,16),...x265('bframes=2:keyint=8'),'-tag:v','hvc1','-bitexact']],
  ['x265-open-gop.mp4',[...src('64x48',25,24),...x265('bframes=2:keyint=8:open-gop=1:min-keyint=8'),'-tag:v','hvc1','-bitexact']],
  ['x265.mkv',[...src('64x48',25,16),...x265('bframes=2:keyint=8'),'-bitexact']],
  ['x265-b0.mkv',[...src('96x64',30,12),...x265('bframes=0:keyint=6'),'-bitexact']],
];
const manifest={encoder:execFileSync(encoder,['-hide_banner','-version'],{encoding:'utf8'}).split('\n')[0],reference:sha(readFileSync(reference)),files:{}};
const record=name=>{const bytes=readFileSync(join(out,name));manifest.files[name]={bytes:bytes.length,sha256:sha(bytes)};};
for(const [name,args] of raw){execFileSync(encoder,['-hide_banner','-v','error','-y',...args,'-f','hevc',join(out,name+'.hevc')]);record(name+'.hevc');}
for(const [name,args] of wrapped){execFileSync(encoder,['-hide_banner','-v','error','-y',...args,join(out,name)]);record(name);}
// Reference-muxed copies of raw streams without a video delay (hev1 sample entries, Matroska V_MPEGH/ISO/HEVC).
for(const name of ['main-b0','main10-crop']){
  execFileSync(reference,['-hide_banner','-v','error','-y','-i',join(out,name+'.hevc'),'-c','copy','-bitexact',join(out,name+'.mp4')]);record(name+'.mp4');
  execFileSync(reference,['-hide_banner','-v','error','-y','-i',join(out,name+'.hevc'),'-c','copy','-bitexact',join(out,name+'.mkv')]);record(name+'.mkv');
}
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
