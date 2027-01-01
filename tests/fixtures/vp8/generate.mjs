// Regenerates the VP8 fixtures and manifest.json. Run from the repository root:
//   node tests/fixtures/vp8/generate.mjs [path/to/ffmpeg-with-libvpx]
// The pinned reference (.build/reference/ffmpeg) has no VP8 encoder, so the IVF streams are encoded by a separate FFmpeg
// 9.0.2 build with libvpx (Homebrew ffmpeg 9.0.2_1 with libvpx 1.17.0 was used for the committed files; another libvpx
// can produce other bitstreams, which is why the files are committed and the manifest pins their SHA-256). Only lavfi
// sources are encoded. The WebM/Matroska files are remuxed from those IVF files by the pinned reference (-c copy
// -bitexact). The tests decode every file with the pinned reference at test time and compare the outputs byte for byte.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,readdirSync,rmSync,mkdtempSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const encoder=resolve(process.argv[2]??'/opt/homebrew/bin/ffmpeg'),native=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/vp8');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
for(const file of readdirSync(out))if(/\.(ivf|webm|mkv)$/.test(file))rmSync(join(out,file));
const scratch=mkdtempSync(join(tmpdir(),'vp8-fixtures-'));
const encode=(name,source,args)=>execFileSync(encoder,['-hide_banner','-v','error','-y','-f','lavfi','-i',source,'-pix_fmt','yuv420p','-c:v','libvpx',...args,'-bitexact',join(out,name)]);
const twoPass=(name,source,args)=>{
  const log=join(scratch,name);
  execFileSync(encoder,['-hide_banner','-v','error','-y','-f','lavfi','-i',source,'-pix_fmt','yuv420p','-c:v','libvpx',...args,'-pass','1','-passlogfile',log,'-f','null','-']);
  execFileSync(encoder,['-hide_banner','-v','error','-y','-f','lavfi','-i',source,'-pix_fmt','yuv420p','-c:v','libvpx',...args,'-pass','2','-passlogfile',log,'-bitexact',join(out,name)]);
};
const remux=(input,name,args=[])=>execFileSync(native,['-v','error','-nostdin','-y',...input.flatMap(file=>['-i',join(out,file)]),...args,'-c','copy','-bitexact',join(out,name)]);
const manifest={generator:'tests/fixtures/vp8/generate.mjs',encoder:execFileSync(encoder,['-hide_banner','-version']).toString().split('\n')[0],files:{}};
const note=(name,description)=>{manifest.files[name]={description};};

encode('base.ivf','testsrc2=size=96x64:rate=10:duration=2',['-b:v','100k','-g','8']);note('base.ivf','keyframes every 8 frames, golden/altref refreshes and copies, normal loop filter');
encode('odd.ivf','testsrc=size=160x120:rate=10:duration=1.5,scale=65:47',['-b:v','80k']);note('odd.ivf','odd 65x47 picture (partial macroblocks, odd chroma)');
encode('odd-tall.ivf','testsrc=size=320x240:rate=10:duration=1.5,scale=33:151',['-b:v','80k','-deadline','realtime','-cpu-used','5']);note('odd-tall.ivf','33x151, realtime mode');
encode('narrow.ivf','testsrc=size=64x64:rate=10:duration=1,scale=17:9',['-b:v','30k']);note('narrow.ivf','17x9');
encode('tiny.ivf','testsrc2=size=16x16:rate=10:duration=1',['-b:v','30k']);note('tiny.ivf','one macroblock');
encode('tiny2.ivf','testsrc2=size=2x2:rate=10:duration=1',['-b:v','30k']);note('tiny2.ivf','2x2 (filter level 47)');
encode('profile1.ivf','testsrc2=size=96x64:rate=10:duration=1.5',['-b:v','100k','-profile:v','1']);note('profile1.ivf','version 1: bilinear motion compensation, simple loop filter');
encode('profile2.ivf','testsrc2=size=96x64:rate=10:duration=1.5',['-b:v','100k','-profile:v','2']);note('profile2.ivf','version 2: bilinear, loop filter level 0');
encode('profile3.ivf','testsrc2=size=96x64:rate=10:duration=1.5',['-b:v','100k','-profile:v','3']);note('profile3.ivf','version 3: bilinear with full-pixel chroma vectors, simple filter');
encode('parts8.ivf','testsrc2=size=128x96:rate=10:duration=1.5',['-b:v','200k','-slices','8']);note('parts8.ivf','eight token partitions');
encode('parts2-sharp.ivf','testsrc2=size=128x96:rate=10:duration=1.5',['-b:v','200k','-slices','2','-sharpness','5']);note('parts2-sharp.ivf','two token partitions, sharpness 5');
encode('parts4.ivf','mandelbrot=size=80x64:rate=10,trim=duration=1.5',['-b:v','120k','-slices','4']);note('parts4.ivf','four token partitions');
encode('realtime-seg.ivf','testsrc2=size=128x96:rate=15:duration=2',['-b:v','150k','-deadline','realtime','-cpu-used','8','-error-resilient','1']);note('realtime-seg.ivf','segmentation with per-frame map updates, segment quantizers and filter levels');
twoPass('altref.ivf','testsrc2=size=64x48:rate=10:duration=2',['-b:v','64k','-auto-alt-ref','1','-lag-in-frames','16']);note('altref.ivf','two-pass auto-alt-ref: an invisible altref frame (a gap in the shown pts)');
encode('pan.ivf','testsrc2=size=320x240:rate=10:duration=2,crop=160:96:x=\'t*70\':y=\'40+20*sin(t*3)\'',['-b:v','300k','-g','30']);note('pan.ivf','panning: motion vectors and out-of-frame references');
encode('pan-odd.ivf','testsrc=size=400x300:rate=12:duration=2,crop=97:71:x=\'t*60\':y=\'30+t*25\'',['-b:v','150k']);note('pan-odd.ivf','odd-sized panning window');
encode('q0.ivf','testsrc2=size=64x48:rate=10:duration=1',['-qmin','0','-qmax','0','-b:v','5M']);note('q0.ivf','quantizer index 0');
encode('q63.ivf','mandelbrot=size=96x64:rate=10,trim=duration=1.5',['-qmin','63','-qmax','63','-b:v','10k']);note('q63.ivf','maximum quantizer, high loop filter levels');
encode('noise.ivf','testsrc2=size=176x144:rate=15:duration=1,noise=alls=12:allf=t',['-b:v','400k','-deadline','best','-g','20']);note('noise.ivf','deadline best on noisy content (split vectors, every intra mode)');
encode('life.ivf','life=s=120x90:mold=10:r=15:ratio=0.1:death_color=#C83232:life_color=#00ff00,trim=duration=1',['-b:v','200k','-deadline','realtime','-cpu-used','4']);note('life.ivf','cellular automaton, realtime');
remux(['base.ivf'],'base.webm');note('base.webm','base.ivf remuxed to WebM by the reference');
remux(['altref.ivf'],'altref.webm');note('altref.webm','altref.ivf remuxed to WebM (millisecond time base, a pts gap)');
remux(['realtime-seg.ivf'],'realtime-offset.webm',['-output_ts_offset','0.3']);note('realtime-offset.webm','realtime-seg.ivf with the first timestamp at 300 ms');
remux(['odd-tall.ivf'],'odd-tall-aspect.mkv',['-aspect','4:3']);note('odd-tall-aspect.mkv','Matroska with a display size (sample aspect ratio)');
remux(['base.ivf','../ogg/opus-short.opus'],'vp8-opus.webm',['-map','0','-map','1']);note('vp8-opus.webm','VP8 with an Opus track');
for(const name of Object.keys(manifest.files)){const bytes=readFileSync(join(out,name));manifest.files[name].bytes=bytes.length;manifest.files[name].sha256=sha(bytes);}
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
rmSync(scratch,{recursive:true,force:true});
