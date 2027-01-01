// Regenerates the independently encoded ALAC fixtures with Apple's afconvert (macOS only; the files are committed).
// node tests/fixtures/alac/generate.mjs
// The source signals are deterministic; afconvert's output is not pinned by this script, so a regeneration must also
// refresh manifest.json. The fixtures exercise the decoder on another encoder's bitstreams (Apple's rice_limit 14,
// history 40/10, prediction orders and element ordering), compared live with the pinned Native decoder.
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
  const phase=Math.floor(n/4000)%3,v=phase===0?0.5*full*Math.sin(n*(0.013+0.002*c)):phase===1?noise()*full*0.25:(n%700<30?noise()*full:0);
  const s=Math.max(-full-1,Math.min(full,Math.round(v)));
  if(bytes===2)out.writeInt16LE(s,at);else out.writeIntLE(s,at,3);at+=bytes;
 }
 return out;
}
const cases=[['apple-s16-stereo.m4a',2,44100,16,null],['apple-s24-stereo.m4a',2,48000,24,null],['apple-s16-mono.m4a',1,22050,16,null],['apple-s24-51.m4a',6,48000,24,0x3f]];
const directory=mkdtempSync(join(tmpdir(),'alac-fixtures-')),files={};
try{
 for(const [name,channels,rate,bits,mask] of cases){
  const source=join(directory,name+'.wav');writeFileSync(source,wav(channels,rate,bits,Math.round(rate*(channels>2?0.15:0.3))+123,mask,channels*977+bits));
  execFileSync('afconvert',['-f','m4af','-d','alac',source,join(here,name)]);
  const bytes=readFileSync(join(here,name));files[name]={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 }
}finally{rmSync(directory,{recursive:true,force:true});}
writeFileSync(join(here,'manifest.json'),JSON.stringify({generator:'afconvert -f m4af -d alac (macOS)',files},null,1)+'\n');
