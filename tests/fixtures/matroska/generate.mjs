// Regenerates the Matroska fixtures with the pinned reference ffmpeg (its matroska muxer): synthetic lavfi signals
// and test patterns, plus H.264 stream copies of the frozen MP4 corpus (compat/behavior-specs/h264/mp4.json). Records
// the file digests and the digests of the reference's -c copy framecrc/framemd5 listings and decoded outputs in
// manifest.json. Run from the repository root: node tests/fixtures/matroska/generate.mjs
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe'),out=resolve('tests/fixtures/matroska'),work=mkdtempSync(join(tmpdir(),'edge-matroska-fixtures-'));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const corpus=JSON.parse(readFileSync('compat/behavior-specs/h264/mp4.json','utf8'));
const mp4=id=>{const file=join(work,id+'.mp4');writeFileSync(file,Buffer.from(corpus.inputs.find(input=>input.id===id).data,'base64'));return file;};
const sine=(rate,seconds,frequency=441)=>['-f','lavfi','-i',`sine=frequency=${frequency}:sample_rate=${rate}:duration=${seconds}`];
const cases=[
  ['pcm-s16-stereo-8k',[...sine(8000,0.5),'-ac','2','-c:a','pcm_s16le','-bitexact']],
  ['pcm-s24-mono-22k',[...sine(22050,0.3),'-c:a','pcm_s24le','-bitexact']],
  ['pcm-f32-3ch-16k',[...sine(16000,0.1),'-ac','3','-c:a','pcm_f32le','-bitexact']],
  ['pcm-offset-8k',['-itsoffset','1.5',...sine(8000,0.25),'-c:a','pcm_s16le','-bitexact']],
  ['pcm-tagged-8k',[...sine(8000,0.25),'-c:a','pcm_s16le','-metadata','title=Edge Title','-metadata','artist=Edge Artist','-metadata:s:a:0','language=fre','-bitexact']],
  ['pcm-lavf-8k',[...sine(8000,0.25),'-c:a','pcm_s16le']],
  ['flac-mono-44k',[...sine(44100,0.5),'-c:a','flac','-bitexact']],
  ['flac-51-48k',[...sine(48000,0.2,300),'-ac','6','-c:a','flac','-bitexact']],
  ['rawvideo-nv12-ntsc',['-f','lavfi','-i','testsrc=size=32x16:rate=30000/1001','-t','0.15','-pix_fmt','nv12','-c:v','rawvideo','-bitexact']],
  ['rawvideo-gray',['-f','lavfi','-i','testsrc=size=24x16:rate=25','-t','0.2','-pix_fmt','gray','-c:v','rawvideo','-bitexact']],
  ['h264-reorder2',['-i',mp4('moving-high-cabac-temporal-normal'),'-c','copy','-bitexact']],
  ['h264-reorder1-pcm',['-i',mp4('moving-main-cavlc-spatial-none'),...sine(8000,0.48),'-map','0','-map','1','-c:v','copy','-c:a','pcm_s16le','-bitexact']],
  ['h264-noreorder-offset',['-itsoffset','0.5','-i',mp4('cabac-0'),'-c','copy','-bitexact']],
  ['h264-flac-pcm',['-i',mp4('manual'),...sine(44100,0.24),...sine(8000,0.24,300),'-map','0','-map','1','-map','2','-c:v','copy','-c:a:0','flac','-c:a:1','pcm_s16le','-bitexact']],
];
const manifest={reference:{ffmpeg:sha(readFileSync(ffmpeg)),ffprobe:sha(readFileSync(ffprobe))},files:{}};
const run=(args)=>execFileSync(ffmpeg,['-hide_banner','-v','error',...args],{maxBuffer:1<<28});
try{
  for(const [name,args] of cases){
    const file=join(out,name+'.mkv');run(['-y',...args,file]);
    const bytes=readFileSync(file),entry={bytes:bytes.length,sha256:sha(bytes),native:{}};
    entry.native.framecrc=sha(run(['-i',file,'-map','0','-c','copy','-f','framecrc','-']));
    entry.native.framemd5=sha(run(['-i',file,'-map','0','-c','copy','-f','framemd5','-']));
    const streams=execFileSync(ffprobe,['-v','error','-show_entries','stream=codec_type','-of','csv=p=0',file],{encoding:'utf8'}).trim().split('\n');
    if(streams.includes('audio')&&!name.includes('tagged')){const wav=join(work,name+'.wav');run(['-y','-cpuflags','0','-i',file,'-vn','-bitexact','-f','wav',wav]);entry.native.wav=sha(readFileSync(wav));}
    if(streams.includes('video')&&name.startsWith('rawvideo'))entry.native.rawvideo=sha(run(['-i',file,'-an','-f','rawvideo','-']));
    if(streams.includes('video')&&name.startsWith('h264'))entry.native.rawvideo=sha(run(['-i',file,'-an','-fps_mode','passthrough','-f','rawvideo','-']));
    manifest.files[name]=entry;
  }
  writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
}finally{rmSync(work,{recursive:true,force:true});}
