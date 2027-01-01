// Regenerates the MP3 fixtures: synthetic lavfi signals from the pinned
// reference ffmpeg, encoded by a local LAME, plus byte-level edits for
// intensity stereo, VBRI, tags and damaged tails. Run from the repository
// root: node tests/fixtures/mp3/generate.mjs [lame binary]
// The signals are generated here, so the fixtures carry no third-party audio.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const lame=process.argv[2]??'lame',ffmpeg=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/mp3'),work=mkdtempSync(join(tmpdir(),'edge-mp3-fixtures-'));
const signals={
 tone:(rate,ch)=>[`sine=frequency=440:sample_rate=${rate}:duration=0.4`,`anoisesrc=color=pink:sample_rate=${rate}:duration=0.4:amplitude=0.25:seed=7`,ch],
 click:(rate,ch)=>[`aevalsrc=exprs='if(lt(mod(t\\,0.09)\\,0.003)\\,0.9*sin(2*PI*2500*t)\\,0.02*sin(2*PI*180*t))':sample_rate=${rate}:duration=0.4`,`aevalsrc=exprs='if(lt(mod(t+0.03\\,0.11)\\,0.002)\\,-0.8\\,0.03*sin(2*PI*330*t))':sample_rate=${rate}:duration=0.4`,ch]
};
function source(kind,rate,channels){
 const [a,b]=signals[kind](rate,channels),file=join(work,`${kind}-${rate}-${channels}.wav`);
 const graph=channels===2?['-filter_complex','[0][1]amerge=inputs=2']:['-filter_complex','[0][1]amix=inputs=2:normalize=0'];
 execFileSync(ffmpeg,['-v','error','-y','-f','lavfi','-i',a,'-f','lavfi','-i',b,...graph,'-c:a','pcm_s16le','-bitexact',file]);
 return file;
}
const cases=[
 ['s44-joint-cbr128','tone',44100,2,['-b','128']],
 ['s44-joint-vbr2','tone',44100,2,['-V','2']],
 ['s44-click-joint-vbr0','click',44100,2,['-V','0']],
 ['s48-stereo-cbr192','tone',48000,2,['-m','s','-b','192']],
 ['s48-click-forcedms-cbr160','click',48000,2,['-m','f','-b','160']],
 ['s32-mono-cbr64','tone',32000,1,['-m','m','-b','64']],
 ['s32-click-dual-cbr96','click',32000,2,['-m','d','-b','96']],
 ['s44-joint-cbr128-crc','click',44100,2,['-b','128','-p']],
 ['s44-joint-abr96-nores','tone',44100,2,['--abr','96','--nores']],
 ['s44-joint-cbr128-notag','tone',44100,2,['-b','128','-t']],
 ['s22-mono-vbr4','tone',22050,1,['-m','m','-V','4']],
 ['s22-click-joint-cbr64','click',22050,2,['-b','64']],
 ['s24-joint-cbr64-crc','tone',24000,2,['-b','64','-p']],
 ['s16-click-stereo-cbr32','click',16000,2,['-m','s','-b','32']],
 ['s11-mono-cbr16','tone',11025,1,['-m','m','-b','16']],
 ['s12-click-joint-cbr24','click',12000,2,['-b','24']],
 ['s8-mono-cbr8','tone',8000,1,['-m','m','-b','8']],
 ['s8-click-joint-vbr5','click',8000,2,['-V','5']],
 ['s44-tags-cbr96','tone',44100,2,['-b','96','--tt','Edge Tone','--ta','EdgeFFmpeg','--tl','Fixtures','--ty','2026','--tc','synthetic','--tn','3','--tg','Other','--add-id3v2']],
 ['s44-id3v1-cbr96','tone',44100,2,['-b','96','--tt','Only V1','--id3v1-only']]
];
const frameSize=(bytes,at)=>{const h=bytes.readUInt32BE(at),lsf=h&(1<<20)?(h&(1<<19)?0:1):1,mpeg25=h&(1<<20)?0:1,rate=[44100,48000,32000][(h>>>10)&3]>>(lsf+mpeg25),bitrate=[[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]][lsf][(h>>>12)&15];return Math.trunc(bitrate*144000/(rate<<lsf))+((h>>>9)&1);};
const written={};
try{
 for(const [name,kind,rate,channels,options] of cases){const file=join(out,name+'.mp3');execFileSync(lame,['--quiet',...options,source(kind,rate,channels),file]);written[name]=readFileSync(file);}
 // Intensity stereo: set mode_ext bit 0 on every joint-stereo frame header.
 for(const [name,base] of [['s44-intensity-cbr128','s44-joint-cbr128'],['s22-intensity-cbr64','s22-click-joint-cbr64'],['s44-intensity-ms-vbr0','s44-click-joint-vbr0']]){
  const bytes=Buffer.from(written[base]);let at=0;
  while(at+4<=bytes.length&&bytes[at]===0xff&&(bytes[at+1]&0xe0)===0xe0){if(((bytes[at+3]>>6)&3)===1)bytes[at+3]|=0x10;at+=frameSize(bytes,at);}
  writeFileSync(join(out,name+'.mp3'),bytes);written[name]=bytes;
 }
 // Mixed blocks: set switch_point on every short-block granule (the side
 // information walk below follows the decoder's bit layout).
 for(const [name,base] of [['s44-mixed-vbr0','s44-click-joint-vbr0'],['s22-mixed-cbr64','s22-click-joint-cbr64'],['s8-mixed-vbr5','s8-click-joint-vbr5']]){
  const bytes=Buffer.from(written[base]);let at=0;
  while(at+4<=bytes.length&&bytes[at]===0xff&&(bytes[at+1]&0xe0)===0xe0){
   const h=bytes.readUInt32BE(at),lsf=h&(1<<20)?(h&(1<<19)?0:1):1,ch=((h>>>6)&3)===3?1:2,prot=((h>>>16)&1)^1;
   let bit=(at+4+(prot?2:0))*8;const get=n=>{let value=0;for(let i=0;i<n;i++){value=value*2+((bytes[bit>>3]>>(7-(bit&7)))&1);bit++;}return value;};
   if(lsf){get(8);get(ch);}else{get(9);get(ch===2?3:5);for(let c=0;c<ch;c++)get(4);}
   for(let gr=0;gr<(lsf?1:2);gr++)for(let c=0;c<ch;c++){get(12);get(9);get(8);get(lsf?9:4);if(get(1)){const type=get(2);if(type===2)bytes[bit>>3]|=0x80>>(bit&7);get(1);get(10);get(9);}else{get(15);get(7);}if(!lsf)get(1);get(2);}
   at+=frameSize(bytes,at);
  }
  writeFileSync(join(out,name+'.mp3'),bytes);written[name]=bytes;
 }
 // VBRI: prepend a silent frame carrying a Fraunhofer VBRI header to the tagless CBR file.
 {
  const base=written['s44-joint-cbr128-notag'],first=frameSize(base,0),frame=Buffer.alloc(first);base.copy(frame,0,0,4);frame[2]&=~0x02;
  const size=frameSize(frame,0),vbri=Buffer.alloc(size);frame.copy(vbri,0,0,4);
  let frames=0;for(let at=0;at+4<=base.length;at+=frameSize(base,at))frames++;
  vbri.write('VBRI',36,'latin1');vbri.writeUInt16BE(1,40);vbri.writeUInt16BE(1105,42);vbri.writeUInt16BE(75,44);vbri.writeUInt32BE(base.length+size,46);vbri.writeUInt32BE(frames+1,50);
  const bytes=Buffer.concat([vbri,base]);writeFileSync(join(out,'s44-vbri-cbr128.mp3'),bytes);written['s44-vbri-cbr128']=bytes;
 }
 // APE tag footer after the audio (and before an ID3v1 tag) of a CBR file.
 {
  const base=written['s44-joint-cbr128'],item=Buffer.concat([Buffer.from([4,0,0,0,0,0,0,0]),Buffer.from('Title\0Edge','latin1')]);
  const footer=(flags)=>{const f=Buffer.alloc(32);f.write('APETAGEX',0,'latin1');f.writeUInt32LE(2000,8);f.writeUInt32LE(item.length+32,12);f.writeUInt32LE(1,16);f.writeUInt32LE(flags,20);return f;};
  const header=footer(0xA0000000),tail=footer(0x80000000);
  const bytes=Buffer.concat([base,header,item,tail]);writeFileSync(join(out,'s44-apetag-cbr128.mp3'),bytes);written['s44-apetag-cbr128']=bytes;
 }
 // Layer II frame (refused), truncated final frame and junk between frames.
 {
  const mp2=join(out,'s44-layer2.mp2');execFileSync(ffmpeg,['-v','error','-y','-f','lavfi','-i','sine=frequency=500:sample_rate=44100:duration=0.2','-c:a','mp2','-b:a','128k','-bitexact','-f','mp2',mp2]);written['s44-layer2']=readFileSync(mp2);
  const base=written['s44-joint-cbr128-notag'],trunc=base.subarray(0,base.length-200);writeFileSync(join(out,'s44-truncated-cbr128.mp3'),trunc);written['s44-truncated-cbr128']=trunc;
 }
}finally{rmSync(work,{recursive:true,force:true});}
// Native decoder evidence for the unit suite: untrimmed mp3float (NEON and
// -cpuflags 0) and mp3 planes as produced by the pinned reference, plus the
// default trimmed WAV conversion.
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const nativeHashes=(name)=>{
 if(name==='s44-layer2')return undefined;
 const file=join(out,name+'.mp3'),run=args=>sha(execFileSync(ffmpeg,['-v','error','-nostdin',...args],{maxBuffer:1<<28}));
 const wav=join(tmpdir(),`edge-mp3-${process.pid}-${name}.wav`);
 try{
  execFileSync(ffmpeg,['-v','error','-nostdin','-y','-i',file,'-map_metadata','-1','-bitexact',wav]);
  return {f32Default:run(['-flags2','+skip_manual','-i',file,'-f','f32le','-']),f32Scalar:run(['-cpuflags','0','-flags2','+skip_manual','-i',file,'-f','f32le','-']),s16Fixed:run(['-flags2','+skip_manual','-c:a','mp3','-i',file,'-f','s16le','-']),wavDefault:sha(readFileSync(wav))};
 }finally{rmSync(wav,{force:true});}
};
const manifest=Object.fromEntries(Object.entries(written).sort().map(([name,bytes])=>[name,{bytes:bytes.length,sha256:sha(bytes),native:nativeHashes(name)}]));
writeFileSync(join(out,'manifest.json'),JSON.stringify({reference:JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')).artifacts,lame:execFileSync(lame,['--version'],{encoding:'utf8'}).split('\n')[0],files:manifest},null,1)+'\n');
console.log(Object.keys(manifest).length,'fixtures');
