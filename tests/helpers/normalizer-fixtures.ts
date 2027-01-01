import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
/** dynaudnorm and speechnorm call libsystem_m erf/exp and are contracted to fmadd by Apple clang: byte parity is pinned to the darwin-arm64 reference. */
export const normalizerPinned=process.platform==='darwin'&&process.arch==='arm64';
export const native=resolve('.build/reference/ffmpeg');
export type RawFormat='s16le'|'f32le'|'f64le';
/** Speech-like test signal: two tones under a slow per-channel envelope, gated pauses, a low noise floor, a DC offset on channel 1,
 * and (with `silence`) stretches of exact digital silence and of sub-MIN_PEAK samples that exercise the period closing rules. */
export function speechLike(count:number,channels:number,raw:RawFormat,silence=false):Uint8Array {
  const width=raw==='s16le'?2:raw==='f32le'?4:8,data=new Uint8Array(count*channels*width),view=new DataView(data.buffer);
  for(let i=0;i<count;i++)for(let c=0;c<channels;c++){
    const quiet=silence&&Math.floor(i/6000)%4===2,gate=Math.floor(i/5000)%5===3?0:1,envelope=(0.05+0.9*Math.abs(Math.sin(i/7000+c)))*gate;
    const tone=envelope*(0.6*Math.sin(i*(0.021+c*0.007))+0.3*Math.sin(i*0.31+c))+((i*7919+c*31)%200-100)/40000+(c===1?0.02:0);
    const value=Math.max(-1,Math.min(1,tone))*(quiet?(i%3000<1500?0:1e-6):1),at=(i*channels+c)*width;
    if(raw==='s16le')view.setInt16(at,Math.round(value*32767),true);else if(raw==='f32le')view.setFloat32(at,value,true);else view.setFloat64(at,value,true);
  }
  return data;
}
export interface NormalizerHarness {readonly root:string;readonly frontend:FFmpeg;compare(input:string,before:readonly string[],after:readonly string[],label:string):Promise<void>;count():number}
/** A node-filesystem frontend plus a byte comparison of one output file against the reference binary run on the same arguments. */
export async function normalizerHarness(prefix:string,budget=1<<26):Promise<NormalizerHarness> {
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:budget,maxWriteBytes:budget});
  const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<28,maxBufferBytes:budget,maxPendingPackets:2,maxCpuTimeMs:600000}});
  let index=0;
  return {root,frontend,count:()=>index,async compare(input,before,after,label){
    const name=`${index++}.out`,reference=join(root,`reference-${name}`);
    execFileSync(native,['-v','error','-y','-cpuflags','0',...before,'-i',join(root,input),...after,reference]);
    const result=await frontend.exec(['-cpuflags','0',...before,'-i',`/${input}`,...after,`/${name}`]);
    expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
    expect(readFileSync(join(root,name)).equals(readFileSync(reference)),label).toBe(true);
  }};
}
/** Writes a raw fixture, and a WAV copy of it made by the reference binary. */
export function writeFixture(root:string,raw:RawFormat,rate:number,channels:number,count:number,silence=false):{readonly raw:readonly string[];readonly wav:string} {
  writeFileSync(join(root,'input.raw'),speechLike(count,channels,raw,silence));
  const declared=['-f',raw,'-ar',String(rate),'-ac',String(channels)];
  execFileSync(native,['-v','error','-y',...declared,'-i',join(root,'input.raw'),'-c:a','copy',join(root,'input.wav')]);
  return {raw:declared,wav:'input.wav'};
}
export const exists=(root:string,name:string)=>existsSync(join(root,name.replace(/^\//,'')));
