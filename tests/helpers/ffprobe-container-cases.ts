// Native-built fixtures for the ffprobe MP4/MOV, MPEG-TS and MP3 inputs: the
// repository's H.264 MP4 corpus remuxed by the pinned reference ffmpeg with
// AAC/MP3/PCM tracks, the committed MPEG-TS and MP3 fixtures, and the
// refusal cases (side data, user metadata, unported codecs).
import {execFileSync} from 'node:child_process';
import {readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {loadH264Mp4Corpus} from './h264-mp4-corpus.js';

const ffmpeg=resolve('.build/reference/ffmpeg');
const native=(args:string[])=>execFileSync(ffmpeg,['-v','error','-nostdin','-y',...args],{maxBuffer:1<<28,timeout:120000});

export interface ContainerFixtures {
 /** Files Native probes successfully and the port must reproduce byte for byte. */
 readonly supported:readonly string[];
 /** Files Native probes but the port refuses with no output (unported fields). */
 readonly refused:readonly string[];
 /** Files Native opens only with a low probe score, which the port refuses before any output. */
 readonly lowScore:readonly string[];
 /** Every file name to its bytes, for the in-memory VFS. */
 readonly files:ReadonlyMap<string,Uint8Array>;
}

/** Builds every fixture under `root`, the Node VFS root. */
export function buildContainerFixtures(root:string):ContainerFixtures{
 const files=new Map<string,Uint8Array>(),supported:string[]=[],refused:string[]=[],lowScore:string[]=[];
 const keep=(name:string,list:string[])=>{files.set(name,new Uint8Array(readFileSync(join(root,name))));list.push(name);};
 const corpus=loadH264Mp4Corpus();
 for(const input of corpus.inputs){writeFileSync(join(root,`${input.id}.mp4`),Buffer.from(input.data,'base64'));keep(`${input.id}.mp4`,supported);}
 const video=join(root,'moving-high-cabac-temporal-normal.mp4'),main=join(root,'moving-main-cavlc-spatial-none.mp4');
 const mp3=resolve('tests/fixtures/mp3'),sine=(seconds:number,rate:number,channels=1)=>['-f','lavfi','-i',`sine=d=${seconds}:r=${rate}`,'-ac',String(channels)];
 const build=(name:string,args:string[],list=supported)=>{native([...args,join(root,name)]);keep(name,list);};
 build('av-aac.mp4',['-i',video,...sine(0.5,44100),'-c:v','copy','-c:a','aac','-shortest']);
 build('av-aac-faststart.mp4',['-i',video,...sine(0.5,44100),'-c:v','copy','-c:a','aac','-shortest','-movflags','+faststart']);
 build('av-aac-22k.mp4',['-i',main,...sine(0.3,22050,2),'-c:v','copy','-c:a','aac','-metadata','creation_time=2024-05-06T07:08:09Z']);
 build('aac-only.m4a',[...sine(0.7,32000,2),'-c:a','aac']);
 build('aac-only-8k.mp4',[...sine(1.1,8000),'-c:a','aac','-movflags','+faststart']);
 build('av-mp3.mp4',['-i',video,'-i',join(mp3,'s44-joint-cbr128.mp3'),'-map','0:v','-map','1:a','-c','copy']);
 build('mp3-only.mp4',['-i',join(mp3,'s48-stereo-cbr192.mp3'),'-c','copy']);
 build('av-s16le.mov',['-i',video,...sine(0.4,16000),'-c:v','copy','-c:a','pcm_s16le']);
 build('av-s16be.mov',['-i',video,...sine(0.4,16000,2),'-c:v','copy','-c:a','pcm_s16be']);
 build('s16le-only.mov',[...sine(0.3,8000,2),'-c:a','pcm_s16le']);
 build('video-only.mov',['-i',main,'-c','copy']);
 for(const codec of ['pcm_u8','pcm_mulaw','pcm_alaw','pcm_s8'])build(`${codec}.mov`,[...sine(0.25,11025),'-c:a',codec]);
 build('multi-track.mp4',['-i',video,...sine(0.5,44100),...sine(0.5,48000,2),'-map','0:v','-map','1:a','-map','2:a','-c:v','copy','-c:a','aac','-shortest','-metadata:s:a:0','language=eng','-metadata:s:a:1','language=jpn','-metadata:s:a:1','handler_name=Commentary','-disposition:a:1','0']);
 build('multi-video.mp4',['-i',video,'-i',main,'-map','0:v','-map','1:v','-c','copy','-metadata:s:v:1','handler_name=Second']);
 build('sar.mp4',['-i',video,'-c','copy','-aspect','16:9']);
 build('video-only-nolang.mp4',['-i',main,'-c','copy','-metadata:s:v','language=']);
 // Without edit lists the mvhd duration (the longest track duration) differs from the stream extent
 // (video start_time + duration); Native's format duration ignores mvhd.
 build('av-aac-noeditlist.mp4',['-i',join(root,'av-aac.mp4'),'-c','copy','-use_editlist','0']);
 build('mp3-only-noeditlist.mp4',['-i',join(root,'mp3-only.mp4'),'-c','copy','-use_editlist','0']);
 // Refusals: fields or metadata the port does not reproduce.
 build('rotated.mp4',['-display_rotation','90','-i',video,'-c','copy'],refused);
 build('title.mp4',['-i',video,'-c','copy','-metadata','title=Edge'],refused);
 build('aac-51.mp4',[...sine(0.3,48000,6),'-c:a','aac'],refused);
 build('av-f32.mov',['-i',video,...sine(0.3,16000),'-c:v','copy','-c:a','pcm_f32le'],refused);
 // QuickTime version-1 sound descriptions (AAC inside wave, 24/32-bit and float PCM) are refused by the MP4 demuxer.
 for(const codec of ['pcm_s24be','pcm_s32le','pcm_f64be'])build(`${codec}.mov`,[...sine(0.25,11025),'-c:a',codec],refused);
 build('av-aac-stereo48.mov',['-i',video,...sine(0.6,48000,2),'-c:v','copy','-c:a','aac','-b:a','96k','-f','mov'],refused);
 // An ftyp and a free box without moov: Native's "moov atom not found" failure.
 {const head=files.get('av-aac.mp4')!,size=new DataView(head.buffer,head.byteOffset).getUint32(0),bytes=new Uint8Array(size+16);bytes.set(head.subarray(0,size));bytes.set([0,0,0,16,0x66,0x72,0x65,0x65],size);writeFileSync(join(root,'nomoov.mp4'),bytes);files.set('nomoov.mp4',bytes);}
 // mov_probe's MOV-packed MPEG-PS check: a faststart MOV whose first media handler subtype is patched to 'MPEG'.
 // Native still opens it as mov, but only with probe_score=5 after widening the probe window.
 {native(['-i',main,'-c','copy','-f','mov','-movflags','+faststart',join(root,'mpegps.mov')]);
  const bytes=new Uint8Array(readFileSync(join(root,'mpegps.mov'))),text=Buffer.from(bytes).toString('latin1');
  let at=text.indexOf('hdlr');while(at>=0&&text.slice(at+8,at+12)!=='mhlr')at=text.indexOf('hdlr',at+1);
  if(at<0||at>=2048)throw new Error('mpegps.mov: no mhlr handler inside the probe buffer');
  bytes.set([0x4d,0x50,0x45,0x47],at+12);writeFileSync(join(root,'mpegps.mov'),bytes);files.set('mpegps.mov',bytes);lowScore.push('mpegps.mov');}
 for(const name of readdirSync(resolve('tests/fixtures/mpegts')).filter(n=>n.endsWith('.m2t')).sort()){
  writeFileSync(join(root,name),readFileSync(resolve('tests/fixtures/mpegts',name)));keep(name,name==='h264-aac.m2t'?refused:supported);
 }
 for(const name of readdirSync(mp3).filter(n=>/\.mp[23]$/.test(n)).sort()){writeFileSync(join(root,name),readFileSync(join(mp3,name)));keep(name,supported);}
 return {supported,refused,lowScore,files};
}
