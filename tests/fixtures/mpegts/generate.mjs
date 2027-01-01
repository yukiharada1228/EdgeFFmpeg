// Regenerates the MPEG-TS fixtures with the pinned reference ffmpeg's mpegts
// muxer. Video comes from the repository's H.264 corpus
// (compat/behavior-specs/h264/cases.json, decode-order access units) with
// presentation timestamps restored from the corpus' recorded display order by
// the setts bitstream filter; audio comes from tests/fixtures/mp3. Run from the
// The committed files use the .m2t extension (not .ts, which the TypeScript
// tooling would claim); the probe does not look at extensions. Run from the
// repository root: node tests/fixtures/mpegts/generate.mjs (also rewrites
// manifest.json with the reference's output digests for the unit suite).
// The differential suite imports build() to create the large HD cases, which
// are not committed.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const ffmpeg=resolve('.build/reference/ffmpeg'),root=resolve('tests/fixtures/mpegts'),mp3=resolve('tests/fixtures/mp3');
let corpus;
/** Annex B bytes of a corpus case repeated `loops` times, and the setts expressions restoring its clock. */
export function corpusVideo(id,work,{loops=1,delay=2}={}){
 corpus??=JSON.parse(readFileSync('compat/behavior-specs/h264/cases.json','utf8'));
 const row=corpus.find(entry=>entry.id===id);if(!row)throw Error('unknown H.264 case '+id);
 const origin=9007199254740993n,display=row.expected.map(frame=>Number((BigInt(frame.pts)-origin)/1001n)),position=[];display.forEach((decode,index)=>{position[decode]=index;});
 const count=row.packets.length,file=join(work,`${id}-${loops}.h264`);
 writeFileSync(file,Buffer.concat(Array.from({length:loops},()=>row.packets.map(packet=>Buffer.from(packet,'base64'))).flat()));
 // Display index of decode index N within its loop, plus the loop base and the reorder delay.
 let table='0';for(let i=count-1;i>=0;i--)table=`if(eq(mod(N\\,${count})\\,${i})\\,${position[i]}\\,${table})`;
 return {file,setts:`setts=pts=(${table}+floor(N/${count})*${count}+${delay})*48000:dts=N*48000`};
}
/** [name, video {id, loops, delay} | null, audio fixture | {aac: fixture} | null, extra muxer options, audio input options] */
export const cases=[
 ['h264-b2-mp3-44k',{id:'moving-high-cabac-temporal-normal'},'s44-joint-cbr128',[]],
 ['h264-main-b1',{id:'moving-main-cavlc-spatial-none',delay:1},null,[]],
 ['h264-long-mp3-vbr',{id:'moving-high-cavlc-spatial-normal',loops:3},'s44-joint-vbr2',[]],
 ['h264-m2ts-mp3-48k',{id:'moving-main-cabac-temporal-normal'},'s48-stereo-cbr192',['-mpegts_m2ts_mode','1']],
 ['h264-wrap-mp3-32k',{id:'moving-high-cabac-spatial-none',loops:2},'s32-mono-cbr64',['-output_ts_offset','95441.8']],
 ['mp3-22k-probe',null,'s22-click-joint-cbr64',[]],
 ['mp3-16k-probe',null,'s16-click-stereo-cbr32',[]],
 ['mp2-44k',null,'s44-layer2.mp2',[]],
 ['h264-aac',{id:'moving-main-cabac-spatial-normal'},{aac:'s44-joint-cbr128'},[]],
 ['h264-notiming',{id:'legacy-cavlc-0',delay:0},null,[]]
];
/** Large cases built at test time only (not committed). */
export const largeCases=[
 ['hd-high-mp3',{id:'hd-high-cabac-temporal-normal'},'s44-joint-cbr128',[]],
 ['hd-main',{id:'hd-main-cavlc-spatial-none',delay:1},null,[]],
 // 7.2 s of video and looped VBR audio: find_stream_info stops at max_analyze_duration.
 ['long-loop-mp3-vbr',{id:'moving-high-cavlc-spatial-normal',loops:15},'s44-joint-vbr2',[],['-stream_loop','18']]
];
export function build([,video,audio,extra,audioInput=[]],work,target){
 const args=['-v','error','-y'],maps=[];let input=0;
 if(video){const source=corpusVideo(video.id,work,video);args.push('-framerate','25','-f','h264','-i',source.file);maps.push('-map',`${input++}:v`,'-c:v','copy','-bsf:v',source.setts);}
 if(audio){const file=typeof audio==='string'?audio:audio.aac;args.push(...audioInput,'-i',join(mp3,file.includes('.')?file:file+'.mp3'));maps.push('-map',`${input++}:a`,...(typeof audio==='string'?['-c:a','copy']:['-c:a','aac','-b:a','96k']));}
 execFileSync(ffmpeg,[...args,...maps,'-bitexact',...extra,'-f','mpegts',target]);
 return readFileSync(target);
}
/** 204-byte FEC framing of a 188-byte stream: 16 zero bytes after every packet. */
export function fec(bytes){const out=Buffer.alloc(bytes.length/188*204);for(let i=0;i*188<bytes.length;i++)bytes.copy(out,i*204,i*188,i*188+188);return out;}
/** Native commands whose output digests the unit suite checks without running the reference. */
export const manifestCommands={
 'copy-framecrc':['-c','copy','-f','framecrc'],
 'copy-all-framemd5':['-map','0','-c','copy','-f','framemd5'],
 'copy-video-framecrc':['-map','0:v','-c:v','copy','-f','framecrc'],
 'decode-audio-wav':['-map','0:a','-f','wav']
};
/** Which manifest commands apply to a fixture (the AAC case only allows its video). */
export function commandsFor(name){
 const video=!name.startsWith('mp'),audio=!['h264-main-b1','h264-main-b1-fec204','h264-notiming','h264-aac'].includes(name),decodable=audio&&name!=='mp2-44k';
 if(name==='h264-aac')return ['copy-video-framecrc'];
 return Object.keys(manifestCommands).filter(key=>key==='copy-video-framecrc'?video:key==='decode-audio-wav'?decodable:true);
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
if(import.meta.url===`file://${process.argv[1]}`){
 const work=mkdtempSync(join(tmpdir(),'edge-mpegts-fixtures-')),files={};
 try{
  const built=[];
  for(const entry of cases){const target=join(root,entry[0]+'.m2t');build(entry,work,target);built.push(entry[0]);
   if(entry[0]==='h264-main-b1'){writeFileSync(join(root,'h264-main-b1-fec204.m2t'),fec(readFileSync(target)));built.push('h264-main-b1-fec204');}}
  for(const name of built.sort()){
   const file=join(root,name+'.m2t'),bytes=readFileSync(file),native={};
   for(const key of commandsFor(name)){const out=join(work,name+'-'+key);execFileSync(ffmpeg,['-v','error','-y','-i',file,...manifestCommands[key],out]);native[key]=sha(readFileSync(out));}
   if(name!=='h264-aac')native.ffprobe=sha(execFileSync(resolve('.build/reference/ffprobe'),['-v','error','-show_streams','-show_format',file]).toString().replace(/^filename=.*$/m,`filename=${name}.ts`));
   files[name]={bytes:bytes.length,sha256:sha(bytes),native};
  }
  const manifest={reference:JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')).artifacts,files};
  writeFileSync(join(root,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
  console.log(`${built.length} fixtures`);
 }finally{rmSync(work,{recursive:true,force:true});}
}
