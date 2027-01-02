// Regenerates the independently written CAF fixtures with Apple's afconvert (macOS only; the files are committed).
// node tests/fixtures/caf/generate.mjs
// The source signals are deterministic; afconvert's output is not pinned by this script, so a regeneration must also
// refresh manifest.json. The fixtures exercise the CAF demuxer on another writer's files: afconvert's new-style 24-byte
// ALAC cookie, the esds AAC cookie with 2112 priming frames, info chunks, free padding chunks, pakt tables before the
// data chunk, little/big-endian and float lpcm, G.711 and ima4 (whose pakt Native rejects), compared live with Native.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const here=import.meta.dirname;
function wav(channels,rate,bits,samples,mask,seed){
 const bytes=bits/8,data=samples*channels*bytes,extensible=mask!==null,fmt=extensible?40:16,size=12+8+fmt+8+data,out=Buffer.alloc(size);let at=0,state=seed;
 const noise=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return ((state>>>0)/4294967296)*2-1;};
 out.write('RIFF',0);out.writeUInt32LE(size-8,4);out.write('WAVEfmt ',8);out.writeUInt32LE(fmt,16);at=20;
 out.writeUInt16LE(extensible?0xfffe:1,at);out.writeUInt16LE(channels,at+2);out.writeUInt32LE(rate,at+4);out.writeUInt32LE(rate*channels*bytes,at+8);out.writeUInt16LE(channels*bytes,at+12);out.writeUInt16LE(bits,at+14);at+=16;
 if(extensible){out.writeUInt16LE(22,at);out.writeUInt16LE(bits,at+2);out.writeUInt32LE(mask,at+4);Buffer.from([1,0,0,0,0,0,0x10,0,0x80,0,0,0xaa,0,0x38,0x9b,0x71]).copy(out,at+8);at+=24;}
 out.write('data',at);out.writeUInt32LE(data,at+4);at+=8;
 const full=bits===16?32767:8388607;
 for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
  const phase=Math.floor(n/3000)%3,v=phase===0?0.5*full*Math.sin(n*(0.013+0.002*c)):phase===1?noise()*full*0.25:(n%700<30?noise()*full:0);
  const s=Math.max(-full-1,Math.min(full,Math.round(v)));
  if(bytes===2)out.writeInt16LE(s,at);else out.writeIntLE(s,at,3);at+=bytes;
 }
 return out;
}
// [file, afconvert data format, channels, rate, bits, mask]
const cases=[
 ['apple-aac-stereo.caf','aac',2,44100,16,null],['apple-aac-mono.caf','aac',1,22050,16,null],
 ['apple-alac-s16-stereo.caf','alac',2,44100,16,null],['apple-alac-s24-51.caf','alac',6,48000,24,0x3f],['apple-alac-s16-mono.caf','alac',1,8000,16,null],
 ['apple-lei16-stereo.caf','LEI16',2,44100,16,null],['apple-bei24-mono.caf','BEI24',1,48000,24,null],['apple-bef32-stereo.caf','BEF32',2,32000,16,null],['apple-lef64-mono.caf','LEF64',1,11025,16,null],
 ['apple-lei32-51.caf','LEI32',6,48000,24,0x3f],['apple-ulaw-mono.caf','ulaw',1,8000,16,null],['apple-alaw-stereo.caf','alaw',2,8000,16,null],['apple-ima4-stereo.caf','ima4',2,44100,16,null]];
const directory=mkdtempSync(join(tmpdir(),'caf-fixtures-')),files={};
try{
 for(const [name,format,channels,rate,bits,mask] of cases){
  const source=join(directory,name+'.wav');writeFileSync(source,wav(channels,rate,bits,Math.round(rate*(channels>2?0.12:0.25))+77,mask,channels*911+bits+rate));
  execFileSync('afconvert',['-f','caff','-d',format,source,join(here,name)]);
  const bytes=readFileSync(join(here,name));files[name]={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 }
}finally{rmSync(directory,{recursive:true,force:true});}
writeFileSync(join(here,'manifest.json'),JSON.stringify({generator:'afconvert -f caff -d <format> (macOS)',files},null,1)+'\n');
