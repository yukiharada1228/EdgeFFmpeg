import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
const budget={maxResidentBytes:1<<22,maxBufferBytes:4096,maxPendingPackets:2,maxCpuTimeMs:20000};
/** Sine sweep, LCG noise and full-scale bursts, so every byte position and channel differs. */
function synth(samples:number,channels:number,seed:number):Uint8Array{
  const bytes=new Uint8Array(samples*channels*2),view=new DataView(bytes.buffer);let state=seed>>>0||1;
  for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    const phase=Math.floor(n/500)%3,noise=(state>>>16)-32768;
    view.setInt16((n*channels+c)*2,phase===0?Math.round(12000*Math.sin(n*(0.01+c*0.004))):phase===1?noise:((n>>2)&1?32767:-32768),true);
  }
  return bytes;
}
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:4096,maxWriteBytes:4096});
  const wide=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget}),wide:new FFmpeg({filesystem:wide,backend:createMediaBackend(),budget:{...budget,maxResidentBytes:1<<23,maxBufferBytes:65536}})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
/** Native writes native.<name> (a real, seekable file) and the port writes <name>, from the same argv. */
async function both(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string){
  const nativeOut=`/native.${output.slice(1)}`;
  const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});
  const result=await ffmpeg.exec(['-y',...args,output]);
  return {native:run,result,nativePath:join(root,nativeOut.slice(1)),actualPath:join(root,output.slice(1))};
}
async function same(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string){
  const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,output);
  expect(run.status,`${args.join(' ')} ${run.stderr}`).toBe(0);
  expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(actualPath).equals(readFileSync(nativePath)),`${args.join(' ')} -> ${output}`).toBe(true);
}
it('matches native AVI bytes for PCM and adpcm_ima_wav audio from WAV and raw PCM inputs',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-avi-audio-');
  try{
    let compared=0;
    for(const channels of [1,2])for(const rate of [8000,44100])for(const samples of [0,1,1000,9001]){
      const raw=`in-${channels}-${rate}-${samples}.raw`;writeFileSync(join(root,raw),synth(samples,channels,rate+channels*7+samples));
      const wav=`/in-${channels}-${rate}-${samples}.wav`;
      expect(spawnSync(native,['-v','error','-y','-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',join(root,raw),'-fflags','+bitexact',join(root,wav.slice(1))]).status).toBe(0);
      for(const codec of [['-c:a','pcm_s16le'],['-c:a','pcm_u8'],['-c:a','adpcm_ima_wav'],['-c','copy']])for(const flags of [['-fflags','+bitexact'],[]]){
        const name=`/out-${channels}-${rate}-${samples}-${codec.at(-1)}-${flags.length}.avi`;
        await same(root,ffmpeg,['-i',wav,...codec,...flags],name);compared++;
        await same(root,ffmpeg,['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${raw}`,...codec,...flags,'-f','avi'],name.replace('.avi','-raw.avi'));compared++;
      }
    }
    expect(compared).toBe(256);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('demuxes native and own AVI PCM to WAV, raw PCM, framemd5, framecrc and AVI like native, by probe and by -f avi',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-avi-demux-');
  try{
    let compared=0;
    for(const channels of [1,2])for(const rate of [8000,44100])for(const samples of [0,1,1000,9001])for(const codec of ['pcm_s16le','pcm_u8']){
      const raw=`in-${channels}-${rate}-${samples}.raw`;writeFileSync(join(root,raw),synth(samples,channels,rate+channels*3+samples));
      const source=`/src-${channels}-${rate}-${samples}-${codec}.avi`;
      expect(spawnSync(native,['-v','error','-y','-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',join(root,raw),'-c:a',codec,join(root,source.slice(1))]).status).toBe(0);
      const stem=`${channels}-${rate}-${samples}-${codec}`;
      for(const declared of [[],['-f','avi']]){
        const input=[...declared,'-i',source],tag=declared.length?'d':'p';
        await same(root,ffmpeg,[...input,'-c','copy','-f','framemd5'],`/copy-${stem}-${tag}.framemd5`);
        await same(root,ffmpeg,[...input,'-f','framemd5'],`/decode-${stem}-${tag}.framemd5`);
        await same(root,ffmpeg,[...input,'-c','copy','-f','framecrc'],`/copy-${stem}-${tag}.framecrc`);
        await same(root,ffmpeg,[...input,'-c','copy','-fflags','+bitexact'],`/copy-${stem}-${tag}.wav`);
        await same(root,ffmpeg,[...input,'-c:a','pcm_s16le'],`/encode-${stem}-${tag}.wav`);
        await same(root,ffmpeg,[...input,'-c','copy','-f',codec==='pcm_u8'?'u8':'s16le'],`/copy-${stem}-${tag}.raw`);
        await same(root,ffmpeg,[...input,'-c','copy'],`/copy-${stem}-${tag}.avi`);
        await same(root,ffmpeg,[...input,'-c:a','pcm_u8','-fflags','+bitexact'],`/encode-${stem}-${tag}.avi`);
        compared+=8;
      }
      // Our own AVI demuxed again.
      const own=`/own-${stem}.avi`;expect((await ffmpeg.exec(['-y','-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${raw}`,'-c:a',codec,own])).exitCode).toBe(0);
      await same(root,ffmpeg,['-i',own,'-c','copy','-f','framemd5'],`/own-${stem}.framemd5`);compared++;
    }
    expect(compared).toBe(32*17);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native AVI chunking after time selection, frame limits, reframing, resampling, remixing and filters',async()=>{
  const {root,wide:ffmpeg}=await setup('edgeffmpeg-avi-chunks-');
  try{
    let compared=0;
    const raw='in.raw';writeFileSync(join(root,raw),synth(20000,2,99));
    const wav='/in.wav';expect(spawnSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,raw),join(root,'in.wav')]).status).toBe(0);
    const variants:readonly (readonly string[])[]=[
      ['-i',wav,'-ss','0.1','-c:a','pcm_s16le'],['-ss','0.05','-i',wav,'-c:a','pcm_u8'],['-i',wav,'-t','0.2','-c','copy'],['-i',wav,'-to','0.3','-c:a','pcm_s16le'],
      ['-i',wav,'-frames:a','3','-c:a','pcm_s16le'],['-i',wav,'-af','asetnsamples=n=300','-c:a','pcm_s16le'],['-i',wav,'-af','asetnsamples=n=5000:p=0','-c:a','pcm_u8'],
      ['-cpuflags','0','-i',wav,'-ar','16000','-c:a','pcm_s16le'],['-cpuflags','0','-i',wav,'-ac','1','-c:a','pcm_s16le'],['-cpuflags','0','-i',wav,'-af','volume=0.5','-c:a','pcm_s16le'],
      ['-i',wav,'-af','apad=pad_len=1000','-c:a','pcm_s16le'],['-i',wav,'-af','atrim=start_sample=100:end_sample=9000','-c:a','pcm_s16le'],
      ['-i',wav,'-c:a','adpcm_ima_wav','-block_size','512'],['-i',wav,'-c:a','adpcm_ima_wav','-block_size','4096','-t','0.1'],['-i',wav,'-map','0:a','-c:a','pcm_s16le','-vn'],
      ['-cpuflags','0','-i',wav,'-ar','96000','-c:a','pcm_s16le'],['-f','s16le','-ar','8000','-ac','4','-i','/in.raw','-c:a','pcm_s16le'],['-f','s16le','-ar','8000','-ac','5','-i','/in.raw','-c:a','pcm_u8'],
    ];
    for(const [index,variant] of variants.entries())for(const flags of [['-fflags','+bitexact'],[]]){await same(root,ffmpeg,[...variant,...flags],`/v-${index}-${flags.length}.avi`);compared++;}
    expect(compared).toBe(36);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
