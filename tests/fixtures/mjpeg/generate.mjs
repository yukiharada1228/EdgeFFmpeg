// Regenerates the baseline JPEG fixtures with the pinned reference ffmpeg (its mjpeg encoder and image2 muxer):
// each chroma subsampling it encodes, restart intervals (slice threads write DRI and RSTn), default and optimal
// Huffman tables, the quantizer range, odd sizes, a JFIF sample aspect ratio and the CS=ITU601 limited-range
// comment. Records the file digests in manifest.json. Run from the repository root: node tests/fixtures/mjpeg/generate.mjs
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
const ffmpeg=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/mjpeg');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const source=(size,noise=false)=>['-f','lavfi','-i',`testsrc2=size=${size}${noise?',noise=alls=40:allf=t:all_seed=7':''}`,'-frames:v','1'];
export const mjpegFixtures=[
 ['yuvj420p-67x43',[...source('67x43'),'-pix_fmt','yuvj420p','-q:v','3']],
 ['yuvj422p-97x61-noise',[...source('97x61',true),'-pix_fmt','yuvj422p','-q:v','2']],
 ['yuvj444p-45x27',[...source('45x27'),'-pix_fmt','yuvj444p','-q:v','5']],
 ['yuvj420p-q1-33x17-noise',[...source('33x17',true),'-pix_fmt','yuvj420p','-q:v','1']],
 ['yuvj444p-q31-17x33',[...source('17x33'),'-pix_fmt','yuvj444p','-q:v','31']],
 ['yuvj420p-restart-97x61',[...source('97x61',true),'-pix_fmt','yuvj420p','-threads','3','-thread_type','slice','-huffman','default','-q:v','4']],
 ['yuvj422p-restart-160x120',[...source('160x120'),'-pix_fmt','yuvj422p','-threads','4','-thread_type','slice','-huffman','default','-q:v','2']],
 ['yuvj444p-restart-61x47',[...source('61x47',true),'-pix_fmt','yuvj444p','-threads','2','-thread_type','slice','-huffman','default']],
 ['yuv420p-itu601-45x27',[...source('45x27'),'-pix_fmt','yuv420p','-strict','-1']],
 ['yuvj420p-sar-3x2-40x30',[...source('40x30'),'-vf','setsar=3/2','-pix_fmt','yuvj420p']],
 ['yuvj420p-320x240',[...source('320x240'),'-pix_fmt','yuvj420p','-q:v','2']],
];
if(import.meta.url===`file://${process.argv[1]}`){
 const manifest={reference:'.build/reference/ffmpeg (pinned n9.0.2)',fixtures:{}};
 for(const [name,args] of mjpegFixtures){
  const file=join(out,name+'.jpg');
  execFileSync(ffmpeg,['-v','error','-y',...args,'-c:v','mjpeg','-bitexact','-f','image2',file]);
  manifest.fixtures[name]={sha256:sha(readFileSync(file)),args:[...args,'-c:v','mjpeg','-bitexact','-f','image2']};
 }
 writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
}
