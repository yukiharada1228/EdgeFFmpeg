// Regenerates the ProRes fixtures and manifest.json. Run from the repository root:
//   node tests/fixtures/prores/generate.mjs
// Every file is encoded from lavfi sources by the pinned reference (.build/reference/ffmpeg, FFmpeg 9.0.2) with its
// prores_ks encoder (two with prores_aw) and written by its mov muxer with -bitexact (the encoder sets the sample entry
// tag from its profile, so the two retagged files are stream copies with -tag:v). The files are committed and
// manifest.json pins their SHA-256, so the tests never need the encoder: they decode every file with the pinned
// reference at test time and compare the outputs byte for byte.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,readdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const native=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/prores');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
for(const file of readdirSync(out))if(/\.mov$/.test(file))rmSync(join(out,file));
const manifest={generator:'tests/fixtures/prores/generate.mjs',encoder:execFileSync(native,['-hide_banner','-version']).toString().split('\n')[0],files:{}};
/** One lavfi source (with its own filters) encoded to `name`; `inputs` adds further lavfi inputs before the options. */
const encode=(name,description,source,args,inputs=[])=>{
  execFileSync(native,['-hide_banner','-v','error','-nostdin','-y','-f','lavfi','-i',source,...inputs.flatMap(input=>['-f','lavfi','-i',input]),...args,'-bitexact',join(out,name)]);
  manifest.files[name]={description};
};
/** A stream copy of the fixture `source` with the sample entry tag `tag`. */
const retag=(name,description,source,tag)=>{
  execFileSync(native,['-hide_banner','-v','error','-nostdin','-y','-i',join(out,source),'-c','copy','-tag:v',tag,'-bitexact',join(out,name)]);
  manifest.files[name]={description};
};
const ks=(profile,pix)=>['-pix_fmt',pix,'-c:v','prores_ks','-profile:v',profile];

encode('proxy.mov','apco (Proxy) 64x48, yuv422p10le, 25 fps','testsrc2=size=64x48:rate=25:duration=0.2',ks('proxy','yuv422p10le'));
encode('lt.mov','apcs (LT) 96x64 mandelbrot, 24 fps','mandelbrot=size=96x64:rate=24,trim=duration=0.25',ks('lt','yuv422p10le'));
encode('standard.mov','apcn (Standard) 128x72, 30000/1001 fps','testsrc2=size=128x72:rate=30000/1001:duration=0.2',ks('standard','yuv422p10le'));
encode('hq.mov','apch (HQ) 160x90 noisy content, 24 fps','testsrc2=size=160x90:rate=24:duration=0.2,noise=alls=30:allf=t:all_seed=7',ks('hq','yuv422p10le'));
encode('4444.mov','ap4h (4444) 96x64 yuv444p10le source, decoded as yuv444p12le','testsrc2=size=96x64:rate=25:duration=0.2',ks('4444','yuv444p10le'));
encode('xq.mov','ap4x (4444 XQ) 96x64 noisy yuv444p10le source, decoded as yuv444p12le','testsrc2=size=96x64:rate=25:duration=0.2,noise=alls=40:allf=t:all_seed=7',ks('4444xq','yuv444p10le'));
encode('odd-444.mov','ap4h 93x37 (partial macroblocks in both directions)','mandelbrot=size=93x37:rate=24,trim=duration=0.2',ks('4444','yuv444p10le'));
encode('odd-422.mov','apcn 33x17 (odd chroma width)','testsrc=size=33x17:rate=10:duration=0.3',ks('standard','yuv422p10le'));
encode('tiny.mov','apcn 1x1','color=red:size=16x16:rate=10:duration=0.3,scale=1:1',ks('standard','yuv422p10le'));
encode('wide-slices.mov','apch 232x48: 15 macroblocks per row split into 8+4+2+1 slices','testsrc2=size=232x48:rate=25:duration=0.12',ks('hq','yuv422p10le'));
encode('slice1.mov','apcs 200x120 noise with one macroblock per slice','color=gray:size=200x120:rate=50,noise=alls=100:allf=t:all_seed=7,trim=duration=0.06',[...ks('lt','yuv422p10le'),'-mbs_per_slice','1']);
encode('slice2.mov','apcn 200x120 with two macroblocks per slice','testsrc2=size=200x120:rate=50:duration=0.06',[...ks('standard','yuv422p10le'),'-mbs_per_slice','2']);
encode('slice4-444.mov','ap4h 200x120 with four macroblocks per slice','testsrc2=size=200x120:rate=50:duration=0.06',[...ks('4444','yuv444p10le'),'-mbs_per_slice','4']);
encode('overquant.mov','apco on heavy noise at 128 bits per macroblock: slice quantisers up to 127','color=gray:size=128x64:rate=25,noise=alls=100:allf=t:all_seed=7,trim=duration=0.12',[...ks('proxy','yuv422p10le'),'-bits_per_mb','128']);
encode('q1.mov','apch with a forced quantiser of 1 (large coefficients)','cellauto=size=96x64:rate=25:seed=7,trim=duration=0.12',[...ks('hq','yuv422p10le'),'-qscale:v','1']);
encode('quant-default.mov','apcn with quant_mat default (flat matrices)','testsrc2=size=96x64:rate=25:duration=0.12',[...ks('standard','yuv422p10le'),'-quant_mat','default']);
encode('interlaced-tff.mov','apch 176x144 interlaced, top field first','testsrc2=size=176x144:rate=30000/1001:duration=0.2,setfield=tff',[...ks('hq','yuv422p10le'),'-flags','+ildct']);
encode('interlaced-bff.mov','apcn 93x37 interlaced, bottom field first (odd height: 2 macroblock rows per field)','mandelbrot=size=93x37:rate=25,trim=duration=0.2,setfield=bff',[...ks('standard','yuv422p10le'),'-flags','+ildct']);
encode('interlaced-xq.mov','ap4x 96x80 interlaced top field first, noisy','testsrc2=size=96x80:rate=25:duration=0.2,noise=alls=40:allf=t:all_seed=7,setfield=tff',[...ks('4444xq','yuv444p10le'),'-flags','+ildct']);
encode('aw-422.mov','prores_aw apch 160x96','cellauto=size=160x96:rate=25:seed=7,trim=duration=0.12',['-pix_fmt','yuv422p10le','-c:v','prores_aw','-profile:v','3']);
encode('aw-444.mov','prores_aw ap4h 80x48','testsrc2=size=80x48:rate=25:duration=0.12',['-pix_fmt','yuv444p10le','-c:v','prores_aw','-profile:v','4']);
retag('tag-apcn-444.mov','4444.mov copied with the apcn tag: 10-bit decoding of 4:4:4, yuv444p10le','4444.mov','apcn');
retag('tag-ap4h-422.mov','standard.mov copied with the ap4h tag: 12-bit decoding of 4:2:2, yuv422p12le','standard.mov','ap4h');
encode('aspect.mov','apcn with a 16:9 display aspect (pasp 4:3)','testsrc2=size=64x48:rate=25:duration=0.12',[...ks('standard','yuv422p10le'),'-aspect','16:9']);
encode('offset.mov','apcn whose track starts at 0.5 s (an empty edit)','testsrc2=size=64x48:rate=25:duration=0.2',[...ks('standard','yuv422p10le'),'-output_ts_offset','0.5']);
encode('vfr.mov','apch with growing frame gaps in a 1/25 track time base','testsrc2=size=64x48:rate=25,setpts=N*N,trim=end_frame=6',[...ks('hq','yuv422p10le'),'-fps_mode','vfr','-video_track_timescale','25']);
encode('audio.mov','apcn with a PCM audio track','testsrc2=size=64x48:rate=25:duration=0.2',['-map','0:v','-map','1:a',...ks('standard','yuv422p10le'),'-c:a','pcm_s16le','-shortest'],['sine=duration=0.2:sample_rate=8000']);
encode('alpha.mov','ap4h with a 16-bit alpha plane (yuva444p12le, refused)','testsrc2=size=64x48:rate=25:duration=0.12,format=yuva444p10le',[...ks('4444','yuva444p10le'),'-alpha_bits','16']);
for(const name of Object.keys(manifest.files)){const bytes=readFileSync(join(out,name));manifest.files[name].bytes=bytes.length;manifest.files[name].sha256=sha(bytes);}
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
