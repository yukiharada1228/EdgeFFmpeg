import {it,expect} from 'vitest';
import {spawnSync,execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {loadH264Mp4Corpus,verifyH264Reference} from '../helpers/h264-mp4-corpus.js';

// The AAC decode route runs before the MP4/Matroska video routes. It must leave every request that selects a video
// stream into framecrc/framemd5 to those routes, before its own option whitelist can refuse their video options.
const reference=resolve('.build/reference/ffmpeg'),module=resolve('.build/codecs/openh264/openh264.wasm');
const native=(args:string[])=>spawnSync(reference,['-v','error','-nostdin',...args],{encoding:'utf8',timeout:30000});
it('leaves H.264 MP4 framecrc requests, with or without an AAC track, to the H.264 route like native',()=>{
 verifyH264Reference();const corpus=loadH264Mp4Corpus(),directory=mkdtempSync(join(tmpdir(),'edge-aac-h264-routing-'));let compared=0,deferred=0;
 try{
  writeFileSync(join(directory,'h264.mp4'),Buffer.from(corpus.inputs.find(input=>input.id==='cabac-0')!.data,'base64'));
  // H.264 + AAC files muxed by the pinned reference (stream copy only).
  for(const format of ['mp4','matroska'])execFileSync(reference,['-v','error','-nostdin','-y','-i',join(directory,'h264.mp4'),'-i',resolve('tests/fixtures/aac/s48-stereo-128.m4a'),'-map','0:v','-map','1:a','-c','copy','-shortest','-bitexact','-f',format,join(directory,format==='mp4'?'av.mp4':'av.mkv')],{timeout:30000});
  const video=['-c:v','rawvideo','-pix_fmt','yuv420p','-fps_mode','passthrough','-bitexact','-f','framecrc'];
  const cases:[string,string[]][]=[
   ['h264.mp4',['-an',...video]],['h264.mp4',['-an','-c:v','rawvideo','-fps_mode','passthrough','-f','framecrc']],['h264.mp4',['-map','0:v',...video]],
   ['av.mp4',['-an',...video]],['av.mp4',['-map','0:v',...video]],['av.mp4',['-map','0:0',...video]],
   // Audio-only selections stay on the AAC route.
   ['av.mp4',['-vn','-f','framecrc']],['av.mp4',['-map','0:a','-f','framecrc']],['av.mp4',['-map','0:1','-f','framemd5']],
   ['av.mkv',['-vn','-f','framecrc']],['av.mkv',['-map','0:a','-f','framemd5']],
   // The Matroska video route refuses this file's AAC CodecDelay track itself; the AAC whitelist must not be what refuses it.
   ['av.mkv',['-an',...video]],['av.mkv',['-map','0:v',...video]]];
  for(const [name,options] of cases){
   const label=name+' '+options.join(' ');rmSync(join(directory,'actual.out'),{force:true});rmSync(join(directory,'native.out'),{force:true});
   const expected=native(['-y','-i',join(directory,name),...options,join(directory,'native.out')]);expect(expected.status,label+expected.stderr).toBe(0);
   const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',directory,'--h264-wasm',module,'--','-y','-i',`/${name}`,...options,'/actual.out'],{encoding:'utf8',timeout:60000});
   expect(actual.stdout+actual.stderr,label).not.toMatch(/AAC/);
   if(name==='av.mkv'&&!options.includes('-vn')&&!options.includes('0:a')){expect(actual.status,label).not.toBe(0);expect(actual.stdout+actual.stderr,label).toMatch(/Matroska CodecDelay/);expect(existsSync(join(directory,'actual.out')),label).toBe(false);deferred++;continue;}
   expect(actual.status,label+actual.stdout+actual.stderr).toBe(0);
   expect(readFileSync(join(directory,'actual.out'),'utf8'),label).toBe(readFileSync(join(directory,'native.out'),'utf8'));compared++;
  }
  expect(compared).toBe(11);expect(deferred).toBe(2);
 }finally{rmSync(directory,{recursive:true,force:true});}
},300000);
