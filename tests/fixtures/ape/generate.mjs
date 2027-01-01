// Regenerates the Monkey's Audio fixtures with the Monkey's Audio console encoder (the files are committed).
//   MAC=/path/to/mac node tests/fixtures/ape/generate.mjs
// `mac` is the console front end of the Monkey's Audio SDK (3-clause BSD, https://monkeysaudio.com/license.html).
// These fixtures were made with SDK 13.74 (MAC_1374_SDK.zip built with its CMakeLists.txt), which writes file
// version 3990. The source signals are deterministic; the encoder output is not pinned by this script, so a
// regeneration must also refresh manifest.json. The decoder is compared live with the pinned Native decoder, so the
// fixtures need no expected outputs.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const here=import.meta.dirname,mac=process.env.MAC??'mac';
/** A PCM WAV file of a deterministic signal: tones, low-level noise, bursts and digital silence. */
function wav({channels,rate,bits,samples,seed,signal='mixed'}){
 const bytes=bits/8,data=samples*channels*bytes,size=44+data,out=Buffer.alloc(size);let at=44,state=seed>>>0||1;
 const noise=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return ((state>>>0)/4294967296)*2-1;};
 out.write('RIFF',0);out.writeUInt32LE(size-8,4);out.write('WAVEfmt ',8);out.writeUInt32LE(16,16);
 out.writeUInt16LE(1,20);out.writeUInt16LE(channels,22);out.writeUInt32LE(rate,24);out.writeUInt32LE(rate*channels*bytes,28);out.writeUInt16LE(channels*bytes,32);out.writeUInt16LE(bits,34);
 out.write('data',36);out.writeUInt32LE(data,40);
 const full=bits===8?127:bits===16?32767:8388607;
 for(let n=0;n<samples;n++){
  const left=value(n,0);
  for(let c=0;c<channels;c++){
   const v=signal==='pseudo'?left:value(n,c),s=Math.max(-full-1,Math.min(full,Math.round(v)));
   if(bytes===1)out.writeUInt8(s+128,at);else if(bytes===2)out.writeInt16LE(s,at);else out.writeIntLE(s,at,3);at+=bytes;
  }
 }
 return out;
 function value(n,c){
  if(signal==='silence')return 0;
  // Full-scale anti-phase square waves: the side channel needs more than 24 bits (apedec.c interim mode).
  if(signal==='extreme')return (Math.floor(n/37)%2?1:-1)*(c?-1:1)*(full+(n%3===0?1:0));
  if(signal==='sparse')return n%20000<1500?0.3*full*Math.sin(n*(0.02+0.003*c))+noise()*full*0.01:0;
  const phase=Math.floor(n/3000)%4;
  if(phase===0)return 0.45*full*Math.sin(n*(0.011+0.002*c))+0.2*full*Math.sin(n*0.173);
  if(phase===1)return noise()*full*0.05+0.3*full*Math.sin(n*0.05*(c+1));
  if(phase===2)return n%600<25?noise()*full*0.8:0;
  return 0.9*full*Math.sin(n*0.002*(c+1))*Math.cos(n*0.0007);
 }
}
// name, signal parameters, compression level, optional tag switch
const cases=[
 ['s16-stereo-c1000.ape',{channels:2,rate:44100,bits:16,samples:12345},1000],
 ['s16-stereo-c2000.ape',{channels:2,rate:44100,bits:16,samples:12345},2000],
 ['s16-stereo-c3000.ape',{channels:2,rate:44100,bits:16,samples:12345},3000],
 ['s16-stereo-c4000.ape',{channels:2,rate:44100,bits:16,samples:12345},4000],
 ['s16-stereo-c5000.ape',{channels:2,rate:44100,bits:16,samples:12345},5000],
 ['s16-mono-c1000.ape',{channels:1,rate:22050,bits:16,samples:9001},1000],
 ['s16-mono-c3000.ape',{channels:1,rate:22050,bits:16,samples:9001},3000],
 ['s16-mono-c5000.ape',{channels:1,rate:48000,bits:16,samples:9001},5000],
 ['u8-stereo-c2000.ape',{channels:2,rate:8000,bits:8,samples:7000},2000],
 ['u8-mono-c4000.ape',{channels:1,rate:11025,bits:8,samples:7000},4000],
 ['s24-stereo-c1000.ape',{channels:2,rate:96000,bits:24,samples:8000},1000],
 ['s24-stereo-c2000.ape',{channels:2,rate:48000,bits:24,samples:8000},2000],
 ['s24-stereo-c4000.ape',{channels:2,rate:48000,bits:24,samples:8000},4000],
 ['s24-stereo-c5000.ape',{channels:2,rate:44100,bits:24,samples:8000},5000],
 ['s24-mono-c3000.ape',{channels:1,rate:44100,bits:24,samples:8000},3000],
 ['s24-extreme-c2000.ape',{channels:2,rate:44100,bits:24,samples:6000,signal:'extreme'},2000],
 ['s24-extreme-c4000.ape',{channels:2,rate:44100,bits:24,samples:6000,signal:'extreme'},4000],
 ['s16-pseudo-c2000.ape',{channels:2,rate:44100,bits:16,samples:6000,signal:'pseudo'},2000],
 ['s16-silence-c2000.ape',{channels:2,rate:44100,bits:16,samples:5000,signal:'silence'},2000],
 ['s16-silence-mono-c3000.ape',{channels:1,rate:44100,bits:16,samples:5000,signal:'silence'},3000],
 // Several Monkey's Audio frames (73728 blocks per frame below extra high, 294912 at extra high).
 ['s16-frames-c2000.ape',{channels:2,rate:44100,bits:16,samples:160000,signal:'sparse'},2000],
 ['s16-frames-mono-c1000.ape',{channels:1,rate:8000,bits:16,samples:150000,signal:'sparse'},1000],
 ['s24-frames-c3000.ape',{channels:2,rate:48000,bits:24,samples:80000,signal:'sparse'},3000],
 ['s16-short-c2000.ape',{channels:2,rate:44100,bits:16,samples:17},2000],
 ['s16-tagged-c2000.ape',{channels:2,rate:44100,bits:16,samples:4000},2000,'Artist=Edge Artist|Album=Fixture Album|Title=APE Tags|Year=2026|Comment=Native parity|Genre=Test'],
];
const directory=mkdtempSync(join(tmpdir(),'ape-fixtures-')),files={};
try{
 for(const [index,[name,signal,level,tag]] of cases.entries()){
  const source=join(directory,name+'.wav');
  writeFileSync(source,wav({...signal,seed:index*7919+signal.bits}));
  execFileSync(mac,[source,join(here,name),`-c${level}`,...(tag?['-t',tag]:[])],{stdio:'ignore'});
  const bytes=readFileSync(join(here,name));files[name]={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 }
}finally{rmSync(directory,{recursive:true,force:true});}
writeFileSync(join(here,'manifest.json'),JSON.stringify({generator:"Monkey's Audio SDK 13.74 console encoder (mac), file version 3990",files},null,1)+'\n');
